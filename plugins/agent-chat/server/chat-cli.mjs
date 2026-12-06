#!/usr/bin/env node
import './runtime.mjs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sessionMail, sessionNames, nameOwner } from './session-mail.mjs'
import { recordHandoffs } from './handoffs.mjs'
import { identifier } from './store-files.mjs'
import { distribution } from './distribution.mjs'

// Agent-chat from a shell, for scripts that run outside a tab (the handoff and close-self scripts):
//   chat-cli.mjs unread --session <launch or conversation id> [--json]
//     every name the session held, the rooms it is joined in now, and its open direct mail, in
//     every project. Read-only, no MCP and no join; works after a /clear.
//   chat-cli.mjs owner <name> [--project <project>] [--json]
//     who holds a name now, following handoffs. Read-only.
//   chat-cli.mjs handoff --session <id> [--to <name>] [--json]
//     record that the session handed off to <name>, or closed itself for good without --to. Post
//     then refuses its names and points to the successor; a later join under a name clears it.
//     The one command that writes (handoffs.json). Lists under damaged any project it couldn't read.
// Exit 0 with the answer, 2 for a usage error, 1 when the lookup itself failed (callers: unknown).
const USAGE = 'usage: chat-cli.mjs unread --session <id> [--json] | owner <name> [--project <p>] [--json] | handoff --session <id> [--to <name>] [--json]'
function options(argv) {
  const [command, ...rest] = argv, flags = {}, positional = []
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--json') flags.json = true
    else if (['--session', '--to', '--project'].includes(rest[i]) && rest[i + 1] !== undefined) flags[rest[i].slice(2)] = rest[++i]
    else if (rest[i].startsWith('--')) throw Object.assign(new Error(USAGE), { usage: true })
    else positional.push(rest[i])
  }
  return { command, flags, positional }
}
const sessionId = value => {
  if (typeof value !== 'string' || !value || value.length > 300 || /[\s/\\]/.test(value)) throw Object.assign(new Error('invalid --session'), { usage: true })
  return value
}
export function run(argv, { env = process.env } = {}) {
  const { command, flags, positional } = options(argv)
  const root = env.AGENT_CHAT_ROOT || path.join(os.homedir(), ...distribution.chatRoot)
  const stateRoot = env.AGENT_CHAT_STATE_ROOT || path.join(os.homedir(), '.local', 'state', 'agent-chat')
  if (command === 'unread' && !positional.length) {
    const result = sessionMail({ root, stateRoot, session: sessionId(flags.session) })
    if (flags.json) return JSON.stringify(result, null, 2)
    return [`Names: ${result.names.join(', ') || 'none'}`,
      `Joined: ${result.joined.map(row => `${row.project}/${row.room} as ${row.name}`).join(', ') || 'none'}`,
      `Open mail: ${result.open.length}`,
      ...result.open.map(row => `- ${row.project}/${row.room}, to ${row.to} from ${row.from} at ${row.ts} (id ${row.id})`),
      ...(result.damaged ? [`Unreadable: ${result.damaged.map(row => row.room ? `${row.project}/${row.room}` : row.project).join(', ')}`] : [])].join('\n')
  }
  if (command === 'owner' && positional.length === 1) {
    identifier(positional[0], 'name'); if (flags.project !== undefined) identifier(flags.project, 'project')
    const rows = nameOwner({ root, stateRoot, name: positional[0], project: flags.project })
    if (flags.json) return JSON.stringify(rows, null, 2)
    if (!rows.length) return `${positional[0]}: not known in ${flags.project ?? 'any project'}`
    return rows.map(row => `${row.project}: ${row.chain.length ? row.chain.map(step => `${step.name} ${step.to ? `handed off to ${step.to}` : 'closed itself'} on ${String(step.at).slice(0, 10)}`).join(', ') + '. ' : ''}` +
      (row.holder ? `${row.holder}${row.current_name ? ` (now ${row.current_name})` : ''} is ${row.status}${row.devices ? ` on ${row.devices.join(', ')}` : ''}${row.rooms.length ? ` in ${row.rooms.join(', ')}` : ''}` : 'no successor')).join('\n')
  }
  if (command === 'handoff' && !positional.length) {
    if (flags.to !== undefined) identifier(flags.to, 'to')
    const to = flags.to ?? null
    const { held, damaged } = sessionNames({ root, stateRoot, session: sessionId(flags.session) })
    // A successor under the same name takes it over as today: that name gets no record.
    const entries = held.flatMap(({ project, names, participants }) => names.filter(name => !to || name.toLowerCase() !== to.toLowerCase()).map(name => ({ project, name, to, by: participants })))
    const recorded = recordHandoffs(stateRoot, entries).map(({ by, ...row }) => row)
    if (flags.json) return JSON.stringify({ recorded, ...(damaged.length ? { damaged } : {}) }, null, 2)
    return [recorded.length ? recorded.map(row => `${row.project}/${row.name}: ${row.to ? `handed off to ${row.to}` : 'closed itself'}`).join('\n') : 'No names to record.',
      ...(damaged.length ? [`Unreadable, names there not recorded: ${damaged.map(row => row.room ? `${row.project}/${row.room}` : row.project).join(', ')}`] : [])].join('\n')
  }
  throw Object.assign(new Error(USAGE), { usage: true })
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.stdout.write(run(process.argv.slice(2)) + '\n') }
  catch (error) {
    process.stderr.write((error.usage ? error.message : `agent-chat: ${String(error?.message ?? error).slice(0, 200)}`) + '\n')
    process.exitCode = error.usage ? 2 : 1
  }
}
