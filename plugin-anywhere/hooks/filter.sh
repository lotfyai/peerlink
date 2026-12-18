#!/bin/sh
# peerlink "commands anywhere": a tiny prompt filter for Claude Code and Codex sessions where peerlink is
# not on yet. On every prompt it reads the hook input once and checks the first word.
# Node.js starts only when the prompt starts with the word peerlink (any upper/lower case) and is one
# line (a message or a reply may carry line breaks). The runner (anywhere.ts) then runs the
# command, or says what to type; a sentence about peerlink still goes to the model.
# Anything else: no output, exit 0, and the prompt goes to the model as usual.
# "peerlink setup" copies this file to <peerlink home>/bin/peerlink-filter (a path that never changes,
# so Codex asks to trust the hook only once); "peerlink uninstall" removes it.

# Sessions of peerlink 0.2.x (started with the launcher) have their own fast path: a command must never run twice.
[ -n "$PEERLINK_LAUNCHER" ] && exit 0
# A shell that Codex started for the model (a tool call, not a hook): nobody typed this.
[ -n "$CODEX_TOOL_CALL_ID" ] && exit 0

# All of the input: `head -c` on a pipe can read past its count and drop the rest (a big paste).
input=$(cat)

# Where peerlink lives: the folder of this copy (<home>/bin/peerlink-filter), else PEERLINK_HOME or ~/.peerlink.
case $0 in
  */bin/peerlink-filter) home=${0%/bin/peerlink-filter} ;;
  *) home=${PEERLINK_HOME:-$HOME/.peerlink} ;;
esac
# Codex: this conversation has an awake helper (run/t-<conversation> has its process id). Then every prompt goes to
# peerlink's prompt hook. This entry is the only one for prompts, so a command never runs twice.
case " $* " in
  *" --codex "*)
    id=${input#*'"session_id":'}
    id=${id# }
    id=${id#'"'}
    id=${id%%'"'*}
    case $id in '' | *[!A-Za-z0-9_-]*) ;; *)
      # It sleeps, and peerlink knows it or is awake in another conversation: this one is in front now.
      # (The file of a helper that was killed can still be there.)
      if ! { read -r pid < "$home/run/t-$id" && kill -0 "$pid"; } 2>/dev/null; then
        for x in "$home"/run/t-*; do break; done
        { [ -e "$x" ] || grep -qF "\"$id\"" "$home/endpoints.json" 2>/dev/null; } && "$home/bin/peerlink-hook" --user front "$id" </dev/null >/dev/null 2>&1
      fi
      if [ -f "$home/run/t-$id" ] && read -r pid < "$home/run/t-$id" && kill -0 "$pid" 2>/dev/null; then
        printf '%s' "$input" | "$home/bin/peerlink-hook" --user signal.mjs UserPromptSubmit --codex
        exit 0
      fi ;;
    esac ;;
esac

# The text from the "prompt" key on. Claude Code and Codex write compact JSON; one space is fine too.
rest=${input#*\"prompt\":}
[ "$rest" = "$input" ] && exit 0
rest=${rest# }
# Spaces or line breaks before the first word.
while :; do
  case $rest in
    '" '*) rest="\"${rest#??}" ;;
    '"\n'*) rest="\"${rest#???}" ;;
    *) break ;;
  esac
done

# "/peer status" and a row "/peer-share sara" (Claude Code), and Codex's "$" list: "$peerlink status", "$peerlink-share with
# sara". Only with the sign: the words "peerlink-cli is slow" are no command. ("/peerlink" is no command any more, and
# "$peer" never was one: it is a name of a variable in code.)
case $rest in
  '"/'[Pp][Ee][Ee][Rr]' '* | '"/'[Pp][Ee][Ee][Rr]'"'*) rest="\"peerlink${rest#??????}" ;;
  # The line of an invite, pasted as it is: "peer accept https://peerlink-cli.com/i/#...". (No other line with the plain word peer.)
  '"'[Pp][Ee][Ee][Rr]' '[Aa][Cc][Cc][Ee][Pp][Tt]' https://peerlink-cli.com/i/'*) rest="\"peerlink${rest#?????}" ;;
  '"/'[Pp][Ee][Ee][Rr]-[Tt][Oo]-*) rest="\"peerlink message ${rest#??????????}" ;;
  '"/'[Pp][Ee][Ee][Rr]-*) rest="\"peerlink ${rest#???????}" ;;
  '"$'[Pp][Ee][Ee][Rr][Ll][Ii][Nn][Kk]-[Tt][Oo]-*) rest="\"peerlink message ${rest#??????????????}" ;;
  '"$'[Pp][Ee][Ee][Rr][Ll][Ii][Nn][Kk]-*) rest="\"peerlink ${rest#???????????}" ;;
  '"$'[Pp][Ee][Ee][Rr][Ll][Ii][Nn][Kk]' '* | '"$'[Pp][Ee][Ee][Rr][Ll][Ii][Nn][Kk]'"'*) rest="\"${rest#??}" ;;
