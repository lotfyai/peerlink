#!/bin/sh
# peerlink's plugin monitor (plugin.json > experimental.monitors). Claude Code runs it for the whole
# session and turns every line it prints into an event that wakes the session. It prints only the short
# lines that this session's peerlink helper appends to one file ("peerlink: new message from Sara ..."),
# never message text. A plain tail (1-2 MB) instead of a Node process. No session id: the Node monitor.
here=$(dirname "$0")
id="${CLAUDE_CODE_SESSION_ID:-}"
case "$id" in
  "" | *[!A-Za-z0-9_-]*)
    n=$(head -n 1 "$here/../node" 2>/dev/null)
    [ -n "$n" ] || n=$(sed -n 's/.*"command": *"\([^"]*\)".*/\1/p' "$here/../.mcp.json" 2>/dev/null | head -n 1)
    { [ -n "$n" ] && [ -x "$n" ] && [ "${n##*/}" != sh ]; } || n=node
    exec "$n" "$here/monitor.mjs" ;;
esac
dir="${PEERLINK_HOME:-$HOME/.peerlink}/run"
mkdir -p "$dir" 2>/dev/null && chmod 700 "$dir" 2>/dev/null
f="$dir/monitor-$id.log"
: >> "$f" && chmod 600 "$f" 2>/dev/null
# The helper writes to this file only while this process lives (exec keeps the process id).
# Count first: a line that comes between the count and tail is printed, not skipped.
n=$(($(wc -l < "$f") + 1))
printf '%s\n' "$$" > "$dir/monitor-$id.pid"
# Claude Code runs this in a shell of its own: Claude Code is that shell's parent. It ends this monitor at a normal end;
# when Claude Code is gone with no end (a crash, kill -9), a small watcher ends the tail within 10 seconds, so no tail is
# left for a window that does not exist. (The watcher ends too when the tail ends.)
agent=$PPID
case $(ps -o comm= -p "$agent" 2>/dev/null) in *sh) agent=$(ps -o ppid= -p "$agent" 2>/dev/null | tr -d ' ') ;; esac
case $agent in "" | 0 | 1 | *[!0-9]*) ;; *)
  me=$$
  # (Only this monitor's own tail: a process number that another program has by now is never ended.)
  mine() { case $(ps -o command= -p "$me" 2>/dev/null) in *"$f"*) return 0 ;; esac; return 1; }
  (
    # (The first look after 10 s: by then this process is the tail.)
    while sleep 10 && kill -0 "$agent" 2>/dev/null && mine; do :; done
    mine && kill "$me" 2>/dev/null
  ) </dev/null >/dev/null 2>&1 &
  ;;
esac
exec tail -n "+$n" -F "$f" 2>/dev/null
