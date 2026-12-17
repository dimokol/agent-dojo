// The command behind the prompt hook ("go <name>", "stop <name>") and behind the guards.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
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
  // A release folder has no hooks/ beside it: there the installer's own hook runs the same command.
  const hook = prompt => fs.existsSync(HOOK) ? spawnSync('sh', [HOOK.replaceAll('\\', '/')], { input: JSON.stringify({ session_id: 'x', cwd: projectRoot, prompt }), env, encoding: 'utf8' }) : cli(['prompt'], { session_id: 'x', cwd: projectRoot, prompt })
  return { base, projectRoot, stateRoot, chatRoot, service, cli, hook, grants: grantsFor({ stateRoot, chatRoot }) }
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
