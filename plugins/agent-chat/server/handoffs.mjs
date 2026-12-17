import path from 'node:path'
import { ensureDirectory, readJson, atomicJson, locked, identifier } from './store-files.mjs'

// A name whose session handed off (to a successor under another name) or closed itself for good.
// On 2026-11-30 a lane posted to tire-v2-task15 after that tab had handed off; the mail was held for
// a name nobody would use again and sat unread for days. Post refuses such a name and points to the
// successor. The record is written from outside the tab (chat-cli.mjs handoff, run by the handoff
// and close-self scripts) and keyed by project, since rooms and names are per project.
// One file for the machine: { version: 1, projects: { <project>: { <lowercase name>: record } } },
// record = { name, to, at, kind: 'handoff' | 'closed', by: [participant ids] }.
export const handoffsFile = stateRoot => path.join(stateRoot, 'handoffs.json')
const lockOf = stateRoot => { const dir = path.join(stateRoot, 'locks'); ensureDirectory(dir); return path.join(dir, 'handoffs') }
const empty = () => ({ version: 1, projects: {} })
const valid = data => data && data.version === 1 && data.projects && typeof data.projects === 'object' && !Array.isArray(data.projects)

// Read-only, and never throws: an unreadable file refuses nothing.
export function readHandoffs(stateRoot) {
  try { const data = readJson(handoffsFile(stateRoot), null); return valid(data) ? data : empty() } catch { return empty() }
}
function update(stateRoot, change) {
  return locked(lockOf(stateRoot), () => {
    let data
    try { data = readJson(handoffsFile(stateRoot), null) } catch { data = null }
    if (!valid(data)) data = empty()
    const result = change(data)
    for (const [project, names] of Object.entries(data.projects)) if (!Object.keys(names).length) delete data.projects[project]
    atomicJson(handoffsFile(stateRoot), data)
    return result
  })
}
export function recordHandoffs(stateRoot, entries, at = new Date().toISOString()) {
  for (const entry of entries) { identifier(entry.project, 'project'); identifier(entry.name, 'name'); if (entry.to !== null) identifier(entry.to, 'to') }
  if (!entries.length) return []
  return update(stateRoot, data => entries.map(({ project, name, to, by }) => {
    const record = { name, to, at, kind: to ? 'handoff' : 'closed', by: [...new Set(by)] }
    ;(data.projects[project] ??= {})[name.toLowerCase()] = record
    return { project, ...record }
  }))
}
// A join under the name again ends its record. `participant`: only a record this participant did
// not write (its own still-open tab rejoining keeps it; store.join leaves it out otherwise).
export function clearHandoffs(stateRoot, project, names, participant) {
  // Checked without the lock first (most joins have nothing to clear), then again under it.
  const wanted = records => names.map(name => String(name).toLowerCase()).filter(name => records && typeof records === 'object' && Object.hasOwn(records, name) &&
    !(participant && Array.isArray(records[name]?.by) && records[name].by.includes(participant)))
  try {
    if (!wanted(readHandoffs(stateRoot).projects[project]).length) return
    update(stateRoot, data => { for (const name of wanted(data.projects[project])) delete data.projects[project][name] })
  } catch { /* A stale record is void once the name is held again. */ }
}
// Records from `name` on, following each successor, until a name with no record or a record that
// no longer applies (live(name, record) says the name is held again). Each step: { name, to, at, kind }.
// Names handed to each other (A to B, then B to A before anyone joined) have no successor to point
// to, so a cycle is no record at all and mail is held as before.
export function handoffChain(records, name, live = () => false) {
  const chain = [], seen = new Set()
  let current = String(name)
  const name_ = /^[A-Za-z0-9._-]{1,64}$/
  while (records && Object.hasOwn(records, current.toLowerCase()) && !live(current, records[current.toLowerCase()])) {
    if (seen.has(current.toLowerCase())) return []
    seen.add(current.toLowerCase())
    const { name: recorded, to, at, kind } = records[current.toLowerCase()]
    // A record this release could not have written is no record.
    if (!name_.test(String(recorded)) || (to !== null && !name_.test(String(to))) || !/^\d{4}-\d{2}-\d{2}T/.test(String(at))) break
    chain.push({ name: recorded, to, at, kind })
    if (!to) break
    current = to
  }
  return chain
}
// The refusal for post: null when the name has no record that applies.
export function handoffRefusal(chain) {
  if (!chain.length) return null
  const [first] = chain, last = chain.at(-1), date = String(first.at).slice(0, 10)
  if (!last.to) return chain.length === 1 ? `${first.name} closed itself on ${date} with no successor. Nothing was sent.`
    : `${first.name} handed off to ${last.name} on ${date}, which closed itself with no successor. Nothing was sent.`
  return `${first.name} handed off to ${last.to} on ${date}; post to ${last.to}. Nothing was sent.`
}
