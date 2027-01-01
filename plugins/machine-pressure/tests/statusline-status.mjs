// The "status" segment, with should and should-NOT cases. Run by statusline.sh.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'status-test-'))
process.env.SHARED_STATUSLINE_DIR = T
process.env.SHARED_STATUSLINE_ATTENTION_DIR = path.join(T, 'att')
process.env.SHARED_STATUSLINE_CONFIG = path.join(T, 'config.json')
process.env.NO_COLOR = '1'
fs.writeFileSync(process.env.SHARED_STATUSLINE_CONFIG, JSON.stringify({ lines: [['status', 'model'], [{ type: 'text', text: 'second' }]] }))
const { sessionStatus, render } = await import('../statusline/server.mjs')
const dirs = { attention: path.join(T, 'att'), said: path.join(T, 'said') }, cfg = path.join(T, 'cfg')
for (const d of [dirs.attention, dirs.said, path.join(cfg, 'sessions')]) fs.mkdirSync(d, { recursive: true })
let n = 0
const touch = (f, age) => { const t = (Date.now() - age) / 1000; fs.utimesSync(f, t, t) }
// Ages in ms: when the marker's status changed, when the state file was written, when the reply said it.
const check = (name, { marker, markerAge = 0, file, fileAge = 5000, said, saidAge = 0 }, want, what) => {
  const id = `s-${++n}`, pid = 1000 + n
  if (marker) fs.writeFileSync(path.join(cfg, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: id, status: marker, statusUpdatedAt: Date.now() - markerAge }))
  if (file) { const f = path.join(dirs.attention, `${id}.json`); fs.writeFileSync(f, JSON.stringify({ sessionId: id, claudePid: pid, updatedAt: new Date(Date.now() - fileAge).toISOString(), ...file })); touch(f, fileAge) }
  if (said) { const f = path.join(dirs.said, id); fs.writeFileSync(f, said + '\n'); touch(f, saidAge) }
  const got = sessionStatus(id, cfg, dirs)
  assert.equal(got?.text ?? null, want, name); assert.equal(got?.what, what, name); console.log('  ok   ', name)
  return id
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
// 19 of 264 tabs on 2026-12-28: the hook stamps its file with the time it started, which is 3 to
// 170 ms before the reply's own status lands, and writes it after that.
const ago = ms => new Date(Date.now() - ms).toISOString()
check('the Stop hook overruled it, stamped with its start', { marker: 'idle', file: { state: 'needs-you', reason: 'left-open', updatedAt: ago(900) }, fileAge: 500, said: 'done', saidAge: 800 }, '⚠ needs you')
check('the turn failed or was interrupted', { marker: 'idle', file: working }, '⚠ needs you')
check('interrupted, a background shell still runs', { marker: 'shell', file: working }, 'waiting')
check('prompt just sent, the marker is still idle', { marker: 'idle', markerAge: 60000, file: working, fileAge: 50 }, 'working')
check('no marker to ask', { file: working }, 'working')
check('waiting, long text is cut', { marker: 'idle', file: { state: 'waiting', reason: 'said', declares: true, detail: 'x'.repeat(60) } }, `waiting on ${'x'.repeat(39)}…`)
check('waiting on a background shell', { marker: 'shell', file: { state: 'waiting', reason: 'background', detail: 'Watch CI' } }, 'waiting: Watch CI')
check('resumed: its background task is gone', { marker: 'idle', file: { state: 'waiting', reason: 'background', detail: 'CI', claudePid: 1 } }, '⚠ needs you')
// What it needs: the open question from the state file, or what the close check found.
const ASK = 'the two mockups, when you have time'
const asked = check('an older question, the last reply was about something else', { marker: 'idle', file: { state: 'needs-you', reason: 'stop', openAsk: true, ask: ASK, detail: ASK } }, '⚠ needs you', ASK)
check('the same while a peer wakes it', { marker: 'busy', file: { ...working, openAsk: true, ask: ASK } }, '⚠ needs you', ASK)
check('something left open', { marker: 'idle', file: { state: 'needs-you', reason: 'left-open', detail: '2 unpushed commits in proj' } }, '⚠ needs you', '2 unpushed commits in proj')
check('markdown in the question is not shown', { marker: 'idle', file: { state: 'needs-you', reason: 'stop', openAsk: true, ask: '1. **May I push `fix`?** I recommend yes.' } }, '⚠ needs you', 'May I push fix? I recommend yes.')
check('a permission prompt is on screen itself', { marker: 'waiting', file: { ...working, openAsk: true, ask: ASK } }, '⚠ needs you')
check('a tool\'s name says nothing', { marker: 'idle', file: { state: 'needs-you', reason: 'permission', detail: 'Bash' } }, '⚠ needs you')
check('no status line: only the reply\'s first line', { marker: 'idle', file: { state: 'needs-you', reason: 'undeclared', openAsk: true, ask: 'All tests pass.' } }, '⚠ needs you')
const quiet = check('waiting names it already', { marker: 'idle', file: { state: 'waiting', reason: 'said', declares: true, detail: 'CI' } }, 'waiting on CI')
const lines = async id => (await render({ session_id: id, model: { display_name: 'M' } }, cfg)).split('\n')
assert.deepEqual(await lines(asked), [`⚠ needs you: ${ASK}`, 'M', 'second']); console.log('  ok    what it needs has a line of its own')
assert.deepEqual(await lines(quiet), ['waiting on CI | M', 'second']); console.log('  ok    the other states stay in their line')
check('new session, nothing asked yet', { marker: 'idle' }, null)
check('unknown session', {}, null)
assert.equal(sessionStatus('../../etc/passwd', cfg, dirs), null); console.log('  ok    odd id')
fs.rmSync(T, { recursive: true })
