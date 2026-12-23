// The approval page: who may open it, adding a phone, and approving what is shown.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { startApprovalPage } from './approval-page.mjs'
import { grantsFor } from './grants-local.mjs'
import { testPhone } from './test-phone.mjs'

async function world(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-page-'))), stateRoot = path.join(base, 'state'), chatRoot = path.join(base, 'chats')
  const grants = grantsFor({ stateRoot, chatRoot }), phone = testPhone()
  fs.mkdirSync(grants.dir, { recursive: true, mode: 0o700 }); fs.chmodSync(stateRoot, 0o700)
  fs.writeFileSync(path.join(grants.dir, 'page.json'), JSON.stringify({ origin: phone.origin, login: 'me@example.com' }), { mode: 0o600 })
  const page = startApprovalPage({ stateRoot, chatRoot, port: 0 }), { port } = await page.ready
  t.after(async () => { await page.close(); fs.rmSync(base, { recursive: true, force: true }) })
  const send = (method, url, body, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ port, host: '127.0.0.1', method, path: url, headers: { host: phone.host, 'tailscale-user-login': 'me@example.com', ...(method === 'POST' ? { origin: phone.origin, 'content-type': 'application/json' } : {}), ...headers } }, x => { let s = ''; x.on('data', d => s += d); x.on('end', () => { let json = null; try { json = JSON.parse(s) } catch {} ; resolve({ status: x.statusCode, json, text: s, headers: x.headers }) }) })
    r.on('error', reject); r.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body))
  })
  const code = text => fs.writeFileSync(path.join(grants.dir, 'enroll.json'), JSON.stringify({ hash: createHash('sha256').update(text).digest('hex'), expires: Date.now() + 60_000 }), { mode: 0o600 })
  const ask = () => grants.ask({ name: 'lead', project: 'desk', room: 'r', session: 's', action: 'push <b>it</b>', commands: [] })
  const enroll = async (c = 'ABCD-EFGH', flags) => { const { challenge } = (await send('POST', '/api/enroll-challenge', {})).json; return send('POST', '/api/enroll', { code: c, name: 'Pixel', ...phone.create(challenge, flags ? { flags } : {}) }) }
  return { grants, phone, send, code, ask, enroll }
}
test('only its owner, at its own address, can open the page', async t => {
  const w = await world(t)
  const ok = await w.send('GET', '/'); assert.equal(ok.status, 200); assert.match(ok.headers['content-security-policy'], /default-src 'none'/)
  for (const h of [{ 'tailscale-user-login': 'x@example.com' }, { 'tailscale-user-login': '' }, { host: 'evil.example' }, { host: 'localhost' }]) assert.equal((await w.send('GET', '/api/state', undefined, h)).status, 403)
  for (const h of [{ origin: 'https://evil.example' }, { origin: '' }, { 'content-type': 'text/plain' }]) assert.equal((await w.send('POST', '/api/challenge', { items: [] }, h)).status, 403)
  assert.equal((await w.send('GET', '/nope')).status, 404); assert.equal((await w.send('POST', '/api/challenge', '{bad')).status, 400)
  assert.equal((await w.send('POST', '/api/challenge', 'x'.repeat(200_000))).status, 413)
})
test('a phone is added with the one-time code, and only a key that stays on it', async t => {
  const w = await world(t)
  assert.equal((await w.send('GET', '/api/state')).json.setup, true)
  assert.equal((await w.enroll()).status, 400)
  w.code('ABCDEFGH'.replace(/^(.{4})/, '$1-'))
  assert.equal((await w.enroll('WRNG-CODE')).status, 400)
  w.code('ABCD-EFGH'); assert.match((await w.enroll('ABCD-EFGH', 0x4d)).json.error, /sync/)
  w.code('ABCD-EFGH'); assert.match((await w.enroll('ABCD-EFGH', 0x41)).json.error, /unlock/)
  w.code('ABCD-EFGH'); assert.equal((await w.enroll('abcdefgh')).status, 200)
  assert.equal(w.grants.keys().length, 1); assert.equal((await w.send('GET', '/api/state')).json.setup, false)
  assert.equal((await w.enroll()).status, 400)
})
test('a wrong code guess burns the code after five tries', async t => {
  const w = await world(t); w.code('ABCD-EFGH')
  for (let i = 0; i < 5; i++) await w.enroll('WRNG-CODE')
  assert.equal((await w.enroll('ABCD-EFGH')).status, 400)
})
test('what is shown is approved, once', async t => {
  const w = await world(t); w.grants.addKey({ id: w.phone.id, key: w.phone.key, host: w.phone.host, origin: w.phone.origin, name: 'P' })
  const a = w.ask(), state = (await w.send('GET', '/api/state')).json, item = { id: a.id, hash: state.asks[0].hash }
  assert.equal(state.asks[0].action, 'push <b>it</b>')
  const c = (await w.send('POST', '/api/challenge', { items: [item] })).json
  assert.equal(c.challenge, createHash('sha256').update(c.payload).digest('base64url'))
  const body = { payload: c.payload, assertion: w.phone.sign(c.payload) }
  assert.equal((await w.send('POST', '/api/approve', body)).status, 200)
  assert.equal(w.grants.status(a.id, 's').verified, true)
  assert.equal((await w.send('POST', '/api/approve', body)).status, 400)
  assert.equal((await w.send('GET', '/api/state')).json.asks.length, 0)
})
test('a payload this page never offered is refused', async t => {
  const w = await world(t); w.grants.addKey({ id: w.phone.id, key: w.phone.key, host: w.phone.host, origin: w.phone.origin, name: 'P' })
  const a = w.ask(), payload = w.grants.payload([{ id: a.id, hash: (await w.send('GET', '/api/state')).json.asks[0].hash }])
  assert.equal((await w.send('POST', '/api/approve', { payload, assertion: w.phone.sign(payload) })).status, 400)
  for (const items of [[], null, [{ id: 'g-nope', hash: 'x' }], [{ id: a.id, hash: 'x' }]]) assert.equal((await w.send('POST', '/api/challenge', { items })).status, 400)
})
test('with no page address set, nothing listens', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-nopage-')), page = startApprovalPage({ stateRoot: path.join(base, 's'), chatRoot: base, port: 0 })
  t.after(async () => { await page.close(); fs.rmSync(base, { recursive: true, force: true }) })
  assert.equal(await Promise.race([page.ready, new Promise(r => setTimeout(() => r('none'), 100))]), 'none')
})
test('a second phone set up with a code still waits for the first to confirm it', async t => {
  const w = await world(t), first = testPhone(); w.grants.addKey({ id: first.id, key: first.key, host: first.host, origin: first.origin, name: 'P' })
  w.code('ABCD-EFGH'); const done = await w.enroll(); assert.deepEqual(done.json, { ok: true, waiting: true })
  assert.deepEqual(w.grants.keys().map(k => k.id), [first.id]); assert.equal((await w.send('GET', '/api/state')).json.asks[0].kind, 'key')
})

test('a request is denied without a passkey, by the owner only, once', async t => {
  const w = await world(t), a = w.ask(), body = { id: a.id, reason: 'not now' }
  for (const h of [{ 'tailscale-user-login': 'x@example.com' }, { origin: 'https://evil.example' }]) assert.equal((await w.send('POST', '/api/deny', body, h)).status, 403)
  assert.equal(w.grants.status(a.id, 's').status, 'waiting')
  assert.deepEqual((await w.send('POST', '/api/deny', body)).json, { denied: 1 })
  assert.equal(w.grants.status(a.id, 's').status, 'denied'); assert.equal(w.grants.status(a.id, 's').reason, 'not now')
  assert.equal((await w.send('GET', '/api/state')).json.asks.length, 0)
  for (const bad of [body, {}, { id: 'g-nope' }]) { const r = await w.send('POST', '/api/deny', bad); assert.equal(r.status, 400); assert.match(r.json.error, /no longer open/) }
})
