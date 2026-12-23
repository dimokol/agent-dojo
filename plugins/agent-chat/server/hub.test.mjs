import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { acceptedProtocols, ACCEPTED_PROTOCOLS, normalizeOrigin, cleanRemoteText, encodeInvite, decodeInvite, PROTOCOL, PROTOCOL_HEADER, newKeyPair, privateKeyFrom, signHeaders, requestBytes } from './hub-protocol.mjs'
import { serveHub, createInvite } from './hub.mjs'
import { pair, loadDevice, deviceRequest } from './device.mjs'
import { createSync } from './sync.mjs'
import { createStore } from './store.mjs'
import { createService } from './server.mjs'

const until = async (check, what, ms = 10_000) => {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' })

async function startHub(dir, port = 0) {
  const running = serveHub({ dir, listen: [{ host: '127.0.0.1', port }] })
  const [address] = await running.ready
  return { running, port: address.port }
}

// Two devices of one project (same origin written two ways), each with its own chat root and state
// root, paired with one hub on a random local port.
async function world(t, { syncOn = true } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-hub-')))
  const hubDir = path.join(base, 'hub')
  // Cleanup is registered before anything starts, so a setup that throws part way leaves no hub or
  // engine running. Engines a test starts later stop here too, before the folder goes: Windows can't
  // remove files a running engine holds open, and an engine left running keeps the process alive.
  let hub = null
  const devices = {}, engines = []
  t.after(async () => {
    for (const engine of engines) await engine.stop()
    for (const d of Object.values(devices)) d.service.close()
    await hub?.running.close()
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 })
  })
  hub = await startHub(hubDir)
  const origins = { mac: 'git@github.com:Dimokol/agent-dojo.git', pc: 'https://github.com/dimokol/agent-dojo' }
  for (const name of ['mac', 'pc']) {
    const dir = path.join(base, name)
    fs.mkdirSync(dir, { mode: 0o700 })
    const projectRoot = path.join(dir, 'project')
    fs.mkdirSync(projectRoot)
    git(projectRoot, 'init', '-q'); git(projectRoot, 'remote', 'add', 'origin', origins[name])
    const stateRoot = path.join(dir, 'state'), chatRoot = path.join(dir, 'chats')
    fs.mkdirSync(stateRoot, { mode: 0o700 })
    await pair(stateRoot, createInvite(hubDir, { address: `127.0.0.1:${hub.port}` }), { name })
    const store = createStore({ root: chatRoot, projectRoot, stateRoot })
    const sync = syncOn ? createSync({ stateRoot, chatRoot, drainWaitS: 1, retryMs: 100 }) : null
    if (sync) engines.push(sync)
    if (sync) { sync.start(); await sync.addProject(store.projectRoot, store) }
    const transport = []
    const adapters = { async deliver(input) { transport.push({ agent: input.agent, ids: input.messages.map(m => m.id), texts: input.messages.map(m => m.message) }); return { status: 'accepted', attempted: true, detail: 'scripted' } } }
    const service = createService({ store, sync, adapters, env: {} })
    devices[name] = { dir, projectRoot, stateRoot, chatRoot, store, sync, service, transport, adapters }
  }
  return { base, hubDir, devices, own: engine => (engines.push(engine), engine), get hub() { return hub }, async restartHub() { hub = await startHub(hubDir, hub.port); return hub }, async stopHub() { await hub.running.close() } }
}
const join = (d, agent, room = 'bridge') => d.service.call('join_room', { room, agent, session: { id: `${agent}-session`, runtime: 'manual' } })
const outbox = d => { try { return fs.readdirSync(path.join(d.stateRoot, 'sync', 'outbox')).filter(n => n.endsWith('.json')) } catch { return [] } }

