---
name: storage-reclaim
description: Free disk space on macOS or Windows without deleting anything a process or another agent session is using, or the only copy of something. Leads with a ranked table of quick wins and a one-word "rec" option. Use when "free up space", "clean up my disk", "disk is full", "what's eating my disk", "reclaim space", a build or install fails for lack of space, or the disk turns red. Also good as a monthly sweep. On macOS, `/storage-reclaim full` adds a storage analysis (what keeps growing and why) and checks for duplicate git packs and old Homebrew versions.
---

# storage-reclaim

A cleanup goes wrong in two ways. It deletes something in use, like a `node_modules` under a running test suite, or a worktree another session is working in. Or it deletes the only copy of something: an archive that looks extracted but never was, or a "duplicate" repo that is a fork with unpushed commits. The scan checks for both before it proposes anything.

## Your OS first

Read the one file for the machine you're on, and only that one. It has the scan command, how to delete, and the traps the scan flags there.

- macOS: [os/macos.md](os/macos.md)
- Windows: [os/windows.md](os/windows.md)

On Linux there's no scan yet. disk-map, next to this skill, still draws the map, and the content checks and delete rules below apply as written.

## Config

A value that still reads as a literal `${...}` or is blank means unset.

| Option | Plugin option | Env var for the scan | Default |
|---|---|---|---|
| `project_roots` | `${user_config.project_roots}` | `STORAGE_RECLAIM_PROJECT_ROOTS` | whichever of ~/Documents, ~/Projects, ~/code, ~/Developer, ~/src exist (Windows adds ~\source\repos and top-level folders on the system drive that hold a git repo) |
| `idle_days` | `${user_config.idle_days}` | `STORAGE_RECLAIM_IDLE_DAYS` | 7 |
| `lock_dir` | `${user_config.lock_dir}` | `STORAGE_RECLAIM_LOCK_DIR` | empty, skip |
| `worktree_suffix` | `${user_config.worktree_suffix}` | `STORAGE_RECLAIM_WORKTREE_SUFFIX` | empty, skip |
| `metadata_only` | `${user_config.metadata_only}` | `STORAGE_RECLAIM_METADATA_ONLY` | false (the Windows scan reads it; the macOS scan doesn't yet) |
| `chat_image_days` | `${user_config.chat_image_days}` | `STORAGE_RECLAIM_CHAT_IMAGE_DAYS` | 0, off: no chat is ever opened (macOS full mode only) |

Without the plugin, read the same keys from a `## storage-reclaim config` block in CLAUDE.md. Pass set values to the scan as env vars. `project_roots` separates folders with `:` on macOS and `;` on Windows, where drive letters use the colon.

`metadata_only` is for people who don't want an agent reading their files. The scan then works from names, sizes and dates, and holds back anything it could only clear by comparing contents. Follow the same rule yourself for the whole run: don't open, list or hash the user's files.

Keep-lists live in `~/.config/storage-reclaim/` (copied from the templates here on the first run, so plugin updates don't wipe them):
- `never-touch.txt`: paths no cleanup proposes. The Windows scan doesn't enter or read them either. When the user says "keep X" or "don't touch X", add a line.
- `decisions.tsv`: what the user decided on past runs. `keep` and `user handles` hold an item until its recheck date. `ask` marks something another agent session owns (a build cache, a sandbox): put the session's name first in the note, then a colon. Its row stays out of rec and reads "ask <session> first". Append today's decisions at the end of every run.
- `apps.tsv`: caches an app uses while it runs (Brave, Chrome, Firefox, VS Code, ...). While the app runs, the scan holds the folder and the re-check script refuses it. Add a line when a cache turns out to belong to a running app: on macOS a `~/Library/Caches` name and the `.app`, on Windows a `%LOCALAPPDATA%` or `%APPDATA%` path and the `.exe`.

## 1. Scan

Run the scan from your OS file. It's read-only and takes 1 to 2 minutes on a busy machine. If the user needs room for something specific, ask how much first. When the top rows cover it, stop there.

**Full mode (macOS only so far).** When the user says `full`, or asks for an analysis or what keeps growing, read `references/full.md` and run `scan.sh --full`. A plain request stays plain.

## 2. Show the table

Show the QUICK WINS block exactly as printed, from its first line through the `held:` line, and nothing else from the scan unless asked. In full mode, show the STORAGE ANALYSIS block under it too. The table looks like this:

```
QUICK WINS · 38.2 GB free
ID      GB  back      what
Q1     6.1  rebuild   ~/code/app: node_modules, .next (idle, last commit 40 d)
Q2     3.2  regrows   ~/Library/Caches/Homebrew
Q3     1.4  git       worktree ~/code/app-wt/fix-login (merged, clean)
Q4     0.6  none      2 old claude CLI versions
back: none = junk · regrows = on its own · rebuild = install/build · download = on next use · git = from origin
rec = Q1 Q2 Q3 Q4 · 38.2 → ~49.5 GB free
held: 3 in use · 1 never-touch
```

The user replies `rec`, a list of IDs, or asks for more. The details below the table are for you. Use them to answer questions.

What the scan already decided, so you don't redo it:
- **In use**: a process has a file open under the path, runs in a folder above it inside the same project, or names the project on its command line (`python app1/server.py` from the parent folder counts for app1). Agent CLIs (`claude`, `codex`) and their shells don't count by their cwd: they sit at a repo root all day. A process started above the project with no path arguments (`npm --workspaces run dev` from a folder that isn't one git repo) isn't seen; the delete-time re-check below is the backstop. Those, never-touch paths, kept decisions, lock-file trees and locked worktrees never reach the table.
- **App running**: a cache listed in `apps.tsv` is held while its app runs, even with no file open in it. A browser keeps its cache files closed between page loads.
- **Session-owned**: an agent session holding a build has nothing open, so nothing above can see it. Rows under an `ask` decision say whom to ask. Cargo build caches (`CACHEDIR.TAG`, `.rustc_info.json`) are `rebuild` rows and stay out of rec.
- **Folders in Caches that aren't one app's cache**: when a Caches folder holds cargo targets or a browser profile below its first level (a tool's builds, sandboxes, test profiles), each child is judged on its own. Builds become rows, children holding profiles are held, and anything else goes to NEEDS A LOOK.
- **Idle project**: no commit, no file edit and no Claude Code or Codex session there for `idle_days`, and nothing running in it. Idle projects lose their installs and build output; active ones only build output that regrows.
- **Only what git ignores**: a tracked `dist/` or `build/` is content and never listed. Outside git, only unambiguous names (`node_modules`, `.venv`, `.next` and the like) are; `build`, `dist`, `out` and `vendor` may be the only copy. A folder holding a git checkout (pip `-e` sources in `.venv/src`) is held.
- **Worktree rows (git)**: clean, not in use or locked, on origin or merged per `git ls-remote` (a squash merge counts when `gh` finds a merged PR whose head is this commit), and every ignored file except provable build output (`.env`, `.data/`, `dist/`) is identical to the main checkout's copy. Origin unreachable means no git row.
- **rec**: every Q row except rebuild rows of active projects, cargo build caches, `ask` rows, repos nested inside another repo (an SDK's toolchain checkout reads idle while in daily use), and worktrees with a recent session. Never R rows.
- **NEEDS A LOOK** also lists the biggest folders under the project roots that nothing rebuilds: gitignored content (renders, run logs, scratch output) and folders outside any repo, over 1 GB each. They're the user's call, never a Q row.
- **UNKNOWN** ends with how much of the used space the scan measured. A big "not seen" figure usually means the Trash, Movies, Pictures or Music, which need Full Disk Access to read.

## 3. Delete

Only what the user approved. If the table is more than about an hour old, scan again first. Right before deleting, re-check each row and skip and name anything that changed:
- In use: run the re-check script your OS file names (`recheck.sh` on macOS, `recheck.ps1` on Windows), as the ACTIONS print it. It re-checks processes, running apps (`apps.tsv`), never-touch, `.git` and `.env` files and folders that hold a git checkout (real paths too, through links), deletes only the paths that pass, and prints what each freed with free space before and after. Exit 1 means something was held: report the `HELD` lines. Exit 2 means the whole run was refused and nothing was deleted, because a path was a drive, a home folder, a main folder or no full path: fix the command that built the paths, never delete them another way. A hand-rolled process grep for the path matches the command running it and marks everything in use.
- `ask` rows: send direct mail to the named session (agent-chat `post` with `to`; a broadcast doesn't wake it). Wait for it to confirm it isn't building or running from the path before you run the row.
- Idle rows: no new commit, edit or agent session in the project since the scan.
- Worktree rows: still clean (`git status --porcelain --ignored`), nothing unpushed, local-only files still identical to the main checkout.
- If `git worktree remove` refuses, skip the row and say why. Never add `--force`: on Windows it followed a `node_modules` junction and emptied the main checkout's `node_modules` (2026-12-17).
- Never delete through a link. A junction or symlink goes as a link (`rmdir` on the link itself on Windows, `rm` on the link on macOS), never with a recursive delete that can follow it into its target. The re-check scripts already do this.

Then:
- Run the command from the ACTIONS section at the end of the scan for each ID. Print each path with the size it freed.
- R rows need admin rights. Give the user the exact command to run themselves; your OS file says how.
- Something the user picked from outside the table (a NEEDS A LOOK folder, a path they name): run it through the re-check script too.
- A delete can stop partway through a tree. Re-check every path, then finish the job or report the folder as still there.
- Measure free space before and after on the volume the scan names, and print it next to the scan's estimate. Clones, hardlinks and growing swap make the two differ, and other sessions write to the disk meanwhile. Say by how much.

Close with what the user needs to know: projects that need an install or a build before they run, what downloads again on first use, and what you kept and why. Record today's decisions in `decisions.tsv`.

## Content checks (needs a look)

Items that may hold the only copy of something never get a Q ID. They're listed under NEEDS A LOOK. One check each before proposing them:

| Looks like | Check |
|---|---|
| An archive next to a folder of the same name | Compare the archive's listing with the folder. With `metadata_only`, ask instead. Transfer links expire. |
| An installer | Is the app installed? |
| A second copy of a repo or toolchain | `git status`, and `git log --branches --not --remotes` for unpushed commits |
| A file far bigger than its type allows (a 19 GB `.jpg`) | Usually a failed copy full of zeros. Proving that means reading it: ask first, then sample bytes across the whole file, not just the start |
| Anything in Downloads, Documents or Desktop | The user's content: ask, whatever the size |
| A VM image or container volume | Does it hold state, or is it a rebuildable base image? |

When a check is ambiguous, keep the item and say why.
