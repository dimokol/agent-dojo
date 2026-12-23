#!/usr/bin/env node
// The user's go, from the command line and from hooks.
//
//   node go-cli.mjs prompt              UserPromptSubmit hook: "go <name>", "stop <name>" (stdin: hook JSON)
//   node go-cli.mjs check [--standing] [class...]    PreToolUse guards: exit 0 when the phone approved this call (stdin: hook JSON)
//   node go-cli.mjs page <https address> <tailscale login>   where the approval page is served, and to whom
//   node go-cli.mjs enroll              a one-time code to add a phone on the page, 10 minutes
//   node go-cli.mjs keys | trust <code> | untrust <id>       the passkeys this machine trusts; after the
//                                      first, a new one waits for a trusted phone to confirm it
//   node go-cli.mjs ask --title <t> --detail <d> --timeout-ms <n>   a job with no session (the release
//                                      installer) asks for a go on the phone and waits; prints one JSON
//                                      line {"result","grantId"}, exit 0 approved, 1 denied, 2 timeout
import './runtime.mjs'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { defaultStateRoot } from './device.mjs'
import { defaultChatRoot } from './store.mjs'
import { parseGo, SCOPES } from './grants.mjs'
import { grantsFor, knownName, publishTyped, applyTyped, sessionsNamed } from './grants-local.mjs'
import { ensureDirectory, readJson, atomicJson } from './store-files.mjs'

let stateRoot, chatRoot, grants
const stdin = () => { try { return JSON.parse(fs.readFileSync(0, 'utf8')) } catch { return null } }
const dir = () => { ensureDirectory(stateRoot); ensureDirectory(grants.dir); return grants.dir }

function prompt() {
  const input = stdin(), typed = parseGo(input?.prompt)
  if (!typed) return
  const say = reason => process.stdout.write(JSON.stringify({ decision: 'block', reason: `agent-chat: ${reason}` }))
  const { verb, name } = typed
  // A go or stop that failed must not reach the model as if it were an ordinary prompt.
  try {
    if (!knownName({ stateRoot, chatRoot, name, grants })) {
      // "go ahead" is an ordinary prompt; "go some-lane" is a name typed wrong.
      return name.includes('-') ? say(`no session is called ${name}; nothing was ${verb === 'stop' ? 'stopped' : 'approved'}.`) : undefined
    }
    if (verb === 'go' && !typed.error && typed.ms === undefined && ownTab(name, input.session_id)) return goHere(name, input.session_id)
    answer(typed, say)
  } catch (error) { say(`${verb} ${name} failed, so nothing was ${verb === 'stop' ? 'stopped; it may still be running' : 'approved'}: ${error.message}`) }
}
// "go <name>" typed in the tab of that very session is an ordinary answer to it, so the model gets it. No
// phone signed it: its one-time requests are withdrawn, never granted, and no guard lets a command run on it.
const ownTab = (name, session) => typeof session === 'string' && sessionsNamed({ stateRoot, chatRoot, name }).some(row => row.session === session)
function goHere(name, session) {
  const open = grants.list().filter(ask => ask.kind === 'once' && ask.status === 'waiting' && ask.device === grants.device.id && ask.session === session)
  for (const ask of open) grants.withdraw(ask.id, session)
  const lines = open.map(ask => `- ${ask.id}: ${ask.action}${ask.commands.map(command => `\n    ${command}`).join('')}`)
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: [
    `agent-chat: "go ${name}" was typed in this session's own tab. Read it as the answer to what you last asked here, and to nothing else.`,
    ...(open.length ? [`Withdrawn from the approval page, so nobody has to answer on the phone:`, ...lines, 'If one of these is not what you last asked here, ask about it before you act.'] : ['No request of yours was open on the approval page.']),
    'It is not a phone go: grant_status will not say verified, and a guard that wants its own marker still wants it.'].join('\n') } }))
}
function answer(typed, say) {
  const { verb, name } = typed
  if (typed.error) return say(`nothing was approved; ${typed.error}.`)
  if (verb === 'stop') {
    const count = grants.stop(name, sessionsNamed({ stateRoot, chatRoot, name }).map(row => row.session))
    return say(count ? `every go for ${name} has ended here (${count}).${grants.device.id === 'local' ? '' : ' The other machines end theirs when the hub reaches them.'}` : `${name} has no go on this machine.${grants.device.id === 'local' ? '' : ' The other machines were told to stop too.'}`)
  }
  const body = { name, at: Date.now(), ...(typed.ms === undefined ? {} : { ms: typed.ms, ...(typed.scope ? { scope: typed.scope } : {}) }) }
  const raised = applyTyped({ grants, stateRoot, chatRoot, body }), sent = publishTyped({ stateRoot, body })
  const open = grants.list().filter(ask => ask.name.toLowerCase() === name.toLowerCase() && ask.status === 'waiting').length
  const page = (() => { try { return readJson(path.join(grants.dir, 'page.json'), null)?.origin } catch { return null } })()
  if (!open && !raised.length && !(sent && typed.ms)) return say(`${name} has no open request${typed.ms ? ', and no session is joined under that name' : ''}.`)
  say(`${open || 'the'} request${open === 1 ? '' : 's'} from ${name} ${open === 1 ? 'is' : 'are'} at the top of the approval page. Confirm on your phone${page ? `: ${page}` : '.'}`)
}
function check(args) {
  const standing = args[0] === '--standing', classes = standing ? args.slice(1) : args
  const input = stdin(), command = input?.tool_input?.command
  if (typeof command !== 'string' || typeof input.session_id !== 'string' || classes.some(c => !SCOPES.includes(c))) return false
  return grants.check({ session: input.session_id, tool_use_id: input.tool_use_id, cwd: input.cwd, command, classes, standing })
}

