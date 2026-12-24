// 2026-12-23: every tab of the shared daemon went through the whole room for each post and read the
// project state once per member: 12 tabs, about 200 reads and 12 s of CPU per post.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createStore } from './store.mjs'
import { createService, openConnection } from './server.mjs'

const until = async (check, what, ms = 20_000) => {
  const end = Date.now() + ms
  for (;;) { const value = check(); if (value) return value; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 20)) }
}
const settle = (ms = 400) => new Promise(r => setTimeout(r, ms))
const rung = { attempted: true, status: 'rung' }
let keys = 0

// count tabs of one daemon, each with its own store, and members Tab-0.. joined through them.
async function daemon(t, count, { deliver = () => rung, members = count } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-watch-')))
  const projectRoot = path.join(base, 'p'); fs.mkdirSync(projectRoot)
  const options = { root: path.join(base, 'chats'), projectRoot, stateRoot: path.join(base, 'state') }
  const outside = createStore(options), rings = [], watchKey = `test-${keys++}`
  outside.createRoom({ room: 'room', title: 'Room' })
  const tabs = Array.from({ length: count }, (_, tab) => createService({ store: createStore(options), env: {}, watchKey, adapters: {
    async deliver(input) { rings.push(...input.messages.map(m => ({ tab, agent: input.agent, id: m.id }))); return deliver(input, tab) },
  } }))
  t.after(async () => { tabs.forEach(tab => tab.close()); await settle(50); fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }) })
  for (let n = 0; n < members; n++) await tabs[n % count].call('join_room', { room: 'room', agent: `Tab-${n}`, session: { id: `tab-${n}`, runtime: 'manual' } })
  await settle()
  return { options, outside, tabs, rings, post: (to, message = 'hi') => outside.post({ room: 'room', from: 'Script', to, message, ...(to === 'all' ? { urgent: true } : {}) }).message_id,
    status: id => outside.deliveryStatus({ room: 'room' }).filter(row => row.message_id === id) }
}

test('the state reads of one post do not grow with the tabs or the members', async t => {
  const reads = async (tabs, members) => {
    const f = await daemon(t, tabs, { members })
    const real = fs.readFileSync
    let count = 0
    fs.readFileSync = (file, ...rest) => { if (String(file) === f.outside.statePath) count++; return real(file, ...rest) }
    try { await f.tabs[0].call('post', { room: 'room', from: 'Tab-0', to: 'Tab-1', message: 'one' }); await settle(800) } finally { fs.readFileSync = real }
    assert.equal(f.rings.length, 1)
    return count
  }
  const few = await reads(2, 2), many = await reads(10, 10)
  // The log change can arrive as one or a few events, each at most one pass of two reads.
  assert.ok(many <= few + 6, `${few} reads with 2 tabs, ${many} with 10`)
  assert.ok(many <= 24, `${many} reads for one post`)
})

test('a post and a leave made by another process are seen', async t => {
  const f = await daemon(t, 3), url = JSON.stringify(new URL('./store.mjs', import.meta.url).href)
  const run = code => promisify(execFile)(process.execPath, ['--input-type=module', '-e', `import { createStore } from ${url}
const store = createStore(${JSON.stringify(f.options)}); ${code}`], { env: process.env })
  await run(`store.post({ room: 'room', from: 'Script', to: 'Tab-1', message: 'from outside' })`)
  await until(() => f.rings.length, 'the ring')
  assert.equal(f.rings[0].agent, 'Tab-1')
  await run(`store.leave({ room: 'room', agent: 'Tab-2', sessionId: 'tab-2' })
store.post({ room: 'room', from: 'Script', to: 'Tab-2', message: 'gone' }); store.post({ room: 'room', from: 'Script', to: 'Tab-0', message: 'here' })`)
  await until(() => f.rings.length > 1, 'the second ring')
  await settle()
  assert.deepEqual(f.rings.map(ring => ring.agent), ['Tab-1', 'Tab-0'])
  assert.equal((await f.tabs[1].call('inbox', { room: 'room', agent: 'Tab-1' }))[0].message, 'from outside')
})

