import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from './store.mjs'
import { createService, ALLOWED_ERROR } from './server.mjs'
import { processIdentity } from './native-session.mjs'

// 2026-11-30: a worker started in dimokritos.dev was told to report in pc-desk, a room of
// dimokol.com. Its join made a new empty pc-desk in dimokritos.dev and its mail to TrackTools
// and TsabukaDesk was held as not_in_room, which read like normal waiting mail. Fixture names
// and texts only; no real room is read.
const LAUNCH = '33333333-3333-4333-8333-333333333333', CONV = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const manual = { async deliver() { return { attempted: false, status: 'unsupported', detail: 'manual' } } }

async function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-wrong-project-')))
  const root = path.join(dir, 'chats'), stateRoot = path.join(dir, 'state'), profile = path.join(dir, 'profile')
  const there = path.join(dir, 'dimokol.com'), here = path.join(dir, 'dimokritos.dev')
  for (const folder of [stateRoot, profile, there, here]) fs.mkdirSync(folder, { mode: 0o700 })
  const services = []
  t.after(() => { for (const service of services) service.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const open = (projectRoot, options = {}) => {
    const store = createStore({ root, projectRoot, stateRoot })
    const service = createService({ store, env: {}, adapters: manual, ...options })
    services.push(service)
    return { store, service }
  }
  // dimokol.com: pc-desk with six members.
  const owner = open(there)
  await owner.service.call('create_room', { room: 'pc-desk', title: 'pc-desk' })
  const peers = {}
  for (const name of ['TrackTools', 'TsabukaDesk', 'HandPen', 'StartSmooth', 'DriveList', 'RideblyMacLead']) {
    peers[name] = open(there)
    await peers[name].service.call('join_room', { room: 'pc-desk', agent: name, session: { id: name, runtime: 'manual' } })
  }
  // dimokritos.dev: a native Claude worker.
  const self = processIdentity(process.pid)
  const session = { runtime: 'claude', id: LAUNCH, profileHome: profile, clientPid: self.pid, clientStart: self.start, serverPid: self.pid, serverStart: self.start }
  const worker = open(here, { adapters: { deliver: async () => ({ status: 'accepted' }) }, inferSession: () => session, resolveConversation: () => CONV })
  return { open, here, there, worker, peers }
}

const WARNING = 'Created a new room pc-desk in dimokritos.dev. A room pc-desk with 6 members exists under dimokol.com; rooms are per project.'

test('joining a new room whose name exists in another project warns once', async t => {
  const f = await fixture(t)
  const joined = await f.worker.service.call('join_room', { room: 'pc-desk', agent: 'AnytypeDigest' })
  assert.equal(joined.room_note, WARNING)
  // Joining the now existing room again says nothing new.
  const again = await f.worker.service.call('join_room', { room: 'pc-desk', agent: 'AnytypeDigest' })
  assert.equal(again.room_note, undefined)
})

test('a first post that creates the room warns the same way', async t => {
  const f = await fixture(t)
  const posted = await f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', message: 'status', fyi: true })
  assert.equal(posted.room_note, WARNING)
  const next = await f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', message: 'more', fyi: true })
  assert.equal(next.room_note, undefined)
})

test('create_room warns too; a name no other project uses does not', async t => {
  const f = await fixture(t)
  const reader = f.open(f.here)
  assert.equal((await reader.service.call('create_room', { room: 'pc-desk', title: 'pc-desk' })).room_note, WARNING)
  assert.equal((await reader.service.call('create_room', { room: 'only-here', title: 'only-here' })).room_note, undefined)
  const fresh = await f.worker.service.call('join_room', { room: 'another-new-room', agent: 'AnytypeDigest' })
  assert.equal(fresh.room_note, undefined)
})

test('joining a room that already exists in this project says nothing, even if another project has one', async t => {
  const f = await fixture(t)
  const local = f.open(f.here)
  await local.service.call('create_room', { room: 'pc-desk', title: 'pc-desk' })
  const joined = await f.worker.service.call('join_room', { room: 'pc-desk', agent: 'AnytypeDigest' })
  assert.equal(joined.room_note, undefined)
})

// Since 2026-12-04 mail to a name joined in exactly one other project goes there instead.
const ROUTED = name => `${name} is not in dimokritos.dev; this went to room pc-desk under project dimokol.com, where ${name} is joined. A reply comes back to you here.`

test('mail to a name joined only in another project is delivered there, marked with the sender project', async t => {
  const f = await fixture(t)
  await f.worker.service.call('join_room', { room: 'pc-desk', agent: 'AnytypeDigest' })
  const posted = await f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', to: 'TrackTools', message: 'report' })
  assert.equal(posted.project, 'dimokol.com'); assert.equal(posted.room, 'pc-desk'); assert.equal(posted.route_note, ROUTED('TrackTools'))
  assert.deepEqual(f.worker.store.history({ room: 'pc-desk' }), [])
  const inbox = await f.peers.TrackTools.service.call('inbox', { room: 'pc-desk', agent: 'TrackTools' })
  assert.deepEqual(inbox.map(row => [row.from, row.from_project, row.message]), [['AnytypeDigest', 'dimokritos.dev', 'report']])
  // Case does not matter, as for any name.
  assert.equal((await f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', to: 'tracktools', message: 'again' })).project, 'dimokol.com')
})

test('a reply goes back to the project the sender is joined in, with or without reply_to', async t => {
  const f = await fixture(t)
  await f.worker.service.call('join_room', { room: 'pc-desk', agent: 'AnytypeDigest' })
  const first = await f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', to: 'TrackTools', message: 'report' })
  const reply = await f.peers.TrackTools.service.call('post', { room: 'pc-desk', from: 'TrackTools', to: 'AnytypeDigest', reply_to: first.message_id, message: 'got it' })
  assert.equal(reply.project, 'dimokritos.dev')
  const plain = await f.peers.TsabukaDesk.service.call('post', { room: 'pc-desk', from: 'TsabukaDesk', to: 'AnytypeDigest', message: 'me too' })
  assert.equal(plain.project, 'dimokritos.dev')
  const inbox = await f.worker.service.call('inbox', { room: 'pc-desk', agent: 'AnytypeDigest' })
  assert.deepEqual(inbox.map(row => [row.from, row.from_project, row.message]), [['TrackTools', 'dimokol.com', 'got it'], ['TsabukaDesk', 'dimokol.com', 'me too']])
  // The sender's name did not become a dimokol.com name by being carried there.
  assert.equal(f.peers.TrackTools.store.nameKnown('AnytypeDigest'), false)
})

test('a name joined in two other projects needs project; a wrong project is refused', async t => {
  const f = await fixture(t)
  const third = path.join(path.dirname(f.here), 'third.dev'); fs.mkdirSync(third, { mode: 0o700 })
  const t3 = f.open(third)
  await t3.service.call('create_room', { room: 'desk', title: 'desk' })
  await t3.service.call('join_room', { room: 'desk', agent: 'TrackTools', session: { id: 'tt3', runtime: 'manual' } })
  await f.worker.service.call('join_room', { room: 'pc-desk', agent: 'AnytypeDigest' })
  await assert.rejects(f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', to: 'TrackTools', message: 'x' }), error => {
    assert.match(error.message, /^TrackTools is joined in more than one project \((dimokol\.com, third\.dev|third\.dev, dimokol\.com)\); pass project to choose\. Nothing was sent\.$/)
    assert.match(error.message, ALLOWED_ERROR); return true })
  const chosen = await f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', to: 'TrackTools', project: 'third.dev', message: 'x' })
  assert.deepEqual([chosen.project, chosen.room], ['third.dev', 'desk'])
  await assert.rejects(f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', to: 'Nobody', project: 'dimokol.com', message: 'x' }), error => {
    assert.equal(error.message, 'Nobody is not joined in any room of project dimokol.com. Nothing was sent.'); assert.match(error.message, ALLOWED_ERROR); return true })
})

const REFUSED = name => `${name} has never been in this project (dimokritos.dev). It is in room pc-desk under project dimokol.com; rooms are per project. Nothing was sent.`

test('a name in another project that is not joined anywhere now is still refused and stores nothing', async t => {
  const f = await fixture(t)
  await f.peers.HandPen.service.call('leave_room', { room: 'pc-desk', agent: 'HandPen' })
  await f.worker.service.call('join_room', { room: 'pc-desk', agent: 'AnytypeDigest' })
  await assert.rejects(f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', to: 'HandPen', message: 'report' }), error => {
    assert.equal(error.message, REFUSED('HandPen')); assert.match(error.message, ALLOWED_ERROR); return true })
  assert.deepEqual(f.worker.store.history({ room: 'pc-desk' }), [])
})

