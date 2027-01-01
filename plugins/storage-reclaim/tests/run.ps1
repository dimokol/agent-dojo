# Runs scan.ps1 against a fake profile: checks the table, what it holds back and why,
# and that it deletes nothing. Windows; run.sh covers macOS.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File tests\run.ps1
$ErrorActionPreference = 'Continue'
$scan = Join-Path $PSScriptRoot '..\skills\storage-reclaim\scripts\scan.ps1'
$script:fail = 0
$HOST_EXE = (Get-Process -Id $PID).Path   # the scripts run under whichever PowerShell runs this file
function Check([string]$name, [bool]$ok) { if ($ok) { "ok   $name" } else { "FAIL $name"; $script:fail = 1 } }

if (-not (Get-Command git -ErrorAction SilentlyContinue)) { 'git not installed, skipping'; exit 0 }

$fake = Join-Path ([IO.Path]::GetTempPath()) ("sr-test-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $fake | Out-Null
$fake = (Resolve-Path -LiteralPath $fake).ProviderPath
$pids = @()

$old = (Get-Date).AddDays(-30)
$env:GIT_AUTHOR_DATE = $old.ToString('yyyy-MM-ddTHH:mm:ss'); $env:GIT_COMMITTER_DATE = $env:GIT_AUTHOR_DATE
function G { & git -c user.email=t@example.com -c user.name=t -c init.defaultBranch=main -c advice.detachedHead=false -c core.autocrlf=false @args 2>&1 | Out-Null }
function MB([string]$path, [int]$mb) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $path) | Out-Null
    $fs = [IO.File]::Create($path); $fs.SetLength([long]$mb * 1MB); $fs.Close()
}
function Txt([string]$path, [string]$text) { New-Item -ItemType Directory -Force -Path (Split-Path -Parent $path) | Out-Null; [IO.File]::WriteAllText($path, $text) }
function NodeProject([string]$dir) {   # a committed package.json with ignored node_modules and .next
    Txt "$dir\package.json" '{}'
    Txt "$dir\.gitignore" "node_modules/`n.next/`n.env`n"
    G -C $dir init -q; G -C $dir add .; G -C $dir commit -qm init
    MB "$dir\node_modules\pkg\index.js" 2
    MB "$dir\.next\cache\x" 1
}

$U = "$fake\home"; $A = "$U\AppData\Roaming"; $L = "$U\AppData\Local"; $D = "$U\Documents"
New-Item -ItemType Directory -Force -Path $A, $L, "$L\Temp", $D, "$U\Downloads" | Out-Null

NodeProject "$D\idle-app"
NodeProject "$D\busy-app"
NodeProject "$D\locked-app"; Txt "$D\locked-app\.locks\session-a" 'held'
Txt "$D\proj-worktrees\feat\package.json" '{}'; MB "$D\proj-worktrees\feat\node_modules\a\b" 1
# A dist\ that git tracks is content, not build output.
Txt "$D\tracked-dist\package.json" '{}'; Txt "$D\tracked-dist\dist\app.js" 'keep'
G -C "$D\tracked-dist" init -q; G -C "$D\tracked-dist" add .; G -C "$D\tracked-dist" commit -qm init
# Outside git, a dist\ may be the only copy.
Txt "$D\thesis\requirements.txt" 'x'; Txt "$D\thesis\dist\paper.pdf" 'draft'
# A .venv holding an editable git checkout with an uncommitted edit.
Txt "$D\pyproj\requirements.txt" 'x'; Txt "$D\pyproj\.gitignore" ".venv/`n"; G -C "$D\pyproj" init -q; G -C "$D\pyproj" add .; G -C "$D\pyproj" commit -qm i
Txt "$D\pyproj\.venv\src\mylib\lib.py" 'v1'; G -C "$D\pyproj\.venv\src\mylib" init -q; G -C "$D\pyproj\.venv\src\mylib" add .; G -C "$D\pyproj\.venv\src\mylib" commit -qm i
Add-Content -LiteralPath "$D\pyproj\.venv\src\mylib\lib.py" 'edit'
# A dev server started from a parent folder with a relative path argument.
NodeProject "$D\ws\app1"; Txt "$D\ws\app1\server.py" 'import time'
# pnpm-style: node_modules holding a junction to a big store outside it. Size and delete stay on this side.
NodeProject "$D\linked"; MB "$fake\store\pkg\blob" 50
cmd /c mklink /J "$D\linked\node_modules\pkg-link" "$fake\store\pkg" | Out-Null
# Never entered: a project inside a never-touch folder and one inside a sync folder.
NodeProject "$D\private\secret-app"
NodeProject "$U\Nextcloud\synced-app"
Txt "$A\Nextcloud\nextcloud.cfg" "[Accounts]`n0\Folders\1\localPath=$($U -replace '\\', '/')/Nextcloud/`n"

