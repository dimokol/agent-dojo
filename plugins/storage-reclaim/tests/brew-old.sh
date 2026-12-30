#!/usr/bin/env bash
# brew-old.sh: which old versions it lists, and when it must NOT run brew cleanup. A stand-in brew; a few seconds.
set -u
here=$(cd "$(dirname "$0")" && pwd)
script="${BREW_OLD:-$here/../skills/storage-reclaim/scripts/brew-old.sh}"
fail=0
check() { if [ "$2" = ok ]; then echo "ok   $1"; else echo "FAIL $1"; echo "       ${out:-}"; fail=1; fi; }
fake=$(mktemp -d) || exit 1
: "${fake:?mktemp failed}"
fake=$(cd "$fake" && pwd -P)
pids=()
trap 'kill "${pids[@]}" 2>/dev/null; rm -rf "${fake:?}"' EXIT
K=$fake/brew/Cellar; mkdir -p "$fake/bin" "$fake/nolsof" "$K/db/1.0/bin" "$K/db/1.0.1/bin" "$K/my tool/2.0"
cat > "$fake/bin/brew" <<EOF
#!/bin/sh
if [ "\$*" = cleanup ]; then echo ran >> "$fake/ran"; exit 0; fi
[ "\$*" = "cleanup -n" ] || exit 1
[ -e "$fake/none" ] && exit 0
echo "Warning: Skipping other: most recent version 3 not installed"
echo "Would remove: $K/db/1.0 (1,234 files, 1.5GB)"
echo "Would remove: $K/my tool/2.0 (12 files, 250.5MB)"
echo "Would remove: $K/small/1 (3 files, 12KB)"
echo "Would remove: $fake/Library/Caches/Homebrew/db--1.0.tar.gz (900MB)"
echo "==> This operation would free approximately 2.7GB of disk space."
EOF
printf '#!/bin/sh\nexit 1\n' > "$fake/nolsof/lsof"; chmod +x "$fake/bin/brew" "$fake/nolsof/lsof"
path=$fake/bin:$PATH
run() { HOME="$fake" PATH="$path" zsh "$script" "$@" 2>&1; }

out=$(run --list)
want=$(printf '1500000000\t%s\n250500000\t%s\n12000\t%s' "$K/db/1.0" "$K/my tool/2.0" "$K/small/1")
[ "$out" = "$want" ] && s=ok || s=bad; check "--list: each old version with its size, NOT the download cache" $s
[ ! -e "$fake/ran" ] && s=ok || s=bad; check "--list never cleans up" $s

# The current version 1.0.1 runs: its path starts like the old one's.
(exec -a "$K/db/1.0.1/bin/db" sleep 60) & pids+=($!); disown $!
sleep 0.3
out=$(run --apply); st=$?
[ $st -eq 0 ] && [ -e "$fake/ran" ] && s=ok || s=bad; check "NOT held: only the current version runs" $s
rm -f "$fake/ran"
out=$(path="$fake/nolsof:$path" && run --apply); st=$?
[ $st -eq 1 ] && [ ! -e "$fake/ran" ] && s=ok || s=bad; check "nothing removed when lsof prints nothing" $s
# A file open in one old version, found by lsof alone.
(cd "$K/my tool/2.0" && : > f && exec sleep 60 < f) & pids+=($!); disown $!
sleep 0.3
out=$(run --apply); st=$?
[ $st -eq 1 ] && [ ! -e "$fake/ran" ] && s=ok || s=bad; check "held: a process has a file open in an old version" $s
# The other one runs, found by its command line.
(exec -a "$K/db/1.0/bin/db" sleep 60) & pids+=($!); disown $!
sleep 0.3
out=$(run --apply); st=$?
[ $st -eq 1 ] && [ ! -e "$fake/ran" ] && s=ok || s=bad; check "held: an old version still runs" $s
case "$out" in "HELD   $K/db/1.0  "*) s=ok;; *) s=bad;; esac; check "held: it names the version" $s
: > "$fake/none"; out=$(run --apply); st=$?
[ $st -eq 0 ] && [ ! -e "$fake/ran" ] && s=ok || s=bad; check "nothing left: no clean-up run" $s
out=$(run); [ $? -eq 2 ] && s=ok || s=bad; check "no option stops with usage" $s

[ "$fail" -eq 0 ] && echo "all passed" || echo "failures"
exit "$fail"
