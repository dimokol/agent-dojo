import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'

// strict: a git that could not answer (timed out, killed, or failed to start on a busy machine:
// EAGAIN, EMFILE, ENOMEM) throws instead of falling back to the directory itself, which for a
// worktree or subdirectory is the wrong root. Presence checks use it; a wrong root there would read
// a live tab as closed. git's own answer (not a repository) and no git at all keep the folder.
// The shared daemon runs with the PATH of the tab that started it. On Windows git may be missing
// from it, which would scope every tab by its folder with no error, so the standard Git for Windows
// folders are tried after PATH. Claude Code on Windows needs Git for Windows, so one is there.
export function gitCommand({ windows = process.platform === 'win32', env = process.env, exists = fs.existsSync } = {}) {
  if (!windows) return 'git'
  for (const dir of String(env.PATH ?? env.Path ?? '').split(';')) if (dir && exists(path.win32.join(dir, 'git.exe'))) return 'git'
  const drive = env.SystemDrive || 'C:'
  const candidates = [path.win32.join(`${drive}\\`, 'Program Files', 'Git', 'cmd', 'git.exe'),
    ...(env.LOCALAPPDATA ? [path.win32.join(env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe')] : [])]
  return candidates.find(file => exists(file)) ?? 'git'
}
let git
const gitBinary = () => git ??= gitCommand()
const GIT_ARGS = start => ['-C', start, 'rev-parse', '--path-format=absolute', '--git-common-dir']
function fromCommon(start, common) {
  try { if (path.basename(common) === '.git') return fs.realpathSync(path.dirname(common)) } catch {}
  return fs.realpathSync(start)
}
function failed(start, error, strict, answered) {
  if (strict && !answered && error.code !== 'ENOENT') throw new Error('Project scope unavailable')
  return fs.realpathSync(start)
}
export function projectRoot(start, { strict = false, timeoutMs = 3000 } = {}) {
  let common
  try {
    common = execFileSync(gitBinary(), GIT_ARGS(start),
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs }).trim()
  } catch (error) {
    return failed(start, error, strict, Number.isInteger(error.status) && !error.signal && !error.killed)
  }
  return fromCommon(start, common)
}
// Runs a short command and reads all of its output. code is null when it couldn't start (then error
// says why) or overran timeoutMs and was ended. Not execFile's timeout: when the daemon is blocked
// past the deadline (a mass tab restart), that timeout destroys the output before it sees the exit,
// then reports a clean exit with no output.
export function runOutput(file, args, { timeoutMs = 2000, ...options } = {}) {
  return new Promise(resolve => {
    const out = { code: null, stdout: '', stderr: '' }
    let child
    try { child = spawn(file, args, { windowsHide: true, ...options, stdio: ['ignore', 'pipe', 'pipe'] }) } catch (error) { return resolve({ ...out, error }) }
    // The kill ends only this process. A child it started can keep the output open for as long as it
    // likes, so half a second later the wait ends too.
    let timer = setTimeout(() => {
      child.kill()
      timer = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); resolve({ ...out, code: null }) }, 500)
    }, timeoutMs)
    // First: a spawn that fails for want of file descriptors leaves no streams and reports here later.
    child.on('error', error => { clearTimeout(timer); resolve({ ...out, code: null, error }) })
    for (const name of ['stdout', 'stderr']) { child[name]?.setEncoding('utf8'); child[name]?.on('data', chunk => { out[name] += chunk }) }
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ ...out, code: signal ? null : code }) })
  })
}
// The same answer without blocking: the shared daemon opens many tabs' connections in one thread,
// and a git that takes seconds on a busy machine must not hold up the others.
export async function projectRootAsync(start, { strict = false, timeoutMs = 3000, run = runOutput } = {}) {
  const { code, stdout, error } = await run(gitBinary(), GIT_ARGS(start), { timeoutMs })
  return code === 0 ? fromCommon(start, stdout.trim()) : failed(start, error ?? {}, strict, code !== null)
}
// The daemon's lookup. A mass tab restore opens many tabs in a few folders at once, and one git per
// tab on a loaded machine made each of them slow enough to time out. Tabs in one folder share the
// git that is running, and its answer serves the folder for SCOPE_MS. Only answers are kept: a git
// that didn't answer is asked again by the next tab.
const SCOPE_MS = 60_000
const scopes = new Map(), asking = new Map()
export function sharedProjectRoot(start, { now = Date.now, ...options } = {}) {
  const known = scopes.get(start)
  if (known && now() - known.at < SCOPE_MS) return Promise.resolve(known.root)
  if (asking.has(start)) return asking.get(start)
  const answer = projectRootAsync(start, options)
    .then(root => { scopes.set(start, { root, at: now() }); return root })
    .finally(() => asking.delete(start))
  asking.set(start, answer)
  return answer
}
// For tests.
export function forgetSharedProjectRoots() { scopes.clear(); asking.clear() }
