# storage-reclaim on Windows

Needs Windows PowerShell 5.1 (built in) or PowerShell 7, and git. `gh` is optional, for squash-merged worktrees. No other installs.

## Scan

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<this skill's folder>\scripts\scan.ps1"
```

`-ExecutionPolicy Bypass` applies to that one process and changes no setting. If the user's policy is already `RemoteSigned` (`Get-ExecutionPolicy -List`), drop it. Set config as env vars in the same PowerShell call: `$env:STORAGE_RECLAIM_PROJECT_ROOTS = 'D:\code;C:\work'; powershell -NoProfile -File ...`.

Project roots: without `project_roots`, the scan takes the usual folders in the home folder plus every top-level folder on the system drive that holds a git repo at most two levels down (`C:\code`, `C:\work\app`). Windows, program and user folders never count. Other drives aren't walked: QUICK WINS shows their free space, and a folder there becomes a root only when `project_roots` names it (`C:\code;D:\work`).

Windows has no `lsof`. The scan sees a process in a project through its command line, its executable and its working directory, read for every process the user can open. It writes nothing but the keep-lists on the first run, and it never enters a never-touch folder, another account's profile or a sync folder.

Besides projects and worktrees, it covers what refills a Windows disk without anyone noticing:
- editor extension versions and installers
- Electron `*-updater` folders, Nextcloud's old MSIs, crash dumps, Temp
- package caches (npm, pip, uv, Yarn, pnpm, NuGet)
- Playwright browsers
- browser and Electron app caches, held while the app runs (`apps.tsv` rows that name an `.exe`, and Electron apps by process name)
- Windows Update and Intel driver downloads (R rows)

SYSTEM SIDE shows each drive and whether drives share a physical disk, hibernation, the pagefile, Storage Sense, WSL and Docker disks, and the Recycle Bin. LEFTOVERS lists app folders that match no installed app, driver, service or running process, plus uninstall entries and font registrations whose files are gone. Nothing in either section gets an ID.

## Delete

- Re-check in use: the ACTIONS command for a delete row is `powershell -NoProfile -ExecutionPolicy Bypass -File '<skill>\scripts\recheck.ps1' -Rm '<path>' ...`. Run it as printed. It re-checks each path against every process's executable, working directory and command line (Win32_Process), running apps (`apps.tsv`, `.exe` rows), dev processes in the repo, never-touch, `.git` and `.env` files and folders that hold a git checkout, each through junctions to its real path too. It deletes only what passes and prints what each path freed, with free space before and after. Exit 1 means something was held: report the `HELD` and `PARTLY` lines. Windows locks open files, so a delete under a running process stops halfway; the check is what keeps a `node_modules` from ending up half deleted. Without `-Rm` it only reports. Unlike the Mac, it leaves out only its own processes up to the agent CLI, not the terminal shell that started the agent, so build output in the project that shell sits in reads `HELD`; run the delete from another folder or close that shell first.
- Command lines of elevated processes and other accounts' processes are hidden from a normal shell. If a dev server could have started as admin, ask before deleting.
- Never delete a folder through a junction. pnpm's `node_modules` is made of junctions, and Windows PowerShell 5.1's `Remove-Item -Recurse` follows them into their target. `recheck.ps1` removes every junction and symlink as a link and leaves its target alone. By hand, a junction goes with `cmd /c rmdir "<link>"` (no `/s`), never with a recursive delete.
- Worktrees: `git worktree remove` also deletes the ignored folders in the worktree, and `git worktree remove --force` once followed a `node_modules` junction and emptied the main checkout's `node_modules` (2026-12-17). The ACTIONS line for a worktree that holds links therefore runs `recheck.ps1 -Rm` on those folders first and calls `git worktree remove` only when that passed. Never add `--force`.
- R rows need an elevated PowerShell. Give the user the command to paste into one (Win + X, then Terminal (Admin) or Windows PowerShell (Admin)). An admin window opens in `C:\Windows\system32`; a prompt in their home folder means it isn't elevated, and the run will only half work.
- Put anything longer than a line into a `.ps1` file and give the user one line to run it. Terminals wrap long lines on copy, and the paste fails to parse.
- Measure free space per drive before and after: `Get-PSDrive -PSProvider FileSystem`.

## Traps

- **Antivirus self-defense.** Avast, AVG and similar block deletes inside any folder named after them, even from admin. Leave those folders alone rather than switch protection off.
- **`C:\inetpub`, even empty.** Microsoft's April 2025 security update created it on purpose. Never propose it.
- **Fonts a font manager activated** (FontBase, NexusFont) are locked while active, so their folder fails with "Access denied". Deactivate the folder in the app first. Deleting it anyway leaves registrations under `HKCU:\Software\Microsoft\Windows NT\CurrentVersion\Fonts` pointing at missing files; `reg export` that key before removing them.
- **Hibernation.** `hiberfil.sys` is often 40% of RAM. `powercfg -h off` frees it but loses hibernate and Fast Startup, and a laptop whose battery runs flat loses open work. Always ask.
- **Sync folders.** Cloud-only placeholders take no disk space, so a local file that duplicates a synced one is the copy using space. Deleting inside the sync folder deletes on the server too.
- **WSL and Docker disks** (`ext4.vhdx`) never shrink on their own. `wsl --unregister <name>` deletes everything inside the distro: ask, and check the home folder in it first.
- **Orphaned dev servers.** A dev server whose parent shell closed keeps running, sometimes for days, and holds its project in use. DRAINS lists them. Stop one only on the user's word: `taskkill /PID <pid> /T /F`.
- **Other accounts.** Another user's profile is theirs. The scan only counts them; never size or open one.
- **Uninstall entries without a folder.** Try the app's uninstaller or `msiexec /x {product code}` first. Error 1605 means Windows Installer has no record of it, and only then is the registry key safe to delete.

## Keep it from refilling

Offer these once the space is back. They're user settings, so ask before changing any.
- Storage Sense on, monthly, with Downloads set to never.
- Caches onto a roomier drive: `npm config set cache D:\...`, and user env vars `PIP_CACHE_DIR` and `PLAYWRIGHT_BROWSERS_PATH`.
- Downloads on the roomier drive: the folder's Properties, then Location.
- Spotify's streaming cache has no size setting in the app any more. `storage.size=<MB>` in `%APPDATA%\Spotify\prefs`, written while Spotify is closed, caps it.
