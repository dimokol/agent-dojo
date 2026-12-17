import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from './store.mjs'
import { createService, ALLOWED_ERROR } from './server.mjs'
import { recordHandoffs } from './handoffs.mjs'

// 2026-12-09: a post to wake-study, which had left its rooms in dimokol.com, was refused from
// another project, while dimokol.com itself holds mail for such a name. Cross-project mail is
// held the same way now: in the name's last room there. Fixture names and texts only.
const manual = { async deliver() { return { attempted: false, status: 'unsupported', detail: 'manual' } } }
const session = id => ({ id, runtime: 'manual' })

async function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-left-mail-')))
  const root = path.join(dir, 'chats'), stateRoot = path.join(dir, 'state')
  fs.mkdirSync(stateRoot, { mode: 0o700 })
  const services = []
  t.after(() => { for (const service of services) service.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const open = (project, adapters = manual) => {
    const projectRoot = path.join(dir, project)
    if (!fs.existsSync(projectRoot)) fs.mkdirSync(projectRoot, { mode: 0o700 })
    const store = createStore({ root, projectRoot, stateRoot })
    const service = createService({ store, env: {}, adapters })
    services.push(service)
    return { store, service, join: (room, agent) => service.call('join_room', { room, agent, session: session(agent) }), call: service.call.bind(service) }
  }
  // there: the lane's project, with rooms tsabuka and pc-desk. here: the sender's.
  const room = (from, name) => from.call('create_room', { room: name, title: name })
  const lane = open('there')
  await room(lane, 'tsabuka'); await room(lane, 'pc-desk')
  const sender = open('here')
  await room(sender, 'work'); await sender.join('work', 'Sender')
  const post = (extra = {}) => sender.call('post', { room: 'work', from: 'Sender', to: 'Lane', message: 'report', ...extra })
  const refused = async (args, message) => assert.rejects(post(args), error => {
    assert.equal(error.message, message); assert.match(error.message, ALLOWED_ERROR); return true })
  const logged = () => lane.store.listRooms().reduce((sum, row) => sum + row.messages, 0) + sender.store.history({ room: 'work' }).length
  return { open, room, lane, sender, post, refused, logged, stateRoot, there: lane.store }
}
const inboxOf = async (from, room = 'pc-desk') => (await from.call('inbox', { room, agent: 'Lane' })).map(row => [row.from, row.from_project, row.message])
const REPORT = ['Sender', 'here', 'report']
const heldRow = posted => posted.delivery.map(row => [row.agent, row.state, row.reason])

test('a joined name gets cross-project mail as before, with no word of leaving', async t => {
  const f = await fixture(t)
  await f.lane.join('pc-desk', 'Lane')
  const posted = await f.post()
  assert.equal(posted.route_note, 'Lane is not in here; this went to room pc-desk under project there, where Lane is joined. A reply comes back to you here.')
  assert.equal(posted.delivery.some(row => ['left', 'closed'].includes(row.reason)), false)
  assert.deepEqual(await inboxOf(f.lane), [REPORT])
})

for (const project of [undefined, 'there']) test(`mail to a name that left is held in its last room and delivered when it rejoins (project ${project ?? 'not given'})`, async t => {
  const f = await fixture(t)
  await f.lane.join('pc-desk', 'Lane')
  await f.lane.call('leave_room', { room: 'pc-desk', agent: 'Lane' })
  const posted = await f.post({ project })
  assert.deepEqual([posted.project, posted.room], ['there', 'pc-desk'])
  assert.equal(posted.route_note, 'Lane is not in here; it left room pc-desk under project there, so this is held there until it is back. A reply comes back to you here.')
  assert.deepEqual(posted.delivery, [{ agent: 'Lane', state: 'held', reason: 'left', detail: 'It left room pc-desk; the mail waits until that name is back in it.' }])
  assert.equal(posted.note, undefined, 'nothing rang, so the sender is not told to wait for a reply')
  await f.lane.join('pc-desk', 'Lane')
  assert.deepEqual(await inboxOf(f.lane), [REPORT])
})

test('a rejoin reads only the mail it has not read: mail from before the leave does not come twice', async t => {
  const f = await fixture(t)
  await f.lane.join('pc-desk', 'Lane')
  await f.post({ message: 'before' })
  const own = { room: 'pc-desk', agent: 'Lane' }
  // written: the read reached the session, as the connection reports it; the next call confirms it.
  f.lane.service.written('inbox', own, await f.lane.call('inbox', own))
  assert.deepEqual(await f.lane.call('inbox', own), [])
  await f.lane.call('leave_room', { room: 'pc-desk', agent: 'Lane' })
  await f.post({ message: 'while out' })
  await f.lane.join('pc-desk', 'Lane')
  assert.deepEqual(await inboxOf(f.lane), [['Sender', 'here', 'while out']])
})

test('mail to a name whose tab closed is held as closed and delivered when it is back', async t => {
  const f = await fixture(t)
  await f.lane.join('pc-desk', 'Lane')
  f.there.deactivateSession('Lane')
  const posted = await f.post()
  assert.equal(posted.route_note, 'Lane is not in here; its tab in room pc-desk under project there closed, so this is held there until it is back. A reply comes back to you here.')
  assert.deepEqual(posted.delivery, [{ agent: 'Lane', state: 'held', reason: 'closed', detail: 'Its tab closed; the mail waits in room pc-desk until that name is back in it.' }])
  await f.lane.join('pc-desk', 'Lane')
  assert.deepEqual(await inboxOf(f.lane), [REPORT])
})

test('a new session that takes over the closed name gets the held mail', async t => {
  const f = await fixture(t)
  await f.lane.join('pc-desk', 'Lane')
  f.there.deactivateSession('Lane')
  await f.post()
  const next = f.open('there')
  await next.call('join_room', { room: 'pc-desk', agent: 'Lane', session: session('lane-2') })
  assert.deepEqual(await inboxOf(next), [REPORT])
})

test('a name never seen in the named project, or in a project that is not there, is refused and stores nothing', async t => {
  const f = await fixture(t)
  await f.refused({ to: 'Nobody', project: 'there' }, 'Nobody is not joined in any room of project there. Nothing was sent.')
  await f.refused({ to: 'Nobody', project: 'nowhere' }, 'Nobody is not joined in any room of project nowhere. Nothing was sent.')
  assert.equal(f.logged(), 0)
})

test('the last room is one its tab closed in, before one it left', async t => {
  const f = await fixture(t)
  await f.lane.join('tsabuka', 'Lane'); await f.lane.join('pc-desk', 'Lane')
  await f.lane.call('leave_room', { room: 'pc-desk', agent: 'Lane' })
  f.there.deactivateSession('Lane')
  const posted = await f.post()
  assert.deepEqual([posted.room, ...heldRow(posted)], ['tsabuka', ['Lane', 'held', 'closed']])
})

test('of the rooms it left, the last one is where it last acted, not the last it joined', async t => {
  const f = await fixture(t)
  await f.lane.join('tsabuka', 'Lane'); await f.lane.join('pc-desk', 'Lane')
  await f.lane.call('post', { room: 'tsabuka', from: 'Lane', message: 'status', fyi: true })
  for (const room of ['tsabuka', 'pc-desk']) await f.lane.call('leave_room', { room, agent: 'Lane' })
  assert.equal((await f.post()).room, 'tsabuka')
})

test('a name joined in one project and left in another goes where it is joined, unless project says otherwise', async t => {
  const f = await fixture(t)
  await f.lane.join('pc-desk', 'Lane')
  await f.lane.call('leave_room', { room: 'pc-desk', agent: 'Lane' })
  const third = f.open('third')
  await f.room(third, 'desk'); await third.join('desk', 'Lane')
  assert.equal((await f.post()).project, 'third')
  const named = await f.post({ project: 'there' })
  assert.deepEqual([named.project, ...heldRow(named)], ['there', ['Lane', 'held', 'left']])
})

test('a name that left in two projects needs project, and stores nothing without it', async t => {
  const f = await fixture(t)
  const third = f.open('third')
  await f.room(third, 'desk')
  for (const [from, room] of [[f.lane, 'pc-desk'], [third, 'desk']]) { await from.join(room, 'Lane'); await from.call('leave_room', { room, agent: 'Lane' }) }
  await f.refused({}, 'Lane left or closed in more than one project (there, third); pass project to choose. Nothing was sent.')
  assert.equal(f.logged(), 0)
  assert.equal((await f.post({ project: 'third' })).room, 'desk')
})

test('a reply to mail from another project is held there once its sender left', async t => {
  const f = await fixture(t)
  // Two projects know the name, so only the mail replied to says which one.
  const third = f.open('third')
  await f.room(third, 'desk')
  for (const [from, room] of [[f.lane, 'pc-desk'], [third, 'desk']]) await from.join(room, 'Lane')
  const asked = await third.call('post', { room: 'desk', from: 'Lane', to: 'Sender', message: 'question' })
  for (const [from, room] of [[f.lane, 'pc-desk'], [third, 'desk']]) await from.call('leave_room', { room, agent: 'Lane' })
  const reply = await f.post({ reply_to: asked.message_id })
  assert.deepEqual([reply.project, ...heldRow(reply)], ['third', ['Lane', 'held', 'left']])
})

test('a name that handed off in its project is refused with its successor, not held for nobody', async t => {
  const f = await fixture(t)
  await f.lane.join('pc-desk', 'Lane')
  const [{ participant_id: id }] = f.there.memberships()
  f.there.deactivateSession('Lane')
  recordHandoffs(f.stateRoot, [{ project: 'there', name: 'Lane', to: 'Next', by: [id] }], '2026-12-09T10:00:00.000Z')
  await f.refused({}, 'Lane handed off to Next on 2026-12-09; post to Next. Nothing was sent.')
  assert.equal(f.logged(), 0)
})

test('a name that left only a shared room is refused, and the refusal says it left', async t => {
  const f = await fixture(t)
  f.there.createRoom({ room: 'desk', title: 'desk', shared: { project: 'example.com/owner/repo' } })
  f.there.join({ room: 'desk', agent: 'Lane', session: session('Lane') })
  f.there.leave({ room: 'desk', agent: 'Lane', sessionId: 'Lane' })
  await f.refused({}, 'Lane left shared room desk of project there, and the hub does not carry mail from another project yet; post from a session joined there. Nothing was sent.')
  f.there.join({ room: 'desk', agent: 'Lane', session: session('Lane') })
  f.there.deactivateSession('Lane')
  await f.refused({}, 'Lane closed in shared room desk of project there, and the hub does not carry mail from another project yet; post from a session joined there. Nothing was sent.')
  assert.equal(f.logged(), 0)
  // With a room on this machine too, the mail waits there.
  await f.lane.join('pc-desk', 'Lane')
  await f.lane.call('leave_room', { room: 'pc-desk', agent: 'Lane' })
  assert.equal((await f.post()).room, 'pc-desk')
})

test('the refusal for a name kept to this project says it left the other one', async t => {
  const f = await fixture(t)
  await f.lane.join('pc-desk', 'Lane')
  await f.refused({ project: 'here' }, 'Lane has never been in this project (here). It is in room pc-desk under project there; rooms are per project. Nothing was sent.')
  await f.lane.call('leave_room', { room: 'pc-desk', agent: 'Lane' })
  await f.refused({ project: 'here' }, 'Lane has never been in this project (here). It left or closed in room pc-desk under project there; rooms are per project. Nothing was sent.')
})

test('a room that only held mail for the name, where it never joined, is not its last room', async t => {
  const f = await fixture(t)
  await f.lane.join('tsabuka', 'Peer'); await f.lane.join('pc-desk', 'Peer')
  await f.lane.call('post', { room: 'pc-desk', from: 'Peer', to: 'Lane', message: 'early' })
  await f.lane.join('tsabuka', 'Lane')
  assert.deepEqual(f.there.memberships().filter(row => row.agent === 'Lane').map(row => [row.room, row.joined]), [['tsabuka', true], ['pc-desk', false]])
  await f.lane.call('leave_room', { room: 'tsabuka', agent: 'Lane' })
  const posted = await f.post()
  assert.deepEqual([posted.room, ...heldRow(posted)], ['tsabuka', ['Lane', 'held', 'left']])
})

test('a Codex thread marked closed but found alive by the delivery is not reported as held', async t => {
  const f = await fixture(t)
  f.there.join({ room: 'pc-desk', agent: 'Lane', session: { id: 'thread', runtime: 'codex' } })
  f.there.deactivateSession('thread')
  const here = f.open('here', { alive: async () => true, deliver: async () => ({ status: 'accepted' }) })
  await here.join('work', 'Asker')
  const posted = await here.call('post', { room: 'work', from: 'Asker', to: 'Lane', message: 'report' })
  assert.deepEqual(posted.delivery, [{ agent: 'Lane', state: 'queued' }])
  assert.match(posted.route_note, /where Lane is joined/)
})
