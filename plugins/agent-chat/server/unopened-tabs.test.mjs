// A Claude lane whose VS Code tab Terminal Resume restored but that isn't opened yet (a plain
// shell holding the session id, resumed the first time the tab is opened) used to read exactly
// like a lane whose tab is gone. Reported from the Windows PC on 2026-11-30: nine lanes after a
// VS Code relaunch, every non-active one showed as closed.
//
// After a relaunch every Claude process is dead, so a lane reaches the members report one of two
// ways: still joined but its process check fails (server.mjs memberReport, isClosed), or already
// deactivated by reconcile (left_reason 'session_closed'). Both now read 'unopened' when Terminal
// Resume lists the session in a live window's unopened file (unopened-tabs.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { members, absentReason, unreadReport } from './chat-queries.mjs'
import { spawnSync } from 'node:child_process'
import { readUnopened, unopenedSnapshot, unopenedDir, resumeRequestsDir } from './unopened-tabs.mjs'

const NOW = Date.parse('2026-11-30T06:00:00Z')
const pid = name => createHash('sha256').update(name).digest('hex')
const LANE = '11111111-1111-4111-8111-111111111111' // tab restored, not opened yet
const GONE = '22222222-2222-4222-8222-222222222222' // tab closed for real
const CODEX = '33333333-3333-4333-8333-333333333333'

function folder(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unopened-'))
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body))
  return dir
}
const live = new Set([process.pid])
const exists = p => live.has(p)
// What Terminal Resume writes for a window with the lane's tab not opened yet.
const window = (owner, tabs) => ({ [`${owner}.json`]: { version: 1, pid: owner, tabs } })

function row(agent, conversationId, extra, runtime = 'claude') {
  return { agent, participant_id: pid(agent), owner_since: NOW - 3600000, after_cursor: 0, received_cursor: 0, ring_times: [], deliveries: {},
    session: { id: conversationId, runtime, profileHome: '/fixture/profile', clientPid: 4242, clientStart: 'gone', conversationId }, ...extra }
}
function state(extra) {
  return { version: 1, read_index: 1, ring_times: [],
    participants: { [pid('Lane')]: { id: pid('Lane'), name: 'Lane', source: 'agent' }, [pid('Gone')]: { id: pid('Gone'), name: 'Gone', source: 'agent' } },
    rooms: { lanes: { routed_cursor: 0, members: { Lane: row('Lane', LANE, extra), Gone: row('Gone', GONE, extra) } } } }
}
const report = (s, isClosed, isUnopened) => Object.fromEntries(members(s, 'lanes', NOW, () => false, () => [], isClosed, isUnopened).map(m => [m.name, m]))
const snapshot = () => unopenedSnapshot({ dir: folder(window(process.pid, [{ kind: 'claude', sessionId: LANE }])), exists })

test('a still-joined lane whose tab is not opened yet reads unopened, a gone one closed', () => {
  const rows = report(state({ joined: true }), () => true, snapshot())
  assert.equal(rows.Gone.status, 'closed')
  assert.equal(rows.Lane.status, 'unopened')
  assert.equal(rows.Lane.joined, false)
  assert.equal(rows.Lane.wakeable, false)
})

test('a lane reconcile deactivated, with its tab not opened yet, reads unopened', () => {
  const rows = report(state({ joined: false, left_reason: 'session_closed' }), undefined, snapshot())
  assert.equal(rows.Gone.status, 'closed')
  assert.equal(rows.Lane.status, 'unopened')
})

test('a lane that left on purpose stays left even with a tab waiting', () => {
  assert.equal(report(state({ joined: false, left_reason: 'explicit' }), undefined, snapshot()).Lane.status, 'left')
})

test('mail held for an unopened lane says so, and is not counted as mail to a closed session', () => {
  const s = state({ joined: false, left_reason: 'session_closed' })
  const isUnopened = snapshot()
  assert.equal(absentReason(s, s.rooms.lanes, pid('Lane'), undefined, isUnopened), 'unopened')
  assert.equal(absentReason(s, s.rooms.lanes, pid('Gone'), undefined, isUnopened), 'closed')
  const message = (id, to, cursor) => ({ id, message_id: id, cursor, ts: new Date(NOW - 60000).toISOString(), from: 'Boss', from_id: null, to, to_id: pid(to), channel: 'main', reply_to: null, message: 'x' })
  const records = () => [message('m1', 'Lane', 1), message('m2', 'Gone', 2)]
  s.rooms.lanes.routed_cursor = 2
  s.rooms.lanes.members.Lane.deliveries = { m1: { status: 'pending', attempts: 0, updated: new Date(NOW).toISOString() } }
  s.rooms.lanes.members.Gone.deliveries = { m2: { status: 'pending', attempts: 0, updated: new Date(NOW).toISOString() } }
  const result = unreadReport(s, NOW, records, isUnopened)
  assert.equal(result.orphans.count, 1)
  assert.deepEqual(Object.fromEntries(result.recipients.map(r => [r.name, r.status])), { Gone: 'closed', Lane: 'unopened' })
})

test('reader: only live windows count, bad files are skipped, codex threads are keyed apart', () => {
  const dead = spawnSync(process.execPath, ['-e', '']).pid // exited and reaped
  const dir = folder({
    ...window(process.pid, [{ kind: 'claude', sessionId: LANE.toUpperCase() }, { kind: 'codex', sessionId: CODEX }, { kind: 'claude', sessionId: 'not-a-uuid' }]),
    ...window(dead, [{ kind: 'claude', sessionId: GONE }]),
    '1234.json': '{ broken',
    '42.json': { version: 1, pid: 43, tabs: [{ kind: 'claude', sessionId: GONE }] }, // pid must match the file name
    'notes.txt': 'ignored',
  })
  const found = readUnopened({ dir, exists: p => p === process.pid || p === 43 })
  assert.deepEqual([...found.claude], [LANE])
  assert.deepEqual([...found.codex], [CODEX])
  const isUnopened = unopenedSnapshot({ dir, exists })
  assert.equal(isUnopened({ runtime: 'codex', id: CODEX }), true)
  assert.equal(isUnopened({ runtime: 'claude', id: CODEX }), false)
  assert.equal(isUnopened({ runtime: 'manual', id: LANE }), false)
})

test('reader: a missing folder means no unopened tabs', () => {
  assert.deepEqual(readUnopened({ dir: path.join(os.tmpdir(), 'no-such-unopened-folder') }), { claude: new Set(), codex: new Set() })
})

test('folder sits next to Terminal Resume spawn state on each platform', () => {
  assert.equal(unopenedDir('/Users/u', 'darwin'), '/Users/u/Library/Application Support/terminal-resume/unopened')
  assert.equal(unopenedDir('C:\\Users\\u', 'win32'), 'C:\\Users\\u\\AppData\\Local\\terminal-resume\\unopened')
  assert.equal(resumeRequestsDir('C:\\Users\\u', 'win32'), 'C:\\Users\\u\\AppData\\Local\\terminal-resume\\resume-requests')
})

test('reader: a pile of dead windows\' files does not hide a live one', () => {
  const files = {}
  for (let pid = 100000; pid < 100100; pid++) Object.assign(files, window(pid, [{ kind: 'claude', sessionId: GONE }]))
  Object.assign(files, window(process.pid, [{ kind: 'claude', sessionId: LANE }]))
  const found = readUnopened({ dir: folder(files), exists: p => p === process.pid })
  assert.deepEqual([...found.claude], [LANE])
})
