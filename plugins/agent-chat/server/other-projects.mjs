import fs from 'node:fs'
import path from 'node:path'
import { projectStateKey, readJson } from './store-files.mjs'

// Rooms are per project. On 2026-11-30 a worker in one repository joined pc-desk, which only
// existed in another, so the join made a new empty room there and its mail to that room's
// members was held forever as "not_in_room". These read-only lookups let join and post say
// where a room or a name really lives. They read other projects' room.json and state.json and
// never their messages, and anything unreadable is skipped: a hint must never fail a call.
// Every project under the chat root but `current` (none left out when it is unset). A folder whose
// project.json exists but can't be read goes into `damaged`, for callers that must not report
// "nothing there" for it (session-mail.mjs); the hints here skip it.
export function projects({ root, stateRoot, current, damaged = [] }) {
  let names
  try { names = fs.readdirSync(root, { withFileTypes: true }) } catch { return [] }
  return names.filter(entry => entry.isDirectory() && entry.name !== current).flatMap(entry => {
    const dir = path.join(root, entry.name)
    try {
      const meta = readJson(path.join(dir, 'project.json'), null)
      if (meta === null) return []
      const owner = meta?.project_root
      if (typeof owner !== 'string') { damaged.push({ project: entry.name }); return [] }
      // raw: the same read that throws when the state can't be read (null when there is none).
      const stateFile = path.join(stateRoot, 'projects', projectStateKey(root, owner), 'state.json')
      const raw = () => readJson(stateFile, null)
      const state = () => { try { return raw() } catch { return null } }
      return [{ project: entry.name, dir, projectRoot: owner, stateFile, state, raw }]
    } catch { damaged.push({ project: entry.name }); return [] }
  })
}

const lower = value => String(value).toLowerCase()
const joinedCount = rs => Object.values(rs?.members ?? {}).filter(row => row.joined).length +
  Object.values(rs?.remote_members ?? {}).filter(row => row.joined).length

// Other projects with a room of this name (any case), each with how many members are joined now.
export function roomElsewhere({ root, stateRoot, current, room }) {
  return projects({ root, stateRoot, current }).flatMap(({ project, dir, state }) => {
    let names
    try { names = fs.readdirSync(path.join(dir, 'rooms')) } catch { return [] }
    const match = names.find(name => lower(name) === lower(room))
    if (!match) return []
    try { if (!readJson(path.join(dir, 'rooms', match, 'room.json'), null)) return [] } catch { return [] }
    return [{ project, room: match, members: joinedCount(state()?.rooms?.[match]) }]
  })
}

// Rooms in other projects where this name is a member, joined first. Local rows and rows for
// sessions on other devices (shared rooms) both count.
export function nameElsewhere({ root, stateRoot, current, name }) {
  const wanted = lower(name)
  const rows = projects({ root, stateRoot, current }).flatMap(({ project, state }) =>
    Object.entries(state()?.rooms ?? {}).flatMap(([room, rs]) => {
      const local = Object.values(rs.members ?? {}).filter(row => lower(row.agent) === wanted)
      const remote = Object.values(rs.remote_members ?? {}).filter(row => lower(row.alias) === wanted)
      const all = [...local, ...remote]
      // local: joined by a session on this machine, not only by one on another device.
      return all.length ? [{ project, room, joined: all.some(row => row.joined), local: local.some(row => row.joined) }] : []
    }))
  return rows.sort((a, b) => Number(b.joined) - Number(a.joined))
}

// The repository folder of another project, from its project.json; null when unreadable.
export function projectRootOf({ root, project }) {
  try {
    const owner = readJson(path.join(root, project, 'project.json'), null)?.project_root
    return typeof owner === 'string' ? owner : null
  } catch { return null }
}