test('origin URLs match across spellings, and remote text loses hidden characters', () => {
  for (const url of ['git@github.com:Dimokol/Agent-Dojo.git', 'https://github.com/dimokol/agent-dojo', 'ssh://git@github.com:22/dimokol/agent-dojo.git', 'https://user@github.com/dimokol/agent-dojo/'])
    assert.equal(normalizeOrigin(url), 'github.com/dimokol/agent-dojo')
  assert.equal(normalizeOrigin(''), null)
  assert.equal(cleanRemoteText('a‮b​c\x1b[31md\x07e<system-reminder>x</system-reminder>\n\tok'), 'abcde‹system-reminder>x‹/system-reminder>\n\tok')
  const { publicKey } = newKeyPair()
  const code = encodeInvite({ address: 'h:1', hubKey: publicKey, secret: 's', expires: Date.now() + 1000 })
  assert.equal(decodeInvite(code).address, 'h:1')
  assert.throws(() => decodeInvite(code, Date.now() + 2000), /expired/)
  assert.throws(() => decodeInvite('nope'), /not an agent-chat invite/)
})

test('pairing is single use; unknown devices, bad signatures, replays and other protocol versions are refused', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-hub-')))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const hubDir = path.join(base, 'hub')
  const { running, port } = await startHub(hubDir)
  t.after(() => running.close())
  const code = createInvite(hubDir, { address: `127.0.0.1:${port}` })
  const a = path.join(base, 'a'), b = path.join(base, 'b')
  fs.mkdirSync(a, { mode: 0o700 }); fs.mkdirSync(b, { mode: 0o700 })
  await pair(a, code, { name: 'a' })
  await assert.rejects(pair(b, code, { name: 'b' }), /unknown, used or expired/)
  const device = loadDevice(a)
  assert.ok((await deviceRequest(device, 'GET', '/v1/drain?cursor=0&wait=0')).head >= 0)

  const raw = (headers, pathname = '/v1/drain?cursor=0&wait=0') => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)) })
    request.on('error', reject); request.end()
  })
  const signed = (key, id, pathname = '/v1/drain?cursor=0&wait=0') => ({ [PROTOCOL_HEADER]: PROTOCOL, ...signHeaders(key, id, ({ time, nonce }) => requestBytes({ method: 'GET', path: pathname, time, nonce, body: '' })) })
  const stranger = privateKeyFrom(newKeyPair().privateKey)
  assert.equal(await raw(signed(stranger, 'd-000000000000')), 401, 'unknown device')
  assert.equal(await raw(signed(stranger, device.id)), 401, 'signature from another key')
  const once = signed(device.privateKey, device.id)
  assert.equal(await raw(once), 200)
  assert.equal(await raw(once), 401, 'replayed request')
  assert.equal(await raw({ ...signed(device.privateKey, device.id), [PROTOCOL_HEADER]: '0' }), 426, 'protocol mismatch')
  // A request target URL can't parse, and an oversized body, get answers, not a crash.
  assert.equal(await raw({}, '//'), 400)
  const big = await new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', headers: { [PROTOCOL_HEADER]: PROTOCOL } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)) })
    request.on('error', reject); request.end('x'.repeat(1_100_000))
  })
  assert.equal(big, 413)
  assert.equal(await raw(signed(device.privateKey, device.id)), 200, 'still serving')
  const audit = fs.readFileSync(path.join(hubDir, 'audit.log'), 'utf8')
  assert.match(audit, /unknown\(d-000000000000\)/)
  assert.doesNotMatch(audit, /acinv1\./, 'no invite secrets in the audit log')
})

test('acceptedProtocols: the hub speaks its own protocol and the one before it', () => {
  assert.deepEqual(acceptedProtocols('2'), ['2', '1'])
  assert.deepEqual(acceptedProtocols('1'), ['1'], 'protocol 0 does not exist')
  assert.ok(!acceptedProtocols('2').includes('3') && !acceptedProtocols('2').includes('0'))
  assert.deepEqual(ACCEPTED_PROTOCOLS, acceptedProtocols(PROTOCOL))
})

