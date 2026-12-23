# agent-chat phone deny: implementation plan

**Goal:** a Deny button on the approval page that ends a waiting request and tells whoever asked.
**Spec:** `docs/agent-chat-phone-deny-design.md`. **Stack:** Node 24.15+, `node:test`, no new dependency.
**Execution:** in this worktree, in order, one session. A failing test comes first in each task.
All paths are under `plugins/agent-chat/server/`.

## Constraints

- A deny is unsigned and can never lead to an approval. Never put a deny in the signed payload format.
- Reason: one line, at most 300 characters, hidden and control characters removed.
- The 24-hour expiry, 7-day cleanup and approve flow don't change.

## Review focus

- A reason with emoji is accepted.
- A second deny of the same request, or one that expired, is refused on the page and ignored from the hub.
- A malformed deny from another device changes nothing.
- The page's 5-second refresh keeps the typed reason and focus.
- A deny arriving after the command ran leaves the request `used`.

## Task 1: state (`grants.mjs`, `grants.test.mjs`)

- `createGrants` takes `onDenied(ask, local)`. `deny(id, reason)` returns `{ id, status: 'denied' }`, publishes
  `{ go: 'deny', body: { id, at, reason? } }`, and refuses a request that isn't waiting ("no longer open").
- `receive` handles `deny` from any device: a waiting request, or a normal or standing go not fully used.
- `status` adds `reason` and `note` for `denied`. `withdraw` of a denied request answers `denied`.
- Tests: each kind; withdraw after; late approval; late deny when unused, claimed, partly used and fully used;
  approved key kept; reason clean-up; malformed events; guard refuses.

## Task 2: wake-up, hub and tools (`grants-local.mjs`, `hub.mjs`, `server.mjs`, `tools.mjs`, `grants-sync.test.mjs`)

- `onDenied` posts the "was answered" message for every kind. `GO_KINDS` gains `deny`.
- `ask_go` and `grant_status` descriptions say what `denied` means.
- Test: a PC request denied on the Mac reads `denied` on the PC with the reason, and wakes the PC session.

## Task 3: page (`approval-page.mjs`, `approval-html.mjs`, `approval-page.test.mjs`)

- `POST /api/deny { id, reason }` returns `{ denied: 1 }`, behind the same login and origin checks.
- Deny per waiting request opens a form with Reason (optional), "Deny request" and "Keep". Escape means Keep.
- Tests: the route and its refusals. Then a browser run at phone and desktop width, both colour schemes.

## Task 4: installer ask and docs (`go-cli.mjs`, `go-cli.test.mjs`, `../README.md`)

- `askGo` returns `denied` for that status; `go-cli.mjs ask` exits 1 with the JSON line.
- README section "Approve from your phone" explains Deny.

## Finish

Full suite with `AGENT_CHAT_VERSION_CHECK=on`, a fresh reviewer on the whole diff, local commits. No push or PR.