# A repo with an origin and worktrees: merged and clean, locked, and one whose .env differs.
G init -q --bare "$fake\remotes\origin.git"
NodeProject "$D\repo"
Txt "$D\repo\.env" 'A=1'
G -C "$D\repo" remote add origin "$fake\remotes\origin.git"
G -C "$D\repo" push -q origin main
foreach ($b in 'merged', 'envdiff') { G -C "$D\repo" worktree add -q "$D\repo-wt\$b" -b $b }
G -C "$D\repo-wt\merged" commit -q --allow-empty -m work
G -C "$D\repo" merge -q --ff-only merged; G -C "$D\repo" push -q origin main
MB "$D\repo-wt\merged\node_modules\x" 1
cmd /c mklink /J "$D\repo-wt\merged\node_modules\shared" "$D\repo\node_modules" | Out-Null
Copy-Item -LiteralPath "$D\repo\.env" "$D\repo-wt\merged\.env"
G -C "$D\repo-wt\envdiff" push -q origin envdiff; Txt "$D\repo-wt\envdiff\.env" 'A=2'
G -C "$D\repo" worktree add -q "$D\repo-wt\locked" -b locked; G -C "$D\repo" push -q origin locked
G -C "$D\repo" worktree lock --reason "agent running" "$D\repo-wt\locked"

# Caches next to things that are not caches.
MB "$L\ms-playwright\chromium-1200\chrome.exe" 2
Txt "$L\ms-playwright\mcp-chrome-profile\Default\Network\Cookies" 's'
MB "$L\Google\Chrome\User Data\Default\Cache\Cache_Data\data_1" 3
Txt "$L\Google\Chrome\User Data\Default\Network\Cookies" 's'
MB "$L\npm-cache\_cacache\content-v2\x" 2
MB "$L\keepme-updater\blob" 2
MB "$L\foo-updater\installer.exe" 2
MB "$A\Nextcloud\Nextcloud-1.0.0-x64.msi" 2
MB "$A\Code\CachedExtensionVSIXs\ext.vsix" 2
MB "$L\Temp\old-thing\x" 1
# An editor extension downgraded on purpose: extensions.json names the older one.
$E = "$U\.vscode\extensions"; MB "$E\pub.ext-1.0.0\a" 1; MB "$E\pub.ext-2.0.0\a" 1
Txt "$E\extensions.json" '[{"identifier":{"id":"pub.ext"},"relativeLocation":"pub.ext-1.0.0"}]'
# An archive that may be the only copy, and a "photo" far too big for one.
MB "$U\Downloads\photos.zip" 101
MB "$U\Downloads\IMG_0001.jpg" 3
# uv's cache is one folder however it's spelled; a tool's plain Cache folder isn't an Electron app.
MB "$L\uv\cache\archive-v0\x" 1; G init -q "$L\uv\cache\git-v0\checkouts\abc"
MB "$L\toolx\Cache\blob" 25
MB "$A\FakeElectron\Cache\Cache_Data\data_1" 25; Txt "$A\FakeElectron\Local State" '{}'
# Edge keeps GrShaderCache and ShaderCache in User Data itself; they aren't profiles.
MB "$L\Microsoft\Edge\User Data\ShaderCache\Cache\x" 1; MB "$L\Microsoft\Edge\User Data\Default\Cache\y" 1
Txt "$L\Microsoft\Edge\User Data\Default\Preferences" '{}'
# Tool data that belongs to installed dev tools, not a leftover app.
MB "$L\ms-playwright-mcp\mcp-chrome-1\x" 1; MB "$L\NuGet\v3-cache\x" 1
# A cache whose app (apps.tsv) runs, one whose app runs only as a test browser, and an agent CLI's repo.
MB "$L\fakeb-updater\blob" 2; MB "$L\fakec-updater\blob" 2
NodeProject "$D\agentproj"
New-Item -ItemType Directory -Force -Path "$fake\bin" | Out-Null
foreach ($n in 'fakeb', 'fakec', 'claude', 'fakeelectron') { Copy-Item -LiteralPath "$env:SystemRoot\System32\cmd.exe" "$fake\bin\$n.exe" }
# For recheck.ps1: a folder reached through a junction, junctions inside a folder and as a path, a glob match.
MB "$fake\real-dev\code\tool\.venv\lib\big" 1; New-Item -ItemType Directory -Force -Path "$fake\real-dev\code\tool2\src" | Out-Null
cmd /c mklink /J "$U\Dev" "$fake\real-dev" | Out-Null
MB "$L\dropme\blob" 1; MB "$L\appx\keep.db" 1; MB "$L\appx\tmp" 1
MB "$fake\store2\keep.bin" 1; MB "$L\droplinks\own\x" 1
cmd /c mklink /J "$L\droplinks\pkg" "$fake\store2" | Out-Null
MB "$fake\store3\keep.bin" 1; cmd /c mklink /J "$L\alink" "$fake\store3" | Out-Null

