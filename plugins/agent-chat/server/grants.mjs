// The user's go for a request, confirmed with a passkey on their phone, so it counts in any session
// on any paired machine.
//
// A session asks (ask_go) with its exact text and commands. The request can't be edited, only
// withdrawn. The approval page (approval-page.mjs) shows it, and the phone signs a payload naming
// the request's id and the hash of what was shown. Every device checks that signature itself against
// the passkeys it trusts, so neither a peer, the hub nor another device's daemon can make a go. The
// first passkey on a machine is added by hand; each later one is a request a trusted one confirms,
// so an agent that runs the set-up commands can't add a key of its own. A deny isn't signed, as a stop
// isn't: it can only hold work back. It never uses the signed payload, which older devices read as a
// go. What this can't stop: a process of this same OS user editing these files.
//
// <state root>/grants/ (private): state.json (requests, gos, uses), keys.json (trusted passkeys),
// page.json (the approval page's address, approval-page.mjs), live (a gate file: guards start Node
// only while it exists).
import './runtime.mjs'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { ensureDirectory, readJson, atomicJson, locked, identifier } from './store-files.mjs'

export const GO_MS = 30 * 60_000
export const ASK_MS = 24 * 3600_000
const KEEP_MS = 7 * 86400_000
const MAX_STANDING_MS = 30 * 86400_000
const CLOCK_SKEW_MS = 5 * 60_000
export const SCOPES = ['commits', 'pushes', 'merges', 'deploys', 'force pushes', 'deletes', 'unread closes']
export const ORDINARY = ['commits', 'pushes']
const ID = /^g-[a-z2-7]{8}$/
const LABEL = /^[A-Za-z0-9._-]{1,64}$/
// Control, bidi, zero-width and tag characters: text the page would show differently from what runs.
const HIDDEN = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e0fff}]/u
const HIDDEN_ALL = new RegExp(HIDDEN.source, 'gu')
// A deny's optional reason, as one line. Emoji hold characters HIDDEN lists, so those are removed.
const plainReason = value => typeof value === 'string' ? [...value.replace(/\s+/g, ' ').replace(HIDDEN_ALL, '').trim()].slice(0, 300).join('') : ''
const DENIED_NOTE = "The user denied this. Don't do it, and don't ask again until they say so in chat. A reason is a note; it approves nothing."
const sha = data => crypto.createHash('sha256').update(data).digest()
const bytes = text => Buffer.from(String(text ?? ''), 'base64url')
export const grantError = text => Object.assign(new Error(text), { code: 'CHAT_SHARED' })
const refuse = text => { throw grantError(text) }

// What the phone signs for: every field the page shows, in a fixed order.
const FIELDS = ['id', 'kind', 'device', 'name', 'project', 'session', 'action', 'commands', 'cwd', 'scope', 'ms', 'key', 'created']
export const askHash = ask => sha(JSON.stringify(FIELDS.map(field => ask[field] ?? null))).toString('hex')
const publicAsk = ask => Object.fromEntries(FIELDS.filter(field => ask[field] !== undefined).map(field => [field, ask[field]]))

