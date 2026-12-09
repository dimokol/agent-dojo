// Wake on mail for lanes whose restored tab isn't opened yet, through the real service, store and
// controller: direct mail asks Terminal Resume to resume that one tab (a file in resume-requests/),
// fyi mail and broadcasts never do, the request is written once while it waits, and the mail rings
// once the session is back.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createService } from './server.mjs'
import { createStore } from './store.mjs'
import { createAdapters } from './adapters.mjs'
import { createController } from './controller.mjs'
import { unopenedSnapshot, requestResume, unopenedDetail, unopenedRequestedDetail } from './unopened-tabs.mjs'
import { claudeEndpoint } from './test-platform.mjs'

const LANE = '12345678-1234-4234-8234-123456789012'
const OTHER = '12345678-1234-4234-8234-123456789099'

function fixture(t, { listed = [LANE], reconcile = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unopened-wake-')))
  fs.chmodSync(dir, 0o700)
  const stateRoot = path.join(dir, 'state'); fs.mkdirSync(stateRoot, { mode: 0o700 })
  const project = path.join(dir, 'project'); fs.mkdirSync(project)
  const unopened = path.join(dir, 'tr', 'unopened'); fs.mkdirSync(unopened, { recursive: true })
  const requests = path.join(dir, 'tr', 'resume-requests')
  // A live VS Code window (this process stands in for its extension host) with the lane's tab unopened.
  fs.writeFileSync(path.join(unopened, `${process.pid}.json`), JSON.stringify({ version: 1, pid: process.pid, tabs: listed.map(sessionId => ({ kind: 'claude', sessionId })) }))
  const store = createStore({ root: path.join(dir, 'chats'), projectRoot: project, stateRoot,
    unopened: () => unopenedSnapshot({ dir: unopened }), requestResume: session => requestResume(session, { dir: requests }) })
  const adapters = createAdapters({ requireProcessIdentity: false, verifiedClaudeVersion: () => true, stateRoot })
  const sender = createService({ store, adapters, env: {}, reconcileEveryMs: reconcile ? 0 : 1e9 })
  const services = [sender]
  t.after(() => { for (const service of services) service.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const requested = () => { try { return fs.readdirSync(requests).filter(name => name.endsWith('.json')) } catch { return [] } }
  return { dir, store, sender, services, requests, requested }
}
async function setup(f, sessionId = LANE) {
  await f.sender.call('create_room', { room: 'r', title: 'r' })
  await f.sender.call('join_room', { room: 'r', agent: 'Sender', session: { id: 'Sender', runtime: 'manual' } })
  return setupLane(f, sessionId)
}
function setupLane(f, sessionId = LANE) {
  // pid 1 is live, but this start time never matches: the server's reconcile deactivates the lane,
  // the way it does every lane after a VS Code relaunch.
  return f.store.join({ room: 'r', agent: 'Lane', session: { id: sessionId, runtime: 'claude', claudeVersion: '2.1.296', profileHome: f.dir,
    endpoint: claudeEndpoint(path.join(f.dir, 'no.sock')), clientPid: 1, clientStart: 'never-matches', conversationId: sessionId } })
}
const row = (posted, agent = 'Lane') => posted.delivery.find(r => r.agent === agent)
const post = (f, extra) => f.sender.call('post', { room: 'r', from: 'Sender', to: 'Lane', message: 'work for you', ...extra })

test('direct mail to an unopened lane is held unopened and asks Terminal Resume to resume it, once', async t => {
  const f = fixture(t); await setup(f)
  const first = await post(f)
  assert.deepEqual(row(first), { agent: 'Lane', state: 'held', reason: 'unopened', detail: unopenedRequestedDetail })
  assert.deepEqual(f.requested(), [`${LANE}.json`])
  const request = JSON.parse(fs.readFileSync(path.join(f.requests, `${LANE}.json`), 'utf8'))
  assert.deepEqual({ ...request, requestedAt: typeof request.requestedAt }, { version: 1, kind: 'claude', sessionId: LANE, requestedAt: 'string' })
  // More mail while the request waits adds nothing and leaves no temp files behind.
  const second = await post(f, { message: 'and this' })
  assert.equal(row(second).reason, 'unopened')
  assert.deepEqual(fs.readdirSync(f.requests), [`${LANE}.json`])
  // The members list agrees.
  const members = await f.sender.call('members', { room: 'r' })
  assert.equal(members.find(m => m.name === 'Lane').status, 'unopened')
})

test('fyi mail to an unopened lane waits without asking for a resume', async t => {
  const f = fixture(t); await setup(f)
  const posted = await post(f, { fyi: true })
  assert.deepEqual(row(posted), { agent: 'Lane', state: 'held', reason: 'unopened', detail: unopenedDetail })
  assert.deepEqual(f.requested(), [])
})

test('an urgent broadcast never resumes unopened lanes', async t => {
  const f = fixture(t); await setup(f)
  await f.sender.call('post', { room: 'r', from: 'Sender', message: 'everyone', urgent: true })
  assert.deepEqual(f.requested(), [])
})

test('a lane whose tab is really gone stays closed and asks for nothing', async t => {
  const f = fixture(t, { listed: [OTHER] }); await setup(f)
  const posted = await post(f)
  assert.equal(row(posted).reason, 'closed')
  assert.deepEqual(f.requested(), [])
})

test('when the window that listed the tab is gone, the lane reads closed again', async t => {
  const f = fixture(t); await setup(f)
  const file = path.join(f.dir, 'tr', 'unopened', `${process.pid}.json`)
  const dead = spawnSync(process.execPath, ['-e', '']).pid // exited and reaped
  fs.writeFileSync(file.replace(`${process.pid}.json`, `${dead}.json`), JSON.stringify({ version: 1, pid: dead, tabs: [{ kind: 'claude', sessionId: LANE }] }))
  fs.unlinkSync(file)
  assert.equal(row(await post(f)).reason, 'closed')
  assert.deepEqual(f.requested(), [])
})

// The other route: the lane is still joined (reconcile hasn't run yet) and its delivery finds the
// process gone. The controller asks for the resume, and once the session is back the same mail rings.
test('a joined lane found offline at delivery asks for a resume, and its mail rings once it is back', async t => {
  const f = fixture(t, { reconcile: false })
  await f.sender.call('create_room', { room: 'r', title: 'r' })
  await f.sender.call('join_room', { room: 'r', agent: 'Sender', session: { id: 'Sender', runtime: 'manual' } })
  f.store.join({ room: 'r', agent: 'Lane', session: { id: LANE, runtime: 'claude', profileHome: f.dir, conversationId: LANE } })
  let back = false
  const delivered = []
  const adapters = { alive: async () => back, deliver: async input => {
    if (!back) return { offline: true, attempted: false, status: 'pending', reason: 'closed', detail: 'offline' }
    delivered.push(...input.messages.map(m => m.id)); return { attempted: true, status: 'rung' }
  } }
  const controller = createController({ store: f.store, adapters })
  const { message_id } = f.store.post({ room: 'r', from: 'Sender', to: 'Lane', message: 'work', sessionId: 'Sender' })
  const [held] = await controller.dispatch('r')
  assert.deepEqual({ reason: held.reason, detail: held.detail }, { reason: 'unopened', detail: unopenedRequestedDetail })
  assert.deepEqual(f.requested(), [`${LANE}.json`])
  // The tab is opened: its session comes back and rejoins (as restoreClaudeMemberships does).
  back = true
  f.store.join({ room: 'r', agent: 'Lane', session: { id: LANE, runtime: 'claude', profileHome: f.dir, conversationId: LANE } })
  const [rung] = await controller.dispatch('r')
  assert.equal(rung.state, 'rung')
  assert.deepEqual(delivered, [message_id])
})

test('requestResume: created once, then waiting; nothing for a manual session; a folder it cannot make is unavailable', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-req-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const requests = path.join(dir, 'resume-requests')
  assert.equal(requestResume({ runtime: 'claude', id: 'x', conversationId: LANE.toUpperCase() }, { dir: requests }), 'requested')
  assert.equal(requestResume({ runtime: 'claude', id: 'x', conversationId: LANE }, { dir: requests }), 'waiting')
  assert.deepEqual(fs.readdirSync(requests), [`${LANE}.json`])
  assert.equal(requestResume({ runtime: 'codex', id: OTHER }, { dir: requests }), 'requested')
  assert.equal(JSON.parse(fs.readFileSync(path.join(requests, `${OTHER}.json`), 'utf8')).kind, 'codex')
  assert.equal(requestResume({ runtime: 'manual', id: LANE }, { dir: requests }), 'unavailable')
  const blocker = path.join(dir, 'file'); fs.writeFileSync(blocker, '')
  assert.equal(requestResume({ runtime: 'claude', id: LANE }, { dir: path.join(blocker, 'sub') }), 'unavailable')
})

test('an urgent broadcast to a joined lane found offline holds it unopened without asking for a resume', async t => {
  const f = fixture(t, { reconcile: false })
  await f.sender.call('create_room', { room: 'r', title: 'r' })
  await f.sender.call('join_room', { room: 'r', agent: 'Sender', session: { id: 'Sender', runtime: 'manual' } })
  f.store.join({ room: 'r', agent: 'Lane', session: { id: LANE, runtime: 'claude', profileHome: f.dir, conversationId: LANE } })
  const adapters = { alive: async () => false, deliver: async () => ({ offline: true, attempted: false, status: 'pending', reason: 'closed', detail: 'offline' }) }
  const controller = createController({ store: f.store, adapters })
  f.store.post({ room: 'r', from: 'Sender', to: 'all', urgent: true, message: 'everyone', sessionId: 'Sender' })
  const [held] = await controller.dispatch('r')
  assert.deepEqual({ reason: held.reason, detail: held.detail }, { reason: 'unopened', detail: unopenedDetail })
  assert.deepEqual(f.requested(), [])
})

test('requestResume: a stale or unreadable request is replaced, a non-UUID id is refused', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-req-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, `${LANE}.json`)
  const at = Date.parse('2026-12-06T10:00:00Z')
  const lane = { runtime: 'claude', id: LANE }
  assert.equal(requestResume(lane, { dir, now: () => at }), 'requested')
  assert.equal(requestResume(lane, { dir, now: () => at + 9 * 60000 }), 'waiting')
  assert.equal(requestResume(lane, { dir, now: () => at + 11 * 60000 }), 'requested')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).requestedAt, new Date(at + 11 * 60000).toISOString())
  fs.writeFileSync(file, '{ broken')
  assert.equal(requestResume(lane, { dir, now: () => at + 12 * 60000 }), 'requested')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 1)
  assert.equal(requestResume({ runtime: 'claude', id: 'not-a-uuid' }, { dir }), 'unavailable')
  assert.equal(requestResume({ runtime: 'claude', id: '../../etc/x' }, { dir }), 'unavailable')
  assert.deepEqual(fs.readdirSync(dir), [`${LANE}.json`], 'no temp files left')
})

