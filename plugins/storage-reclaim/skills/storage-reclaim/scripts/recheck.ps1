# storage-reclaim on Windows: the delete-time re-check. Run it on a row's paths right before deleting them.
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File recheck.ps1 [-Rm] PATH...
#   Without -Rm it only reports. With -Rm it deletes every path that passes and prints, per path,
#   the size it measured and what the drive gained, then free space before and after.
#   Exit 0 when every path passed (or went), 1 when any was held, 2 on bad usage or a refused run.
#
# The whole run is refused, before anything is deleted, when one path:
#   - is a drive, a Windows folder (Windows, Program Files, ProgramData, Users), the user's profile or
#     one of its main folders (AppData, Documents, Desktop, Downloads, ...), or a folder above one;
#   - isn't a full path (C:\...), or is empty, or holds a wildcard or a quote.
# One broken path means the command came out wrong, so its other paths can't be trusted either. On
# 2027-01-01 a command that should have cleared the npm cache passed each letter of that path as a path
# of its own, and its "\" means the whole drive. Delete() checks the same list again by itself.
#
# A path is held when:
#   - a process runs from it (its executable is inside), or its cwd is inside it;
#   - a command line names it, or (for a path inside a git repo) a process that isn't an agent CLI
#     has its cwd in that repo or a command line names the repo;
#   - it is an app's cache (apps.tsv) and the app runs;
#   - it matches never-touch.txt or holds a match, or it is or sits in a .git or .env file;
#   - it holds a git checkout (package-manager caches aside).
# A path reached through a junction or symlink is checked as its real path too.
# This script's own process chain, up to the agent that ran it, is left out: its command lines
# name the very paths being checked.
#
# Deleting never goes through a link. A junction or symlink given as a path is removed as a link;
# inside a folder, every junction and symlink is removed as a link and its target is left alone.
# (pnpm's node_modules is junctions into the store, and a recursive delete that follows one
# empties whatever it points at.)
param([switch]$Rm, [Parameter(ValueFromRemainingArguments = $true)][string[]]$Paths)

$ErrorActionPreference = 'Continue'
Set-StrictMode -Off
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$env:GIT_OPTIONAL_LOCKS = '0'
$Paths = @($Paths | Where-Object { $_ -ne '--' })
if (-not $Paths.Count) { [Console]::Error.WriteLine('usage: recheck.ps1 [-Rm] PATH...'); exit 2 }

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

public static class SRRecheck {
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
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern uint GetFileAttributesW(string p);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool SetFileAttributesW(string p, uint a);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool RemoveDirectoryW(string p);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool DeleteFileW(string p);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandleW(IntPtr h, StringBuilder buf, uint len, uint flags);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    const uint DIR = 0x10, REPARSE = 0x400, READONLY = 0x1, INVALID = 0xFFFFFFFF;

    static string Ext(string p) { return p.StartsWith(@"\\?\") ? p : p.StartsWith(@"\\") ? @"\\?\UNC\" + p.Substring(2) : @"\\?\" + p; }

    class Entry { public string Path; public string Name; public bool Dir; public bool Link; public long Size; }
    static List<Entry> List(string dir) {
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
                r.Add(e);
            } while (FindNextFileW(h, out d));
        } finally { FindClose(h); }
        return r;
    }

    // -1: nothing there (a dangling link still counts as there). Else the attributes.
    public static long Attr(string p) { uint a = GetFileAttributesW(Ext(p)); return a == INVALID ? -1 : (long)a; }
    public static bool IsLink(string p) { long a = Attr(p); return a >= 0 && (a & REPARSE) != 0; }

