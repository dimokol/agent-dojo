#!/usr/bin/env python3
"""Find git repos that hold the same objects in several packs, and repack them without losing any.

  repack.py --find [--min MB] < REPOS   one line per repo: wasted bytes, packs, path (read-only)
  repack.py REPO...                     repack, and compare the object list before and after

Why: one repo held the same 828 MB twice. The repack writes one pack and keeps
unreachable objects too (-a -d -k). The old packs stay hardlinked in .git/repack-undo until the
lists match; if an object is missing afterwards, they go back.
Skipped: repos that borrow objects from another one (alternates), partial clones, and repos where
another git command is writing. Exit 1 when a repo was skipped or failed.
"""
import argparse
import collections
import glob
import os
import shutil
import subprocess
import sys
import time


def git(repo, *a):
    return subprocess.run(['git', '-C', repo, *a], capture_output=True)


def packdir(repo):
    out = git(repo, 'rev-parse', '--git-common-dir').stdout.decode(errors='surrogateescape').rstrip('\n')
    return os.path.join(repo, out, 'objects', 'pack') if out else None


def packs_in(d):
    return glob.glob(os.path.join(glob.escape(d), '*.pack'))


def odd(d):
    """Why a repack could change more than duplicates, or None."""
    if os.path.exists(os.path.join(d, '../info/alternates')):
        return 'it borrows objects from another repo'
    if glob.glob(os.path.join(glob.escape(d), '*.promisor')):
        return 'it is a partial clone'
    return None


def wasted(d):
    """(bytes held by second and later copies of an object, number of packs)."""
    seen, waste = set(), 0
    packs = sorted(packs_in(d), key=os.path.getsize, reverse=True)
    for p in packs:
        try:
            with open(p[:-5] + '.idx', 'rb') as h:
                rows = subprocess.run(['git', 'show-index'], stdin=h, capture_output=True).stdout.split(b'\n')
        except OSError:
            continue
        objs = sorted((int(r[0]), r[1]) for r in (x.split() for x in rows) if len(r) >= 2)
        ends = [o for o, _ in objs[1:]] + [os.path.getsize(p) - 20]
        for (at, oid), end in zip(objs, ends):
            if oid in seen:
                waste += end - at
            else:
                seen.add(oid)
    return waste, len(packs)


def find(floor):
    for repo in sys.stdin.read().splitlines():
        d = packdir(repo)
        if not d or not os.path.isdir(d) or odd(d):
            continue
        # The waste can't exceed everything but the biggest pack.
        sizes = sorted(os.path.getsize(p) for p in packs_in(d))
        if len(sizes) < 2 or sum(sizes[:-1]) < floor:
            continue
        w, n = wasted(d)
        if w >= floor:
            print(f'{w}\t{n}\t{repo}')


def objects(repo):
    r = git(repo, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype) %(objectsize)')
    return None if r.returncode else set(r.stdout.splitlines())


def busy(gd, d):
    locks = [f for f in ('index.lock', 'gc.pid', 'shallow.lock', 'packed-refs.lock') if os.path.exists(os.path.join(gd, f))]
    tmp = glob.glob(os.path.join(glob.escape(d), 'tmp_pack_*'))
    return locks or [t for t in tmp if time.time() - os.path.getmtime(t) < 3600]


def repack(repo):
    d = packdir(repo)
    if not d or not os.path.isdir(d):
        return 'no packs there'
    why = odd(d)
    if why:
        return why
    gd = os.path.dirname(os.path.dirname(d))
    b = busy(gd, d)
    if b:
        return f'another git command is writing ({os.path.basename(b[0])})'
    size = sum(os.path.getsize(p) for p in packs_in(d))
    if shutil.disk_usage(d).free < size * 1.1 + 200_000_000:
        return f'the new pack needs up to {size / 1e9:.1f} GB free while it is written'
    undo = os.path.join(gd, 'repack-undo')
    if os.path.exists(undo):
        return f'{undo} is left from an earlier run; look at it first'
    before = objects(repo)
    if not before:
        return 'its objects can\'t be listed; it may be damaged'
    os.mkdir(undo)
    old = [f for f in os.listdir(d) if f.startswith('pack-')]
    for f in old:
        os.link(os.path.join(d, f), os.path.join(undo, f))
    r = git(repo, 'repack', '-a', '-d', '-k', '-q')
    # Commits made meanwhile only add objects.
    missing = before - (objects(repo) or set())
    if r.returncode or missing:
        for f in old:
            if not os.path.exists(os.path.join(d, f)):
                os.link(os.path.join(undo, f), os.path.join(d, f))
        note = r.stderr.decode(errors='replace').strip()[:200] or f'{len(missing)} objects were missing'
        if before - (objects(repo) or set()):
            return f'FAILED, the old packs are in {undo}: {note}'
        shutil.rmtree(undo)
        return f'undone, all objects kept: {note}'
    shutil.rmtree(undo)
    now = sum(os.path.getsize(p) for p in packs_in(d))
    print(f'repacked {repo}: {size / 1e9:.2f} -> {now / 1e9:.2f} GB, all {len(before)} objects kept')
    return None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--find', action='store_true')
    ap.add_argument('--min', type=float, default=100, help='MB')
    ap.add_argument('repos', nargs='*')
    a = ap.parse_args()
    if a.find:
        find(a.min * 1e6)
        return 0
    if not a.repos:
        ap.error('name a repo, or use --find')
    bad = 0
    for repo in a.repos:
        why = repack(os.path.expanduser(repo))
        if why:
            print(f'skipped {repo}: {why}')
            bad = 1
    return bad


if __name__ == '__main__':
    sys.exit(main())
