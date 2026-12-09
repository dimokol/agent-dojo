#!/usr/bin/env node
// The user's go, from the command line and from hooks.
//
//   node go-cli.mjs prompt              UserPromptSubmit hook: "go <name>", "stop <name>" (stdin: hook JSON)
//   node go-cli.mjs check [class...]    PreToolUse guards: exit 0 when the phone approved this call (stdin: hook JSON)
//   node go-cli.mjs page <https address> <tailscale login>   where the approval page is served, and to whom
//   node go-cli.mjs enroll              a one-time code to add a phone on the page, 10 minutes
//   node go-cli.mjs keys | trust <code> | untrust <id>       the passkeys this machine trusts
import './runtime.mjs'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { defaultStateRoot } from './device.mjs'
import { defaultChatRoot } from './store.mjs'
import { parseGo, SCOPES } from './grants.mjs'
import { grantsFor, knownName, publishTyped, applyTyped } from './grants-local.mjs'
import { ensureDirectory, readJson, atomicJson } from './store-files.mjs'

const stateRoot = defaultStateRoot(), chatRoot = process.env.AGENT_CHAT_ROOT || defaultChatRoot()
const grants = grantsFor({ stateRoot, chatRoot })
const stdin = () => { try { return JSON.parse(fs.readFileSync(0, 'utf8')) } catch { return null } }
const dir = () => { ensureDirectory(stateRoot); ensureDirectory(grants.dir); return grants.dir }

function prompt() {
  const typed = parseGo(stdin()?.prompt)
  // "go ahead" is an ordinary prompt unless a session is called ahead.
  if (!typed || !knownName({ stateRoot, chatRoot, name: typed.name, grants })) return
  const say = reason => process.stdout.write(JSON.stringify({ decision: 'block', reason: `agent-chat: ${reason}` }))
  const { verb, name } = typed
  if (typed.error) return say(`nothing was approved; ${typed.error}.`)
  if (verb === 'stop') {
    const count = grants.stop(name)
    return say(count ? `the standing go for ${name} has ended here.${grants.device.id === 'local' ? '' : ' The other machines end theirs when the hub reaches them.'}` : `no standing go for ${name} on this machine's list; the other machines were told to stop too.`)
  }
  const body = { name, at: Date.now(), ...(typed.ms === undefined ? {} : { ms: typed.ms, ...(typed.scope ? { scope: typed.scope } : {}) }) }
  const raised = applyTyped({ grants, stateRoot, chatRoot, body }), sent = publishTyped({ stateRoot, body })
  const open = grants.list().filter(ask => ask.name.toLowerCase() === name.toLowerCase() && ask.status === 'waiting').length
  const page = (() => { try { return readJson(path.join(grants.dir, 'page.json'), null)?.origin } catch { return null } })()
  if (!open && !raised.length && !(sent && typed.ms)) return say(`${name} has no open request${typed.ms ? ', and no session is joined under that name' : ''}.`)
  say(`${open || 'the'} request${open === 1 ? '' : 's'} from ${name} ${open === 1 ? 'is' : 'are'} at the top of the approval page. Confirm on your phone${page ? `: ${page}` : '.'}`)
}
function check(classes) {
  const input = stdin(), command = input?.tool_input?.command
  if (typeof command !== 'string' || typeof input.session_id !== 'string' || classes.some(c => !SCOPES.includes(c))) return false
  return grants.check({ session: input.session_id, tool_use_id: input.tool_use_id, cwd: input.cwd, command, classes })
}

const [command, ...args] = process.argv.slice(2)
try {
  if (command === 'prompt') { try { prompt() } catch (error) { process.stderr.write(`${error.message}\n`) } }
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
    const url = new URL(key.origin)
    crypto.createPublicKey({ key: Buffer.from(String(key.key), 'base64url'), format: 'der', type: 'spki' })
    if (url.protocol !== 'https:' || url.hostname !== key.host || typeof key.id !== 'string') throw new Error('that key code is damaged')
    grants.addKey({ id: key.id, key: key.key, host: key.host, origin: url.origin, name: String(key.name ?? 'phone').slice(0, 64) })
    process.stdout.write(`trusted: ${key.name} for ${url.origin}\n`)
  } else if (command === 'untrust') { if (!grants.removeKey(args[0])) throw new Error('no such key'); process.stdout.write('removed\n') }
  else throw new Error('usage: go-cli.mjs prompt | check [class...] | page <address> <login> | enroll | keys | trust <code> | untrust <id>')
} catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1 }
