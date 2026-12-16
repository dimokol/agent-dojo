#!/bin/sh
# Runs on every prompt, so Node starts only when there is something to say: unread mail for this
# session, a failed Claude version check, or a prompt that reads "go <name>" or "stop <name>".
# read -n stops at 4 KB, so a long prompt costs nothing; a shell without it skips the go check.
state=${AGENT_CHAT_STATE_ROOT:-$HOME/.local/state/agent-chat}
line=
IFS= read -r -n 4096 line 2>/dev/null
said=${line#*'"prompt":"'}
[ "$said" = "$line" ] && said=
said=${said#"${said%%[! ]*}"}
case $said in
  [Gg][Oo]' '* | [Ss][Tt][Oo][Pp]' '*)
    line=$line$(cat)
    out=$(printf '%s' "$line" | node "${0%/*}/../server/go-cli.mjs" prompt 2>/dev/null) || {
      # It could not run. "stop some-lane" must not reach the model as if it had worked.
      out= name=${said#* }
      name=${name%%'"'*}
      name=${name#"${name%%[! ]*}"}
      case $name in
        *' standing'*) bad=1 ;;
        *' '[!\ ]*) bad= ;;
        *) bad=1 ;;
      esac
      [ -z "$bad" ] || out='{"decision":"block","reason":"agent-chat: this could not be checked, so nothing was approved or stopped. A go you gave may still be running; close that session to be sure. If this was an ordinary prompt, add a few words and send it again."}'
    }
    [ -z "$out" ] || { printf '%s' "$out"; exit 0; }
    ;;
esac
# Gates are session-<id>.<project>.gate, or session-<id>.gate from an older server; any will do.
set -- "$state/notices/session-${CLAUDE_CODE_SESSION_ID:-none}"*.gate
[ -f "$1" ] || [ -f "$state/verification/attention" ] || exit 0
command -v node >/dev/null 2>&1 || exit 0
{ printf '%s' "$line"; cat; } | node "${0%/*}/../server/claude-session-hook.mjs" --flags 2>/dev/null || exit 0