test('a sender joined nowhere here is told to join first; nothing is made', async t => {
  const f = await fixture(t)
  await assert.rejects(f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', to: 'TrackTools', message: 'report' }), error => {
    assert.equal(error.message, 'join a room in dimokritos.dev first, so a reply from TrackTools can reach you. Nothing was sent.'); assert.match(error.message, ALLOWED_ERROR); return true })
  assert.equal(f.worker.store.hasRoom('pc-desk'), false)
  assert.deepEqual(f.worker.store.memberships(), [])
})

test('a name seen nowhere is held as not_yet_in_project and reaches the session that joins under it', async t => {
  const f = await fixture(t)
  const posted = await f.worker.service.call('post', { room: 'tasks', from: 'Lead', to: 'FutureWorker', message: 'start on task 1' })
  assert.deepEqual(posted.delivery, [{ agent: 'FutureWorker', state: 'held', reason: 'not_yet_in_project',
    detail: 'Nobody named FutureWorker has joined any room in this project (dimokritos.dev) yet; the mail waits until a session joins under that name. Rooms are per project.' }])
  const worker = f.open(f.here)
  await worker.service.call('join_room', { room: 'tasks', agent: 'FutureWorker', session: { id: 'future', runtime: 'manual' } })
  assert.deepEqual((await worker.service.call('inbox', { room: 'tasks', agent: 'FutureWorker' })).map(row => row.message), ['start on task 1'])
})