// A request from a job with no session, the same kind a session's ask_go raises: shown on the approval
// page and confirmed with the phone's passkey. It lists no command, so its go lets no guard run one.
// Only grant_status's verified: true counts, and the go is spent at once. A deny on
// the page is 'denied'; anything else but a go before timeoutMs is 'timeout', and the request is
// withdrawn so it can't be approved later.
export const ASK_NAME = 'install'
export async function askGo({ title, detail, timeoutMs, grants, pollMs = 2000 }) {
  if (typeof title !== 'string' || !title.trim()) throw new Error('ask needs --title')
  if (typeof detail !== 'string' || !detail.trim()) throw new Error('ask needs --detail')
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('ask needs --timeout-ms, a whole number of milliseconds')
  const session = `install-job:${crypto.randomUUID()}`, deadline = Date.now() + timeoutMs
  const { id } = grants.ask({ name: ASK_NAME, project: 'agent-chat', session, action: `${title}\n${detail}`, commands: [] })
  const done = result => ({ result, grantId: id })
  try {
    for (;;) {
      const { status, verified } = grants.status(id, session)
      if (verified === true && grants.status(id, session, { use: true }).verified === true) return done('approved')
      if (status === 'denied') return done('denied')
      if (status !== 'waiting' && status !== 'granted') return done('timeout')
      if (Date.now() >= deadline) break
      await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now()))))
    }
  } catch (error) { try { grants.withdraw(id, session) } catch {} throw error }
  grants.withdraw(id, session)
  return done('timeout')
}
function flags(args) {
  const out = {}
  for (let i = 0; i < args.length; i += 2) {
    if (!['--title', '--detail', '--timeout-ms'].includes(args[i]) || args[i + 1] === undefined) throw new Error('usage: ask --title <t> --detail <d> --timeout-ms <n>')
    out[args[i].slice(2)] = args[i + 1]
  }
  return out
}
async function ask(args) {
  const f = flags(args), timeoutMs = /^\d+$/.test(f['timeout-ms'] ?? '') ? Number(f['timeout-ms']) : NaN
  const answer = await askGo({ title: f.title, detail: f.detail, timeoutMs, grants })
  process.stdout.write(`${JSON.stringify(answer)}\n`)
  process.exitCode = { approved: 0, denied: 1, timeout: 2 }[answer.result]
}

const main = (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)) } catch { return false } })()
const [command, ...args] = main ? process.argv.slice(2) : []
if (main) try {
  stateRoot = defaultStateRoot(); chatRoot = process.env.AGENT_CHAT_ROOT || defaultChatRoot(); grants = grantsFor({ stateRoot, chatRoot })
  if (command === 'prompt') prompt()
  else if (command === 'ask') await ask(args)
  else if (command === 'check') process.exitCode = check(args) ? 0 : 1
  else if (command === 'page') {
    const url = new URL(args[0])
    if (url.protocol !== 'https:' || url.origin !== args[0].replace(/\/$/, '') || !args[1]) throw new Error('usage: page https://<machine>.<tailnet>.ts.net <tailscale login>')
    atomicJson(path.join(dir(), 'page.json'), { origin: url.origin, login: args[1] })
    process.stdout.write(`approval page at ${url.origin} for ${args[1]}; it starts with the agent-chat daemon\n`)
  } else if (command === 'enroll') {
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', code = [...crypto.randomBytes(8)].map(b => letters[b & 31]).join('').replace(/^(.{4})/, '$1-')
    atomicJson(path.join(dir(), 'enroll.json'), { hash: crypto.createHash('sha256').update(code).digest('hex'), expires: Date.now() + 600_000 })
    process.stdout.write(`${code}\nType it on the approval page within 10 minutes.\n`)
  } else if (command === 'keys') {
    for (const k of grants.keys()) process.stdout.write(`${k.id}  ${k.name}  ${k.origin}  added ${k.added}\n  ackey1.${Buffer.from(JSON.stringify({ id: k.id, key: k.key, host: k.host, origin: k.origin, name: k.name })).toString('base64url')}\n`)
  } else if (command === 'trust') {
    let key
    try { key = JSON.parse(Buffer.from(String(args[0]).replace(/^ackey1\./, ''), 'base64url').toString('utf8')) } catch { throw new Error('that is not a key code; copy it from "keys" on the other machine') }
    process.stdout.write(grants.proposeKey(key) ? 'Not trusted yet: confirm it on the approval page of a phone this machine trusts.\n' : `trusted: ${key.name} for ${key.origin}\n`)
  } else if (command === 'untrust') { if (!grants.removeKey(args[0])) throw new Error('no such key'); process.stdout.write('removed here, with every go it gave; run this on the other machine too\n') }
  else throw new Error('usage: go-cli.mjs prompt | check [class...] | ask --title <t> --detail <d> --timeout-ms <n> | page <address> <login> | enroll | keys | trust <code> | untrust <id>')
} catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1 }