# Everything old enough to count as idle.
Get-ChildItem -LiteralPath $fake -Recurse -Force -ErrorAction SilentlyContinue | Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } | ForEach-Object { try { $_.LastWriteTime = $old } catch { } }
MB "$A\Nextcloud\Nextcloud-2.0.0-x64.msi" 2   # this week's: may be mid-install

$conf = "$U\.config\storage-reclaim"; New-Item -ItemType Directory -Force -Path $conf | Out-Null
[IO.File]::WriteAllLines("$conf\never-touch.txt", @("~\AppData\Local\keepme-updater`tthe user said keep", "~\Documents\private`toff limits", "~\Dev\code\tool2`tthrough a junction", "~\AppData\Local\appx\*.db`ta file inside a cache"))
[IO.File]::WriteAllLines("$conf\apps.tsv", @("%LOCALAPPDATA%\fakeb-updater`tfakeb.exe", "%LOCALAPPDATA%\fakec-updater`tfakec.exe"))
[IO.File]::WriteAllLines("$conf\decisions.tsv", @("date`tpath`tdecision`trecheck`tnote", "2026-01-01`t~\AppData\Local\foo-updater`tkeep`t2999-01-01`ttest"))

# A process sitting in busy-app's root, and one named on a command line from the parent folder.
$pids += (Start-Process powershell -ArgumentList '-NoProfile', '-Command', 'Start-Sleep 300' -WorkingDirectory "$D\busy-app" -WindowStyle Hidden -PassThru).Id
$pids += (Start-Process cmd -ArgumentList '/c', 'ping -n 300 127.0.0.1 >nul & rem app1\server.py' -WorkingDirectory "$D\ws" -WindowStyle Hidden -PassThru).Id
$pids += (Start-Process "$fake\bin\fakeb.exe" -ArgumentList '/c', 'ping -n 300 127.0.0.1 >nul' -WorkingDirectory $fake -WindowStyle Hidden -PassThru).Id
$pids += (Start-Process "$fake\bin\fakec.exe" -ArgumentList '/c', 'ping -n 300 127.0.0.1 >nul & rem --user-data-dir=x' -WorkingDirectory $fake -WindowStyle Hidden -PassThru).Id
$pids += (Start-Process "$fake\bin\claude.exe" -ArgumentList '/k' -WorkingDirectory "$D\agentproj" -WindowStyle Hidden -PassThru).Id
$pids += (Start-Process cmd -ArgumentList '/c', 'ping -n 300 127.0.0.1 >nul' -WorkingDirectory "$fake\real-dev\code\tool" -WindowStyle Hidden -PassThru).Id
Start-Sleep -Milliseconds 800

