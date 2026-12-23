# agent-chat: a Deny button for phone approvals

Status: approved by Dimokritos, 2026-12-23. Built on `feat/agent-chat-live-install` (PR #57), merges after it.

## Why

The approval page can only approve. To say no, he has to let the request expire, which takes 24 hours for a
session and 10 minutes for the installer. Deny ends the request at once and tells whoever asked.

## Goals

- Deny any waiting request on the page: a normal one, a standing go or a new phone key.
- The session that asked wakes up and sees `denied`, with his reason if he gave one.
- The installer's ask returns `denied` as soon as he answers.

## Not included

- Ending a running standing go from the page. `stop <name>` still does that.
- A "deny all" button, a typed `deny <name>`, or an undo. The session can ask again when he says so.
- A hard block on asking again.

## Approaches

| | How | Trade-off |
|---|---|---|
| **A, picked** | An unsigned `deny` event, like today's `stop` | One less phone unlock. A forged deny can stop work but can't approve any. |
| B | A deny signed with the passkey | Proves it was him, but needs an unlock and a new payload version. Older machines would read a signed deny in today's format as an approval. |

He picked A on 2026-12-23. The page still accepts only his Tailscale login.

## On the page

Each waiting request gets a Deny button. It opens a panel under that request:

```
push feat/x
[git push origin feat/x]
[ Deny ]
   Reason (optional) [____________]
   [ Deny request ]  [ Keep ]
```

- "Approve" and "Approve 3 requests" stay as they are.
- The page reloads its list every 5 seconds. An open panel and its typed text survive that redraw.
- A tap within 1.5 seconds of the list changing is refused, as Approve does now.
- The request then leaves the list. The note reads "Denied. <name> has been told." or, for a request from
  another machine, "Denied and sent to <machine>."

## State (`grants.mjs`)

- `deny(id, reason)` works only on a waiting request. It stores `denied: { at, reason }` and also sets `stopped`,
  so every existing check that skips a stopped go skips this one too.
- `denied` comes first in the status order. Withdrawing a denied request leaves it `denied`.
- The reason is one line of at most 300 characters. Hidden and control characters are removed, not refused,
  because ordinary emoji contain some.
- The existing cleanup deletes the entry, 7 days after the request would have expired.

## What the session sees

- The existing "Request g-... was answered. Call grant_status" message wakes it. A denied standing go uses this
  text too, not "A standing go started".
- `grant_status` returns `status: "denied"`, `verified: false`, `reason` when given, and a note: the reason
  approves nothing, and don't ask again until the user says so in chat.
- The `ask_go` and `grant_status` tool descriptions say the same.

## Two machines

- A new hub event `deny` carries `{ id, at, reason }`. Any paired machine may send it, as with `stop`.
- If an approval and a deny cross, deny wins for whatever has not run yet. A command that already ran can't be undone,
  and a request whose go is fully used stays `used`.
- A new phone key that was already approved stays trusted. Removing it takes `go-cli.mjs untrust`.
- A machine that has not been updated ignores the event, so its own request keeps waiting. A hub that has not
  been updated refuses it, and the sender retries for 7 days. Neither case can turn a deny into an approval.
- Windows runs the same files and needs no separate code.

## The installer's ask (`go-cli.mjs`)

`askGo` returns `denied` for that status, exit code 1. That code is reserved today, but nothing returns it. The
installer already aborts on any answer except `approved`.

## Tests

- State: deny each kind, deny then withdraw, deny then a late approval, approval then a late deny (unused, partly
  used and fully used), reason clean-up, and the guard refusing a denied command.
- Page: the deny route, its login and origin checks, and a request that is no longer waiting.
- Page in a browser at phone width: Deny, Keep, and typed text surviving a redraw.
- Two machines through a real test hub: a PC request denied on the Mac wakes the PC session.
- `askGo` and `go-cli.mjs ask`: `denied`, exit code 1.

## Files and rollout

Changes: `grants.mjs`, `grants-local.mjs`, `approval-page.mjs`, `approval-html.mjs`, `hub.mjs`, `server.mjs`,
`tools.mjs`, `go-cli.mjs`, their tests, and the plugin README. `sync.mjs` should need none, since it already
passes unknown go events to `grants.receive`.

`SETUP.txt` in candidate-abcd says there is no deny button. It is outside this repo, so it changes when the
release is synced there. The push, the PR, that sync and the install on each machine each wait for his go.
