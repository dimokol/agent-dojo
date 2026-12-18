#!/usr/bin/env node
// The shared agent-chat daemon: one process serves every tab's MCP connection.
//
//   node daemon.mjs <socket>
//
// Each tab runs agent-chat-bridge (bridge.c), a small process that Claude or Codex starts in place of
// server.mjs. The bridge connects to <socket>, starting this daemon when nothing answers, and sends
// one hello line: its own PID, its parent's PID (the tab), its folder and the environment keys in
// HELLO_ENV. The daemon answers {"ok":true} or {"error":"<text>"}, then the connection carries MCP
// lines both ways. The answer comes before the connection's store opens: a store that then fails
// to open answers each MCP call with the refusal text instead. Each connection gets its own store
// and service, exactly as a server.mjs started by that tab would have, with the bridge standing in
// for the server process.
//
// One daemon runs per socket; a lock next to the socket keeps a second one from starting. It exits
// IDLE_MS after its last connection closes. The socket and its folder are private to this user.
import './runtime.mjs'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import readline from 'node:readline'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { runOutput } from './project-scope.mjs'
import { openDaemonConnection, serveConnection, startupErrorText } from './server.mjs'
import { adoptProcess, releaseProcess } from './native-session.mjs'
import { hasModeBits, ownedByMe, WINDOWS, WIN_HELPER, windowsFolderPrivate } from './platform.mjs'
import { randomBytes } from 'node:crypto'
import { approvalPageFor } from './approval-page.mjs'

// The only environment a tab hands over. Anything else (tokens, the tab's whole shell) stays home.
export const HELLO_ENV = ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
  'AGENT_CHAT_CODEX_HOME', 'AGENT_CHAT_VERIFY_CHILD', 'AGENT_CHAT_ROOT', 'AGENT_CHAT_STATE_ROOT', 'AGENT_CHAT_VERSION_CHECK',
  'AGENT_CHAT_DIR', 'AGENT_CHAT_PROJECT', 'AGENT_CHAT_WAKE', 'AGENT_CHAT_WAKE_DIR']
const HELLO_TIMEOUT_MS = 10_000
const HELLO_MAX_BYTES = 64 * 1024

export function parseHello(line) {
  let hello
  try { hello = JSON.parse(line) } catch { return null }
  if (!hello || hello.v !== 1) return null
  const pid = hello.pid, ppid = hello.ppid
  if (!Number.isSafeInteger(pid) || pid <= 1 || !Number.isSafeInteger(ppid) || ppid <= 0) return null
  if (typeof hello.cwd !== 'string' || !path.isAbsolute(hello.cwd) || hello.cwd.includes('\0')) return null
  const env = {}
  for (const [key, value] of Object.entries(hello.env ?? {})) {
    if (!HELLO_ENV.includes(key) || typeof value !== 'string' || value.includes('\0')) return null
    env[key] = value
  }
  if (hello.key !== undefined && typeof hello.key !== 'string') return null
  return { proc: { pid, ppid, cwd: hello.cwd }, env, ...(hello.key === undefined ? {} : { key: hello.key }) }
}

// The bridge names its own PID and parent. ps confirms both when it can answer; a ps that can't run
// (a busy machine) proves nothing either way, and the native checks still verify the parent later.
export async function confirmPeer({ pid, ppid }) {
  if (WINDOWS) {
    const { code, stdout } = await runOutput(WIN_HELPER, ['ps', String(pid)])
    if (code !== 0) return true
    let row = null
    try { row = JSON.parse(stdout.trim().split('\n')[0] || 'null') } catch {}
    return !!row && row.pid === pid && row.mine === true && row.ppid === ppid
  }
  const { code, stdout } = await runOutput('/bin/ps', ['-p', String(pid), '-o', 'uid=', '-o', 'ppid='], { env: { ...process.env, LC_ALL: 'C' } })
  if (code !== 0 && !(code === 1 && !stdout.trim())) return true
  const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(stdout)
  return !!match && Number(match[1]) === process.getuid() && Number(match[2]) === ppid
}

