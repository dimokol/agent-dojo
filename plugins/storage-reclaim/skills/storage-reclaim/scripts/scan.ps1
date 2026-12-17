# storage-reclaim for Windows: read-only survey. It deletes nothing. Its only write is the
# keep-lists, copied from the templates on the first run (~\.config\storage-reclaim).
# It reads names, sizes, dates, git metadata and process command lines. File contents are read
# only to compare a worktree's ignored files with the main checkout, and not at all with metadata_only.
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scan.ps1   (Windows PowerShell 5.1 or pwsh)
#
# Prints QUICK WINS first (the table to act on and the rec set), then the details,
# then the exact command behind each ID. Same contract as scan.sh.
#
# Settings: plugin option, then env var, then default.
#   lock_dir         CLAUDE_PLUGIN_OPTION_LOCK_DIR         STORAGE_RECLAIM_LOCK_DIR         empty: skip
#   worktree_suffix  CLAUDE_PLUGIN_OPTION_WORKTREE_SUFFIX  STORAGE_RECLAIM_WORKTREE_SUFFIX  empty: skip
#   project_roots    CLAUDE_PLUGIN_OPTION_PROJECT_ROOTS    STORAGE_RECLAIM_PROJECT_ROOTS    semicolon-separated here
#   idle_days        CLAUDE_PLUGIN_OPTION_IDLE_DAYS        STORAGE_RECLAIM_IDLE_DAYS        7
#   metadata_only    CLAUDE_PLUGIN_OPTION_METADATA_ONLY    STORAGE_RECLAIM_METADATA_ONLY    false
# STORAGE_RECLAIM_MIN_MB (default 200) and STORAGE_RECLAIM_ROWS (default 10) shape the table.
# STORAGE_RECLAIM_ODD_MB (default 1000): a photo, song or document bigger than this is flagged.

