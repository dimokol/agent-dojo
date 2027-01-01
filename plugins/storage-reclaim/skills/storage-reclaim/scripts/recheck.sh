#!/usr/bin/env zsh
# storage-reclaim: the delete-time re-check. Run it on a row's paths right before deleting them.
#
# Usage: zsh recheck.sh [--rm] [--] PATH...
#   Without --rm it only reports. With --rm it deletes every path that passes and prints, per path,
#   the size du measured and what df gained, then free space before and after.
#   Exit 0 when every path passed (or went), 1 when any was held, 2 on bad usage or a refused run.
#
# The whole run is refused, before anything is deleted, when one path:
#   - is / or a folder right under it (/Users, /System, /Library, ...), a whole volume, the home folder
#     or one of its main folders (Library, Documents, Desktop, Downloads, ...), or a folder above one;
#   - doesn't start with / or ~/, or is empty.
# One broken path means the command came out wrong, so its other paths can't be trusted either. On
# 2027-01-01 a command on Windows passed each letter of a path as a path of its own, and one of them
# meant the whole drive. The same check runs once more right before each delete.
#
# A path is held when:
#   - a process has a file open under it, or its cwd is inside it;
#   - a command line names it, or (for a path inside a git repo) a process that isn't an agent CLI
#     has its cwd in that repo or a command line names the repo. The path of a process's own binary
#     only counts when it sits in the repo's installs or builds: a tool run from /opt/homebrew/bin
#     (Homebrew is a git repo) isn't using /opt/homebrew/share/google-cloud-sdk;
#   - it is an app's cache (apps.tsv in the keep-lists folder) and the app runs;
#   - it matches never-touch.txt or holds a match, or it is or sits in a .git or .env file;
#   - it holds a git checkout (package-manager caches aside).
# A path reached through a symlink is checked as its real path too.
# This script's own process chain, up to the agent that ran it, is left out: its command lines
# name the very paths being checked.

emulate -L zsh
setopt null_glob extended_glob

do_rm=0
while (( $# )); do
  case $1 in
    --rm) do_rm=1; shift ;;
    --) shift; break ;;
    -h|--help) awk 'NR > 1 { if (!/^#/) exit; print }' "$0"; exit 0 ;;
    *) break ;;
  esac
