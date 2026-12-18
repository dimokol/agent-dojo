#!/usr/bin/env node
// The shared agent-chat daemon: one process serves every tab's MCP connection.
//
//   node daemon.mjs <socket>
//
// Each tab runs agent-chat-bridge (bridge.c), a small process that Claude or Codex starts in place of
// server.mjs. The bridge connects to <socket>, starting this daemon when nothing answers, and sends
// one hello line: its own PID, its parent's PID (the tab), its folder and the environment keys in
// HELLO_ENV. The daemon answers {"ok":true} or {"error":"<text>"}, then the connection carries MCP
// lines both ways. The answer comes before the connection's store opens. Until it is open the
// daemon answers ping and tools/list itself, and initialize without the project after a short wait;
// a store that fails to open answers the waiting calls with the reason and opens again on a later
// call. Each connection gets its own store and service, exactly as a server.mjs started by that
// tab would have, with the bridge standing in for the server process.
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
import { randomBytes } from 'node:crypto'
import { runOutput } from './project-scope.mjs'
import { hasModeBits, ownedByMe, WINDOWS, WIN_HELPER, windowsFolderPrivate, windowsFolderPrivateAsync } from './platform.mjs'

// The rest of agent-chat loads only once this process holds the daemon lock. In a mass tab restore
// every bridge starts a daemon; the ones that lose the lock exit without loading it, so they don't
// cost the one that won seconds of CPU on a busy machine.
let modules = null, loading = null
const loadModules = () => loading ??= Promise.all([import('./server.mjs'), import('./native-session.mjs'), import('./approval-page.mjs'), import('./tools.mjs')])
  .then(([server, native, approval, tools]) => modules = { ...server, adoptProcess: native.adoptProcess, releaseProcess: native.releaseProcess, approvalPageFor: approval.approvalPageFor, tools: tools.tools })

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

