import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createStore } from './store.mjs'
import { createService, ALLOWED_ERROR } from './server.mjs'
import { run } from './chat-cli.mjs'
import { posixModesOnly } from './test-platform.mjs'

// 2026-12-04, from the harness session "Lost mail at handoff": the close-self guard and the handoff
// script read agent-chat's private state themselves to find a session's open mail, and a session
// that handed off kept getting mail nobody would read. Fixture names and texts only.
const LAUNCH = '00000000-0000-4000-8000-0000000000a1', CONV = '00000000-0000-4000-8000-0000000000b2'
const manual = { async deliver() { return { attempted: false, status: 'unsupported', detail: 'manual' } } }

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-session-unread-')))
  const root = path.join(dir, 'chats'), stateRoot = path.join(dir, 'state')
  const one = path.join(dir, 'one'), two = path.join(dir, 'two')
  for (const folder of [stateRoot, one, two]) fs.mkdirSync(folder, { mode: 0o700 })
  const services = []
  t.after(() => { for (const service of services) service.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const env = { AGENT_CHAT_ROOT: root, AGENT_CHAT_STATE_ROOT: stateRoot }
  const cli = (...argv) => JSON.parse(run([...argv, '--json'], { env }))
  const stores = { one: createStore({ root, projectRoot: one, stateRoot }), two: createStore({ root, projectRoot: two, stateRoot }) }
  const service = (store, options = {}) => { const value = createService({ store, env: {}, adapters: manual, ...options }); services.push(value); return value }
  const tab = { id: LAUNCH, conversationId: LAUNCH, runtime: 'claude', profileHome: '/profile-a', endpoint: '/private/socket-a', clientPid: 100, clientStart: 'birth' }
  const records = () => { try { return JSON.parse(fs.readFileSync(path.join(stateRoot, 'handoffs.json'), 'utf8')).projects } catch { return {} } }
  return { dir, root, stateRoot, env, cli, stores, service, tab, records }
}
const ids = rows => rows.map(row => row.id).sort()

test('unread --session lists every name, the rooms joined now and open mail, by launch or conversation id, after a /clear', t => {
  const f = fixture(t), { one, two } = f.stores
  one.createRoom({ room: 'room', title: 'Room' }); two.createRoom({ room: 'far', title: 'Far' })
  one.join({ room: 'room', agent: 'Old', session: f.tab })
  one.join({ room: 'room', agent: 'Peer', session: { id: 'peer', runtime: 'manual' } })
  two.join({ room: 'far', agent: 'Old', session: f.tab })
  two.join({ room: 'far', agent: 'Other', session: { id: 'other', runtime: 'manual' } })
  const toOld = one.post({ room: 'room', from: 'Peer', to: 'Old', message: 'fixture one' })
  one.renameSession({ room: 'room', agent: 'Old', sessionId: LAUNCH, name: 'New' })
  one.restoreClaude({ session: { ...f.tab, conversationId: CONV }, source: 'clear', previousConversationId: LAUNCH }, () => true)
  const toNew = one.post({ room: 'room', from: 'Peer', to: 'New', message: 'fixture two' })
  const far = two.post({ room: 'far', from: 'Other', to: 'Old', message: 'fixture three' })
  one.post({ room: 'room', from: 'Peer', to: 'Peer2', message: 'not for this session' })
  one.post({ room: 'room', from: 'Peer', message: 'a broadcast', fyi: true })
  one.post({ room: 'room', from: 'New', sessionId: LAUNCH, to: 'Peer', message: 'sent by this session' })
  for (const session of [LAUNCH, CONV]) {
    const result = f.cli('unread', '--session', session)
    assert.equal(result.current, 'New')
    assert.deepEqual([...result.names].sort(), ['New', 'Old'])
    // The /clear was seen in project one only; in two the row of the conversation it left is still joined.
    assert.deepEqual(result.joined, [{ project: 'one', room: 'room', name: 'New' }, { project: 'two', room: 'far', name: 'Old' }])
    assert.deepEqual(ids(result.open), [toOld.message_id, toNew.message_id, far.message_id].sort())
    const row = result.open.find(item => item.id === far.message_id)
    assert.deepEqual(Object.keys(row).sort(), ['from', 'id', 'log', 'message', 'project', 'room', 'to', 'ts'])
    assert.equal(row.project, 'two'); assert.equal(row.to, 'Old'); assert.equal(row.from, 'Other')
    assert.equal(row.log, path.join(f.root, 'two', 'rooms', 'far', 'chat.jsonl'))
  }
  // Read through the inbox and confirmed: no longer open. Read and not yet confirmed counts as read too.
  one.updateDelivery({ room: 'room', agent: 'New', sessionId: LAUNCH, message_ids: [toOld.message_id], status: 'received' })
  one.updateDelivery({ room: 'room', agent: 'New', sessionId: LAUNCH, message_ids: [toNew.message_id], status: 'delivered' })
  assert.deepEqual(ids(f.cli('unread', '--session', CONV).open), [far.message_id])
})

test('unread --session is read-only and needs no tab', t => {
  const f = fixture(t), { one } = f.stores
  one.createRoom({ room: 'room', title: 'Room' })
  one.join({ room: 'room', agent: 'Me', session: { id: 'me', runtime: 'manual' } })
  one.join({ room: 'room', agent: 'Peer', session: { id: 'peer', runtime: 'manual' } })
  one.leave({ room: 'room', agent: 'Me', sessionId: 'me' })
  one.post({ room: 'room', from: 'Peer', to: 'Me', message: 'fixture' })
  const statePath = one.statePath, before = fs.readFileSync(statePath, 'utf8'), listing = fs.readdirSync(f.stateRoot).sort()
  const node = process.execPath, cli = path.join(import.meta.dirname, 'chat-cli.mjs')
  const out = JSON.parse(execFileSync(node, [cli, 'unread', '--session', 'me', '--json'], { env: { ...process.env, ...f.env }, encoding: 'utf8' }))
  assert.equal(out.open.length, 1)
  assert.deepEqual(out.joined, [])
  assert.equal(fs.readFileSync(statePath, 'utf8'), before)
  assert.deepEqual(fs.readdirSync(f.stateRoot).sort(), listing)
  // A session nobody knows has nothing; bad arguments exit 2.
  assert.deepEqual(f.cli('unread', '--session', 'nobody'), { names: [], current: null, joined: [], open: [] })
  assert.throws(() => execFileSync(node, [cli, 'unread'], { env: { ...process.env, ...f.env }, stdio: 'pipe' }), error => error.status === 2)
})

test('mail to an earlier name after a /clear shows in the inbox and leaves unread --session', async t => {
  const f = fixture(t), { one } = f.stores
  one.createRoom({ room: 'room', title: 'Room' })
  one.join({ room: 'room', agent: 'Old', session: f.tab })
  one.join({ room: 'room', agent: 'Peer', session: { id: 'peer', runtime: 'manual' } })
  one.renameSession({ room: 'room', agent: 'Old', sessionId: LAUNCH, name: 'New' })
  one.restoreClaude({ session: { ...f.tab, conversationId: CONV }, source: 'clear', previousConversationId: LAUNCH }, () => true)
  const mail = one.post({ room: 'room', from: 'Peer', to: 'Old', message: 'fixture' })
  assert.deepEqual(one.pending({ room: 'room', agent: 'New', sessionId: LAUNCH }).map(row => row.id), [mail.message_id])
  one.updateDelivery({ room: 'room', agent: 'New', sessionId: LAUNCH, message_ids: [mail.message_id], status: 'received' })
  assert.deepEqual(f.cli('unread', '--session', LAUNCH).open, [])
})

test('handoff: post refuses the names and points to the successor; owner follows the chain; a new join clears it', async t => {
  const f = fixture(t), { one } = f.stores
  one.createRoom({ room: 'room', title: 'Room' })
  one.join({ room: 'room', agent: 'Lane', session: { id: 'lane', runtime: 'manual' } })
  one.join({ room: 'room', agent: 'Next', session: { id: 'next', runtime: 'manual' } })
  const lead = f.service(one)
  await lead.call('join_room', { room: 'room', agent: 'Lead', session: { id: 'lead', runtime: 'manual' } })
  const recorded = f.cli('handoff', '--session', 'lane', '--to', 'Next').recorded
  assert.deepEqual(recorded.map(({ at, ...row }) => row), [{ project: 'one', name: 'Lane', to: 'Next', kind: 'handoff' }])
  // While the lane's tab is still open, its record waits: mail still reaches it.
  assert.ok((await lead.call('post', { room: 'room', from: 'Lead', to: 'Lane', message: 'fixture' })).message_id)
  one.deactivateSession('lane')
  const date = recorded[0].at.slice(0, 10)
  const refusal = `Lane handed off to Next on ${date}; post to Next. Nothing was sent.`
  const before = one.history({ room: 'room', limit: 100 }).length
  await assert.rejects(lead.call('post', { room: 'room', from: 'Lead', to: 'Lane', message: 'fixture' }), { message: refusal })
  assert.equal(one.history({ room: 'room', limit: 100 }).length, before)
  await assert.rejects(lead.call('post', { room: 'room', from: 'Lead', to: 'lane', message: 'fixture' }), { message: `Lane handed off to Next on ${date}; post to Next. Nothing was sent.` })
  assert.match(refusal, ALLOWED_ERROR)
  // The successor hands off too and closes itself: the chain ends there.
  f.cli('handoff', '--session', 'next')
  one.deactivateSession('next')
  const closed = `Lane handed off to Next on ${date}, which closed itself with no successor. Nothing was sent.`
  await assert.rejects(lead.call('post', { room: 'room', from: 'Lead', to: 'Lane', message: 'fixture' }), { message: closed })
  assert.match(closed, ALLOWED_ERROR)
  const direct = `Next closed itself on ${date} with no successor. Nothing was sent.`
  await assert.rejects(lead.call('post', { room: 'room', from: 'Lead', to: 'Next', message: 'fixture' }), { message: direct })
  assert.match(direct, ALLOWED_ERROR)
  const [owner] = f.cli('owner', 'Lane')
  assert.equal(owner.status, 'closed_itself'); assert.equal(owner.holder, null)
  assert.deepEqual(owner.chain.map(step => [step.name, step.to]), [['Lane', 'Next'], ['Next', null]])
  // The session under Next coming back ends Next's record; Lane now points to it.
  one.join({ room: 'room', agent: 'Next', session: { id: 'next', runtime: 'manual' } })
  assert.equal(Object.hasOwn(f.records().one ?? {}, 'next'), false)
  const [again] = f.cli('owner', 'Lane')
  assert.equal(again.holder, 'Next'); assert.equal(again.status, 'joined'); assert.deepEqual(again.rooms, ['room'])
  await assert.rejects(lead.call('post', { room: 'room', from: 'Lead', to: 'Lane', message: 'fixture' }), { message: refusal })
  assert.ok((await lead.call('post', { room: 'room', from: 'Lead', to: 'Next', message: 'fixture' })).message_id)
  // Another session taking Lane over ends Lane's record as well.
  await lead.call('join_room', { room: 'room', agent: 'Lead', session: { id: 'lead', runtime: 'manual' } })
  const taker = f.service(one)
  await taker.call('join_room', { room: 'room', agent: 'Lane', session: { id: 'taker', runtime: 'manual' } })
  assert.ok((await lead.call('post', { room: 'room', from: 'Lead', to: 'Lane', message: 'fixture' })).message_id)
  assert.deepEqual(f.cli('owner', 'Lane')[0].chain, [])
})

test('handoff: a name that only closed is held as before, a successor under the same name gets no record, and a resumed tab clears its own', async t => {
  const f = fixture(t), { one } = f.stores
  one.createRoom({ room: 'room', title: 'Room' })
  one.join({ room: 'room', agent: 'Tab', session: f.tab })
  one.join({ room: 'room', agent: 'Quiet', session: { id: 'quiet', runtime: 'manual' } })
  const lead = f.service(one)
  await lead.call('join_room', { room: 'room', agent: 'Lead', session: { id: 'lead', runtime: 'manual' } })
  one.deactivateSession('quiet')
  const held = await lead.call('post', { room: 'room', from: 'Lead', to: 'Quiet', message: 'fixture' })
  assert.equal(held.delivery.at(-1).reason, 'closed')
  assert.deepEqual(f.cli('handoff', '--session', LAUNCH, '--to', 'Tab').recorded, [])
  f.cli('handoff', '--session', LAUNCH)
  one.deactivateSession(LAUNCH)
  await assert.rejects(lead.call('post', { room: 'room', from: 'Lead', to: 'Tab', message: 'fixture' }), /Tab closed itself on/)
  // The same tab resumed: its rooms come back and the record goes.
  one.restoreClaude({ session: f.tab, source: 'resume', previousConversationId: LAUNCH }, () => false)
  assert.equal(one.members({ room: 'room' }).some(row => row.agent === 'Tab'), true)
  assert.deepEqual(f.cli('owner', 'Tab')[0].chain, [])
})

test('handoff: the writing tab rejoining while still open keeps its record; the same participant back after its tab closed ends it', async t => {
  const f = fixture(t), { one } = f.stores
  one.createRoom({ room: 'room', title: 'Room' })
  const lane = { id: 'lane', runtime: 'manual' }
  one.join({ room: 'room', agent: 'Lane', session: lane })
  const lead = f.service(one)
  await lead.call('join_room', { room: 'room', agent: 'Lead', session: { id: 'lead', runtime: 'manual' } })
  f.cli('handoff', '--session', 'lane')
  // The open tab's own calls rejoin it: the record stays.
  one.join({ room: 'room', agent: 'Lane', session: lane })
  assert.equal(Object.hasOwn(f.records().one ?? {}, 'lane'), true)
  one.deactivateSession('lane')
  await assert.rejects(lead.call('post', { room: 'room', from: 'Lead', to: 'Lane', message: 'fixture' }), /Lane closed itself on/)
  // Resumed (a Codex thread, or a Claude tab that rejoins on its next call): the record goes, and
  // when it later closes normally its mail is held for it again instead of refused.
  one.join({ room: 'room', agent: 'Lane', session: lane })
  assert.equal(Object.hasOwn(f.records().one ?? {}, 'lane'), false)
  one.deactivateSession('lane')
  const held = await lead.call('post', { room: 'room', from: 'Lead', to: 'Lane', message: 'fixture' })
  assert.equal(held.delivery.at(-1).reason, 'closed')
})

test('handoff: a Codex thread resumed in a new process ends its record, though its row never closed', async t => {
  const f = fixture(t), { one } = f.stores
  one.createRoom({ room: 'room', title: 'Room' })
  const thread = { id: 'thread', runtime: 'codex', serverPid: 200, serverStart: 'first' }
  one.join({ room: 'room', agent: 'Lane', session: thread })
  f.cli('handoff', '--session', 'thread')
  one.join({ room: 'room', agent: 'Lane', session: thread })
  assert.equal(Object.hasOwn(f.records().one ?? {}, 'lane'), true)
  one.join({ room: 'room', agent: 'Lane', session: { ...thread, serverStart: 'resumed' } })
  assert.equal(Object.hasOwn(f.records().one ?? {}, 'lane'), false)
})

test('handoff: two names handed to each other refuse nothing, and mail is held as before', async t => {
  const f = fixture(t), { one } = f.stores
  one.createRoom({ room: 'room', title: 'Room' })
  one.join({ room: 'room', agent: 'Ann', session: { id: 'ann', runtime: 'manual' } })
  one.join({ room: 'room', agent: 'Bea', session: { id: 'bea', runtime: 'manual' } })
  const lead = f.service(one)
  await lead.call('join_room', { room: 'room', agent: 'Lead', session: { id: 'lead', runtime: 'manual' } })
  f.cli('handoff', '--session', 'ann', '--to', 'Bea'); one.deactivateSession('ann')
  f.cli('handoff', '--session', 'bea', '--to', 'Ann'); one.deactivateSession('bea')
  for (const to of ['Ann', 'Bea']) assert.equal((await lead.call('post', { room: 'room', from: 'Lead', to, message: 'fixture' })).delivery.at(-1).reason, 'closed')
})

test('unread and handoff name a project whose project.json they can not read, instead of reporting nothing there', posixModesOnly, t => {
  const f = fixture(t), { one } = f.stores
  one.createRoom({ room: 'room', title: 'Room' })
  one.join({ room: 'room', agent: 'Me', session: { id: 'me', runtime: 'manual' } })
  fs.chmodSync(path.join(f.root, one.project, 'project.json'), 0o644)
  assert.deepEqual(f.cli('unread', '--session', 'me').damaged, [{ project: 'one' }])
  assert.deepEqual(f.cli('handoff', '--session', 'me'), { recorded: [], damaged: [{ project: 'one' }] })
})

test('unread --session names a project whose state it can not read, instead of reporting no mail there', posixModesOnly, t => {
  const f = fixture(t), { one } = f.stores
  one.createRoom({ room: 'room', title: 'Room' })
  one.join({ room: 'room', agent: 'Me', session: { id: 'me', runtime: 'manual' } })
  fs.chmodSync(one.statePath, 0o644)
  assert.deepEqual(f.cli('unread', '--session', 'me').damaged, [{ project: 'one' }])
})
