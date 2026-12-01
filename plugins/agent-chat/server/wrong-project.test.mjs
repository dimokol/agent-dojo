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
  for (const name of ['TrackTools', 'TsabukaDesk', 'HandPen', 'StartSmooth', 'DriveList', 'RideblyMacLead'])
    await open(there).service.call('join_room', { room: 'pc-desk', agent: name, session: { id: name, runtime: 'manual' } })
  // dimokritos.dev: a native Claude worker.
  const self = processIdentity(process.pid)
  const session = { runtime: 'claude', id: LAUNCH, profileHome: profile, clientPid: self.pid, clientStart: self.start, serverPid: self.pid, serverStart: self.start }
  const worker = open(here, { adapters: { deliver: async () => ({ status: 'accepted' }) }, inferSession: () => session, resolveConversation: () => CONV })
  return { open, here, there, worker }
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

const REFUSED = name => `${name} has never been in this project (dimokritos.dev). It is in room pc-desk under project dimokol.com; rooms are per project. Nothing was sent.`

test('the 2026-11-30 case: mail to names that live only in another project is refused and stores nothing', async t => {
  const f = await fixture(t)
  await f.worker.service.call('join_room', { room: 'pc-desk', agent: 'AnytypeDigest' })
  for (const name of ['TrackTools', 'TsabukaDesk', 'tracktools']) {
    await assert.rejects(f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', to: name, message: 'report' }), error => {
      assert.equal(error.message, REFUSED(name)); assert.match(error.message, ALLOWED_ERROR); return true
    })
  }
  assert.deepEqual(f.worker.store.history({ room: 'pc-desk' }), [])
})

test('a refused first post joins nothing and makes no room', async t => {
  const f = await fixture(t)
  await assert.rejects(f.worker.service.call('post', { room: 'pc-desk', from: 'AnytypeDigest', to: 'TrackTools', message: 'report' }), { message: REFUSED('TrackTools') })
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