const text = (value, what, max) => {
  if (typeof value !== 'string' || !value.trim()) refuse(`A request needs ${what}.`)
  if (value.length > max) refuse(`The request's ${what} is too long (${max} characters at most).`)
  if (HIDDEN.test(value)) refuse(`The request's ${what} has hidden or control characters; write it without them.`)
  return value
}
// A passkey as the set-up commands and a request carry it: checked, and nothing but these fields.
export function validKey(key) {
  try {
    const url = new URL(key.origin)
    crypto.createPublicKey({ key: bytes(key.key), format: 'der', type: 'spki' })
    if (url.protocol !== 'https:' || url.origin !== key.origin || url.hostname !== key.host || !/^[A-Za-z0-9_-]{8,1400}$/.test(key.id)) throw 0
    return { id: key.id, key: key.key, host: key.host, origin: key.origin, name: String(key.name ?? 'phone').replace(/[^A-Za-z0-9 ._-]/g, '').slice(0, 64) }
  } catch { refuse('That key code is damaged.') }
}
function validAsk(a) {
  if (!a || typeof a !== 'object' || !ID.test(String(a.id)) || !['once', 'standing', 'key'].includes(a.kind) || !Number.isSafeInteger(a.created)) refuse('invalid request')
  for (const field of ['name', 'project']) identifier(a[field], field)
  if (typeof a.device !== 'string' || typeof a.session !== 'string' || !a.session || a.session.length > 200) refuse('invalid request')
  if (a.kind === 'key') { if (JSON.stringify(validKey(a.key)) !== JSON.stringify(a.key)) refuse('invalid request'); return a }
  if (a.kind === 'standing') {
    if (!Number.isSafeInteger(a.ms) || a.ms < 60_000 || a.ms > MAX_STANDING_MS) refuse('A standing go lasts from 1 minute to 30 days.')
    if (!Array.isArray(a.scope) || !a.scope.length || a.scope.some(s => !SCOPES.includes(s))) refuse('invalid request')
    return a
  }
  text(a.action, 'action', 2000)
  if (!Array.isArray(a.commands) || a.commands.length > 10) refuse('A request takes a list of at most 10 commands.')
  for (const command of a.commands) text(command, 'command', 4000)
  if (a.commands.length || a.cwd !== undefined) { text(a.cwd, 'cwd', 1000); if (!path.isAbsolute(a.cwd) && !/^[A-Za-z]:[\\/]/.test(a.cwd)) refuse('cwd must be the absolute folder the commands run in.') }
  return a
}

// "go <name>", "go <name> standing 3h [for pushes]", "stop <name>", as the whole prompt. null when it
// isn't one; { error } when it is one but can't be read.
export function parseGo(prompt) {
  if (typeof prompt !== 'string' || prompt.length > 300) return null
  const m = /^[ \t]*(go|stop)[ \t]+([A-Za-z0-9._-]{1,64})(?:[ \t]+(standing\b.*|for\b.*))?[ \t]*\n?$/i.exec(prompt)
  if (!m) return null
  const verb = m[1].toLowerCase(), name = m[2], rest = m[3]?.trim()
  if (!rest) return { verb, name }
  if (verb === 'stop') return null
  let r = /^standing\s+(\d{1,5})\s*(m|min|mins|minutes?|h|hours?|d|days?)(?:\s+for\s+(.+))?$/i.exec(rest), [, n, unit, scope] = r ?? []
  if (!r) { r = /^for\s+(.+?)\s+standing\s+(\d{1,5})\s*(m|min|mins|minutes?|h|hours?|d|days?)$/i.exec(rest); [, scope, n, unit] = r ?? [] }
  if (!r) return /^standing\b/i.test(rest) || /\bstanding\b/i.test(rest) || SCOPES.includes(rest.slice(4).trim().toLowerCase())
    ? { verb, name, error: 'write it as: go <name> standing 3h, or go <name> standing 3h for pushes' } : null
  const ms = Number(n) * { m: 60_000, h: 3600_000, d: 86400_000 }[unit[0].toLowerCase()]
  if (ms < 60_000 || ms > MAX_STANDING_MS) return { verb, name, error: 'a standing go lasts from 1 minute to 30 days' }
  if (!scope) return { verb, name, ms }
  const list = [...new Set(scope.toLowerCase().split(/\s*,\s*(?:and\s+)?|\s+and\s+/).map(s => s.trim()).filter(Boolean))]
  if (!list.length || list.some(s => !SCOPES.includes(s))) return { verb, name, error: `a standing go can be for: ${SCOPES.join(', ')}` }
  return { verb, name, ms, scope: list }
}

