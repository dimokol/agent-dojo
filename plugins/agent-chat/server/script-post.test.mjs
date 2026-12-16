import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from './store.mjs'
import { run } from './chat-cli.mjs'
import { recordHandoffs } from './handoffs.mjs'

// chat-cli post: direct mail from a script (slots wakes the next lane, 2026-12-16). Fixture names only.
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-script-post-')))
  const root = path.join(dir, 'chats'), stateRoot = path.join(dir, 'state'), one = path.join(dir, 'one')
  for (const folder of [stateRoot, one]) fs.mkdirSync(folder, { mode: 0o700 })
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = { AGENT_CHAT_ROOT: root, AGENT_CHAT_STATE_ROOT: stateRoot, AGENT_CHAT_UNOPENED_DIR: path.join(dir, 'unopened'), AGENT_CHAT_RESUME_REQUESTS_DIR: path.join(dir, 'requests') }
  const rung = []
  const adapters = { async deliver({ agent, messages }) { rung.push({ agent, ids: messages.map(m => m.id) }); return { attempted: true, status: 'rung' } } }
  const store = createStore({ root, projectRoot: one, stateRoot })
  const cli = (argv, stdin = () => '') => run([...argv, '--json'], { env, adapters, stdin })
  return { store, cli, rung, env, adapters }
}
const base = ['post', '--project', 'one', '--room', 'room', '--from', 'slots']

test('post stores direct mail from a non-member and rings the recipient', async t => {
  const f = fixture(t)
  f.store.createRoom({ room: 'room', title: 'Room' })
  f.store.join({ room: 'room', agent: 'Lane', session: { id: 'lane', runtime: 'manual' } })
  f.store.join({ room: 'room', agent: 'Other', session: { id: 'other', runtime: 'manual' } })
  const result = JSON.parse(await f.cli([...base, '--to', 'Lane', '--message', 'fixture slot ready']))
  assert.equal(result.to, 'Lane')
  assert.deepEqual(result.delivery, [{ agent: 'Lane', state: 'rung' }])
  assert.deepEqual(f.rung, [{ agent: 'Lane', ids: [result.message_id] }])
  const [record] = f.store.history({ room: 'room' })
  assert.equal(record.from, 'slots'); assert.equal(record.to, 'Lane'); assert.equal(record.message, 'fixture slot ready')
  // The sender never joined.
  assert.deepEqual(f.store.members({ room: 'room' }).map(m => m.agent).sort(), ['Lane', 'Other'])
})

test('post reads the text from stdin, and fyi stores without ringing', async t => {
  const f = fixture(t)
  f.store.createRoom({ room: 'room', title: 'Room' })
  f.store.join({ room: 'room', agent: 'Lane', session: { id: 'lane', runtime: 'manual' } })
  const result = JSON.parse(await f.cli([...base, '--to', 'Lane', '--fyi'], () => 'fixture from stdin'))
  assert.equal(f.rung.length, 0)
  assert.equal(f.store.history({ room: 'room' })[0].message, 'fixture from stdin')
  assert.equal(result.delivery[0].agent, 'Lane')
})

test('post refuses a broadcast, a missing room, a missing project and an empty message, and stores nothing', async t => {
  const f = fixture(t)
  f.store.createRoom({ room: 'room', title: 'Room' })
  f.store.join({ room: 'room', agent: 'Lane', session: { id: 'lane', runtime: 'manual' } })
  await assert.rejects(f.cli([...base, '--to', 'all', '--message', 'x']), { usage: true, message: /direct mail only/ })
  await assert.rejects(f.cli([...base, '--message', 'x']), { usage: true, message: /--to/ })
  await assert.rejects(f.cli([...base, '--to', 'Lane']), { usage: true, message: /needs a message/ })
  await assert.rejects(f.cli(['post', '--project', 'one', '--room', 'nope', '--from', 'slots', '--to', 'Lane', '--message', 'x']), /room nope does not exist/)
  await assert.rejects(f.cli(['post', '--project', 'none', '--room', 'room', '--from', 'slots', '--to', 'Lane', '--message', 'x']), /project none was not found/)
  assert.equal(f.store.history({ room: 'room' }).length, 0)
  assert.equal(fs.existsSync(path.join(f.store.root, 'one', 'rooms', 'nope')), false)
})