// The deactivated route end to end: the post asks for a resume, the tab is opened, the session's
// start-up restore rejoins it, and the mail held for it rings, the same message once.
test('a deactivated unopened lane gets its held mail rung once the tab is opened', async t => {
  const f = fixture(t); await setup(f)
  const { message_id } = await post(f)
  assert.deepEqual(f.requested(), [`${LANE}.json`])
  let back = false
  const delivered = []
  const adapters = { alive: async () => back, deliver: async input => {
    if (!back) return { offline: true, attempted: false, status: 'pending', reason: 'closed', detail: 'offline' }
    delivered.push(...input.messages.map(m => m.id)); return { attempted: true, status: 'rung' }
  } }
  const controller = createController({ store: f.store, adapters })
  back = true
  f.store.join({ room: 'r', agent: 'Lane', session: { id: LANE, runtime: 'claude', profileHome: f.dir, conversationId: LANE } })
  const results = await controller.dispatch('r')
  assert.equal(results.find(r => r.agent === 'Lane').state, 'rung')
  assert.deepEqual(delivered, [message_id])
  assert.equal((await f.sender.call('members', { room: 'r' })).find(m => m.name === 'Lane').status, 'joined')
})

test('a joined offline lane with a broadcast and a direct message pending asks for a resume once', async t => {
  const f = fixture(t, { reconcile: false })
  await f.sender.call('create_room', { room: 'r', title: 'r' })
  await f.sender.call('join_room', { room: 'r', agent: 'Sender', session: { id: 'Sender', runtime: 'manual' } })
  f.store.join({ room: 'r', agent: 'Lane', session: { id: LANE, runtime: 'claude', profileHome: f.dir, conversationId: LANE } })
  const adapters = { alive: async () => false, deliver: async () => ({ offline: true, attempted: false, status: 'pending', reason: 'closed', detail: 'offline' }) }
  const controller = createController({ store: f.store, adapters })
  f.store.post({ room: 'r', from: 'Sender', to: 'all', urgent: true, message: 'everyone', sessionId: 'Sender' })
  f.store.post({ room: 'r', from: 'Sender', to: 'Lane', message: 'you', sessionId: 'Sender' })
  const [held] = await controller.dispatch('r')
  assert.equal(held.detail, unopenedRequestedDetail)
  assert.deepEqual(f.requested(), [`${LANE}.json`])
})

