#!/usr/bin/env bash
# chat-images.py: which images go, and which chats and lines must NOT change. Fake HOME, a few seconds.
set -u
here=$(cd "$(dirname "$0")" && pwd)
script="${CHAT_IMAGES:-$here/../skills/storage-reclaim/scripts/chat-images.py}"
fail=0
check() { if [ "$2" = ok ]; then echo "ok   $1"; else echo "FAIL $1"; fail=1; fi; }
fake=$(mktemp -d) || exit 1
: "${fake:?mktemp failed}"
fake=$(cd "$fake" && pwd -P)
pids=()
trap 'kill "${pids[@]}" 2>/dev/null; rm -rf "${fake:?}"' EXIT
mkdir -p "$fake/bin" "$fake/.claude-x/sessions" "$fake/shared/projects/-a" "$fake/.claude-y"
ln -s "$fake/shared/projects" "$fake/.claude-x/projects"; ln -s "$fake/shared/projects" "$fake/.claude-y/projects"
sleep 120 & pids+=($!); disown $!
echo "{\"pid\": ${pids[0]}, \"sessionId\": \"live-1\"}" > "$fake/.claude-x/sessions/1.json"
echo '{"pid": 999999, "sessionId": "dead-1"}' > "$fake/.claude-x/sessions/2.json"

cat > "$fake/make.py" <<'E'
import datetime, json, os, sys
P = sys.argv[1] + '/shared/projects/-a/'
now = datetime.datetime.now(datetime.timezone.utc)
t = lambda d: (now - datetime.timedelta(days=d)).strftime('%Y-%m-%dT%H:%M:%S.123Z')
img = lambda c: {'type': 'image', 'source': {'type': 'base64', 'media_type': 'image/png', 'data': c * 5000}}
pdf = {'type': 'document', 'source': {'type': 'base64', 'media_type': 'application/pdf', 'data': 'P' * 5000}}
line = lambda d, *c, **k: json.dumps({'uuid': 'u', **({'timestamp': t(d)} if d is not None else {}), 'message': {'content': list(c)}, **k}, separators=(',', ':'))
txt = {'type': 'text', 'text': 'καλημέρα "base64" ' + 'x' * 3000}
def put(name, *lines, end='\n', age=3):
    os.makedirs(os.path.dirname(P + name) or '.', exist_ok=True)
    open(P + name, 'w').write('\n'.join(lines) + end)
    m = (now - datetime.timedelta(days=age)).timestamp(); os.utime(P + name, (m, m))
put('old.jsonl', line(20, txt), line(19, img('A'), txt), line(None, img('B')), line(18, pdf),
    line(17, txt, toolUseResult={'file': {'base64': 'C' * 5000, 'type': 'image/png'}}), '{broken "base64" ' + 'z' * 3000,
    line(16, {'type': 'image', 'source': {'type': 'base64', 'data': 'small'}}), line(2, img('Y')), end='')
put('young.jsonl', line(6, img('Y')), line(1, img('Y')))
put('sub/live-1/subagents/a.jsonl', line(20, img('L')))
put('live-1.jsonl', line(20, img('L')))
put('dead-1.jsonl', line(20, img('D')))
put('justnow.jsonl', line(20, img('J')), age=0)
put('open.jsonl', line(20, img('O')))
put('touched.jsonl', line(20, img('T')), age=1)
put('undated.jsonl', line(None, img('U')))
put('../-kept/a.jsonl', line(20, img('K')))
put('../-globbed [x]/a.jsonl', line(20, img('G')))
put('nested.jsonl', json.dumps({'timestamp': t(1), 'message': {'content': []}, 'snapshot': {'timestamp': t(30)}}), line(None, img('N')))
E
python3 -I "$fake/make.py" "$fake"
A=$fake/shared/projects/-a
tail -f "$A/open.jsonl" >/dev/null & pids+=($!); disown $!
sleep 0.5
run() { env -u XDG_STATE_HOME -u XDG_CONFIG_HOME -u CLAUDE_CONFIG_DIR HOME="$fake" python3 -I "$script" --days 7 --jobs 2 "$@" 2>&1; }
sums() { (cd "$fake/shared" && find . -type f -exec cksum {} + | LC_ALL=C sort); }
cp -Rp "$A" "$fake/orig"
# never-touch.txt: one chat folder through the profile's symlink, one by a glob with brackets in it.
mkdir -p "$fake/.config/storage-reclaim"
printf '# a comment\n~/.claude-x/projects/-kept/\tthe user said keep\n~/.claude-y/projects/-glob* [x]\tglob\n' > "$fake/.config/storage-reclaim/never-touch.txt"

b=$(sums); kept=$(cat "$A/../-kept/a.jsonl" "$A/../-globbed [x]/a.jsonl" | cksum)
out=$(env -u XDG_STATE_HOME HOME="$fake" python3 -I "$script" --apply 2>&1); st=$?
[ $st -eq 2 ] && [ "$b" = "$(sums)" ] && s=ok || s=bad; check "NOT changed: --apply without --days stops with usage" $s
out=$(run); st=$?
[ $st -eq 0 ] && [ "$b" = "$(sums)" ] && s=ok || s=bad; check "NOT changed: a report-only run writes nothing to the chats" $s
case "$out" in *"would remove"*"(6 older than 7 d in 3 chats)"*) s=ok;; *) s=bad; echo "$out";; esac; check "the report counts 6 old images in 3 chats" $s
out=$(run --apply); st=$?
case "$out" in *"removed"*"(6 older than 7 d in 3 chats)"*) s=ok;; *) s=bad; echo "$out";; esac; [ $st -eq 0 ] || s=bad
check "--apply removes the same 6" $s
[ "$kept" = "$(cat "$A/../-kept/a.jsonl" "$A/../-globbed [x]/a.jsonl" | cksum)" ] && s=ok || s=bad; check "NOT changed: chats never-touch.txt lists, through a symlink and by glob" $s