test('hub answers a request with its protocol header and 426 to a newer one', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-hub-')))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const hubDir = path.join(base, 'hub')
  const { running, port } = await startHub(hubDir)
  t.after(() => running.close())
  const a = path.join(base, 'a')
  fs.mkdirSync(a, { mode: 0o700 })
  await pair(a, createInvite(hubDir, { address: `127.0.0.1:${port}` }), { name: 'a' })
  const device = loadDevice(a)
  const status = headers => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: '/v1/drain?cursor=0&wait=0', method: 'GET', headers }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)) })
    request.on('error', reject); request.end()
  })
  const signed = protocol => ({ [PROTOCOL_HEADER]: protocol, ...signHeaders(device.privateKey, device.id, ({ time, nonce }) => requestBytes({ method: 'GET', path: '/v1/drain?cursor=0&wait=0', time, nonce, body: '' })) })
  for (const accepted of ACCEPTED_PROTOCOLS) assert.equal(await status(signed(accepted)), 200, `protocol ${accepted}`)
  assert.equal(await status(signed(String(Number(PROTOCOL) + 1))), 426, 'newer protocol')
})

test('a shared room made on one device reaches the other, mail crosses both ways and wakes the idle side', { timeout: 30_000 }, async t => {
  const w = await world(t)
  const { mac, pc } = w.devices
  const made = await mac.service.call('create_room', { room: 'bridge', title: 'Bridge', shared: true })
  assert.deepEqual(made, { room: 'bridge', title: 'Bridge', shared: true })
  await until(() => pc.store.listRooms().find(row => row.room === 'bridge' && row.shared), 'the room on the pc')
  await join(mac, 'alice'); await join(pc, 'bob')
  await until(() => mac.store.remoteMembers('bridge').some(row => row.alias === 'bob' && row.device_name === 'pc' && row.joined), 'bob seen on the mac')

  const posted = await mac.service.call('post', { room: 'bridge', from: 'alice', to: 'bob', message: 'PING' })
  assert.equal(posted.delivery.find(row => row.agent === 'bob')?.device, 'pc')
  await until(() => pc.transport.some(frame => frame.agent === 'bob' && frame.texts.includes('PING')), 'bob woken on the pc')
  await until(() => !outbox(mac).length, 'mac outbox emptied on the hub ack')

  const inbox = await pc.service.call('inbox', { room: 'bridge', agent: 'bob' })
  assert.equal(inbox[0].message, 'PING'); assert.equal(inbox[0].from, 'alice')
  await pc.service.call('post', { room: 'bridge', from: 'bob', to: 'alice', message: 'PONG' })
  await until(() => mac.transport.some(frame => frame.agent === 'alice' && frame.texts.includes('PONG')), 'alice woken on the mac')
  // A broadcast crosses too, and waits in the inbox without waking, as a local one does.
  await pc.service.call('post', { room: 'bridge', from: 'bob', to: 'all', fyi: true, message: 'NOTE' })
  await until(async () => (await mac.service.call('inbox', { room: 'bridge', agent: 'alice' })).some(m => m.message === 'NOTE'), 'the broadcast in alice\'s inbox')
  assert.ok(!mac.transport.some(frame => frame.texts.includes('NOTE')))

  const members = await mac.service.call('members', { room: 'bridge' })
  assert.deepEqual(members.map(row => [row.name, row.device]).sort(), [['alice', 'mac'], ['bob', 'pc']])
  // Each message is in each device's log exactly once.
  for (const d of [mac, pc]) assert.deepEqual(d.store.history({ room: 'bridge' }).map(r => r.message), ['PING', 'PONG', 'NOTE'])
  // The pc's copy keeps no local unread entry for mail addressed to the mac's session.
  assert.ok(!JSON.stringify(pc.store.unreadReport()).includes('alice'))
})

