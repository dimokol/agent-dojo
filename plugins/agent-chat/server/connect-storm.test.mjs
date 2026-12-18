// What a mass tab restore asks of the shared daemon at once: one git per folder, not one per tab,
// and a folder check that is not repeated for a folder that just passed it.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sharedProjectRoot, forgetSharedProjectRoots } from './project-scope.mjs'
import { windowsFolderPrivate, windowsFolderPrivateAsync, resetPrivateRoots } from './platform.mjs'

const git = (answers) => {
  const calls = []
  const run = (file, args, options) => {
    calls.push(args)
    const next = answers.shift()
    return new Promise(resolve => setTimeout(() => resolve(next), 20))
  }
  return { run, calls }
}

test('scope: tabs in one folder share one git while it runs, and its answer serves the next tab', async t => {
  forgetSharedProjectRoots(); t.after(forgetSharedProjectRoots)
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scope-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const fake = git([{ code: 0, stdout: path.join(dir, '.git') + '\n', stderr: '' }])
  const roots = await Promise.all(Array.from({ length: 5 }, () => sharedProjectRoot(dir, { strict: true, timeoutMs: 1000, run: fake.run })))
  assert.deepEqual(roots, Array(5).fill(dir))
  assert.equal(await sharedProjectRoot(dir, { strict: true, timeoutMs: 1000, run: fake.run }), dir)
  assert.equal(fake.calls.length, 1)
})

test('scope: a git that did not answer is not remembered, so the next tab asks again', async t => {
  forgetSharedProjectRoots(); t.after(forgetSharedProjectRoots)
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scope-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const fake = git([{ code: null, stdout: '', stderr: '' }, { code: 0, stdout: path.join(dir, '.git') + '\n', stderr: '' }])
  await assert.rejects(sharedProjectRoot(dir, { strict: true, timeoutMs: 1000, run: fake.run }), /Project scope unavailable/)
  assert.equal(await sharedProjectRoot(dir, { strict: true, timeoutMs: 1000, run: fake.run }), dir)
  assert.equal(fake.calls.length, 2)
})

test('scope: a remembered answer expires, so a folder that became a repository is seen', async t => {
  forgetSharedProjectRoots(); t.after(forgetSharedProjectRoots)
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scope-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  let now = 1_000
  const fake = git([{ code: 0, stdout: path.join(dir, '.git') + '\n', stderr: '' }, { code: 0, stdout: path.join(dir, '.git') + '\n', stderr: '' }])
  await sharedProjectRoot(dir, { strict: true, timeoutMs: 1000, run: fake.run, now: () => now })
  now += 59_000
  await sharedProjectRoot(dir, { strict: true, timeoutMs: 1000, run: fake.run, now: () => now })
  assert.equal(fake.calls.length, 1)
  now += 2_000
  await sharedProjectRoot(dir, { strict: true, timeoutMs: 1000, run: fake.run, now: () => now })
  assert.equal(fake.calls.length, 2)
})

test('folder check: a folder locked under its \\\\?\\ name is not checked again under its plain name', { skip: process.platform !== 'win32' && 'Windows paths' }, async t => {
  resetPrivateRoots(); t.after(resetPrivateRoots)
  const calls = []
  const run = (helper, args) => { calls.push(args); return 'private\n' }
  assert.equal(windowsFolderPrivate('\\\\?\\C:\\agent-chat-made\\state', { created: true, helper: 'helper.exe', run }), true)
  assert.equal(windowsFolderPrivate('C:\\agent-chat-made\\state', { helper: 'helper.exe', run }), true)
  assert.equal(windowsFolderPrivate('C:\\agent-chat-made\\state\\projects', { helper: 'helper.exe', run }), true)
  assert.deepEqual(calls, [['acl-lock', '\\\\?\\C:\\agent-chat-made\\state']])
})