function privateFolder(directory) {
  // The first folder made: on Windows the lock starts there, so a parent made on the way is private too.
  const first = fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (WINDOWS && !windowsFolderPrivate(first ?? directory, { created: first !== undefined })) throw new Error(`unsafe daemon folder ${directory}`)
  const stat = fs.lstatSync(directory)
  if (!stat.isDirectory() || !ownedByMe(stat) || hasModeBits(stat, 0o077)) throw new Error(`unsafe daemon folder ${directory}`)
}

export function startDaemon(socketPath, { idleMs = Number(process.env.AGENT_CHAT_DAEMON_IDLE_MS) || 120_000, keyCheckMs = 30_000, log = () => {}, exit = code => process.exit(code), open = openDaemonConnection } = {}) {
  if (!path.isAbsolute(socketPath)) throw new Error('absolute socket path required')
  privateFolder(path.dirname(socketPath))
  // SQLite holds an OS lock for the daemon's life; process death, SIGKILL included, releases it.
  const lock = new DatabaseSync(socketPath + '.lock')
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE') }
  catch { lock.close(); log('another daemon holds the lock'); return null }
  fs.rmSync(socketPath, { force: true })
  // Windows: the socket path is a key file naming a random pipe; a hello must carry its key.
  const windowsPipe = WINDOWS ? { pipe: `\\\\.\\pipe\\agent-chat-${randomBytes(16).toString('hex')}`, key: randomBytes(32).toString('hex') } : null
  let connections = 0, idleTimer = null, keyTimer = null, stopping = false
  const stop = reason => {
    if (stopping) return
    stopping = true
    clearTimeout(idleTimer); clearInterval(keyTimer)
    log(`stop: ${reason}`)
    server.close()
    try { fs.rmSync(socketPath, { force: true }) } catch {}
    try { lock.exec('ROLLBACK') } catch {}
    try { lock.close() } catch {}
    exit(0)
  }
  const armIdle = () => { clearTimeout(idleTimer); if (!connections && !stopping) idleTimer = setTimeout(() => stop('idle'), idleMs) }
  const server = net.createServer(socket => {
    connections++; clearTimeout(idleTimer)
    let proc = null, received = 0, ended = false, closedService = false
    // The service closes exactly once, whether the bridge ended its side or the socket was reset
    // (a killed bridge): readline only reports the first.
    const closeService = () => { if (served && !closedService) { closedService = true; relay.emit('close') } }
    const finish = () => {
      if (ended) return
      ended = true; connections--
      if (state !== 'open') state = 'closed'
      closeService()
      if (proc) releaseProcess(proc.pid)
      armIdle()
    }
    socket.on('close', finish)
    socket.on('error', () => {})
    const lines = readline.createInterface({ input: socket, crlfDelay: Infinity })
    // MCP lines that arrive while the connection opens wait here, then replay in order.
    const relay = new EventEmitter(), pending = []
    let state = 'hello', served = false
    const helloTimer = setTimeout(() => { if (state === 'hello') socket.destroy() }, HELLO_TIMEOUT_MS)
    const countBytes = chunk => { received += chunk.length; if (state === 'hello' && received > HELLO_MAX_BYTES) socket.destroy() }
    socket.on('data', countBytes)
    lines.on('close', () => { if (state !== 'open') state = 'closed'; closeService() })
    lines.on('error', () => {})
    // After a failed open: every call gets the start-up refusal as its answer. The bridge has its
    // {"ok":true} by then, so the text reaches the tab as the answer to initialize.
    let failure = null
    const answerFailed = line => {
      let id
      try { id = JSON.parse(line)?.id } catch { return }
      if (id === undefined || id === null || socket.destroyed) return
      socket.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: failure } }) + '\n')
    }
    lines.on('line', async line => {
      if (state === 'open') return relay.emit('line', line)
      if (state === 'opening') return pending.push(line)
      if (state === 'failed') return answerFailed(line)
      if (state !== 'hello') return
      state = 'opening'; clearTimeout(helloTimer); socket.off('data', countBytes)
      const hello = parseHello(line)
      const refuse = text => { socket.end(JSON.stringify({ error: text }) + '\n'); state = 'closed' }
      if (!hello) return refuse('Agent-chat bridge sent an invalid hello')
      if (windowsPipe && hello.key !== windowsPipe.key) return refuse('Agent-chat bridge sent the wrong key')
      if (hello.env.AGENT_CHAT_DIR || hello.env.AGENT_CHAT_PROJECT) return refuse(startupErrorText(null, hello.env))
      if (!await confirmPeer(hello.proc)) return refuse('Agent-chat bridge identity did not match its process')
      if (state === 'closed' || socket.destroyed) return
      proc = hello.proc
      adoptProcess(proc.pid)
      // Accepted before the connection opens. Opening runs git and the store's folder checks, and
      // during a mass tab restore that took longer than a bridge waits for this answer: the bridge
      // then said the daemon "did not start" while it was up. MCP lines queue until it is open.
      socket.write('{"ok":true}\n')
      let connection
      try { connection = await open({ env: hello.env, proc }) }
      catch (error) {
        log(`connection refused: ${String(error?.message ?? error).slice(0, 200)}`)
        if (state === 'closed' || socket.destroyed) return
        failure = startupErrorText(error, hello.env); state = 'failed'
        for (const queued of pending.splice(0)) answerFailed(queued)
        return
      }
      if (state === 'closed' || socket.destroyed) { try { connection.service.close() } catch {} ; return }
      // The approval page starts with the first tab, like the hub sync.
      try { approvalPageFor({ stateRoot: connection.store.stateRoot, chatRoot: connection.store.root, log }) } catch (error) { log(`approval page: ${String(error?.message).slice(0, 200)}`) }
      served = true
      serveConnection({ ...connection, lines: relay, write: (text, callback) => socket.destroyed ? callback?.(new Error('closed')) : socket.write(text, callback) })
      // The service's start-up pass (presence, this tab's rooms) runs on the next turn, as it does
      // before a server.mjs reads its first line; queued calls wait until it has.
      setImmediate(() => {
        if (state !== 'opening') return
        state = 'open'
        for (const queued of pending.splice(0)) relay.emit('line', queued)
      })
    })
  })
  server.on('error', error => { log(`server error: ${error.code ?? error.message}`); stop('server error') })
  server.listen(windowsPipe ? windowsPipe.pipe : socketPath, () => {
    if (windowsPipe) {
      const text = JSON.stringify(windowsPipe) + '\n'
      restoreKeyFile(socketPath, text)
      keyTimer = setInterval(() => { try { if (!stopping && restoreKeyFile(socketPath, text)) log('key file restored') } catch {} }, keyCheckMs)
      keyTimer.unref()
    } else fs.chmodSync(socketPath, 0o600)
    log(`listening (pid ${process.pid})`)
    armIdle()
  })
  return { server, stop, get connections() { return connections } }
}

