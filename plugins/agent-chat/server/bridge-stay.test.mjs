// The bridge never gives up on the daemon: with none there it holds the tab's lines, then answers
// them itself inside Claude's 30 s start-up window, starts a daemon again when none answers, and
// hands the tab to a daemon that arrives late or replaces one that died. Runs the real bridge
// (bridge.c built with cc, or agent-chat-win.exe) against the real daemon.mjs.
// AGENT_CHAT_BRIDGE_WAIT_MS shortens the bridge's 20 s window so each test takes seconds.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { INSTRUCTIONS } from './server.mjs'
import { tools } from './tools.mjs'
import { header } from './bridge-tools.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const windows = process.platform === 'win32'
const DAEMON = path.join(here, 'daemon.mjs')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function fixture(t) {
  // Unix socket paths are limited to 104 bytes on macOS, so the fixture lives under /tmp there.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(windows ? os.tmpdir() : '/tmp', 'abs-')))
  if (!windows) fs.chmodSync(root, 0o700)
  for (const name of ['state', 'chats', 'one']) fs.mkdirSync(path.join(root, name), { mode: 0o700 })
  execFileSync('git', ['init', '-q'], { cwd: path.join(root, 'one') })
  let bridge = path.join(here, 'agent-chat-win.exe')
  if (!windows) { bridge = path.join(root, 'bridge'); execFileSync('cc', ['-O2', '-o', bridge, path.join(here, 'bridge.c')]) }
  const address = path.join(root, 'state', 'd', windows ? 'x.key' : 'x.sock')
  const env = { ...process.env, AGENT_CHAT_ROOT: path.join(root, 'chats'), AGENT_CHAT_STATE_ROOT: path.join(root, 'state'), AGENT_CHAT_DAEMON_IDLE_MS: '5000' }
  delete env.CLAUDE_CODE_SESSION_ID; delete env.CLAUDE_CODE_MESSAGING_SOCKET; delete env.CODEX_HOME
  // A daemon script that does nothing, so the bridge's own starts never bring one up.
  const nothing = path.join(root, 'nothing.mjs')
  fs.writeFileSync(nothing, '')
  const processes = []
  const daemon = () => { const child = spawn(process.execPath, [DAEMON, address], { env, stdio: 'ignore' }); processes.push(child); return child }
  t.after(async () => {
    processes.forEach(child => { try { child.stdin?.end() } catch {} })
    await sleep(500)
    processes.forEach(child => { try { child.kill() } catch {} })
    await sleep(6500) // Daemons the bridges started stop after their idle time.
    try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
  })

  const tab = (script, wait) => {
    const args = [...(windows ? ['bridge'] : []), address, process.execPath, script]
    const child = spawn(bridge, args, { cwd: path.join(root, 'one'), env: { ...env, AGENT_CHAT_BRIDGE_WAIT_MS: String(wait) }, stdio: ['pipe', 'pipe', 'pipe'] })
    processes.push(child)
    let buffer = '', stderr = '', next = 1
    const waiting = new Map(), received = []
    child.stdout.on('data', chunk => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1)
        if (!line.trim()) continue
        const message = JSON.parse(line)
        message.at = performance.now()
        received.push(message)
        waiting.get(message.id)?.(message); waiting.delete(message.id)
      }
    })
    child.stderr.on('data', chunk => { stderr += chunk })
    let exitCode = null
    // A bridge that exits answers every waiting request with its exit code, so a test fails fast.
    child.on('exit', code => { exitCode = code; for (const resolve of waiting.values()) resolve({ exited: code, stderr }); waiting.clear() })
    const request = (method, params = {}) => new Promise(resolve => {
      const id = next++
      waiting.set(id, resolve)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
    const until = async (check, ms = 15_000) => {
      for (const end = performance.now() + ms; performance.now() < end; await sleep(50)) if (check()) return true
      return false
    }
    return { request, received, until, stderr: () => stderr, exitCode: () => exitCode }
  }
  return { root, nothing, daemon, tab }
}

const listRooms = { name: 'list_rooms', arguments: {} }