test('folder check: the daemon checks without blocking, many tabs share one check, and only a pass is remembered', async t => {
  resetPrivateRoots(); t.after(resetPrivateRoots)
  const calls = []
  let answer = { code: null, stdout: '', stderr: '' }
  const run = (helper, args) => { calls.push(args); const reply = answer; return new Promise(resolve => setTimeout(() => resolve(reply), 20)) }
  const dir = path.resolve(os.tmpdir(), 'agent-chat-async-check')
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => windowsFolderPrivateAsync(dir, { helper: 'helper.exe', run }))), [false, false, false])
  assert.equal(calls.length, 1)
  answer = { code: 0, stdout: 'private\n', stderr: '' }
  assert.equal(await windowsFolderPrivateAsync(dir, { helper: 'helper.exe', run }), true)
  assert.equal(await windowsFolderPrivateAsync(path.join(dir, 'rooms'), { helper: 'helper.exe', run }), true)
  assert.equal(windowsFolderPrivate(path.join(dir, 'projects'), { helper: 'helper.exe', run: () => { throw new Error('checked again') } }), true)
  assert.deepEqual(calls, [['acl-check', dir], ['acl-check', dir]])
})

// The mass tab restore itself, off in normal runs: AGENT_CHAT_STORM=1 npm test. Fifteen bridges
// connect at once while worker threads keep every core busy, to a daemon that is already up (warm)
// or to none (cold: each bridge starts one and one wins the lock). Each must get its initialize
// answered within 25 s, under a tab's 30 s start-up limit. Before the fix every bridge died at 20 s
// with "the shared daemon did not start". AGENT_CHAT_STORM_HOGS sets the busy threads (default 64,
// on 12 cores).
const storm = { skip: !process.env.AGENT_CHAT_STORM && 'set AGENT_CHAT_STORM=1 to run the connect storm', timeout: 120_000 }
for (const warm of [true, false]) test(`storm: fifteen bridges reach a ${warm ? 'running' : 'cold'} daemon on a loaded machine and every initialize is answered`, storm, async t => {
  const { spawn, execFileSync } = await import('node:child_process')
  const { Worker } = await import('node:worker_threads')
  const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'storm-')))
  let bridge = path.join(here, 'agent-chat-win.exe')
  if (process.platform !== 'win32') { bridge = path.join(root, 'bridge'); execFileSync('cc', ['-O2', '-o', bridge, path.join(here, 'bridge.c')]) }
  const folders = ['a', 'b', 'c', 'd', 'e'].map(name => { const dir = path.join(root, name); fs.mkdirSync(dir); execFileSync('git', ['init', '-q'], { cwd: dir }); return dir })
  const key = path.join(root, 'state', 'd', 'storm.key')
  const env = { ...process.env, AGENT_CHAT_ROOT: path.join(root, 'chats'), AGENT_CHAT_STATE_ROOT: path.join(root, 'state'), AGENT_CHAT_DAEMON_IDLE_MS: '2000' }
  delete env.CLAUDE_CODE_SESSION_ID; delete env.CLAUDE_CODE_MESSAGING_SOCKET; delete env.CODEX_HOME
  const init = JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n'
  const children = [], hogs = []
  t.after(async () => {
    hogs.forEach(hog => hog.terminate()); children.forEach(child => { try { child.stdin.end() } catch {} })
    await new Promise(resolve => setTimeout(resolve, 3000))
    try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
  })
  const connect = cwd => new Promise(resolve => {
    const started = performance.now()
    const child = spawn(bridge, [...(process.platform === 'win32' ? ['bridge'] : []), key, process.execPath, path.join(here, 'daemon.mjs')], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    children.push(child)
    let out = '', err = ''
    const done = verdict => resolve({ verdict, ms: Math.round(performance.now() - started), err: err.trim() })
    child.stdout.on('data', chunk => { out += chunk; if (out.includes('\n')) done(/"result"/.test(out) ? 'ok' : out.slice(0, 120)) })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('exit', code => done(`exit ${code}`))
    child.stdin.write(init)
  })
  if (warm) assert.equal((await connect(folders[0])).verdict, 'ok')
  for (let i = 0; i < Number(process.env.AGENT_CHAT_STORM_HOGS || 64); i++) hogs.push(new Worker('for (;;) {}', { eval: true }))
  const results = await Promise.all(Array.from({ length: 15 }, (_, i) => connect(folders[i % folders.length])))
  hogs.forEach(hog => hog.terminate())
  t.diagnostic(`slowest ${Math.max(...results.map(r => r.ms))} ms`)
  assert.deepEqual(results.filter(r => r.verdict !== 'ok' || r.ms > 25_000), [])
})
