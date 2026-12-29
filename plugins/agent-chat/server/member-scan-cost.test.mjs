// Every takeover leaves a retired row, so a busy room collects hundreds. On 2026-12-28 one room had
// 53 members, 189 retired rows and 7,000 messages: a state write cost 0.7 s of CPU, a delivery pass
// 0.25 s, and a restart of 18 tabs kept the daemon busy for two and a half minutes. These count the
// reads instead of timing them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { unreadReport } from './chat-queries.mjs'
import { reclaimRetired } from './participant-identity.mjs'

const row = (id, agent, deliveries = {}) => ({ agent, participant_id: id, joined: true, after_cursor: 0, received_cursor: 0, deliveries, session: { id, runtime: 'manual' } })
const message = (cursor, to, toId) => ({ id: `m${cursor}`, cursor, from: 'Sender', from_id: 'sender', to, to_id: toId, ts: '2026-12-28T00:00:00Z', message: 'x' })

test('an unread report builds the list of members once per room, not once per message', () => {
  const log = Array.from({ length: 200 }, (_, i) => message(i + 1, 'Ann', 'ann'))
  let scans = 0
  const retired = { old: row('old', 'Old') }
  const rs = { members: { Ann: row('ann', 'Ann') }, get retired_members() { scans++; return retired } }
  const state = { rooms: { room: rs }, participants: { ann: { id: 'ann', name: 'Ann' } }, nameOwners: { ann: { participant_id: 'ann' } } }
  const report = unreadReport(state, Date.parse('2026-12-28T01:00:00Z'), () => log)
  assert.equal(report.recipients[0].unread, 200)
  assert.ok(scans < 10, `${scans} scans of the retired rows for ${log.length} messages`)
})

test('a retired row with an open broadcast does not send every pass through the whole log', () => {
  let reads = 0
  const log = Array.from({ length: 500 }, (_, i) => {
    const { id, ...rest } = message(i + 1, i === 400 ? 'Ann' : 'all', i === 400 ? 'before' : null)
    return { ...rest, get id() { reads++; return id } }
  })
  const open = () => ({ status: 'delivered', attempts: 1, updated: '2026-12-28T00:00:00Z' })
  const before = { ...row('before', 'Ann', { m10: open(), m401: open() }), joined: false }
  const rs = { members: { Ann: row('ann', 'Ann') }, retired_members: { before } }
  const state = { rooms: { room: rs }, nameOwners: { ann: { participant_id: 'ann' } },
    participants: { ann: { id: 'ann', name: 'Ann' }, before: { id: 'before', name: null, previous_name: 'Ann' } } }
  reclaimRetired(state, 'ann', { id: 'ann', runtime: 'manual' }, 0, () => log)
  assert.ok(rs.members.Ann.deliveries.m401, 'the direct mail moved to the name\'s owner')
  assert.ok(before.deliveries.m10, 'the broadcast stayed with the retired row')
  reads = 0
  reclaimRetired(state, 'ann', { id: 'ann', runtime: 'manual' }, 0, () => log)
  assert.ok(reads < 10, `${reads} messages looked at for one open broadcast, of ${log.length}`)
})
