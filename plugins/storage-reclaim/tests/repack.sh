#!/usr/bin/env bash
# repack.py: finds a repo that holds its objects twice, and keeps every object. A few seconds.
set -u
here=$(cd "$(dirname "$0")" && pwd)
script="${REPACK:-$here/../skills/storage-reclaim/scripts/repack.py}"
fail=0
check() { if [ "$2" = ok ]; then echo "ok   $1"; else echo "FAIL $1"; echo "       ${out:-}"; fail=1; fi; }
fake=$(mktemp -d) || exit 1
: "${fake:?mktemp failed}"
fake=$(cd "$fake" && pwd -P)
trap 'rm -rf "${fake:?}"' EXIT
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
make() {  # make DIR: two commits, 3 MB of random content, one pack
  mkdir -p "$1"; git -C "$1" -c init.defaultBranch=main init -q
  for n in 1 2 3; do dd if=/dev/urandom of="$1/f$n" bs=1048576 count=1 2>/dev/null; done
  git -C "$1" add . && git -C "$1" commit -qm one && git -C "$1" repack -a -d -q
}
twice() {  # twice DIR: a second pack holding the same objects plus one more
  echo more > "$1/more"; git -C "$1" add more; git -C "$1" commit -qm two
  git -C "$1" cat-file --batch-all-objects --batch-check='%(objectname)' | git -C "$1" pack-objects -q "$1/.git/objects/pack/pack" >/dev/null
}
packs() { find "$1/.git/objects/pack" -name '*.pack' | wc -l | tr -d ' '; }
list() { git -C "$1" cat-file --batch-all-objects --batch-check | LC_ALL=C sort; }

make "$fake/dup"; twice "$fake/dup"
# An object nothing points to must survive too.
lost=$(echo unreachable | git -C "$fake/dup" hash-object -w --stdin)
make "$fake/clean"
make "$fake/two-packs"; dd if=/dev/urandom of="$fake/two-packs/g" bs=1048576 count=2 2>/dev/null
git -C "$fake/two-packs" add g; git -C "$fake/two-packs" commit -qm two; git -C "$fake/two-packs" repack -d -q
make "$fake/locked"; twice "$fake/locked"; : > "$fake/locked/.git/gc.pid"
make "$fake/base"; git clone -q --shared "$fake/base" "$fake/borrows"

out=$(printf '%s\n' "$fake/dup" "$fake/clean" "$fake/two-packs" "$fake/borrows" | python3 -I "$script" --find --min 1)
case "$out" in *"	2	$fake/dup") s=ok;; *) s=bad;; esac; [ "$(printf '%s\n' "$out" | wc -l | tr -d ' ')" = 1 ] || s=bad
check "--find lists only the repo with duplicates (NOT two packs with different objects)" $s
w=${out%%	*}; [ "$w" -gt 3000000 ] && [ "$w" -lt 3300000 ] && s=ok || s=bad; check "--find measures the 3 MB held twice" $s

b=$(list "$fake/dup"); out=$(python3 -I "$script" "$fake/dup"); st=$?
[ $st -eq 0 ] && [ "$(packs "$fake/dup")" = 1 ] && s=ok || s=bad; check "repack leaves one pack" $s
[ "$b" = "$(list "$fake/dup")" ] && git -C "$fake/dup" cat-file -e "$lost" && s=ok || s=bad; check "every object is kept, unreachable ones too" $s
[ ! -e "$fake/dup/.git/repack-undo" ] && git -C "$fake/dup" fsck --full >/dev/null 2>&1 && s=ok || s=bad; check "the repo is sound and no copy is left behind" $s
out=$(python3 -I "$script" "$fake/locked"); st=$?
[ $st -eq 1 ] && [ "$(packs "$fake/locked")" = 2 ] && s=ok || s=bad; check "NOT touched: a repo another git command is writing to" $s
out=$(python3 -I "$script" "$fake/borrows"); st=$?
[ $st -eq 1 ] && case "$out" in *borrows*) true;; *) false;; esac && s=ok || s=bad; check "NOT touched: a repo that borrows objects" $s

# A repack that loses the old packs without writing a new one: they come back.
make "$fake/bad"; twice "$fake/bad"; b=$(list "$fake/bad"); real=$(command -v git); mkdir -p "$fake/bin"
cat > "$fake/bin/git" <<E
#!/bin/sh
case "\$*" in *" repack "*) rm -f "$fake/bad/.git/objects/pack/"pack-*; exit 0;; esac
exec "$real" "\$@"
E
chmod +x "$fake/bin/git"
out=$(PATH="$fake/bin:$PATH" python3 -I "$script" "$fake/bad"); st=$?
[ $st -eq 1 ] && [ "$b" = "$(list "$fake/bad")" ] && s=ok || s=bad; check "a repack that loses objects is undone" $s

[ "$fail" -eq 0 ] && echo "all passed" || echo "failures"
exit "$fail"
