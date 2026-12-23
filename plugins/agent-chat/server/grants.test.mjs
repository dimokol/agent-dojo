// A go that counts across sessions and devices: only a confirmation signed on the phone makes one.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createGrants, parseGo, askHash } from './grants.mjs'
import { testPhone } from './test-phone.mjs'

const MIN = 60_000
function world(t, { device = 'd-aaaaaaaaaaaa' } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-grants-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const clock = { t: 1_800_000_000_000 }, sent = [], granted = [], denied = []
  const g = createGrants({ stateRoot: path.join(dir, 'state'), device: { id: device, name: 'mac' }, now: () => clock.t, publish: e => sent.push(e), onGranted: a => granted.push(a.id), onDenied: a => denied.push(a.id) })
  const phone = testPhone()
  g.addKey({ id: phone.id, key: phone.key, host: phone.host, origin: phone.origin, name: 'Pixel' })
  const ask = extra => g.ask({ name: 'lead', project: 'desk', room: 'r', session: 's1', cwd: dir, action: 'push feat/x', commands: ['git push origin feat/x'], ...extra })
  const approve = (asks, p = phone, opts) => { const payload = g.payload(asks.map(a => ({ id: a.id, hash: askHash(a) }))); return g.approve({ payload, assertion: p.sign(payload, opts) }) }
  const check = extra => g.check({ session: 's1', tool_use_id: 'u1', cwd: dir, command: 'git push origin feat/x', classes: ['pushes'], ...extra })
  return { dir, clock, sent, granted, denied, g, phone, ask, approve, check }
}

