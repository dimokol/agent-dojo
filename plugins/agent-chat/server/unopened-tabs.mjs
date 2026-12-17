// Tabs Terminal Resume restored after a VS Code relaunch whose agent has not started yet: the tab
// is a plain shell holding the session id, and the session resumes the first time the tab is
// opened. Their Claude or Codex process is gone, so presence alone reads them as closed.
//
// Terminal Resume keeps one file per VS Code window in its own state folder:
//   macOS   ~/Library/Application Support/terminal-resume/unopened/<pid>.json
//   Windows %USERPROFILE%\AppData\Local\terminal-resume\unopened\<pid>.json
// { "version": 1, "pid": <extension host pid>, "tabs": [{ "kind": "claude"|"codex", "sessionId": "<uuid>" }] }
// A tab leaves the list when its agent starts or the tab closes; the window deletes its file when
// it shuts down. A file whose pid is gone (a crash) is ignored here and pruned by Terminal Resume.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_BYTES = 256 * 1024
const MAX_FILES = 64
const MAX_NAMES = 4096
// A request Terminal Resume hasn't claimed in this long is stale (an old build, or no window holds
// the tab any more): new mail replaces it. Terminal Resume deletes unclaimed ones after 10 minutes.
const STALE_REQUEST_MS = 10 * 60 * 1000

// Terminal Resume's state folder; unopened/ and resume-requests/ sit in it.
const paths = platform => platform === 'win32' ? path.win32 : path.posix
export function terminalResumeDir(home = os.homedir(), platform = process.platform) {
  const { join } = paths(platform)
  return platform === 'win32' ? join(home, 'AppData', 'Local', 'terminal-resume')
    : platform === 'darwin' ? join(home, 'Library', 'Application Support', 'terminal-resume')
    : join(process.env.XDG_STATE_HOME || join(home, '.local', 'state'), 'terminal-resume')
}
export const unopenedDir = (home, platform = process.platform) => paths(platform).join(terminalResumeDir(home, platform), 'unopened')
export const resumeRequestsDir = (home, platform = process.platform) => paths(platform).join(terminalResumeDir(home, platform), 'resume-requests')

// What a sender reads when mail waits for such a tab, and when direct mail asked for it to resume.
export const unopenedDetail = 'Its tab came back after VS Code restarted but is not opened yet; the session resumes when the tab is opened, and the mail waits until then.'
export const unopenedRequestedDetail = 'Its tab came back after VS Code restarted but is not opened yet. Terminal Resume was asked to resume it (one tab at a time, when the machine has room); the mail rings once it is up.'

const pidExists = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

// Session ids (lowercase) with an unopened tab in a live VS Code window, keyed by runtime.
// Anything unreadable counts as no tab: the lane then reads closed, as it did before.
export function readUnopened({ dir = unopenedDir(), exists = pidExists } = {}) {
  const found = { claude: new Set(), codex: new Set() }
  let names
  try { names = fs.readdirSync(dir).slice(0, MAX_NAMES).filter(name => /^\d+\.json$/.test(name)) } catch { return found }
  // Dead windows' files are skipped before the cap, so a pile of them can't hide a live one.
  let parsed = 0
  for (const name of names) {
    if (parsed >= MAX_FILES) break
    if (!exists(Number(name.slice(0, -5)))) continue
    parsed++
    try {
      const file = path.join(dir, name)
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.size > MAX_BYTES) continue
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (data?.version !== 1 || !Number.isSafeInteger(data.pid) || data.pid <= 0 || `${data.pid}.json` !== name || !Array.isArray(data.tabs)) continue
      if (!exists(data.pid)) continue
      for (const tab of data.tabs) if (found[tab?.kind] && UUID.test(tab.sessionId ?? '')) found[tab.kind].add(tab.sessionId.toLowerCase())
    } catch {}
  }
  return found
}

// The id Terminal Resume saves for a member's session: a Claude conversation, a Codex thread.
export function sessionKey(session) {
  if (session?.runtime === 'claude') return (session.conversationId ?? session.id)?.toLowerCase() ?? null
  if (session?.runtime === 'codex') return session.id?.toLowerCase() ?? null
  return null
}

// One read of the folder, as a predicate over a member's session. Take a fresh one per query:
// the files change as tabs open.
export function unopenedSnapshot(options) {
  const found = readUnopened(options)
  return session => { const key = sessionKey(session); return !!key && found[session.runtime].has(key) }
}

// Wake on mail: direct mail to an unopened lane asks Terminal Resume to resume that one tab.
// One file per session in resume-requests/, created only if absent, so repeated mail adds nothing
// while a request waits. Terminal Resume claims it by renaming it, resumes the tab through its
// paced queue, and deletes it; a request no window claims expires there. Returns 'requested',
// 'waiting' (a request is already there) or 'unavailable' (no folder, or the write failed).
export function requestResume(session, { dir = resumeRequestsDir(), now = Date.now } = {}) {
  const key = sessionKey(session)
  if (!key || !UUID.test(key)) return 'unavailable'
  const file = path.join(dir, `${key}.json`)
  const temp = path.join(dir, `.${key}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`)
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(temp, JSON.stringify({ version: 1, kind: session.runtime, sessionId: key, requestedAt: new Date(now()).toISOString() }), { mode: 0o600 })
    try { fs.linkSync(temp, file); return 'requested' }
    catch (error) { if (error.code !== 'EEXIST') return 'unavailable' }
    // One is already there. Fresh: it is waiting. Stale or unreadable: replace it in one rename.
    let requestedAt = NaN
    try { requestedAt = Date.parse(JSON.parse(fs.readFileSync(file, 'utf8')).requestedAt) } catch {}
    if (Number.isFinite(requestedAt) && now() - requestedAt <= STALE_REQUEST_MS) return 'waiting'
    fs.renameSync(temp, file)
    return 'requested'
  } catch { return 'unavailable' }
  finally { try { fs.unlinkSync(temp) } catch {} }
}
