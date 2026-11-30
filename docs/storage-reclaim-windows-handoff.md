# Handoff: storage-reclaim on Windows

Branch `storage-reclaim-windows`. A draft that adds a Windows half to `plugins/storage-reclaim` (0.2.0 → 0.3.0) and keeps the good practices of both platforms in one shared skill. Not pushed, no PR yet. This file is for whoever picks it up next, on any machine. Delete it before the branch is merged.

## Where it came from

A real cleanup of a full Windows 10 laptop (C: down to 0.3 GB more than once) worked out, by hand, what is safe to delete on Windows and what quietly refills the disk. Comparing that session with storage-reclaim 0.2.0 (macOS only) showed two things:

- worth borrowing for Windows from 0.2.0: the quick-wins table with its "back" column, `never-touch.txt` and `decisions.tsv`, idle-project detection, worktree safety, a re-check for processes right before deleting;
- worth adding to the plugin from the Windows session: a Windows scan (regrowers, orphaned apps found against the uninstall registry, Windows traps), plus lessons that aren't Windows-specific: orphaned dev servers, cloud-sync folders, a metadata-only privacy mode, files far bigger than their type allows, partial duplicates, and telling an admin shell from a normal one.

This branch does the first part fully and the second part on Windows only.

## What's on the branch

| File | Change |
|---|---|
| `skills/storage-reclaim/SKILL.md` | Shared process only. Sends the agent to exactly one OS file, so neither platform's notes take up the other's context. Config table gains `metadata_only`; `project_roots` is `:`-separated on macOS, `;` on Windows. Content checks gain installers in general and the oversized-file check. |
| `skills/storage-reclaim/os/macos.md` | New. The macOS text moved out of SKILL.md unchanged (scan command, `lsof` re-check, `sudo` rows, `chmod -R u+w`, the traps). |
| `skills/storage-reclaim/os/windows.md` | New. Scan command, delete rules, Windows traps, keep-it-from-refilling advice. |
| `skills/storage-reclaim/scripts/scan.ps1` | New, about 900 lines. Windows PowerShell 5.1, no dependencies, same output contract as `scan.sh` (table, details, HELD BACK, ACTIONS). |
| `skills/storage-reclaim/scripts/scan.sh` | Not touched. |
| `tests/run.ps1` | New. Builds a fake profile in Temp (git repos, worktrees, `node_modules`, caches, sync folders, a running process), runs the scan, checks 62 things, and checks nothing in the fake profile changed. |
| `.claude-plugin/plugin.json` | 0.3.0, "macOS and Windows", `windows` keyword, new `metadata_only` option. |
| `.github/workflows/test.yml` | A separate `storage-reclaim-windows` job on `windows-latest`, so the bash suites never run on Windows. |
| `README.md`, plugin `README.md`, `disk-map/SKILL.md`, `marketplace.json` | Say macOS and Windows; requirements per OS; sync folders and `metadata_only` documented. |

## Decisions in scan.ps1 worth knowing

