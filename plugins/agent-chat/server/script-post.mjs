import { createStore } from './store.mjs'
import { createController } from './controller.mjs'
import { createAdapters } from './adapters.mjs'
import { identifier } from './store-files.mjs'
import { isBroadcast } from './message-policy.mjs'
import { projectRootOf } from './other-projects.mjs'
import { readHandoffs, handoffChain, handoffRefusal } from './handoffs.mjs'
import { isVerifiedVersion } from './claude-versions.mjs'
import { defaultWakeDir, wakeMode } from './wake-ring.mjs'
import { unopenedSnapshot, unopenedDir as defaultUnopenedDir, resumeRequestsDir, requestResume } from './unopened-tabs.mjs'

// Direct mail from a script that is not a tab (2026-12-16, for slots: a freed heavy-job slot mails
// the next waiting lane). Same store, same controller and adapters as the MCP post, so delivery, ring
// caps and held mail behave the same. Kept narrow on purpose:
// - direct mail only, so a script can never wake a whole room;
// - the room must exist, the sender is not a member and never joins;
// - a name that handed off is followed to its successor (a script can't reread a refusal and retry),
//   a name that closed with no successor is refused.
// Returns { message_id, to, delivery[, note] }. Throws with .usage for bad input.
const usage = message => Object.assign(new Error(message), { usage: true })
export async function scriptPost({ root, stateRoot, env = process.env, project, room, from, to, message, fyi = false, adapters }) {
  for (const [value, label] of [[project, 'project'], [room, 'room'], [from, 'from'], [to, 'to']]) {
    if (typeof value !== 'string' || !value) throw usage(`post needs --${label}`)
    identifier(value, label)
  }
  if (isBroadcast(to) || isBroadcast(from)) throw usage('post sends direct mail only; --to names one peer')
  if (typeof message === 'function') message = message()     // stdin, read only once the flags pass
  if (typeof message !== 'string' || !message.trim()) throw usage('post needs a message (--message or stdin)')
  const projectRoot = projectRootOf({ root, project })
  if (!projectRoot) throw new Error(`project ${project} was not found. Nothing was sent.`)
  const store = createStore({ root, projectRoot, stateRoot,
    unopened: () => unopenedSnapshot({ dir: env.AGENT_CHAT_UNOPENED_DIR || defaultUnopenedDir() }),
    requestResume: session => requestResume(session, { dir: env.AGENT_CHAT_RESUME_REQUESTS_DIR || resumeRequestsDir() }) })
  if (!store.listRooms().some(row => row.room === room && !row.damaged)) throw new Error(`room ${room} does not exist in ${project}. Nothing was sent.`)
  let target = to, note
  if (!store.sharedRoom(room)) {
    const records = readHandoffs(stateRoot).projects[store.project]
    const chain = records ? handoffChain(records, to, (name, record) => !store.handoffApplies(name, record)) : []
    if (chain.length) {
      if (!chain.at(-1).to) throw new Error(handoffRefusal(chain))
      target = chain.at(-1).to
      note = `${to} handed off; sent to ${target}`
    }
  }
  const posted = store.post({ room, from, to: target, message, ...(fyi ? { fyi: true } : {}) })
  const ring = adapters ?? createAdapters({ stateRoot, verifiedClaudeVersion: (version, options) => isVerifiedVersion(version, { ...options, env }),
    wake: wakeMode(env), wakeDir: defaultWakeDir(env) })
  let delivery
  try {
    delivery = (await createController({ store, adapters: ring }).dispatch(room))
      .filter(row => row.agent?.toLowerCase() === (store.ownerName(target) ?? target).toLowerCase())
      .map(({ agent, state, reason }) => ({ agent, state, ...(reason ? { reason } : {}) }))
  } catch { delivery = [{ agent: target, state: 'held', reason: 'not_run' }] }
  if (!delivery.length) delivery = [{ agent: target, state: fyi ? 'queued' : 'held', ...(fyi ? {} : { reason: 'not_rung_now' }) }]
  return { message_id: posted.message_id, to: target, delivery, ...(note ? { note } : {}) }
}
