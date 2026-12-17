import path from 'node:path'
import { projects } from './other-projects.mjs'
import { createLogReader } from './canonical-log.mjs'
import { recipientStates } from './read-index.mjs'
import { isBroadcast } from './message-policy.mjs'
import { readHandoffs, handoffChain } from './handoffs.mjs'

// Read-only lookups across every project, for scripts outside a tab (chat-cli.mjs). The close-self
// guard and the handoff script used to read this private state themselves, copying the project key,
// the row lookup and the receipt states (2026-12-04); this is the server's own reading of them.
// Nothing here takes a lock or writes: state.json is replaced atomically, so a read sees one whole
// version. A project or room that can't be read is listed under damaged.
const rowsOf = rs => [...Object.values(rs?.members ?? {}), ...Object.values(rs?.retired_members ?? {})]
const senderId = (state, message) => { const key = String(message.from).toLowerCase(); return message.from_id ?? (state.nameOwners && Object.hasOwn(state.nameOwners, key) ? state.nameOwners[key].participant_id : null) ?? null }

function loaded({ root, stateRoot }) {
  const damaged = []
  const all = projects({ root, stateRoot, damaged }).flatMap(({ project, dir, raw }) => {
    // No state yet is nothing to report; a state that can't be read (damaged, loose permissions,
    // its repository folder gone) may hide mail, so it is listed.
    let value
    try { value = raw() } catch { damaged.push({ project }); return [] }
    if (!value) return []
    if (!value.rooms || typeof value.rooms !== 'object') { damaged.push({ project }); return [] }
    return [{ project, dir, state: value, logs: createLogReader(room => path.join(dir, 'rooms', room, 'chat.jsonl')) }]
  })
  return { all, damaged }
}

// The participants a session has been, in every project: rows whose session is this launch or
// conversation id, then every row of the same launch (a /clear changes the conversation id, and
// the launch id stays).
function participantsOf(all, sessionId) {
  const ids = new Set([sessionId]), matches = row => ids.has(row.session?.id) || ids.has(row.session?.conversationId)
  for (const { state } of all) for (const rs of Object.values(state.rooms)) for (const row of rowsOf(rs)) if (matches(row) && row.session?.id) ids.add(row.session.id)
  const participants = new Set()
  for (const { state } of all) for (const rs of Object.values(state.rooms)) for (const row of rowsOf(rs)) if (matches(row) && row.participant_id) participants.add(row.participant_id)
  return participants
}

// Every name these participants held or still reserve in one project, the current one first.
function namesIn(state, participants) {
  const names = new Map(), add = name => { if (typeof name === 'string' && name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name) }
  const own = [...participants].map(id => state.participants?.[id]).filter(Boolean)
  const joined = id => Object.values(state.rooms).some(rs => Object.values(rs.members ?? {}).some(row => row.participant_id === id && row.joined))
  own.sort((a, b) => Number(joined(b.id)) - Number(joined(a.id)) || Number(Boolean(b.name)) - Number(Boolean(a.name)) || (b.owner_since ?? 0) - (a.owner_since ?? 0))
  for (const row of own) add(row.name)
  for (const row of own) add(row.previous_name)
  for (const rs of Object.values(state.rooms)) for (const row of rowsOf(rs)) if (participants.has(row.participant_id)) add(row.agent)
  for (const [key, entry] of Object.entries(state.nameOwners ?? {})) if (participants.has(entry.participant_id)) add(key)
  return [...names.values()]
}

