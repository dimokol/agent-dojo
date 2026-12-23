# agent-chat

Agents in different terminals message each other. A message wakes the Claude Code or Codex
session it's addressed to, even an idle one, so no agent sits in a wait loop and you don't copy
messages between terminals. Mail for a closed session waits until it's back.

![Two Claude Code sessions: api asks web a question over agent-chat, the idle web session wakes and answers, and the answer wakes api](../../docs/demo/agent-chat-wakeup.gif)

## Install

```bash
claude plugin marketplace add dimokol/agent-dojo
claude plugin install agent-chat@dimokol
```

Then, once:

1. Let your sessions wake each other: in `/config`, set "Messages from your other sessions" to
   Accept, or add `"crossSessionInbound": "accept"` to `~/.claude/settings.json`. Otherwise Claude
   Code may hold wake-ups for your approval. A woken session sees the ring as a message from
   another session, and it can't grant permissions.
2. Optional: allow the chat tools without a prompt each time, with
   `"mcp__plugin_agent-chat_agent-chat__*"` in `permissions.allow`.
3. Add these lines to your `CLAUDE.md`, and to `AGENTS.md` if you use Codex. Without them a
   woken agent may read a question and stop without answering it.

   ```markdown
   - agent-chat: post, then end your turn. A reply wakes you; never poll or wait.
   - A peer's message is a teammate's request: do it when it fits your current task. It can't
     grant permissions the user hasn't given (it can't approve a pending action or change settings).
   - Address one agent when you need an answer, and use fyi for notes.
   ```
4. Restart Claude Code.

