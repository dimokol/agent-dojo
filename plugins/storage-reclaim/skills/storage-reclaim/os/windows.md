# storage-reclaim on Windows

Needs Windows PowerShell 5.1 (built in) or PowerShell 7, and git. `gh` is optional, for squash-merged worktrees. No other installs.

## Scan

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<this skill's folder>\scripts\scan.ps1"
```

`-ExecutionPolicy Bypass` applies to that one process and changes no setting. If the user's policy is already `RemoteSigned` (`Get-ExecutionPolicy -List`), drop it. Set config as env vars in the same PowerShell call: `$env:STORAGE_RECLAIM_PROJECT_ROOTS = 'D:\code;C:\work'; powershell -NoProfile -File ...`.

Windows has no `lsof`. The scan sees a process in a project through its command line, its executable and its working directory, read for every process the user can open. It writes nothing but the keep-lists on the first run, and it never enters a never-touch folder, another account's profile or a sync folder.

Besides projects and worktrees, it covers what refills a Windows disk without anyone noticing:
- editor extension versions and installers
- Electron `*-updater` folders, Nextcloud's old MSIs, crash dumps, Temp
- package caches (npm, pip, uv, Yarn, pnpm, NuGet)
- Playwright browsers
- browser and Electron app caches, skipped while the app runs
- Windows Update and Intel driver downloads (R rows)

SYSTEM SIDE shows each drive and whether drives share a physical disk, hibernation, the pagefile, Storage Sense, WSL and Docker disks, and the Recycle Bin. LEFTOVERS lists app folders that match no installed app, driver, service or running process, plus uninstall entries and font registrations whose files are gone. Nothing in either section gets an ID.

## Delete

- Re-check in use: `Get-CimInstance Win32_Process | Where-Object CommandLine -like '*<project>*'`, and run the scan again if a dev server could have started. Windows locks open files, so a delete under a running process fails halfway. The check is what keeps a `node_modules` from ending up half deleted.
- Folders go with `cmd /c rd /s /q "\\?\<path>"`, as the ACTIONS print them. Don't swap in `Remove-Item -Recurse`. Windows PowerShell 5.1 follows a junction into its target, and pnpm's `node_modules` is made of junctions into the store. `rd` removes the junction itself, and `\\?\` gets past the 260-character limit deep `node_modules` trees hit.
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