// { names, current, joined: [{ project, room, name }], open: [{ project, room, id, to, from, ts, message, log }] }
// open is direct mail to any of the session's participants that none of them has read yet (mail
// returned by an inbox and never confirmed is read: delivered), the same answer the members and
// unread tools give. Broadcasts are left out.
export function sessionMail({ root, stateRoot, session }) {
  const { all, damaged } = loaded({ root, stateRoot })
  const participants = participantsOf(all, session)
  // nameOwners keys are lowercase: a spelling seen anywhere else wins.
  const names = new Map(), joined = [], open = []
  const addName = name => { const key = name.toLowerCase(); if (!names.has(key) || names.get(key) === key) names.set(key, name) }
  let current = null
  for (const { project, dir, state, logs } of all) {
    if (![...participants].some(id => state.participants?.[id]) && !Object.values(state.rooms).some(rs => rowsOf(rs).some(row => participants.has(row.participant_id)))) continue
    for (const name of namesIn(state, participants)) addName(name)
    for (const [room, rs] of Object.entries(state.rooms)) {
      for (const row of Object.values(rs.members ?? {})) if (row.joined && participants.has(row.participant_id)) { joined.push({ project, room, name: row.agent }); current ??= row.agent }
      let messages
      try { messages = logs.records(room) } catch { damaged.push({ project, room }); continue }
      for (const message of messages) {
        if (isBroadcast(message.to)) continue
        const sender = senderId(state, message)
        if (participants.has(sender)) continue
        if (!recipientStates(state, rs, message, sender).some(row => participants.has(row.participant_id) && row.read_state === 'unread')) continue
        open.push({ project, room, id: message.id, to: message.to, from: message.from, ts: message.ts, message: message.message, log: path.join(dir, 'rooms', room, 'chat.jsonl') })
      }
    }
  }
  const list = [...names.values()]
  current ??= list[0] ?? null
  if (current) list.sort((a, b) => Number(b === current) - Number(a === current))
  return { names: list, current, joined, open, ...(damaged.length ? { damaged } : {}) }
}

// The names a session holds now, per project: what a handoff record covers. Projects that couldn't
// be read are returned too, so the caller can say a name there may have gone unrecorded.
export function sessionNames({ root, stateRoot, session }) {
  const { all, damaged } = loaded({ root, stateRoot })
  const participants = participantsOf(all, session)
  const held = all.flatMap(({ project, state }) => [...participants].some(id => state.participants?.[id])
    ? [{ project, names: namesIn(state, participants).filter(name => participants.has(state.nameOwners?.[name.toLowerCase()]?.participant_id)), participants: [...participants] }]
    : []).filter(row => row.names.length)
  return { held, damaged }
}

// Who holds a name now, in each project that knows it (or only `project`), following handoffs.
// status: joined (the final holder is joined in a room), remote (joined on another device, in a
// shared room), closed (known, joined nowhere),
// closed_itself (handed off or closed with no successor), unknown (the final name is not in that project).
export function nameOwner({ root, stateRoot, name, project: only }) {
  const { all } = loaded({ root, stateRoot })
  const handoffs = readHandoffs(stateRoot).projects
  return all.filter(({ project }) => !only || project === only).flatMap(({ project, state }) => {
    const lower = value => String(value).toLowerCase()
    const rooms = value => Object.entries(state.rooms).filter(([, rs]) => Object.values(rs.members ?? {}).some(row => row.joined && lower(row.agent) === lower(value))).map(([room]) => room)
    const known = value => Object.hasOwn(state.nameOwners ?? {}, lower(value)) || Object.values(state.rooms).some(rs => rowsOf(rs).some(row => lower(row.agent) === lower(value)))
    // A session on another device holds the name in a shared room (as the hub last said).
    const remote = Object.entries(state.rooms).flatMap(([room, rs]) => Object.values(rs.remote_members ?? {})
      .filter(row => lower(row.alias) === lower(name)).map(row => ({ room, device: row.device_name ?? row.device, joined: row.joined === true })))
    if (remote.length && !known(name)) return [{ project, name, holder: name, status: remote.some(row => row.joined) ? 'remote' : 'closed', rooms: remote.filter(row => row.joined).map(row => row.room),
      devices: [...new Set(remote.map(row => row.device))], chain: [] }]
    const chain = handoffChain(handoffs[project], name, value => rooms(value).length > 0)
    if (!known(name) && !chain.length) return []
    const last = chain.at(-1)
    const holder = last ? last.to : name
    if (!holder) return [{ project, name, holder: null, status: 'closed_itself', chain }]
    // A reserved earlier name points to its owner's current name.
    const entry = state.nameOwners?.[lower(holder)], current = entry ? state.participants?.[entry.participant_id]?.name : null
    const joinedIn = rooms(current ?? holder)
    return [{ project, name, holder, ...(current && lower(current) !== lower(holder) ? { current_name: current } : {}),
      status: joinedIn.length ? 'joined' : known(holder) ? 'closed' : 'unknown', rooms: joinedIn, chain }]
  })
}
