// Device side of the hub, run inside the shared daemon: one engine per state root.
//
// The engine takes the sync lock (so two daemons, say two releases during an upgrade, never sync at
// once), then loops: follow new projects, send the outbox, push this device's members of shared
// rooms, and long-poll the hub's drain from the stored cursor. What comes back goes into the local
// rooms through the store, where each tab's log watcher rings its own recipients.
//
// Files, all under <state root>/sync (on the PC that is D:\AgentChat\state\sync):
//   device.json      key and hub (device.mjs)        outbox/<id>.json   posts the hub hasn't stored
//   cursor.json      last hub sequence stored here    failed/<id>.json   posts the hub refused for good, 30 days
//   projects.json    optional { "<project folder>": "<hub project>" } overrides
//   sync.lock        SQLite lock                      audit.log          metadata only, 1 MB x 3
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadDevice, deviceRequest, syncDir, HubError } from './device.mjs'
import { normalizeOrigin, validProject } from './hub-protocol.mjs'
import { ensureDirectory, readJson, atomicJson } from './store-files.mjs'
import { gitCommand, runOutput } from './project-scope.mjs'
import { rotateAppend } from './hub.mjs'
import { createStore } from './store.mjs'
import { grantsFor, applyTyped, sessionsNamed } from './grants-local.mjs'
import { projects as localProjects } from './other-projects.mjs'
import { handoffsFile, readHandoffs, handoffChain } from './handoffs.mjs'

export const LEASE_MS = 90_000
const FAILED_KEEP_MS = 30 * 86400_000
const DRAIN_WAIT_S = 25
// A post the hub keeps refusing for a reason that may pass (room or name unknown there) waits this
// long in the outbox, then moves to failed/.
const OUTBOX_GIVE_UP_MS = 7 * 86400_000
const BATCH_BYTES = 700_000
const TOO_BIG_BYTES = 900_000
// A closed name stays reachable by direct mail this long after its last activity here.
const NAME_RECENT_MS = 14 * 86400_000
// A hub without the name-list routes (older than this device) is asked again after this long.
const OLD_HUB_RETRY_MS = 10 * 60_000
// A project the hub blocks for this device is asked for again after this long, in case it's unblocked.
const BLOCKED_RETRY_MS = 10 * 60_000
// A project whose origin git couldn't tell is asked about again after this long, this many times.
const ORIGIN_RETRY_MS = 60_000, ORIGIN_TRIES = 5
// Each project's origin for the name list is asked for again after this long.
const ORIGIN_CHECK_MS = 60_000
const LABEL = /^[A-Za-z0-9._-]{1,64}$/
const NAME = /^(?!\.\.?$)[A-Za-z0-9._-]{1,64}$/

