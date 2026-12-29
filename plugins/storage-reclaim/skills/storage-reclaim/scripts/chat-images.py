#!/usr/bin/env python3
"""Replace old screenshots, images and PDFs in Claude Code chats with a short text note.

  chat-images.py --days N            report only: what is older than N days, what is younger
  chat-images.py --days N --apply    replace the old ones, and log each chat it changed
  --tsv prints old bytes, chats and younger bytes for scan.sh.
  Options: --root DIR (default: every ~/.claude*/projects, and $CLAUDE_CONFIG_DIR's), --jobs N (default 4)

This can't be undone, so --days has no default and scan.sh runs it only when chat_image_days is set.

Why: one Mac's chat history held 22 GB and grew about 2.5 GB a day, mostly base64 screenshots.
Every line, all text and the file dates stay; a chat treated this way still resumes.

Age comes from each line's own timestamp, since other tools touch file dates. A line without one
takes the time of the line before it. Left alone: the chats of running sessions, files a process
has open, files written in the last 30 minutes, any file that changes while it is being read, and
anything never-touch.txt lists (~/.config/storage-reclaim). If claude runs and no session file says
which chat is its own, or lsof prints nothing, it changes nothing and exits 3.

State (~/.local/state/storage-reclaim/chat-images.json) remembers each file's size, date and oldest
image, so the next run reads only what changed or came of age.
Log: ~/.local/state/storage-reclaim/chat-images.log
"""
import argparse
import collections
import datetime
import fcntl
import fnmatch
import glob
import json
import multiprocessing
import os
import shutil
import subprocess
import sys
import tempfile
import time

MIN = 2000          # shorter payloads are icons; not worth a rewrite
QUIET = 30 * 60     # seconds since the last write
SPARE = 500_000_000  # free space to leave while a rewritten copy sits next to the original
HOME = os.path.expanduser('~')
STATE = os.path.join(os.environ.get('XDG_STATE_HOME') or os.path.join(HOME, '.local/state'), 'storage-reclaim')
CONF = os.path.join(os.environ.get('XDG_CONFIG_HOME') or os.path.join(HOME, '.config'), 'storage-reclaim')
NOTE = {'image': '[screenshot or image removed to save disk space]', 'document': '[PDF removed to save disk space]'}


def iso(t):
    return t.astimezone(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S')


def stamp(d):
    """The line's own time as a sortable UTC string, or None."""
    t = d.get('timestamp') if isinstance(d, dict) else None
    if isinstance(t, str):
        try:
            return iso(datetime.datetime.fromisoformat(t.replace('Z', '+00:00')))
        except ValueError:
            return None
    return None


def strip(o, st):
    """o with its payloads replaced; st counts how many and how many bytes."""
    if isinstance(o, dict):
        s = o.get('source')
        if o.get('type') in NOTE and isinstance(s, dict) and isinstance(s.get('data'), str) and len(s['data']) >= MIN:
            st['n'] += 1
            st['b'] += len(s['data'])
            return {'type': 'text', 'text': NOTE[o['type']]}
        if isinstance(o.get('base64'), str) and len(o['base64']) >= MIN:
            st['n'] += 1
            st['b'] += len(o['base64'])
            o = dict(o, base64='')
        return {k: strip(v, st) for k, v in o.items()}
    if isinstance(o, list):
        return [strip(v, st) for v in o]
    return o


def one(job):
    """Read one chat; with apply, rewrite it. Returns (path, counts, state entry or None)."""
    p, cut, apply = job
    st, tmp = collections.Counter(), None
    try:
        s0 = os.stat(p)
        if apply and shutil.disk_usage(os.path.dirname(p)).free < s0.st_size + SPARE:
            return p, {'nospace': 1}, None
        since = []      # lines since the last known time that may carry one, parsed only when needed
        last = oldest = None
        lines, edits = 0, {}
        with open(p, 'rb') as h:
            for i, raw in enumerate(h):
                lines += 1
                if len(raw) <= MIN or b'"base64"' not in raw:
                    if b'"timestamp"' in raw:
                        since.append(raw)
                        if len(since) > 50:
                            for r in since:
                                last = parse_time(r) or last
                            since = []
                    continue
                for r in since:
                    last = parse_time(r) or last
                since = []
                try:
                    d = json.loads(raw)
                except ValueError:
                    continue
                last = stamp(d) or last
                got = collections.Counter()
                e = strip(d, got)
                if not got['n']:
                    continue
                if last and last < cut:
                    st.update(got)
                    if apply:
                        end = b'\n' if raw.endswith(b'\n') else b''
                        edits[i] = json.dumps(e, ensure_ascii=False, separators=(',', ':')).encode('utf-8', 'surrogatepass') + end
                else:
                    st['young'] += got['b']
                    if last:
                        oldest = min(oldest or last, last)
        if not (apply and edits):
            # An undated image never ages, so it doesn't force a re-read.
            return p, dict(st), None if st['n'] else [s0.st_size, s0.st_mtime_ns, oldest, st['young']]
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(p), prefix='.strip-')
        wrote = 0
        with os.fdopen(fd, 'wb') as out, open(p, 'rb') as h:
            for i, raw in enumerate(h):
                out.write(edits.get(i, raw))
                wrote += 1
            out.flush()
            os.fsync(out.fileno())
        os.chmod(tmp, s0.st_mode & 0o777)
        os.utime(tmp, ns=(s0.st_atime_ns, s0.st_mtime_ns))
        s1 = os.stat(p)
        if wrote != lines or (s1.st_size, s1.st_mtime_ns, s1.st_ino) != (s0.st_size, s0.st_mtime_ns, s0.st_ino):
            os.unlink(tmp)
            return p, {'changed': 1}, None
        os.replace(tmp, p)
        s2 = os.stat(p)
        return p, dict(st), [s2.st_size, s2.st_mtime_ns, oldest, st['young']]
    except OSError as e:
        if tmp and os.path.exists(tmp):
            os.unlink(tmp)
        return p, {'error': 1, 'why': str(e)}, None


