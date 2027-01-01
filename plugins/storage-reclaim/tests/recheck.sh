#!/usr/bin/env bash
# recheck.sh: what it must hold, and what it must NOT hold. Runs in a fake HOME; about 10 s.
set -u
here=$(cd "$(dirname "$0")" && pwd)
recheck="${RECHECK:-$here/../skills/storage-reclaim/scripts/recheck.sh}"
fail=0
check() { if [ "$2" = ok ]; then echo "ok   $1"; else echo "FAIL $1"; echo "       $out"; fail=1; fi; }

fake=$(mktemp -d) || exit 1
: "${fake:?mktemp failed}"
fake=$(cd "$fake" && pwd -P)
pids=()
trap 'kill "${pids[@]}" 2>/dev/null; rm -rf "${fake:?}"' EXIT
repo() { mkdir -p "$1"; git -c init.defaultBranch=main -C "$1" init -q; }
run() { out=$(env -u XDG_CONFIG_HOME HOME="$fake" zsh "$recheck" "$@" 2>&1); st=$?; }
as() { (cd "$1" && shift && n=$1 && shift && exec -a "$n" perl -e 'sleep 120' -- "$@") & pids+=($!); disown $!; }

# A package manager that is itself a git repo, with a watcher run from its bin folder.
B=$fake/brew; repo "$B"; mkdir -p "$B/bin" "$B/share/cloud-sdk/lib"; echo x > "$B/share/cloud-sdk/lib/a"
as / "$B/bin/git" -c watch.all=1 fetch
# The same repo, named as an argument.
N=$fake/named; repo "$N"; mkdir -p "$N/share/sdk" "$N/etc"; echo x > "$N/share/sdk/a"
as / /usr/bin/tool --config "$N/etc/conf"
# A dev tool run from a project's own install, started elsewhere.
P=$fake/proj; repo "$P"; mkdir -p "$P/node_modules/esbuild/bin" "$P/.next"; echo x > "$P/.next/a"
as / "$P/node_modules/esbuild/bin/esbuild" --service
# The binary sits inside the folder to delete.
I=$fake/inside; repo "$I"; mkdir -p "$I/tools/bin"
as / "$I/tools/bin/server" --port 1
# Two processes, one harmless and one that names the repo: the second still holds.
T=$fake/two; repo "$T"; mkdir -p "$T/bin" "$T/share/x"
as / "$T/bin/git" status; as / "$T/bin/git" -C "$T/share"
# A path with spaces and brackets in the binary.
S="$fake/my [brew] x"; repo "$S"; mkdir -p "$S/bin" "$S/share/y"
as / "$S/bin/git" fetch
mkdir -p "$fake/plain/cache"; echo x > "$fake/plain/cache/a"
sleep 1

run "$B/share/cloud-sdk"
case "$out" in "ok "*) s=ok;; *) s=bad;; esac; check "NOT held: a tool only run from the repo's bin folder" $s
run "$S/share/y"
case "$out" in "ok "*) s=ok;; *) s=bad;; esac; check "NOT held: same, with spaces and brackets in the path" $s
run "$fake/plain/cache"
case "$out" in "ok "*) s=ok;; *) s=bad;; esac; check "NOT held: a folder nothing uses" $s
run "$N/share/sdk"
case "$out" in "HELD "*"names "*) s=ok;; *) s=bad;; esac; check "held: an argument names the repo" $s
run "$P/.next"
case "$out" in "HELD "*"names "*) s=ok;; *) s=bad;; esac; check "held: a dev tool from the project's own node_modules" $s
run "$I/tools"
case "$out" in "HELD "*) s=ok;; *) s=bad;; esac; check "held: the running binary sits inside the folder" $s
run "$T/share/x"
case "$out" in "HELD "*) s=ok;; *) s=bad;; esac; check "held: one of two processes names the repo" $s
run --rm "$fake/plain/cache" "$P/.next"
[ ! -e "$fake/plain/cache" ] && [ -e "$P/.next/a" ] && s=ok || s=bad; check "--rm deletes the free one and keeps the held one" $s

# The whole disk and main folders. --rm only ever gets paths inside $fake here, which is also HOME;
# the real / is asked about without --rm.
mkdir -p "$fake/Library/Application Support/app" "$fake/Documents/work" "$fake/free/one"; echo x > "$fake/Documents/work/a"; echo x > "$fake/free/one/a"
ln -s "$fake" "$fake/free/way"
for bad in "$fake" "$fake/" '~' '~/' "$fake/Documents" "$fake/Library" "$fake/Library/Application Support" "$fake/free/.." "$fake/free/way/Documents"; do
  run --rm "$fake/free/one" "$bad"
  [ "$st" = 2 ] && [ -e "$fake/free/one/a" ] && [ -e "$fake/Documents/work/a" ] && case "$out" in *REFUSED*) true;; *) false;; esac && s=ok || s=bad
  check "lock: ${bad/"$fake"/<home>} refuses the whole run" $s
done
if [ -e "$fake/library" ]; then
  run --rm "$fake/library"; [ "$st" = 2 ] && [ -e "$fake/Library" ] && s=ok || s=bad; check "lock: letter case doesn't get round it" $s
fi
n=0; want=0
for bad in / // /. /Users /System /Library /Applications /Volumes /private /usr /etc /tmp /usr/bin /tmp/.. /Users/someone /Volumes/Stick "$HOME" "$(dirname "$HOME")" "$(dirname "$fake")" '' ' ' node_modules ../x -rm; do
  run "$bad"; want=$((want + 1)); case "$st:$out" in 2:*REFUSED*) n=$((n + 1));; *) echo "       let through: '$bad'";; esac
done
[ "$n" = "$want" ] && s=ok || s=bad; check "lock: every way to write the real disk and its main folders" $s
run C : '\' U s e r s; case "$st:$out" in 2:*"REFUSED 'C'"*) s=ok;; *) s=bad;; esac; check "lock: a path that came apart into letters" $s
for v in /System/Volumes/VM /System/Volumes/Preboot /dev/shm; do
  [ -d "$v" ] && { run "$v"; case "$st:$out" in 2:*"a whole volume"*) s=ok;; *) s=bad;; esac; check "lock: a mounted volume ($v)" $s; break; }
done
run --rm "$fake/free/one"; [ "$st" = 0 ] && [ ! -e "$fake/free/one" ] && [ -e "$fake/Documents/work/a" ] && s=ok || s=bad; check "lock: an ordinary folder still goes" $s

[ "$fail" -eq 0 ] && echo "all passed" || echo "failures"
exit "$fail"
