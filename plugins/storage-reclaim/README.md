# storage-reclaim

Frees disk space on macOS or Windows without deleting what a dev server, a test run or another agent session is using. Built for running several Claude Code or Codex sessions with worktrees, where a folder that looks idle often isn't.

## Install

```
claude plugin marketplace add dimokol/agent-dojo
claude plugin install storage-reclaim@dimokol
```

Then ask your agent to "free up space". On a Mac, `brew install dua-cli` first for a faster scan and the what-grew diff. Windows needs nothing extra.

Codex or without the plugin system: `npx skills add dimokol/agent-dojo` (every skill in the repo), or copy both folders under `skills/` into your skills folder; the scan expects disk-map next to it.

## What you get

A table first, so you can act in a minute and stop:

```
QUICK WINS · 38.2 GB free
ID      GB  back      what
Q1     6.1  rebuild   ~/code/app: node_modules, .next (idle, last commit 40 d)
Q2     3.2  regrows   ~/Library/Caches/Homebrew
Q3     1.4  git       worktree ~/code/app-wt/fix-login (merged, clean)
Q4     0.6  none      2 old claude CLI versions
back: none = junk · regrows = on its own · rebuild = install/build · download = on next use · git = from origin
rec = Q1 Q2 Q3 Q4 · 38.2 → ~49.5 GB free
held: 3 in use 2.4 GB · 1 never-touch 0.5 GB · 1 app running 0.8 GB
```

Reply `rec`, or the IDs you want. The agent deletes those through `recheck.sh` (`recheck.ps1` on Windows), which checks each path again right before it goes, then shows what each one freed and free space before and after. Details follow the table for anyone who wants them: worktrees, projects, what grew since the last run, the system side, and files that may be the only copy.

### Full mode (macOS only so far)

`/storage-reclaim full`, or asking what keeps growing, adds a storage analysis under the table: folder sizes day by day from the saved snapshots, and which subfolder is behind the growth. It also looks for:

- **Duplicate git packs.** Some repos hold the same objects twice (one held 828 MB twice). The repack compares the object list before and after, and puts the old packs back if anything is missing.
- **Old Homebrew versions.** `brew cleanup`, held back while anything still runs from an old version.
- **Old images in Claude Code chats, off by default.** Screenshots pile up in chat history: 22 GB on one Mac. Set `chat_image_days` to 7, say, and full mode offers to replace images and PDFs older than that with a short text note. All text stays and the chat still resumes, but the images can't be had back. The row is never part of `rec`, so you have to name its ID. At 0, the default, no chat is opened. Chats of running sessions and anything in `never-touch.txt` are left alone.

Windows has the plain scan only.

What keeps it safe:
- **Never a whole drive.** The delete scripts refuse the whole run, before the first delete, when one path is a drive, a volume, a home folder, a system folder or a main folder such as Documents or AppData, or isn't a full path. A command that came out wrong can't take a disk with it.
- **In use.** Anything a process has open or runs inside is held back, and so is a project a command line names (`python app1/server.py` from the parent folder).
- **Other sessions.** Locked worktrees, lock folders and session worktree folders are never proposed. A session holding a build has nothing open, so you can mark its cache `ask` in `decisions.tsv`: the row stays out of rec and names the session to ask first. Cargo build caches are `rebuild` rows and stay out of rec too.
- **Running apps.** A browser keeps its cache files closed between page loads. `apps.tsv` maps a cache to its app, and the cache is held while the app runs.
- **Idle means idle.** A project's installs only go when it has had no commit, edit or Claude Code or Codex session for 7 days.
- **Worktrees.** Proposed only when clean, on origin or merged (squash merges too, with `gh`), and their `.env`, local databases and other ignored files match the main checkout. `git worktree remove` is never forced.
- **Content.** Archives, installers, anything git tracks, generic `build`/`dist` folders outside git, and folders holding a git checkout never get an ID. Big gitignored or non-git folders under your project roots (renders, run logs) are listed for you to judge.
- **Links.** On Windows a junction (pnpm's `node_modules` is made of them) is removed as a link and never followed, so its target stays.
- **Sync folders.** OneDrive, Dropbox and Nextcloud folders are never proposed, because a delete there deletes on the server too (Windows scan).
- **Your call.** Nothing is deleted without your reply. Keep-lists in `~/.config/storage-reclaim/` (`never-touch.txt`, `decisions.tsv`, `apps.tsv`) remember what you said to keep.

disk-map, bundled, is the read-only part: a treemap page and a text summary for any folder or drive, on macOS, Linux or Windows, plus a diff of what grew between two scans. Ask "what's taking space on my external drive".

The map files (`~/.local/state/storage-reclaim/*.html`, `*.stacks`) list every folder name in your home folder. Don't share them.

## Config

| Option | Default | What it does |
| --- | --- | --- |
| `project_roots` | ~/Documents, ~/Projects, ~/code, ~/Developer, ~/src (those that exist; Windows adds ~\source\repos and top-level folders on the system drive that hold a git repo, like C:\code) | Folders that hold your repos, separated by `:` on macOS and `;` on Windows |
| `idle_days` | 7 | Days without a commit, edit or agent session before a project counts as idle |
| `lock_dir` | empty | Folder name your sessions use to mark active work. A project holding a lock is left alone. |
| `worktree_suffix` | empty | Folders ending in this hold other sessions' worktrees and are left alone |
| `metadata_only` | false | The scan works from names, sizes and dates and never reads or hashes a file. Anything it could only clear by comparing contents is held. Windows scan only for now. |
| `chat_image_days` | 0 (off) | Full mode on macOS offers to clear images and PDFs older than this many days from Claude Code chats. At 0 no chat is opened. |

Set them with `/plugin configure storage-reclaim@dimokol`. Without the plugin system, put them in a `## storage-reclaim config` block in CLAUDE.md, or set `STORAGE_RECLAIM_PROJECT_ROOTS` and the like when you run `scripts/scan.sh` or `scripts/scan.ps1` yourself.

## Turn it off

`claude plugin disable storage-reclaim@dimokol`

## Requirements

- macOS: zsh, `lsof`, python3. `dua` 2.43 or newer for the map and the what-grew diff; without it sizes come from `du`, which is slower.
- Windows: Windows PowerShell 5.1, which ships with Windows, and git. No what-grew diff and no full mode yet.
- Linux: disk-map only. There's no cleanup scan yet.

`gh` is optional on both, for squash-merged worktrees. Homebrew is optional too: full mode looks for old versions only when `brew` is there.

Tests are in `tests/`: `run.sh`, `recheck.sh`, `chat-images.sh`, `brew-old.sh` and `repack.sh` on macOS, `disk-map.sh` on macOS and Linux, and `powershell -NoProfile -ExecutionPolicy Bypass -File tests\run.ps1` on Windows.