# Files only: folder timestamps move on their own. PowerShell writes its module cache (pwsh its startup data) and a policy
# test file under the (fake) LOCALAPPDATA and TEMP; those are the shell, not the scan.
function Snapshot { Get-ChildItem -LiteralPath $fake -Recurse -Force -File -ErrorAction SilentlyContinue | Where-Object { $_.FullName -notlike "$U\.config*" -and $_.FullName -notlike "$L\Microsoft\Windows\*" -and $_.FullName -notlike "$L\Microsoft\PowerShell\*" -and $_.Name -notlike '__PSScriptPolicyTest*' } | ForEach-Object { "$($_.FullName)|$($_.Length)|$($_.LastWriteTimeUtc.Ticks)" } | Sort-Object }
$before = Snapshot

function Run([hashtable]$extra, [string]$script = $scan, [string[]]$argv = @()) {
    $save = @{}
    $vars = @{ USERPROFILE = $U; APPDATA = $A; LOCALAPPDATA = $L; TEMP = "$L\Temp"; TMP = "$L\Temp"; XDG_CONFIG_HOME = $null; CLAUDE_CONFIG_DIR = $null; CODEX_HOME = $null
               OneDrive = $null; OneDriveCommercial = $null; OneDriveConsumer = $null; PLAYWRIGHT_BROWSERS_PATH = $null; npm_config_cache = "$L\npm-cache"; PIP_CACHE_DIR = $null
               STORAGE_RECLAIM_MIN_MB = '0'; STORAGE_RECLAIM_ROWS = '60'; STORAGE_RECLAIM_ODD_MB = '1'; STORAGE_RECLAIM_PROJECT_ROOTS = $D
               STORAGE_RECLAIM_LOCK_DIR = '.locks'; STORAGE_RECLAIM_WORKTREE_SUFFIX = '-worktrees'; STORAGE_RECLAIM_METADATA_ONLY = $null }
    if ($extra) { foreach ($k in $extra.Keys) { $vars[$k] = $extra[$k] } }
    foreach ($k in $vars.Keys) { $save[$k] = [Environment]::GetEnvironmentVariable($k); [Environment]::SetEnvironmentVariable($k, $vars[$k]) }
    $o = (& $HOST_EXE -NoProfile -File $script @argv 2>&1 | Out-String)   # inherits the caller's execution policy
    $script:status = $LASTEXITCODE
    foreach ($k in $save.Keys) { [Environment]::SetEnvironmentVariable($k, $save[$k]) }
    return $o
}
$out = Run @{}
$after = Snapshot

$table = ($out -split "`r?`n" | ForEach-Object -Begin { $on = $false } -Process { if ($_ -like 'QUICK WINS*') { $on = $true }; if ($on) { $_ }; if ($_ -like 'back:*') { $on = $false } }) -join "`n"
function Row([string]$t) { ($table -split "`n") | Where-Object { $_.Contains($t) } | Select-Object -First 1 }
function IdOf([string]$t) { $r = Row $t; if ($r) { ($r -split '\s+')[0] } }
$rec = if ($out -match 'rec = ([QR0-9 ]+) ') { " $($matches[1].Trim()) " } else { '' }
function Has([string]$t) { return $out.Contains($t) }

Check 'exits 0' ($status -eq 0)
Check 'starts with the QUICK WINS line' ($out.TrimStart().StartsWith('QUICK WINS'))
Check 'prints the back legend' (Has 'back: none = junk')
Check 'prints a rec line' (Has 'rec = Q')
foreach ($sec in 'WORKTREES', 'PROJECTS', 'SYSTEM SIDE', 'LEFTOVERS', 'DRAINS', 'NEEDS A LOOK', 'HELD BACK', 'ACTIONS') { Check "prints section: $sec" (Has "=== $sec") }
Check 'no PowerShell errors' (-not ($out -match 'Exception|is not recognized|ParserError'))

