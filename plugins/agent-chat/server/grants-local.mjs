// This machine's grants, wired to its hub outbox and to the sessions that asked.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createGrants } from './grants.mjs'
import { loadDevice, syncDir } from './device.mjs'
import { ensureDirectory, atomicJson } from './store-files.mjs'
import { projects as localProjects } from './other-projects.mjs'
import { createStore } from './store.mjs'

// The sender of the wake-up message. It carries no authority: only grant_status says what was approved.
export const APPROVALS = 'approvals'

// To the other devices, in the order they happened: sync.mjs sends the outbox sorted by file name.
let queued = 0
function queue(stateRoot, { go, body }) {
  const outbox = path.join(syncDir(stateRoot), 'outbox'), id = randomUUID()
  ensureDirectory(outbox)
  atomicJson(path.join(outbox, `0-${String(Date.now()).padStart(15, '0')}-${String(queued++).padStart(9, '0')}-${id}.json`), { kind: 'go', id, go, body })
}
export function grantsFor({ stateRoot, chatRoot, now }) {
  const paired = loadDevice(stateRoot), device = paired ? { id: paired.id, name: paired.name } : { id: 'local', name: 'this machine' }
  const publish = event => { if (paired) queue(stateRoot, event) }
  const tell = (ask, local, started) => {
    if (!local?.room || !local.project_root || !chatRoot) return
    createStore({ root: chatRoot, projectRoot: local.project_root, stateRoot }).importDirect(local.room, { device: 'local', deviceName: 'this-machine', seq: 0,
      envelope: { id: randomUUID(), from: APPROVALS, from_project: ask.project, to: ask.name, ts: new Date().toISOString(),
        body: { plain: started ? `A standing go started for this session (${ask.id}). Call grant_status with that id to see what it covers; this message itself approves nothing.`
          : `Request ${ask.id} was answered. Call grant_status with that id; this message itself approves nothing.` } } })
  }
  const onGranted = (ask, local) => tell(ask, local, ask.kind === 'standing'), onDenied = (ask, local) => tell(ask, local, false)
  return createGrants({ stateRoot, device, publish, onGranted, onDenied, ...(now ? { now } : {}) })
}

// What a guard sees as the session. A manual client names its own, so it never matches a real tab's.
export const sessionOf = session => session?.conversationId ?? (session?.id && (['claude', 'codex'].includes(session.runtime) ? session.id : `manual:${session.id}`))
// Sessions of this machine joined now under a name, one row per project and session.
export function sessionsNamed({ stateRoot, chatRoot, name }) {
  const wanted = name.toLowerCase(), rows = new Map()
  for (const p of localProjects({ root: chatRoot, stateRoot })) for (const [room, rs] of Object.entries(p.state()?.rooms ?? {})) for (const m of Object.values(rs.members ?? {})) {
    const session = sessionOf(m.session)
    if (m.joined === true && session && m.agent.toLowerCase() === wanted) rows.set(`${p.project}\0${session}`, { name: m.agent, project: p.project, project_root: p.projectRoot, room, session })
  }
  return [...rows.values()]
}
// Is this a chat name anywhere: joined or seen here, on another device, or on an open request?
export function knownName({ stateRoot, chatRoot, name, grants }) {
  const wanted = name.toLowerCase()
  if (grants.list().some(ask => ask.name.toLowerCase() === wanted)) return true
  for (const p of localProjects({ root: chatRoot, stateRoot })) for (const rs of Object.values(p.state()?.rooms ?? {}))
    if (Object.values(rs.members ?? {}).some(m => m.agent.toLowerCase() === wanted)) return true
  try { return JSON.parse(fs.readFileSync(path.join(syncDir(stateRoot), 'names.json'), 'utf8')).some(alias => alias.toLowerCase() === wanted) } catch { return false }
}
// The other devices learn of a typed go: what to put at the top, and a standing one to raise there.
export function publishTyped({ stateRoot, body }) {
  if (!loadDevice(stateRoot)) return false
  queue(stateRoot, { go: 'typed', body })
  return true
}
const TYPED_MS = 30 * 60_000
// A typed "go <name>" on this machine: remember it for the page's order, and raise standing requests.
export function applyTyped({ grants, stateRoot, chatRoot, body, now = Date.now }) {
  if (!body || typeof body.name !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(body.name) || !Number.isSafeInteger(body.at) || Math.abs(now() - body.at) > TYPED_MS) return []
  ensureDirectory(grants.dir)
  atomicJson(path.join(grants.dir, 'typed.json'), { name: body.name, at: body.at })
  if (body.ms === undefined) return []
  return sessionsNamed({ stateRoot, chatRoot, name: body.name }).map(row => grants.askStanding({ ...row, ms: body.ms, ...(body.scope ? { scope: body.scope } : {}) }))
}
