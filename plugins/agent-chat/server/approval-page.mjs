// The approval page, served by the shared daemon on this machine's loopback and put on the tailnet
// with `tailscale serve`. It shows open requests from every device and takes the phone's passkey
// confirmation. Opening it approves nothing: a go needs the phone's signature (grants.mjs).
//
// It listens only once <state>/grants/page.json names its address (go-cli.mjs page ...).
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { grantsFor } from './grants-local.mjs'
import { grantsDir, askHash, grantError } from './grants.mjs'
import { readJson } from './store-files.mjs'
import { pageHtml } from './approval-html.mjs'

export const PAGE_PORT = 47391
const MAX_BODY = 100_000
const CHALLENGE_MS = 5 * 60_000
const sha = data => crypto.createHash('sha256').update(data).digest()
const bytes = text => Buffer.from(String(text ?? ''), 'base64url')

export function startApprovalPage({ stateRoot, chatRoot, port = PAGE_PORT, retryMs = 30_000, log = () => {} }) {
  const dir = grantsDir(stateRoot)
  const settings = () => { try { const s = readJson(path.join(dir, 'page.json'), null); return s?.origin && s?.login ? { ...s, host: new URL(s.origin).hostname, hostHeader: new URL(s.origin).host } : null } catch { return null } }
  const offered = new Map()   // payload -> when it stops counting
  const joining = new Map()   // enroll challenge -> when it stops counting
  let wrongCodes = 0, wrongFor = null
  const fresh = (map, key) => { const until = map.get(key); map.delete(key); return until !== undefined && until > Date.now() }
  const offer = (map, key) => { for (const [k, until] of map) if (until < Date.now() || map.size > 200) map.delete(k); map.set(key, Date.now() + CHALLENGE_MS) }

  function enroll(body, site, grants) {
    const file = path.join(dir, 'enroll.json'), open = readJson(file, null)
    if (!open || open.expires < Date.now()) throw grantError('There is no set-up code waiting. Run go-cli.mjs enroll on the computer first.')
    if (wrongFor !== open.hash) { wrongFor = open.hash; wrongCodes = 0 }
    const typed = String(body.code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^(.{4})/, '$1-')
    if (!crypto.timingSafeEqual(sha(typed), Buffer.from(open.hash, 'hex'))) {
      if (++wrongCodes >= 5) fs.rmSync(file, { force: true })
      throw grantError('That code is wrong.')
    }
    let client
    try { client = JSON.parse(bytes(body.client).toString('utf8')) } catch { throw grantError('The phone sent a damaged answer.') }
    const auth = bytes(body.auth)
    if (client.type !== 'webauthn.create' || client.origin !== site.origin || !fresh(joining, client.challenge) || auth.length < 37 || !auth.subarray(0, 32).equals(sha(site.host))) throw grantError('The phone sent an answer for another page. Reload and try again.')
    if (!(auth[32] & 1) || !(auth[32] & 4)) throw grantError('The phone did not ask for its unlock.')
    if (auth[32] & 8) throw grantError('That passkey can sync to other devices. Choose one that stays on this phone.')
    crypto.createPublicKey({ key: bytes(body.key), format: 'der', type: 'spki' })
    if (typeof body.id !== 'string' || !/^[A-Za-z0-9_-]{8,1400}$/.test(body.id)) throw grantError('The phone sent a damaged answer.')
    fs.rmSync(file, { force: true })
    grants.addKey({ id: body.id, key: body.key, host: site.host, origin: site.origin, name: String(body.name ?? 'phone').slice(0, 64) })
    return { ok: true }
  }
  const routes = {
    'GET /api/state': (_, site, grants) => {
      const keys = grants.keys().filter(k => k.origin === site.origin)
      let typed = null
      try { typed = readJson(path.join(dir, 'typed.json'), null); if (typed && Date.now() - typed.at > 30 * 60_000) typed = null } catch {}
      return { setup: !keys.length, machine: grants.device.name, keys: keys.map(k => k.id), typed: typed?.name ?? null, asks: grants.list().map(ask => ({ ...ask, hash: askHash(ask) })) }
    },
    'POST /api/challenge': (body, site, grants) => {
      const open = new Map(grants.list().filter(a => a.status === 'waiting').map(a => [a.id, askHash(a)]))
      if (!Array.isArray(body.items) || !body.items.length || body.items.length > 50 || body.items.some(i => !i || open.get(i.id) !== i.hash)) throw grantError('The list changed. Check it and try again.')
      const payload = grants.payload(body.items)
      offer(offered, payload)
      return { payload, challenge: sha(payload).toString('base64url') }
    },
    'POST /api/approve': (body, site, grants) => {
      if (!fresh(offered, body.payload)) throw grantError('That took too long. Try again.')
      return { approved: grants.approve({ payload: body.payload, assertion: body.assertion }) }
    },
    'POST /api/enroll-challenge': () => { const challenge = crypto.randomBytes(32).toString('base64url'); offer(joining, challenge); return { challenge } },
    'POST /api/enroll': enroll,
  }
  function handler(request, response) {
    const chunks = []
    let size = 0
    request.on('data', chunk => { size += chunk.length; if (size <= MAX_BODY) chunks.push(chunk) })
    request.on('error', () => {})
    request.on('end', () => {
      const send = (status, body, headers = {}) => { response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...headers }); response.end(typeof body === 'string' ? body : JSON.stringify(body)) }
      try {
        const site = settings()
        if (!site || request.headers.host !== site.hostHeader || request.headers['tailscale-user-login'] !== site.login) return send(403, { error: 'This page is not for you.' })
        if (request.method === 'POST' && (request.headers.origin !== site.origin || !/^application\/json\b/.test(request.headers['content-type'] ?? ''))) return send(403, { error: 'This page is not for you.' })
        if (size > MAX_BODY) return send(413, { error: 'Too large.' })
        if (request.method === 'GET' && request.url === '/') {
          const nonce = crypto.randomBytes(16).toString('base64')
          return send(200, pageHtml(nonce), { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` })
        }
        const route = routes[`${request.method} ${request.url}`]
        if (!route) return send(404, { error: 'Not found.' })
        let body = null
        if (request.method === 'POST') { try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {} ; if (!body || typeof body !== 'object') return send(400, { error: 'Bad request.' }) }
        send(200, route(body, site, grantsFor({ stateRoot, chatRoot })))
      } catch (error) {
        if (error?.code !== 'CHAT_SHARED') log(`approval page: ${String(error?.message).slice(0, 200)}`)
        send(400, { error: error?.code === 'CHAT_SHARED' ? error.message : 'That did not work. Try again.' })
      }
    })
  }
  const server = http.createServer(handler)
  server.requestTimeout = 30_000
  let closed = false, timer = null, opened
  const ready = new Promise(resolve => { opened = resolve })
  const again = () => { if (!closed) { timer = setTimeout(attempt, retryMs); timer.unref() } }
  const attempt = () => {
    if (closed) return
    if (!settings()) return again()
    // Guards and other scripts find this release's command here.
    try { fs.writeFileSync(path.join(dir, 'cli'), `${process.execPath}\n${fileURLToPath(new URL('./go-cli.mjs', import.meta.url))}\n`, { mode: 0o600 }) } catch {}
    server.listen(port, '127.0.0.1')
  }
  // The port is busy while an earlier release's daemon still runs: try again until it stops.
  server.on('error', error => { log(`approval page: ${error.code}`); again() })
  server.on('listening', () => { log(`approval page on 127.0.0.1:${server.address().port}`); opened(server.address()) })
  attempt()
  return { ready, server, close: () => new Promise(resolve => { closed = true; clearTimeout(timer); server.closeAllConnections?.(); server.listening ? server.close(() => resolve()) : resolve() }) }
}
// One page per state root in this process.
const pages = new Map()
export function approvalPageFor({ stateRoot, chatRoot, log }) {
  if (!pages.has(stateRoot)) pages.set(stateRoot, startApprovalPage({ stateRoot, chatRoot, log }))
  return pages.get(stateRoot)
}
