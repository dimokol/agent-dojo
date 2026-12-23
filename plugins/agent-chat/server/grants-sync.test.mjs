// A request raised on the PC reaches the Mac's approval page through the hub, the go given there
// comes back, and the PC session that asked is woken in its own room.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { serveHub, createInvite } from './hub.mjs'
import { pair } from './device.mjs'
import { createSync } from './sync.mjs'
import { createStore } from './store.mjs'
import { createService } from './server.mjs'
import { grantsFor } from './grants-local.mjs'
import { askHash } from './grants.mjs'
import { testPhone } from './test-phone.mjs'

const until = async (check, what, ms = 10_000) => { const end = Date.now() + ms; for (;;) { const v = await check(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise(r => setTimeout(r, 40)) } }

test('a PC request is approved on the Mac and wakes the PC session', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-grants-sync-')))
  const hubDir = path.join(base, 'hub'), running = serveHub({ dir: hubDir, listen: [{ host: '127.0.0.1', port: 0 }] })
  const [address] = await running.ready, d = {}, stops = []
  t.after(async () => { for (const s of stops) await s(); await running.close(); fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }) })
  for (const name of ['mac', 'pc']) {
    const dir = path.join(base, name), stateRoot = path.join(dir, 'state'), chatRoot = path.join(dir, 'chats'), projectRoot = path.join(dir, 'tools')
    fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700); fs.mkdirSync(projectRoot)
    await pair(stateRoot, createInvite(hubDir, { address: `127.0.0.1:${address.port}` }), { name })
    const sync = createSync({ stateRoot, chatRoot, drainWaitS: 1, retryMs: 100 }); sync.start(); stops.push(() => sync.stop())
    const store = createStore({ root: chatRoot, projectRoot, stateRoot }), service = createService({ store, sync, adapters: { async deliver() { return { status: 'accepted', attempted: true } } }, env: {} })
    stops.push(() => service.close())
    d[name] = { service, grants: grantsFor({ stateRoot, chatRoot }), projectRoot }
  }
  const phone = testPhone()
  for (const x of Object.values(d)) x.grants.addKey({ id: phone.id, key: phone.key, host: phone.host, origin: phone.origin, name: 'Pixel' })
  const call = (tool, args) => d.pc.service.call(tool, { room: 'work', agent: 'lead', ...args })
  await d.pc.service.call('create_room', { room: 'work', title: 'Work' })
  await call('join_room', { session: { id: 'one', runtime: 'manual' } })
  const asked = await call('ask_go', { action: 'push feat/x', commands: ['git push origin feat/x'], cwd: d.pc.projectRoot })
  assert.equal(asked.status, 'waiting')
  const shown = await until(() => d.mac.grants.list().find(x => x.id === asked.id), 'the request on the Mac')
  assert.equal(shown.device_name, 'pc'); assert.equal(shown.name, 'lead')
  const payload = d.mac.grants.payload([{ id: shown.id, hash: askHash(shown) }])
  d.mac.grants.approve({ payload, assertion: phone.sign(payload) })
  await until(async () => (await call('grant_status', { id: asked.id })).verified, 'the go on the PC')
  const mail = await until(async () => { const m = await call('inbox', {}); return m.length && m }, 'the wake message')
  assert.match(mail[0].message, new RegExp(asked.id)); assert.equal(mail[0].to, 'lead')
  const no = await call('ask_go', { action: 'deploy' })
  await until(() => d.mac.grants.list().some(x => x.id === no.id), 'the second request on the Mac')
  d.mac.grants.deny(no.id, 'not today')
  const answer = await until(async () => { const s = await call('grant_status', { id: no.id }); return s.status !== 'waiting' && s }, 'the deny on the PC')
  assert.equal(answer.status, 'denied'); assert.equal(answer.verified, false); assert.equal(answer.reason, 'not today')
  await until(async () => (await call('inbox', {})).some(m => m.to === 'lead' && m.message.includes(`${no.id} was answered`)), 'the wake message for the deny')
  const long = d.pc.grants.askStanding({ name: 'lead', project: 'tools', room: 'work', session: 'manual:one', ms: 3600_000, project_root: d.pc.projectRoot }); d.pc.grants.deny(long.id)
  await until(async () => (await call('inbox', {})).some(m => m.message.startsWith(`Request ${long.id} was answered`)), 'the wake message for a denied standing go')
  const second = await call('ask_go', { action: 'another' })
  assert.deepEqual(await call('withdraw_go', { id: second.id }), { id: second.id, status: 'withdrawn' })
  await until(() => !d.mac.grants.list().some(x => x.id === second.id), 'the withdrawal on the Mac')
})
test('asking needs a joined name, and unpaired machines work alone', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-grants-solo-')))
  const projectRoot = path.join(base, 'p'); fs.mkdirSync(projectRoot)
  const store = createStore({ root: path.join(base, 'chats'), projectRoot, stateRoot: path.join(base, 'state') }), service = createService({ store, adapters: {}, env: {} }); t.after(() => { service.close(); fs.rmSync(base, { recursive: true, force: true }) })
  await assert.rejects(service.call('ask_go', { room: 'r', agent: 'x', action: 'y' }))
  await service.call('create_room', { room: 'r', title: 'R' }); await service.call('join_room', { room: 'r', agent: 'x', session: { id: 'a', runtime: 'manual' } })
  const a = await service.call('ask_go', { room: 'r', agent: 'x', action: 'y' })
  assert.equal((await service.call('grant_status', { room: 'r', agent: 'x', id: a.id })).status, 'waiting')
  await assert.rejects(service.call('ask_go', { room: 'r', agent: 'x', action: 'y', commands: ['ls'] }), /cwd/)
})