// Checks one WebAuthn confirmation against the trusted passkeys.
export function verifyAssertion(payload, assertion, keys) {
  const key = keys.find(k => k.id === assertion?.id)
  if (!key) refuse('That passkey is not trusted on this machine.')
  let client
  try { client = JSON.parse(bytes(assertion.client).toString('utf8')) } catch { refuse('The confirmation is damaged.') }
  const auth = bytes(assertion.auth)
  if (client?.type !== 'webauthn.get' || auth.length < 37) refuse('That is not a confirmation.')
  if (client.origin !== key.origin || client.crossOrigin === true || !auth.subarray(0, 32).equals(sha(key.host))) refuse('The confirmation came from another site.')
  if (client.challenge !== sha(payload).toString('base64url')) refuse('The confirmation does not match this request.')
  if (!(auth[32] & 1) || !(auth[32] & 4)) refuse('The phone did not ask for its unlock.')
  if (auth[32] & 8) refuse('That passkey can sync to other devices; use one that stays on the phone.')
  let good = false
  try { good = crypto.verify('sha256', Buffer.concat([auth, sha(bytes(assertion.client))]), crypto.createPublicKey({ key: bytes(key.key), format: 'der', type: 'spki' }), bytes(assertion.sig)) } catch {}
  if (!good) refuse('The confirmation has a wrong signature.')
}

// Git Bash writes C:\x as /c/x.
const native = p => process.platform === 'win32' ? p.replace(/^\/([a-z])(?=\/|$)/i, '$1:') : p
const samePath = (a, b) => { const real = given => { const p = native(given); try { return fs.realpathSync.native(p) } catch { return path.resolve(p) } }; return real(a) === real(b) }
const newId = () => 'g-' + [...crypto.randomBytes(8)].map(b => 'abcdefghijklmnopqrstuvwxyz234567'[b & 31]).join('')