// Is the daemon's folder private? Async, so the check doesn't hold the process while a busy machine
// takes seconds to run the helper. Nothing listens until it passes. On Windows a "loose" answer is
// asked again for a while: the process that made the folder may still be locking it.
export async function daemonFolderPrivate(directory, { check = windowsFolderPrivateAsync, waitMs = 20_000, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const stat = fs.lstatSync(directory)
  if (!stat.isDirectory() || !ownedByMe(stat) || hasModeBits(stat, 0o077)) return false
  if (!WINDOWS && check === windowsFolderPrivateAsync) return true
  for (const deadline = Date.now() + waitMs; ;) {
    if (await check(directory, { timeoutMs: 15_000 })) return true
    if (Date.now() >= deadline) return false
    await pause(500)
  }
}

export function startDaemon(socketPath, { idleMs = Number(process.env.AGENT_CHAT_DAEMON_IDLE_MS) || 120_000, keyCheckMs = 30_000, log = () => {}, exit = code => process.exit(code), open = null, folderPrivate = daemonFolderPrivate, initializeWaitMs = 5_000, reopenMs = 5_000 } = {}) {
  if (!path.isAbsolute(socketPath)) throw new Error('absolute socket path required')
  const directory = path.dirname(socketPath)
  // The process that makes the folder locks its ACL at once, before the lock file goes in it. It's
  // the first folder made: on Windows the lock starts there, so a parent made on the way is private too.
  const first = fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (WINDOWS && first !== undefined && !windowsFolderPrivate(first, { created: true })) throw new Error(`unsafe daemon folder ${directory}`)
  // SQLite holds an OS lock for the daemon's life; process death, SIGKILL included, releases it.
  const lock = new DatabaseSync(socketPath + '.lock')
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE') }
  catch { lock.close(); log('another daemon holds the lock'); return null }
  loadModules().catch(error => { log(`load failed: ${String(error?.message ?? error).slice(0, 200)}`); stop('load failed') })
  // Windows: the socket path is a key file naming a random pipe; a hello must carry its key.
  const windowsPipe = WINDOWS ? { pipe: `\\\\.\\pipe\\agent-chat-${randomBytes(16).toString('hex')}`, key: randomBytes(32).toString('hex') } : null
  let connections = 0, idleTimer = null, keyTimer = null, stopping = false
  const stop = reason => {
    if (stopping) return
    stopping = true
    clearTimeout(idleTimer); clearInterval(keyTimer)
    log(`stop: ${reason}`)
    server.close(() => {})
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
      clearTimeout(initializeTimer)
      closeService()
      if (proc) modules.releaseProcess(proc.pid)
      armIdle()
    }
    socket.on('close', finish)
    socket.on('error', () => {})
    const lines = readline.createInterface({ input: socket, crlfDelay: Infinity })
    // MCP lines that arrive while the connection opens wait here, then replay in order.
    const relay = new EventEmitter(), pending = []
    let state = 'hello', served = false, hello = null, failure = null, failedAt = 0, initializeTimer = null
    const helloTimer = setTimeout(() => { if (state === 'hello') socket.destroy() }, HELLO_TIMEOUT_MS)
    const countBytes = chunk => { received += chunk.length; if (state === 'hello' && received > HELLO_MAX_BYTES) socket.destroy() }
    socket.on('data', countBytes)
    lines.on('close', () => { if (state !== 'open') state = 'closed'; closeService() })
    lines.on('error', () => {})
    const send = message => { if (!socket.destroyed) socket.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n') }
    // A call while the last open failed: tools/call gets the reason as its result, like any refused
    // call; initialize gets its answer without the project; anything else an error.
    const answerFailed = (request) => {
      const { id, method, params } = request
      if (method === 'initialize') return send({ id, result: modules.initializeResult(params) })
      if (method === 'tools/call') return send({ id, result: { isError: true, content: [{ type: 'text', text: failure }] } })
      send({ id, error: { code: -32603, message: failure } })
    }
    // Before the connection is open (git and the store take seconds on a busy machine) the daemon
    // answers what doesn't need the tab's project: ping and the tool list at once, initialize after
    // initializeWaitMs without the project's name. A tab's start-up limit is 30 s.
    const early = line => {
      let request
      try { request = JSON.parse(line) } catch { return }
      const { id, method, params } = request ?? {}
      if (id === undefined || id === null) { if (state === 'opening') pending.push(line); return }
      if (method === 'ping') return send({ id, result: {} })
      if (method === 'tools/list') return send({ id, result: { tools: modules.tools } })
      if (state === 'failed') {
        // The call that comes after reopenMs opens again; one open at a time, so a broken state
        // root doesn't turn every call into a full open.
        if (Date.now() - failedAt >= reopenMs) attemptOpen()
        return answerFailed(request)
      }
      pending.push(line)
      if (method === 'initialize') initializeTimer = setTimeout(() => {
        const at = pending.indexOf(line)
        if (at >= 0 && state === 'opening') { pending.splice(at, 1); send({ id, result: modules.initializeResult(params) }) }
      }, initializeWaitMs)
    }
    const attemptOpen = async () => {
      state = 'opening'
      let connection
      try { connection = await (open ?? modules.openDaemonConnection)({ env: hello.env, proc }) }
      catch (error) {
        log(`connection refused: ${String(error?.message ?? error).slice(0, 200)}`)
        if (state === 'closed' || socket.destroyed) return
        clearTimeout(initializeTimer)
        failure = modules.startupErrorText(error, hello.env); failedAt = Date.now(); state = 'failed'
        for (const queued of pending.splice(0)) {
          let request
          try { request = JSON.parse(queued) } catch { continue }
          if (request?.id !== undefined && request.id !== null) answerFailed(request)
        }
        return
      }
      clearTimeout(initializeTimer)
      if (state === 'closed' || socket.destroyed) { try { connection.service.close() } catch {} ; return }
      // The approval page starts with the first tab, like the hub sync.
      try { modules.approvalPageFor({ stateRoot: connection.store.stateRoot, chatRoot: connection.store.root, log }) } catch (error) { log(`approval page: ${String(error?.message).slice(0, 200)}`) }
      served = true
      modules.serveConnection({ ...connection, lines: relay, write: (text, callback) => socket.destroyed ? callback?.(new Error('closed')) : socket.write(text, callback) })
      // The service's start-up pass (presence, this tab's rooms) runs on the next turn, as it does
      // before a server.mjs reads its first line; queued calls wait until it has.
      setImmediate(() => {
        if (state !== 'opening') return
        state = 'open'
        for (const queued of pending.splice(0)) relay.emit('line', queued)
      })
    }
    lines.on('line', async line => {
      if (state === 'open') return relay.emit('line', line)
      if (state === 'opening' || state === 'failed') return early(line)
      if (state === 'checking') return pending.push(line)
      if (state !== 'hello') return
      state = 'checking'; clearTimeout(helloTimer); socket.off('data', countBytes)
      hello = parseHello(line)
      const refuse = text => { socket.end(JSON.stringify({ error: text }) + '\n'); state = 'closed' }
      if (!hello) return refuse('Agent-chat bridge sent an invalid hello')
      if (windowsPipe && hello.key !== windowsPipe.key) return refuse('Agent-chat bridge sent the wrong key')
      try { await loadModules() } catch { return refuse('Agent-chat failed to start; operator configuration or storage review required.') }
      if (hello.env.AGENT_CHAT_DIR || hello.env.AGENT_CHAT_PROJECT) return refuse(modules.startupErrorText(null, hello.env))
      if (!await confirmPeer(hello.proc)) return refuse('Agent-chat bridge identity did not match its process')
      if (state === 'closed' || socket.destroyed) return
      proc = hello.proc
      modules.adoptProcess(proc.pid)
      // Accepted before the connection opens. Opening runs git and the store's folder checks, and
      // during a mass tab restore that took longer than a bridge waits for this answer: the bridge
      // then said the daemon "did not start" while it was up.
      socket.write('{"ok":true}\n')
      attemptOpen()
    })
  })
  server.on('error', error => { log(`server error: ${error.code ?? error.message}`); stop('server error') })
  const listen = () => server.listen(windowsPipe ? windowsPipe.pipe : socketPath, () => {
    if (windowsPipe) {
      const text = JSON.stringify(windowsPipe) + '\n'
      restoreKeyFile(socketPath, text)
      keyTimer = setInterval(() => { try { if (!stopping && restoreKeyFile(socketPath, text)) log('key file restored') } catch {} }, keyCheckMs)
      keyTimer.unref()
    } else fs.chmodSync(socketPath, 0o600)
    log(`listening (pid ${process.pid})`)
    armIdle()
  })
  folderPrivate(directory).then(ok => {
    if (stopping) return
    if (!ok) { log(`unsafe daemon folder ${directory}`); return stop('unsafe folder') }
    fs.rmSync(socketPath, { force: true })
    listen()
  }, error => { log(`folder check failed: ${String(error?.message ?? error).slice(0, 200)}`); stop('folder check failed') })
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
