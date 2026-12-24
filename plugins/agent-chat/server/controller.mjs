import { wakes, readState, isBroadcast } from './message-policy.mjs'
import { unopenedDetail, unopenedRequestedDetail } from './unopened-tabs.mjs'
// Short words for the sender when a ring is held for a reason it can act on or wait out.
const heldDetail = {
  budget: 'Ring cap reached (30 per agent in a room, 120 per project, per 10 minutes). The mail waits; the next post or read after that rings it.',
  not_read_since_last_ring: 'Already rung and not read yet; the next ring names this mail too. Nothing to do.',
  write_uncertain: 'The ring may not have arrived. It is not sent again by itself, to avoid a duplicate. The mail waits; if no reply comes, a new post rings again once the tab reads its inbox or after 15 minutes.',
}
// One adapter outcome as the sender sees it: rung, queued, or held with a reason.
// Anything that failed after the write started is uncertain, whatever the adapter called it.
function view(outcome) {
  if (outcome.attempted !== false && outcome.status === 'rung') return { state: 'rung' }
  if (outcome.attempted !== false && outcome.status === 'accepted') return { state: 'queued' }
  const reason = outcome.attempted === false ? outcome.reason ?? 'unavailable' : 'write_uncertain'
  return { state: 'held', reason, detail: heldDetail[reason] ?? outcome.detail }
}
// A post causes one bounded delivery attempt. There is no idle timer or model loop.
// cancelGraceMs: how long a cancelled delivery gets to finish the step it's in. A Codex presence
// check can't be cancelled and takes up to 3 s, so the grace covers it.
export function createController({ store, adapters, dispatchTimeoutMs = 20_000, cancelGraceMs = 5_000 }) {
  return {
    // only: ring just this member (a script's direct mail must not ring the rest of the room).
    async dispatch(room, { only } = {}) {
      const skip = member => only !== undefined && member.agent.toLowerCase() !== String(only).toLowerCase()
      const results = []
      // Only an already registered logical Codex session can be rearmed. This
      // also repairs records closed by an older MCP-process liveness check on
      // an ordinary later post, without an MCP reconnect or model rejoin.
      let mail = store.roomMail(room), checked = false
      if (adapters.alive) for (const { member } of mail) {
        if (skip(member) || member.joined || member.left_reason !== 'session_closed' || member.session.runtime !== 'codex' || !Object.values(member.deliveries).some(receipt=>receipt.status==='pending')) continue
        checked = true
        try {
          if (await adapters.alive(member.session, store.projectRoot)) {
            const { serverPid, serverStart, ...session } = member.session
            store.join({ room, agent: member.agent, session })
          }
        } catch { /* Unknown presence retains mail without granting a new owner. */ }
      }
      // The presence checks above took time; without one, what was read is still current.
      if (checked) mail = store.roomMail(room)
      await Promise.all(mail.filter(({ member }) => member.joined && !skip(member)).map(async ({ member, inbox }) => {
        const identity = { room, agent: member.agent, sessionId: member.session.id, participantId:member.participant_id }
        const pending = inbox.filter(message => message.delivery.status === 'pending' && wakes(message))
        // FYI mail never rings; the next real ring counts it, by ID only.
        const quiet = inbox.filter(message => !wakes(message) && readState(message.delivery.status) === 'unread')
        const fyi = quiet.length ? { fyi: { count: quiet.length, message_ids: quiet.slice(0, 50).map(message => message.id) } } : {}
        // One doorbell directs the receiver to the entire durable inbox.
        if (!pending.length) return
        const { ids, held, claim_id: claimId } = store.claim({ ...identity, message_ids: pending.map(message => message.id), explain: true })
        if (!ids.length) {
          const reason = held ?? 'unavailable'
          results.push({ agent: member.agent, state: 'held', reason, detail: heldDetail[reason] })
          return
        }
        let outcome, timer
        const cancellation = new AbortController()
        try {
          const delivery = adapters.deliver({ session: member.session,
            messages: pending.filter(message => ids.includes(message.id)), ...fyi, room, project: store.project,
            agent: member.agent, projectRoot: store.projectRoot, signal:cancellation.signal })
          outcome = await Promise.race([delivery, new Promise(resolve => { timer = setTimeout(() => { cancellation.abort(); resolve(null) }, dispatchTimeoutMs) })])
          // Cancelled at the deadline, an adapter that sent nothing yet answers at once. Recording
          // that as notified would hold the member silent for the whole ring-claim window.
          if (outcome === null) {
            const settled = await Promise.race([delivery, new Promise(resolve => { timer = setTimeout(resolve, cancelGraceMs, null) })])
            outcome = settled?.attempted === false ? settled : { status: 'pending', detail: 'Delivery deadline reached; outcome uncertain, mail kept.' }
          }
        } catch { outcome = { status: 'pending', detail: 'Delivery outcome uncertain; mail kept.' } }
        finally { clearTimeout(timer) }
        // Uncertain writes are not retried automatically: they stay dispatching under their claim,
        // which holds back further rings like a notified one. A receiver can still fetch and ack.
        // An explicit retry can duplicate a doorbell, never a canonical message ID.
        let result = view(outcome)
        // A dead process whose restored tab isn't opened yet: say so, so the sender doesn't take it for gone.
        // Direct mail asks Terminal Resume to resume that tab; a broadcast never does, so one urgent
        // post to a room of unopened lanes can't start them all.
        if (outcome.offline && result.reason === 'closed') try {
          if (store.isUnopened?.(member.session)) {
            const asked = pending.some(message => !isBroadcast(message.to)) && store.requestResume?.(member.session) !== 'unavailable'
            result = { state: 'held', reason: 'unopened', detail: asked ? unopenedRequestedDetail : unopenedDetail }
          }
        } catch {}
        try {
          const status = outcome.attempted === false ? 'pending' : result.state === 'held' ? 'dispatching' : 'notified'
          const updated = store.updateDelivery({ ...identity, message_ids: ids, expected_claim_id: claimId, status, outcome: { ...result, detail: result.state === 'held' ? (result.reason === 'unopened' ? result.detail : outcome.detail) : undefined }, release_claim: outcome.attempted === false })
          if (outcome.offline && updated.length) store.deactivateSession(member.session.id, member.session)
        } catch {
          // Membership may have left while native I/O was active. Claimed records remain durable.
        }
        results.push({ agent: member.agent, message_ids: ids, ...result })
      }))
      return results
    },
    retry(identity, message_ids) {
      store.updateDelivery({ ...identity, message_ids, status: 'pending' })
      return this.dispatch(identity.room)
    },
  }
}
