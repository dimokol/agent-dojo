import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { hasModeBits, ownedByMe, WINDOWS, WIN_HELPER, windowsProcessRows } from './platform.mjs'

function presenceUnavailable() {
  return Object.assign(new Error('Agent-chat process presence is unavailable; retry later'), { code: 'CHAT_PRESENCE_UNAVAILABLE' })
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// One ps snapshot covers a reconciliation pass. Invalid/dead PIDs never reach
// ps; chunks keep argv/output bounded for an unusually large membership set.
export function processIdentities(pids, { executor = execFileSync, signal = process.kill, timeoutMs = 1000 } = {}) {
  // A PID exists when the signal check succeeds, or fails with EPERM (another owner). ESRCH means
  // gone; anything else (a PID no process can have) is treated as absent.
  const exists = pid => { try { signal(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }
  const candidates = [...new Set(pids)].filter(pid => Number.isSafeInteger(pid) && pid > 0 && exists(pid))
  const result = new Map()
  if (WINDOWS && executor === execFileSync) {
    let rows
    try { rows = windowsProcessRows(candidates, { timeoutMs }) } catch { throw presenceUnavailable() }
    for (const pid of candidates) {
      const row = rows.get(pid)
      if (row?.mine === true && typeof row.start === 'string') result.set(pid, { pid, start: row.start })
      else if (!row && exists(pid)) throw presenceUnavailable()
    }
    return result
  }
  for (let offset = 0; offset < candidates.length; offset += 256) {
    const batch = candidates.slice(offset, offset + 256)
    let output
    try {
      output = executor('/bin/ps', ['-p', batch.join(','), '-o', 'pid=', '-o', 'uid=', '-o', 'lstart='], {
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
        encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch (error) {
      if (error.status !== 1) throw presenceUnavailable()
      output = error.stdout || ''
    }
    const listed = new Set()
    for (const line of String(output).split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s*$/.exec(line)
      if (!match) continue
      const pid = Number(match[1]); listed.add(pid)
      if (Number(match[2]) === process.getuid() && batch.includes(pid)) result.set(pid, { pid, start: match[3] })
    }
    // ps exits 1 when a PID vanished, but also on failure, and a failed sysctl exits 0 with no rows.
    // ps lists every existing PID of any owner, so one it left out must be gone by now.
    if (batch.some(pid => !listed.has(pid) && exists(pid))) throw presenceUnavailable()
  }
  return result
}

// A server's own start time can't change, so it is looked up once: every native call used to
// spawn ps for it, and a ps that timed out on a busy machine failed the whole call. The shared
// daemon serves each tab through a bridge process, which stands in for the server: its PID is
// adopted while its connection lasts, so its identity is cached the same way.
const ownPids = new Set([process.pid])
const ownIdentities = new Map()
export function adoptProcess(pid) { ownPids.add(pid) }
export function releaseProcess(pid) { if (pid !== process.pid) { ownPids.delete(pid); ownIdentities.delete(pid) } }
const knownOwn = pid => ownPids.has(pid) ? ownIdentities.get(pid) ?? null : null
const rememberOwn = (pid, identity) => { if (ownPids.has(pid) && identity) ownIdentities.set(pid, identity) }
export function processIdentity(pid) {
  const known = knownOwn(pid)
  if (known) return known
  const identity = processIdentities([pid]).get(pid) ?? null
  rememberOwn(pid, identity)
  return identity
}

export function isProcessLive(identity) {
  return !!identity && typeof identity.start === 'string' &&
    processIdentity(identity.pid)?.start === identity.start
}

// comm excludes CLI arguments, which can contain private prompt or MCP data. null is a definite
// answer (gone, another user's, an impossible PID); a ps that failed, timed out or listed nothing
// throws, so a busy machine never reads as "not a native session".
function processCommand(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try { process.kill(pid, 0) } catch (error) { if (error.code !== 'EPERM') return null }
  // Windows: the full image path, which is what the install check needs (there is no lsof step).
  if (WINDOWS) {
    let row
    try { row = windowsProcessRows([pid], { timeoutMs: 1000 }).get(pid) } catch { throw presenceUnavailable() }
    if (!row) { try { process.kill(pid, 0) } catch (error) { if (error.code !== 'EPERM') return null } throw presenceUnavailable() }
    if (row.mine !== true) return null
    if (typeof row.image !== 'string') throw presenceUnavailable()
    return row.image
  }
  let output
  try {
    output = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'uid=', '-o', 'comm='], {
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      encoding: 'utf8', timeout: 1000, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch (error) {
    // Exit 1 with no row: ps found no such PID, which is proof only once the PID is gone.
    if (error.status !== 1 || String(error.stdout ?? '').trim()) throw presenceUnavailable()
    output = ''
  }
  if (!output) {
    try { process.kill(pid, 0) } catch (error) { if (error.code !== 'EPERM') return null }
    throw presenceUnavailable()
  }
  const match = /^(\d+)\s+([^\n\0]+)$/.exec(output)
  return match && Number(match[1]) === process.getuid() ? match[2] : null
}

// On macOS comm can be shortened to a title. The first txt mapping identifies
// the executable without reading argv or accepting a caller-chosen process name.
// macOS keeps lsof in /usr/sbin, most Linux distributions in /usr/bin.
const LSOF = ['/usr/sbin/lsof', '/usr/bin/lsof']
export const lsofBinary = (candidates = LSOF) => WINDOWS && candidates === LSOF ? (fs.existsSync(WIN_HELPER) ? WIN_HELPER : undefined)
  : candidates.find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true } catch { return false } })
export function processExecutable(pid, { timeoutMs = 1000, candidates = LSOF } = {}) {
  if (WINDOWS && candidates === LSOF) {
    try { const row = windowsProcessRows([pid], { timeoutMs }).get(pid); return row?.mine === true && typeof row.image === 'string' ? row.image : null }
    catch { return null }
  }
  const lsof = lsofBinary(candidates)
  if (!lsof) return null
  try {
    const output = execFileSync(lsof, ['-a', '-p', String(pid), '-d', 'txt', '-F', 'pn'], {
      encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    })
    const lines = output.split('\n')
    if (lines[0] !== `p${pid}`) return null
    return lines.find(line => line.startsWith('n'))?.slice(1) ?? null
  } catch { return null }
}

// The version a running Claude was started with, read from its mapped
// executable in the versions directory. The alias path follows updates, so it
// says nothing about a tab started earlier and never counts.
// Where a Codex CLI is looked for, in order: the standalone installer, then Homebrew and
// /usr/local. A fixed list, never a path from an MCP message or a session registration.
// resolve: the binary a link points at now, rather than the link, which follows updates.
export function codexBinary(home = os.homedir(), { resolve = true } = {}) {
  const candidates = [path.join(home, '.local', 'bin', 'codex'), '/opt/homebrew/bin/codex', '/usr/local/bin/codex']
  for (const candidate of candidates) { try { const real = fs.realpathSync(candidate); return resolve ? real : candidate } catch {} }
  return candidates[0]
}
// Where a version's executable sits in the native install, or null. Two layouts:
//   versions/<x.y.z>, the executable itself (every version before 2.1.347), and
//   versions/bundles/<x.y.z>@<hex>.<hex>/claude.app/Contents/MacOS/claude (2.1.347 on macOS,
//   where versions/<x.y.z> became a link to it).
// folders lists every folder between versions and the file, for the owner and mode checks.
const VERSION_NAME = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/
const BUNDLE_NAME = /^(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)@[0-9a-f]+\.[0-9a-f]+$/
const BUNDLE_TAIL = ['claude.app', 'Contents', 'MacOS', 'claude']
export function claudeInstallPath(file, home = os.homedir()) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0') || path.normalize(file) !== file) return null
  const versions = path.join(home, '.local/share/claude/versions')
  if (path.dirname(file) === versions) return VERSION_NAME.test(path.basename(file)) ? { version: path.basename(file), folders: [] } : null
  const bundles = path.join(versions, 'bundles')
  const parts = path.relative(bundles, file).split(path.sep)
  const match = parts.length === 5 && BUNDLE_TAIL.every((part, index) => parts[index + 1] === part) && BUNDLE_NAME.exec(parts[0])
  if (!match) return null
  const folders = [bundles]
  for (const part of parts.slice(0, 4)) folders.push(path.join(folders.at(-1), part))
  return { version: match[1], folders }
}

export function runningClaudeVersion(executable, home = os.homedir()) {
  const version = claudeInstallPath(executable, home)?.version
  // A prerelease build reads as unknown: session records, verification and the version gate all
  // take plain x.y.z only, and with the check off an unknown version still wakes.
  return /^\d+\.\d+\.\d+$/.test(version ?? '') ? version : undefined
}

export function trustedClaudeCommand(command, home = os.homedir()) {
  if (typeof command !== 'string' || !path.isAbsolute(command) || command.includes('\0') || path.normalize(command) !== command) return false
  if (WINDOWS) return trustedWindowsClaude(command, home)
  const installation = path.join(home, '.local/share/claude')
  const versions = path.join(installation, 'versions')
  const alias = path.join(home, '.local/bin/claude')
  if (command !== alias && !claudeInstallPath(command, home)) return false
  try {
    const canonical = fs.realpathSync(command)
    const install = claudeInstallPath(canonical, home)
    if (!install) return false
    for (const directory of [installation, versions, ...install.folders]) {
      const stat = fs.lstatSync(directory)
      if (!stat.isDirectory() || !ownedByMe(stat) || hasModeBits(stat, 0o022)) return false
    }
    const stat = fs.lstatSync(canonical)
    return stat.isFile() && ownedByMe(stat) && !hasModeBits(stat, 0o022) && !!hasModeBits(stat, 0o111)
  } catch { return false }
}

// Windows native install: %USERPROFILE%\.local\bin\claude.exe is a full copy of the newest
// version (not a link), versions\<x.y.z> are the binaries themselves, and an update renames a
// running claude.exe to claude.exe.old.<ms>.<pid> in place (relay 039). Windows reports no owner
// or mode bits through Node; the user profile's ACL keeps these folders private.
export function trustedWindowsClaude(command, home = os.homedir()) {
  const bin = path.join(home, '.local', 'bin'), versions = path.join(home, '.local', 'share', 'claude', 'versions')
  const name = path.basename(command), folder = path.dirname(command)
  const ok = (folder.toLowerCase() === bin.toLowerCase() && /^claude\.exe(?:\.old\.\d+\.\d+)?$/i.test(name)) ||
    (folder.toLowerCase() === versions.toLowerCase() && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(name))
  if (!ok) return false
  try { const stat = fs.lstatSync(command); return stat.isFile() && !stat.isSymbolicLink() } catch { return false }
}

function profile(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) return null
  try {
    const canonical = fs.realpathSync(value)
    const stat = fs.statSync(canonical)
    return stat.isDirectory() && ownedByMe(stat) && !hasModeBits(stat, 0o022) ? canonical : null
  } catch { return null }
}

// The Codex profile a Codex server belongs to, or null when that folder fails its check.
export function codexProfileHome(env = process.env) {
  return profile(env.AGENT_CHAT_CODEX_HOME || env.CODEX_HOME || path.join(os.homedir(), '.codex'))
}

// This returns private runtime facts. MCP responses must never expose these fields.
export function inferNativeSession(meta, env = process.env, { pid = process.pid, ppid = process.ppid, getCommand = processCommand, getExecutable = processExecutable, expectedPredicate = trustedClaudeCommand, hasLsof = () => !!lsofBinary() } = {}) {
  let turn = meta?.['x-codex-turn-metadata']
  if (turn !== undefined) {
    if (typeof turn === 'string') {
      try { turn = JSON.parse(turn) } catch { return null }
    }
    if (!turn || typeof turn !== 'object' || Array.isArray(turn) || !UUID.test(turn.thread_id ?? '')) return null
    const profileHome = codexProfileHome(env)
    const server = processIdentity(pid)
    if (!profileHome || !server) return null
    return { id: turn.thread_id, runtime: 'codex', profileHome, serverPid: server.pid, serverStart: server.start }
  }
  if (!UUID.test(env.CLAUDE_CODE_SESSION_ID ?? '') || !env.CLAUDE_CODE_MESSAGING_SOCKET) return null
  const profileHome = profile(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'))
  const known = knownOwn(pid)
  const identities = processIdentities(known ? [ppid] : [pid, ppid])
  const parent = identities.get(ppid)
  const server = known ?? identities.get(pid)
  if (!known) rememberOwn(pid, server)
  const socketPath = env.CLAUDE_CODE_MESSAGING_SOCKET
  let isClaudeParent = false, executable, unknown = false
  try {
    const command = parent && getCommand(ppid)
    executable = command === 'claude' ? getExecutable(ppid) : command
    // An lsof that failed or timed out under load proves nothing about the install; with no lsof
    // at all the install can't be checked, so the session counts as not native.
    unknown = command === 'claude' && executable === null && hasLsof()
    isClaudeParent = !!parent && expectedPredicate(executable) === true
  } catch (error) {
    // A process check that could not run is unknown: the caller is told to retry, not that the
    // session isn't native.
    if (error?.code === 'CHAT_PRESENCE_UNAVAILABLE') throw error
    return null
  }
  if (unknown) throw new Error('Native Claude session check timed out; retry')
  if (!profileHome || !parent || !server || !isClaudeParent || typeof socketPath !== 'string' || !path.isAbsolute(socketPath) || socketPath.includes('\0')) return null
  const claudeVersion = runningClaudeVersion(executable)
  return {
    id: env.CLAUDE_CODE_SESSION_ID, runtime: 'claude', profileHome,
    endpoint: socketPath, clientPid: parent.pid, clientStart: parent.start,
    serverPid: server.pid, serverStart: server.start, ...(claudeVersion ? { claudeVersion } : {}),
  }
}