test('post follows a handoff to the successor and refuses a name that closed for good', async t => {
  const f = fixture(t)
  f.store.createRoom({ room: 'room', title: 'Room' })
  f.store.join({ room: 'room', agent: 'Lane', session: { id: 'lane', runtime: 'manual' } })
  f.store.join({ room: 'room', agent: 'Next', session: { id: 'next', runtime: 'manual' } })
  run(['handoff', '--session', 'lane', '--to', 'Next'], { env: f.env })
  f.store.deactivateSession('lane')
  const result = JSON.parse(await f.cli([...base, '--to', 'Lane', '--message', 'fixture']))
  assert.equal(result.to, 'Next'); assert.match(result.note, /handed off; sent to Next/)
  assert.deepEqual(f.rung.map(r => r.agent), ['Next'])
  run(['handoff', '--session', 'next'], { env: f.env })
  f.store.deactivateSession('next')
  await assert.rejects(f.cli([...base, '--to', 'Next', '--message', 'fixture']), /Next closed itself on .* with no successor/)
})

test('post refuses a sender name a session holds or held, and rings only the recipient', async t => {
  const f = fixture(t)
  f.store.createRoom({ room: 'room', title: 'Room' })
  f.store.join({ room: 'room', agent: 'Lane', session: { id: 'lane', runtime: 'manual' } })
  f.store.join({ room: 'room', agent: 'Other', session: { id: 'other', runtime: 'manual' } })
  for (const from of ['Other', 'other', 'Lane']) {
    await assert.rejects(f.cli(['post', '--project', 'one', '--room', 'room', '--from', from, '--to', 'Lane', '--message', 'x']), /participant's name/)
  }
  // Other has mail waiting from a peer; the script's post to Lane must not ring Other too.
  f.store.post({ room: 'room', from: 'Lane', to: 'Other', message: 'fixture waiting' })
  const result = JSON.parse(await f.cli([...base, '--to', 'Lane', '--message', 'fixture']))
  assert.deepEqual(f.rung.map(r => r.agent), ['Lane'])
  assert.deepEqual(result.delivery, [{ agent: 'Lane', state: 'rung' }])
  // The script's own name stays usable after its first post.
  JSON.parse(await f.cli([...base, '--to', 'Lane', '--message', 'fixture again']))
})

test('post refuses a sender name known only from a handoff record, in any case', async t => {
  const f = fixture(t)
  f.store.createRoom({ room: 'room', title: 'Room' })
  f.store.join({ room: 'room', agent: 'Lane', session: { id: 'lane', runtime: 'manual' } })
  // Records are keyed lowercased; the name was never a member here.
  recordHandoffs(f.env.AGENT_CHAT_STATE_ROOT, [{ project: 'one', name: 'GoneLane', to: null, by: [] }])
  for (const from of ['GoneLane', 'GONELANE', 'gonelane']) {
    await assert.rejects(f.cli(['post', '--project', 'one', '--room', 'room', '--from', from, '--to', 'Lane', '--message', 'x']), /participant's name/)
  }
})

// Review of #45 (2026-12-16): the gaps below were all reachable before these checks.
test('post refuses a sender name a session on another device holds, in any case', async t => {
  const f = fixture(t)
  f.store.createRoom({ room: 'room', title: 'Room' })
  f.store.join({ room: 'room', agent: 'Lane', session: { id: 'lane', runtime: 'manual' } })
  f.store.adoptSharedRoom({ room: 'shared', title: 'shared', project: 'example.com/owner/repo' })
  f.store.setRemoteMember('shared', { alias: 'Remote', device: 'pc', device_name: 'pc', participant: 'p1', joined: true, runtime: 'claude' })
  for (const from of ['Remote', 'REMOTE']) {
    await assert.rejects(f.cli(['post', '--project', 'one', '--room', 'room', '--from', from, '--to', 'Lane', '--message', 'x']), /participant's name/)
  }
  assert.equal(f.rung.length, 0)
})

test('post refuses a shared room, so nothing waits in the outbox for a hub that will refuse it', async t => {
  const f = fixture(t)
  f.store.adoptSharedRoom({ room: 'shared', title: 'shared', project: 'example.com/owner/repo' })
  f.store.join({ room: 'shared', agent: 'Lane', session: { id: 'lane', runtime: 'manual' } })
  await assert.rejects(f.cli(['post', '--project', 'one', '--room', 'shared', '--from', 'slots', '--to', 'Lane', '--message', 'x']), /shared across devices/)
  assert.equal(f.store.history({ room: 'shared' }).length, 0)
  assert.equal(fs.existsSync(path.join(f.env.AGENT_CHAT_STATE_ROOT, 'sync', 'outbox')) && fs.readdirSync(path.join(f.env.AGENT_CHAT_STATE_ROOT, 'sync', 'outbox')).length, false)
})

test('post refuses the names agent-chat itself uses, and a recipient never seen in the project', async t => {
  const f = fixture(t)
  f.store.createRoom({ room: 'room', title: 'Room' })
  f.store.join({ room: 'room', agent: 'Lane', session: { id: 'lane', runtime: 'manual' } })
  for (const from of ['approvals', 'Agent-Chat']) {
    await assert.rejects(f.cli(['post', '--project', 'one', '--room', 'room', '--from', from, '--to', 'Lane', '--message', 'x']), /reserved/)
  }
  for (const to of ['ghost', 'slots']) await assert.rejects(f.cli([...base, '--to', to, '--message', 'x']), /no session named/)
  assert.equal(f.store.history({ room: 'room' }).length, 0)
})

test('post refuses a sender name a session renamed away from', async t => {
  const f = fixture(t)
  f.store.createRoom({ room: 'room', title: 'Room' })
  const lane = f.store.join({ room: 'room', agent: 'Lane', session: { id: 'lane', runtime: 'manual' } })
  f.store.renameSession({ room: 'room', agent: 'Lane', sessionId: 'lane', participantId: lane.participant_id ?? f.store.memberships()[0].participant_id, name: 'Renamed' })
  assert.equal(f.store.memberships().some(m => m.agent === 'Lane'), false)
  await assert.rejects(f.cli(['post', '--project', 'one', '--room', 'room', '--from', 'Lane', '--to', 'Renamed', '--message', 'x']), /participant's name/)
})

// Review of #47: the two ways around the checks above.
test('post refuses a sender name a handoff passes on, and a handoff that leads to another device', async t => {
  const f = fixture(t)
  f.store.createRoom({ room: 'room', title: 'Room' })
  f.store.join({ room: 'room', agent: 'Lane', session: { id: 'lane', runtime: 'manual' } })
  f.store.adoptSharedRoom({ room: 'shared', title: 'shared', project: 'example.com/owner/repo' })
  f.store.setRemoteMember('shared', { alias: 'Remote', device: 'pc', device_name: 'pc', participant: 'p1', joined: true, runtime: 'claude' })
  recordHandoffs(f.env.AGENT_CHAT_STATE_ROOT, [{ project: 'one', name: 'Old', to: 'NotYet', by: [] }, { project: 'one', name: 'Away', to: 'Remote', by: [] }])
  for (const from of ['NotYet', 'notyet']) {
    await assert.rejects(f.cli(['post', '--project', 'one', '--room', 'room', '--from', from, '--to', 'Lane', '--message', 'x']), /participant's name/)
  }
  await assert.rejects(f.cli([...base, '--to', 'Away', '--message', 'x']), /handed off to Remote, a session on another device/)
  // A successor that hasn't joined yet still gets the mail when it does.
  assert.equal(JSON.parse(await f.cli([...base, '--to', 'Old', '--message', 'fixture'])).to, 'NotYet')
  assert.deepEqual(f.store.history({ room: 'room' }).map(row => row.to), ['NotYet'])
})
