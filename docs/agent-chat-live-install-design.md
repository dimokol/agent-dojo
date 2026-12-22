# Agent-chat: install a release without closing every agent (design)

Date: 2026-12-17. Status: agreed with Dimokritos in chat (2026-12-17/18), revised 2026-12-18 after a Fable code review.
Built: the installer side lives with the release tooling, outside this repo; the runtime side (hub
protocol overlap, hook protocol, refresh notice, `go-cli.mjs ask`) is in `plugins/agent-chat/server`;
the start gate is in terminal-resume.

## Why

Installing a new agent-chat release today means closing every Claude and Codex window on the
machine, waiting for the shared daemon to exit (two minutes), running `install.mjs --apply`, then
reopening and resuming every session by hand. Something is always open, and when nothing is, the
machine is usually off, so "wait for a quiet moment" doesn't work. The goal is an install that
runs while work goes on, on the Mac and on the Windows PC.

## Goals

- Install a release with tabs open. No manual close or reopen.
- Every session ends up on the new release, and comes back as the same conversation.
- Works on the Mac and on the Windows PC (D:\AgentChat data root). Windows is needed soon, so it
  ships with the feature rather than after it.

## Non-goals

- Changing how releases are built, staged, verified or rolled back. The existing dry-run plan,
  plan hash, backups, `--rollback` and `--recover` stay as they are.
- Hot-swapping code inside a running tab. A tab gets new code by restarting (park/unpark).

## Anti-goals (a failure even if it technically works)

- A tab cut off mid-turn, or losing background work.
- Killing any process the job didn't park itself (a Claude in a plain Terminal, for example).
- Old and new code writing the chat store when the stored format changed.
- A tab left broken because its release folder was pruned while it still ran.

## What the code does today (facts the design rests on)

- Each release has its own daemon socket, named from the release hash (`daemonSocket` in
  `release-install.mjs`). A tab's bridge gets its socket, node and `daemon.mjs` as fixed argv
  (`bridge.c`). If the daemon dies the bridge respawns the same release's daemon. So after a
  pointer flip, old tabs keep the old daemon and new tabs start the new one. Two daemons run side
  by side; nothing hands over.
- Store writes take a SQLite lock per file (`store-files.mjs` `locked`), so two daemons writing at
  once is safe at the file level. The danger is semantic: old code rewriting state and dropping
  fields it doesn't know. The release manifest's state `capabilities` exist to catch that.
- Hook commands in both profiles' `settings.json` and the MCP entries name
  `releases/release-<hash>/...` directly. Install rewrites them.
- `pruneAfterInstall` keeps only releases named by the pointer and the two newest committed
  backups. It doesn't know which releases live processes use.
- terminal-resume (VS Code extension, CLI `spawn-session`) already has `park <target>` and
  `unpark <target>`. Parking another tab refuses at once with `busy` while it is mid-turn or has
  background work (only `park --self` waits), and counts a tab idle after a few seconds
  (IDLE_STABLE_MS). It ends the agent by exact pid with SIGTERM and leaves the tab with the resume
  command typed. Unpark resumes the same conversation.
- The hub is a separate launchd service on the Mac (`com.dimokol.agent-chat-hub`) running the
  active release's `hub.mjs`; the Windows PC syncs through it. Claude and Codex both. On Windows, Node's SIGTERM is
  TerminateProcess (a hard kill).

## Approaches considered

- A. Stage now, apply when idle (daemon exit after the last tab, or at login). Rejected: there is
  no idle moment in practice, and at login terminal-resume restores tabs at once, so it would race
  them.
- B. Live install, then tabs keep old code until they restart on their own. Kept as the base of
  rolling mode, but alone it leaves old tabs on old code indefinitely.
- C. Picked: B plus a refresh job on terminal-resume park/unpark. Compatible releases flip live and
  each old tab restarts at its next idle moment. Format-changing releases park every tab, install,
  then unpark them all. Chosen because park/unpark already exists, already waits for idle, and
  already resumes the conversation.

## Decisions

1. **Two modes, picked by the installer from the manifests.**
   - Rolling (compatible): flip the pointer and config with tabs open. Then park and unpark each
     tab still on an older release, one at a time, each when it goes idle.
   - Full (not compatible): close the start gate (decision 14), park each tab as it goes idle,
     wait until every agent-chat process is gone, apply, open the gate, unpark them all.
2. **Compatible means all three match** the active release: the state capabilities (existing
   check), a new manifest field for the hook/wake protocol version, and a new manifest field for
   the hub sync protocol version. A mismatch, or a missing field on either side, means full mode.
   A release author bumps a protocol number whenever hooks/wake files or the hub protocol change.
3. **A new quiescence guard, scoped to agent-chat.** Today's guard (`configure.mjs`
   `assertQuiescent`, `assertCodexQuiescent`, the ps scan in `release-install.mjs`) refuses any
   Claude CLI, any Codex process or loaded thread, and on Windows any `claude.exe`. It runs before
   every config write, the pointer commit and the failure restore. Both modes replace it:
   - Full: no agent-chat bridge, daemon, `server.mjs` or session hook of any release runs, and the
     start gate is closed. A wake waiter counts only while the Claude pid in its pipe name is
     alive (an orphan waiter of a parked tab blocks on its own pipe and may never exit). Other
     Claude/Codex processes are ignored.
   - Rolling: the same processes may run, but only on the releases decision 9 allows. Nothing in
     the store guards `current.json` or the config files, so rolling safety rests on decision 2
     and the `~/.claude.json` spike below.
   The manual `--apply` path keeps today's strict guard; only the refresh job uses the new ones.