test('the hub refuses a name another device holds in a shared room, and the join is undone', { timeout: 30_000 }, async t => {
  const w = await world(t)
  const { mac, pc } = w.devices
  await mac.service.call('create_room', { room: 'bridge', title: 'Bridge', shared: true })
  await until(() => pc.store.sharedRoom('bridge'), 'the room on the pc')
  await join(mac, 'alice')
  await assert.rejects(join(pc, 'alice'), /held in shared room bridge by a session on mac/)
  assert.ok(!pc.store.members({ room: 'bridge' }).some(row => row.agent === 'alice'))
  await assert.rejects(pc.service.call('create_room', { room: 'bridge', title: 'Again', shared: true }), /already exists/)
})

test('a revoked device lets go of its names: the device paired again takes them, its mail goes through, and the other device drops its rows', { timeout: 30_000 }, async t => {
  const w = await world(t)
  const { mac, pc } = w.devices
  await mac.service.call('create_room', { room: 'bridge', title: 'Bridge', shared: true })
  await until(() => pc.store.sharedRoom('bridge'), 'the room on the pc')
  await join(mac, 'Reach')
  await join(pc, 'PCDesk')
  const old = loadDevice(pc.stateRoot), macId = loadDevice(mac.stateRoot).id
  const { project } = (await deviceRequest(old, 'GET', '/v1/drain?cursor=0&wait=0')).events.find(e => e.type === 'room')
  // PCClosed exists only on the hub. A running pc engine would see a name its store doesn't have and
  // release it, sometimes before the mac is checked, so the engine stops first.
  await pc.sync.stop()
  await deviceRequest(old, 'POST', '/v1/members', { project, room: 'bridge', alias: 'PCClosed', joined: false })
  await until(() => ['PCDesk', 'PCClosed'].every(alias => mac.store.remoteMembers('bridge').some(r => r.alias === alias && r.device === old.id)), 'both pc names on the mac')

  const cli = (...args) => execFileSync(process.execPath, [path.join(import.meta.dirname, 'hub.mjs'), ...args, '--dir', w.hubDir], { encoding: 'utf8' })
  cli('revoke', old.id)
  const again = path.join(w.base, 'pc-again')
  fs.mkdirSync(again, { mode: 0o700 })
  await pair(again, createInvite(w.hubDir, { address: `127.0.0.1:${w.hub.port}` }), { name: 'pc' })
  const fresh = loadDevice(again)
  // Its mail under a name the revoked device held joined isn't refused.
  await until(async () => (await deviceRequest(fresh, 'GET', '/v1/names')).names[macId]?.names.some(r => r.alias === 'Reach'), 'the mac lists Reach')
  await deviceRequest(fresh, 'POST', '/v1/names', { names: [{ alias: 'PCDesk', project: 'desk', joined: true }] })
  const mail = { id: 'after-revoke-1', from: 'PCDesk', to: 'Reach', to_device: macId, from_project: 'desk', ts: new Date().toISOString(), body: { plain: 'back' } }
  const sent = await deviceRequest(fresh, 'POST', '/v1/direct', { messages: [mail] })
  assert.ok(sent.results[mail.id].stored, JSON.stringify(sent.results[mail.id]))
  // It takes both names, the joined one and the closed one, in the shared room.
  await deviceRequest(fresh, 'POST', '/v1/projects', { project })
  for (const alias of ['PCDesk', 'PCClosed']) assert.equal((await deviceRequest(fresh, 'POST', '/v1/members', { project, room: 'bridge', alias, joined: true })).event.device, fresh.id)
  // A name a device that isn't revoked holds is still refused.
  await assert.rejects(deviceRequest(fresh, 'POST', '/v1/members', { project, room: 'bridge', alias: 'Reach', joined: true }), /alias held by another device/)
  await until(() => !mac.store.remoteMembers('bridge').some(r => r.device === old.id), 'the mac drops the revoked device rows')
  assert.deepEqual(mac.store.remoteMembers('bridge').map(r => [r.alias, r.device]).sort(), [['PCClosed', fresh.id], ['PCDesk', fresh.id]])
})