test('a request is waiting, opens no guard, and turns granted once the phone confirms it', t => {
  const w = world(t), a = w.ask()
  assert.equal(w.g.status(a.id, 's1').status, 'waiting')
  assert.equal(w.check(), false)
  w.approve([a])
  assert.equal(w.g.status(a.id, 's1').status, 'granted')
  assert.equal(w.g.status(a.id, 's1').verified, true)
  assert.deepEqual(w.granted, [a.id])
  assert.equal(w.check(), true)
})
test('a grant works once: the same call again (parallel guards) passes, the next call does not', t => {
  const w = world(t); w.approve([w.ask()])
  assert.equal(w.check(), true); assert.equal(w.check(), true)
  assert.equal(w.check({ tool_use_id: 'u2' }), false)
  assert.equal(w.check({ tool_use_id: '' }), false)
})
test('a grant covers only its exact command, folder and session', t => {
  const w = world(t); w.approve([w.ask()])
  assert.equal(w.check({ command: 'git push origin feat/x --force' }), false)
  assert.equal(w.check({ command: 'git push origin feat/x; rm -rf x' }), false)
  assert.equal(w.check({ cwd: os.tmpdir() }), false)
  assert.equal(w.check({ session: 's2' }), false)
  assert.equal(w.check(), true)
})
test('an unused grant expires after 30 minutes', t => {
  const w = world(t), a = w.ask(); w.approve([a])
  w.clock.t += 31 * MIN
  assert.equal(w.check(), false); assert.equal(w.g.status(a.id, 's1').status, 'expired')
})
test('a request with no command is spent with use, once', t => {
  const w = world(t), a = w.ask({ commands: [] }); w.approve([a])
  assert.equal(w.g.status(a.id, 's1', { use: true }).verified, true)
  assert.equal(w.g.status(a.id, 's1', { use: true }).verified, false)
})
test('use before the go spends nothing', t => {
  const w = world(t), a = w.ask({ commands: [] })
  assert.equal(w.g.status(a.id, 's1', { use: true }).verified, false)
  w.approve([a])
  assert.equal(w.g.status(a.id, 's1', { use: true }).verified, true)
})
test('only the session that asked can read or withdraw a request', t => {
  const w = world(t), a = w.ask()
  assert.throws(() => w.g.status(a.id, 's2'), /no such request/i)
  assert.throws(() => w.g.withdraw(a.id, 's2'), /no such request/i)
  w.g.withdraw(a.id, 's1')
  assert.throws(() => w.approve([a]), /no longer open/i)
})
test('withdrawing also ends a go already given', t => {
  const w = world(t), a = w.ask(); w.approve([a]); w.g.withdraw(a.id, 's1')
  assert.equal(w.check(), false)
})
test('a confirmation that is forged, replayed or weaker than asked is refused', t => {
  const w = world(t), a = w.ask(), items = [{ id: a.id, hash: askHash(a) }]
  assert.throws(() => w.approve([a], testPhone()), /not trusted/i)
  assert.throws(() => w.approve([a], w.phone, { flags: 0x01 }), /unlock/i)
  assert.throws(() => w.approve([a], w.phone, { flags: 0x0d }), /sync/i)
  assert.throws(() => w.approve([a], w.phone, { origin: 'https://evil.example' }), /site/i)
  assert.throws(() => w.approve([a], w.phone, { on: 'evil.example' }), /site/i)
  assert.throws(() => w.approve([a], w.phone, { type: 'webauthn.create' }), /confirmation/i)
  const payload = w.g.payload(items), other = w.g.payload(items)
  assert.throws(() => w.g.approve({ payload: other, assertion: w.phone.sign(payload) }), /match/i)
  const bad = w.phone.sign(payload); bad.sig = bad.sig.slice(0, -4) + 'AAAA'
  assert.throws(() => w.g.approve({ payload, assertion: bad }), /signature/i)
  w.clock.t += 31 * MIN
  assert.throws(() => w.g.approve({ payload, assertion: w.phone.sign(payload) }), /too old/i)
  assert.equal(w.g.status(a.id, 's1').status, 'waiting')
})
test('the confirmation is for the text that was shown: a changed request is refused', t => {
  const w = world(t), a = w.ask()
  assert.throws(() => w.approve([{ ...a, action: 'something else' }]), /changed/i)
  assert.equal(w.g.status(a.id, 's1').status, 'waiting')
})
test('a replayed confirmation does not renew a spent go', t => {
  const w = world(t), a = w.ask(), payload = w.g.payload([{ id: a.id, hash: askHash(a) }]), assertion = w.phone.sign(payload)
  w.g.approve({ payload, assertion }); w.check()
  try { w.g.approve({ payload, assertion }) } catch {}
  assert.equal(w.check({ tool_use_id: 'u2' }), false)
})
test('a request with hidden characters, no text or too much text is refused', t => {
  const w = world(t)
  for (const bad of [{ action: '' }, { action: 'a\u202eb' }, { commands: ['git push\u200b'] }, { commands: ['x'.repeat(5000)] }, { commands: Array(11).fill('x') }, { commands: 'git push' }, { cwd: 'relative' }])
    assert.throws(() => w.ask(bad), undefined, JSON.stringify(bad).slice(0, 60))
})
test('standing covers commits and pushes by default, only for its time and session', t => {
  const w = world(t), s = w.g.askStanding({ name: 'lead', project: 'desk', room: 'r', session: 's1', ms: 3 * 60 * MIN })
  assert.equal(w.check(), false)
  w.approve([s])
  assert.equal(w.check({ command: 'git push', tool_use_id: 'a' }), true); assert.equal(w.check({ command: 'git push', tool_use_id: 'b', cwd: '/' }), true)
  assert.equal(w.check({ classes: ['commits'] }), true)
  for (const c of ['merges', 'deploys', 'force pushes', 'deletes', 'unread closes']) assert.equal(w.check({ classes: [c], tool_use_id: c }), false, c)
  assert.equal(w.check({ classes: ['pushes', 'deletes'] }), false)
  assert.equal(w.check({ classes: [] }), false)
  assert.equal(w.check({ session: 's2' }), false)
  w.clock.t += 181 * MIN
  assert.equal(w.check(), false)
})
test('a named standing scope covers that and nothing else; stop ends it', t => {
  const w = world(t), s = w.g.askStanding({ name: 'lead', project: 'desk', room: 'r', session: 's1', ms: 60 * MIN, scope: ['merges'] })
  w.approve([s])
  assert.equal(w.check({ classes: ['merges'] }), true); assert.equal(w.check({ classes: ['pushes'] }), false)
  w.clock.t += 1; assert.equal(w.g.stop('LEAD'), 1)
  assert.equal(w.check({ classes: ['merges'] }), false)
})
test('two devices: the request, the go and the stop travel; only the asking device opens a guard', t => {
  const mac = world(t), pc = world(t, { device: 'd-bbbbbbbbbbbb' })
  const carry = (from, to, device) => { for (const e of from.sent.splice(0)) to.g.receive({ device, device_name: 'other', ...e }) }
  mac.g.addKey({ id: pc.phone.id, key: pc.phone.key, host: pc.phone.host, origin: pc.phone.origin, name: 'x' })
  const a = pc.ask(); carry(pc, mac, 'd-bbbbbbbbbbbb')
  const shown = mac.g.list().find(x => x.id === a.id)
  assert.equal(askHash(shown), askHash(a))
  pc.g.addKey({ id: mac.phone.id, key: mac.phone.key, host: mac.phone.host, origin: mac.phone.origin, name: 'mac page' })
  mac.approve([shown]); carry(mac, pc, 'd-aaaaaaaaaaaa')
  assert.deepEqual(pc.granted, [a.id])
  assert.equal(mac.check(), false); assert.equal(pc.check(), true)
  const s = pc.g.askStanding({ name: 'lead', project: 'desk', room: 'r', session: 's1', ms: 60 * MIN }); carry(pc, mac, 'd-bbbbbbbbbbbb')
  mac.approve([s]); carry(mac, pc, 'd-aaaaaaaaaaaa')
  assert.equal(pc.check({ tool_use_id: 'z' }), true)
  pc.clock.t += 1; mac.clock.t += 1; mac.g.stop('lead'); carry(mac, pc, 'd-aaaaaaaaaaaa')
  assert.equal(pc.check({ tool_use_id: 'z2' }), false)
})
test('another device cannot forge: no go without a trusted key, no withdrawing or replacing a request here', t => {
  const w = world(t), a = w.ask(), from = { device: 'd-cccccccccccc', device_name: 'x' }
  const payload = w.g.payload([{ id: a.id, hash: askHash(a) }])
  w.g.receive({ ...from, go: 'grant', body: { payload, assertion: testPhone().sign(payload) } })
  w.g.receive({ ...from, go: 'close', body: { id: a.id } })
  w.g.receive({ ...from, go: 'ask', body: { ...a, action: 'evil' } })
  w.g.receive({ ...from, go: 'ask', body: null }); w.g.receive({ ...from, go: 'nonsense', body: {} })
  assert.equal(w.g.status(a.id, 's1').status, 'waiting')
  assert.equal(w.g.list().find(x => x.id === a.id).action, 'push feat/x')
})
test('a request closes on every list after a day', t => {
  const w = world(t), a = w.ask(); w.clock.t += 25 * 60 * MIN
  assert.equal(w.g.list().length, 0); assert.throws(() => w.approve([a]), /no longer open/i)
})
test('an RSA passkey works too', t => {
  const w = world(t), p = testPhone({ alg: 'rsa' }); w.g.addKey({ id: p.id, key: p.key, host: p.host, origin: p.origin, name: 'rsa' })
  w.approve([w.ask()], p); assert.equal(w.check(), true)
})
test('what counts as a typed go', () => {
  assert.deepEqual(parseGo('go tsabuka-lead'), { verb: 'go', name: 'tsabuka-lead' })
  assert.deepEqual(parseGo(' Go x '), { verb: 'go', name: 'x' })
  assert.deepEqual(parseGo('stop x'), { verb: 'stop', name: 'x' })
  assert.deepEqual(parseGo('go x standing 3h'), { verb: 'go', name: 'x', ms: 180 * MIN })
  assert.deepEqual(parseGo('go x standing 90 min for pushes and merges'), { verb: 'go', name: 'x', ms: 90 * MIN, scope: ['pushes', 'merges'] })
  assert.deepEqual(parseGo('go x for force pushes standing 2h'), { verb: 'go', name: 'x', ms: 120 * MIN, scope: ['force pushes'] })
  for (const bad of ['go x standing', 'go x standing forever', 'go x standing 3h for everything', 'go x for pushes', 'go x standing 0h']) assert.equal(parseGo(bad)?.error !== undefined, true, bad)
  for (const no of ['go', 'go for it now', 'please go x', 'go x\nand more', 'going x', 'stop x please', '', null]) assert.equal(parseGo(no), null, String(no))
})