4. **Never interrupt a turn, and spare drafts where the OS allows.** The job retries park until it
   succeeds, and only tries once a tab has had no turn and no background work for 2 minutes. On the
   Mac it also needs 2 minutes with no input on the tab's tty (its access time). Windows has no such
   signal, so there the focused tab is skipped until it loses focus or has been quiet for 10
   minutes; a draft half-typed in an unfocused Windows tab can be lost (accepted). A tab at a
   permission prompt counts as busy.
5. **Full mode timeout and the ask.** Tabs already parked wait for the rest. After 20 minutes with
   tabs still busy, the job asks Dimokritos on the phone: force-park the rest, or abort. No answer
   means abort. `ask_go` is a session MCP tool today, so this needs a non-session ask path
   (a `go-cli.mjs ask` command the detached job can call). Abort happens before any config write,
   so it only reopens the gate and unparks.
6. **Resuming.** Unpark reopens each tab. Tabs whose transcript tail shows a pending scheduled
   wake-up or loop (a ScheduleWakeup/CronCreate call not stopped later) get one prompt after
   unpark: "agent-chat was updated; carry on with what you were doing." Others get no prompt;
   agent-chat rings tabs with unread mail as today. Unpark can only type the resume command today,
   so terminal-resume gains an "unpark with prompt".
7. **Processes outside terminal-resume.** Only agent-chat processes count (decision 3). In full
   mode one that can't be parked stops the job before anything is parked, with a list. In rolling
   mode it stays on its release and is listed. The job never kills anything, with one exception:
   ending a single agent-chat bridge after a phone go, as decision 14 describes.
8. **The go and the starter.** One go (chat, or a verified phone grant) covers one cycle for one
   release, by plan hash. The job runs detached; the tab that started it is parked last and, after
   unpark, gets a prompt to report the result.
9. **Releases in use are kept, and at most two run at once.** Prune skips any release that any
   live process runs from: bridges, daemons, the hub, wake waiters, `agent-chat-win.exe`. The Mac
   reads argv; Windows uses the daemon lock name in `<state>\daemon` and the bridge's image path.
   A rolling install or rollback refuses while any process runs a release other than the current
   one and the target, so an unrefreshed tab can never pin shared services (sync lock, approval
   page port) across two upgrades, and rolling back to the release old tabs still run is allowed.
10. **Windows ships with it.** Same design. Test one park/unpark round trip on the PC with the real
    Ctrl+C park: the conversation resumes, agent-chat reconnects, and no daemon lock or key file is
    left behind. Fix what it finds as part of this work.
11. **Hub: Mac first.** The hub accepts the current and the previous hub protocol version, and the
    Mac's refresh restarts the hub service after the flip (or after the apply). The PC refuses to
    install a release whose hub protocol is newer than the hub's. A change that breaks the
    one-version overlap ships in two steps.
12. **Rollback and recovery use the same cycle,** rolling or full by the same rule, each under its
    own go.
13. **Rolling job lifetime.** A rolling job keeps trying for 24 hours. Tabs not refreshed by then
    show a one-line "agent-chat updated; restart to pick it up" notice at their next prompt. A
    newer install refuses while they run (decision 9) rather than replacing the job.
14. **Start gate in terminal-resume.** While a full cycle holds the machine, terminal-resume
    refuses to start or resume any Claude/Codex tab (Enter on a parked tab, focusing an unopened
    restored tab, `spawn-session`) and says why. The gate is a file with the job's pid. A dead pid
    opens it only when no `install.lock` or unfinished install journal exists; otherwise
    terminal-resume keeps it closed and shows the `--recover` command. A failed apply re-parks anything that slipped through the gate and runs `--recover`;
    the cycle's go covers that recovery. An agent-chat process the gate can't stop (a `claude`
    typed in a plain terminal, a hook's `claude -p` that loads the bridge) can't be re-parked: the
    job keeps the gate closed, waits for it to exit, and after 20 minutes asks on the phone whether
    to end that one agent-chat bridge (never the Claude process itself) so recovery can run.
    Recovery then waits out the daemon's 120-second idle exit. The spike also checks that Claude
    doesn't respawn a stdio MCP server whose process died; if it does, ending the bridge is
    dropped and the job only waits.
    No answer means keep waiting and keep the gate closed.
15. **The job runs from the release copy.** launchd jobs can't read `~/Documents`
    (`hub-service.mjs`), so the job runs from `release-root/releases/release-<hash>/` and never
    touches the chat root directly.

## Hooks and config in running tabs

Claude Code's docs say running sessions reload hooks when settings.json changes
(https://code.claude.com/docs/en/settings). So between the flip and its refresh, a tab on the old
daemon runs the new release's hooks; decision 2's hook protocol check covers that.

Open risk, spike before building rolling mode: a running Claude may rewrite `~/.claude.json` (or
Codex its `config.toml`) from memory and revert the new MCP entry, which would also make rollback
stop at "Selected recovery key changed". Test it: flip an MCP entry while a tab runs, let the tab
work, read the file back. If it reverts, rolling mode leaves MCP entries pointing at a stable
launcher path (written once, never rewritten) instead of a release path.

## Left to the builder

- How the job lists sessions and maps processes to parkable tabs (terminal-resume state).
- Rolling mode ordering and pacing (unpark goes through terminal-resume's paced resume queue).
- Tests: a compatibility decision table, both new guards, prune-in-use, the start gate, abort and
  failed-apply recovery, fake-process runs of both modes, next to `release-install.test.mjs` and
  `windows-install.test.mjs`.
- Code lives in two places: the installer in this folder (plus its claude-setup copy for Windows),
  and terminal-resume (the claude-terminal-restore repo). Changes to
  terminal-resume ship as a new `.vsix`.