esac
# A prompt of only 8 digits, while a code of a mail waits for this account (peerlink wrote run/code-open, or the older
# run/code-<conversation>): the runner takes it as that code. One test of a file, and only for a prompt of only digits; with
# no such file the line goes to the model as before.
bare=
# (While a code waits, a short prompt with no Latin letter starts the runner too: digits of other scripts, "٤٨٢١ ٧٧٣٠".)
if [ -f "$home/run/code-open" ]; then
  code=${rest#\"}
  code=${code%%\"*}
  case $code in *[A-Za-z]* | '') ;; *) [ "${#code}" -le 60 ] && bare=1 ;; esac
fi
case $rest in
  '"'[0-9]*)
    code=${rest#\"}
    code=${code%%\"*}
    case $code in
      *[!0-9\ -]*) ;;
      *)
        digits=$(printf '%s' "$code" | tr -cd '0-9')
        if [ "${#digits}" -eq 8 ] && [ -f "$home/run/code-open" ]; then
          bare=1
        elif [ "${#digits}" -eq 8 ]; then
          id=${input#*'"session_id":'}
          id=${id# }
          id=${id#'"'}
          id=${id%%'"'*}
          case $id in '' | *[!A-Za-z0-9_-]*) ;; *) [ -f "$home/run/code-$id" ] && bare=1 ;; esac
        fi ;;
    esac ;;
esac
# The prompt starts with the word peerlink.
p='"[Pp][Ee][Ee][Rr][Ll][Ii][Nn][Kk] '
# A message or reply may carry line breaks (a paste); every other command is one line. (A task line of an earlier
# version too: tasks are gone, and the runner answers it with one fixed text. And the line of an invite that a paste
# broke in two: the runner joins the link again.)
[ -n "$bare" ] || case $rest in
  $p[Mm][Ee][Ss][Ss][Aa][Gg][Ee]' '* | $p[Rr][Ee][Pp][Ll][Yy]' '* | $p[Rr][Ee][Pp][Ll][Yy]:* | $p[Tt][Aa][Ss][Kk]' '* | $p[Aa][Cc][Cc][Ee][Pp][Tt]' '* | $p[0-9]:* | $p[0-9][0-9]:*) ;;
  *'\n'* | *'\r'*) exit 0 ;;
  $p* | ${p% }'"'*) ;;
  *) exit 0 ;;
esac

# peerlink is on in this session (its helper names this Claude Code process): the plugin's own fast
# path runs the command; it must never run twice.
# (Claude Code only: in Codex a CLAUDE_PID can come from a Claude Code session that started its terminal;
# the runner finds a Codex session's helper by the Codex process.)
case " $* " in
  *" --codex "*) ;;
  *)
    # An older Claude Code does not give its process id: it is the first process above this script that is no shell.
    if [ -z "$CLAUDE_PID" ]; then
      CLAUDE_PID=$PPID
      for _ in 1 2 3 4 5; do
        case $(ps -o comm= -p "$CLAUDE_PID" 2>/dev/null) in
          *sh) CLAUDE_PID=$(ps -o ppid= -p "$CLAUDE_PID" 2>/dev/null | tr -d ' ') ;;
          *) break ;;
        esac
      done
    fi
    if [ -n "$CLAUDE_PID" ]; then
      for f in $(grep -lsE "[[,]$CLAUDE_PID[],]" "$home"/run/h-*.json 2>/dev/null | tr ' ' '?'); do
        # A helper that was killed leaves its file: only a living one counts.
        pid=${f##*/h-}
        kill -0 "${pid%.json}" 2>/dev/null && exit 0
      done
    fi ;;
esac
env_file=$home/anywhere.env
[ -f "$env_file" ] || exit 0
PEERLINK_NODE=
PEERLINK_APP=
# The file is peerlink's own (written at setup). A broken file must not stop this script with an
# error (that could block the prompt): try it in a subshell first.
( . "$env_file" ) >/dev/null 2>&1 || exit 0
. "$env_file"
# The Node.js of setup is gone (an update, or a version switch): the one on PATH tells the person how to repair it.
if [ -z "$PEERLINK_NODE" ] || [ ! -x "$PEERLINK_NODE" ]; then
  PEERLINK_NODE=$(command -v node 2>/dev/null)
  [ -x "$PEERLINK_NODE" ] || exit 0
  PEERLINK_REPAIR=1
  export PEERLINK_REPAIR
fi
{ [ -n "$PEERLINK_APP" ] && [ -f "$PEERLINK_APP/dist/cli.js" ]; } || exit 0
PEERLINK_HOME=$home
export PEERLINK_HOME
printf '%s' "$input" | exec "$PEERLINK_NODE" "$PEERLINK_APP/dist/cli.js" anywhere-hook "$@"