- **In use without `lsof`.** A process counts as using a project through its command line, its executable path or its working directory, read for every process the user can open. Command-line tokens are unquoted before matching.
- **Folder deletes are `cmd /c rd /s /q "\\?\<path>"`, never `Remove-Item -Recurse`.** In 5.1, `Remove-Item` follows a junction into its target, and pnpm's `node_modules` is junctions into the store. `\\?\` gets past the 260-character limit.
- **Skipped up front, not filtered after.** Sync folders (OneDrive env vars, Nextcloud's config, Dropbox's `info.json`), never-touch paths and other accounts' profiles are never entered, so the scan never reads them.
- **`metadata_only`.** Names, sizes and dates only. Anything that could only be cleared by comparing contents (a worktree's ignored files against the main checkout, an archive against its folder) is held, and the scan says so.
- **Sections beyond the macOS scan.** SYSTEM SIDE (drives and whether they share a physical disk, hibernation, pagefile, Storage Sense, WSL/Docker disks, Recycle Bin), LEFTOVERS (app folders matching no installed app, driver, service or process; uninstall entries and font registrations whose files are gone), DRAINS (dev servers whose parent shell is gone). None of them get IDs.
- **Regrowers.** Editor extension caches, Electron `*-updater` folders, old Nextcloud MSIs, crash dumps, Temp, npm/pip/uv/Yarn/pnpm/NuGet caches, Playwright browsers, browser and Electron caches (skipped while the app runs), Windows Update and Intel driver downloads (R rows, admin).

## Verified

- `powershell -NoProfile -ExecutionPolicy Bypass -File tests\run.ps1` from `plugins/storage-reclaim`: 62/62, fake profile unchanged. Last run 2026-11-30, Windows 10, PowerShell 5.1.
- `claude plugin validate --strict` passed for the plugin and the marketplace (2026-10-27).
- A real read-only run on a Windows 10 laptop with `metadata_only` on and a never-touch list: 20-24 s, no errors. It found these, all fixed on the branch: quoted command-line tokens, `hiberfil.sys` without admin, Nuxt `.output` counted as a project, false LEFTOVERS (fixed by matching drivers too), split archives (`.zip.001` and the like) grouped as one item.

## Not verified

- macOS after the doc move. Nothing in `scan.sh` changed, but the macOS flow now goes through `os/macos.md`: run `bash tests/run.sh` and one real scan on a Mac.
- PowerShell 7 (`pwsh`).
- The new CI job itself (it has never run).
- R rows end to end, WSL/Docker lines on a machine that has them, orphan detection against more uninstall registries, and the `gh` squash-merge path for worktrees.

## Upstream moved since this branch started

The branch was cut from `main` at `1a18796`. Since then `main` gained, among others, `lazy-mcp`, a Windows status line for machine-pressure, an opt-in hook in worktree-hygiene, and an `agent-chat-windows` CI job (`continue-on-error: true`). Nothing under `plugins/storage-reclaim` changed upstream, but `marketplace.json` and `.github/workflows/test.yml` did, so a rebase will conflict in both. Keep both sides: upstream's new entries and jobs, plus this branch's storage-reclaim description and `storage-reclaim-windows` job. Check whether upstream now prefers a different runner or job shape for Windows and match it. Look at how agent-chat and machine-pressure handle Windows now and borrow anything shared (detecting PowerShell, path handling).

## Next steps, in order

1. `git fetch origin && git rebase origin/main`, resolve the two conflicts as above, rerun `tests\run.ps1`.
2. Run `bash tests/run.sh` on a Mac and one real macOS scan to confirm the doc move broke nothing.
3. Run `tests\run.ps1` under `pwsh` too.
4. Push the branch and open a PR to `dimokol/agent-dojo` only when its owner agrees (it's their repo). Watch the Windows CI job's first run.
5. Later, separate PRs, not this one:
   - a what-grew diff on Windows without `dua` (a cheap size snapshot per top folder, compared with the last run);
   - `metadata_only` in `scan.sh`;
   - port the generic lessons to the macOS scan: orphaned dev servers (DRAINS), sync folders (iCloud Drive, Dropbox, Google Drive), the oversized-file flag;
   - a scan section for partial duplicates (same name and size in two places).

## How to run it on a fresh Windows machine

```powershell
git clone https://github.com/dimokol/agent-dojo; cd agent-dojo
git checkout storage-reclaim-windows   # once the branch is pushed
cd plugins\storage-reclaim
powershell -NoProfile -ExecutionPolicy Bypass -File tests\run.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File skills\storage-reclaim\scripts\scan.ps1   # read-only
```

The scan writes only the keep-lists in `~/.config/storage-reclaim/` on its first run. Set `STORAGE_RECLAIM_METADATA_ONLY=true` and a never-touch list first if the machine has private or client folders.

## Rules for whoever continues

- The scan only reads. Deleting happens through the agent, only for IDs the user approved, after the re-check in the OS file.
- Never push to `main`. Never force a `git worktree remove`.
- Keep platform notes in their OS file. SKILL.md holds only what's true on both.
- Don't put real paths, account names or file lists from a machine you tested on into the repo, tests or this file.