// Security review, 2026-12-10.
const standing = (w, extra) => { const s = w.g.askStanding({ name: 'lead', project: 'desk', room: 'r', session: 's1', ms: 8 * 60 * MIN, ...extra }); return s }
test('stop ends a go whose machine has a faster clock', t => {
  const w = world(t), s = standing(w), payload = JSON.stringify({ v: 1, at: w.clock.t + 4 * MIN, nonce: 'x', items: [{ id: s.id, hash: askHash(s) }] })
  w.g.receive({ device: 'd-cccccccccccc', go: 'grant', body: { payload, assertion: w.phone.sign(payload) } })
  assert.equal(w.check(), true)
  assert.equal(w.g.stop('lead'), 1); assert.equal(w.check({ tool_use_id: 'b' }), false)
  w.clock.t += 10 * MIN; assert.equal(w.check({ tool_use_id: 'c' }), false)
})
test('stop also ends a one-use go, and one asked under an earlier name', t => {
  const w = world(t), a = w.ask(), b = w.ask({ name: 'old-name' }); w.approve([a, b])
  assert.equal(w.g.stop('lead', ['s1']), 2)
  assert.equal(w.check(), false); assert.equal(w.g.status(b.id, 's1').verified, false)
  const c = w.ask(); w.clock.t += 1; w.approve([c]); assert.equal(w.check(), true, 'a go after the stop counts')
})
test('stop ends a go the session already claimed but has not run yet', t => {
  for (const stop of [w => w.g.stop('lead'), w => { w.g.receive({ device: 'd-cccccccccccc', go: 'stop', body: { name: 'lead', at: w.clock.t } }); return 1 }]) {
    const w = world(t), a = w.ask(); w.approve([a]); w.g.status(a.id, 's1', { use: true })
    assert.equal(w.g.status(a.id, 's1').status, 'used')
    w.clock.t += 1; assert.equal(stop(w), 1)
    assert.equal(w.check(), false); assert.equal(w.g.status(a.id, 's1').status, 'stopped')
  }
})
test('stop leaves a go alone once its command has run', t => {
  const w = world(t), a = w.ask(); w.approve([a]); assert.equal(w.check(), true)
  w.clock.t += 1; assert.equal(w.g.stop('lead'), 0); assert.equal(w.g.status(a.id, 's1').status, 'used')
})
test('removing a passkey ends every go it gave', t => {
  const w = world(t), a = w.ask(), s = standing(w); w.approve([a, s])
  w.g.removeKey(w.phone.id)
  assert.equal(w.check(), false); assert.equal(w.check({ command: 'git push' }), false); assert.equal(w.g.status(a.id, 's1').verified, false)
})
test('after the first passkey, a new one counts only once a trusted phone confirms it', t => {
  const w = world(t), p = testPhone({ host: 'pc.example.ts.net' }), raw = { id: p.id, key: p.key, host: p.host, origin: p.origin, name: 'x' }
  const k = w.g.proposeKey(raw); assert.equal(k.kind, 'key'); assert.equal(w.g.keys().length, 1)
  assert.throws(() => w.approve([k], p), /not trusted/i)
  w.approve([k]); assert.deepEqual(w.g.keys().map(x => x.id), [w.phone.id, p.id])
  for (const x of w.g.keys()) w.g.removeKey(x.id)
  assert.notEqual(w.g.proposeKey(raw), null, 'removing the last passkey does not open the door again')
  assert.equal(w.g.keys().length, 0)
  for (const bad of [null, {}, { ...raw, origin: 'http://pc.example.ts.net' }, { ...raw, host: 'evil.example' }, { ...raw, key: 'junk' }]) assert.throws(() => w.g.proposeKey(bad), /damaged/)
})
test('the first passkey on a machine is trusted as it is', t => {
  const w = world(t), dir = path.join(w.dir, 'fresh'), g = createGrants({ stateRoot: dir }), p = testPhone()
  assert.equal(g.proposeKey({ id: p.id, key: p.key, host: p.host, origin: p.origin, name: 'x' }), null); assert.equal(g.keys().length, 1)
})
test('another device cannot add a passkey here', t => {
  const w = world(t), p = testPhone(), key = { id: p.id, key: p.key, host: p.host, origin: p.origin, name: 'x' }
  w.g.receive({ device: 'd-cccccccccccc', go: 'ask', body: { id: 'g-aaaaaaaa', kind: 'key', device: 'd-cccccccccccc', name: 'set-up', project: 'set-up', session: 'set-up', key, created: w.clock.t } })
  const shown = w.g.list().find(x => x.kind === 'key'); w.approve([shown])
  assert.equal(w.g.keys().length, 1)
})
test('a standing go that arrives late runs for what is left; a one-use go does not', t => {
  const w = world(t), s = standing(w), a = w.ask(), late = x => { const payload = JSON.stringify({ v: 1, at: w.clock.t - 60 * MIN, nonce: 'x', items: [{ id: x.id, hash: askHash(x) }] }); return w.g.receive({ device: 'd-cccccccccccc', go: 'grant', body: { payload, assertion: w.phone.sign(payload) } }) }
  assert.match(late(a), /too late/); assert.equal(w.g.status(a.id, 's1').status, 'waiting')
  assert.equal(late(s), undefined); w.clock.t += 6 * 60 * MIN; assert.equal(w.check({ command: 'git push' }), true); w.clock.t += 61 * MIN; assert.equal(w.check({ command: 'git push' }), false)
})
test('a device cannot flood the list or send requests from the future', t => {
  const w = world(t), from = 'd-cccccccccccc', body = i => ({ id: 'g-' + 'aaaa' + [...String(1000 + i)].map(c => 'abcdefghij'[c]).join(''), kind: 'once', device: from, name: 'x', project: 'p', session: 's', action: 'y', commands: [], created: w.clock.t })
  assert.match(w.g.receive({ device: from, go: 'ask', body: { ...body(0), created: w.clock.t + 3600_000 } }), /future/)
  for (let i = 0; i < 230; i++) w.g.receive({ device: from, go: 'ask', body: body(i) })
  assert.equal(w.g.list().length, 200)
})
test('a refused go says why; use spends a go that lists commands too, and the guard still runs each once', t => {
  const w = world(t), a = w.ask(), payload = w.g.payload([{ id: a.id, hash: askHash(a) }])
  assert.match(w.g.receive({ device: 'd-cccccccccccc', go: 'grant', body: { payload, assertion: testPhone().sign(payload) } }), /not trusted/)
  w.approve([a])
  assert.equal(w.g.status(a.id, 's1', { use: true }).verified, true); assert.equal(w.g.status(a.id, 's1', { use: true }).verified, false)
  assert.equal(w.check(), true); assert.equal(w.check({ tool_use_id: 'u2' }), false)
})
test("the user's own standing request gets through an agent's 20 open requests", t => {
  const w = world(t); for (let i = 0; i < 20; i++) w.ask()
  assert.throws(() => w.ask(), /20 requests/); assert.equal(standing(w).kind, 'standing')
})