test('a name joined while the engine is part way through pushing members is not released', { timeout: 30_000 }, async t => {
  const w = await world(t)
  const { mac, pc } = w.devices
  await mac.service.call('create_room', { room: 'bridge', title: 'Bridge', shared: true })
  await until(() => pc.store.sharedRoom('bridge'), 'the room on the pc')
  await join(pc, 'alice')
  // The engine reads its rows, then waits on the hub, and bob joins during that wait: one pass gets
  // the rows from before the join.
  const memberships = pc.store.memberships, before = pc.store.memberships()
  await join(pc, 'bob')
  let calls = 0
  pc.store.memberships = () => ++calls === 1 ? before : memberships.call(pc.store)
  pc.sync.nudge()
  await until(() => calls >= 3, 'that pass and the next one')
  const { events } = await deviceRequest(loadDevice(pc.stateRoot), 'GET', '/v1/drain?cursor=0&wait=0')
  assert.deepEqual(events.filter(e => e.type === 'member' && e.released).map(e => e.alias), [])
})

test('posts wait in the outbox while the hub is down and arrive once after it returns, across engine restarts', { timeout: 40_000 }, async t => {
  const w = await world(t)
  const { mac, pc } = w.devices
  await mac.service.call('create_room', { room: 'bridge', title: 'Bridge', shared: true })
  await until(() => pc.store.sharedRoom('bridge'), 'the room on the pc')
  await join(mac, 'alice'); await join(pc, 'bob')
  await until(() => mac.store.remoteMembers('bridge').some(row => row.alias === 'bob'), 'bob seen on the mac')

  await w.stopHub()
  await until(() => mac.sync.hubDown, 'the mac noticing the hub is gone')
  const posted = await mac.service.call('post', { room: 'bridge', from: 'alice', to: 'bob', message: 'while asleep' })
  assert.equal(posted.delivery.find(row => row.agent === 'bob')?.state, 'queued')
  assert.equal(outbox(mac).length, 1)
  // The mac's engine restarts while the hub is away: the outbox is on disk, not in memory.
  await mac.sync.stop()
  const again = w.own(createSync({ stateRoot: mac.stateRoot, chatRoot: mac.chatRoot, drainWaitS: 1, retryMs: 100 }))
  again.start(); await again.addProject(mac.store.projectRoot, mac.store)
  await w.restartHub()
  await until(() => pc.transport.some(frame => frame.texts.includes('while asleep')), 'the queued post on the pc', 20_000)
  await until(() => !outbox(mac).length, 'mac outbox emptied')
  // The pc's engine restarts from its stored cursor and imports nothing twice.
  await pc.sync.stop()
  const pcAgain = w.own(createSync({ stateRoot: pc.stateRoot, chatRoot: pc.chatRoot, drainWaitS: 1, retryMs: 100 }))
  pcAgain.start(); await pcAgain.addProject(pc.store.projectRoot, pc.store)
  await until(() => pcAgain.cursor > 0, 'pc engine running')
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.equal(pc.store.history({ room: 'bridge' }).filter(r => r.message === 'while asleep').length, 1)
})

test('a join made while the hub is down stays, its post waits in the outbox, and both reach the hub once it is back', { timeout: 40_000 }, async t => {
  const w = await world(t)
  const { mac, pc } = w.devices
  await mac.service.call('create_room', { room: 'bridge', title: 'Bridge', shared: true })
  await until(() => pc.store.sharedRoom('bridge'), 'the room on the pc')
  await join(mac, 'alice')
  await w.stopHub()
  await until(() => pc.sync.hubDown, 'the pc noticing the hub is gone')
  const joined = await join(pc, 'NightRunners')
  assert.match(joined.hub_note, /hub is unreachable/)
  await pc.service.call('post', { room: 'bridge', from: 'NightRunners', to: 'alice', message: 'posted while the hub slept' })
  assert.equal(outbox(pc).length, 1)
  await w.restartHub()
  await until(() => mac.store.remoteMembers('bridge').some(row => row.alias === 'NightRunners' && row.device_name === 'pc' && row.joined), 'the name reserved for the pc', 20_000)
  await until(() => mac.transport.some(frame => frame.agent === 'alice' && frame.texts.includes('posted while the hub slept')), 'the post on the mac', 20_000)
  await until(() => !outbox(pc).length, 'pc outbox emptied')
})

