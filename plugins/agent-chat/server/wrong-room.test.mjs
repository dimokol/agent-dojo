import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from './store.mjs'
import { createService, ALLOWED_ERROR } from './server.mjs'

// 2026-12-07: Checklist posted the author's answers to task8e-marks in pc-desk, but that lane was
// joined only in tsabuka. The mail was held as not_in_room with no ring, and sat unread for three
// hours until the lane's successor happened to join pc-desk. Fixture names and texts only.
const manual = { async deliver() { return { attempted: false, status: 'unsupported', detail: 'manual' } } }

async function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-wrong-room-')))
  const root = path.join(dir, 'chats'), stateRoot = path.join(dir, 'state'), project = path.join(dir, 'dimokol.com')
  for (const folder of [stateRoot, project]) fs.mkdirSync(folder, { mode: 0o700 })
  const services = []
  t.after(() => { for (const service of services) service.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const sessions = {}
  const join = async (name, room) => {
    if (!sessions[name]) {
      const store = createStore({ root, projectRoot: project, stateRoot })
      const service = createService({ store, env: {}, adapters: manual })
      services.push(service)
      sessions[name] = { store, service }
    }
    // A manual client makes the room first; a room that exists already is fine.
    await sessions[name].service.call('create_room', { room, title: room }).catch(() => {})
    await sessions[name].service.call('join_room', { room, agent: name, session: { id: name, runtime: 'manual' } })
    return sessions[name]
  }
  await join('Lead', 'tsabuka')
  await join('task8e-marks', 'tsabuka')
  const checklist = await join('Checklist', 'pc-desk')
  const lines = room => {
    const file = path.join(checklist.store.roomsDir, room, 'chat.jsonl')
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length : 0
  }
  return { join, sessions, checklist, lines }
}

const REFUSAL = 'task8e-marks isn\'t in room pc-desk; it\'s joined in tsabuka. Post there. Nothing was sent.'

test('direct mail to a name joined only in another room of the project is refused with where it is', async t => {
  const f = await fixture(t)
  const before = f.lines('pc-desk')
  await assert.rejects(f.checklist.service.call('post', { room: 'pc-desk', from: 'Checklist', to: 'task8e-marks', message: 'answers' }), { message: REFUSAL })
  assert.match(REFUSAL, ALLOWED_ERROR, 'the refusal reaches the client word for word')
  // fyi mail would sit unread just the same, so it is refused too.
  await assert.rejects(f.checklist.service.call('post', { room: 'pc-desk', from: 'Checklist', to: 'task8e-marks', message: 'answers', fyi: true }), { message: REFUSAL })
  assert.equal(f.lines('pc-desk'), before)
})

test('the refusal lists several rooms in a form that reaches the client', () => {
  assert.match("a isn't in room b; it's joined in c, d-1. Post there. Nothing was sent.", ALLOWED_ERROR)
})

test('the refusal matches the name in any case and lists every room it is joined in', async t => {
  const f = await fixture(t)
  await f.join('task8e-marks', 'sound-lane')
  await assert.rejects(f.checklist.service.call('post', { room: 'pc-desk', from: 'Checklist', to: 'TASK8E-MARKS', message: 'answers' }),
    { message: 'TASK8E-MARKS isn\'t in room pc-desk; it\'s joined in sound-lane, tsabuka. Post there. Nothing was sent.' })
})

test('should not refuse: the name is joined here too, a broadcast, or a name joined nowhere', async t => {
  const f = await fixture(t)
  await f.join('task8e-marks', 'pc-desk')
  const sent = await f.checklist.service.call('post', { room: 'pc-desk', from: 'Checklist', to: 'task8e-marks', message: 'answers' })
  assert.equal(sent.delivery[0].agent, 'task8e-marks')
  await f.checklist.service.call('post', { room: 'pc-desk', from: 'Checklist', message: 'note', fyi: true })
  // A worker the lead just started joins minutes later: its mail waits, as before.
  const waiting = await f.checklist.service.call('post', { room: 'pc-desk', from: 'Checklist', to: 'new-worker', message: 'start' })
  assert.equal(waiting.delivery.at(-1).state, 'held')
})

test('a name that left every room keeps its mail waiting, so a successor inherits it', async t => {
  const f = await fixture(t)
  await f.sessions['task8e-marks'].service.call('leave_room', { room: 'tsabuka', agent: 'task8e-marks' })
  const held = await f.checklist.service.call('post', { room: 'pc-desk', from: 'Checklist', to: 'task8e-marks', message: 'answers' })
  assert.equal(held.delivery.at(-1).state, 'held')
})

test('a retry of mail stored before the name joined elsewhere reads as a duplicate, not as unsent', async t => {
  const f = await fixture(t)
  const args = { room: 'pc-desk', from: 'Checklist', to: 'new-worker', message: 'start', idempotency_key: 'start-1' }
  const first = await f.checklist.service.call('post', args)
  assert.equal(first.delivery.at(-1).state, 'held')
  await f.join('new-worker', 'tsabuka')
  const retry = await f.checklist.service.call('post', args)
  assert.equal(retry.message_id, first.message_id)
  assert.equal(retry.duplicate, true)
  // A new post to the same name is refused as usual.
  await assert.rejects(f.checklist.service.call('post', { ...args, idempotency_key: 'start-2' }), /new-worker isn't in room pc-desk; it's joined in tsabuka/)
})

test('a retry after the sender renamed still reads as a duplicate (Mac review of #36)', async t => {
  const f = await fixture(t)
  const args = { room: 'pc-desk', from: 'Checklist', to: 'new-worker', message: 'start', idempotency_key: 'start-1' }
  const first = await f.checklist.service.call('post', args)
  await f.checklist.service.call('join_room', { room: 'pc-desk', agent: 'Checklist2', session: { id: 'Checklist', runtime: 'manual' } })
  await f.join('new-worker', 'tsabuka')
  const retry = await f.checklist.service.call('post', { ...args, from: 'Checklist2' })
  assert.equal(retry.message_id, first.message_id)
  assert.equal(retry.duplicate, true)
})
