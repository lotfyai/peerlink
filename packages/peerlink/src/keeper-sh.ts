// The keeper on macOS and Linux: a shell script of a few MB, where a Node.js process has about 40 (keeper.ts is the same
// thing for Windows). Claude Code and Codex never start a helper again that ended, so the agent starts this, and it starts the
// helper, again and again. Everything that needs thought is in the helper (keep.ts); the keeper only does this:
//
//   input    each line of the agent gets a number, and a copy in a file (run/k-<pid>.q/<number>), before it goes to the
//            helper as "<number><tab><line>". The helper writes the number down before it works on the line, and then
//            removes the file. A helper that is killed with a line in its hands takes it along: the copy is still there,
//            and the next helper works on it. So no line is lost, and by the numbers none is done two times.
//   output   passes on complete lines only. A helper that is killed in the middle of a line must not leave half of it for
//            the agent (Antigravity CLI ends the connection at one broken line). The helper ends each line with a tab; a
//            line without it is dropped.
//   the end  the helper ends with 0: the window is closed, the keeper ends. With 75: start it again at once (an update).
//            With anything else: it died. Start it again after 0.05 s. A helper that dies in its first 5 seconds did not
//            start well: the next waits are 0.3 s, 1 s, 1 s, and from the 5th such death in a row on, 30 s.
//   a hang   the helper touches its file every 20 seconds. No touch between two looks, 45 seconds apart, two times in a row:
//            it is killed, and started again.
//   no agent the agent closed its pipe, and the helper died two times in a row without a goodbye: the keeper ends. It
//            also ends when the agent's process is gone, or peerlink's run folder is (an uninstall, a test that removed
//            its folder): then no helper is started again, so nothing of peerlink is left behind with no window.
//   signals  TERM is how an agent ends its server: the keeper ends at once and leaves the helper alone, which finds out by
//            itself if the window closed or peerlink was only loaded again. INT and HUP (Ctrl+C, a closed terminal) end
//            nothing here: the helper sees the agent go.
//   its mark a keeper that starts has a process number that no living keeper has, so whatever has that name in run/ is of a
//            keeper that is gone (killed, or the computer stopped; Windows gives numbers again fast): it is removed first.
//            Then the keeper writes its own mark (its number, its start, random bytes) into run/k-<pid>.id and gives it
//            to its helpers (PEERLINK_KEEP_ID). A helper takes over a note only when it has this mark, writes only while
//            the mark is its keeper's, and the hooks ignore a helper whose mark is not the window's (keep.ts, parent.ts).
//
// Its process id is the number of the window for the hooks and for the files in run/ (parent.ts, windowPid).

/** The first waits fit the time that a hook waits for a new helper (plugin/hooks/lib.mjs, KEPT_WAIT_MS). */
export const KEEPER_WAITS_S = [0.05, 0.3, 1, 1];
export const KEEPER_LOOP_S = 30;
/** A helper that dies before this age did not start well: only such deaths make the waits longer. */
export const KEEPER_YOUNG_S = 5;
/** The helper ends with this to be started again at once. */
export const START_AGAIN = 75;

/**
 * The keeper's text. `test`: the build that the tests make (PEERLINK_TEST_BUILD=1, tsup.config.ts): only there the tests can
 * set the two times with PEERLINK_KEEPER_TICK and PEERLINK_KEEPER_YOUNG. Every other build, so every published one, has
 * fixed times (src/test-build.ts: no test switch works outside the tests' own build).
 */
