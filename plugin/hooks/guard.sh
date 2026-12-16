#!/bin/sh
# peerlink's guard, first step, in plain shell (Claude Code runs it before every tool call).
# Node starts only when this turn may carry a peer's or a webhook's message (the taint file of this
# Claude Code process exists), or when the tool touches peerlink's inbox of received files. In every
# other turn the tool call is allowed here, in a few milliseconds, with no Node process.
here=$(dirname "$0")
node_bin() {
  # The Node.js that peerlink's setup chose (the plugin's .mcp.json names it); else node on PATH.
  n=$(sed -n 's/.*"command": *"\([^"]*\)".*/\1/p' "$here/../.mcp.json" 2>/dev/null | head -n 1)
  if [ -n "$n" ] && [ -x "$n" ]; then printf '%s' "$n"; else printf 'node'; fi
}
# No Claude Code process id: the taint file cannot be named, so the full guard decides (as before).
if [ -z "${CLAUDE_PID:-}" ]; then exec "$(node_bin)" "$here/guard.mjs" "$@"; fi
run=${PEERLINK_HOME:-$HOME/.peerlink}/run
if [ -e "$run/taint-$CLAUDE_PID.json" ]; then exec "$(node_bin)" "$here/guard.mjs" "$@"; fi
# A peer task waits for its subagent or runs in one: the full guard decides (each task has its own state).
for f in "$run"/task-"$CLAUDE_PID"-*.json; do
  if [ -e "$f" ]; then exec "$(node_bin)" "$here/guard.mjs" "$@"; fi
  break
done
# All of the input: `head -c` on a pipe can read past its count and drop the rest.
input=$(cat)
case "$input" in
  *inbox*) printf '%s' "$input" | exec "$(node_bin)" "$here/guard.mjs" "$@" ;;
esac
exit 0