test('bridge: with no daemon it answers by itself inside the start-up window, then hands over to one that arrives', { timeout: 60_000 }, async t => {
  const fx = fixture(t)
  const tab = fx.tab(fx.nothing, 1500)
  const started = performance.now()
  const init = await tab.request('initialize', { protocolVersion: '2025-03-26' })
  assert.ok(init.at - started >= 1400, `answered after ${Math.round(init.at - started)} ms`)
  assert.equal(init.result.protocolVersion, '2025-03-26')
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: true } })
  assert.equal(init.result.instructions, INSTRUCTIONS)
  // The tool list is the real one, so the tab keeps its tools; a call gets "busy or still starting".
  const list = await tab.request('tools/list')
  assert.deepEqual(list.result, { tools })
  const call = await tab.request('tools/call', listRooms)
  assert.equal(call.result.isError, true)
  assert.match(call.result.content[0].text, /busy or still starting.*not done/)
  assert.match(tab.stderr(), /did not answer in 1 s; answering here and still trying/)

  fx.daemon()
  assert.ok(await tab.until(() => tab.received.some(message => message.method === 'notifications/tools/list_changed')), 'no list_changed')
  assert.ok((await tab.request('tools/list')).result.tools.length > 5)
  assert.deepEqual((await tab.request('tools/call', listRooms)).result, { content: [{ type: 'text', text: '[]' }] })
  assert.equal(tab.exitCode(), null)
})

test('bridge: a daemon that answers inside the window gets the waiting lines, with no local answers', { timeout: 60_000 }, async t => {
  const fx = fixture(t)
  const tab = fx.tab(fx.nothing, 8000)
  const init = tab.request('initialize', { protocolVersion: '2025-06-18' })
  const list = tab.request('tools/list')
  await sleep(300)
  fx.daemon()
  assert.match((await init).result.instructions, /^Project one\./)
  assert.ok((await list).result.tools.length > 5)
  assert.equal(tab.received.some(message => message.method), false)
})

test('bridge: a killed daemon fails the call in flight, the tab stays, and the next daemon serves it', { timeout: 60_000 }, async t => {
  const fx = fixture(t)
  const tab = fx.tab(fx.nothing, 1500)
  const first = fx.daemon()
  assert.match((await tab.request('initialize', { protocolVersion: '2025-06-18' })).result.instructions, /^Project one\./)
  first.kill('SIGKILL')
  await sleep(300)
  // No daemon now: the call waits out the window, then gets "still starting".
  const waited = await tab.request('tools/call', listRooms)
  assert.match(waited.result.content[0].text, /still starting/)
  fx.daemon()
  assert.ok(await tab.until(() => /back to normal/.test(tab.stderr())), 'never reconnected')
  assert.deepEqual((await tab.request('tools/call', listRooms)).result, { content: [{ type: 'text', text: '[]' }] })
  assert.equal(tab.exitCode(), null)
})

test('bridge: when the daemon it started never answers, it starts another', { timeout: 60_000 }, async t => {
  const fx = fixture(t)
  // The first start exits at once (a daemon that lost a race and stopped); the next is real.
  const flaky = path.join(fx.root, 'flaky.mjs')
  fs.writeFileSync(flaky, `
    import fs from 'node:fs'; import path from 'node:path'; import { spawnSync } from 'node:child_process'
    const count = path.join(path.dirname(process.env.AGENT_CHAT_STATE_ROOT), 'starts')
    const n = (fs.existsSync(count) ? Number(fs.readFileSync(count, 'utf8')) : 0) + 1
    fs.writeFileSync(count, String(n))
    if (n > 1) spawnSync(process.execPath, [${JSON.stringify(DAEMON)}, process.argv[2]], { stdio: 'ignore' })
  `)
  const tab = fx.tab(flaky, 8000)
  const init = await tab.request('initialize', { protocolVersion: '2025-06-18' })
  assert.match(init.result.instructions, /^Project one\./)
  assert.ok(Number(fs.readFileSync(path.join(fx.root, 'starts'), 'utf8')) >= 2)
})

test('bridge-core.h carries server.mjs INSTRUCTIONS for its own initialize answer', () => {
  const header = fs.readFileSync(path.join(here, 'bridge-core.h'), 'utf8')
  const quoted = /#define BRIDGE_INSTRUCTIONS "((?:[^"\\]|\\.)*)"/.exec(header)[1]
  assert.equal(JSON.parse(`"${quoted}"`), INSTRUCTIONS)
})

test('bridge-tools.h carries tools.mjs; after a change run bridge-tools.mjs and build the bridges again', () => {
  assert.equal(fs.readFileSync(path.join(here, 'bridge-tools.h'), 'utf8').replaceAll('\r', ''), header())
})