test('a name that was in this project and left is still held, even if another project has it too', async t => {
  const f = await fixture(t)
  const local = f.open(f.here)
  await local.service.call('create_room', { room: 'side', title: 'side' })
  await local.service.call('join_room', { room: 'side', agent: 'TrackTools', session: { id: 'tt-here', runtime: 'manual' } })
  await local.service.call('leave_room', { room: 'side', agent: 'TrackTools' })
  await f.worker.service.call('join_room', { room: 'pc-desk', agent: 'AnytypeDigest' })
  const posted = await f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', to: 'TrackTools', message: 'report' })
  assert.deepEqual(posted.delivery.map(row => [row.agent, row.state, row.reason]), [['TrackTools', 'held', 'not_in_room']])
  // A name only seen as a sender in this project's log counts as known too.
  const there = await f.open(f.here)
  await there.service.call('join_room', { room: 'side', agent: 'HandPen', session: { id: 'hp-here', runtime: 'manual' } })
  await there.service.call('post', { room: 'side', from: 'HandPen', message: 'hi', fyi: true })
  assert.equal(f.worker.store.nameKnown('handpen'), true)
})

test('broadcasts and mail to joined members are unchanged', async t => {
  const f = await fixture(t)
  await f.worker.service.call('join_room', { room: 'pc-desk', agent: 'AnytypeDigest' })
  const peer = f.open(f.here)
  await peer.service.call('join_room', { room: 'pc-desk', agent: 'Peer', session: { id: 'peer', runtime: 'manual' } })
  const direct = await f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', to: 'Peer', message: 'hi' })
  assert.equal(direct.delivery.some(row => ['not_in_room', 'not_yet_in_project'].includes(row.reason)), false)
  const broadcast = await f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', message: 'note', fyi: true })
  assert.ok(broadcast.message_id)
  assert.equal(f.worker.store.history({ room: 'pc-desk' }).length, 2)
})

// 2026-12-04: a post from agent-chats to PCDesk, which only a session on the PC holds in the shared
// room pc-desk, was stored and queued for the hub, which refuses a sender with no name there, so it
// would have waited in the outbox for good. It is refused until the hub can carry such mail.
test('cross-project mail whose only holder is on another device, in a shared room, is refused and stores nothing', async t => {
  const f = await fixture(t)
  const there = f.open(f.there).store
  there.createRoom({ room: 'desk', title: 'desk', shared: { project: 'example.com/owner/repo' } })
  there.setRemoteMember('desk', { alias: 'PCDesk', device: 'pc', device_name: 'pc', participant: 'p1', joined: true, runtime: 'claude' })
  await f.worker.service.call('join_room', { room: 'work', agent: 'AnytypeDigest' })
  const text = 'PCDesk is reachable only in shared room desk of project dimokol.com, and the hub does not carry mail from another project yet; post from a session joined there. Nothing was sent.'
  await assert.rejects(f.worker.service.call('post', { room: 'work', from: 'AnytypeDigest', to: 'PCDesk', message: 'status' }), { message: text })
  assert.match(text, ALLOWED_ERROR)
  assert.equal(there.history({ room: 'desk', limit: 100 }).length, 0)
  // A name joined both in a shared room and in a room on this machine goes to the local room.
  there.join({ room: 'desk', agent: 'TrackTools', session: there.memberships().find(row => row.agent === 'TrackTools').session })
  // The sender's room is called desk too, so desk is the room the route would pick first.
  await f.worker.service.call('join_room', { room: 'desk', agent: 'AnytypeDigest' })
  const posted = await f.worker.service.call('post', { room: 'desk', from: 'AnytypeDigest', to: 'TrackTools', message: 'status', project: 'dimokol.com' })
  assert.equal(posted.project, 'dimokol.com'); assert.equal(posted.room, 'pc-desk')
  assert.equal(there.history({ room: 'desk', limit: 100 }).length, 0)
  assert.equal(there.history({ room: 'pc-desk', limit: 100 }).at(-1).message, 'status')
})