def parse_time(raw):
    try:
        return stamp(json.loads(raw))
    except ValueError:
        return None


def homes(sub):
    """Every Claude config folder's SUB: ~/.claude*, and $CLAUDE_CONFIG_DIR when it sits elsewhere."""
    env = os.environ.get('CLAUDE_CONFIG_DIR')
    return glob.glob(os.path.join(HOME, '.claude*', sub)) + ([os.path.join(env, sub)] if env else [])


def never_touch():
    """A test for paths never-touch.txt covers. Like scan.sh, only * and ? are wildcards, and an
    entry counts as written and as a real path."""
    plain, globs = set(), set()
    try:
        with open(os.path.join(CONF, 'never-touch.txt'), errors='surrogateescape') as h:
            rows = h.read().splitlines()
    except FileNotFoundError:
        rows = []
    for row in rows:
        e = row.split('\t')[0]
        if not e or e.startswith('#'):
            continue
        e = (HOME + e[1:] if e.startswith('~') else e).rstrip('/')
        if '*' not in e and '?' not in e:
            plain |= {e, os.path.realpath(e)}
            continue
        cut = min(e.find(c) for c in '*?' if c in e)
        d = e[:cut].rpartition('/')[0]
        for g in {e, os.path.realpath(d) + e[len(d):] if d else e}:
            g = g.replace('[', '[[]')
            globs |= {g, g + '/*'}
    return lambda p: (any(p == e or p.startswith(e + '/') for e in plain)
                      or any(fnmatch.fnmatchcase(p, g) for g in globs))


def running():
    """(session ids of live Claude sessions, chat files some process has open). Exits when unsure."""
    live = set()
    for f in (f for d in homes('sessions') for f in glob.glob(os.path.join(glob.escape(d), '*.json'))):
        try:
            with open(f) as h:
                d = json.load(h)
            os.kill(int(d['pid']), 0)
            live.add(d['sessionId'])
        except (OSError, ValueError, KeyError, TypeError):
            pass
    ps = subprocess.run(['ps', '-axo', 'comm='], capture_output=True, text=True, errors='replace').stdout.splitlines()
    if len(ps) < 5:
        sys.exit(stop('the process list is empty'))
    if any(os.path.basename(c.strip()) == 'claude' for c in ps) and not live:
        sys.exit(stop('claude runs but no session file names its chat'))
    try:
        out = subprocess.run(['lsof', '-Fn'], capture_output=True, text=True, errors='replace').stdout
    except OSError:
        out = ''
    if not out:
        sys.exit(stop('lsof is missing or printed nothing'))
    return live, {n[1:] for n in out.splitlines() if n.startswith('n') and n.endswith('.jsonl')}


