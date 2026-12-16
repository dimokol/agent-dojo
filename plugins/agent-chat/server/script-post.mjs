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
// - the room must exist and stay on this machine: the hub passes on only names this device holds,
//   so a shared room would keep a script's post in the outbox until it is given up on;
// - the recipient must be a name seen in the project;
// - the sender is not a member, never joins, and may not use a name a session
//   holds or held in the project (so it can't speak as a lane or a person),
//   nor one a session on another device holds, nor a name agent-chat itself uses;
// - it rings only the recipient, never the rest of the room;
// - a name that handed off is followed to its successor (a script can't reread a refusal and retry),
//   a name that closed with no successor is refused.
// Returns { message_id, to, delivery[, note] }. Throws with .usage for bad input.
// Names agent-chat's own notes go out under, such as the phone-approval wake.
const RESERVED = new Set(['approvals', 'agent-chat'])
const usage = message => Object.assign(new Error(message), { usage: true })
export async function scriptPost({ root, stateRoot, env = process.env, project, room, from, to, message, fyi = false, adapters }) {
  for (const [value, label] of [[project, 'project'], [room, 'room'], [from, 'from'], [to, 'to']]) {
    if (typeof value !== 'string' || !value) throw usage(`post needs --${label}`)
    identifier(value, label)
  }
  if (isBroadcast(to) || isBroadcast(from)) throw usage('post sends direct mail only; --to names one peer')
  if (RESERVED.has(from.toLowerCase())) throw usage(`--from ${from} is reserved for agent-chat's own notes; a script posts under a name of its own`)
  if (typeof message === 'function') message = message()     // stdin, read only once the flags pass
  if (typeof message !== 'string' || !message.trim()) throw usage('post needs a message (--message or stdin)')
  const projectRoot = projectRootOf({ root, project })
  if (!projectRoot) throw new Error(`project ${project} was not found. Nothing was sent.`)
  const store = createStore({ root, projectRoot, stateRoot,
    unopened: () => unopenedSnapshot({ dir: env.AGENT_CHAT_UNOPENED_DIR || defaultUnopenedDir() }),
    requestResume: session => requestResume(session, { dir: env.AGENT_CHAT_RESUME_REQUESTS_DIR || resumeRequestsDir() }) })
  const rooms = store.listRooms().filter(row => !row.damaged).map(row => row.room)
  if (!rooms.includes(room)) throw new Error(`room ${room} does not exist in ${project}. Nothing was sent.`)
  if (store.sharedRoom(room)) throw new Error(`room ${room} is shared across devices, and the hub passes on only names this device's sessions hold; a script posts to a room on this machine only. Nothing was sent.`)
  // A script must not speak as a lane or a person: a --from that a session holds or held here is refused.
  const lower = from.toLowerCase(), records = readHandoffs(stateRoot).projects[store.project]
  if (store.ownerName(from) || store.memberships().some(member => member.agent.toLowerCase() === lower) ||
      Object.hasOwn(records ?? {}, lower) || Object.values(records ?? {}).some(record => String(record?.to ?? '').toLowerCase() === lower) ||
      rooms.some(name => store.remoteMembers(name).some(row => String(row.alias).toLowerCase() === lower)))
    throw new Error(`${from} is a participant's name in ${project}; a script posts under a name of its own. Nothing was sent.`)
  // Mail to a name nobody here has used would wait for good.
  const toLower = to.toLowerCase()
  if (!store.ownerName(to) && !store.memberships().some(member => member.agent.toLowerCase() === toLower) && !Object.hasOwn(records ?? {}, toLower))
    throw new Error(`there is no session named ${to} in ${project}. Nothing was sent.`)
  let target = to, note
  const chain = records ? handoffChain(records, to, (name, record) => !store.handoffApplies(name, record)) : []
  if (chain.length) {
    if (!chain.at(-1).to) throw new Error(handoffRefusal(chain))
    target = chain.at(-1).to
    // A successor that hasn't joined yet gets the mail when it does; one on another device never would.
    const remote = new Set(rooms.flatMap(name => store.remoteMembers(name).map(row => String(row.alias).toLowerCase())))
    if (remote.has(target.toLowerCase()) && !store.memberships().some(member => member.agent.toLowerCase() === target.toLowerCase()))
      throw new Error(`${to} handed off to ${target}, a session on another device; a script posts to a room on this machine only. Nothing was sent.`)
    note = `${to} handed off; sent to ${target}`
  }
  const posted = store.post({ room, from, to: target, message, ...(fyi ? { fyi: true } : {}) })
  const ring = adapters ?? createAdapters({ stateRoot, verifiedClaudeVersion: (version, options) => isVerifiedVersion(version, { ...options, env }),
    wake: wakeMode(env), wakeDir: defaultWakeDir(env) })
  let delivery
  try {
    delivery = (await createController({ store, adapters: ring }).dispatch(room, { only: store.ownerName(target) ?? target }))
      .filter(row => row.agent?.toLowerCase() === (store.ownerName(target) ?? target).toLowerCase())
      .map(({ agent, state, reason }) => ({ agent, state, ...(reason ? { reason } : {}) }))
  } catch { delivery = [{ agent: target, state: 'held', reason: 'not_run' }] }
  if (!delivery.length) delivery = [{ agent: target, state: fyi ? 'queued' : 'held', ...(fyi ? {} : { reason: 'not_rung_now' }) }]
  return { message_id: posted.message_id, to: target, delivery, ...(note ? { note } : {}) }
}