done
(( $# )) || { print -u2 "usage: zsh recheck.sh [--rm] [--] PATH..."; exit 2; }

# The lock. Checked for every path before the first one is touched, and again right before each delete.
[[ $HOME == /?* ]] || { print -u2 "HOME is '$HOME', not a home folder, so nothing is deleted."; exit 2; }
zmodload -F zsh/stat b:zstat || { print -u2 "zsh/stat is missing; without it a volume can't be told from a folder, so nothing is deleted."; exit 2; }
typeset -a KEPT
KEPT=("$HOME" "$HOME"/{Library,Library/Application\ Support,Library/Containers,Library/Group\ Containers,Library/Preferences,Library/Mobile\ Documents,Library/CloudStorage,Library/Keychains,Applications,Desktop,Documents,Downloads,Movies,Music,Pictures,Public,.ssh,.config}
      /Applications /Library /System/Library /System/Volumes/Data /System/Volumes/Data/Users /Users/Shared /private/etc /private/tmp /private/var /usr/bin /usr/lib /usr/local /opt/homebrew)
locked() {  # locked PATH: REPLY = why no run may delete it, empty when it may go
  local p=$1 e a b
  REPLY=
  [[ $p == /?*/?* ]] || { REPLY="the whole disk or a folder right under it"; return; }
  [[ ${(L)p} == /users/[^/]## || $p == /home/[^/]## || ${(L)p} == /volumes/[^/]## ]] && { REPLY="a whole home folder or volume"; return; }
  for e in $KEPT; do
    # Up from the place itself: a folder above it is as bad. -ef sees through links and letter case.
    while [[ $e == /?* ]]; do
      [[ ${(L)p} == ${(L)e} || $p -ef $e ]] && { REPLY="it is or holds $(tilde "$e")"; return; }
      e=${e:h}
    done
  done
  if [[ -d $p && ! -L $p ]]; then
    a=$(zstat +device -- "$p" 2>/dev/null); b=$(zstat +device -- "${p:h}" 2>/dev/null)
    [[ -n $a && $a == $b ]] || { REPLY="a whole volume"; return; }
  fi
}
tilde() { print -r -- "${1/#$HOME/~}"; }
typeset -a refused
for p in "$@"; do
  [[ $p == '~' || $p == '~/'* ]] && p=$HOME${p#\~}
  if [[ -z ${p// /} ]]; then refused+=("REFUSED '$p'  (an empty path)"); continue; fi
  if [[ $p != /* ]]; then refused+=("REFUSED '$p'  (not a full path)"); continue; fi
  locked "${p:a}"; [[ -z $REPLY ]] && locked "${p:A}"
  [[ -n $REPLY ]] && refused+=("REFUSED '$p'  ($REPLY)")
done
if (( $#refused )); then
  print -rl -- $refused
  print -r -- "nothing was deleted: $#refused of $# paths can't be right, so the whole run is refused. Look at the command that built them."
  exit 2
fi

conf="${XDG_CONFIG_HOME:-$HOME/.config}/storage-reclaim"
vol=$HOME; [[ -d /System/Volumes/Data ]] && vol=/System/Volumes/Data
freek() { df -k "$vol" | awk 'NR == 2 { print $4 }'; }
gb() { awk -v b="$1" 'BEGIN { printf "%.2f", b / 1e9 }'; }

typeset -A PPIDOF PCMD PBIN PCWD SELF AGENT
for l in ${(f)"$(ps -axo pid=,ppid=,command= 2>/dev/null)"}; do
  l=${l## #}; pid=${l%% *}; l=${l#* }; l=${l## #}; PPIDOF[$pid]=${l%% *}; PCMD[$pid]=${l#* }
done
for l in ${(f)"$(ps -axo pid=,comm= 2>/dev/null)"}; do l=${l## #}; PBIN[${l%% *}]=${${l#* }## #}; done
# An empty or failed process list would turn every in-use check off: stop instead.
(( ${#PCMD} >= 5 )) || { print -u2 "ps listed only ${#PCMD} processes; without a process list nothing can be checked for use, so nothing is deleted."; exit 1; }
p=$$; while [[ -n $p && $p != (0|1) && -z ${SELF[$p]} ]]; do SELF[$p]=1; p=${PPIDOF[$p]}; done
for pid in ${(k)PCMD}; do c=${${PCMD[$pid]}%% *}; [[ ${c:t} == (claude|codex) ]] && AGENT[$pid]=1; done
for pid in ${(k)PCMD}; do
  c=${${PCMD[$pid]}%% *}; [[ -n ${AGENT[${PPIDOF[$pid]}]} && ${c:t} == (-|)(zsh|bash|sh|fish) ]] && AGENT[$pid]=1
done
# Without lsof the open-file and cwd checks would silently pass everything: stop instead.
command -v lsof >/dev/null || { print -u2 "lsof is missing; without it nothing can be checked for use, so nothing is deleted."; exit 1; }
for l in ${(f)"$(lsof -a -d cwd -Fpn 2>/dev/null)"}; do
  case $l in p*) pid=${l#p} ;; n*) PCWD[$pid]=${l#n} ;; esac
done
# Open files, by process, without this script's chain (about 30 s on a busy machine).
open=$(lsof -Fpn 2>/dev/null | awk -v self=" ${(k)SELF} " '
  /^p/ { skip = index(self, " " substr($0, 2) " ") > 0; next }
  /^n/ && !skip { print substr($0, 2) }')

# Built-ins as in scan.sh: a repo's .git and its .env files. Each entry also goes in as a real
# path, since lsof and ${p:A} see real paths.
typeset -a NEVER=('*/.git' '*/.env*') APPDIR APPBUN
if [[ -f $conf/never-touch.txt ]]; then
  while IFS=$'\t' read -r e _; do
    [[ -z $e || $e == \#* ]] && continue
    e=${e/#\~/$HOME}; while [[ $e == ?*/ ]]; do e=${e%/}; done; NEVER+=("$e")
    if [[ $e != *[*?]* ]]; then [[ -e $e ]] && NEVER+=("${e:A}")
    else d=${${e%%[*?]*}%/*}; [[ -d $d ]] && NEVER+=("${d:A}${e#$d}"); fi
  done < "$conf/never-touch.txt"
  NEVER=(${(u)NEVER})
fi
# Package-manager caches keep bare git repos of their own (uv git-v0, cargo git): no user checkout.
PM_CACHES=("$HOME/.cache/uv" "$HOME/.cache/pip" "$HOME/.cargo/git" "$HOME/.cargo/registry" "$HOME/go/pkg/mod" "$HOME/.gradle/caches" "$HOME/.npm")
if [[ -f $conf/apps.tsv ]]; then
  while IFS=$'\t' read -r e a _; do
    [[ -z $e || $e == \#* || -z $a ]] && continue
    [[ $e == [~/]* ]] || e="~/Library/Caches/$e"
    APPDIR+=("${e/#\~/$HOME}"); APPBUN+=("$a")
  done < "$conf/apps.tsv"
fi

why() {  # why PATH: REPLY = the reason PATH is held, empty when it may go
  local p=$1 e i pid top g hit c pm=0
  REPLY=
  for e in $NEVER; do
    if [[ $e == *[*?]* ]]; then
      g=${e//(#m)[\#\(\)\|\~\^\[\]\<\>]/\\$MATCH}
      [[ $p == ${~g} || $p == ${~g}/* ]] && { REPLY="never-touch ($(tilde "$e"))"; return; }
      [[ $e == */.git || $e == */.env\* ]] && continue   # built-ins: every repo holds one
      # A path that holds a match would delete it too.
      if [[ $e == /* ]]; then
        for hit in ${~g}(ND); do [[ $hit == "$p"/* ]] && { REPLY="never-touch ($(tilde "$hit"))"; return; }; done
      elif [[ -d $p ]]; then
        hit=$(find "$p" -maxdepth 8 -path "$e" -print -quit 2>/dev/null)
        [[ -n $hit ]] && { REPLY="never-touch ($(tilde "$hit"))"; return; }
      fi
    else
      [[ $p == "$e" || $p == "$e"/* || $e == "$p"/* ]] && { REPLY="never-touch ($(tilde "$e"))"; return; }
    fi
  done
  # A git checkout inside (a project folder, pip -e sources in .venv/src) may hold unpushed work.
  for e in $PM_CACHES; do [[ $p == "$e" || $p == "$e"/* ]] && pm=1; done
  if (( ! pm )) && [[ -d $p ]]; then
    hit=$(find "$p" -maxdepth 4 -name .git -print -quit 2>/dev/null)
    [[ -n $hit ]] && { REPLY="holds a git checkout: $(tilde "${hit:h}")"; return; }
  fi
  e=$(print -r -- "$open" | awk -v p="$p" '$0 == p || index($0, p "/") == 1 { print; exit }')
  [[ -n $e ]] && { REPLY="open: $e"; return; }
  for pid in ${(k)PCWD}; do
    [[ -n ${SELF[$pid]} ]] && continue
    [[ ${PCWD[$pid]} == "$p" || ${PCWD[$pid]} == "$p"/* ]] && { REPLY="cwd of pid $pid: ${${PCMD[$pid]}[1,80]}"; return; }
  done
  for pid in ${(k)PCMD}; do
    [[ -n ${SELF[$pid]} ]] && continue
    [[ ${PCMD[$pid]} == *${(b)p}(|[/ \"\']*) ]] && { REPLY="named by pid $pid: ${${PCMD[$pid]}[1,80]}"; return; }
  done
  for (( i = 1; i <= $#APPDIR; i++ )); do
    [[ $p == "${APPDIR[i]}" || $p == "${APPDIR[i]}"/* || ${APPDIR[i]} == "$p"/* ]] || continue
    for pid in ${(k)PCMD}; do
      [[ ${PCMD[$pid]} == */${APPBUN[i]}/Contents/MacOS/* && ${PCMD[$pid]} != *--user-data-dir=* ]] \
        && { REPLY="${APPBUN[i]%.app} is running (pid $pid); quit it first"; return; }
    done
  done
  # Build output inside a repo: a dev server or watcher started in the repo may be using it.
  if top=$(git -C "${p:h}" rev-parse --show-toplevel 2>/dev/null) && [[ $top != $p ]]; then
    for pid in ${(k)PCWD}; do
      [[ -n ${SELF[$pid]}${AGENT[$pid]} ]] && continue
      [[ ${PCWD[$pid]} == "$top" || ${PCWD[$pid]} == "$top"/* ]] && { REPLY="runs in $(tilde "$top"), pid $pid: ${${PCMD[$pid]}[1,80]}"; return; }
    done
    for pid in ${(k)PCMD}; do
      [[ -n ${SELF[$pid]}${AGENT[$pid]} ]] && continue
      c=${PCMD[$pid]}
      # A binary from the repo's own installs or builds is a dev tool at work; any other is just where it lives.
      [[ ${PBIN[$pid]} == "$top"/(|*/)(node_modules|.venv|venv|target|Pods|build|dist|.next)/* ]] || c=${c#"${PBIN[$pid]}"}
      [[ $c == *"$top"/* ]] && { REPLY="names $(tilde "$top"), pid $pid: ${${PCMD[$pid]}[1,80]}"; return; }
    done
  fi
}

f0=$(freek); bad=0
for p in "$@"; do
  [[ $p == '~' || $p == '~/'* ]] && p=$HOME${p#\~}
  while [[ $p == ?*/ ]]; do p=${p%/}; done
  [[ -e $p || -L $p ]] || { print -r -- "gone   $(tilde "$p")"; continue; }
  p=${p:a}
  # lsof reports real paths, so a path given through a symlink is checked as its real path too.
  why "$p"; [[ -z $REPLY && ${p:A} != $p ]] && why "${p:A}"
  if [[ -n $REPLY ]]; then print -r -- "HELD   $(tilde "$p")  ($REPLY)"; bad=1; continue; fi
  if (( ! do_rm )); then print -r -- "ok     $(tilde "$p")"; continue; fi
  k=$(du -xsk "$p" 2>/dev/null | awk '{ print $1 }'); b=$(freek)
  locked "$p"; [[ -z $REPLY ]] && locked "${p:A}"
  [[ -n $REPLY ]] && { print -r -- "REFUSED $(tilde "$p")  ($REPLY)"; bad=1; continue; }
  rm -rf -- "$p" 2>/dev/null || { chmod -R u+w -- "$p" 2>/dev/null; rm -rf -- "$p" 2>/dev/null; }
  a=$(freek)
  if [[ -e $p ]]; then print -r -- "PARTLY $(tilde "$p")  (still there after chmod -R u+w; check permissions)"; bad=1
  else print -r -- "freed  $(tilde "$p")  du $(gb $(( ${k:-0} * 1024 ))) GB, df +$(gb $(( (a - b) * 1024 ))) GB"; fi
done
(( do_rm )) && print -r -- "free on $vol: $(gb $(( f0 * 1024 ))) → $(gb $(( $(freek) * 1024 ))) GB"
exit $bad
