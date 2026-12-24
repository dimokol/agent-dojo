// The "status" segment, with should and should-NOT cases. Run by statusline.sh.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'status-test-'))
process.env.SHARED_STATUSLINE_DIR = T
const { sessionStatus } = await import('../statusline/server.mjs')
const dirs = { attention: path.join(T, 'att'), said: path.join(T, 'said') }, cfg = path.join(T, 'cfg')
for (const d of [dirs.attention, dirs.said, path.join(cfg, 'sessions')]) fs.mkdirSync(d, { recursive: true })
let n = 0
const check = (name, { marker, file, said, saidAge = 0 }, want) => {
  const id = `s-${++n}`, pid = 1000 + n
  if (marker) fs.writeFileSync(path.join(cfg, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: id, status: marker }))
  if (file) fs.writeFileSync(path.join(dirs.attention, `${id}.json`), JSON.stringify({ sessionId: id, claudePid: pid, updatedAt: new Date(Date.now() - 5000).toISOString(), ...file }))
  if (said) { const f = path.join(dirs.said, id); fs.writeFileSync(f, said + '\n'); const t = (Date.now() - saidAge) / 1000; fs.utimesSync(f, t, t) }
  assert.equal(sessionStatus(id, cfg, dirs)?.text ?? null, want, name); console.log('  ok   ', name)
}
const working = { state: 'working', reason: 'prompt' }
check('running', { marker: 'busy', file: working }, 'working')
check('permission prompt or question on screen', { marker: 'waiting', file: working }, '⚠ needs you')
check('permission answered, running again', { marker: 'busy', file: { state: 'needs-you', reason: 'permission' } }, 'working')
check('unanswered question while a peer wakes it', { marker: 'busy', file: { ...working, openAsk: true } }, '⚠ needs you')
check('status said, turn not closed yet', { marker: 'busy', file: working, said: 'waiting on CI for #17' }, 'waiting on CI for #17')
check('said done, turn not closed yet', { marker: 'busy', file: working, said: 'done' }, 'done')
check('quiet status can\'t hide an open question', { marker: 'busy', file: { ...working, openAsk: true }, said: 'done' }, '⚠ needs you')
check('the Stop hook overruled it', { marker: 'idle', file: { state: 'needs-you', reason: 'raised' }, said: 'done', saidAge: 6000 }, '⚠ needs you')
check('old status, new prompt', { marker: 'busy', file: working, said: 'done', saidAge: 60000 }, 'working')
check('waiting, long text is cut', { marker: 'idle', file: { state: 'waiting', reason: 'said', declares: true, detail: 'x'.repeat(60) } }, `waiting on ${'x'.repeat(39)}…`)
check('waiting on a background shell', { marker: 'shell', file: { state: 'waiting', reason: 'background', detail: 'Watch CI' } }, 'waiting: Watch CI')
check('resumed: its background task is gone', { marker: 'idle', file: { state: 'waiting', reason: 'background', detail: 'CI', claudePid: 1 } }, '⚠ needs you')
check('new session, nothing asked yet', { marker: 'idle' }, null)
check('unknown session', {}, null)
assert.equal(sessionStatus('../../etc/passwd', cfg, dirs), null); console.log('  ok    odd id')
fs.rmSync(T, { recursive: true })
