// The daemon answers a bridge's hello before it opens the connection: opening runs git and the
// store's folder checks, which on a busy machine (a mass tab restore) took longer than a bridge
// waits for that answer, and the bridge then gave up on a daemon that was up.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { startDaemon, daemonFolderPrivate } from './daemon.mjs'
import { openDaemonConnection, STARTING } from './server.mjs'
import { WIN } from './test-platform.mjs'

function fixture(t, open, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acd-open-'))
  if (!WIN) fs.chmodSync(root, 0o700)
  for (const name of ['state', 'chats', 'proj']) fs.mkdirSync(path.join(root, name), { mode: 0o700 })
  execFileSync('git', ['init', '-q'], { cwd: path.join(root, 'proj') })
  const socketPath = path.join(root, 'state', 'd', 'x.sock')
  const daemon = startDaemon(socketPath, { idleMs: 60_000, exit: () => {}, open, ...options })
  const sockets = []
  // Windows can still hold a store file open for a moment; the suite's temp folder goes at the end.
  t.after(() => { sockets.forEach(socket => socket.destroy()); daemon.stop('test done'); try { fs.rmSync(root, { recursive: true, force: true }) } catch {} })
  const env = { AGENT_CHAT_ROOT: path.join(root, 'chats'), AGENT_CHAT_STATE_ROOT: path.join(root, 'state') }
  const connect = async (extraEnv = {}) => {
    // Listening, and on Windows the key file written (the listen callback writes it).
    while (!fs.existsSync(socketPath)) await new Promise(resolve => setTimeout(resolve, 10))
    const where = WIN ? JSON.parse(fs.readFileSync(socketPath, 'utf8')) : { pipe: socketPath }
    const socket = await new Promise(resolve => { const c = net.createConnection(where.pipe, () => resolve(c)) })
    sockets.push(socket)
    let buffer = ''; const replies = []; let wake = null
    socket.on('data', chunk => { buffer += chunk; let i; while ((i = buffer.indexOf('\n')) >= 0) { replies.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1); wake?.() } })
    const next = () => replies.length ? Promise.resolve(replies.shift()) : new Promise(resolve => { wake = () => { wake = null; resolve(replies.shift()) } })
    socket.write(JSON.stringify({ v: 1, pid: process.pid, ppid: process.ppid, cwd: path.join(root, 'proj'), ...(WIN ? { key: where.key } : {}), env: { ...env, ...extraEnv } }) + '\n')
    const send = message => socket.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
    return { next, send }
  }
  return { connect, socketPath, daemon }
}
const initialize = { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }

test('daemon: the hello is answered while the connection is still opening, and calls sent meanwhile are answered once it is open', async t => {
  let release, opened = false
  const gate = new Promise(resolve => { release = resolve })
  const fx = fixture(t, async options => { await gate; opened = true; return openDaemonConnection(options) })
  const tab = await fx.connect()
  assert.deepEqual(await tab.next(), { ok: true })
  assert.equal(opened, false)
  tab.send(initialize)
  release()
  const reply = await tab.next()
  assert.equal(reply.id, 1)
  assert.match(reply.result.instructions, /^Project proj\./)
})

test('daemon: while the connection opens, the tool list is answered at once and initialize after its wait, without the project', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const fx = fixture(t, async options => { await gate; return openDaemonConnection(options) }, { initializeWaitMs: 100 })
  const tab = await fx.connect()
  assert.deepEqual(await tab.next(), { ok: true })
  tab.send({ id: 1, method: 'tools/list' })
  assert.ok((await tab.next()).result.tools.length > 5)
  tab.send(initialize)
  const init = await tab.next()
  assert.equal(init.id, 1)
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: true } })
  assert.doesNotMatch(init.result.instructions, /^Project/)
  assert.match(init.result.instructions, /^Join a room/)
  tab.send({ id: 2, method: 'tools/call', params: { name: 'list_rooms', arguments: {} } })
  release()
  // Answered once open; initialize is not answered a second time.
  assert.deepEqual(await tab.next(), { jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: '[]' }] } })
})

test('daemon: a failed open answers the call that waited, and a later call opens again and works', async t => {
  let tries = 0
  const fx = fixture(t, async options => { if (++tries === 1) throw new Error('Project scope unavailable'); return openDaemonConnection(options) }, { reopenMs: 50 })
  const tab = await fx.connect()
  assert.deepEqual(await tab.next(), { ok: true })
  tab.send({ id: 1, method: 'tools/call', params: { name: 'list_rooms', arguments: {} } })
  assert.deepEqual((await tab.next()).result, { isError: true, content: [{ type: 'text', text: STARTING }] })
  tab.send(initialize)
  assert.match((await tab.next()).result.instructions, /^Join a room/)
  await new Promise(resolve => setTimeout(resolve, 80))
  // This call starts the second open and still gets the reason; the one after it is served.
  tab.send({ id: 2, method: 'tools/call', params: { name: 'list_rooms', arguments: {} } })
  assert.equal((await tab.next()).result.isError, true)
  tab.send({ id: 3, method: 'tools/call', params: { name: 'list_rooms', arguments: {} } })
  assert.deepEqual(await tab.next(), { jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: '[]' }] } })
  assert.equal(tries, 2)
})

test('daemon: calls inside the wait after a failed open do not open again', async t => {
  let tries = 0
  const fx = fixture(t, async () => { tries++; throw new Error('Project scope unavailable') }, { reopenMs: 60_000 })
  const tab = await fx.connect()
  assert.deepEqual(await tab.next(), { ok: true })
  for (let id = 1; id <= 5; id++) {
    tab.send({ id, method: 'tools/call', params: { name: 'list_rooms', arguments: {} } })
    assert.equal((await tab.next()).result.isError, true)
  }
  assert.equal(tries, 1)
})

test('daemon: a second daemon on a held lock stops before its folder check', async t => {
  const fx = fixture(t, undefined)
  await fx.connect()
  let checked = false
  assert.equal(startDaemon(fx.socketPath, { exit: () => {}, folderPrivate: async () => { checked = true; return true } }), null)
  assert.equal(checked, false)
})

test('daemon: nothing listens while the folder is not private, and a loose answer is asked again for a while', async t => {
  const answers = [false, false, true]
  let asked = 0
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acd-folder-'))
  if (!WIN) fs.chmodSync(dir, 0o700)
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  assert.equal(await daemonFolderPrivate(dir, { check: async () => answers[asked++], pause: async () => {} }), true)
  assert.equal(asked, 3)
  assert.equal(await daemonFolderPrivate(dir, { check: async () => false, waitMs: 0, pause: async () => {} }), false)
  let stopped = false
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acd-loose-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const socketPath = path.join(root, 'd', 'x.sock')
  const daemon = startDaemon(socketPath, { exit: () => { stopped = true }, folderPrivate: async () => false })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(stopped, true)
  assert.equal(daemon.server.listening, false)
  assert.equal(fs.existsSync(socketPath), false)
})

test('daemon: a legacy override is still refused before the hello is answered, so the bridge prints why', async t => {
  let called = false
  const fx = fixture(t, async options => { called = true; return openDaemonConnection(options) })
  const tab = await fx.connect({ AGENT_CHAT_PROJECT: 'old' })
  const reply = await tab.next()
  assert.match(reply.error, /Agent-chat 2 has no AGENT_CHAT_PROJECT/)
  assert.equal(called, false)
})