test('a burst rings every recipient, and nothing twice', async t => {
  const f = await daemon(t, 6), direct = Array.from({ length: 5 }, (_, n) => [`Tab-${n}`, f.post(`Tab-${n}`)])
  const all = f.post('all')
  await until(() => new Set(f.rings.map(ring => ring.agent)).size === 6, 'a ring for each recipient')
  await settle()
  const pairs = f.rings.map(ring => `${ring.agent} ${ring.id}`)
  assert.equal(new Set(pairs).size, pairs.length)
  for (const [agent, id] of direct) assert.ok(pairs.includes(`${agent} ${id}`), `${agent} was rung for its mail`)
  assert.equal(f.status(all).length, 6)
  for (const { agent } of f.status(all)) {
    const n = Number(agent.slice(4)), box = await f.tabs[n].call('inbox', { room: 'room', agent })
    assert.ok(box.some(mail => mail.message_id === all), `${agent} has the broadcast`)
  }
})

test('mail survives the tab that would ring it closing first', async t => {
  const f = await daemon(t, 3)
  const id = f.post('Tab-2')
  f.tabs[0].close()
  await until(() => f.rings.length, 'the ring')
  await settle()
  assert.deepEqual(f.rings.map(({ tab, ...ring }) => ring), [{ agent: 'Tab-2', id }])
  assert.equal(f.rings[0].tab, 1)
})

test('mail survives the ringing tab closing in the middle, when nothing was sent', async t => {
  let release
  const f = await daemon(t, 3, { deliver: (_input, tab) => tab === 0 ? new Promise(resolve => { release = resolve }) : rung })
  const id = f.post('Tab-2')
  await until(() => release, 'the first tab to ring')
  f.tabs[0].close()
  release({ attempted: false, status: 'pending', reason: 'deadline' })
  await until(() => f.rings.length === 2, 'another tab to ring it')
  await settle()
  assert.deepEqual(f.rings, [{ tab: 0, agent: 'Tab-2', id }, { tab: 1, agent: 'Tab-2', id }])
  assert.equal(f.status(id)[0].status, 'notified')
})

test('a ring that may have arrived is not repeated by another tab', async t => {
  const f = await daemon(t, 3, { deliver: () => ({ attempted: true, status: 'pending', reason: 'write_uncertain' }) })
  const id = f.post('Tab-2')
  await until(() => f.rings.length, 'the ring')
  await settle()
  assert.equal(f.rings.length, 1)
  assert.equal(f.status(id)[0].status, 'dispatching')
})

test('a slow recipient does not hold back mail that comes later', async t => {
  let release
  const f = await daemon(t, 3, { deliver: input => input.agent === 'Tab-1' ? new Promise(resolve => { release = resolve }) : rung })
  f.post('Tab-1')
  await until(() => release, 'the slow ring')
  f.post('Tab-2')
  await until(() => f.rings.some(ring => ring.agent === 'Tab-2'), 'the later ring')
  release(rung)
  await settle()
  assert.equal(f.rings.length, 2)
})

test('connections of one project watch its logs once; other wake settings watch for themselves', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-watch-')))
  const cwd = path.join(base, 'p'); fs.mkdirSync(cwd)
  const env = { AGENT_CHAT_ROOT: path.join(base, 'chats'), AGENT_CHAT_STATE_ROOT: path.join(base, 'state') }
  const open = [], real = fs.watch
  let watches = 0
  fs.watch = (dir, options, ...rest) => { if (options?.recursive) watches++; return real(dir, options, ...rest) }
  t.after(async () => { fs.watch = real; open.forEach(({ service }) => service.close()); await settle(50); fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }) })
  const connect = async (extra = {}) => { open.push(await openConnection({ env: { ...env, ...extra }, proc: { pid: process.pid, ppid: process.ppid, cwd }, scopeOf: async () => cwd })) }
  await connect()
  open[0].store.createRoom({ room: 'room', title: 'Room' })
  await connect(); await connect()
  assert.equal(watches, 1)
  await connect({ AGENT_CHAT_WAKE_DIR: path.join(base, 'wake-2') })
  assert.equal(watches, 2)
})