// An uncaught error can leave the daemon half broken while it keeps serving every tab. Exit instead:
// each bridge reconnects and starts a fresh daemon, and a call in flight is answered "retry".
export function exitOnCrash(proc, { log, exit = code => proc.exit(code) }) {
  const crash = kind => error => { log(`${kind}, exiting so the bridges start a fresh daemon: ${String(error?.stack ?? error).slice(0, 300)}`); exit(1) }
  proc.on('uncaughtException', crash('uncaught'))
  proc.on('unhandledRejection', crash('unhandled'))
}

// Windows: a key file removed while the daemon runs (a cleanup, a sync tool) would leave every new
// tab without agent-chat until the last tab closes. Put it back. Returns true when it rewrote it.
export function restoreKeyFile(file, text) {
  try { if (fs.readFileSync(file, 'utf8') === text) return false } catch {}
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, text, { mode: 0o600 })
  fs.renameSync(temp, file)
  return true
}

function fileLog(socketPath) {
  const file = path.join(path.dirname(socketPath), 'daemon.log')
  return line => {
    try {
      try { if (fs.statSync(file).size > 262_144) fs.renameSync(file, file + '.1') } catch {}
      fs.appendFileSync(file, `${new Date().toISOString()} ${path.basename(socketPath)} ${line}\n`, { mode: 0o600 })
    } catch {}
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const socketPath = process.argv[2]
  const log = fileLog(socketPath ?? '/nonexistent/daemon')
  exitOnCrash(process, { log })
  try { if (!startDaemon(socketPath, { log })) process.exit(0) }
  catch (error) { log(`start failed: ${error.message}`); process.exit(1) }
}