$ErrorActionPreference = 'Continue'
Set-StrictMode -Off
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$env:GIT_OPTIONAL_LOCKS = '0'   # git status would otherwise rewrite each index it reads
$t0 = Get-Date
$inv = [Globalization.CultureInfo]::InvariantCulture
$DOT = [char]0x00B7; $ARROW = [char]0x2192; $ELL = [char]0x2026

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class SRScan {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WFD {
        public uint Attr; public uint C0, C1, A0, A1, W0, W1; public uint SizeHigh, SizeLow, R0, R1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string Alt;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr FindFirstFileExW(string p, int level, out WFD d, int op, IntPtr filter, int flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool FindNextFileW(IntPtr h, out WFD d);
    [DllImport("kernel32.dll")] static extern bool FindClose(IntPtr h);
    const uint DIR = 0x10, REPARSE = 0x400;

    public class Entry { public string Path; public string Name; public bool Dir; public bool Link; public long Size; public DateTime Mtime; }

    // Long paths: \\?\ lifts the 260-character limit that deep node_modules trees hit.
    static string Ext(string p) { return p.StartsWith(@"\\?\") ? p : p.StartsWith(@"\\") ? @"\\?\UNC\" + p.Substring(2) : @"\\?\" + p; }

    public static List<Entry> List(string dir) {
        var r = new List<Entry>(); WFD d;
        IntPtr h = FindFirstFileExW(Ext(dir.TrimEnd('\\')) + @"\*", 1, out d, 0, IntPtr.Zero, 2);
        if (h == new IntPtr(-1)) return r;
        try {
            do {
                if (d.Name == "." || d.Name == "..") continue;
                var e = new Entry();
                e.Name = d.Name; e.Path = dir.TrimEnd('\\') + "\\" + d.Name;
                e.Dir = (d.Attr & DIR) != 0; e.Link = (d.Attr & REPARSE) != 0;
                e.Size = ((long)d.SizeHigh << 32) | d.SizeLow;
                e.Mtime = DateTime.FromFileTimeUtc(((long)d.W1 << 32) | d.W0);
                r.Add(e);
            } while (FindNextFileW(h, out d));
        } finally { FindClose(h); }
        return r;
    }

    static bool Under(string p, string[] prefixes) {
        if (prefixes == null) return false;
        foreach (var x in prefixes) {
            if (string.IsNullOrEmpty(x)) continue;
            if (string.Equals(p, x, StringComparison.OrdinalIgnoreCase)) return true;
            if (p.StartsWith(x.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }
    static bool In(string name, string[] names) {
        if (names == null) return false;
        foreach (var n in names) if (string.Equals(name, n, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    // Bytes and newest file time under a path. Junctions and symlinks are not followed: they
    // point at something stored elsewhere, and rd removes the link, never the target.
    public static long[] Measure(string path, string[] skip) {
        long bytes = 0; long newest = 0;
        try {
            var attr = System.IO.File.GetAttributes(path);
            if ((attr & System.IO.FileAttributes.Directory) == 0) {
                var fi = new System.IO.FileInfo(path);
                return new long[] { fi.Length, fi.LastWriteTimeUtc.Ticks };
            }
            if ((attr & System.IO.FileAttributes.ReparsePoint) != 0) return new long[] { 0, 0 };
        } catch { }
        var stack = new Stack<string>(); stack.Push(path);
        while (stack.Count > 0) {
            var d = stack.Pop();
            foreach (var e in List(d)) {
                if (e.Dir) { if (!e.Link && !Under(e.Path, skip)) stack.Push(e.Path); continue; }
                bytes += e.Size; if (e.Mtime.Ticks > newest) newest = e.Mtime.Ticks;
            }
        }
        return new long[] { bytes, newest };
    }

    // True when path is a junction or symlink, or holds one (links are not entered).
    public static bool HasLink(string path) {
        try { if ((System.IO.File.GetAttributes(path) & System.IO.FileAttributes.ReparsePoint) != 0) return true; } catch { return false; }
        var stack = new Stack<string>(); stack.Push(path);
        while (stack.Count > 0) {
            foreach (var e in List(stack.Pop())) {
                if (e.Link) return true;
                if (e.Dir) stack.Push(e.Path);
            }
        }
        return false;
    }

    // True when a file under dir was written after cutoff; folders named in prune are skipped.
    public static bool HasNewer(string dir, DateTime cutoffUtc, string[] prune) {
        var stack = new Stack<string>(); stack.Push(dir);
        while (stack.Count > 0) {
            foreach (var e in List(stack.Pop())) {
                if (e.Dir) { if (!e.Link && !In(e.Name, prune)) stack.Push(e.Path); continue; }
                if (e.Mtime > cutoffUtc) return true;
            }
        }
        return false;
    }

    // Files named in files and folders named in dirs, to maxDepth. Matched folders and folders in
    // prune aren't entered; neither is anything at or under skip (never-touch, off-limits).
    public static List<string> Find(string[] roots, int maxDepth, string[] prune, string[] files, string[] dirs, string[] skip, int limit) {
        var r = new List<string>();
        var stack = new Stack<KeyValuePair<string, int>>();
        foreach (var root in roots) if (!Under(root, skip)) stack.Push(new KeyValuePair<string, int>(root, 0));
        while (stack.Count > 0) {
            var cur = stack.Pop();
            foreach (var e in List(cur.Key)) {
                if (Under(e.Path, skip)) continue;
                if (e.Dir) {
                    if (In(e.Name, dirs)) { r.Add(e.Path); if (limit > 0 && r.Count >= limit) return r; continue; }
                    if (e.Link || In(e.Name, prune) || cur.Value + 1 >= maxDepth) continue;
                    stack.Push(new KeyValuePair<string, int>(e.Path, cur.Value + 1));
                } else if (In(e.Name, files)) { r.Add(e.Path); if (limit > 0 && r.Count >= limit) return r; }
            }
        }
        return r;
    }

    // Files over minBytes with one of the extensions: "bytes<TAB>ticks<TAB>path".
    public static List<string> FindBig(string[] roots, int maxDepth, string[] exts, long minBytes, string[] prune, string[] skip) {
        var r = new List<string>();
        var stack = new Stack<KeyValuePair<string, int>>();
        foreach (var root in roots) if (!Under(root, skip)) stack.Push(new KeyValuePair<string, int>(root, 0));
        while (stack.Count > 0) {
            var cur = stack.Pop();
            foreach (var e in List(cur.Key)) {
                if (Under(e.Path, skip)) continue;
                if (e.Dir) {
                    if (!e.Link && !In(e.Name, prune) && cur.Value + 1 < maxDepth) stack.Push(new KeyValuePair<string, int>(e.Path, cur.Value + 1));
                    continue;
                }
                if (e.Size < minBytes) continue;
                foreach (var x in exts) {
                    if (e.Name.EndsWith(x, StringComparison.OrdinalIgnoreCase)) { r.Add(e.Size + "\t" + e.Mtime.Ticks + "\t" + e.Path); break; }
                }
            }
        }
        return r;
    }

    // A process's working directory, read from its PEB (64-bit processes this user can open).
    // Windows has no lsof; this closes the gap of a dev server started in a project folder
    // with relative arguments (node scripts/dev.mjs).
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll")] static extern bool IsWow64Process(IntPtr h, out bool wow);
    [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr[] info, int len, out int ret);
    static IntPtr ReadPtr(IntPtr h, IntPtr addr) {
        var b = new byte[8]; IntPtr n;
        if (!ReadProcessMemory(h, addr, b, (IntPtr)8, out n)) return IntPtr.Zero;
        return (IntPtr)BitConverter.ToInt64(b, 0);
    }
    public static string Cwd(int pid) {
        if (IntPtr.Size != 8) return null;
        IntPtr h = OpenProcess(0x0410, false, pid);
        if (h == IntPtr.Zero) return null;
        try {
            bool wow; if (IsWow64Process(h, out wow) && wow) return null;
            var pbi = new IntPtr[6]; int ret;
            if (NtQueryInformationProcess(h, 0, pbi, IntPtr.Size * 6, out ret) != 0) return null;
            IntPtr pars = ReadPtr(h, pbi[1] + 0x20);
            if (pars == IntPtr.Zero) return null;
            var us = new byte[16]; IntPtr n;
            if (!ReadProcessMemory(h, pars + 0x38, us, (IntPtr)16, out n)) return null;
            int len = BitConverter.ToUInt16(us, 0);
            IntPtr buf = (IntPtr)BitConverter.ToInt64(us, 8);
            if (len <= 0 || len > 4096 || buf == IntPtr.Zero) return null;
            var s = new byte[len];
            if (!ReadProcessMemory(h, buf, s, (IntPtr)len, out n)) return null;
            return System.Text.Encoding.Unicode.GetString(s).TrimEnd('\\');
        } catch { return null; } finally { CloseHandle(h); }
    }
}
'@

# ---------------------------------------------------------------------------
# Settings

function Opt([string]$plugin, [string]$envName, [string]$default) {
    foreach ($n in $plugin, $envName) {
        $v = [Environment]::GetEnvironmentVariable($n)
        if ($v -and $v -notlike '*${*') { return $v }   # an unexpanded plugin placeholder means unset
    }
    return $default
}
$H = $env:USERPROFILE.TrimEnd('\')
$LOCK_DIR = Opt CLAUDE_PLUGIN_OPTION_LOCK_DIR STORAGE_RECLAIM_LOCK_DIR ''
$WT_SUFFIX = Opt CLAUDE_PLUGIN_OPTION_WORKTREE_SUFFIX STORAGE_RECLAIM_WORKTREE_SUFFIX ''
$rootsCfg = Opt CLAUDE_PLUGIN_OPTION_PROJECT_ROOTS STORAGE_RECLAIM_PROJECT_ROOTS ''
$IDLE = 7; [int]::TryParse((Opt CLAUDE_PLUGIN_OPTION_IDLE_DAYS STORAGE_RECLAIM_IDLE_DAYS '7'), [ref]$IDLE) | Out-Null
if ($IDLE -lt 1) { $IDLE = 1 }
$META = (Opt CLAUDE_PLUGIN_OPTION_METADATA_ONLY STORAGE_RECLAIM_METADATA_ONLY 'false') -match '^(1|true|yes|on)$'
$MIN = [long](Opt '' STORAGE_RECLAIM_MIN_MB '200') * 1000000
$ROWS = [int](Opt '' STORAGE_RECLAIM_ROWS '10')
$ODD = [long](Opt '' STORAGE_RECLAIM_ODD_MB '1000') * 1000000

function Full([string]$p) {
    if (-not $p) { return $null }
    $p = $p -replace '/', '\'
    if ($p -eq '~') { $p = $H } elseif ($p.StartsWith('~\')) { $p = $H + $p.Substring(1) }
    try { $p = [IO.Path]::GetFullPath($p) } catch { }
    if ($p.Length -gt 3) { $p = $p.TrimEnd('\') }
    return $p
}
function Tilde([string]$p) { if ($p -and $p.StartsWith($H + '\', 'OrdinalIgnoreCase')) { return '~' + $p.Substring($H.Length) } return $p }
function Under([string]$p, [string]$base) { return $p -and $base -and ($p -ieq $base -or $p.StartsWith($base.TrimEnd('\') + '\', 'OrdinalIgnoreCase')) }
function GB([double]$b) { return ($b / 1e9).ToString('0.0', $inv) }
function NOf([int]$n, [string]$what) { if ($n -eq 1) { return "1 $what" } return "$n ${what}s" }
function Q([string]$s) { return "'" + $s.Replace("'", "''") + "'" }

$ROOTS = @()
# Default roots: the usual folders in the home folder, plus top-level folders on the system drive
# that hold a git repo at most two levels down (C:\code, C:\work\app). Windows folders, program
# folders and Users are never roots. project_roots replaces all of it; absolute paths work there.
$NOT_ROOTS = '^(Windows|Program Files.*|ProgramData|Users|PerfLogs|Recovery|System Volume Information|\$.*|inetpub|Intel|AMD|NVIDIA|Drivers|OneDriveTemp|msys64|cygwin64|cygwin|MSOCache|Config\.Msi|Documents and Settings|tools|vcpkg|Python\d*|tmp|temp)$'
function HasRepo([string]$dir) {
    if (Test-Path -LiteralPath "$dir\.git") { return $true }
    foreach ($a in Get-ChildItem -LiteralPath $dir -Directory -Force -ErrorAction SilentlyContinue | Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) }) {
        if (Test-Path -LiteralPath "$($a.FullName)\.git") { return $true }
        foreach ($b in Get-ChildItem -LiteralPath $a.FullName -Directory -Force -ErrorAction SilentlyContinue | Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) }) {
            if (Test-Path -LiteralPath "$($b.FullName)\.git") { return $true }
        }
    }
    return $false
}
if ($rootsCfg) { $rootList = $rootsCfg -split ';' } else {
    $rootList = @('Documents', 'Projects', 'code', 'Developer', 'src', 'source\repos' | ForEach-Object { "$H\$_" })
    $sysRoot = "$($env:SystemDrive)\"
    foreach ($d in Get-ChildItem -LiteralPath $sysRoot -Directory -Force -ErrorAction SilentlyContinue) {
        if ($d.Name -match $NOT_ROOTS -or ($d.Attributes -band [IO.FileAttributes]::ReparsePoint) -or ($d.Attributes -band [IO.FileAttributes]::Hidden)) { continue }
        if (HasRepo $d.FullName) { $rootList += $d.FullName }
    }
}
foreach ($r in $rootList) { $r = Full $r.Trim(); if ($r -and (Test-Path -LiteralPath $r -PathType Container) -and ($ROOTS -notcontains $r)) { $ROOTS += $r } }
# A root inside another root would be walked twice.
$ROOTS = @($ROOTS | Where-Object { $r = $_; -not ($ROOTS | Where-Object { $_ -ne $r -and (Under $r $_) }) })

$skill = Split-Path -Parent $PSScriptRoot
$conf = if ($env:XDG_CONFIG_HOME) { Join-Path $env:XDG_CONFIG_HOME 'storage-reclaim' } else { "$H\.config\storage-reclaim" }
New-Item -ItemType Directory -Force -Path $conf | Out-Null
foreach ($f in 'never-touch.txt', 'decisions.tsv', 'apps.tsv') { if (-not (Test-Path -LiteralPath "$conf\$f")) { Copy-Item -LiteralPath "$skill\$f" -Destination "$conf\$f" } }

$now = Get-Date
$today = $now.ToString('yyyy-MM-dd')
$details = New-Object Text.StringBuilder
function Say([string]$s) { [void]$details.AppendLine($s) }
function Section([string]$s) { Say ''; Say "=== $s ===" }

# ---------------------------------------------------------------------------
# What must not go: keep-lists, locks, sync folders, other sessions' folders, anything in use.

$NEVER = @('*\.git', '*\.env*'); $KEEP = @(); $LOCKED = @(); $SYNC = @()
function ReadList([string]$file) { if (Test-Path -LiteralPath $file) { Get-Content -LiteralPath $file -Encoding UTF8 | Where-Object { $_ -and -not $_.StartsWith('#') } } }
foreach ($ln in ReadList "$conf\never-touch.txt") { $p = ($ln -split "`t")[0]; if ($p) { $NEVER += (Full $p) } }
foreach ($ln in ReadList "$conf\decisions.tsv") {
    $c = $ln -split "`t"
    if ($c.Count -lt 4 -or $c[0] -eq 'date') { continue }
    if ($c[2] -ne 'keep' -and $c[2] -ne 'user handles') { continue }
    if ($c[3] -match '^\d{4}-\d\d-\d\d$' -and $c[3] -lt $today) { continue }   # recheck date passed: propose again
    $KEEP += (Full $c[1])
}
# Sync folders: deleting in one deletes on the server and every other device too.
foreach ($v in $env:OneDrive, $env:OneDriveCommercial, $env:OneDriveConsumer) { if ($v) { $SYNC += (Full $v) } }
$nc = "$env:APPDATA\Nextcloud\nextcloud.cfg"
if (Test-Path -LiteralPath $nc) { Select-String -LiteralPath $nc -Pattern '\\localPath=(.+)$' | ForEach-Object { $SYNC += (Full $_.Matches[0].Groups[1].Value) } }
$db = "$env:LOCALAPPDATA\Dropbox\info.json"
if (Test-Path -LiteralPath $db) { try { (Get-Content -LiteralPath $db -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { if ($_.Value.path) { $SYNC += (Full $_.Value.path) } } } catch { } }
$SYNC = @($SYNC | Where-Object { $_ } | Select-Object -Unique)

$literalNever = @($NEVER | Where-Object { $_ -notmatch '[*?]' })
$SKIP = @($literalNever + $KEEP + $SYNC)   # never entered by the walkers, not just filtered afterwards
function Glob([string]$pat) { return $pat.Replace('`', '``').Replace('[', '`[').Replace(']', '`]') }
function Covers([string]$p, $entries) { foreach ($e in $entries) { if ($e -and ((Under $p $e) -or (Under $e $p))) { return $true } } return $false }
function Never([string]$p) {
    if (Covers $p $literalNever) { return $true }
    foreach ($pat in $NEVER | Where-Object { $_ -match '[*?]' }) {
        $g = Glob $pat
        if ($p -like $g -or $p -like "$g\*") { return $true }
        if ($pat -eq '*\.git' -or $pat -eq '*\.env*') { continue }   # built-ins: every repo holds one
        # A candidate that holds a match would delete it too.
        if ($pat -match '^([A-Za-z]:|\\\\)') { foreach ($hit in @(Resolve-Path -Path $g -ErrorAction SilentlyContinue)) { if (Under $hit.ProviderPath $p) { return $true } } }
    }
    return $false
}

if ($LOCK_DIR -and $ROOTS) {
    foreach ($d in [SRScan]::Find($ROOTS, 5, @('node_modules', '.git'), @(), @($LOCK_DIR), $SKIP, 0)) {
        if ([SRScan]::List($d).Count) { $LOCKED += (Split-Path -Parent $d) }
    }
}

# Every process: command line, executable, working directory. Gathered once.
$procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
$alive = @{}; foreach ($p in $procs) { $alive[[int]$p.ProcessId] = $p }
$dbText = (($procs | ForEach-Object { "$($_.CommandLine)`n$($_.ExecutablePath)" }) -join "`n").ToLowerInvariant()
# Agent CLIs (claude, codex) and the shells they start sit at a repo root all day: their cwd
# doesn't make the repo's build output in use. Their command lines still count.
$AGENT = @{}
foreach ($p in $procs) { if ($p.Name -match '^(claude|codex)(\.exe)?$' -or "$($p.CommandLine)" -match '[\\/]codex(\.js)?"?(\s|$)') { $AGENT[[int]$p.ProcessId] = 1 } }
$CLI = @($AGENT.Keys)   # only shells an agent CLI started itself, not their children
foreach ($p in $procs) { if ($CLI -contains [int]$p.ParentProcessId -and $p.Name -match '^(bash|sh|zsh|cmd|powershell|pwsh)\.exe$') { $AGENT[[int]$p.ProcessId] = 1 } }
$CWDS = @(); $PCWD = @{}
foreach ($p in $procs) { $c = [SRScan]::Cwd([int]$p.ProcessId); if ($c) { $PCWD[[int]$p.ProcessId] = $c; if (-not $AGENT.ContainsKey([int]$p.ProcessId)) { $CWDS += $c } } }
$CWDS = @($CWDS | Select-Object -Unique)
# Paths named on command lines, relative ones resolved against the process's cwd: a dev server
# started from a parent folder (python app1\server.py) is inside app1.
$ARGPATHS = New-Object Collections.Generic.HashSet[string] ([StringComparer]::OrdinalIgnoreCase)
$scope = @($H) + $ROOTS
foreach ($p in $procs) {
    if (-not $p.CommandLine) { continue }
    $cwd = $PCWD[[int]$p.ProcessId]
    foreach ($m in [regex]::Matches($p.CommandLine, '"([^"]*)"|(\S+)')) {
        $tok = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
        $tok = $tok -replace '^--?[\w-]+=', ''
        if (-not $tok -or $tok.StartsWith('-') -or $tok -match '[<>|*?"]' -or $tok.IndexOfAny([IO.Path]::GetInvalidPathChars()) -ge 0) { continue }
        if ($tok -notmatch '^([A-Za-z]:[\\/]|\\\\)') { if (-not $cwd -or $tok.StartsWith('/')) { continue }; $tok = "$cwd\$tok" }
        $f = Full $tok
        if (-not $f) { continue }
        $inScope = $false; foreach ($s in $scope) { if (Under $f $s) { $inScope = $true; break } }
        if ($inScope -and (Test-Path -LiteralPath $f -ErrorAction SilentlyContinue)) { [void]$ARGPATHS.Add($f) }
    }
}
function NamedIn([string]$dir) { foreach ($a in $ARGPATHS) { if (Under $a $dir) { return $true } } return $false }
function Used([string]$path, [string]$project) {
    if ($dbText.Contains($path.ToLowerInvariant())) { return $true }
    if (-not $project) { return $false }
    foreach ($c in $CWDS) { if ((Under $c $project) -and (Under $path $c) -and $path -ine $c) { return $true } }
    return (NamedIn $project)
}
function WhyHeld([string]$p, [string]$top) {
    if (Never $p) { return 'never-touch' }
    # A git checkout inside (pip -e sources in .venv\src) may hold unpushed work.
    if ($p -ne $top -and (Test-Path -LiteralPath $p -PathType Container) -and [SRScan]::Find(@($p), 4, @(), @(), @('.git'), @(), 1).Count) { return 'holds a git checkout' }
    if (Covers $p $KEEP) { return 'kept' }
    if (Covers $p $SYNC) { return 'sync folder' }
    if ($WT_SUFFIX -and ($p -like "*$WT_SUFFIX\*" -or $p -like "*$WT_SUFFIX")) { return 'session folder' }
    foreach ($t in $LOCKED) { if (Under $p $t) { return 'locked' } }
    if (Used $p $top) { return 'in use' }
    return $null
}

# Caches an app keeps using while it runs (apps.tsv): held while the app runs, even with no file
# open. Windows rows name an .exe; the template's rows always count, so an older copy of the
# keep-list still covers the browsers. A browser started with --user-data-dir (a test or agent
# browser) keeps its cache in that folder and does not count.
$APPDIR = @(); $APPEXE = @()
foreach ($file in "$skill\apps.tsv", "$conf\apps.tsv") {
    foreach ($ln in ReadList $file) {
        $c = $ln -split "`t"
        if ($c.Count -lt 2 -or $c[1] -notmatch '\.exe$') { continue }
        $dir = Full ([Environment]::ExpandEnvironmentVariables(($c[0] -replace '%USERPROFILE%', $H -replace '%LOCALAPPDATA%', $env:LOCALAPPDATA -replace '%APPDATA%', $env:APPDATA)))
        if ($dir) { $APPDIR += $dir; $APPEXE += $c[1].Trim() }
    }
}
function AppRunning([string]$path) {
    for ($i = 0; $i -lt $APPDIR.Count; $i++) {
        if (-not ((Under $path $APPDIR[$i]) -or (Under $APPDIR[$i] $path))) { continue }
        foreach ($p in $procs) {
            if ($p.Name -ieq $APPEXE[$i] -and "$($p.CommandLine)" -notmatch '--user-data-dir') { return [IO.Path]::GetFileNameWithoutExtension($APPEXE[$i]) }
        }
    }
    return $null
}

$MEMO = @{}
function Bytes([string]$p) { if (-not $MEMO.ContainsKey($p)) { $MEMO[$p] = [SRScan]::Measure($p, $null) }; return $MEMO[$p][0] }
function Newest([string]$p) { if (-not $MEMO.ContainsKey($p)) { $MEMO[$p] = [SRScan]::Measure($p, $null) }; $t = $MEMO[$p][1]; if ($t) { return [DateTime]::new($t, [DateTimeKind]::Utc).ToLocalTime() } return $null }
$HELD = New-Object Collections.ArrayList
$CANDS = New-Object Collections.ArrayList
# Every path already in a row or held. Windows paths are case-insensitive: uv\cache and uv\Cache are
# one folder, and a folder inside one already counted would be counted twice.
$CLAIMED = New-Object Collections.Generic.HashSet[string] ([StringComparer]::OrdinalIgnoreCase)
function InSet([string]$p, $set, [bool]$self = $true) {   # p, or a folder above it, is in set
    $x = if ($self) { $p } else { [IO.Path]::GetDirectoryName($p) }
    while ($x) { if ($set.Contains($x.TrimEnd('\'))) { return $true }; $x = [IO.Path]::GetDirectoryName($x) }
    return $false
}
function Claimed([string]$p) { return (InSet $p $CLAIMED) }
function Hold([string]$why, [string]$p) {
    if (Claimed $p) { return }
    [void]$CLAIMED.Add($p); [void]$HELD.Add([pscustomobject]@{ Why = $why; Bytes = (Bytes $p); Path = (Tilde $p) })
}
function Sift([string]$top, [string[]]$paths) {
    $free = @()
    foreach ($p in $paths) {
        if (-not $p) { continue }
        if (Claimed $p) { continue }
        $why = WhyHeld $p $top
        if (-not $why) { $app = AppRunning $p; if ($app) { $why = "$app is running" } }
        if ($why) { Hold $why $p } else { $free += $p }
    }
    return , $free
}
function RmAction([string[]]$paths) { return ((RmCalls $paths) -join '; ') }
function RmCalls([string[]]$paths) {
    # recheck.ps1 repeats the in-use check right before it deletes, removes a junction as a link
    # (never through it: pnpm's node_modules is junctions into the store) and prints what each freed.
    # A command line holds at most 32767 characters: a long list (old Temp items) becomes several calls.
    $head = "powershell -NoProfile -ExecutionPolicy Bypass -File $(Q "$PSScriptRoot\recheck.ps1") -Rm"
    $calls = @(); $cur = $head
    foreach ($p in $paths) {
        if ($cur.Length + $p.Length -gt 8000 -and $cur -ne $head) { $calls += $cur; $cur = $head }
        $cur += ' ' + (Q $p)
    }
    return @($calls) + $cur
}
function Cand([string]$back, [string]$cls, [int]$rec, [string]$what, [string]$action, [double]$bytes, [string[]]$paths) {
    $mine = New-Object Collections.Generic.HashSet[string] ([StringComparer]::OrdinalIgnoreCase); foreach ($p in $paths) { [void]$mine.Add($p) }
    $keep = @(foreach ($p in $mine) { if (-not (Claimed $p) -and -not (InSet $p $mine $false)) { $p } })
    if (-not $keep.Count) { return }
    if ($keep.Count -ne $paths.Count) { $paths = $keep; $bytes = -1 }
    foreach ($p in $paths) { [void]$CLAIMED.Add($p) }
    if ($bytes -lt 0) { $bytes = 0; foreach ($p in $paths) { $bytes += (Bytes $p) } }
    if ($action -eq 'rm') { $action = RmAction $paths }
    $drive = [IO.Path]::GetPathRoot($paths[0]).TrimEnd('\')
    [void]$CANDS.Add([pscustomobject]@{ Bytes = $bytes; Back = $back; Cls = $cls; Rec = $rec; What = $what; Action = $action; Drive = $drive })
}

# Agent sessions in the last IDLE days, by project folder.
$CSLUG = @{}; $CODEX_CWDS = @()
$cut = $now.AddDays(-$IDLE)
$cdirs = @(Get-ChildItem -LiteralPath $H -Directory -Force -Filter '.claude*' -ErrorAction SilentlyContinue | ForEach-Object { "$($_.FullName)\projects" })
if ($env:CLAUDE_CONFIG_DIR) { $cdirs += "$env:CLAUDE_CONFIG_DIR\projects" }
# A never-touch folder is not read either: no session files from it.
foreach ($cd in $cdirs) {
    if (-not (Test-Path -LiteralPath $cd) -or (Covers (Full $cd) $SKIP)) { continue }
    foreach ($s in Get-ChildItem -LiteralPath $cd -Directory -ErrorAction SilentlyContinue) {
        if (Get-ChildItem -LiteralPath $s.FullName -Filter '*.jsonl' -File -ErrorAction SilentlyContinue | Where-Object LastWriteTime -gt $cut | Select-Object -First 1) { $CSLUG[$s.Name] = 1 }
    }
}
$xdirs = @(Get-ChildItem -LiteralPath $H -Directory -Force -Filter '.codex*' -ErrorAction SilentlyContinue | ForEach-Object { "$($_.FullName)\sessions" })
if ($env:CODEX_HOME) { $xdirs += "$env:CODEX_HOME\sessions" }
foreach ($xd in $xdirs) {
    if (-not (Test-Path -LiteralPath $xd) -or (Covers (Full $xd) $SKIP)) { continue }
    foreach ($f in Get-ChildItem -LiteralPath $xd -Recurse -Filter '*.jsonl' -File -ErrorAction SilentlyContinue | Where-Object LastWriteTime -gt $cut) {
        $first = Get-Content -LiteralPath $f.FullName -TotalCount 1 -ErrorAction SilentlyContinue
        if ($first -match '"cwd":"((?:[^"\\]|\\.)*)"') { $CODEX_CWDS += (Full ($matches[1] -replace '\\\\', '\')) }
    }
}
function Slug([string]$p) { return ($p -replace '[^a-zA-Z0-9]', '-') }
function SessionRecent([string]$dir) {
    $s = Slug $dir
    foreach ($k in $CSLUG.Keys) { if ($k -ieq $s -or $k.StartsWith("$s-", 'OrdinalIgnoreCase')) { return $true } }
    foreach ($c in $CODEX_CWDS) { if (Under $c $dir) { return $true } }
    return $false
}

$PRUNE = @('node_modules', '.git', '.next', 'build', 'dist', 'target', '.venv', 'Pods', '.gradle', '.turbo', 'vendor')
$script:IDLE_NOTE = ''
function LastCommit([string]$dir) { $ct = & git -C $dir log -1 --format=%ct 2>$null; if ($LASTEXITCODE -eq 0 -and $ct) { return [long]$ct } return 0 }
function IsIdle([string]$t) {
    $ct = LastCommit $t
    $epoch = [DateTimeOffset]::new($now).ToUnixTimeSeconds()
    if ($epoch - $ct -lt $IDLE * 86400) { $script:IDLE_NOTE = 'commit'; return $false }
    if ([SRScan]::HasNewer($t, $cut.ToUniversalTime(), $PRUNE)) { $script:IDLE_NOTE = 'edited'; return $false }
    if (SessionRecent $t) { $script:IDLE_NOTE = 'agent session'; return $false }
    if ($dbText.Contains(($t + '\').ToLowerInvariant())) { $script:IDLE_NOTE = 'running'; return $false }
    foreach ($c in $CWDS) { if (Under $c $t) { $script:IDLE_NOTE = 'running'; return $false } }
    if (NamedIn $t) { $script:IDLE_NOTE = 'running'; return $false }
    $script:IDLE_NOTE = if ($ct) { [string][math]::Floor(($epoch - $ct) / 86400) } else { '-1' }
    return $true
}
function AgeNote { if ([int]$script:IDLE_NOTE -ge 0) { return "idle, last commit $($script:IDLE_NOTE) d" } return "idle $IDLE+ d" }

# ---------------------------------------------------------------------------
Section 'SCAN'
Say ("{0} {1} project roots: {2}" -f $now.ToString('yyyy-MM-dd HH:mm'), $DOT, $(if ($ROOTS) { ($ROOTS | ForEach-Object { Tilde $_ }) -join ', ' } else { 'none found' }))
Say "keep-lists: $(Tilde $conf)\never-touch.txt, decisions.tsv"
if ($SYNC) { Say "sync folders, never proposed (a delete there deletes on the server too): $(($SYNC | ForEach-Object { Tilde $_ }) -join ', ')" }
if ($META) { Say 'metadata_only: no file is read or hashed; a worktree whose ignored files would need comparing is held' }

# ---------------------------------------------------------------------------
Section 'WORKTREES'
$GITROW = @{}
function RunTimeout([string]$exe, [string[]]$argv, [int]$ms, [string]$cwd) {
    $si = New-Object Diagnostics.ProcessStartInfo
    $si.FileName = $exe; $si.Arguments = ($argv | ForEach-Object { if ($_ -match '[\s"]') { '"' + $_.Replace('"', '\"') + '"' } else { $_ } }) -join ' '
    $si.UseShellExecute = $false; $si.RedirectStandardOutput = $true; $si.RedirectStandardError = $true; $si.CreateNoWindow = $true
    if ($cwd) { $si.WorkingDirectory = $cwd }
    $si.EnvironmentVariables['GIT_TERMINAL_PROMPT'] = '0'
    if (-not $env:GIT_SSH_COMMAND) { $si.EnvironmentVariables['GIT_SSH_COMMAND'] = 'ssh -o BatchMode=yes -o ConnectTimeout=5' }
    try { $p = [Diagnostics.Process]::Start($si) } catch { return $null }
    $out = $p.StandardOutput.ReadToEndAsync(); $null = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit($ms)) { try { $p.Kill() } catch { }; return $null }
    if ($p.ExitCode -ne 0) { return $null }
    return $out.Result
}
# Skipped only when an install or a build provably recreates it. Generic names (dist, build,
# .data, .cache) can hold a local database or the only copy, so they count as local-only.
$LOCAL_ONLY_SKIP = '(^|/)(node_modules|\.next|\.nuxt|\.turbo|\.vite|\.expo|\.gradle|\.cxx|Pods|DerivedData|__pycache__|\.venv|venv|\.dart_tool)(/|$)|\.DS_Store$|desktop\.ini$|Thumbs\.db$|\.tsbuildinfo$'
function SameTree([string]$a, [string]$b) {
    if ($META) { return $false }   # proving two copies match means reading them
    if (Test-Path -LiteralPath $a -PathType Leaf) {
        if (-not (Test-Path -LiteralPath $b -PathType Leaf)) { return $false }
        return (Get-FileHash -LiteralPath $a).Hash -eq (Get-FileHash -LiteralPath $b).Hash
    }
    if (-not (Test-Path -LiteralPath $b -PathType Container)) { return $false }
    $fa = @(Get-ChildItem -LiteralPath $a -Recurse -File -Force -ErrorAction SilentlyContinue)
    $fb = @(Get-ChildItem -LiteralPath $b -Recurse -File -Force -ErrorAction SilentlyContinue)
    if ($fa.Count -ne $fb.Count) { return $false }
    foreach ($f in $fa) { if (-not (SameTree $f.FullName ($b + $f.FullName.Substring($a.Length)))) { return $false } }
    return $true
}
$wtRows = @()
$repos = if ($ROOTS) { @([SRScan]::Find($ROOTS, 4, @('node_modules'), @(), @('.git'), $SKIP, 0) | ForEach-Object { Split-Path -Parent $_ }) } else { @() }
foreach ($repo in $repos) {
    $list = @(& git -C $repo worktree list --porcelain 2>$null)
    if (@($list | Where-Object { $_ -like 'worktree *' }).Count -lt 2) { continue }
    $refs = RunTimeout 'git' @('-C', $repo, 'ls-remote', '--symref', 'origin', 'HEAD', 'refs/heads/*') 6000 $null
    $online = $null -ne $refs
    $refLines = if ($refs) { $refs -split "`n" | Where-Object { $_ } } else { @() }
    $rdef = @($refLines | ForEach-Object { $c = $_ -split '\s+'; if ($c.Count -ge 2 -and $c[1] -eq 'HEAD' -and $c[0] -notlike 'ref:*') { $c[0] } })
    $main = $null; $wt = $null; $sha = $null; $br = $null; $lock = $false; $lockwhy = ''
    foreach ($line in $list + @('')) {
        if ($line -like 'worktree *') { $wt = Full $line.Substring(9); if (-not $main) { $main = $wt } }
        elseif ($line -like 'HEAD *') { $sha = $line.Substring(5) }
        elseif ($line -like 'branch *') { $br = $line -replace '^branch refs/heads/', '' }
        elseif ($line -like 'locked*') { $lock = $true; $lockwhy = $line.Substring(6).Trim() }
        elseif ($line -eq '') {
            if ($wt -and $wt -ne $main) {
                if (-not (Test-Path -LiteralPath $wt)) { Say "STALE (folder gone): $(Tilde $wt)  -> git -C $(Q $repo) worktree prune" }
                else {
                    $size = Bytes $wt
                    $st = @(& git -C $wt status --porcelain 2>$null)
                    $dirty = if ($LASTEXITCODE -eq 0) { $st.Count } else { '?' }   # a status that fails tells nothing: dirty
                    $ct = LastCommit $wt
                    $on = $false; $merged = 0; $how = ''
                    $rb = $refLines | ForEach-Object { $c = $_ -split '\s+'; if ($c.Count -ge 2 -and $c[1] -eq "refs/heads/$br") { $c[0] } } | Select-Object -First 1
                    if ($online) {
                        if ($rb -eq $sha) { $on = $true }
                        elseif ($rb) { & git -C $wt cat-file -e "$rb^{commit}" 2>$null; if ($LASTEXITCODE -eq 0) { & git -C $wt merge-base --is-ancestor $sha $rb 2>$null; if ($LASTEXITCODE -eq 0) { $on = $true } } }
                        foreach ($ref in $rdef) { & git -C $wt cat-file -e "$ref^{commit}" 2>$null; if ($LASTEXITCODE -eq 0) { & git -C $wt merge-base --is-ancestor $sha $ref 2>$null; if ($LASTEXITCODE -eq 0) { $merged = 1; break } } }
                    } else {
                        $fh = Get-Item -LiteralPath "$repo\.git\FETCH_HEAD" -ErrorAction SilentlyContinue
                        $how = ", origin unreachable, last fetch " + $(if ($fh) { "$([math]::Floor(($now - $fh.LastWriteTime).TotalDays)) d ago" } else { 'never' })
                    }
                    # Ignored files no install or build recreates (.env and the like) live only here;
                    # the ones identical to the main checkout's copy don't count.
                    $lo = 0
                    $ign = @(& git -C $wt status --ignored --porcelain 2>$null)
                    if ($LASTEXITCODE -ne 0) { $lo = '?' } else {
                        foreach ($f in $ign | Where-Object { $_ -like '!! *' } | ForEach-Object { $_.Substring(3).TrimEnd('/') } | Where-Object { $_ -notmatch $LOCAL_ONLY_SKIP }) {
                            $rel = $f -replace '/', '\'
                            if (-not (SameTree "$wt\$rel" "$main\$rel")) { $lo++ }
                        }
                    }
                    $flag = ''
                    $epoch = [DateTimeOffset]::new($now).ToUnixTimeSeconds()
                    if ($lock) { $flag = " LOCKED$(if ($lockwhy) { " ($lockwhy)" })" }
                    elseif (Used $wt $wt) { $flag = ' IN USE' }
                    elseif ($epoch - $ct -lt 7200) { $flag = ' ACTIVE (commit under 2 h ago)' }
                    # A squash merge leaves no ancestor to find; ask GitHub, only when it decides the row.
                    if (-not $flag -and $br -and "$dirty" -eq '0' -and "$lo" -eq '0' -and $online -and -not $on -and -not $merged -and (Get-Command gh -ErrorAction SilentlyContinue)) {
                        $heads = RunTimeout 'gh' @('pr', 'list', '--head', $br, '--state', 'merged', '--json', 'headRefOid', '--jq', '.[].headRefOid') 10000 $repo
                        foreach ($o in @($heads -split "`n" | Where-Object { $_ })) {
                            $o = $o.Trim()
                            if ($o -eq $sha) { $merged = 2; break }
                            & git -C $wt cat-file -e "$o^{commit}" 2>$null
                            if ($LASTEXITCODE -eq 0) { & git -C $wt merge-base --is-ancestor $sha $o 2>$null; if ($LASTEXITCODE -eq 0) { $merged = 2; break } }
                        }
                    }
                    $unpushed = 0
                    if (-not $on -and -not $merged) { $unpushed = & git -C $wt rev-list --count $sha --not --remotes 2>$null; if ($LASTEXITCODE -ne 0) { $unpushed = '?' } }
                    $mtext = if (-not $online) { 'unknown' } elseif ($merged -eq 2) { 'yes (squash)' } elseif ($merged) { 'yes' } else { 'no' }
                    $otext = if (-not $online) { 'unknown' } elseif ($on) { 'yes' } else { 'no' }
                    $wtRows += [pscustomobject]@{ B = $size; Line = "$(GB $size) GB  $(Tilde $wt)  [$(if ($br) { $br } else { 'detached' }), $dirty dirty, $unpushed unpushed, on origin: $otext, merged: $mtext, local-only files: $lo$how]$flag" }
                    if ($lock) { Hold 'locked worktree' $wt }
                    elseif (-not $flag -and "$dirty" -eq '0' -and "$lo" -eq '0' -and ($on -or $merged)) {
                        $free = Sift $wt @($wt)
                        if ($free.Count) {
                            $GITROW[$wt] = 1
                            $rec = [int](IsIdle $wt)
                            # git worktree remove deletes ignored folders too, and on Windows it has followed a
                            # node_modules junction into the main checkout and emptied it. Folders holding a
                            # link go first, through recheck.ps1, which removes links as links.
                            $linkDirs = @($ign | Where-Object { $_ -like '!! *' } | ForEach-Object { "$wt\$(($_.Substring(3).Trim('"').TrimEnd('/')) -replace '/', '\')" } | Where-Object { (Test-Path -LiteralPath $_) -and [SRScan]::HasLink($_) })
                            $wtAct = "git -C $(Q $repo) worktree remove $(Q $wt)"
                            # Every call's exit code counts: one HELD chunk keeps the worktree.
                            if ($linkDirs) { $wtAct = '$held = 0; ' + ((RmCalls $linkDirs | ForEach-Object { "$_; if (`$LASTEXITCODE -ne 0) { `$held = 1 }" }) -join '; ') + "; if (`$held -eq 0) { $wtAct }" }
                            Cand 'git' 'Q' $rec "worktree $(Tilde $wt) ($(if ($merged) { 'merged' } else { 'on origin' }), clean)" $wtAct $size @($wt)
                        }
                    }
                }
            }
            $wt = $null; $sha = $null; $br = $null; $lock = $false; $lockwhy = ''
        }
    }
}
if ($wtRows) { $wtRows | Sort-Object B -Descending | ForEach-Object { Say $_.Line } } else { Say '(no linked worktrees under the project roots)' }
Say '(a worktree goes in the table when it is clean, not in use or locked, on origin or merged,'
Say ' and its local-only files match the main checkout)'

# ---------------------------------------------------------------------------
Section "PROJECTS (idle = no commit, edit or agent session in $IDLE d, and nothing running in it)"
$node = 'node_modules .next .nuxt .output .svelte-kit dist .turbo .vite .parcel-cache .expo coverage storybook-static android/build android/app/build android/.cxx android/app/.cxx android/.gradle'
$py = '.venv venv __pycache__ .pytest_cache .mypy_cache .ruff_cache .tox build dist'
$gradle = 'build .gradle app/build .cxx app/.cxx'
$DISP = @{ 'package.json' = $node; 'Cargo.toml' = 'target'; 'pyproject.toml' = $py; 'requirements.txt' = $py; 'setup.py' = $py; 'Pipfile' = $py
           'build.gradle' = $gradle; 'build.gradle.kts' = $gradle; 'settings.gradle' = $gradle; 'pubspec.yaml' = '.dart_tool build'; 'composer.json' = 'vendor'
           'global.json' = 'bin obj'; 'Directory.Build.props' = 'bin obj' }
$DEPS = @('node_modules', '.venv', 'venv', 'vendor', '.dart_tool')   # installs; the rest is build output
# Without git nothing says a folder is ignored output, and nothing else holds a copy:
# there, generic names like build\ or dist\ may be the user's work.
$AMBIG = @('build', 'dist', 'out', 'vendor', '.output', 'coverage', 'storybook-static', 'bin', 'obj')
$PROJ = [ordered]@{}; $TOPOF = @{}
if ($ROOTS) {
    foreach ($m in [SRScan]::Find($ROOTS, 6, ($PRUNE + @('.dart_tool', 'bin', 'obj', '.output', '.nuxt', '.svelte-kit', '.expo')), @($DISP.Keys), @(), $SKIP, 0)) {
        $d = Split-Path -Parent $m
        if (-not $TOPOF.ContainsKey($d)) {
            $top = & git -C $d rev-parse --show-toplevel 2>$null
            $top = if ($LASTEXITCODE -eq 0 -and $top) { Full $top } else { $d }
            # Inside another repo's ignored folder with nothing tracked: no git covers it.
            if ($top -ne $d -and -not (& git -C $d ls-files 2>$null | Select-Object -First 1)) { $top = $d }
            $TOPOF[$d] = $top
        }
        $top = $TOPOF[$d]
        if ($GITROW.ContainsKey($top)) { continue }   # the whole worktree is already a row
        $inGit = (Test-Path -LiteralPath "$top\.git")
        foreach ($rel in $DISP[(Split-Path -Leaf $m)] -split ' ') {
            $p = "$d\$($rel -replace '/', '\')"
            if (-not (Test-Path -LiteralPath $p -PathType Container)) { continue }
            if ($inGit) {
                & git -C $d check-ignore -q -- $rel 2>$null
                if ($LASTEXITCODE -ne 0) { continue }   # only what git ignores: a tracked dist\ is content
            } elseif ($rel -like '*/*' -or $AMBIG -contains $rel) { continue }
            if (-not $PROJ.Contains($top)) { $PROJ[$top] = New-Object Collections.ArrayList }
            if (-not $PROJ[$top].Contains($p)) { [void]$PROJ[$top].Add($p) }
        }
    }
}
$projRows = @()
foreach ($top in @($PROJ.Keys)) {
    $kept = Sift $top @($PROJ[$top])
    if (-not $kept.Count) { continue }
    $sum = 0; foreach ($k in $kept) { $sum += (Bytes $k) }
    $names = @($kept | ForEach-Object { $_.Substring($top.Length + 1) -replace '\\', '/' } | Select-Object -Unique)
    $label = ($names | Select-Object -First 4) -join ', '; if ($names.Count -gt 4) { $label += ", $ELL" }
    if (IsIdle $top) {
        # A repo nested in another repo (an SDK's toolchain checkout) reads idle while in daily use: no rec.
        $outer = & git -C (Split-Path -Parent $top) rev-parse --show-toplevel 2>$null
        if ((Test-Path -LiteralPath "$top\.git") -and $LASTEXITCODE -eq 0 -and $outer) {
            Cand 'rebuild' 'Q' 0 "$(Tilde $top): $label ($(AgeNote), nested in $(Tilde (Full $outer)))" 'rm' $sum $kept
        } else {
            Cand 'rebuild' 'Q' 1 "$(Tilde $top): $label ($(AgeNote))" 'rm' $sum $kept
        }
        $projRows += [pscustomobject]@{ B = $sum; Line = "$(Tilde $top)  $(AgeNote)" }
    } else {
        # Active: only build output that regrows, never the installs.
        $out = @($kept | Where-Object { $DEPS -notcontains (Split-Path -Leaf $_) })
        if ($out.Count) {
            $onames = @($out | ForEach-Object { $_.Substring($top.Length + 1) -replace '\\', '/' })
            $ol = ($onames | Select-Object -First 4) -join ', '; if ($onames.Count -gt 4) { $ol += ", $ELL" }
            Cand 'rebuild' 'Q' 0 "$(Tilde $top): $ol" 'rm' -1 $out
        }
        $projRows += [pscustomobject]@{ B = $sum; Line = "$(Tilde $top)  active ($($script:IDLE_NOTE))" }
    }
}
if ($projRows) { $projRows | Sort-Object B -Descending | Select-Object -First 15 | ForEach-Object { Say ("{0,6} GB  {1}" -f (GB $_.B), $_.Line) } }
else { Say '(no projects with build output or installs under the project roots)' }

# ---------------------------------------------------------------------------
# Rows outside projects.
$L = $env:LOCALAPPDATA; $A = $env:APPDATA

# Superseded versions: junk once nothing runs them.
$vdir = "$H\.local\share\claude\versions"
$vs = @(Get-ChildItem -LiteralPath $vdir -ErrorAction SilentlyContinue)
if ($vs.Count -gt 1) {
    $keep = @($vs | Sort-Object { try { [version]($_.Name -replace '[^\d.].*$', '') } catch { [version]'0.0' } } | Select-Object -Last 1 | ForEach-Object Name)
    $cl = Get-Command claude -ErrorAction SilentlyContinue
    foreach ($b in "$H\.local\bin\claude.exe", $(if ($cl) { $cl.Source })) {
        $i = Get-Item -LiteralPath "$b" -ErrorAction SilentlyContinue
        if ($i -and $i.Target) { foreach ($t in @($i.Target)) { if (Under (Full $t) $vdir) { $keep += ((Full $t).Substring($vdir.Length + 1) -split '\\')[0] } } }
    }
    $old = @($vs | Where-Object { $keep -notcontains $_.Name } | ForEach-Object FullName)
    $f = Sift '' $old; if ($f.Count) { Cand 'none' 'Q' 1 (NOf $f.Count 'old claude CLI version') 'rm' -1 $f }
}
foreach ($base in "$H\.vscode\extensions", "$H\.vscode-insiders\extensions", "$H\.cursor\extensions", "$H\.windsurf\extensions") {
    if (-not (Test-Path -LiteralPath $base)) { continue }
    # The editor's extensions.json names the active version, which may be older after a downgrade.
    $active = @(); try { $active = @((Get-Content -LiteralPath "$base\extensions.json" -Raw | ConvertFrom-Json) | ForEach-Object { $_.relativeLocation }) } catch { }
    $old = @()
    $groups = Get-ChildItem -LiteralPath $base -Directory | Where-Object { $_.Name -match '^(.+?)-(\d+\.\d+\.\d+.*)$' } | Group-Object { $_.Name -replace '-\d+\.\d+\.\d+.*$', '' } | Where-Object Count -gt 1
    foreach ($g in $groups) {
        $keepV = @($g.Group | Where-Object { $active -contains $_.Name } | ForEach-Object Name)
        if (-not $keepV) { $keepV = @($g.Group | Sort-Object { try { [version](($_.Name -replace '^.+?-(\d+\.\d+\.\d+).*$', '$1')) } catch { [version]'0.0' } } | Select-Object -Last 1 | ForEach-Object Name) }
        $old += @($g.Group | Where-Object { $keepV -notcontains $_.Name } | ForEach-Object FullName)
    }
    $f = Sift '' $old; if ($f.Count) { Cand 'none' 'Q' 1 (NOf $f.Count "old $((Split-Path -Leaf (Split-Path -Parent $base)).TrimStart('.')) extension version") 'rm' -1 $f }
}
# Editors keep downloaded installers and crash dumps; the dictation model downloads again when used.
foreach ($ed in 'Code', 'Code - Insiders', 'Cursor', 'Windsurf') {
    $ad = "$A\$ed"; if (-not (Test-Path -LiteralPath $ad)) { continue }
    $junk = @("$ad\CachedExtensionVSIXs", "$ad\Crashpad", "$ad\logs") | Where-Object { Test-Path -LiteralPath $_ }
    $f = Sift '' $junk; if ($f.Count) { Cand 'none' 'Q' 1 "$ed`: extension installers, crash dumps, logs" 'rm' -1 $f }
    if (Test-Path -LiteralPath "$ad\chatDictationModels") { $f = Sift '' @("$ad\chatDictationModels"); if ($f.Count) { Cand 'download' 'Q' 1 "$ed`: voice dictation model" 'rm' -1 $f } }
}
# Self-updaters leave their downloads behind: Electron *-updater folders, Nextcloud's old MSIs.
$upd = @(Get-ChildItem -LiteralPath $L -Directory -Filter '*-updater' -ErrorAction SilentlyContinue | ForEach-Object FullName)
$f = Sift '' $upd; if ($f.Count) { Cand 'none' 'Q' 1 "updater leftovers ($((($f | ForEach-Object { Split-Path -Leaf $_ }) | Select-Object -First 3) -join ', '))" 'rm' -1 $f }
$msis = @(Get-ChildItem -LiteralPath "$A\Nextcloud" -Filter '*.msi' -File -ErrorAction SilentlyContinue | Where-Object LastWriteTime -lt $now.AddDays(-7) | ForEach-Object FullName)
$f = Sift '' $msis; if ($f.Count) { Cand 'none' 'Q' 1 (NOf $f.Count 'old Nextcloud installer') 'rm' -1 $f }
$f = Sift '' @(Get-ChildItem -LiteralPath "$L\CrashDumps" -Force -ErrorAction SilentlyContinue | ForEach-Object FullName)
if ($f.Count) { Cand 'none' 'Q' 1 'crash dumps (LocalAppData\CrashDumps)' 'rm' -1 $f }
# Temp: only what nothing has written for a week. Files still open simply fail to delete.
$tmp = Full $env:TEMP
if ($tmp -and (Test-Path -LiteralPath $tmp)) {
    $oldT = @(Get-ChildItem -LiteralPath $tmp -Force -ErrorAction SilentlyContinue | Where-Object { $n = Newest $_.FullName; (-not $n) -or $n -lt $now.AddDays(-7) } | ForEach-Object FullName)
    $f = Sift '' $oldT; if ($f.Count) { Cand 'none' 'Q' 1 "$(Tilde $tmp): $(NOf $f.Count 'item') untouched 7+ d" 'rm' -1 $f }
}

# Caches refill on their own. Browser and Electron profiles hold logins: only their cache folders go.
$npmc = $env:npm_config_cache
if (-not $npmc -and (Get-Command npm -ErrorAction SilentlyContinue)) { $npmc = (& npm config get cache 2>$null | Select-Object -First 1) }
if (-not $npmc) { $npmc = "$L\npm-cache" }
$npmc = Full $npmc
$pipc = if ($env:PIP_CACHE_DIR) { Full $env:PIP_CACHE_DIR } else { "$L\pip\cache" }
foreach ($c in "$npmc\_cacache", $pipc, "$L\uv\cache", "$L\Yarn\Cache", "$L\node-gyp\Cache", "$L\electron\Cache", "$L\electron-builder\Cache", "$H\.gradle\caches", "$H\.cargo\registry\cache") {
    if (-not (Test-Path -LiteralPath $c)) { continue }
    $f = Sift '' @($c); if ($f.Count) { Cand 'regrows' 'Q' 1 (Tilde $c) 'rm' -1 $f }
}
$f = Sift '' @(Get-ChildItem -LiteralPath "$npmc\_npx" -Directory -ErrorAction SilentlyContinue | ForEach-Object FullName)
if ($f.Count) { Cand 'regrows' 'Q' 1 "$(NOf $f.Count 'npx package folder') nothing runs from" 'rm' -1 $f }
if ((Test-Path -LiteralPath "$L\pnpm\store") -and (Get-Command pnpm -ErrorAction SilentlyContinue)) {
    $f = Sift '' @("$L\pnpm\store"); if ($f.Count) { Cand 'regrows' 'Q' 1 'pnpm store, unreferenced packages (size overstates: hardlinks)' 'pnpm store prune' -1 $f }
}
if (Test-Path -LiteralPath "$H\.nuget\packages") { $f = Sift '' @("$H\.nuget\packages"); if ($f.Count) { Cand 'download' 'Q' 0 '~\.nuget\packages (restored on next build)' 'dotnet nuget locals global-packages --clear' -1 $f } }
$profiles = @()
function IsProfile([string]$d) { return ((Split-Path -Leaf $d) -match '^(ms-playwright-mcp.*|.*-profile|User Data)$') -or [SRScan]::Find(@($d), 5, @(), @('Cookies', 'Local State'), @(), @(), 1).Count }
foreach ($pw in @($env:PLAYWRIGHT_BROWSERS_PATH, "$L\ms-playwright", "$H\.cache\puppeteer") | Where-Object { $_ } | ForEach-Object { Full $_ } | Select-Object -Unique) {
    if (-not (Test-Path -LiteralPath $pw)) { continue }
    # Downloaded browsers: only the browser builds go; a profile kept next to them stays.
    $bins = @(); foreach ($b in Get-ChildItem -LiteralPath $pw -Directory -ErrorAction SilentlyContinue) { if (IsProfile $b.FullName) { $profiles += $b.FullName } else { $bins += $b.FullName } }
    $f = Sift '' $bins; if ($f.Count) { Cand 'download' 'Q' 1 "$(Tilde $pw): $(NOf $f.Count 'browser build')" 'rm' -1 $f }
}
$CACHE_NAMES = @('Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GrShaderCache', 'ShaderCache', 'Service Worker\CacheStorage')
# Where each browser keeps its profiles. Whether it runs comes from apps.tsv.
$browsers = [ordered]@{ 'Chrome' = "$L\Google\Chrome\User Data"; 'Edge' = "$L\Microsoft\Edge\User Data"; 'Brave' = "$L\BraveSoftware\Brave-Browser\User Data"
                        'Vivaldi' = "$L\Vivaldi\User Data"; 'Opera' = "$A\Opera Software\Opera Stable"; 'Arc' = "$L\Packages\TheBrowserCompany.Arc_ttt1ap7aakyb4\LocalCache\Local\Arc\User Data" }
$running = @{}; foreach ($p in $procs) { $running[([IO.Path]::GetFileNameWithoutExtension("$($p.Name)")).ToLowerInvariant()] = 1 }
function Norm([string]$s) { return ($s.ToLowerInvariant() -replace '[^a-z0-9]', '') }
$runN = New-Object Collections.Generic.HashSet[string]; foreach ($k in $running.Keys) { [void]$runN.Add((Norm $k)) }
foreach ($bn in $browsers.Keys) {
    $ud = $browsers[$bn]; if (-not (Test-Path -LiteralPath $ud)) { continue }
    # Profiles are Default, Profile N and the like, each with a Preferences file. User Data also holds
    # GrShaderCache and ShaderCache itself: those are caches, not profiles to look inside.
    $profs = @(Get-ChildItem -LiteralPath $ud -Directory -ErrorAction SilentlyContinue | Where-Object { $CACHE_NAMES -notcontains $_.Name -and ($_.Name -match '^(Default|Profile \d+|Guest Profile|System Profile)$' -or (Test-Path -LiteralPath "$($_.FullName)\Preferences" -PathType Leaf)) } | ForEach-Object FullName)
    $dirs = @(); foreach ($prof in @($ud) + $profs) { foreach ($cn in $CACHE_NAMES) { if (Test-Path -LiteralPath "$prof\$cn") { $dirs += "$prof\$cn" } } }
    if (-not $dirs) { continue }
    $f = Sift '' $dirs; if ($f.Count) { Cand 'regrows' 'Q' 1 "$bn caches (logins and history stay)" 'rm' -1 $f }
}
# Electron apps keep the same cache folders in their AppData folder.
foreach ($app in @(Get-ChildItem -LiteralPath $A, $L -Directory -ErrorAction SilentlyContinue)) {
    if ($app.FullName -match '\\(Google|Microsoft|BraveSoftware|Vivaldi|Opera Software|Packages|Temp)$') { continue }
    # Only a Chromium-shaped folder is an Electron app: a plain Cache folder (uv\cache, pip\cache) is a
    # tool's own cache, handled above or not at all.
    $base = @(foreach ($b0 in $app.FullName, "$($app.FullName)\Default", "$($app.FullName)\Browser") { if ((Test-Path -LiteralPath "$b0\Local State") -or (Test-Path -LiteralPath "$b0\Preferences" -PathType Leaf) -or (Test-Path -LiteralPath "$b0\GPUCache") -or (Test-Path -LiteralPath "$b0\Code Cache")) { $b0 } })
    if (-not $base) { continue }
    $dirs = @(foreach ($cn in $CACHE_NAMES) { foreach ($b0 in $base) { $cand = "$b0\$cn"; if ((Test-Path -LiteralPath $cand) -and -not (Claimed $cand)) { $cand } } })
    if (-not $dirs) { continue }
    $b = 0; foreach ($x in $dirs) { $b += (Bytes $x) }
    if ($b -lt 20MB) { continue }
    if ($runN.Contains((Norm $app.Name))) { foreach ($x in $dirs) { Hold "$($app.Name) is running" $x }; continue }
    $f = Sift '' $dirs; if ($f.Count) { Cand 'regrows' 'Q' 1 "$($app.Name) app caches (close it first; logins stay)" 'rm' -1 $f }
}
$sp = "$L\Spotify\Data"
if (Test-Path -LiteralPath $sp) { $f = Sift '' @(Get-ChildItem -LiteralPath $sp -Force -ErrorAction SilentlyContinue | ForEach-Object FullName); if ($f.Count) { Cand 'regrows' 'Q' 1 'Spotify streaming cache (cap it: see windows.md)' 'rm' -1 $f } }

# Machine-wide: needs an elevated PowerShell. Never in rec.
$pd = $env:ProgramData; $win = $env:SystemRoot
foreach ($r in @(
    @("$win\SoftwareDistribution\Download", 'none', 'Windows Update downloads already installed', "Stop-Service wuauserv; Get-ChildItem -LiteralPath $(Q "$win\SoftwareDistribution\Download") -Force | Remove-Item -Recurse -Force; Start-Service wuauserv"),
    @("$win\SoftwareDistribution\DeliveryOptimization", 'regrows', 'Delivery Optimization cache', 'Delete-DeliveryOptimizationCache -Force'),
    @("$pd\Intel\DSA\Downloads", 'none', 'Intel driver installers already applied', "Get-ChildItem -LiteralPath $(Q "$pd\Intel\DSA\Downloads") -Force | Remove-Item -Recurse -Force"),
    @("$pd\Microsoft\Windows\WER\ReportArchive", 'none', 'Windows error reports', "Get-ChildItem -LiteralPath $(Q "$pd\Microsoft\Windows\WER\ReportArchive") -Force | Remove-Item -Recurse -Force"),
    @("$pd\Microsoft\Windows\WER\ReportQueue", 'none', 'queued Windows error reports', "Get-ChildItem -LiteralPath $(Q "$pd\Microsoft\Windows\WER\ReportQueue") -Force | Remove-Item -Recurse -Force"))) {
    if (-not (Test-Path -LiteralPath $r[0])) { continue }
    $b = Bytes $r[0]; if ($b -lt 1MB) { continue }
    $f = Sift '' @($r[0]); if ($f.Count) { Cand $r[1] 'R' 0 $r[2] $r[3] $b $f }
}

# ---------------------------------------------------------------------------
Section 'SYSTEM SIDE'
$sysDrive = $env:SystemDrive
$volInfo = @{}
try {
    foreach ($part in Get-Partition -ErrorAction Stop | Where-Object DriveLetter) {
        $disk = Get-PhysicalDisk -ErrorAction SilentlyContinue | Where-Object DeviceId -eq "$($part.DiskNumber)"
        $volInfo["$($part.DriveLetter):"] = "disk $($part.DiskNumber)$(if ($disk) { " ($($disk.MediaType), $($disk.FriendlyName))" })"
    }
} catch { }
foreach ($dv in [IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady }) {
    $n = $dv.Name.TrimEnd('\')
    Say ("{0} {1} GB free of {2} GB{3}" -f $n, (GB $dv.AvailableFreeSpace), (GB $dv.TotalSize), $(if ($volInfo[$n]) { ", $($volInfo[$n])" }))
}
if (@($volInfo.Values | Select-Object -Unique).Count -lt $volInfo.Count) { Say '(drives on the same disk: moving a folder between them costs no speed)' }
foreach ($sf in 'hiberfil.sys', 'pagefile.sys', 'swapfile.sys') {
    foreach ($dv in [IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady }) {
        # Get-Item on a system file needs admin; listing the drive root doesn't.
        $i = Get-ChildItem -LiteralPath $dv.Name -Force -Filter $sf -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($i) { Say ("{0} GB  {1}{2}" -f (GB $i.Length), $i.FullName, $(if ($sf -eq 'hiberfil.sys') { '  (hibernate; powercfg -h off frees it but loses hibernate and Fast Startup: ask, a laptop that runs flat relies on it)' })) }
    }
}
$ss = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\StorageSense\Parameters\StoragePolicy' -ErrorAction SilentlyContinue
Say "Storage Sense: $(if ($ss -and $ss.'01' -eq 1) { 'on' } else { 'off (Settings > System > Storage; it clears temp files and the Recycle Bin on a schedule)' })"
if (Test-Path -LiteralPath "$sysDrive\Windows.old") { Say "$sysDrive\Windows.old exists: Disk Cleanup > Clean up system files > Previous Windows installation(s)" }
Say "component store ($win\WinSxS): mostly hardlinks, its folder size overstates; Dism /Online /Cleanup-Image /AnalyzeComponentStore (admin) gives the real number"
Say 'restore points: vssadmin list shadowstorage (admin)'
$rb = 0
try { $sh = New-Object -ComObject Shell.Application; foreach ($it in $sh.NameSpace(10).Items()) { $rb += [double]$it.Size } } catch { }
if ($rb -gt 0) { Say "Recycle Bin: $(GB $rb) GB (the user's deleted files: empty it only on their word)" }
# WSL distros and Docker disks grow and never shrink on their own.
foreach ($k in Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' -ErrorAction SilentlyContinue) {
    $pp = Get-ItemProperty $k.PSPath
    # Docker Desktop registers its own distros; its disks get the Docker line below, not this one.
    if (Under (Full ($pp.BasePath -replace '^\\\\\?\\', '')) "$L\Docker") { continue }
    $vh = Get-ChildItem -LiteralPath (Full ($pp.BasePath -replace '^\\\\\?\\', '')) -Filter '*.vhdx' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($vh) { Say ("{0} GB  WSL distro {1}: {2}  (wsl --unregister deletes everything inside it: ask)" -f (GB $vh.Length), $pp.DistributionName, (Tilde $vh.FullName)) }
}
foreach ($vh in Get-ChildItem -LiteralPath "$L\Docker\wsl" -Recurse -Filter '*.vhdx' -ErrorAction SilentlyContinue) { Say ("{0} GB  Docker disk {1}  (docker system df shows what inside it can go)" -f (GB $vh.Length), (Tilde $vh.FullName)) }
$dl = $null
try { $dl = [Environment]::ExpandEnvironmentVariables((Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders').'{374DE290-123F-4565-9164-39C4925E467B}') } catch { }
if ($H -ine [Environment]::GetFolderPath('UserProfile') -or -not $dl) { $dl = "$H\Downloads" }   # a test HOME
$dl = Full $dl
if ($dl.StartsWith($sysDrive, 'OrdinalIgnoreCase')) {
    $other = [IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady -and -not $_.Name.StartsWith($sysDrive, 'OrdinalIgnoreCase') } | Sort-Object AvailableFreeSpace -Descending | Select-Object -First 1
    if ($other -and $other.AvailableFreeSpace -gt 50GB) { Say "Downloads is on $sysDrive while $($other.Name.TrimEnd('\')) has $(GB $other.AvailableFreeSpace) GB free: moving it there (folder Properties > Location) keeps $sysDrive from refilling" }
}
$others = @(Get-ChildItem -LiteralPath (Split-Path -Parent $H) -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.FullName -ine $H -and $_.Name -notin 'Public', 'Default', 'Default User', 'All Users' -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) })
if ($others) { Say "other accounts' folders on this PC: $($others.Count) (never scanned; their owners decide)" }
if ($profiles) { Say "not caches (browser logins): $(($profiles | ForEach-Object { Tilde $_ }) -join ', ')" }

# ---------------------------------------------------------------------------
Section 'LEFTOVERS (app folders with no matching installed app: names only, check each before deleting)'
$hay = New-Object Collections.Generic.List[string]
$unk = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
$apps = @(Get-ItemProperty $unk -ErrorAction SilentlyContinue | Where-Object DisplayName)
foreach ($ap in $apps) { foreach ($v in $ap.DisplayName, $ap.Publisher, $ap.InstallLocation, $ap.DisplayIcon, $ap.UninstallString, $ap.PSChildName) { if ($v) { $hay.Add("$v") } } }
foreach ($s in Get-CimInstance Win32_Service -ErrorAction SilentlyContinue) { $hay.Add("$($s.Name) $($s.DisplayName) $($s.PathName)") }
foreach ($p in $procs) { if ($p.ExecutablePath) { $hay.Add($p.ExecutablePath) } }
# PowerShell 7 can't load the Appx module without a Windows PowerShell session; the package folders
# under LocalAppData name the same apps.
$appx = @(); try { $appx = @(Get-AppxPackage -ErrorAction Stop | ForEach-Object { "$($_.Name) $($_.Publisher)" }) } catch { }
if (-not $appx) { $appx = @(Get-ChildItem -LiteralPath "$L\Packages" -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.Name -replace '_[a-z0-9]{13}$', '' }) }
foreach ($x in $appx) { $hay.Add($x) }
# Drivers leave app-data folders too (fingerprint readers, audio enhancers), with no uninstall entry.
foreach ($x in Get-CimInstance Win32_PnPSignedDriver -ErrorAction SilentlyContinue) { $hay.Add("$($x.Manufacturer) $($x.DriverProviderName) $($x.DeviceName)") }
# Tools on PATH (dotnet, node, git) keep data folders under their own names.
foreach ($pd0 in "$env:PATH" -split ';' | Where-Object { $_ -and -not (Under (Full $_) $win) } | Select-Object -Unique) { foreach ($x in Get-ChildItem -LiteralPath $pd0 -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -in '.exe', '.cmd' }) { $hay.Add($x.BaseName) } }
foreach ($lnk in Get-ChildItem "$A\Microsoft\Windows\Start Menu", "$pd\Microsoft\Windows\Start Menu" -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue) { $hay.Add($lnk.BaseName) }
$hayN = ($hay | ForEach-Object { Norm $_ }) -join '|'
$hayTok = New-Object Collections.Generic.HashSet[string]
foreach ($s in $hay) { foreach ($t in ($s.ToLowerInvariant() -split '[^a-z0-9]+')) { if ($t.Length -ge 4) { [void]$hayTok.Add($t) } } }
$SYSNAMES = '^(Microsoft.*|Windows.*|Packages|Temp|Comms|ConnectedDevicesPlatform|D3DSCache|PlaceholderTileLogoFolder|Publishers|VirtualStore|CrashDumps|Programs|Package Cache|Application Data|Desktop|Documents|Start Menu|Templates|regid\..*|USOShared|USOPrivate|SoftwareDistribution|ssh|Common Files|ModifiableWindowsApps|WindowsApps|Internet Explorer|Reference Assemblies|MSBuild|dotnet|Uninstall Information|Microsoft\.NET|IsolatedStorage|History|Diagnostics|Media Player|Packages|PeerDistRepub|RUXIM|UpdateHealthTools|WinREAgent|SquirrelTemp|speech|ToastNotificationManagerCompat|npm|npm-cache|pip|node-gyp|nvm|fnm.*|Yarn|pnpm|uv|cache|.*-updater|LocalLow|GitHub CLI|Programs|boost_interprocess|Logs?|Crashpad|ms-playwright.*|puppeteer|NuGet|fontconfig|electron|electron-builder|deno|go-build|gopls|pnpm-cache|pnpm-state|typescript|\.?cache)$'
$left = @()
foreach ($root in @($A, $L, "$L\Programs", $pd, $env:ProgramFiles, ${env:ProgramFiles(x86)}) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }) {
    foreach ($d in Get-ChildItem -LiteralPath $root -Directory -Force -ErrorAction SilentlyContinue) {
        if ($d.Name -match $SYSNAMES -or ($d.Attributes -band [IO.FileAttributes]::ReparsePoint) -or (Covers $d.FullName $SKIP) -or (Never $d.FullName)) { continue }
        $n = Norm $d.Name
        if ($n.Length -lt 3 -or $hayN.Contains($n)) { continue }
        $hit = $false; foreach ($t in ($d.Name.ToLowerInvariant() -split '[^a-z0-9]+')) { if ($t.Length -ge 4 -and ($hayTok.Contains($t) -or $hayN.Contains($t))) { $hit = $true; break } }
        # ViberPC for Viber: a known name that starts the folder name.
        if (-not $hit) { for ($i = 5; $i -lt $n.Length; $i++) { if ($hayTok.Contains($n.Substring(0, $i))) { $hit = $true; break } } }
        if ($hit) { continue }
        $m = [SRScan]::Measure($d.FullName, $null)
        $left += [pscustomobject]@{ B = $m[0]; T = $m[1]; P = $d.FullName }
    }
}
$left | Sort-Object B -Descending | Select-Object -First 20 | ForEach-Object {
    $when = if ($_.T) { [DateTime]::new($_.T, [DateTimeKind]::Utc).ToLocalTime().ToString('yyyy-MM-dd') } else { 'empty' }
    Say ("{0,8} MB  {1}  {2}" -f ([double]$_.B / 1e6).ToString('0', $inv), $when, (Tilde $_.P))
}
if (-not $left) { Say '(none: every app folder matches something installed, running or a service)' }
$ghosts = @($apps | Where-Object { $_.InstallLocation -and $_.InstallLocation -match '^[A-Za-z]:\\' -and -not (Test-Path -LiteralPath $_.InstallLocation) } | ForEach-Object DisplayName | Select-Object -Unique)
if ($ghosts) { Say "uninstall entries whose folder is gone: $($ghosts -join ', ') (msiexec /x {code} or the app's uninstaller; else the registry key)" }
$fonts = @((Get-ItemProperty 'HKCU:\Software\Microsoft\Windows NT\CurrentVersion\Fonts' -ErrorAction SilentlyContinue).PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' -and "$($_.Value)" -match '^[A-Za-z]:\\' -and -not (Test-Path -LiteralPath "$($_.Value)") })
if ($fonts) { Say "font registrations pointing at missing files: $($fonts.Count) (a font manager's folder was deleted; reg export first, then remove the values)" }
Say '(a folder here may still belong to a driver or a portable app: match on names misses some, so ask)'

# ---------------------------------------------------------------------------
Section 'DRAINS'
$cc = @($procs | Where-Object { $_.Name -match '^claude(\.exe)?$' }).Count
$xc = @($procs | Where-Object { "$($_.CommandLine)" -match 'codex' }).Count
Say "claude processes: $cc, codex processes: $xc"
# A dev server whose parent shell is gone keeps running, and holding its project, until someone stops it.
$DEV = '(next|vite|webpack|nodemon|nuxt|astro|remix|gatsby|vitest|jest|tsc)( |\.js|\.mjs|\.cmd|"|$).*(dev|serve|start|watch|--watch)|(npm|pnpm|yarn|bun)(\.cmd|\.js)?"? (run )?(dev|start|serve|watch)\b|run-next|next[\\/]dist[\\/]bin[\\/]next|manage\.py runserver|uvicorn|flask run'
$orph = @($procs | Where-Object { $_.CommandLine -match $DEV -and -not $alive.ContainsKey([int]$_.ParentProcessId) -and $_.CreationDate -lt $now.AddHours(-1) })
foreach ($o in $orph) {
    $age = $now - $o.CreationDate
    Say ("orphaned dev server, pid {0}, running {1} d {2} h, parent gone: {3}" -f $o.ProcessId, $age.Days, $age.Hours, ("$($o.CommandLine)" -replace '\s+', ' ').Substring(0, [Math]::Min(120, ("$($o.CommandLine)" -replace '\s+', ' ').Length)))
}
if ($orph) { Say '(it holds its project in use; stop it on the user''s word: taskkill /PID <pid> /T /F)' } else { Say 'no orphaned dev servers' }

# ---------------------------------------------------------------------------
Section 'NEEDS A LOOK (may be the only copy)'
$lookRoots = @($dl, (Full ([Environment]::GetFolderPath('Desktop'))), (Full ([Environment]::GetFolderPath('MyDocuments')))) + $ROOTS
if ($H -ine [Environment]::GetFolderPath('UserProfile')) { $lookRoots = @("$H\Downloads", "$H\Desktop", "$H\Documents") + $ROOTS }
$lookRoots = @($lookRoots | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -Unique)
$EXTS = @('.zip', '.rar', '.7z', '.tar', '.tar.gz', '.tgz', '.iso', '.img', '.exe', '.msi', '.msix', '.vhd', '.vhdx')
$look = @([SRScan]::FindBig($lookRoots, 4, $EXTS, 100MB, @('node_modules', '.git'), $SKIP) | Select-Object -Unique)
$lookB = 0
$appNames = @($apps | ForEach-Object { Norm $_.DisplayName } | Where-Object { $_.Length -ge 4 })
# Parts of one split archive (name.part003.zip, name.7z.001, name.z02) are one line.
$sets = [ordered]@{}
foreach ($ln in $look) {
    $c = $ln -split "`t"; $key = $c[2] -replace '\.part\d+(\.[^.\\]+)$', '.part*$1' -replace '\.(\d{3})$', '.*' -replace '\.z\d\d$', '.z*'
    if (-not $sets.Contains($key)) { $sets[$key] = @(0, 0) }
    $sets[$key] = @(($sets[$key][0] + [long]$c[0]), ($sets[$key][1] + 1))
}
foreach ($key in @($sets.Keys | Sort-Object { $sets[$_][0] } -Descending)) {
    $b = $sets[$key][0]; $p = $key; $lookB += $b
    $note = ''
    if ($p -match '\.(exe|msi|msix)$') {
        $stem = Norm (([IO.Path]::GetFileNameWithoutExtension($p) -split '[-_ ]')[0])
        if ($stem.Length -ge 4 -and ($appNames | Where-Object { $_.Contains($stem) } | Select-Object -First 1)) { $note = '  [an app by that name is installed]' }
    } elseif (Test-Path -LiteralPath ($p -replace '(\.tar)?\.[^.\\]+$', '') -PathType Container) { $note = '  [a folder with the same name exists: compare before deleting]' }
    if ($sets[$key][1] -gt 1) { $note = "  [$($sets[$key][1]) parts of one archive]$note" }
    Say "$(GB $b) GB  $(Tilde $p)$note"
}
# A file far bigger than its type allows is usually a copy that failed, not a photo.
$ODD_EXTS = @('.jpg', '.jpeg', '.png', '.heic', '.gif', '.webp', '.mp3', '.m4a', '.wav', '.pdf', '.docx', '.xlsx', '.txt')
$odd = @([SRScan]::FindBig($lookRoots, 8, $ODD_EXTS, $ODD, @('node_modules', '.git'), $SKIP) | Select-Object -Unique)
foreach ($ln in $odd) {
    $c = $ln -split "`t"; $lookB += [long]$c[0]
    Say "$(GB ([long]$c[0])) GB  $(Tilde $c[2])  [too big for its type: often a failed copy full of zeros. Checking means reading it: ask first]"
}
Say '(archive: is it really extracted? installer: is the app installed? a repo-shaped copy: git status and unpushed commits)'

# ---------------------------------------------------------------------------
Section 'HELD BACK'
$HELD | Where-Object { $_.Bytes -ge $MIN } | Sort-Object Bytes -Descending | Select-Object -First 30 | ForEach-Object { Say ("{0,6} GB  {1}  [{2}]" -f (GB $_.Bytes), $_.Path, $_.Why) }
foreach ($t in $LOCKED) { Say "lock held: $(Tilde $t)\$LOCK_DIR" }
Say 'dev processes:'
$devp = @($procs | Where-Object { $_.CommandLine -match '(^|[\s\\/"])(jest|vitest|next-server|webpack|vite|rollup|esbuild|tsc|tsx|gradle|gradlew|msbuild|metro|docker|mongod|postgres|redis-server)(\.exe|\.cmd|\.js)?("|\s|$)|next dev|node --watch|(npm|pnpm|yarn)(\.cmd)?"? (run )?(dev|build|test|start)(\s|$)|expo start' } | Select-Object -First 12)
foreach ($p in $devp) { $cl = ("$($p.CommandLine)" -replace '\s+', ' '); Say ("  {0} {1}" -f $p.ProcessId, $cl.Substring(0, [Math]::Min(130, $cl.Length))) }

# ---------------------------------------------------------------------------
# QUICK WINS first: the biggest rows, then the rec set and what it would leave free.
$drives = @{}; foreach ($dv in [IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady }) { $drives[$dv.Name.TrimEnd('\').ToUpperInvariant()] = $dv.AvailableFreeSpace }
$sd = $sysDrive.ToUpperInvariant()
$shown = @($CANDS | Where-Object { $_.Bytes -ge $MIN } | Sort-Object Bytes -Descending | Select-Object -First $ROWS)
# Every fixed drive gets its free space here, the system drive first; only the system drive and
# project roots are scanned, so a row on another drive means a project root lives there.
$fixed = @([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object { $_.Name.TrimEnd('\').ToUpperInvariant() } | Sort-Object)
$drvList = @($sd) + $fixed + @($shown | ForEach-Object { $_.Drive.ToUpperInvariant() }) | Select-Object -Unique
"QUICK WINS $DOT " + (($drvList | Where-Object { $drives.ContainsKey($_) } | ForEach-Object { "$_ $(GB $drives[$_]) GB free" }) -join " $DOT ")
$acts = New-Object Text.StringBuilder
if (-not $shown) { "nothing over $($MIN / 1e6) MB to take right now" }
else {
    '{0,-4} {1,5}  {2,-8}  {3}' -f 'ID', 'GB', 'back', 'what'
    $q = 0; $r = 0; $rec = @(); $gain = @{}; $anyR = $false
    foreach ($c in $shown) {
        if ($c.Cls -eq 'R') { $r++; $id = "R$r"; $anyR = $true } else { $q++; $id = "Q$q" }
        '{0,-4} {1,5}  {2,-8}  {3}' -f $id, (GB $c.Bytes), $c.Back, $c.What
        [void]$acts.AppendLine("$id`t$($c.Action)")
        if ($c.Rec -eq 1 -and $c.Cls -ne 'R') { $rec += $id; $k = $c.Drive.ToUpperInvariant(); $gain[$k] = [double]$gain[$k] + $c.Bytes }
    }
    "back: none = junk $DOT regrows = on its own $DOT rebuild = install/build $DOT download = on next use $DOT git = from origin"
    if ($anyR) { 'R = needs an elevated PowerShell (Run as administrator)' }
    if ($rec) { "rec = $($rec -join ' ') $DOT " + (($gain.Keys | Sort-Object | ForEach-Object { "$_ $(GB $drives[$_]) $ARROW ~$(GB ($drives[$_] + $gain[$_])) GB free" }) -join ", ") }
    else { 'rec = nothing safe to take without asking' }
}
$hc = @{}; foreach ($hd in $HELD | Where-Object { $_.Bytes -ge $MIN }) { $hc[$hd.Why] = [int]$hc[$hd.Why] + 1 }
$line = (($hc.Keys | ForEach-Object { "$($hc[$_]) $_" }) -join " $DOT ")
if ($line) { $line = "held: $line" }
if ($sets.Count -or $odd.Count) { $line += $(if ($line) { " $DOT " }) + "needs a look: $($sets.Count + $odd.Count) files, $(GB $lookB) GB" }
if ($line) { $line }

$details.ToString().TrimEnd()
''
'=== ACTIONS (the command behind each ID; recheck.ps1 re-checks for use right before it deletes) ==='
$acts.ToString().TrimEnd()
''
"Survey only, nothing deleted. $([int]((Get-Date) - $t0).TotalSeconds) s."
