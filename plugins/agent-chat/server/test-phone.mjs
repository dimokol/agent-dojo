// For tests: a phone with one passkey, as WebAuthn answers look on the wire.
import crypto from 'node:crypto'
const h = x => crypto.createHash('sha256').update(x).digest(), e = x => Buffer.from(x).toString('base64url')
export function testPhone({ host = 'mac.example.ts.net', alg = 'ec' } = {}) {
  const origin = `https://${host}`
  const pair = alg === 'ec' ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const id = e(crypto.randomBytes(16)), key = e(pair.publicKey.export({ type: 'spki', format: 'der' }))
  const auth = (flags, on = host) => Buffer.concat([h(on), Buffer.from([flags]), Buffer.alloc(20)])
  const client = (type, challenge, extra) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...extra }))
  return { id, key, host, origin,
    create: (challenge, { flags = 0x45, ...extra } = {}) => ({ id, key, auth: e(auth(flags)), client: e(client('webauthn.create', challenge, extra)) }),
    sign: (payload, { flags = 0x05, on = host, ...extra } = {}) => { const c = client('webauthn.get', e(h(payload)), extra), a = auth(flags, on); return { id, auth: e(a), client: e(c), sig: e(crypto.sign('sha256', Buffer.concat([a, h(c)]), pair.privateKey)) } } }
}