// A project's git origin: null when git says it has none, undefined when that couldn't be told (a
// folder that is gone, a git that timed out), which must never pass for "none".
export async function originOf(projectRoot, { timeoutMs = 5000 } = {}) {
  const { code, stdout, stderr } = await runOutput(gitCommand(), ['-C', projectRoot, 'remote', 'get-url', 'origin'], { timeoutMs, env: { ...process.env, LC_ALL: 'C' } })
  return code === 0 ? normalizeOrigin(stdout.trim()) : code !== null && /no such remote|not a git repository \(/i.test(stderr) ? null : undefined
}

export function createSync({ stateRoot, chatRoot, now = Date.now, retryMs = 30_000, drainWaitS = DRAIN_WAIT_S, blockedRetryMs = BLOCKED_RETRY_MS, originRetryMs = ORIGIN_RETRY_MS, originCheckMs = ORIGIN_CHECK_MS, log = () => {} }) {
  const dir = syncDir(stateRoot)
  ensureDirectory(dir)
  const files = { cursor: path.join(dir, 'cursor.json'), projects: path.join(dir, 'projects.json'), outbox: path.join(dir, 'outbox'), failed: path.join(dir, 'failed'), audit: path.join(dir, 'audit.log'), lock: path.join(dir, 'sync.lock') }
  const audit = line => rotateAppend(files.audit, `${new Date(now()).toISOString()} ${line}`)
  let device = loadDevice(stateRoot)
  let cursor = readJson(files.cursor, { cursor: 0 }).cursor ?? 0
  const projects = new Map()          // hub project -> { store, subscribed }
  const keys = new Map()              // project folder -> hub project or null
  const mine = new Map()              // project\0room\0alias -> what the hub holds for this device
  const waiting = new Map()           // outbox id -> the hub's last reason for not storing it
  let hubDown = false
  let devicesAt = 0
  let devices = {}, lock = null, stopped = false, running = null, abort = null, flushing = null, watcher = null, wakeLoop = null
  // Direct mail: the names other devices hold (device id -> { name, v, names }), and this device's own.
  let directory = {}, directoryLoaded = false, namesWanted = null, namesSent = null, oldHubUntil = 0, nudged = false

  const projectKey = async projectRoot => {
    if (keys.has(projectRoot)) return keys.get(projectRoot)
    let override = null
    try { override = readJson(files.projects, {})[projectRoot] ?? null } catch {}
    const key = override && validProject(override) ? override : await originOf(projectRoot)
    if (!key || !validProject(key)) return key === undefined ? undefined : null   // kept only once there is one: an origin can be added later
    keys.set(projectRoot, key)
    return key
  }
  const storeFor = project => projects.get(project)?.store ?? null

  const takeLock = () => {
    if (lock) return true
    const db = new DatabaseSync(files.lock)
    try { db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); lock = db; return true } catch { db.close(); return false }
  }

  // Cleanup runs when the lock is taken: refused posts older than 30 days go, and are logged.
  const cleanup = () => {
    let names = []
    try { names = fs.readdirSync(files.failed) } catch { return }
    for (const name of names) {
      const file = path.join(files.failed, name)
      try { if (now() - fs.statSync(file).mtimeMs > FAILED_KEEP_MS) { fs.rmSync(file); audit(`cleanup removed failed/${name}`) } } catch {}
    }
  }

  const request = (method, pathname, body, options) => deviceRequest(device, method, pathname, body, options)

  const toSubscribe = entry => !entry.subscribed && !(entry.blockedUntil > now())
  const subscribe = async () => {
    for (const [project, entry] of projects) if (toSubscribe(entry)) {
      let answer
      try { answer = await request('POST', '/v1/projects', { project }) }
      catch (error) {
        // Blocked for this device on the hub: only this project waits, the others go on.
        if (error.status !== 403) throw error
        if (!entry.blockedUntil) audit(`project ${project} not followed: ${String(error.message).slice(0, 120)}`)
        entry.blockedUntil = now() + blockedRetryMs
        continue
      }
      entry.blockedUntil = 0
      entry.subscribed = true
      if (answer.devices) { devices = answer.devices; devicesAt = now() }
      if (!apply(answer.events)) { entry.subscribed = false; throw new Error('a message could not be stored here yet; retrying') }
    }
  }

  // One flush at a time. The reset runs in .finally, after the assignment: a flush that finished
  // without awaiting would otherwise leave its settled promise in place for good.
  // A file written while a flush runs makes it go round once more.
  let again = false
  const flushOutbox = () => { if (flushing) { again = true; return flushing } ; return flushing = sendOutbox().finally(() => { flushing = null; if (again && !stopped) { again = false; flushOutbox().catch(() => {}) } }) }
  const giveUp = (name, id, reason) => {
    ensureDirectory(files.failed)
    try { fs.renameSync(path.join(files.outbox, name), path.join(files.failed, name)) } catch {}
    waiting.delete(id)
    audit(`post ${id} moved to failed/: ${reason}`)
  }
  // Direct mail (kind: 'direct') and shared-room posts share the outbox and its retry rules.
  const sendBatch = async batch => {
    const direct = batch.filter(([, e]) => e.kind === 'direct'), go = batch.filter(([, e]) => e.kind === 'go'), shared = batch.filter(([, e]) => e.kind !== 'direct' && e.kind !== 'go')
    const answers = []
    if (shared.length) answers.push(await request('POST', '/v1/messages', { messages: shared.map(([, e]) => e) }))
    if (direct.length) {
      try { answers.push(await request('POST', '/v1/direct', { messages: direct.map(([, { kind, ...e }]) => e) })) }
      catch (error) { if (error.status !== 404) throw error; answers.push({ results: Object.fromEntries(direct.map(([, e]) => [e.id, { error: 'the hub is older than this device and carries no direct mail' }])) }) }
    }
    if (go.length) {
      try { answers.push(await request('POST', '/v1/go', { messages: go.map(([, { kind, ...e }]) => e) })) }
      catch (error) { if (error.status !== 404) throw error; answers.push({ results: Object.fromEntries(go.map(([, e]) => [e.id, { error: 'the hub is older than this device and carries no requests for a go' }])) }) }
    }
    return { results: Object.assign({}, ...answers.map(a => a.results)), devices: answers.at(-1)?.devices }
  }
  const sendOutbox = async () => {
    let names
    try { names = fs.readdirSync(files.outbox).filter(name => name.endsWith('.json')).sort() } catch { return }
    // Batches stay well under the hub's 1 MB request cap; one post too big on its own goes to failed/.
    const batches = [[]]
    let bytes = 0
    for (const name of names) {
      let envelope, size
      try { envelope = readJson(path.join(files.outbox, name), null); size = Buffer.byteLength(JSON.stringify(envelope)) } catch { continue }
      if (!envelope) continue
      if (size > TOO_BIG_BYTES) { giveUp(name, envelope.id, 'too large for the hub'); continue }
      if (bytes + size > BATCH_BYTES || batches.at(-1).length >= 50) { batches.push([]); bytes = 0 }
      batches.at(-1).push([name, envelope]); bytes += size
    }
    for (const batch of batches) {
      if (!batch.length) continue
      const answer = await sendBatch(batch)
      if (answer.devices) { devices = answer.devices; devicesAt = now() }
      for (const [name, envelope] of batch) {
        const result = answer.results?.[envelope.id]
        if (result?.stored) { fs.rmSync(path.join(files.outbox, name), { force: true }); waiting.delete(envelope.id) }
        else if (result?.error === 'invalid envelope' || result?.error === 'message id taken') giveUp(name, envelope.id, result.error)
        else if (result?.error) {
          let age = 0
          try { age = now() - fs.statSync(path.join(files.outbox, name)).mtimeMs } catch {}
          if (age > OUTBOX_GIVE_UP_MS) giveUp(name, envelope.id, `still refused after 7 days: ${result.error}`)
          else if (waiting.get(envelope.id) !== result.error) { waiting.set(envelope.id, result.error); audit(`post ${envelope.id} waits: ${result.error}`) }
        }
      }
    }
  }

  // This device's members of shared rooms, as the hub should hold them. A row that never joined
  // (a placeholder kept for direct mail) reserves nothing.
  const pushMembers = async () => {
    for (const [project, { store }] of projects) {
      for (const shared of store.sharedRooms()) {
        const current = () => store.memberships().filter(row => row.room === shared.room && (row.joined || row.left_reason))
        const rows = current()
        const seen = new Set()
        for (const row of rows) {
          const keyOf = `${project}\0${shared.room}\0${row.agent.toLowerCase()}`
          seen.add(keyOf)
          const want = { alias: row.agent, participant: String(row.participant_id ?? ''), joined: row.joined === true, runtime: row.session?.runtime ?? '' }
          const held = mine.get(keyOf)
          if (held && held.alias === want.alias && held.participant === want.participant && held.joined === want.joined && held.runtime === want.runtime) continue
          try { await reserve(project, shared.room, want) }
          catch (error) {
            memberRefused(error, shared.room, row.agent)
            if (error.status === 409 && want.joined) nameTaken(project, store, shared.room, want, error.body?.holder ?? 'another device')
          }
        }
        for (const [keyOf, held] of mine) if (keyOf.startsWith(`${project}\0${shared.room}\0`) && !seen.has(keyOf)) {
          // A name joined while this pass waited on the hub isn't in the rows read above.
          if (current().some(row => row.agent.toLowerCase() === held.alias.toLowerCase())) continue
          try { await request('POST', '/v1/members', { project, room: shared.room, alias: held.alias, release: true }); mine.delete(keyOf) }
          catch (error) { memberRefused(error, shared.room, held.alias) }
        }
      }
    }
  }

  // One refused member (a name held elsewhere, a room the hub doesn't know after a reset) is logged
  // once and skipped; only an unreachable hub stops the pass.
  const refusedOnce = new Set()
  const memberRefused = (error, room, alias) => {
    if (error.unreachable || error.name === 'AbortError') throw error
    const line = `member ${room}/${alias} refused: ${error.body?.holder ? `held on ${error.body.holder}` : String(error.message).slice(0, 120)}`
    if (!refusedOnce.has(line)) { refusedOnce.add(line); audit(line) }
  }
  // A name joined here while the hub was down that another device holds: the local row leaves,
  // with the reason kept for the session's next call, and the posts it made under that name go to
  // failed/ now, not after 7 days of refusals.
  const nameTaken = (project, store, room, want, holder) => {
    const left = store.nameTaken({ room, agent: want.alias, participantId: want.participant, holder })
    if (!left) return
    audit(`member ${room}/${want.alias} left: the name is held on ${holder}`)
    let names = []
    try { names = fs.readdirSync(files.outbox).filter(name => name.endsWith('.json')) } catch {}
    for (const name of names) {
      let envelope = null
      try { envelope = readJson(path.join(files.outbox, name), null) } catch { continue }
      if (envelope?.project === project && envelope.room === room && String(envelope.from).toLowerCase() === want.alias.toLowerCase() && String(envelope.participant ?? '') === want.participant)
        giveUp(name, envelope.id, `the name ${want.alias} is held on ${holder}`)
    }
  }
  // The names this device's sessions hold in every project here: joined ones, and closed ones
  // active in the last 14 days. A project's state file is parsed again only when it changed.
  const perProject = new Map()   // project -> { mtime, rows }
  const projectStores = new Map()
  const storeOf = p => {
    if (!projectStores.has(p.project)) projectStores.set(p.project, createStore({ root: chatRoot, projectRoot: p.projectRoot, stateRoot }))
    return projectStores.get(p.project)
  }
  const origins = new Map()      // project folder -> { origin, at }
  const learnOrigins = async roots => {
    // Every answer is asked again in time: an origin added or changed later must reach the hub, since
    // a block covers only the origin a name is sent with.
    const unknown = roots.filter(root => !origins.has(root) || now() - origins.get(root).at > originCheckMs)
    await Promise.all(unknown.map(async root => {
      let override = null
      try { override = readJson(files.projects, {})[root] ?? null } catch {}
      const origin = override && validProject(override) ? override : await originOf(root)
      origins.set(root, { origin: origin && !validProject(origin) ? undefined : origin, at: now() })
    }))
    return unknown.length > 0
  }
  // A name that handed off or closed itself says so on its row, so a sender on another device is
  // refused with where to post, as a sender here is (server.mjs refuseHandedOff).
  const handedOff = (p, alias, records) => {
    try {
      const chain = handoffChain(records, alias, (name, record) => !storeOf(p).handoffApplies(name, record)).map(({ name, to, at }) => ({ name, to, at }))
      return chain.length ? { handoff: chain.length > 1 ? [chain[0], chain.at(-1)] : chain } : {}
    } catch { return {} }
  }
  const mtimeOf = file => { try { return fs.statSync(file).mtimeMs } catch { return 0 } }
  const localNames = async () => {
    const rows = new Map(), seen = new Set()
    const here = localProjects({ root: chatRoot, stateRoot }).filter(p => LABEL.test(p.project))
    let changed = await learnOrigins(here.map(p => p.projectRoot))
    const handoffsAt = mtimeOf(handoffsFile(stateRoot)), handoffs = readHandoffs(stateRoot).projects
    for (const p of here) {
      seen.add(p.project)
      const mtime = `${mtimeOf(p.stateFile)} ${handoffsAt}`
      let cached = perProject.get(p.project)
      if (!cached || cached.mtime !== mtime) {
        const mine = new Map(), records = handoffs[p.project]
        for (const rs of Object.values(p.state()?.rooms ?? {})) for (const m of Object.values(rs.members ?? {})) {
          if (typeof m?.agent !== 'string' || !NAME.test(m.agent)) continue
          // Past that age only a handed-off name stays, so its senders still hear where to post.
          if (!m.joined && Math.max(m.owner_since ?? 0, ...(m.ring_times ?? [])) < now() - NAME_RECENT_MS && !(records && Object.hasOwn(records, m.agent.toLowerCase()) && handedOff(p, m.agent, records).handoff)) continue
          if (!mine.get(m.agent.toLowerCase())?.joined) mine.set(m.agent.toLowerCase(), { alias: m.agent, project: p.project, joined: m.joined === true })
        }
        cached = { mtime, rows: [...mine.values()].map(row => ({ ...row, ...(records && !row.joined ? handedOff(p, row.alias, records) : {}) })) }
        perProject.set(p.project, cached); changed = true
      }
      for (const row of cached.rows) rows.set(`${p.project}\0${row.alias.toLowerCase()}`, { ...row, origin: origins.get(p.projectRoot)?.origin })
    }
    for (const project of perProject.keys()) if (!seen.has(project)) { perProject.delete(project); changed = true }
    // The hub takes at most 5000 rows; joined names go first if there are ever more.
    const list = [...rows.values()].sort((a, b) => Number(b.joined) - Number(a.joined) || `${a.project}\0${a.alias}`.localeCompare(`${b.project}\0${b.alias}`)).slice(0, 5000)
    return { changed, list: list.sort((a, b) => `${a.project}\0${a.alias}`.localeCompare(`${b.project}\0${b.alias}`)) }
  }
  const oldHub = error => { if (error.status !== 404) return false; oldHubUntil = now() + OLD_HUB_RETRY_MS; return true }
  const pushNames = async () => {
    nudged = false
    if (oldHubUntil > now()) return
    // What should be on the hub is kept apart from what it acknowledged, so a failed send retries.
    const { changed, list } = await localNames()
    if (changed || !namesWanted) namesWanted = { text: JSON.stringify(list), list }
    const text = namesWanted.text
    if (text === namesSent) return
    try { await request('POST', '/v1/names', { names: namesWanted.list }) }
    catch (error) { if (error.unreachable || error.name === 'AbortError') throw error; if (!oldHub(error)) { const line = `names refused: ${String(error.message).slice(0, 120)}`; if (!refusedOnce.has(line)) { refusedOnce.add(line); audit(line) } } return }
    namesSent = text
  }
  const refreshDirectory = async () => {
    if (oldHubUntil > now()) return
    const stale = !directoryLoaded || Object.entries(devices).some(([id, d]) => id !== device.id && (d.names_v ?? 0) !== (directory[id]?.v ?? 0))
    if (!stale) return
    try {
      const answer = await request('GET', '/v1/names')
      directory = Object.fromEntries(Object.entries(answer.names ?? {}).filter(([id]) => id !== device.id))
      directoryLoaded = true
      // For the prompt hook, which runs outside this process: is a typed name one of theirs?
      atomicJson(path.join(dir, 'names.json'), [...new Set(Object.values(directory).flatMap(entry => (entry.names ?? []).map(row => row.alias)))])
    } catch (error) { if (error.unreachable || error.name === 'AbortError') throw error; oldHub(error) }
  }
  // Direct mail for this device goes into the room where the name is: joined rooms first, then
  // rooms that stay on this device, since what is filed here isn't in other devices' copies.
  const deliverDirect = event => {
    const e = event.envelope, wanted = String(e.to).toLowerCase(), found = []
    for (const p of localProjects({ root: chatRoot, stateRoot })) {
      if (e.project && p.project !== e.project) continue
      for (const [room, rs] of Object.entries(p.state()?.rooms ?? {})) for (const m of Object.values(rs.members ?? {}))
        if (m.agent.toLowerCase() === wanted) found.push({ p, room, joined: m.joined === true })
    }
    const shared = row => { try { return Number(Boolean(storeOf(row.p).sharedRoom(row.room))) } catch { return 1 } }
    const hit = found.sort((a, b) => Number(b.joined) - Number(a.joined) || shared(a) - shared(b))[0]
    if (!hit) { audit(`direct ${e.id} for ${e.to}: that name is not here; dropped`); return }
    // Only a busy lock is worth another try from the same cursor; anything else (a room folder
    // gone, a damaged state) would stop every later event for this device, so the mail is dropped.
    try {
      storeOf(hit.p).importDirect(hit.room, { device: event.device, deviceName: devices[event.device]?.name ?? directory[event.device]?.name ?? event.device, seq: event.seq, envelope: e })
    } catch (error) {
      if (error?.errcode === 5 || /database is locked|EBUSY|EAGAIN/.test(String(error?.message))) throw error
      audit(`direct ${e.id} for ${e.to} dropped: ${String(error?.message).slice(0, 120)}`)
    }
  }

  const receiveGo = ({ device: from, envelope }) => {
    if (from === device.id || !envelope) return
    const grants = grantsFor({ stateRoot, chatRoot })
    if (envelope.go === 'typed') applyTyped({ grants, stateRoot, chatRoot, body: envelope.body })
    else {
      const sessions = envelope.go === 'stop' ? sessionsNamed({ stateRoot, chatRoot, name: String(envelope.body?.name) }).map(row => row.session) : []
      const refused = grants.receive({ device: from, device_name: devices[from]?.name ?? from, go: envelope.go, body: envelope.body, sessions })
      if (refused) audit(`go ${envelope.id} (${envelope.go}) refused: ${refused}`)
    }
  }

  const reserve = async (project, room, member) => {
    const answer = await request('POST', '/v1/members', { project, room, ...member })
    if (answer.event) apply([answer.event])
    return answer.event
  }

  // Returns false when a message could not be stored for a reason that may pass (a busy state lock),
  // so the cursor stays put and the next drain brings it again.
  const apply = events => {
    let complete = true
    // Member rows in a row are stored together, per project, before the next event of another kind.
    const members = new Map()
    const storeMembers = () => {
      for (const [store, rows] of members) {
        members.delete(store)
        try { store.setRemoteMembers(rows) }
        catch (error) {
          audit(`${rows.length} member rows not applied: ${String(error.message).slice(0, 200)}`)
          if (error.errcode === 5) complete = false   // a busy state lock passes; the same rows come again
        }
      }
      return complete
    }
    for (const event of events ?? []) {
      const store = storeFor(event.project)
      if (!store && event.type !== 'direct' && event.type !== 'go') continue
      if (event.type !== 'member' && !storeMembers()) break
      try {
        if (event.type === 'go') receiveGo(event)
        else if (event.type === 'direct') {
          if (event.to_device === device.id) deliverDirect(event)
        } else if (event.type === 'room') {
          if (store.adoptSharedRoom({ room: event.room, title: event.title, project: event.project }) === 'conflict') audit(`room ${event.room}: a local room of that name isn't shared; skipped`)
        } else if (event.type === 'member') {
          const keyOf = `${event.project}\0${event.room}\0${event.alias.toLowerCase()}`
          if (event.device === device.id) { if (event.released) mine.delete(keyOf); else mine.set(keyOf, event) }
          else if (store.sharedRoom(event.room)) {
            if (!members.has(store)) members.set(store, [])
            members.get(store).push({ ...event, device_name: devices[event.device]?.name ?? event.device })
          }
        } else if (event.type === 'message' && event.device !== device.id && store.sharedRoom(event.room) && !store.hasMessage(event.room, event.envelope?.id)) {
          store.importRemote(event.room, { ...event, localDevice: device.id })
        }
      } catch (error) {
        audit(`event ${event.seq} (${event.type} ${event.room ?? event.envelope?.to}) not applied: ${String(error.message).slice(0, 200)}`)
        if ((event.type === 'message' || event.type === 'direct' || (event.type === 'go' && error.errcode === 5)) && error.code !== 'CHAT_REMOTE_INVALID') { complete = false; break }
      }
    }
    return storeMembers()
  }

  const drain = async () => {
    abort = new AbortController()
    try {
      // A project added after this pass subscribed (its addProject found no drain to abort) is
      // picked up on the next pass at once, not after a full long poll.
      const wait = nudged || [...projects.values()].some(toSubscribe) ? 0 : drainWaitS
      const answer = await request('GET', `/v1/drain?cursor=${cursor}&wait=${wait}`, undefined, { timeoutMs: (wait + 15) * 1000, signal: abort.signal })
      if (answer.devices) { devices = answer.devices; devicesAt = now() }
      if (!apply(answer.events)) throw new Error('a message could not be stored here yet; retrying from the same cursor')
      if (answer.cursor !== cursor) { cursor = answer.cursor; atomicJson(files.cursor, { cursor }) }
    } finally { abort = null }
  }

  const sleep = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); wakeLoop = () => { clearTimeout(timer); resolve() } })

  const loop = async () => {
    while (!stopped && !takeLock()) await sleep(retryMs)
    if (stopped) return
    cleanup()
    try { ensureDirectory(files.outbox); watcher = fs.watch(files.outbox, () => { if (!stopped) flushOutbox().catch(() => {}) }) ; watcher.on('error', () => {}) } catch {}
    let backoff = 1000, lastError = null
    while (!stopped) {
      try {
        // Posts go out before members are released, so a post made under a name that is going away
        // still finds it held; the second flush sends posts that waited for a name just pushed.
        await subscribe(); await flushOutbox(); await pushMembers(); await pushNames(); await refreshDirectory(); await flushOutbox(); await drain()
        if (lastError) { audit('hub reachable again'); lastError = null }
        hubDown = false
        backoff = 1000
      } catch (error) {
        if (stopped) break
        if (error.name === 'AbortError') continue
        const text = String(error.message).slice(0, 200)
        if (text !== lastError) { audit(`sync paused: ${text}`); log(`sync: ${text}`); lastError = text }
        hubDown = true
        namesSent = null   // the hub may come back as a newer one, which keeps more of each row
        await sleep(backoff); backoff = Math.min(30_000, backoff * 2)
      }
    }
  }

  return {
    get device() { return device },
    get cursor() { return cursor },
    get devices() { return devices },
    projectKey,
    // A tab of this project connected: follow its shared rooms from now on.
    async addProject(projectRoot, store, tries = ORIGIN_TRIES) {
      const key = await projectKey(projectRoot)
      if (key === undefined && tries > 1 && !stopped) setTimeout(() => { if (!stopped) this.addProject(projectRoot, store, tries - 1).catch(() => {}) }, originRetryMs).unref()
      if (!key) return key      // null: no origin; undefined: git couldn't tell
      if (!projects.has(key)) { projects.set(key, { store: store ?? createStore({ root: chatRoot, projectRoot, stateRoot }), subscribed: false }); abort?.abort(); wakeLoop?.() }
      return key
    },
    start() { device ??= loadDevice(stateRoot); if (device && !running) running = loop(); return running },
    async createRoom(project, room, title) { const answer = await request('POST', '/v1/rooms', { project, room, title }); apply([answer.event]) },
    reserve,
    // The sender's outlook for mail to a session on another device.
    get hubDown() { return hubDown },
    outlook(deviceId) {
      const d = devices[deviceId]
      const name = d?.name ?? deviceId
      if (hubDown) return { state: 'queued', detail: `in this machine's outbox until the hub is reachable, then queued for ${name}` }
      // The hub says how long ago it last heard from that device, so the two clocks never compare.
      const ago = d && Number.isFinite(d.seen_ms_ago) ? d.seen_ms_ago + (now() - devicesAt) : Infinity
      return ago < LEASE_MS ? { state: 'sent', detail: `${name} is online; it wakes when the hub hands it over` } : { state: 'queued', detail: `queued until ${name} is back` }
    },
    flush: () => flushOutbox(),
    // A name was joined here: the hub hears at once, since it takes direct mail only from a name it lists.
    nudge() { nudged = true; abort?.abort() },
    // Every name held on other devices, for the who list: the same rows directory gives per name.
    names() {
      return Object.entries(directory).filter(([id]) => devices[id] !== undefined || !Object.keys(devices).length).flatMap(([id, entry]) =>
        (entry.names ?? []).map(row => ({ device: id, device_name: entry.name ?? id, alias: row.alias, project: row.project, joined: row.joined, ...(row.handoff ? { handoff: row.handoff } : {}) })))
    },
    // Where a name is held on other devices: [{ device, device_name, project, joined, handoff }].
    directory(alias) {
      const wanted = String(alias).toLowerCase()
      return Object.entries(directory).filter(([id]) => devices[id] !== undefined || !Object.keys(devices).length).flatMap(([id, entry]) =>
        (entry.names ?? []).filter(row => row.alias.toLowerCase() === wanted).map(row => ({ device: id, device_name: entry.name ?? id, alias: row.alias, project: row.project, joined: row.joined, ...(row.handoff ? { handoff: row.handoff } : {}) })))
    },
    // A direct post waits in the outbox like a shared-room post until the hub stores it.
    queueDirect(envelope) {
      ensureDirectory(files.outbox)
      atomicJson(path.join(files.outbox, `${envelope.id}.json`), { kind: 'direct', ...envelope })
    },
    async stop() {
      stopped = true; abort?.abort(); wakeLoop?.(); watcher?.close()
      await running?.catch(() => {})
      try { lock?.exec('ROLLBACK') } catch {}
      try { lock?.close() } catch {}
      lock = null
    },
  }
}

// One engine per state root in this process, started only on a paired device.
const engines = new Map()
export function syncFor({ stateRoot, chatRoot, log }) {
  if (engines.has(stateRoot)) return engines.get(stateRoot)
  if (!loadDevice(stateRoot)) return null
  const engine = createSync({ stateRoot, chatRoot, log })
  engines.set(stateRoot, engine)
  engine.start()
  return engine
}
export const stopAllSync = () => Promise.all([...engines.values()].map(engine => engine.stop()))
export { HubError }