cat > "$fake/verify.py" <<'E'
import json, os, sys
new, old = sys.argv[1] + '/shared/projects/-a/', sys.argv[1] + '/orig/'
a, b = open(old + 'old.jsonl', 'rb').read().split(b'\n'), open(new + 'old.jsonl', 'rb').read().split(b'\n')
def ck(name, ok): print(('ok   ' if ok else 'FAIL ') + name)
ck('old chat: every line is still there, no newline added', len(a) == len(b))
ck('NOT changed: text, a broken line, a tiny icon and an image from 2 days ago', all(a[i] == b[i] for i in (0, 5, 6, 7)))
j = [json.loads(x) if x[:1] == b'{' and b'broken' not in x[:9] else None for x in b]
ck('old image became a note, its text neighbour stayed', j[1]['message']['content'][0]['text'].startswith('[screenshot') and j[1]['message']['content'][1] == json.loads(a[1])['message']['content'][1])
ck('an undated line takes the time of the line before', j[2]['message']['content'][0]['type'] == 'text')
ck('old PDF became a note', j[3]['message']['content'][0]['text'].startswith('[PDF'))
ck('old tool result image is emptied, its type kept', j[4]['toolUseResult']['file'] == {'base64': '', 'type': 'image/png'})
s, t = os.stat(old + 'old.jsonl'), os.stat(new + 'old.jsonl')
ck('file date and mode stay', int(s.st_mtime) == int(t.st_mtime) and s.st_mode == t.st_mode)
same = lambda f: open(old + f, 'rb').read() == open(new + f, 'rb').read()
for f, why in (('young.jsonl', 'a chat under a week old'), ('live-1.jsonl', 'a running session'), ('sub/live-1/subagents/a.jsonl', 'a running session\'s subagent'),
               ('justnow.jsonl', 'a chat written minutes ago'), ('open.jsonl', 'a chat a process has open'), ('undated.jsonl', 'an image with no date anywhere'),
               ('nested.jsonl', 'a young chat whose snapshot holds an old date')):
    ck('NOT changed: ' + why, same(f))
ck('an ended session is cleaned', not same('dead-1.jsonl'))
ck('a file another tool touched is judged by its lines', not same('touched.jsonl'))
ck('no temp files left', not [f for r, _, fs in os.walk(new) for f in fs if f.startswith('.strip-')])
E
v=$(python3 -I "$fake/verify.py" "$fake"); echo "$v"; case "$v" in *FAIL*|'') fail=1;; esac

b=$(sums); out=$(run --apply)
case "$out" in *"removed 0.00 GB (0 older"*) s=ok;; *) s=bad;; esac; [ "$b" = "$(sums)" ] || s=bad; check "a second run finds nothing left" $s
grep -q 'images  .*/old.jsonl' "$fake/.local/state/storage-reclaim/chat-images.log" && s=ok || s=bad; check "the log names each changed chat" $s

# Can't tell what runs: stop. claude runs, but no session file names a live chat.
cp -p "$fake/orig/dead-1.jsonl" "$A/dead-1.jsonl"; rm "$fake/.claude-x/sessions/1.json"
(exec -a claude sleep 60) & pids+=($!); disown $!; sleep 0.3
b=$(sums); out=$(run --apply); st=$?
[ $st -eq 3 ] && [ "$b" = "$(sums)" ] && s=ok || s=bad; check "NOT changed: claude runs and no session file says which chat" $s
printf '#!/bin/sh\nexit 1\n' > "$fake/bin/lsof"; chmod +x "$fake/bin/lsof"
echo "{\"pid\": ${pids[0]}, \"sessionId\": \"live-1\"}" > "$fake/.claude-x/sessions/1.json"
out=$(PATH="$fake/bin:$PATH" run --apply); st=$?
[ $st -eq 3 ] && [ "$b" = "$(sums)" ] && s=ok || s=bad; check "NOT changed: lsof fails" $s

# A config folder outside ~/.claude* counts too, and without never-touch.txt the two kept chats are due.
rm "$fake/bin/lsof" "$fake/.config/storage-reclaim/never-touch.txt"
mkdir -p "$fake/elsewhere/projects/-a"; cp -p "$fake/orig/touched.jsonl" "$fake/elsewhere/projects/-a/t.jsonl"
out=$(env -u XDG_STATE_HOME -u XDG_CONFIG_HOME CLAUDE_CONFIG_DIR="$fake/elsewhere" HOME="$fake" python3 -I "$script" --days 7 2>&1)
case "$out" in *"(4 older than 7 d in 4 chats)"*) s=ok;; *) s=bad; echo "$out";; esac; check "\$CLAUDE_CONFIG_DIR's chats count too" $s

[ "$fail" -eq 0 ] && echo "all passed" || echo "failures"
exit "$fail"