test('a name taken on another device while the hub was down: the local join leaves, its posts go to failed/, and the next call says why', { timeout: 40_000 }, async t => {
  const w = await world(t)
  const { mac, pc } = w.devices
  await mac.service.call('create_room', { room: 'bridge', title: 'Bridge', shared: true })
  await until(() => pc.store.sharedRoom('bridge'), 'the room on the pc')
  await w.stopHub()
  await until(() => pc.sync.hubDown, 'the pc noticing the hub is gone')
  await join(pc, 'alice')
  await pc.service.call('post', { room: 'bridge', from: 'alice', message: 'lost to the race', fyi: true })
  assert.equal(outbox(pc).length, 1)
  // The pc's engine stays off until the mac has taken the name on the hub.
  await pc.sync.stop()
  await w.restartHub()
  await join(mac, 'alice')
  const again = w.own(createSync({ stateRoot: pc.stateRoot, chatRoot: pc.chatRoot, drainWaitS: 1, retryMs: 100 }))
  again.start(); await again.addProject(pc.store.projectRoot, pc.store)
  await until(() => pc.store.memberships().some(row => row.room === 'bridge' && row.agent === 'alice' && !row.joined && row.name_taken?.holder === 'mac'), 'the pc join undone', 20_000)
  assert.equal(outbox(pc).length, 0)
  assert.equal(fs.readdirSync(path.join(pc.stateRoot, 'sync', 'failed')).length, 1)
  await assert.rejects(pc.service.call('post', { room: 'bridge', from: 'alice', message: 'again', fyi: true }), /a session on mac took the name alice in shared room bridge/)
  assert.ok(!mac.store.history({ room: 'bridge' }).some(row => row.message === 'lost to the race'))
})

test('red check: without the receiving engine nothing crosses, and a shared room needs a pairing', { timeout: 20_000 }, async t => {
  const w = await world(t)
  const { mac, pc } = w.devices
  await mac.service.call('create_room', { room: 'bridge', title: 'Bridge', shared: true })
  await until(() => pc.store.sharedRoom('bridge'), 'the room on the pc')
  await join(mac, 'alice'); await join(pc, 'bob')
  await until(() => mac.store.remoteMembers('bridge').some(row => row.alias === 'bob'), 'bob seen on the mac')
  await pc.sync.stop()
  await mac.service.call('post', { room: 'bridge', from: 'alice', to: 'bob', message: 'nobody pulls this' })
  await until(() => !outbox(mac).length, 'the hub storing it')
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.equal(pc.store.history({ room: 'bridge' }).length, 0)
  assert.equal(pc.transport.length, 0)

  const lone = await world(t, { syncOn: false })
  await assert.rejects(lone.devices.mac.service.call('create_room', { room: 'bridge', title: 'Bridge', shared: true }), /need this machine paired/)
  // Every file sync writes stays under the device's own state root.
  for (const name of ['mac', 'pc']) assert.ok(fs.existsSync(path.join(w.devices[name].stateRoot, 'sync', 'device.json')))
})

test('a tab open before its machine was paired picks the pairing up on its next shared-room call', async t => {
  const w = await world(t, { syncOn: false })
  const { mac, pc } = w.devices
  // Stands in for syncFor: nothing before the pairing, the engine after it.
  let paired = false, engine = null
  const find = () => paired ? (engine ??= w.own(createSync({ stateRoot: mac.stateRoot, chatRoot: mac.chatRoot, drainWaitS: 1, retryMs: 100 })), engine.start(), engine) : null
  const service = createService({ store: mac.store, sync: find, adapters: mac.adapters, env: {} })
  t.after(() => service.close())
  await assert.rejects(service.call('create_room', { room: 'late', title: 'Late', shared: true }), /need this machine paired/)
  paired = true
  assert.deepEqual(await service.call('create_room', { room: 'late', title: 'Late', shared: true }), { room: 'late', title: 'Late', shared: true })
  await until(() => mac.store.sharedRoom('late'), 'room made locally by the engine')
  // The other device's engine starts after the room exists and gets it from the hub.
  const pcEngine = w.own(createSync({ stateRoot: pc.stateRoot, chatRoot: pc.chatRoot, drainWaitS: 1, retryMs: 100 }))
  pcEngine.start(); await pcEngine.addProject(pc.store.projectRoot, pc.store)
  await until(() => pc.store.sharedRoom('late'), 'room reached the pc')
})