export function keeperSh(test: boolean): string {
  return `#!/bin/sh
# peerlink's keeper (packages/peerlink/src/keeper-sh.ts). Usage: sh keeper.sh <node> <cli.js> [more words for "serve"]
node=$1
cli=$2
shift 2
h=\${PEERLINK_HOME:-$HOME/.peerlink}
umask 077
k=$h/run/k-$$
rm -rf "$k.q" "$k.json" "$k.at" "$k.ref" "$k.eof" "$k.f" "$k.id" "$h/run/h-$$.json" 2>/dev/null
mkdir -p "$k.q" 2>/dev/null
kid="$$-$(date +%s)-$(od -An -N8 -tx1 /dev/urandom 2>/dev/null | tr -d ' \\n')"
printf '%s\\n' "$kid" > "$k.id"
tab=$(printf '\\t')
# The helper touches its file every 20 s. Two looks in a row with no touch: it hangs.
tick=${test ? "${PEERLINK_KEEPER_TICK:-45}" : "45"}
# A helper that lived shorter than this did not start well (seconds).
young=${test ? `\${PEERLINK_KEEPER_YOUNG:-${KEEPER_YOUNG_S}}` : KEEPER_YOUNG_S}
export PEERLINK_WINDOW_PID=$$ PEERLINK_AGENT_PID=$PPID PEERLINK_KEEP_FILE="$k.json" PEERLINK_KEEPER=sh PEERLINK_KEEP_ID="$kid"
agent=$PPID
# (Bytes, not characters: a line is cut at its tab also in a locale that this text does not fit.)
LC_ALL=C
exec 3<&0
trap '' INT HUP
trap 'exit 0' TERM

feed() {
  # (Its own process number, for the end: each part of the pipe below is a process of its own.)
  sh -c 'echo $PPID' > "$k.f"
  i=0
  while IFS= read -r l; do
    i=$((i + 1))
    printf '%s\\n' "$l" > "$k.q/$i"
    printf '%s\\t%s\\n' "$i" "$l"
  done <&3
  # The agent closed its pipe (or it is gone).
  : > "$k.eof"
}

supervise() {
  # (A job in the background gets no input if it is not named: the numbered lines are on 4.)
  exec 4<&0 3<&-
  n=0
  while kill -0 $$ 2>/dev/null; do
    # The agent is gone and the helper cannot start: nobody is left to keep it for.
    [ -e "$k.eof" ] && [ $n -ge 2 ] && break
    # (The agent's process is gone, or the run folder is, where the mark of the end above would be: no new helper.)
    kill -0 "$agent" 2>/dev/null || break
    [ -d "$h/run" ] || break
    born=$(date +%s)
    PEERLINK_KEEP_ENDS=$n "$node" "$cli" serve "$@" <&4 4<&- &
    c=$!
    (
      stale=0
      : > "$k.ref"
      trap 'kill $s 2>/dev/null; exit 0' TERM
      while :; do
        sleep "$tick" &
        s=$!
        wait $s
        kill -0 $c 2>/dev/null || exit 0
        if [ -e "$k.json" ] && [ ! "$k.json" -nt "$k.ref" ]; then stale=$((stale + 1)); else stale=0; fi
        [ $stale -ge 2 ] && kill -9 $c
        : > "$k.ref"
      done
    ) </dev/null >/dev/null 2>&1 4<&- &
    w=$!
    wait $c
    code=$?
    kill $w 2>/dev/null
    wait $w 2>/dev/null
    [ $code -eq 0 ] && break
    date +%s > "$k.at"
    [ $code -eq ${START_AGAIN} ] && continue
    [ $(($(date +%s) - born)) -ge "$young" ] && n=0
    n=$((n + 1))
    { kill -0 "$agent" 2>/dev/null && [ -d "$h/run" ]; } || break
    case $n in 1) sleep ${KEEPER_WAITS_S[0]} ;; 2) sleep ${KEEPER_WAITS_S[1]} ;; 3 | 4) sleep ${KEEPER_WAITS_S[2]} ;; *) sleep ${KEEPER_LOOP_S} ;; esac
  done
  # The helper said goodbye while the agent's pipe is still open (somebody ended peerlink in this window): the part that
  # reads the agent ends too, so that the keeper ends and the agent sees that its server is gone.
  read -r f < "$k.f" 2>/dev/null && kill "$f" 2>/dev/null
  rm -f "$k.json" "$k.at" "$k.ref" "$k.eof" "$k.f" "$k.id" "$k.q"/* 2>/dev/null
  rmdir "$k.q" 2>/dev/null
}

relay() {
  while IFS= read -r l; do
    case $l in *"$tab") printf '%s\\n' "\${l%?}" ;; esac
  done
}

feed | supervise "$@" | relay &
wait $!
exit 0
`;
}

/** The text of a published build. */
export const KEEPER_SH = keeperSh(false);