    // The path with every junction and symlink on the way resolved, or null.
    public static string Real(string p) {
        IntPtr h = CreateFileW(Ext(p), 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
        if (h == new IntPtr(-1)) return null;
        try {
            var sb = new StringBuilder(32768);
            uint n = GetFinalPathNameByHandleW(h, sb, 32768, 0);
            if (n == 0 || n >= 32768) return null;
            var r = sb.ToString();
            if (r.StartsWith(@"\\?\UNC\")) r = @"\\" + r.Substring(8); else if (r.StartsWith(@"\\?\")) r = r.Substring(4);
            return r.Length > 3 ? r.TrimEnd('\\') : r;
        } finally { CloseHandle(h); }
    }

    // Bytes under a path. Links are not followed: what they point at is stored elsewhere and stays.
    public static long Measure(string path) {
        long a = Attr(path); if (a < 0) return 0;
        if ((a & REPARSE) != 0) return 0;
        if ((a & DIR) == 0) { try { return new System.IO.FileInfo(path).Length; } catch { return 0; } }
        long bytes = 0; var stack = new Stack<string>(); stack.Push(path);
        while (stack.Count > 0) {
            foreach (var e in List(stack.Pop())) {
                if (e.Dir) { if (!e.Link) stack.Push(e.Path); continue; }
                if (!e.Link) bytes += e.Size;
            }
        }
        return bytes;
    }

    // First path under root (to maxDepth, links not entered) whose full path matches rx, or a folder
    // or file named name; null when none.
    public static string FindFirst(string root, int maxDepth, string rx, string name, string[] skip) {
        Regex re = string.IsNullOrEmpty(rx) ? null : new Regex(rx, RegexOptions.IgnoreCase);
        if (string.IsNullOrEmpty(name)) name = null;
        var stack = new Stack<KeyValuePair<string, int>>(); stack.Push(new KeyValuePair<string, int>(root, 0));
        while (stack.Count > 0) {
            var cur = stack.Pop();
            foreach (var e in List(cur.Key)) {
                if (re != null && re.IsMatch(e.Path)) return e.Path;
                if (name != null && string.Equals(e.Name, name, StringComparison.OrdinalIgnoreCase)) return e.Path;
                bool skipIt = false;
                if (skip != null) foreach (var s in skip) if (string.Equals(e.Name, s, StringComparison.OrdinalIgnoreCase)) skipIt = true;
                if (e.Dir && !e.Link && !skipIt && cur.Value + 1 < maxDepth) stack.Push(new KeyValuePair<string, int>(e.Path, cur.Value + 1));
            }
        }
        return null;
    }

    // Places no run may delete, whatever the checks before said. Kept holds full paths; a folder above
    // one of them is as bad as the place itself. Returns what path is, or null when it may go.
    static string[] Kept;
    static readonly Regex Full = new Regex(@"^[A-Za-z]:\\[^\\]");
    static readonly Regex Win = new Regex(@"^[A-Za-z]:\\(Users\\[^\\]+|Windows|Program Files|Program Files \(x86\)|ProgramData|Users|Recovery|System Volume Information|\$Recycle\.Bin)$", RegexOptions.IgnoreCase);
    public static void Keep(string[] kept) { Kept = kept; }
    public static string Locked(string path) {
        if (Kept == null || Kept.Length == 0) return "the list of protected folders is missing";
        if (string.IsNullOrEmpty(path) || !Full.IsMatch(path)) return "a whole drive, or not a full path";
        string p = path.TrimEnd('\\');
        if (Win.IsMatch(p)) return "a Windows folder or a whole profile";
        foreach (var k in Kept) {
            if (string.Equals(k, p, StringComparison.OrdinalIgnoreCase)) return "a main folder";
            if (k.StartsWith(p + "\\", StringComparison.OrdinalIgnoreCase)) return "it holds " + k;
        }
        return null;
    }

    // The only way in from the script. Throws for a locked place, by its own path and by its real one.
    public static bool Delete(string path) {
        string why = Locked(path);
        if (why == null && !IsLink(path)) { string r = Real(path); if (r != null) why = Locked(r); }
        if (why != null) throw new InvalidOperationException("refused to delete " + path + ": " + why);
        return Clear(path);
    }

    // Deletes path without ever going through a link: a junction or symlink is removed as a link,
    // and its target is left alone. Read-only files are made writable first. Returns false when
    // something is still there.
    static bool Clear(string path) {
        long a = Attr(path); if (a < 0) return true;
        string x = Ext(path);
        if ((a & DIR) != 0) {
            if ((a & REPARSE) == 0) {
                foreach (var e in List(path)) {
                    if (e.Dir && !e.Link) Clear(e.Path);
                    else if (e.Dir) RemoveDirectoryW(Ext(e.Path));
                    else DeleteOneFile(e.Path);
                }
            }
            RemoveDirectoryW(x);
        } else DeleteOneFile(path);
        return Attr(path) < 0;
    }
    static void DeleteOneFile(string p) {
        string x = Ext(p);
        if (!DeleteFileW(x)) {
            uint a = GetFileAttributesW(x);
            if (a != INVALID && (a & READONLY) != 0) { SetFileAttributesW(x, a & ~READONLY); DeleteFileW(x); }
        }
    }

    // A process's working directory, read from its PEB (64-bit processes this user can open).
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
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

$H = "$env:USERPROFILE".TrimEnd('\')
if ($H -notmatch '^[A-Za-z]:\\[^\\]') { [Console]::Error.WriteLine("USERPROFILE is '$H', not a profile folder, so nothing is deleted."); exit 2 }
$inv = [Globalization.CultureInfo]::InvariantCulture
function Full([string]$p) {
    if (-not $p) { return $null }
    $p = $p.Trim().Trim('"') -replace '/', '\'
    if ($p -eq '~') { $p = $H } elseif ($p.StartsWith('~\')) { $p = $H + $p.Substring(1) }
    if ($p.StartsWith('\\?\')) { $p = $p.Substring(4) }
    try { $p = [IO.Path]::GetFullPath($p) } catch { }
    if ($p.Length -gt 3) { $p = $p.TrimEnd('\') }
    return $p
}
function Tilde([string]$p) { if ($p -and $p.StartsWith($H + '\', 'OrdinalIgnoreCase')) { return '~' + $p.Substring($H.Length) } return $p }
function Under([string]$p, [string]$base) { return $p -and $base -and ($p -ieq $base -or $p.StartsWith($base.TrimEnd('\') + '\', 'OrdinalIgnoreCase')) }
function GB([double]$b) { return ($b / 1e9).ToString('0.00', $inv) }
function Norm([string]$s) { return ($s.ToLowerInvariant() -replace '[^a-z0-9]', '') }
function Cut([string]$s) { $s = $s -replace '\s+', ' '; return $s.Substring(0, [Math]::Min(80, $s.Length)) }
function ReadList([string]$file) { if (Test-Path -LiteralPath $file) { Get-Content -LiteralPath $file -Encoding UTF8 | Where-Object { $_ -and -not $_.StartsWith('#') } } }
# A never-touch glob as a regex over the whole path, with -like's meaning: * matches across folders.
function GlobRx([string]$g) { return '^' + ([regex]::Escape($g) -replace '\\\*', '.*' -replace '\\\?', '.') + '$' }

$conf = if ($env:XDG_CONFIG_HOME) { Join-Path $env:XDG_CONFIG_HOME 'storage-reclaim' } else { "$H\.config\storage-reclaim" }
$skill = Split-Path -Parent $PSScriptRoot

# Processes. An empty or failed list would turn every in-use check off: stop instead.
$procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
if ($procs.Count -lt 5) { [Console]::Error.WriteLine("Win32_Process listed only $($procs.Count) processes; without a process list nothing can be checked for use, so nothing is deleted."); exit 1 }
$byPid = @{}; foreach ($p in $procs) { $byPid[[int]$p.ProcessId] = $p }
$AGENT = @{}
foreach ($p in $procs) { if ($p.Name -match '^(claude|codex)(\.exe)?$' -or "$($p.CommandLine)" -match '[\\/]codex(\.js)?"?(\s|$)') { $AGENT[[int]$p.ProcessId] = 1 } }
$CLI = @($AGENT.Keys)   # only shells an agent CLI started itself, not their children
# This script's chain, up to the agent that ran it. Windows reuses process IDs, so a parent counts
# only when it started before its child; a later process with a dead parent's ID is someone else.
$SELF = @{}; $q = $PID
while ($q -and $byPid.ContainsKey([int]$q) -and -not $SELF.ContainsKey([int]$q)) {
    $me = $byPid[[int]$q]; $SELF[[int]$q] = 1
    if ($CLI -contains [int]$q) { break }
    $par = [int]$me.ParentProcessId
    if (-not $byPid.ContainsKey($par) -or $byPid[$par].CreationDate -gt $me.CreationDate) { break }
    $q = $par
}
foreach ($p in $procs) { if ($CLI -contains [int]$p.ParentProcessId -and $p.Name -match '^(bash|sh|zsh|cmd|powershell|pwsh)\.exe$') { $AGENT[[int]$p.ProcessId] = 1 } }
$OTHERS = @($procs | Where-Object { -not $SELF.ContainsKey([int]$_.ProcessId) })
$PCWD = @{}; foreach ($p in $OTHERS) { $c = [SRRecheck]::Cwd([int]$p.ProcessId); if ($c) { $PCWD[[int]$p.ProcessId] = $c } }

# never-touch, plus the built-ins: a repo's .git and its .env files. Each existing entry also goes
# in as its real path, so a never-touch folder reached through a junction is still found.
$NEVER = @('*\.git', '*\.env*')
foreach ($ln in ReadList "$conf\never-touch.txt") {
    $e = Full (($ln -split "`t")[0]); if (-not $e) { continue }
    $NEVER += $e
    if ($e -notmatch '[*?]') { $r = [SRRecheck]::Real($e); if ($r -and $r -ine $e) { $NEVER += $r } }
    else {
        $d = Split-Path -Parent ($e.Substring(0, $e.IndexOfAny([char[]]'*?')) + 'x')
        $r = if ($d) { [SRRecheck]::Real($d) } else { $null }
        if ($r -and $r -ine $d) { $NEVER += ($r + $e.Substring($d.Length)) }
    }
}
$NEVER = @($NEVER | Select-Object -Unique)
# Package-manager caches keep git repos of their own (uv's git checkouts, cargo git): no user checkout.
$L = $env:LOCALAPPDATA
$PM_CACHES = @("$L\uv\cache", "$L\pip\cache", "$L\npm-cache", "$L\pnpm", "$L\Yarn\Cache", "$H\.cargo\git", "$H\.cargo\registry", "$H\go\pkg\mod", "$H\.gradle\caches", "$H\.nuget\packages")
if ($env:PIP_CACHE_DIR) { $PM_CACHES += (Full $env:PIP_CACHE_DIR) }
if ($env:npm_config_cache) { $PM_CACHES += (Full $env:npm_config_cache) }
# apps.tsv: Windows rows name an .exe. The template's rows count too, as in scan.ps1.
$APPDIR = @(); $APPEXE = @()
foreach ($file in "$skill\apps.tsv", "$conf\apps.tsv") {
    foreach ($ln in ReadList $file) {
        $c = $ln -split "`t"
        if ($c.Count -lt 2 -or $c[1] -notmatch '\.exe$') { continue }
        $dir = Full ([Environment]::ExpandEnvironmentVariables(($c[0] -replace '%USERPROFILE%', $H -replace '%LOCALAPPDATA%', $env:LOCALAPPDATA -replace '%APPDATA%', $env:APPDATA)))
        if ($dir) { $APPDIR += $dir; $APPEXE += $c[1].Trim() }
    }
}

function Named([string]$cl, [string]$p) {
    # The path on a command line, ending there or followed by a separator, a quote or a space.
    $i = $cl.IndexOf($p, [StringComparison]::OrdinalIgnoreCase)
    while ($i -ge 0) {
        $end = $i + $p.Length
        if ($end -ge $cl.Length -or '\/"'' '.Contains([string]$cl[$end])) { return $true }
        $i = $cl.IndexOf($p, $i + 1, [StringComparison]::OrdinalIgnoreCase)
    }
    return $false
}

function Why([string]$p) {
    foreach ($e in $NEVER) {
        if ($e -match '[*?]') {
            $rx = GlobRx $e
            # The match itself, or a path inside one.
            if ($p -match $rx -or $p -match ($rx.Substring(0, $rx.Length - 1) + '\\.*$')) { return "never-touch ($(Tilde $e))" }
            if ($e -eq '*\.git' -or $e -eq '*\.env*') { continue }   # built-ins: every repo holds one
            # A folder that holds a match would delete it too.
            if (Test-Path -LiteralPath $p -PathType Container) {
                $hit = [SRRecheck]::FindFirst($p, 8, $rx, $null, $null)
                if ($hit) { return "never-touch ($(Tilde $hit))" }
            }
        } elseif ((Under $p $e) -or (Under $e $p)) { return "never-touch ($(Tilde $e))" }
    }
    # A git checkout inside (a project folder, pip -e sources in .venv\src) may hold unpushed work.
    $pm = $false; foreach ($e in $PM_CACHES) { if (Under $p $e) { $pm = $true; break } }
    if (-not $pm -and (Test-Path -LiteralPath $p -PathType Container) -and -not [SRRecheck]::IsLink($p)) {
        $hit = [SRRecheck]::FindFirst($p, 4, $null, '.git', $null)
        if ($hit) { return "holds a git checkout: $(Tilde (Split-Path -Parent $hit))" }
    }
    foreach ($o in $OTHERS) {
        if ($o.ExecutablePath -and (Under (Full $o.ExecutablePath) $p)) { return "runs from it, pid $($o.ProcessId): $(Cut "$($o.CommandLine)")" }
    }
    foreach ($k in $PCWD.Keys) { if (Under $PCWD[$k] $p) { return "cwd of pid ${k}: $(Cut "$($byPid[$k].CommandLine)")" } }
    foreach ($o in $OTHERS) { if ($o.CommandLine -and (Named $o.CommandLine $p)) { return "named by pid $($o.ProcessId): $(Cut $o.CommandLine)" } }
    for ($i = 0; $i -lt $APPDIR.Count; $i++) {
        if (-not ((Under $p $APPDIR[$i]) -or (Under $APPDIR[$i] $p))) { continue }
        foreach ($o in $OTHERS) {
            # A browser started on its own --user-data-dir (a test or agent browser) keeps its cache there.
            if ($o.Name -ieq $APPEXE[$i] -and "$($o.CommandLine)" -notmatch '--user-data-dir') { return "$([IO.Path]::GetFileNameWithoutExtension($APPEXE[$i])) is running (pid $($o.ProcessId)); quit it first" }
        }
    }
    # Electron apps need no apps.tsv row: as in scan.ps1, AppData\<X> is held while a process
    # named like X runs (letters and digits only, any case: Slack, slack.exe).
    foreach ($ad in $env:APPDATA, $env:LOCALAPPDATA) {
        if (-not $ad -or -not (Under $p (Full $ad)) -or $p -ieq (Full $ad)) { continue }
        $x = ($p.Substring((Full $ad).Length + 1) -split '\\')[0]
        $n = Norm $x
        if ($n.Length -lt 3) { continue }
        foreach ($o in $OTHERS) { if ((Norm ([IO.Path]::GetFileNameWithoutExtension("$($o.Name)"))) -eq $n) { return "$x is running (pid $($o.ProcessId)); quit it first" } }
    }
    # Build output inside a repo: a dev server or watcher started in the repo may be using it.
    $parent = Split-Path -Parent $p
    if ($parent -and (Test-Path -LiteralPath $parent)) {
        $top = & git -C $parent rev-parse --show-toplevel 2>$null
        if ($LASTEXITCODE -eq 0 -and $top) {
            $top = Full $top
            if ($top -ine $p) {
                foreach ($k in $PCWD.Keys) { if (-not $AGENT.ContainsKey([int]$k) -and (Under $PCWD[$k] $top)) { return "runs in $(Tilde $top), pid ${k}: $(Cut "$($byPid[$k].CommandLine)")" } }
                foreach ($o in $OTHERS) { if (-not $AGENT.ContainsKey([int]$o.ProcessId) -and $o.CommandLine -and $o.CommandLine.IndexOf("$top\", [StringComparison]::OrdinalIgnoreCase) -ge 0) { return "names $(Tilde $top), pid $($o.ProcessId): $(Cut $o.CommandLine)" } }
            }
        }
    }
    return $null
}

# Checked for every path before the first one is touched.
$KEPT = @($H) + @('AppData', 'AppData\Local', 'AppData\LocalLow', 'AppData\Roaming', 'Desktop', 'Documents', 'Downloads', 'Music', 'Pictures', 'Videos', 'OneDrive', '.ssh', '.config' | ForEach-Object { "$H\$_" })
foreach ($v in 'SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'PUBLIC', 'APPDATA', 'LOCALAPPDATA', 'OneDrive') { $KEPT += [Environment]::GetEnvironmentVariable($v) }
foreach ($v in 'Desktop', 'MyDocuments', 'MyMusic', 'MyPictures', 'MyVideos', 'UserProfile', 'Windows', 'System') { $KEPT += [Environment]::GetFolderPath($v) }   # also when moved to another drive
$KEPT = @($KEPT | ForEach-Object { Full $_ } | Where-Object { $_ -match '^[A-Za-z]:\\[^\\]' })
$KEPT += @($KEPT | ForEach-Object { [SRRecheck]::Real($_) } | Where-Object { $_ -match '^[A-Za-z]:\\[^\\]' })
[SRRecheck]::Keep([string[]]@($KEPT | Select-Object -Unique))
function Broken([string]$raw) {
    if (-not "$raw".Trim()) { return 'an empty path' }
    $t = $raw.Trim().Trim('"') -replace '/', '\' -replace '^\\\\\?\\(?=[A-Za-z]:)', ''
    if ($t -match '[*?"<>|]') { return 'a wildcard or a stray quote' }
    if ($t -ne '~' -and -not $t.StartsWith('~\') -and $t -notmatch '^[A-Za-z]:\\') { return 'not a full path' }
    $p = Full $raw
    $why = [SRRecheck]::Locked($p)
    if (-not $why) { $r = [SRRecheck]::Real($p); if ($r) { $why = [SRRecheck]::Locked($r) } }
    return $why
}
$refused = @(foreach ($raw in $Paths) { $why = Broken $raw; if ($why) { "REFUSED '$raw'  ($why)" } })
if ($refused.Count) {
    $refused
    "nothing was deleted: $($refused.Count) of $($Paths.Count) paths can't be right, so the whole run is refused. Look at the command that built them."
    exit 2
}

function FreeOn([string]$root) { try { return ([IO.DriveInfo]::new($root)).AvailableFreeSpace } catch { return 0 } }
$f0 = @{}; $bad = 0
foreach ($raw in $Paths) {
    $p = Full $raw
    if (-not $p -or [SRRecheck]::Attr($p) -lt 0) { "gone   $(Tilde $p)"; continue }
    $why = Why $p
    if (-not $why) { $r = [SRRecheck]::Real($p); if ($r -and $r -ine $p) { $why = Why $r } }
    if ($why) { "HELD   $(Tilde $p)  ($why)"; $bad = 1; continue }
    if (-not $Rm) { "ok     $(Tilde $p)"; continue }
    $root = [IO.Path]::GetPathRoot($p)
    if (-not $f0.ContainsKey($root)) { $f0[$root] = FreeOn $root }
    $size = [SRRecheck]::Measure($p); $b = FreeOn $root
    $link = [SRRecheck]::IsLink($p)
    $gone = $false
    try { $gone = [SRRecheck]::Delete($p) } catch { "REFUSED $(Tilde $p)  ($($_.Exception.InnerException.Message))"; $bad = 1; continue }
    $a = FreeOn $root
    if (-not $gone) { "PARTLY $(Tilde $p)  (still there: a file is open or not ours to delete; close what uses it and run this again)"; $bad = 1 }
    elseif ($link) { "freed  $(Tilde $p)  (a link: removed the link, its target stays)" }
    else { "freed  $(Tilde $p)  measured $(GB $size) GB, drive +$(GB ($a - $b)) GB" }
}
foreach ($root in $f0.Keys) { "free on $($root.TrimEnd('\')): $(GB $f0[$root]) $([char]0x2192) $(GB (FreeOn $root)) GB" }
exit $bad
