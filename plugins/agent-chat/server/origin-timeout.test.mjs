// A mass tab restart keeps the shared daemon busy for seconds. A git that finished meanwhile must
// still be read: an empty answer filed a worktree's tab under the wrong project, and told the hub
// that a project has no origin, which a block on that origin then didn't cover.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { projectRootAsync, runOutput } from './project-scope.mjs'
import { originOf, createSync } from './sync.mjs'

const busy = ms => { const end = Date.now() + ms; while (Date.now() < end) {} }
function repo(t, origin) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-origin-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  execFileSync('git', ['init', '-q', dir]); fs.mkdirSync(path.join(dir, 'sub'))
  if (origin) execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin])
  return dir
}

test('git answers that arrive while the daemon is blocked past their deadline are still read', async t => {
  const dir = repo(t, 'https://github.com/me/desk.git')
  // Deadlines a healthy git meets, passed only because this thread is busy.
  const asked = [originOf(dir, { timeoutMs: 3000 }), projectRootAsync(path.join(dir, 'sub'), { strict: true, timeoutMs: 3000 })]
  busy(4000)
  assert.deepEqual(await Promise.all(asked), ['github.com/me/desk', fs.realpathSync(dir)])
})
test('no origin is null; one that could not be told is undefined, never "none"', async t => {
  const dir = repo(t), gone = path.join(dir, 'gone')
  assert.equal(await originOf(dir), null); assert.equal(await originOf(gone), undefined)
})
test('a project whose origin could not be told is asked about again, not left out of the hub', async t => {
  const base = repo(t), dir = path.join(base, 'late')      // not there yet, so git can't tell
  const sync = createSync({ stateRoot: path.join(base, 'state'), chatRoot: path.join(base, 'chats'), originRetryMs: 50 })
  t.after(() => sync.stop())
  // Only the sync's own retry may find it, so the test listens and doesn't ask.
  const found = [], add = sync.addProject
  sync.addProject = async (...args) => { const key = await add.apply(sync, args); if (key) found.push(key); return key }
  assert.equal(await sync.addProject(dir, {}), undefined)      // null would say it has none
  execFileSync('git', ['init', '-q', dir]); execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/me/late.git'])
  for (let i = 0; i < 100 && !found.length; i++) await new Promise(r => setTimeout(r, 50))
  assert.deepEqual(found, ['github.com/me/late'])
})
test('the limit holds when the command leaves a child that keeps its output open', async () => {
  // A git shim or wrapper: ending it doesn't end what it started.
  const child = 'setTimeout(() => {}, 6000)', wrapper = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'inherit' }); setTimeout(() => {}, 6000)`
  const started = Date.now(), slow = await runOutput(process.execPath, ['-e', wrapper], { timeoutMs: 1000 })
  assert.equal(slow.code, null); assert.ok(Date.now() - started < 4000, `took ${Date.now() - started} ms`)
})
test('a command that overruns is ended and has no exit code', async () => {
  const started = Date.now(), slow = await runOutput(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { timeoutMs: 300 })
  assert.equal(slow.code, null); assert.ok(Date.now() - started < 5000)
  assert.equal((await runOutput(path.join(os.tmpdir(), 'no-such-program'), [])).error.code, 'ENOENT')
})