export const grantsDir = stateRoot => path.join(stateRoot, 'grants')
// device: this machine's hub id and name ({ id: 'local' } when unpaired). publish({ go, body }) hands an
// event to the other devices; onGranted(ask) runs when a request of this device gets its go,
// onDenied when it is denied.
export function createGrants({ stateRoot, device = { id: 'local', name: 'this machine' }, now = Date.now, publish = () => {}, onGranted = () => {}, onDenied = () => {} }) {
  const dir = grantsDir(stateRoot)
  const files = { state: path.join(dir, 'state.json'), keys: path.join(dir, 'keys.json'), live: path.join(dir, 'live') }
  const blank = () => ({ asks: {}, stops: {} })
  const read = () => readJson(files.state, null) ?? blank()
  const keys = () => readJson(files.keys, [])
  const expiry = entry => entry.go ? entry.go.until : entry.ask.created + ASK_MS
  // A go counts only while the passkey that gave it is trusted.
  const trusted = entry => keys().some(k => k.id === entry.go.key)
  const statusOf = entry => entry.denied ? 'denied' : entry.withdrawn ? 'withdrawn' : entry.stopped || (entry.go && !trusted(entry)) ? 'stopped'
    : entry.go ? (entry.spent && entry.ask.kind !== 'standing' ? 'used' : now() < expiry(entry) ? 'granted' : 'expired')
    : now() < expiry(entry) ? 'waiting' : 'expired'
  const mine = entry => entry.ask.device === device.id
  // A go whose call can still run. A session that claimed one (status 'used') may not have run it yet.
  const running = e => e.go && !e.withdrawn && !e.stopped && now() < e.go.until && !(e.spent && Object.keys(e.used ?? {}).length >= e.ask.commands.length && e.ask.kind === 'once')
  function change(work) {
    ensureDirectory(stateRoot); ensureDirectory(dir)
    return locked(files.state, () => {
      const state = read(), result = work(state)
      for (const [id, entry] of Object.entries(state.asks)) if (now() > expiry(entry) + KEEP_MS) delete state.asks[id]
      atomicJson(files.state, state)
      const live = Object.values(state.asks).some(entry => mine(entry) && entry.go && !entry.withdrawn && !entry.stopped && now() < entry.go.until)
      if (live) fs.writeFileSync(files.live, '', { mode: 0o600 }); else fs.rmSync(files.live, { force: true })
      return result
    })
  }
  const add = (ask, local) => {
    validAsk(ask)
    change(state => {
      const open = Object.values(state.asks).filter(e => mine(e) && e.ask.kind === ask.kind && e.ask.session === ask.session && statusOf(e) === 'waiting')
      if (open.length >= 20) refuse('This session has 20 requests open; withdraw some first.')
      state.asks[ask.id] = { ask, local }
    })
    publish({ go: 'ask', body: publicAsk(ask) })
    return ask
  }
  const own = (state, id, session) => {
    const entry = Object.hasOwn(state.asks, String(id)) ? state.asks[id] : null
    if (!entry || !mine(entry) || entry.ask.session !== session) refuse('No such request from this session.')
    return entry
  }
  // Records a confirmation for each request it names that is here. Returns how many it granted.
  function record({ payload, assertion }, { strict }) {
    if (typeof payload !== 'string' || payload.length > 20_000) refuse('The confirmation is damaged.')
    verifyAssertion(payload, assertion, keys())
    const p = JSON.parse(payload)
    if (p?.v !== 1 || !Number.isSafeInteger(p.at) || !Array.isArray(p.items) || !p.items.length) refuse('The confirmation is damaged.')
    // A standing go that reaches its machine late still runs for what is left of it.
    const late = now() >= p.at + GO_MS
    if (p.at > now() + CLOCK_SKEW_MS || (strict && late)) refuse('The confirmation is too old; confirm again.')
    const granted = change(state => {
      const hits = p.items.map(item => ({ item, entry: Object.hasOwn(state.asks, String(item?.id)) ? state.asks[item.id] : null })).filter(({ item, entry }) => {
        if (!entry || statusOf(entry) !== 'waiting') { if (strict) refuse('A request on the list is no longer open; reload the page.'); return false }
        if (item.hash !== askHash(entry.ask)) { if (strict) refuse('A request on the list changed; reload the page.'); return false }
        return true
      })
      return hits.flatMap(({ entry }) => {
        const standing = entry.ask.kind === 'standing'
        if (now() >= p.at + (standing ? entry.ask.ms : GO_MS)) { if (p.items.length === 1) refuse('The confirmation came too late.'); return [] }
        if ((state.stops[entry.ask.name.toLowerCase()] ?? 0) >= p.at) return []
        entry.go = { key: assertion.id, at: p.at, until: p.at + (standing ? entry.ask.ms : GO_MS) }
        return [entry]
      })
    })
    for (const { ask } of granted.filter(e => mine(e) && e.ask.kind === 'key')) api.addKey(ask.key)
    for (const entry of granted) if (mine(entry)) try { onGranted(entry.ask, entry.local) } catch {}
    return granted.length
  }
  // Ends every go given to a name, or to a session joined under it now (it may have asked under an
  // earlier name), and its open standing requests. Clocks differ between machines, so what is already
  // on record ends whatever its time; the time only holds off a go that arrives later.
  const endGos = (state, name, at, sessions) => {
    const wanted = name.toLowerCase()
    state.stops[wanted] = Math.max(state.stops[wanted] ?? 0, at)
    const hits = Object.values(state.asks).filter(e => (e.ask.name.toLowerCase() === wanted || (mine(e) && sessions.includes(e.ask.session))) && (running(e) || (e.ask.kind === 'standing' && statusOf(e) === 'waiting')))
    for (const entry of hits) entry.stopped = Math.max(1, at)   // 0 would read as not stopped
    return hits.length
  }
  // stopped too, so whatever skips a stopped go skips a denied one.
  const setDenied = (entry, at, reason) => { entry.denied = { at, ...(reason ? { reason } : {}) }; entry.stopped = at }
  const tellDenied = entry => { if (mine(entry)) try { onDenied(entry.ask, entry.local) } catch {} }
  const api = {
    dir, keys, device,
    ask: ({ name, project, room, session, action, commands = [], cwd, project_root }) => add({ id: newId(), kind: 'once', device: device.id, name, project, session, action, commands, ...(cwd === undefined ? {} : { cwd }), created: now() }, { room, project_root }),
    // Raised by the user's own "go <name> standing ..." and still confirmed on the phone.
    askStanding({ name, project, room, session, ms, scope = ORDINARY, project_root }) {
      const same = Object.values(read().asks).find(e => mine(e) && e.ask.kind === 'standing' && e.ask.session === session && e.ask.ms === ms && String(e.ask.scope) === String(scope) && statusOf(e) === 'waiting')
      return same ? same.ask : add({ id: newId(), kind: 'standing', device: device.id, name, project, session, scope: [...scope], ms, created: now() }, { room, project_root })
    },
    withdraw(id, session) {
      const denied = change(state => { const entry = own(state, id, session); if (entry.denied) return true; entry.withdrawn = now() })
      if (denied) return { id, status: 'denied' }
      publish({ go: 'close', body: { id } })
      return { id, status: 'withdrawn' }
    },
    // The user's no, from the page.
    deny(id, given) {
      const at = now(), reason = plainReason(given)
      const entry = change(state => {
        const e = Object.hasOwn(state.asks, String(id)) ? state.asks[id] : null
        if (!e || statusOf(e) !== 'waiting') refuse('That request is no longer open.')
        setDenied(e, at, reason)
        return e
      })
      tellDenied(entry)
      publish({ go: 'deny', body: { id, at, ...(reason ? { reason } : {}) } })
      return { id, status: 'denied' }
    },
    status(id, session, { use = false } = {}) {
      const view = (entry, fresh) => {
        const { ask, go } = entry, status = fresh ? 'granted' : statusOf(entry)
        return { id: ask.id, status, verified: status === 'granted', ...(ask.kind === 'standing' ? { standing_for: ask.scope } : { action: ask.action, ...(ask.commands.length ? { cwd: ask.cwd, commands: ask.commands.map((command, i) => ({ command, used: entry.used?.[i] !== undefined })) } : {}) }),
          ...(entry.denied ? { ...(entry.denied.reason ? { reason: entry.denied.reason } : {}), note: DENIED_NOTE } : {}),
          ...(go ? { expires_at: new Date(go.until).toISOString() } : {}) }
      }
      if (!use) return view(own(read(), id, session))
      return change(state => {
        const entry = own(state, id, session)
        const fresh = entry.ask.kind === 'once' && statusOf(entry) === 'granted'
        if (fresh) entry.spent = now()
        return view(entry, fresh)
      })
    },
    // Open requests, and running standing gos, from every device.
    list: () => Object.values(read().asks).filter(e => statusOf(e) === 'waiting' || (e.ask.kind === 'standing' && statusOf(e) === 'granted'))
      .map(e => ({ ...publicAsk(e.ask), device_name: mine(e) ? device.name : e.device_name ?? e.ask.device, status: statusOf(e), ...(e.go ? { until: e.go.until } : {}) })).sort((a, b) => b.created - a.created),
    payload: items => JSON.stringify({ v: 1, at: now(), nonce: crypto.randomBytes(16).toString('base64url'), items: items.map(({ id, hash }) => ({ id, hash })) }),
    approve({ payload, assertion }) {
      const count = record({ payload, assertion }, { strict: true })
      publish({ go: 'grant', body: { payload, assertion: { id: assertion.id, client: assertion.client, auth: assertion.auth, sig: assertion.sig } } })
      return count
    },
    stop(name, sessions = []) {
      const at = now(), count = change(state => endGos(state, name, at, sessions))
      publish({ go: 'stop', body: { name, at } })
      return count
    },
    // May this call run? Asked by the guards. A command's go is spent by the first call that uses it;
    // guards that run side by side on one call share its tool_use_id.
    check({ session, tool_use_id, cwd, command, classes = [], standing = false }) {
      if (!session || !fs.existsSync(files.live)) return false
      return change(state => {
        const live = Object.values(state.asks).filter(e => mine(e) && e.ask.session === session && statusOf(e) === 'granted' || mine(e) && e.ask.session === session && e.ask.kind === 'once' && e.go && !e.withdrawn && !e.stopped && trusted(e) && now() < e.go.until)
        if (!standing) for (const entry of live) if (entry.ask.kind === 'once') for (const [i, wanted] of entry.ask.commands.entries()) {
          if (wanted.trim() !== command.trim() || typeof cwd !== 'string' || !samePath(entry.ask.cwd, cwd)) continue
          const by = entry.used?.[i]
          if (by !== undefined && !(tool_use_id && by === tool_use_id)) continue
          entry.used = { ...entry.used, [i]: tool_use_id || 'no-id' }
          if (Object.keys(entry.used).length === entry.ask.commands.length) entry.spent = now()
          return true
        }
        return classes.length > 0 && classes.every(c => live.some(e => e.ask.kind === 'standing' && statusOf(e) === 'granted' && e.ask.scope.includes(c)))
      })
    },
    // An event another device published. device is who the hub says sent it.
    // Answers why it was refused, for the log.
    receive({ device: from, device_name, go, body, sessions = [] }) {
      if (from === device.id || !body || typeof body !== 'object') return
      try {
        if (go === 'ask') {
          const ask = validAsk(publicAsk(body))
          if (ask.device !== from || now() > ask.created + ASK_MS) return
          if (ask.created > now() + CLOCK_SKEW_MS) refuse('a request from the future')
          change(state => {
            if (Object.values(state.asks).filter(e => e.ask.device === from && statusOf(e) === 'waiting').length >= 200) refuse('too many open requests from that device')
            if (!Object.hasOwn(state.asks, ask.id)) state.asks[ask.id] = { ask, device_name: String(device_name ?? from).slice(0, 64) }
          })
        } else if (go === 'close') change(state => { const e = Object.hasOwn(state.asks, String(body.id)) && state.asks[body.id]; if (e && e.ask.device === from) e.withdrawn = now() })
        else if (go === 'stop' && LABEL.test(String(body.name)) && Number.isSafeInteger(body.at)) change(state => endGos(state, body.name, Math.min(body.at, now()), sessions))
        else if (go === 'deny' && Number.isSafeInteger(body.at)) {
          // It may cross a go given on another page: it wins for whatever has not run. A passkey
          // already trusted stays; untrust removes it.
          const hit = change(state => {
            const e = Object.hasOwn(state.asks, String(body.id)) ? state.asks[body.id] : null
            if (!e || e.denied || !(statusOf(e) === 'waiting' || (e.ask.kind !== 'key' && running(e)))) return null
            setDenied(e, Math.max(1, Math.min(body.at, now())), plainReason(body.reason))
            return e
          })
          if (hit) tellDenied(hit)
        } else if (go === 'grant') record(body, { strict: false })
      } catch (error) { if (error?.errcode === 5) throw error; return String(error?.message).slice(0, 200) }
    },
    addKey(key) {
      ensureDirectory(stateRoot); ensureDirectory(dir)
      locked(files.keys, () => atomicJson(files.keys, [...keys().filter(k => k.id !== key.id), { ...key, added: new Date(now()).toISOString() }]))
    },
    // The first passkey is trusted as it is. With one trusted before, even if it was removed since,
    // a new one waits for a trusted one to confirm it on the phone. Returns the request, or null.
    proposeKey(raw) {
      const key = validKey(raw)
      if (!fs.existsSync(files.keys)) { api.addKey(key); return null }
      if (keys().some(k => k.id === key.id && k.key === key.key)) return null
      return add({ id: newId(), kind: 'key', device: device.id, name: 'set-up', project: 'set-up', session: 'set-up', key, created: now() }, {})
    },
    removeKey(id) { let hit = false; locked(files.keys, () => atomicJson(files.keys, keys().filter(k => !(k.id === id && (hit = true))))); return hit },
  }
  return api
}
