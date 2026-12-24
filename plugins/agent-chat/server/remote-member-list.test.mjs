// 2026-12-23: the hub came back and sent the other device's whole member list. The daemon stored it one
// row at a time, each a full state transaction, and answered nobody for 12 minutes.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { serveHub, createInvite } from './hub.mjs'
import { pair, loadDevice, deviceRequest } from './device.mjs'
import { createSync } from './sync.mjs'
import { createStore } from './store.mjs'
import { execFileSync } from 'node:child_process'

const row = (n, extra = {}) => ({ alias: `Lane-${n}`, device: 'mac', device_name: 'mac', participant: `p${n}`, joined: true, runtime: 'claude', ...extra })
const until = async (check, what, ms = 15_000) => {
  const end = Date.now() + ms
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 30)) }
}
const tmp = t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-members-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

test('a list stored together ends in the same rows as one by one, last row of a name winning', t => {
  const dir = tmp(t), rows = [row(1), row(2), row(3, { joined: false }), row(2, { released: true }), { ...row(1), alias: 'LANE-1', participant: 'p9' }]
  const [one, all] = ['one', 'all'].map(name => {
    const projectRoot = path.join(dir, name); fs.mkdirSync(projectRoot)
    const store = createStore({ root: path.join(dir, `${name}-chats`), projectRoot })
    for (const room of ['a', 'b']) store.adoptSharedRoom({ room, title: room, project: 'example.com/o/r' })
    return store
  })
  for (const room of ['a', 'b']) for (const r of rows) one.setRemoteMember(room, r)
  all.setRemoteMembers(['a', 'b'].flatMap(room => rows.map(r => ({ ...r, room }))))
  for (const room of ['a', 'b']) assert.deepEqual(all.remoteMembers(room), one.remoteMembers(room))
  assert.deepEqual(all.remoteMembers('a').map(r => [r.alias, r.participant]), [['LANE-1', 'p9'], ['Lane-3', 'p3']])
})

test('a bad room name in the list stores nothing', t => {
  const dir = tmp(t), store = createStore({ root: path.join(dir, 'chats'), projectRoot: dir })
  store.adoptSharedRoom({ room: 'a', title: 'a', project: 'example.com/o/r' })
  assert.throws(() => store.setRemoteMembers([{ ...row(1), room: 'a' }, { ...row(2), room: '../x' }]))
  assert.deepEqual(store.remoteMembers('a'), [])
})

test('the list of a device arrives in a few transactions, and a busy lock brings the same rows again', { timeout: 60_000 }, async t => {
  // Not tmp(): the engine and the hub must stop before their folder goes.
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-members-')))
  const hubDir = path.join(base, 'hub'), key = 'github.com/dimokol/desk', count = 40
  let engine
  t.after(async () => { await engine?.stop(); await running.close(); fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }) })
  const running = serveHub({ dir: hubDir, listen: [{ host: '127.0.0.1', port: 0 }] })
  const [{ port }] = await running.ready
  const state = {}
  for (const name of ['mac', 'pc']) {
    state[name] = path.join(base, name); fs.mkdirSync(state[name], { mode: 0o700 })
    await pair(state[name], createInvite(hubDir, { address: `127.0.0.1:${port}` }), { name })
  }
  const mac = loadDevice(state.mac)
  await deviceRequest(mac, 'POST', '/v1/projects', { project: key })
  await deviceRequest(mac, 'POST', '/v1/rooms', { project: key, room: 'desk', title: 'desk' })
  for (let n = 0; n < count; n++) await deviceRequest(mac, 'POST', '/v1/members', { project: key, room: 'desk', alias: `Lane-${n}`, participant: `p${n}`, joined: true, runtime: 'claude' })

  const projectRoot = path.join(base, 'desk'); fs.mkdirSync(projectRoot)
  execFileSync('git', ['init', '-q'], { cwd: projectRoot }); execFileSync('git', ['remote', 'add', 'origin', `https://${key}`], { cwd: projectRoot })
  const store = createStore({ root: path.join(base, 'pc-chats'), projectRoot, stateRoot: state.pc })
  const real = store.setRemoteMembers.bind(store), batches = []
  store.setRemoteMembers = rows => {
    batches.push(rows.length)
    if (batches.length === 1) throw Object.assign(new Error('database is locked'), { errcode: 5 })
    return real(rows)
  }
  engine = createSync({ stateRoot: state.pc, chatRoot: path.join(base, 'pc-chats'), drainWaitS: 1, retryMs: 100 })
  engine.start()
  await engine.addProject(projectRoot, store)
  await until(() => store.sharedRoom('desk') && store.remoteMembers('desk').length === count, 'the whole list')
  assert.ok(batches.length <= 6, `${count} rows took ${batches.length} transactions`)
})