// Deny: unsigned like stop, since it can only hold work back.
const FROM = { device: 'd-cccccccccccc', device_name: 'x' }
test('a denied request says so with the reason, leaves the list, and can never be approved', t => {
  const w = world(t), a = w.ask(); assert.deepEqual(w.g.deny(a.id, 'use a branch'), { id: a.id, status: 'denied' })
  const s = w.g.status(a.id, 's1', { use: true })
  assert.equal(s.status, 'denied'); assert.equal(s.verified, false); assert.equal(s.reason, 'use a branch'); assert.match(s.note, /approves nothing/)
  assert.deepEqual(w.denied, [a.id]); assert.equal(w.g.list().length, 0); assert.equal(w.check(), false)
  assert.throws(() => w.approve([a]), /no longer open/); assert.throws(() => w.g.deny(a.id), /no longer open/)
  assert.deepEqual(w.g.withdraw(a.id, 's1'), { id: a.id, status: 'denied' }); assert.equal(w.g.status(a.id, 's1').status, 'denied')
  assert.deepEqual(w.sent.map(e => e.go), ['ask', 'deny']); assert.deepEqual(w.granted, [])
})
test('a standing request and a new phone key can be denied; an unknown or expired request cannot', t => {
  const w = world(t), s = standing(w), p = testPhone(), k = w.g.proposeKey({ id: p.id, key: p.key, host: p.host, origin: p.origin, name: 'x' })
  w.g.deny(s.id); w.g.deny(k.id)
  assert.equal(w.g.status(s.id, 's1').status, 'denied'); assert.equal('reason' in w.g.status(s.id, 's1'), false)
  assert.throws(() => w.approve([k]), /no longer open/); assert.equal(w.g.keys().length, 1)
  const a = w.ask(); w.clock.t += 25 * 60 * MIN
  for (const id of [a.id, 'g-nope', '__proto__', undefined]) assert.throws(() => w.g.deny(id), /no longer open/)
})
test('a reason is one line of plain text, 300 characters at most, and emoji are fine', t => {
  const w = world(t), reason = r => { const a = w.ask(); w.g.deny(a.id, r); return w.g.status(a.id, 's1').reason }
  assert.equal(reason(' not\nnow \u202e\u200b'), 'not now'); assert.equal(reason('no \u2764\ufe0f'), 'no \u2764')
  assert.equal([...reason('\u{1f600}'.repeat(400))].length, 300)
  for (const none of ['', '  ', '\u200b', null, 5, {}]) assert.equal(reason(none), undefined)
})
test('a deny from another device ends what has not run, and leaves what has', t => {
  const deny = (w, id, extra) => w.g.receive({ ...FROM, go: 'deny', body: { id, at: w.clock.t, reason: 'no', ...extra } })
  const w = world(t), waiting = w.ask(); deny(w, waiting.id); assert.equal(w.g.status(waiting.id, 's1').status, 'denied'); assert.deepEqual(w.denied, [waiting.id])
  deny(w, waiting.id, { reason: 'again' }); assert.equal(w.g.status(waiting.id, 's1').reason, 'no'); assert.equal(w.denied.length, 1)
  const unused = w.ask(); w.approve([unused]); deny(w, unused.id); assert.equal(w.check(), false); assert.equal(w.g.status(unused.id, 's1').status, 'denied')
  const claimed = w.ask(); w.approve([claimed]); w.g.status(claimed.id, 's1', { use: true }); deny(w, claimed.id); assert.equal(w.check(), false)
  const partly = w.ask({ commands: ['one', 'two'] }); w.approve([partly]); assert.equal(w.check({ command: 'one' }), true); deny(w, partly.id); assert.equal(w.check({ command: 'two' }), false)
  const ran = w.ask(); w.approve([ran]); assert.equal(w.check(), true); deny(w, ran.id); assert.equal(w.g.status(ran.id, 's1').status, 'used')
  for (const at of [0, -5]) { const x = w.ask(); w.approve([x]); deny(w, x.id, { at }); assert.equal(w.check({ tool_use_id: `at${at}` }), false, `a deny timed ${at}`) }
  const s = standing(w); w.approve([s]); assert.equal(w.check({ command: 'git push' }), true); deny(w, s.id); assert.equal(w.check({ command: 'git push' }), false)
})
test('a late or malformed deny leaves an approved key and an open request alone', t => {
  const w = world(t), p = testPhone(), k = w.g.proposeKey({ id: p.id, key: p.key, host: p.host, origin: p.origin, name: 'x' }); w.approve([k])
  w.g.receive({ ...FROM, go: 'deny', body: { id: k.id, at: w.clock.t } }); assert.equal(w.g.keys().length, 2)
  const a = w.ask(); for (const body of [null, {}, { id: a.id }, { id: a.id, at: 'now' }, { id: '__proto__', at: w.clock.t }]) w.g.receive({ ...FROM, go: 'deny', body })
  assert.equal(w.g.status(a.id, 's1').status, 'waiting')
})
test('two devices: a deny on one page wins over a go given on the other', t => {
  const mac = world(t), pc = world(t, { device: 'd-bbbbbbbbbbbb' }), a = pc.ask()
  mac.g.receive({ device: 'd-bbbbbbbbbbbb', device_name: 'pc', ...pc.sent.pop() }); mac.g.deny(a.id, 'no'); pc.approve([a])
  pc.g.receive({ device: 'd-aaaaaaaaaaaa', device_name: 'mac', ...mac.sent.pop() }); mac.g.receive({ device: 'd-bbbbbbbbbbbb', device_name: 'pc', ...pc.sent.pop() })
  assert.equal(pc.check(), false); assert.equal(pc.g.status(a.id, 's1').status, 'denied'); assert.equal(mac.g.list().length, 0)
})
test('a stop from another device with a zero timestamp still ends the go', t => {
  const w = world(t), a = w.ask(); w.approve([a]); w.g.receive({ ...FROM, go: 'stop', body: { name: 'lead', at: 0 } })
  assert.equal(w.check(), false); assert.equal(w.g.status(a.id, 's1').status, 'stopped')
})