$i = IdOf 'idle-app'
Check 'idle project gets a rebuild row' ([bool]$i)
Check 'idle row names node_modules and .next' ((Row 'idle-app') -match 'node_modules, \.next')
Check 'idle project is in rec' ($i -and $rec.Contains(" $i "))
Check 'busy project (process cwd at its root) gets no row' (-not (IdOf 'busy-app'))
Check 'busy node_modules listed under HELD BACK' (Has '~\Documents\busy-app\node_modules  [in use]')
Check 'app started from the parent folder with a path argument is in use' (-not (IdOf 'ws\app1'))
Check 'a dist\ git tracks is not proposed' (-not (IdOf 'tracked-dist'))
Check 'dist\ outside git is not proposed' (-not (IdOf 'thesis'))
Check 'a project holding a lock file is not proposed' (-not (IdOf 'locked-app'))
Check 'lock_dir hold is named' (Has 'locked-app\node_modules  [locked]')
Check 'worktree_suffix folders are not proposed' (-not (IdOf 'proj-worktrees'))
Check 'a .venv holding a git checkout is not proposed' (-not (IdOf 'pyproj'))
Check 'the git checkout hold is named' (Has 'pyproj\.venv  [holds a git checkout]')
Check 'a never-touch folder is never entered, not even listed' (-not (Has 'secret-app'))
Check 'a sync folder is never entered' (-not (Has 'synced-app'))
Check 'the sync folder is named' (Has 'sync folders, never proposed')

$w = IdOf 'worktree ~\Documents\repo-wt\merged'
Check 'merged clean worktree gets a git row' ([bool]$w)
Check 'worktree row is labelled git' ((Row 'repo-wt\merged') -match ' git ')
Check 'worktree action is git worktree remove' (Has "git -C '$D\repo' worktree remove '$D\repo-wt\merged'")
Check 'a worktree holding a junction loses it as a link before git worktree remove' ($out -match [regex]::Escape("recheck.ps1' -Rm '$D\repo-wt\merged\node_modules'; if (`$LASTEXITCODE -ne 0) { `$held = 1 }; if (`$held -eq 0) { git -C '$D\repo' worktree remove '$D\repo-wt\merged' }"))
Check 'worktree whose .env differs is not proposed' (-not (IdOf 'repo-wt\envdiff'))
Check 'envdiff shows 1 local-only file' ($out -match [regex]::Escape('repo-wt\envdiff  [envdiff, 0 dirty') + '.*local-only files: 1\]')
Check 'locked worktree is not proposed' (-not (IdOf 'repo-wt\locked'))
Check 'locked worktree shows its reason' (Has 'LOCKED (agent running)')

$lk = Row 'linked:'
Check 'a junction inside node_modules is not counted (50 MB store outside)' ($lk -and $lk -match '\s0\.0\s')
Check 'delete rows run recheck.ps1' ($out -match [regex]::Escape("recheck.ps1' -Rm '$D\linked\node_modules'"))
Check 'no action uses Remove-Item -Recurse or rd /s' (-not ($out -match "Remove-Item -LiteralPath '[^']*' -Recurse|rd /s"))

