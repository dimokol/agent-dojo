import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from './store.mjs'
import { createService } from './server.mjs'
import { processIdentity } from './native-session.mjs'
import { HubError } from './device.mjs'

// Reported from the PC on 2026-11-30: with the hub down, a session's first post to a shared room
// (which joins it) was refused and stored nowhere, while the error said it waits in the outbox.
const LAUNCH = '22222222-2222-4222-8222-222222222222', CONV = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const failures = {
  timeout: () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }),
  unreachable: () => new HubError('hub unreachable: ECONNREFUSED', { unreachable: true }),
}
function fixture(t, failure, { project } = { project: 'example.com/owner/repo' }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-hub-down-join-')))
  const stateRoot = path.join(dir, 'state'), profile = path.join(dir, 'profile')
  fs.mkdirSync(stateRoot, { mode: 0o700 }); fs.mkdirSync(profile, { mode: 0o700 })
  const store = createStore({ root: path.join(dir, 'chats'), projectRoot: dir, stateRoot })
  store.adoptSharedRoom({ room: 'sound-and-physics', title: 'sound-and-physics', project: 'example.com/owner/repo' })
  const sync = { addProject: async () => project, reserve: async () => { throw failure() }, hubDown: true,
    outlook: () => ({ state: 'queued', detail: "in this machine's outbox until the hub is reachable" }) }
  const self = processIdentity(process.pid)
  const session = { runtime: 'claude', id: LAUNCH, profileHome: profile, clientPid: self.pid, clientStart: self.start, serverPid: self.pid, serverStart: self.start }
  const service = createService({ store, sync, env: {}, adapters: { deliver: async () => ({ status: 'accepted' }) }, inferSession: () => session, resolveConversation: () => CONV })
  t.after(() => { service.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const outbox = () => { try { return fs.readdirSync(path.join(stateRoot, 'sync', 'outbox')).map(name => JSON.parse(fs.readFileSync(path.join(stateRoot, 'sync', 'outbox', name), 'utf8'))) } catch { return [] } }
  return { store, service, outbox }
}

for (const kind of Object.keys(failures)) {
  test(`hub ${kind}: a first post to a shared room joins it and waits in the outbox`, async t => {
    const f = fixture(t, failures[kind])
    const posted = await f.service.call('post', { room: 'sound-and-physics', from: 'NightRunners', message: 'hello from the PC', fyi: true })
    assert.match(posted.hub_note, /hub is unreachable: NightRunners is joined in sound-and-physics on this machine/)
    assert.deepEqual(f.store.history({ room: 'sound-and-physics' }).map(row => row.message), ['hello from the PC'])
    assert.deepEqual(f.outbox().map(row => row.body.plain), ['hello from the PC'])
    assert.ok(f.store.memberships().some(row => row.room === 'sound-and-physics' && row.agent === 'NightRunners' && row.joined))
  })
}

test('hub down: a name another device held when last heard from is refused, and nothing is stored', async t => {
  const f = fixture(t, failures.unreachable)
  f.store.setRemoteMember('sound-and-physics', { alias: 'nightrunners', device: 'mac', device_name: 'mac', participant: 'p1', joined: true, runtime: 'claude' })
  await assert.rejects(f.service.call('post', { room: 'sound-and-physics', from: 'NightRunners', message: 'hello', fyi: true }), /held in shared room sound-and-physics by a session on mac/)
  assert.deepEqual(f.store.history({ room: 'sound-and-physics' }), [])
  assert.deepEqual(f.outbox(), [])
  assert.ok(!f.store.memberships().some(row => row.room === 'sound-and-physics' && row.joined))
})

test('hub refusing for another reason: the join is undone and the error says nothing was queued', async t => {
  const f = fixture(t, () => new HubError('hub refused (500)', { status: 500 }))
  await assert.rejects(f.service.call('post', { room: 'sound-and-physics', from: 'NightRunners', message: 'hello', fyi: true }), /Nothing was joined, sent or queued for this shared room; retry once the hub is back\. Local rooms still work\./)
  assert.deepEqual(f.outbox(), [])
})

test('a join says whether git found no origin or could not tell', async t => {
  const join = project => fixture(t, failures.unreachable, { project }).service.call('post', { room: 'sound-and-physics', from: 'NightRunners', message: 'hello', fyi: true })
  await assert.rejects(join(null), /This project has no git origin/)
  await assert.rejects(join(undefined), error => /git didn't say in time.*Try again/.test(error.message) && !/has no git origin/.test(error.message))
})