const offline = { async deliver() { return { offline: true, attempted: false, status: 'pending', reason: 'closed', detail: 'offline' } } }
// Mail from another project: the lane's project is the fixture's, the sender posts from a second one.
async function across(t, options) {
  const f = fixture(t, options)
  await f.sender.call('create_room', { room: 'r', title: 'r' })
  // The lane is joined, then (gone) its project notices the dead process before any mail arrives.
  const lane = async ({ gone }) => { const member = await setupLane(f); if (gone) f.store.deactivateSession(member.session.id, member.session) }
  const projectRoot = path.join(f.dir, 'second'); fs.mkdirSync(projectRoot)
  const store = createStore({ root: path.join(f.dir, 'chats'), projectRoot, stateRoot: f.store.stateRoot, ...f.store.unopenedHooks })
  const second = createService({ store, adapters: offline, env: {}, reconcileEveryMs: 1e9 })
  f.services.push(second)
  await second.call('create_room', { room: 'work', title: 'work' })
  await second.call('join_room', { room: 'work', agent: 'Far', session: { id: 'Far', runtime: 'manual' } })
  return { ...f, lane, send: extra => second.call('post', { room: 'work', from: 'Far', to: 'Lane', message: 'from afar', ...extra }) }
}

for (const gone of [false, true]) {
  const when = gone ? 'after its project saw it close' : 'while its project still has it joined'
  test(`direct mail from another project asks for the unopened tab, ${when}`, async t => {
    const f = await across(t); await f.lane({ gone })
    const posted = await f.send()
    assert.deepEqual([posted.project, posted.room], ['project', 'r'])
    assert.deepEqual(posted.delivery, [{ agent: 'Lane', state: 'held', reason: 'unopened', detail: unopenedRequestedDetail }])
    assert.deepEqual(f.requested(), [`${LANE}.json`])
    assert.equal(posted.note, undefined)
    if (gone) assert.match(posted.route_note, /its tab in room r under project project isn't opened yet, so this is held there until it is back/)
  })
  test(`fyi mail from another project asks for nothing, ${when}`, async t => {
    const f = await across(t); await f.lane({ gone })
    await f.send({ fyi: true })
    assert.deepEqual(f.requested(), [])
  })
}

test('mail from another project to a tab that is really closed, or a name that left, asks for nothing', async t => {
  const closed = await across(t, { listed: [OTHER] }); await closed.lane({ gone: true })
  assert.equal(row(await closed.send()).reason, 'closed')
  assert.deepEqual(closed.requested(), [])
  const left = await across(t); await left.lane({ gone: false })
  left.store.leave({ room: 'r', agent: 'Lane', sessionId: LANE })
  assert.equal(row(await left.send()).reason, 'left')
  assert.deepEqual(left.requested(), [])
})
