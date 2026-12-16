#!/bin/sh
# peerlink "commands anywhere": a tiny prompt filter for Claude Code and Codex sessions that were NOT
# started with peerlink. On every prompt it reads the hook input once and checks the first words.
# Node.js starts only when the prompt is one of these exact commands (any upper/lower case):
#   peerlink invite <name>   peerlink add <name>   peerlink accept <link>
#   peerlink message <name>: <text>   peerlink reply <name>: <text>   peerlink status   peerlink help
# Anything else: no output, exit 0, and the prompt goes to the model as usual.
# "peerlink setup" copies this file to <peerlink home>/bin/peerlink-filter (a path that never changes,
# so Codex asks to trust the hook only once); "peerlink uninstall" removes it.

# Sessions started with peerlink have their own fast path: a command must never run twice.
[ -n "$PEERLINK_LAUNCHER" ] && exit 0
# A shell that Codex started for the model (a tool call, not a hook): nobody typed this.
[ -n "$CODEX_TOOL_CALL_ID" ] && exit 0

input=$(head -c 8192)

# The text from the "prompt" key on. Claude Code and Codex write compact JSON; one space is fine too.
rest=${input#*\"prompt\":}
[ "$rest" = "$input" ] && exit 0
rest=${rest# }

# The prompt starts with the word peerlink and one allowed command word, and has no line break.
p='"[Pp][Ee][Ee][Rr][Ll][Ii][Nn][Kk] '
case $rest in
  *'\n'* | *'\r'*) exit 0 ;;
  $p[Ii][Nn][Vv][Ii][Tt][Ee]' '* | $p[Aa][Dd][Dd]' '* | $p[Aa][Cc][Cc][Ee][Pp][Tt]' '* | \
  $p[Mm][Ee][Ss][Ss][Aa][Gg][Ee]' '* | $p[Rr][Ee][Pp][Ll][Yy]' '* | $p[Rr][Ee][Pp][Ll][Yy]:* | \
  $p[Ss][Tt][Aa][Tt][Uu][Ss]'"'* | $p[Hh][Ee][Ll][Pp]'"'*) ;;
  *) exit 0 ;;
esac

# Where peerlink lives: the folder of this copy (<home>/bin/peerlink-filter), else PEERLINK_HOME or ~/.peerlink.
case $0 in
  */bin/peerlink-filter) home=${0%/bin/peerlink-filter} ;;
  *) home=${PEERLINK_HOME:-$HOME/.peerlink} ;;
esac
env_file=$home/anywhere.env
[ -f "$env_file" ] || exit 0
PEERLINK_NODE=
PEERLINK_APP=
# The file is peerlink's own (written at setup). A broken file must not stop this script with an
# error (that could block the prompt): try it in a subshell first.
( . "$env_file" ) >/dev/null 2>&1 || exit 0
. "$env_file"
{ [ -n "$PEERLINK_NODE" ] && [ -x "$PEERLINK_NODE" ]; } || exit 0
{ [ -n "$PEERLINK_APP" ] && [ -f "$PEERLINK_APP/dist/cli.js" ]; } || exit 0
PEERLINK_HOME=$home
export PEERLINK_HOME
printf '%s' "$input" | exec "$PEERLINK_NODE" "$PEERLINK_APP/dist/cli.js" anywhere-hook "$@"