test('a blocked device never sees, joins or makes rooms under a blocked prefix; others are untouched', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-hub-')))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const hubDir = path.join(base, 'hub')
  const { running, port } = await startHub(hubDir)
  t.after(() => running.close())
  const a = path.join(base, 'a'), b = path.join(base, 'b')
  fs.mkdirSync(a, { mode: 0o700 }); fs.mkdirSync(b, { mode: 0o700 })
  await pair(a, createInvite(hubDir, { address: `127.0.0.1:${port}` }), { name: 'owner' })
  await pair(b, createInvite(hubDir, { address: `127.0.0.1:${port}` }), { name: 'laptop' })
  const owner = loadDevice(a), laptop = loadDevice(b)
  const cli = (...args) => execFileSync(process.execPath, [path.join(import.meta.dirname, 'hub.mjs'), ...args, '--dir', hubDir], { encoding: 'utf8' })
  assert.match(cli('block', laptop.id, 'github.com/Flarmio/'), /blocked: github\.com\/flarmio$/m)
  assert.match(cli('devices'), /laptop .*blocked: github\.com\/flarmio/)

  const secret = 'github.com/flarmio/ridebly', open = 'github.com/flarmio-other/app'
  await deviceRequest(owner, 'POST', '/v1/rooms', { project: secret, room: 'ops', title: 'ops' })
  await deviceRequest(owner, 'POST', '/v1/rooms', { project: open, room: 'ops', title: 'ops' })
  await assert.rejects(deviceRequest(laptop, 'POST', '/v1/projects', { project: secret }), /blocked/)
  await assert.rejects(deviceRequest(laptop, 'POST', '/v1/rooms', { project: 'github.com/flarmio/new', room: 'x', title: 'x' }), /blocked/)
  await assert.rejects(deviceRequest(laptop, 'POST', '/v1/members', { project: secret, room: 'ops', alias: 'sneak', joined: true }), /blocked/)
  const allowed = await deviceRequest(laptop, 'POST', '/v1/projects', { project: open })
  assert.equal(allowed.events.length, 1, 'a prefix never matches a longer owner name')

  // A project followed before the block stops draining once the block lands.
  cli('unblock', laptop.id, 'github.com/flarmio')
  await deviceRequest(laptop, 'POST', '/v1/projects', { project: secret })
  await deviceRequest(laptop, 'POST', '/v1/members', { project: secret, room: 'ops', alias: 'early', joined: true })
  cli('block', laptop.id, 'github.com/flarmio')
  await new Promise(resolve => setTimeout(resolve, 20))
  const drained = await deviceRequest(laptop, 'GET', '/v1/drain?cursor=0&wait=0')
  assert.deepEqual([...new Set(drained.events.map(e => e.project))], [open])
  // An alias held from before the block can't post there any more.
  const envelope = { id: 'blocked-post-1', project: secret, room: 'ops', from: 'early', to: 'all', ts: new Date().toISOString(), body: { plain: 'hi' } }
  const posted = await deviceRequest(laptop, 'POST', '/v1/messages', { messages: [envelope] })
  assert.match(posted.results['blocked-post-1'].error, /blocked/)
  assert.match(fs.readFileSync(path.join(hubDir, 'audit.log'), 'utf8'), /blocked d-\w+ github\.com\/flarmio\/new/)
})
