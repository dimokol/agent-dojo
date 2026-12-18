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
import { startDaemon } from './daemon.mjs'
import { openDaemonConnection } from './server.mjs'
import { WIN } from './test-platform.mjs'

function fixture(t, open) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acd-open-'))
  if (!WIN) fs.chmodSync(root, 0o700)
  for (const name of ['state', 'chats', 'proj']) fs.mkdirSync(path.join(root, name), { mode: 0o700 })
  execFileSync('git', ['init', '-q'], { cwd: path.join(root, 'proj') })
  const socketPath = path.join(root, 'state', 'd', 'x.sock')
  const daemon = startDaemon(socketPath, { idleMs: 60_000, exit: () => {}, open })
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
  return { connect }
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

test('daemon: a connection that fails to open after the hello answers every call with the start-up refusal', async t => {
  const fx = fixture(t, async () => { throw new Error('Project scope unavailable') })
  const tab = await fx.connect()
  assert.deepEqual(await tab.next(), { ok: true })
  tab.send(initialize)
  const reply = await tab.next()
  assert.equal(reply.id, 1)
  assert.match(reply.error.message, /^Agent-chat failed to start/)
  tab.send({ method: 'notifications/initialized' })
  tab.send({ id: 2, method: 'tools/list' })
  const second = await tab.next()
  assert.equal(second.id, 2)
  assert.match(second.error.message, /^Agent-chat failed to start/)
})

test('daemon: a legacy override is still refused before the hello is answered, so the bridge prints why', async t => {
  let called = false
  const fx = fixture(t, async options => { called = true; return openDaemonConnection(options) })
  const tab = await fx.connect({ AGENT_CHAT_PROJECT: 'old' })
  const reply = await tab.next()
  assert.match(reply.error, /Agent-chat 2 has no AGENT_CHAT_PROJECT/)
  assert.equal(called, false)
})