Check 'playwright browser builds get a row' ([bool](IdOf 'ms-playwright: 1 browser build'))
Check 'the MCP login profile is never in an action' (-not (Has 'mcp-chrome-profile"'))
# apps.tsv's template rows always count, so a real Chrome running on the test machine holds the row.
Check 'browser caches get a row' ([bool](IdOf 'Chrome caches') -or (Has '[Chrome is running]'))
Check 'browser cookies are never in an action' (-not ($out -match 'Network\\Cookies'))
Check 'npm cache gets a regrows row' ([bool](IdOf '_cacache'))
Check 'never-touch path is not proposed' (-not ($out -match 'rd /s /q "[^"]*keepme-updater'))
Check 'never-touch hold is named' (Has 'keepme-updater  [never-touch]')
Check 'a keep decision before its recheck is not proposed' (-not (Has 'foo-updater)'))
Check 'an old Nextcloud installer gets a row' ([bool](IdOf '1 old Nextcloud installer'))
Check "this week's Nextcloud installer is left alone" (-not (Has 'Nextcloud-2.0.0'))
Check 'editor installers get a row' ([bool](IdOf 'Code: extension installers'))
Check 'old temp items get a row' ([bool](IdOf 'untouched 7+ d'))
Check 'the extension version not in use is proposed' (Has "$E\pub.ext-2.0.0")
Check 'the active (older) extension version is kept' (-not (Has "$E\pub.ext-1.0.0"))
Check 'an archive never gets an ID' (-not (IdOf 'photos.zip'))
Check 'an oversized photo is flagged, never an ID' ((Has 'IMG_0001.jpg  [too big for its type') -and -not (IdOf 'IMG_0001'))
Check 'needs a look counts both' (Has 'needs a look: 2 files')
Check 'prints the survey-only footer' (Has 'nothing deleted')
Check 'uv cache is one row, however it is spelled' (@(($out -split "`r?`n") | Where-Object { $_ -match '(?i)uv\\cache' -and $_ -notmatch '^Q\d+\t' }).Count -eq 1)
Check "a tool's plain Cache folder is not an Electron app" (-not ($out -match "(Q\d+\t|\[).*toolx"))
Check 'an Electron app with a Chromium profile gets a row' ([bool](IdOf 'FakeElectron app caches'))
Check "Edge's ShaderCache is not a profile (no nested rows)" (-not (Has 'ShaderCache\Cache'))
Check 'Edge profile caches get a row' ([bool](IdOf 'Edge caches'))
Check 'dev tool data is not a leftover' (-not ($out -match '\\(ms-playwright-mcp|NuGet)\r?\n'))
Check "a cache whose app runs (apps.tsv) is held" ((Has 'fakeb-updater  [fakeb is running]') -and -not ($out -match "Q\d+\t.*fakeb-updater"))
Check 'a test browser on its own --user-data-dir does not hold the cache' ($out -match "Q\d+\t.*fakec-updater")
Check "an agent CLI's cwd doesn't hold a repo's build output" ([bool](IdOf 'agentproj'))
$fixed = @([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object { $_.Name.TrimEnd('\') })
Check 'QUICK WINS names free space on every fixed drive' (-not ($fixed | Where-Object { -not ($out.Split("`n")[0]).Contains("$_ ") }))
Check 'fake profile unchanged outside the keep-lists (nothing deleted)' (($before -join "`n") -eq ($after -join "`n"))

# metadata_only: proving the worktree's .env matches means reading it, so the worktree is held.
$out = Run @{ STORAGE_RECLAIM_METADATA_ONLY = 'true' }
$table = ($out -split "`r?`n" | ForEach-Object -Begin { $on = $false } -Process { if ($_ -like 'QUICK WINS*') { $on = $true }; if ($on) { $_ }; if ($_ -like 'back:*') { $on = $false } }) -join "`n"
Check 'metadata_only says so' (Has 'metadata_only: no file is read or hashed')
Check 'metadata_only holds a worktree it cannot compare' (-not (IdOf 'worktree ~\Documents\repo-wt\merged'))

# recheck.ps1: the delete-time re-check, then a delete.
$rc = Join-Path $PSScriptRoot '..\skills\storage-reclaim\scripts\recheck.ps1'
function RRun([string[]]$argv) { Run @{} $rc $argv }
$o = RRun @("$L\dropme", "$L\fakeb-updater", "$L\keepme-updater", "$D\busy-app\node_modules", "$D\agentproj\.next"); $st = $status
Check 'recheck: a free path passes (its own command line does not hold it)' ($o.Contains('ok     ~\AppData\Local\dropme'))
Check "recheck: a running app's cache is held" ($o.Contains('HELD   ~\AppData\Local\fakeb-updater  (fakeb is running'))
Check 'recheck: never-touch is held' ($o.Contains('HELD   ~\AppData\Local\keepme-updater  (never-touch'))
Check 'recheck: a process in the repo holds its build output' ($o.Contains('HELD   ~\Documents\busy-app\node_modules  (runs in ~\Documents\busy-app'))
Check "recheck: an agent CLI in the repo doesn't" ($o.Contains('ok     ~\Documents\agentproj\.next'))
Check 'recheck: exits 1 when anything is held' ($st -eq 1)
# The scan proposed FakeElectron's cache while it was closed; it has opened since.
$pids += (Start-Process "$fake\bin\fakeelectron.exe" -ArgumentList '/k' -WorkingDirectory $fake -WindowStyle Hidden -PassThru).Id
Start-Sleep -Milliseconds 500
$o = RRun @("$A\FakeElectron\Cache")
Check 'recheck: an Electron app that opened after the scan holds its cache (no apps.tsv row)' ($o.Contains('HELD   ~\AppData\Roaming\FakeElectron\Cache  (FakeElectron is running'))
$o = RRun @("$U\Dev\code\tool", "$fake\real-dev\code\tool2", "$L\appx", "$D\idle-app\.git", "$D\idle-app", "$L\uv\cache")
Check 'recheck: a process in a folder reached through a junction holds it' ($o.Contains('HELD   ~\Dev\code\tool  ('))
Check 'recheck: a never-touch entry under a junction holds the real path' ($o -match [regex]::Escape("HELD   $fake\real-dev\code\tool2  (never-touch"))
Check 'recheck: a folder holding a never-touch glob match is held' ($o.Contains('HELD   ~\AppData\Local\appx  (never-touch'))
Check 'recheck: a .git folder is held' ($o.Contains('HELD   ~\Documents\idle-app\.git  (never-touch'))
Check 'recheck: a folder holding a git checkout is held' ($o.Contains('HELD   ~\Documents\idle-app  (holds a git checkout'))
Check "recheck: a package manager's own git repos don't hold its cache" ($o.Contains('ok     ~\AppData\Local\uv\cache'))
$o = RRun @('-Rm', "$L\dropme"); $st = $status
Check 'recheck -Rm deletes a path that passes' (-not (Test-Path -LiteralPath "$L\dropme") -and $st -eq 0)
Check 'recheck -Rm prints what it freed' ($o -match 'freed  ~\\AppData\\Local\\dropme  measured [\d.]+ GB, drive \+' -and $o -match 'free on ')
Check 'recheck -Rm left everything else alone' (Test-Path -LiteralPath "$L\keepme-updater")
$o = RRun @('-Rm', "$L\droplinks", "$L\alink"); $st = $status
Check 'recheck -Rm removes a folder holding a junction' (-not (Test-Path -LiteralPath "$L\droplinks") -and $st -eq 0)
Check "recheck -Rm never empties a junction's target" (Test-Path -LiteralPath "$fake\store2\keep.bin")
Check 'recheck -Rm removes a junction given as a path as a link only' ((-not (Test-Path -LiteralPath "$L\alink")) -and (Test-Path -LiteralPath "$fake\store3\keep.bin") -and $o.Contains('its target stays'))

# Whole drives and main folders. -Rm only ever gets paths inside $fake here: a drive letter that subst
# points at a folder in it, and the fake profile. The real C:\ is asked about without -Rm.
$drv = "$fake\drive"; MB "$drv\own\keep.bin" 1; MB "$drv\junk\x" 1; $mark = Split-Path -Leaf $fake; Txt "$drv\$mark" 'x'
$mine = $false   # the letter counts only when our own marker is seen through it
foreach ($letter in 'X', 'Y', 'W', 'V', 'U', 'T') {
    if ([IO.Directory]::Exists("${letter}:\")) { continue }
    & subst "${letter}:" $drv 2>&1 | Out-Null
    if ([IO.File]::Exists("${letter}:\$mark")) { $mine = $true; break }
}
Check 'a folder stands in as a drive' $mine
if ($mine) {
    $o = RRun @('-Rm', "${letter}:\"); $st = $status
    Check 'lock: -Rm on a whole drive deletes nothing and exits 2' ((Test-Path -LiteralPath "$drv\own\keep.bin") -and (Test-Path -LiteralPath "$drv\junk\x") -and $st -eq 2 -and $o.Contains('a whole drive'))
    $o = RRun @('-Rm', "${letter}:\junk", "${letter}:\"); $st = $status
    Check 'lock: one bad path refuses the whole run, the good path stays too' ((Test-Path -LiteralPath "$drv\junk\x") -and $st -eq 2)
    $o = RRun @('-Rm', "${letter}:\junk\.."); Check 'lock: a path that climbs up to the drive' ((Test-Path -LiteralPath "$drv\own\keep.bin") -and $status -eq 2)
    New-Item -ItemType Directory -Force -Path "$drv\Windows\x", "$drv\Users\someone\x" | Out-Null
    $o = RRun @('-Rm', "${letter}:\Windows"); Check 'lock: a Windows folder on any drive' ((Test-Path -LiteralPath "$drv\Windows\x") -and $status -eq 2)
    $o = RRun @('-Rm', "${letter}:\Users\someone"); Check "lock: somebody else's profile" ((Test-Path -LiteralPath "$drv\Users\someone\x") -and $status -eq 2)
    $o = RRun @('-Rm', "${letter}:\junk"); Check 'lock: a folder one level down a drive still goes' (-not (Test-Path -LiteralPath "$drv\junk") -and (Test-Path -LiteralPath "$drv\own\keep.bin") -and $status -eq 0)
    & subst "${letter}:" /d
}
MB "$L\other\x" 1
foreach ($bad in $U, '~', "$U\AppData", $L, $A, $D, "$U\Downloads", $fake) {
    $o = RRun @('-Rm', "$L\other", $bad)
    Check "lock: $($bad.Replace($fake, '<fake>'))" ((Test-Path -LiteralPath "$L\other\x") -and (Test-Path -LiteralPath "$D\idle-app") -and $status -eq 2 -and $o.Contains('REFUSED'))
}
# The command that went wrong on 2027-01-01: one path, handed over letter by letter.
$letters = [string[]]'C:\Users\me\AppData\Local\npm_cache'.ToCharArray()
$o = RRun $letters
Check 'lock: a path that came apart into letters is refused' ($status -eq 2 -and $o.Contains("REFUSED '\'  (not a full path)") -and $o -notmatch '(?m)^ok ')
$o = RRun @('C:\', 'C:/', 'c:\.', 'C:', '\', '/', '\\?\C:\', '\\localhost\C$', 'C:\Users', 'C:\Windows', 'C:\Program Files', 'C:\PROGRA~1', 'C:\Users\..', 'C:\*', 'node_modules', '..\x', '\Windows')
Check 'lock: every way to write the real drive and its main folders' ($status -eq 2 -and ([regex]::Matches($o, "(?m)^REFUSED ")).Count -eq 17)
$o = RRun @("$L\other"); Check 'lock: an ordinary path still passes' ($o.Contains('ok     ~\AppData\Local\other') -and $status -eq 0)
# Delete() itself, without the checks in front of it. Its text only names a folder inside $fake.
$src = [IO.File]::ReadAllText($rc); $cs = [regex]::Match($src, "(?s)Add-Type -TypeDefinition @'\r?\n(.*?)\r?\n'@").Groups[1].Value
Add-Type -TypeDefinition $cs
MB "$fake\last\home\x" 1; MB "$fake\last\free\x" 1
function Gone([string]$p) { try { [SRRecheck]::Delete($p) } catch { 'threw' } }
Check 'last lock: Delete refuses everything until it has the list' ((Gone "$fake\last\free") -eq 'threw' -and (Test-Path -LiteralPath "$fake\last\free\x"))
[SRRecheck]::Keep([string[]]@("$fake\last\home"))
Check 'last lock: Delete refuses a main folder and the folder above it' ((Gone "$fake\last\home") -eq 'threw' -and (Gone "$fake\last") -eq 'threw' -and (Test-Path -LiteralPath "$fake\last\home\x"))
cmd /c mklink /J "$fake\last\way" "$fake\last" | Out-Null
Check 'last lock: also through a junction on the way' ((Gone "$fake\last\way\home") -eq 'threw' -and (Test-Path -LiteralPath "$fake\last\home\x"))
Check 'last lock: Locked names a drive' ([SRRecheck]::Locked('C:\') -match 'whole drive')
Check 'last lock: a free folder goes' ((Gone "$fake\last\free") -eq $true -and -not (Test-Path -LiteralPath "$fake\last\free"))

# First run without keep-lists copies the templates.
Remove-Item -LiteralPath $conf -Recurse -Force
$null = Run @{}
Check 'first run copies the keep-list templates' ((Test-Path -LiteralPath "$conf\never-touch.txt") -and (Test-Path -LiteralPath "$conf\decisions.tsv") -and (Test-Path -LiteralPath "$conf\apps.tsv"))
Check 'never-touch template holds comments only' (-not (Get-Content -LiteralPath "$conf\never-touch.txt" | Where-Object { $_ -and -not $_.StartsWith('#') }))

foreach ($p in $pids) { & taskkill /PID $p /T /F 2>&1 | Out-Null }
Remove-Item Env:GIT_AUTHOR_DATE, Env:GIT_COMMITTER_DATE -ErrorAction SilentlyContinue
cmd /c rd /s /q "\\?\$fake"

if ($script:fail -eq 0) { 'all passed' } else { 'failures' }
exit $script:fail
