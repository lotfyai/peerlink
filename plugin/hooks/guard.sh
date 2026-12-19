#!/bin/sh
# peerlink's guard, first step, in plain shell (Claude Code runs it before every tool call).
# Node starts only when this turn may carry a peer's or a webhook's message (the taint file of this
# Claude Code process exists), or when the tool touches peerlink's inbox of received files. In every other turn
# the tool call is allowed here, in a few milliseconds, with no Node process.
here=$(dirname "$0")
node_bin() {
  # The Node.js that peerlink's setup chose (the plugin's file "node" names it; before the keeper, the command in
  # .mcp.json did: that command is /bin/sh now); else node on PATH.
  n=$(head -n 1 "$here/../node" 2>/dev/null)
  [ -n "$n" ] || n=$(sed -n 's/.*"command": *"\([^"]*\)".*/\1/p' "$here/../.mcp.json" 2>/dev/null | head -n 1)
  if [ -n "$n" ] && [ -x "$n" ] && [ "${n##*/}" != sh ]; then printf '%s' "$n"; else printf 'node'; fi
}
# The full guard. Without Node.js it cannot run: in a guarded turn the tool call is blocked.
full() {
  n=$(node_bin)
  if command -v "$n" >/dev/null 2>&1; then exec "$n" "$here/guard.mjs" "$@"; fi
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"peerlink guard: this turn may handle a message from another person, and Node.js was not found, so the guard cannot check this tool call and it is blocked. The user can repair peerlink in a terminal: npx -y peerlink-cli setup"}}'
  exit 0
}
# No Claude Code process id: the taint file cannot be named, so the full guard decides (as before).
if [ -z "${CLAUDE_PID:-}" ]; then exec "$(node_bin)" "$here/guard.mjs" "$@"; fi
run=${PEERLINK_HOME:-$HOME/.peerlink}/run
if [ -e "$run/taint-$CLAUDE_PID.json" ]; then full "$@"; fi
# A subagent that a guarded turn started runs: the full guard decides (each of them has its own state).
# (task-*.json: a marker of a version that still had tasks. The full guard refuses the agents of that time.)
for f in "$run"/task-"$CLAUDE_PID"-*.json "$run"/sub-"$CLAUDE_PID"-*.json; do
  if [ -e "$f" ]; then full "$@"; fi
done
# All of the input: `head -c` on a pipe can read past its count and drop the rest.
# A write of the person's own turn goes to the guard too: it notes their own work folders (guard.mjs noteOwnWork).
input=$(cat)
case "$input" in
  # (__wait_task: the tool of a helper of an earlier version that still runs; its answer can hold another person's text.)
  *inbox* | *__wait_task\"* | *'"tool_name":"Write"'* | *'"tool_name": "Write"'* | *'"tool_name":"Edit"'* | *'"tool_name": "Edit"'* | *'"tool_name":"MultiEdit"'* | *'"tool_name": "MultiEdit"'* | *'"tool_name":"NotebookEdit"'* | *'"tool_name": "NotebookEdit"'*) printf '%s' "$input" | exec "$(node_bin)" "$here/guard.mjs" "$@" ;;
esac
exit 0
