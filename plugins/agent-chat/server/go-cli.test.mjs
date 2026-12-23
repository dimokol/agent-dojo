// The command behind the prompt hook ("go <name>", "stop <name>") and behind the guards.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createStore } from './store.mjs'
import { createService } from './server.mjs'
import { grantsFor } from './grants-local.mjs'
import { askHash } from './grants.mjs'
import { testPhone } from './test-phone.mjs'
const HERE = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(HERE, 'go-cli.mjs'), HOOK = path.join(HERE, '..', 'hooks', 'prompt.sh')

async function world(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-go-'))), projectRoot = path.join(base, 'desk'), stateRoot = path.join(base, 'state'), chatRoot = path.join(base, 'chats')
  fs.mkdirSync(projectRoot)
  const service = createService({ store: createStore({ root: chatRoot, projectRoot, stateRoot }), adapters: { async deliver() { return { status: 'accepted' } } }, env: {} })
  t.after(() => { service.close(); fs.rmSync(base, { recursive: true, force: true }) })
  await service.call('create_room', { room: 'r', title: 'R' }); await service.call('join_room', { room: 'r', agent: 'lead', session: { id: 's1', runtime: 'manual' } })
  const env = { ...process.env, AGENT_CHAT_STATE_ROOT: stateRoot, AGENT_CHAT_ROOT: chatRoot, CLAUDE_CODE_SESSION_ID: 'none', PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` }
  const cli = (args, input = '') => spawnSync(process.execPath, [CLI, ...args], { input: typeof input === 'string' ? input : JSON.stringify(input), env, encoding: 'utf8' })
  const cliAsync = args => new Promise((resolve, reject) => { const c = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'inherit'] }); let stdout = ''; c.stdout.on('data', d => stdout += d); c.on('error', reject); c.on('close', status => resolve({ status, stdout })) })
  // A release folder has no hooks/ beside it: there the installer's own hook runs the same command.
  const hook = prompt => fs.existsSync(HOOK) ? spawnSync('sh', [HOOK.replaceAll('\\', '/')], { input: JSON.stringify({ session_id: 'x', cwd: projectRoot, prompt }), env, encoding: 'utf8' }) : cli(['prompt'], { session_id: 'x', cwd: projectRoot, prompt })
  return { base, projectRoot, stateRoot, chatRoot, service, cli, cliAsync, hook, grants: grantsFor({ stateRoot, chatRoot }) }
}
const reply = r => { assert.equal(r.status, 0, r.stderr); return r.stdout ? JSON.parse(r.stdout) : null }

test('go <name> is blocked from the model and named in the reply; it approves nothing', async t => {
  const w = await world(t), a = await w.service.call('ask_go', { room: 'r', agent: 'lead', action: 'push it' })
  const out = reply(w.hook('go lead'))
  assert.equal(out.decision, 'block'); assert.match(out.reason, /1 request/); assert.match(out.reason, /phone/)
  assert.equal(w.grants.status(a.id, 'manual:s1').status, 'waiting')
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.grants.dir, 'typed.json'), 'utf8')).name, 'lead')
  assert.match(reply(w.hook('GO lead')).reason, /1 request/)
})
test('go <name> in the session\'s own tab reaches it, and its requests leave the page without a go', async t => {
  const w = await world(t)
  await w.service.call('join_room', { room: 'r', agent: 'other', session: { id: 's2', runtime: 'manual' } })
  const mine = await w.service.call('ask_go', { room: 'r', agent: 'lead', action: 'push it', commands: ['git push'], cwd: w.projectRoot })
  const theirs = await w.service.call('ask_go', { room: 'r', agent: 'other', action: 'merge it' })
  const say = (prompt, session) => reply(w.cli(['prompt'], { session_id: session, cwd: w.projectRoot, prompt }))
  // Another tab: as before, nothing passes and nothing changes.
  assert.equal(say('go lead', 'manual:s2').decision, 'block'); assert.equal(w.grants.status(mine.id, 'manual:s1').status, 'waiting')
  const out = say('go lead', 'manual:s1')
  assert.equal(out.decision, undefined); assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  const text = out.hookSpecificOutput.additionalContext
  assert.ok(text.includes(mine.id) && text.includes('git push') && !text.includes(theirs.id), text)
  const after = w.grants.status(mine.id, 'manual:s1'); assert.deepEqual([after.status, after.verified], ['withdrawn', false])
  assert.equal(w.grants.status(theirs.id, 'manual:s2').status, 'waiting')
  // The guards still hold: a typed go is not a phone go.
  assert.equal(w.cli(['check', 'pushes'], { session_id: 'manual:s1', tool_use_id: 'u', cwd: w.projectRoot, tool_input: { command: 'git push' } }).status, 1)
  assert.match(say('go lead', 'manual:s1').hookSpecificOutput.additionalContext, /No request of yours was open/)
  // A standing go and a stop work as before, in this tab too.
  assert.equal(say('go lead standing 3h', 'manual:s1').decision, 'block'); assert.equal(say('stop lead', 'manual:s1').decision, 'block')
})
test('ordinary prompts pass untouched', async t => {
  const w = await world(t)
  for (const p of ['go ahead', 'go nobody', 'go lead and push it', 'please go lead', 'fix "prompt":"go lead" in x', 'stop everything', 'go for it', 'x'.repeat(9000), 'γεια', 'go lead\nthen more']) {
    const r = w.hook(p); assert.equal(r.status, 0); assert.equal(r.stdout, '', p.slice(0, 40))
  }
})
test('go <name> standing raises one request to confirm, and stop ends the go', async t => {
  const w = await world(t)
  assert.match(reply(w.hook('go lead standing 3h for pushes')).reason, /phone/); w.hook('go lead standing 3h for pushes')
  const list = w.grants.list(); assert.equal(list.length, 1); assert.deepEqual([list[0].kind, list[0].ms, list[0].session, list[0].scope], ['standing', 3 * 3600_000, 'manual:s1', ['pushes']])
  const phone = testPhone(); w.grants.addKey({ id: phone.id, key: phone.key, host: phone.host, origin: phone.origin, name: 'P' })
  const payload = w.grants.payload([{ id: list[0].id, hash: askHash(list[0]) }]); w.grants.approve({ payload, assertion: phone.sign(payload) })
  const call = { session_id: 'manual:s1', tool_use_id: 'u', cwd: w.projectRoot, tool_input: { command: 'git push' } }
  assert.equal(w.cli(['check', 'pushes'], call).status, 0)
  assert.equal(w.cli(['check', 'merges'], call).status, 1)
  assert.equal(reply(w.hook('stop lead')).decision, 'block')
  assert.equal(w.cli(['check', 'pushes'], call).status, 1)
})
test('a go or stop that could not be checked is never passed on as a prompt', { skip: !fs.existsSync(HOOK) && 'the installer writes its own hook' }, t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-hook-'))); t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  for (const sub of ['hooks', 'server']) fs.mkdirSync(path.join(dir, sub))
  fs.copyFileSync(HOOK, path.join(dir, 'hooks', 'prompt.sh'))
  const run = (prompt, env = process.env) => spawnSync('sh', [path.join(dir, 'hooks', 'prompt.sh').replaceAll('\\', '/')], { input: JSON.stringify({ prompt }), env: { ...env, AGENT_CHAT_STATE_ROOT: path.join(dir, 'state') }, encoding: 'utf8' })
  fs.writeFileSync(path.join(dir, 'server', 'go-cli.mjs'), "throw new Error('damaged')")
  for (const p of ['stop lead', 'go lead', 'stop  lead ', 'go lead standing 3h']) { const out = reply(run(p)); assert.equal(out?.decision, 'block', p); assert.match(out.reason, /could not/) }
  for (const p of ['stop the server please', 'go on and fix it']) assert.equal(reply(run(p)), null, p)
})
test('a standing go that cannot be read says how to write it', async t => {
  const w = await world(t)
  assert.match(reply(w.hook('go lead standing')).reason, /standing 3h/)
  assert.equal(w.grants.list().length, 0)
})
test('check fails closed on bad input', async t => {
  const w = await world(t)
  for (const bad of ['', 'nope', '{}', 'null']) assert.equal(w.cli(['check', 'pushes'], bad).status, 1)
})
test('set-up: page address, enroll code, moving a key to the other machine', async t => {
  const w = await world(t), phone = testPhone()
  assert.equal(w.cli(['page', 'http://x.example', 'me@example.com']).status, 1)
  assert.equal(w.cli(['page', 'https://mac.example.ts.net', 'me@example.com']).status, 0)
  assert.match(w.cli(['enroll']).stdout, /[A-Z2-9]{4}-[A-Z2-9]{4}/)
  w.grants.addKey({ id: phone.id, key: phone.key, host: phone.host, origin: phone.origin, name: 'Pixel' })
  const code = /ackey1\.\S+/.exec(w.cli(['keys']).stdout)[0], other = await world(t)
  assert.equal(other.cli(['trust', code]).status, 0); assert.equal(other.grants.keys()[0].id, phone.id)
  assert.equal(other.cli(['trust', 'ackey1.junk']).status, 1)
  assert.equal(other.cli(['untrust', phone.id]).status, 0); assert.equal(other.grants.keys().length, 0)
})
test('a go or stop that fails, or names nobody, never reaches the model as a prompt', async t => {
  const w = await world(t)
  assert.match(reply(w.hook('go leed-x')).reason, /no session is called leed-x; nothing was approved/)
  await w.service.call('ask_go', { room: 'r', agent: 'lead', action: 'push it' })
  assert.match(reply(w.hook('  go lead')).reason, /1 request/)
  fs.writeFileSync(path.join(w.grants.dir, 'state.json'), '{damaged')
  const out = reply(w.hook('stop lead')); assert.equal(out.decision, 'block'); assert.match(out.reason, /nothing was stopped/)
})
test('a second passkey is not trusted from the command line alone', async t => {
  const w = await world(t), code = p => 'ackey1.' + Buffer.from(JSON.stringify({ id: p.id, key: p.key, host: p.host, origin: p.origin, name: 'x' })).toString('base64url'), one = testPhone(), two = testPhone()
  assert.match(w.cli(['trust', code(one)]).stdout, /^trusted/)
  assert.match(w.cli(['trust', code(two)]).stdout, /Not trusted yet/); assert.equal(w.grants.keys().length, 1)
  w.cli(['untrust', one.id]); w.cli(['trust', code(two)]); assert.equal(w.grants.keys().length, 0)
})

// ask: a job with no session asks for a go on the phone and waits (LIVE-INSTALL-DESIGN.md decisions 5 and 14).
const { askGo } = await import('./go-cli.mjs')
function fakeGrants(statuses) {
  const calls = { asks: [], status: [], withdrawn: [] }
  return { calls,
    ask(ask) { calls.asks.push(ask); return { ...ask, id: 'g-aaaaaaaa' } },
    status(id, session, { use = false } = {}) { calls.status.push({ id, session, use }); const status = statuses.length > 1 ? statuses.shift() : statuses[0]; return { id, status, verified: status === 'granted' } },
    withdraw(id, session) { calls.withdrawn.push({ id, session }); return { id, status: 'withdrawn' } } }
}
test('ask: approved only once grant_status says verified, and the go is spent', async () => {
  const grants = fakeGrants(['waiting', 'waiting', 'granted'])
  assert.deepEqual(await askGo({ title: 'Install agent-chat 2.2.0', detail: 'Force-park 2 busy tabs, or abort?', timeoutMs: 5000, pollMs: 1, grants }), { result: 'approved', grantId: 'g-aaaaaaaa' })
  const [ask] = grants.calls.asks
  assert.deepEqual(ask.commands, []); assert.equal(ask.cwd, undefined)
  assert.match(ask.action, /Install agent-chat 2\.2\.0/); assert.match(ask.action, /Force-park 2 busy tabs/)
  assert.equal(ask.name, 'install'); assert.match(ask.session, /^install-job:/)
  assert.equal(grants.calls.status.at(-1).use, true); assert.equal(grants.calls.withdrawn.length, 0)
})
test('ask: no answer in time is a timeout, and the request is withdrawn', async () => {
  const grants = fakeGrants(['waiting'])
  assert.deepEqual(await askGo({ title: 'T', detail: 'D', timeoutMs: 30, pollMs: 2, grants }), { result: 'timeout', grantId: 'g-aaaaaaaa' })
  assert.deepEqual(grants.calls.withdrawn, [{ id: 'g-aaaaaaaa', session: grants.calls.asks[0].session }])
})
test('ask: a request that ended without an answer is a timeout', async () => {
  for (const ended of ['withdrawn', 'stopped', 'expired']) {
    const grants = fakeGrants(['waiting', ended])
    assert.equal((await askGo({ title: 'T', detail: 'D', timeoutMs: 5000, pollMs: 1, grants })).result, 'timeout', ended)
  }
})
test('ask: a deny on the phone ends the wait at once', async t => {
  const w = await world(t), waiting = askGo({ title: 'T', detail: 'D', timeoutMs: 5000, pollMs: 5, grants: w.grants })
  let open; while (!(open = w.grants.list()[0])) await new Promise(r => setTimeout(r, 5))
  w.grants.deny(open.id); assert.deepEqual(await waiting, { result: 'denied', grantId: open.id })
  assert.equal(w.grants.status(open.id, open.session).status, 'denied')
})
test('ask from the command line: a deny exits 1 with its JSON line', async t => {
  const w = await world(t), stop = setInterval(() => { const open = w.grants.list()[0]; if (open) w.grants.deny(open.id) }, 20); t.after(() => clearInterval(stop))
  const r = await w.cliAsync(['ask', '--title', 'T', '--detail', 'D', '--timeout-ms', '15000'])
  assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).result, 'denied')
})
test('ask: a go the spend no longer verifies keeps waiting, then times out', async () => {
  let n = 0
  const grants = fakeGrants(['waiting']); grants.status = (id, session, { use = false } = {}) => (n++, { id, status: use ? 'stopped' : 'granted', verified: !use })
  assert.equal((await askGo({ title: 'T', detail: 'D', timeoutMs: 30, pollMs: 2, grants })).result, 'timeout')
})
test('ask with real grants: shows on the page, a phone signature approves it, and it lets no command run', async t => {
  const w = await world(t), phone = testPhone(); w.grants.addKey({ id: phone.id, key: phone.key, host: phone.host, origin: phone.origin, name: 'P' })
  const waiting = askGo({ title: 'Install agent-chat 2.2.0', detail: '20 min passed, 2 tabs are busy: force or abort?', timeoutMs: 5000, pollMs: 5, grants: w.grants })
  let open; while (!(open = w.grants.list()[0])) await new Promise(r => setTimeout(r, 5))
  assert.deepEqual([open.kind, open.name, open.status, open.commands], ['once', 'install', 'waiting', []])
  const payload = w.grants.payload([{ id: open.id, hash: askHash(open) }]); w.grants.approve({ payload, assertion: phone.sign(payload) })
  assert.deepEqual(await waiting, { result: 'approved', grantId: open.id })
  assert.equal(w.grants.status(open.id, open.session).status, 'used')
  assert.equal(w.grants.check({ session: open.session, tool_use_id: 'u', cwd: w.projectRoot, command: 'rm -rf /', classes: [] }), false)
})
test('ask with real grants: a forged confirmation approves nothing, and the timeout closes the request', async t => {
  const w = await world(t), phone = testPhone(), stranger = testPhone(); w.grants.addKey({ id: phone.id, key: phone.key, host: phone.host, origin: phone.origin, name: 'P' })
  const waiting = askGo({ title: 'T', detail: 'D', timeoutMs: 200, pollMs: 5, grants: w.grants })
  let open; while (!(open = w.grants.list()[0])) await new Promise(r => setTimeout(r, 5))
  const payload = w.grants.payload([{ id: open.id, hash: askHash(open) }])
  assert.throws(() => w.grants.approve({ payload, assertion: { ...stranger.sign(payload), id: phone.id } }), /signature/)
  assert.equal((await waiting).result, 'timeout')
  assert.equal(w.grants.status(open.id, open.session).status, 'withdrawn'); assert.equal(w.grants.list().length, 0)
  assert.throws(() => w.grants.approve({ payload, assertion: phone.sign(payload) }), /no longer open/)
})
test('ask from the command line: one JSON line, exit 2 on timeout, bad input exits 1', async t => {
  const w = await world(t)
  const r = w.cli(['ask', '--title', 'Install agent-chat', '--detail', 'force or abort?', '--timeout-ms', '300'])
  assert.equal(r.status, 2, r.stderr)
  const out = JSON.parse(r.stdout); assert.equal(out.result, 'timeout'); assert.match(out.grantId, /^g-[a-z2-7]{8}$/)
  assert.equal(r.stdout.trim().split('\n').length, 1); assert.equal(w.grants.list().length, 0)
  assert.equal(w.cli(['ask', '--title', 'x', '--timeout-ms', 'soon']).status, 1)
  assert.equal(w.cli(['ask', '--detail', 'x', '--timeout-ms', '10']).status, 1)
})
