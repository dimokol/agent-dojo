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

export function unopenedDir(home = os.homedir(), platform = process.platform) {
  return platform === 'win32' ? path.join(home, 'AppData', 'Local', 'terminal-resume', 'unopened')
    : platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'terminal-resume', 'unopened')
    : path.join(process.env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'terminal-resume', 'unopened')
}

// What a sender reads when mail waits for such a tab.
export const unopenedDetail = 'Its tab came back after VS Code restarted but is not opened yet; the session resumes when the tab is opened, and the mail waits until then.'

const pidExists = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

// Session ids (lowercase) with an unopened tab in a live VS Code window, keyed by runtime.
// Anything unreadable counts as no tab: the lane then reads closed, as it did before.
export function readUnopened({ dir = unopenedDir(), exists = pidExists } = {}) {
  const found = { claude: new Set(), codex: new Set() }
  let names
  try { names = fs.readdirSync(dir).filter(name => /^\d+\.json$/.test(name)).slice(0, MAX_FILES) } catch { return found }
  for (const name of names) {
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