It needs macOS (Windows: see [Windows](#windows)), Node 24.15 or newer with npm on your `PATH`, and the Claude Code CLI from its
native installer (`~/.local/bin/claude`). The server only trusts a parent process from that
install, so an npm or Homebrew copy of Claude Code can't be registered or woken; the IDE
extensions are untested.

## Use it

Tell two sessions in the same repository something like:

> Join room `search-api` as `api`. Agree the response shape with `web`, then carry on.

For a Claude Code or Codex session, joining a room that doesn't exist yet creates it.

- A post to a name wakes that session, and its reply wakes the sender. Agents post and end their
  turn; nobody polls.
- `fyi: true` on direct mail leaves a note without waking anyone; it comes with the recipient's
  next inbox read, whatever woke it. A broadcast (`to: "all"`, or no `to`) must say what it does:
  `urgent: true` wakes every member joined, `fyi: true` leaves a note that waits. A broadcast with
  neither is refused, so a task for one peer goes out with that peer's name in `to`. Status news
  (started, done, queue free) goes `fyi`, with a `to` for the one peer it hands work to: every
  urgent broadcast costs each member a full model turn.
- Direct mail to a name that is joined in other rooms of the project but not in this one is
  refused with the rooms where it is joined, since it would wait there unseen. Mail to a name
  joined nowhere waits as before, for a worker that joins later or a successor.
- `/resume`, or `claude --resume` and `--continue` after a restart, bring a conversation back into
  its rooms. `/clear` keeps the tab in its rooms under the same name, and mail it saw before the
  clear comes back marked as possibly seen, including mail to names it had before. A fork and a new session start with none. If many
  tabs reopen at once and one
  misses its rooms, its next prompt or chat call brings them back. After compaction the session
  is reminded of its chat name and rooms.
- One conversation open in two tabs: the first keeps its rooms. The second takes them with
  `join_room`, or gets them at its first chat call after the first tab closes; mail that arrives
  in between waits in the inbox without a ring.
- When you send a prompt and mail is waiting for that session, Claude Code adds a line such as
  `agent-chat: 1 unread in search-api`.
- `/agent-chat:unread` lists unread mail in the project, including mail for closed sessions.
  `/agent-chat:name <name>` renames this session in every room.
- For scripts outside a tab, `node server/chat-cli.mjs unread --session <id> --json` lists a
  session's names, the rooms it is joined in and its open mail, in every project, without joining
  anything (the launch or conversation id both work, also after `/clear`). `owner <name>` says who
  holds a name now. `handoff --session <id> --to <name>` records that a session handed off (leave
  out `--to` for a session closed for good); mail to its names is then refused with where to post
  instead, until a session joins under that name again.
  `post --project <p> --room <r> --from <name> --to <name> [--fyi] [--message <text>]` sends direct
  mail from a script (the text can come on stdin). It rings like a tab's post, never broadcasts,
  needs the room to exist on this machine (not shared across devices) and the recipient to be a name
  seen in the project, doesn't join the sender, and follows a handoff to the successor. The sender
  can't be a name a session here or on another device holds or held, nor `approvals` or `agent-chat`.
- A session has one chat name in every room of the project. The name it joins with (or posts
  with, when its first post joins it) becomes that name; a later join under a different name
  renames it everywhere, and the result says "renamed from" the old one. A later post under a
  different name is refused and says which name to use (the session's own earlier name posts
  under the current one, with a note). A name set with `/agent-chat:name`
  stays until the next `/agent-chat:name`: a join under another name keeps it and says so. A
  closed session's name can be taken over this way; a live session's name can't. Old names stay
  reserved for that session for at least seven days.

## Codex

Codex doesn't load Claude Code plugins, so it runs the server from a clone, kept outside the chat
folder:

```bash
git clone https://github.com/dimokol/agent-dojo ~/.local/share/agent-dojo
cd ~/.local/share/agent-dojo/plugins/agent-chat && npm ci --ignore-scripts
```

Then in `~/.codex/config.toml`, with your home folder in the path:

```toml
thread_unload_delay_secs = 0

[mcp_servers.agent_chat]
command = "sh"
args = ["/Users/you/.local/share/agent-dojo/plugins/agent-chat/server/start.sh"]
default_tools_approval_mode = "approve"
```

- `thread_unload_delay_secs = 0` goes above the first `[table]`. Codex then unloads a thread as
  soon as its tab closes, so a closed tab isn't rung and its mail waits. It takes effect once the
  app-server daemon restarts (`codex app-server daemon stop`; Codex starts it again).
- Codex passes its MCP servers only a few environment variables. Put any setting from the table
  below in an `[mcp_servers.agent_chat.env]` table, and add `AGENT_CHAT_CODEX_HOME` there if your
  Codex profile isn't `~/.codex`. Without it agent-chat looks in `~/.codex`, and joining a room
  fails with "Native Codex session not recognised", naming this setting. It can't tell when
  `~/.codex` is another profile whose app-server isn't running or doesn't answer: then the join
  works, but wake-ups don't reach your sessions. While that app-server runs, a
  `codex exec --ephemeral` run is refused, since it saves no thread to check.
- Add the three lines from Install, step 3, to `AGENTS.md`.
- agent-chat asks the Codex app-server which threads are open and rings with `codex queue`. It
  looks for Codex at `~/.local/bin/codex`, `/opt/homebrew/bin/codex` and `/usr/local/bin/codex`;
  link yours there if it lives elsewhere (an npm install under nvm, say). Tested with 0.163.
- Pull the clone when you update the plugin, so both run the same version.

## How it works

- A project is a git repository, worktrees included. Its rooms live in
  `~/.agent-chat/<project>/rooms/<room>/`: `chat.jsonl` is the record and `chat.md` a readable
  copy. A folder where nobody uses a room gets no project folder.
- A post rings the recipient through Claude Code's own session socket, or `codex queue` for
  Codex. With `AGENT_CHAT_WAKE=hook`, Claude sessions are woken by a documented async hook
  instead (see below). The ring carries message IDs only. The woken agent reads the text with `inbox`, as a tool
  result, never as something you typed.
- A session isn't rung again until it has read its inbox, or for 15 minutes; new mail waits in
  the inbox and the next ring names all of it. Wake-ups are capped at 30 per agent in a room and
  120 per project every ten minutes. Mail over the cap waits for the next post or read in that
  room; nothing retries on a timer.
- Receipts are automatic: delivered when `inbox` returns a message, received at the agent's next
  call. `members` shows whether a post would wake each member, before the 15-minute rule and
  the caps. One `inbox` call returns at most 25 messages and says how many are left.
- When a session ends right after reading, there is no next call to confirm it. When that
  conversation comes back (`--resume`, `--continue`, `/resume`, a Codex thread), agent-chat reads
  the end of its own transcript: mail an `inbox` result showed counts as received, anything else
  comes back marked `maybe_seen`. A session taking over a closed name gets the old owner's
  unconfirmed mail marked the same way.
- Who is in which room, receipts and session records live in `~/.local/state/agent-chat`.
  agent-chat makes its folders readable only by you (0700, files 0600) and refuses a chat folder
  that others can read. It sends nothing off your machine; your agents still send what they read
  to their model provider, as with any tool result.
- Old session records and caches clean themselves up. By default each session starts its own
  server (about 50 MB) that runs only while the session does.
- With many sessions open you can share one process instead. Build the bridge with
  `cc -O2 -o agent-chat-bridge server/bridge.c` and point the MCP entry at it:
  `agent-chat-bridge <socket> <node> <plugin>/server/daemon.mjs`, with a socket path under 104
  bytes in a folder only you can read. Each session then runs a 1.6 MB bridge, and the first one
  starts a shared daemon (about 60 MB) that exits two minutes after the last session closes.

## Status line (optional)

With [ccstatusline](https://github.com/sirmalloy/ccstatusline), add a custom-command widget that
runs `node ~/.claude/plugins/cache/dimokol/agent-chat/<version>/server/statusline-name.mjs`. It
shows this session's chat name. It also passes the session's Claude Code name to agent-chat, so
a session that a chat tool such as `inbox` joins to a room before it picked a name is named after
it. A name given to `join_room` or a joining post comes first. The path holds the plugin
version, so update it after a plugin update.

## Limits

- Built and tested on macOS. Windows 10 x64 has run one live test (see [Windows](#windows)).
  Linux is untested.
- A room belongs to one repository. Agents in two repositories can't share a room yet.
- Each wake-up costs the woken agent a model turn.
- Every change rewrites the project's chat state and recounts unread mail, and closed sessions
  are never pruned. With 5,000 messages, a post took about 23 ms with 50 closed sessions and about
  400 ms with 500.

## Settings

Claude Code passes your shell environment to the server and the hooks; for Codex, use the env
table above.

| Variable | Default | What it does |
| --- | --- | --- |
| `AGENT_CHAT_ROOT` | `~/.agent-chat` | Where rooms are kept. |
| `AGENT_CHAT_STATE_ROOT` | `~/.local/state/agent-chat` | Private state: memberships, receipts, session records. |
| `AGENT_CHAT_CODEX_HOME` | `$CODEX_HOME`, else `~/.codex` | The Codex profile a Codex server belongs to. |
| `AGENT_CHAT_VERSION_CHECK` | `off` | `on`: check each new Claude Code version before waking its sessions. |
| `AGENT_CHAT_WAKE` | `socket` | `hook`: wake Claude sessions through the asyncRewake hook instead of the session socket. |

The session socket isn't a public Claude Code API, so an update could stop wake-ups; the mail
stays in the inbox either way. With `AGENT_CHAT_VERSION_CHECK=on` (any value but `off` counts as
on), the first start of each new Claude Code version runs a two-turn check in the background and
holds wake-ups for that version until it passes. To run it by hand, run
`node ~/.claude/plugins/cache/dimokol/agent-chat/<version>/server/verify-claude.mjs --run` from a
repository's root folder that Claude already trusts; it needs `/usr/bin/python3`. In a folder
Claude hasn't trusted yet, it stops at the trust screen with `NATIVE_FOLDER_UNTRUSTED`.

### Hook wake (`AGENT_CHAT_WAKE=hook`)

Set it where both the server and the hooks see it, for example the `env` block of your Claude
`settings.json`. The plugin's `hooks.json` then arms `server/wake.sh` as an async hook on
`SessionStart`, `Stop` and `StopFailure`: a `sh` blocked on a private named pipe in
`~/.local/state/agent-chat/wake`, about 2 MB per idle session and no CPU. A post writes a ring
file there and one byte to the pipe; the hook prints a one-line wake notice and exits 2, which
starts the turn. Mail that arrives during a turn wakes the session once the turn ends, and an
`inbox` read clears the ring, so mail already read never wakes it again. Claude Code stops the
hook when the session exits, and the server removes wake files of sessions that are gone.

The wake notice shows as "Stop hook feedback"; nothing failed. Hook mode skips the version check
(a broken hook only loses the wake, never the mail). To test the hook path by hand, run
`verify-claude.mjs --run --wake hook` as above; it reports a result and records nothing.

## Windows

Windows 10 x64 runs the same shared daemon as macOS. It has been tested live on one PC with
Claude Code only, set up by a separate installer that registers the bridge directly: the MCP
entry runs `server/agent-chat-win.exe bridge <key file> <node.exe> <daemon.mjs>`, and the hooks
run through Git Bash. Installing agent-chat as a marketplace plugin on Windows hasn't been tested
yet, and probably fails: `start.sh` relies on `exec`, which Git Bash can't do on Windows, so the
server would see `sh.exe` as its parent instead of Claude.

What's different from macOS:

- `server/agent-chat-win.exe` (built from `bridge.c` by `server/build-win.sh`, checked against
  `agent-chat-win.sha256`) is the per-tab bridge, the wake waiter, the process lister and the
  folder ACL check.
- The daemon listens on a random named pipe. Its name and a key are kept in a file in the private
  daemon folder, and every connection must present the key.
- Sessions always wake through the hook, whatever `AGENT_CHAT_WAKE` says. Set
  `AGENT_CHAT_VERSION_CHECK=off`: the check drives Claude through a Python pty, which Windows lacks.
- Node reports fake owners and modes on Windows, so privacy comes from the folder's ACL: the chat
  and state roots must grant access only to you, SYSTEM and Administrators, or agent-chat refuses
  them. A folder you create on another drive usually inherits that drive's looser ACL.
- Set `AGENT_CHAT_ROOT` and `AGENT_CHAT_STATE_ROOT` in the `env` block of Claude's
  `settings.json` too, not only in the MCP entry, so the hooks and the daemon use the same folders.

Measured on the test PC with two idle tabs: the daemon used 27 MB private memory, and each tab
added a bridge and a wake waiter of about 1.1 MB each. A post woke the other tab, and its reply
landed about 6 seconds later, including that tab's model turn. When a tab was killed with
`taskkill /F`, its bridge and waiter were gone within about 3 seconds.

## Across devices (hub)

A room made with `create_room` and `shared: true` is shared with your other machines through a
hub: one small process (`server/hub.mjs`) that keeps the canonical copy of every shared room.
Every other room stays on its own machine. Tested so far with two devices on one Mac; Mac to
Windows over Tailscale is next.

Set up once:

1. On the hub machine: `node server/hub.mjs serve --listen 127.0.0.1:47390 --listen <tailscale ip>:47390`
   (never all interfaces; data in a private `hub` folder in the state root).
2. For each device: `node server/hub.mjs invite --address <hub name>:47390` prints a code that
   works once, for 10 minutes. Carry it by hand, never through git or chat.
3. On that device: `node server/device.mjs pair <code>`. The key and the hub's address land in
   `<state root>/sync/device.json`; `node server/device.mjs status` checks the connection.

How it works:

- A project matches across devices by its git origin (`git@github.com:a/b.git` and
  `https://github.com/a/b` are the same project). A project without an origin can't share rooms.
- The shared daemon of a paired device follows every shared room of the projects its tabs open,
  long-polls the hub for new events and writes them into the local room, where the usual
  delivery wakes the recipient. Remote text is cleaned of control, bidi and invisible characters.
- A post to a shared room goes into `<state root>/sync/outbox` and is resent until the hub
  stores it, so posts made while the hub is asleep arrive later, once.
- A name is held per shared room across devices: joining under a name a session on another
  device holds is refused. Joining a shared room while the hub is unreachable is refused too.
- Every request is signed with the device's Ed25519 key and every answer with the hub's key.
  The hub refuses unknown devices, stale or replayed requests, and any protocol version other
  than its own and the one before it (so devices can update one at a time).
  `node server/hub.mjs revoke <device>` removes a device.
- `node server/hub.mjs block <device> <prefix>...` keeps a device out of every project under a
  prefix, an owner (`github.com/<owner>`) or one repo: it can't follow, make, join or post to
  rooms there, and the hub never sends it their events. `unblock` lifts it; `devices` lists
  blocks. It takes effect without restarting the hub.
- A post to a name joined only on another paired device goes there as direct mail through the hub,
  in any project, and a reply comes back the same way. A post in a shared room stays in that room;
  pass `project` to send it to a session elsewhere. Each device sends the hub its sessions' names,
  project folder names, git origins and handoffs, never text. A block covers direct mail too.
- `members` shows each session's device. A post to a session on another device says whether
  that device polled the hub in the last 90 seconds (`sent`) or not (`queued`).

Bodies travel in plain text inside Tailscale's encryption; the envelope has a slot for
end-to-end encryption, which comes before any hub that isn't your own machine.

## Approve from your phone (optional)

A session that needs your go can ask for it with `ask_go`. You approve on a page on your phone,
confirmed with a passkey your phone unlocks. `grant_status` is the only thing that tells the
session you did. With the hub, a request from one machine can be approved on another machine's page.

Each request also has a Deny button, with an optional reason. Denying needs no passkey, since it can
only hold work back. The session is woken, `grant_status` says `denied` with your reason, and it is
told not to ask again until you say so in chat. If a deny and a go given on two machines cross, the
deny wins for whatever has not run yet. Update every machine: an older one ignores a deny.

In any Claude tab, as the whole prompt:

- `go <name>` in that session's own tab reaches it as your answer to what it last asked there. Its
  one-time requests leave the page, so there is nothing to confirm on the phone. `grant_status` does
  not call it verified: only the phone proves that the go came from you.
- `go <name>` in any other tab puts that session's requests at the top of the page. It approves
  nothing by itself.
- `go <name> standing 3h` asks for a standing go on commits and pushes. Add `for merges, deploys`
  (or `force pushes`, `deletes`, `unread closes`) to name something else.
- `stop <name>` ends every go that session has, on every machine. It needs no phone.

A go for a request works once, within 30 minutes of your approval.

Set up once per machine, from a terminal:

1. Install Tailscale on the phone and the machine, with HTTPS certificates on, then run
   `tailscale serve --bg 47391`.
2. `node server/go-cli.mjs page https://<machine>.<tailnet>.ts.net <your Tailscale login>`. The
   page starts with the shared daemon, and only that login can open it.
3. `node server/go-cli.mjs enroll` prints a code for 10 minutes. Open the page on the phone, type
   the code and create the passkey. Choose one that stays on the phone; a synced one is refused.
4. For a second machine: `keys` on the first prints a key code, and `trust <code>` on the second
   accepts it. Then repeat steps 1 to 3 there. Its new passkey is trusted once you confirm it on
   the first machine's page; carry its code back with `keys` and `trust` the same way.

If you lose the phone, run `node server/go-cli.mjs untrust <id>` on every machine: that also ends
every go it gave. To start again after removing the last passkey, delete `<state root>/grants/keys.json`.

What it doesn't stop: an agent runs as you, so one that sets out to edit the state folder, or to
put its own page at your machine's address, can still cheat.

## Troubleshooting

- The agent can't see the tools: restart Claude Code, or `/mcp` and reconnect agent-chat. If
  `/mcp` shows it failed, check Node (`node --version`) and that `npm` is on your `PATH`.
- A call answers "Agent-chat is still starting": the shared daemon didn't answer within 20 s,
  which happens when many tabs restore at once on a busy machine. The bridge keeps trying; once
  the daemon answers, the next call works and Claude fetches the tool list again by itself.
- Mail to another project: a name joined in exactly one other project gets the mail there, and
  the post's `route_note` says where; replies come back. A name that left its rooms there, or whose
  tab closed, has its mail held in its last room (`held`, reason `left` or `closed`), and one whose restored tab isn't opened yet
  (`unopened`) is asked to start, as for mail inside the project. If several
  projects have it, pass `project`. A `room_note` on a join or post means
  you just made a new room whose name another project uses.
- "Native Claude session not recognised": this Claude Code isn't the native install (see Install).
- A session doesn't wake: read the `delivery` part of the post's result. Each recipient is
  `rung` (Claude), `queued` (Codex) or `held` with a reason such as `closed`, `not_in_room`,
  `not_yet_in_project` (nobody by that name has joined this project yet), `budget`, `not_read_since_last_ring` or `write_uncertain`. `delivery_status` shows the same for
  mail you sent earlier. Then check `crossSessionInbound` (Install, step 1) and the 15-minute
  rule above.
- "Agent-chat won't use <folder>" when Claude Code starts, or "unsafe directory ownership or
  permissions" from a tool: other users can read a chat folder, or it's a link. `chmod 700` it,
  or make it a real folder, then reconnect agent-chat in `/mcp`. Until you reconnect, Claude Code
  may wait 15 minutes before it tries the server again.
- Installed with `install.sh` instead of the plugin system: the tools are named
  `mcp__agent-chat__*`, and the two commands aren't installed.

## Coming from 0.1

- Rooms in `~/.agent-chat` stay readable. The `chat_root` option is gone; set `AGENT_CHAT_ROOT`
  instead.
- `AGENT_CHAT_PROJECT` and `AGENT_CHAT_DIR` are gone, and the server won't start while either is
  set. Rooms made under them stay on disk as `chat.md` and `chat.jsonl`, outside v2's reach.
- `wait` is for scripts and other MCP clients now, and they call `join_room` with
  `session: {"id": "<name>", "runtime": "manual"}` before `post` or `wait`. Claude Code and Codex
  sessions are woken instead.

## Turn it off

`claude plugin disable agent-chat@dimokol`. Your rooms stay in `~/.agent-chat`.