def stop(why):
    print(f'chat images: nothing changed, {why}, so running chats can\'t be told apart', file=sys.stderr)
    return 3


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--apply', action='store_true')
    ap.add_argument('--tsv', action='store_true')
    ap.add_argument('--days', type=int, required=True)
    ap.add_argument('--root', action='append')
    ap.add_argument('--jobs', type=int, default=4)
    a = ap.parse_args()
    if a.days < 1:
        ap.error('--days must be 1 or more')
    t0 = time.time()
    cut = iso(datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=a.days))
    roots = {os.path.realpath(r) for r in (a.root or homes('projects'))}
    os.makedirs(STATE, exist_ok=True)
    lock = open(os.path.join(STATE, 'chat-images.lock'), 'w')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print('chat images: another run is busy')
        return 0
    known, sf = {}, os.path.join(STATE, 'chat-images.json')
    try:
        with open(sf) as h:
            known = json.load(h)
    except (OSError, ValueError):
        pass
    live, busy = running()
    never = never_touch()
    jobs, tot, seen = [], collections.Counter(), {}
    for root in roots:
        for r, _, fs in os.walk(root):
            for f in fs:
                p = os.path.join(r, f)
                try:
                    s = os.stat(p)
                except OSError:
                    continue
                if a.apply and f.startswith('.strip-') and time.time() - s.st_ctime > 86400:
                    os.unlink(p)  # a copy of ours that a crash left behind
                    continue
                if not f.endswith('.jsonl') or never(p):
                    continue
                if any(i in p for i in live) or p in busy or time.time() - s.st_mtime < QUIET:
                    tot['skipped'] += 1
                    continue
                k = known.get(p)
                if k and k[:2] == [s.st_size, s.st_mtime_ns] and (k[2] is None or k[2] >= cut):
                    seen[p] = k
                    tot['young'] += k[3]
                    continue
                jobs.append((s.st_size, p))
    jobs.sort(reverse=True)
    log = []
    with multiprocessing.Pool(max(1, a.jobs)) as pool:
        for p, st, entry in pool.imap_unordered(one, [(p, cut, a.apply) for _, p in jobs]):
            if entry:
                seen[p] = entry
            for k in ('n', 'b', 'young', 'changed', 'nospace', 'error'):
                tot[k] += st.get(k, 0)
            if st.get('n'):
                tot['chats'] += 1
                log.append(f"  {st['b'] / 1e6:8.1f} MB  {st['n']:5} images  {p}")
            if st.get('error'):
                log.append(f"  error  {p}: {st.get('why')}")
    fd, tmp = tempfile.mkstemp(dir=STATE)
    with os.fdopen(fd, 'w') as h:
        json.dump(seen, h)
    os.replace(tmp, sf)
    did = 'removed' if a.apply else 'would remove'
    line = (f"chat images: {did} {tot['b'] / 1e9:.2f} GB ({tot['n']} older than {a.days} d in {tot['chats']} chats), "
            f"{tot['young'] / 1e9:.1f} GB younger, {tot['skipped']} running or recent chats skipped")
    for k, name in (('changed', 'changed meanwhile'), ('nospace', 'too big for the free space'), ('error', 'failed')):
        if tot[k]:
            line += f', {tot[k]} {name}'
    print(f"{tot['b']}\t{tot['chats']}\t{tot['young']}" if a.tsv else f'{line}, {time.time() - t0:.0f} s')
    if a.apply:
        lf = os.path.join(STATE, 'chat-images.log')
        old = []
        if os.path.exists(lf):
            with open(lf, errors='replace') as h:
                old = h.read().splitlines()[-3000:]
        with open(lf, 'w') as h:
            h.write('\n'.join(old + [f"{time.strftime('%Y-%m-%d %H:%M')}  {line}"] + sorted(log, reverse=True)) + '\n')
    return 1 if tot['error'] else 0


if __name__ == '__main__':
    sys.exit(main())
