// Which tab rings a room when its log changes.
//
// Each tab of the shared daemon used to watch the logs for itself, so one post made every tab go
// through the whole room (2026-12-23: 12 tabs, 12 s of CPU per post). Tabs with the same key (one
// project, the same delivery settings) share a group: one watcher, and one pass per change, run by
// any open tab. A server on its own is a group of one.
import fs from 'node:fs'
import path from 'node:path'

const groups = new Map()

// tab: { store, versions, pass }. pass(room) does one delivery pass and answers true when mail was
// held for a passing reason; the next tab then tries it once more, as every tab used to.
// versions: also watch the verification folder, whose changes can let held Claude mail ring.
export function joinRoomWatch(key, tab) {
  let group = groups.get(key)
  if (!group) {
    group = createGroup(() => { if (groups.get(key) === group) groups.delete(key) })
    if (key !== undefined) groups.set(key, group)
  }
  return group.join(tab)
}

function createGroup(onEmpty) {
  const tabs = new Set(), rooms = new Map()
  let logs, versions

  // Changes that come together make one pass. A pass still waiting for a slow recipient doesn't hold
  // back the next one: claims keep two passes from ringing the same mail. Mail that slow pass gives
  // back was claimed when the later ones looked, so one more pass follows it.
  const schedule = room => {
    if (!tabs.size) return
    const entry = rooms.get(room) ?? { queued: false, running: 0, late: false }
    rooms.set(room, entry)
    if (entry.running) entry.late = true
    if (entry.queued) return
    entry.queued = true
    setImmediate(run, room, entry)
  }
  const run = async (room, entry) => {
    entry.queued = false
    if (!entry.running++) entry.late = false
    // The tabs open now, not those open when the change came: a tab that closed is never asked.
    for (const tab of [...tabs].slice(0, 2)) {
      try { if (!await tab.pass(room)) break } catch { /* Durable inbox remains readable. */ }
    }
    if (--entry.running || entry.queued) return
    rooms.delete(room)
    if (entry.late) schedule(room)
  }

  // There is no interval, no quiet-time log scan, and no inference on an idle room.
  const watchLogs = store => {
    // A project without a folder yet has no room to watch; the first call that creates one arms it.
    if (logs || !tabs.size || !store.materialized) return
    const watcher = logs = fs.watch(store.roomsDir, { recursive: true }, (_event, filename) => {
      if (filename && path.basename(String(filename)) === 'chat.jsonl') schedule(String(filename).split(path.sep)[0])
    })
    // Explicit post and join dispatch remain available, and the next call of any tab watches again.
    watcher.on('error', () => { watcher.close(); if (logs === watcher) logs = undefined })
  }
  const watchVersions = store => {
    if (versions) return
    try {
      const directory = path.join(store.stateRoot, 'verification')
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      versions = fs.watch(directory, () => {
        try { for (const member of store.memberships()) if (member.joined && member.session.runtime === 'claude') schedule(member.room) } catch {}
      })
      versions.on('error', () => {})
    } catch {}
  }

  const leave = tab => {
    if (!tabs.delete(tab) || tabs.size) return
    logs?.close(); versions?.close(); logs = versions = undefined
    onEmpty()
  }
  const join = tab => {
    tabs.add(tab)
    try { watchLogs(tab.store) } catch (error) { leave(tab); throw error }
    if (tab.versions) watchVersions(tab.store)
    return {
      schedule,
      // A post's own dispatch held mail for a passing reason: another tab tries it, if there is one.
      retry(room) { if (tabs.size > 1) schedule(room) },
      watch() { if (tabs.has(tab)) watchLogs(tab.store) },
      leave() { leave(tab) },
    }
  }
  return { join }
}
