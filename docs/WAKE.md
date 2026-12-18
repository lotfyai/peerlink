# A closed session opens by itself

A session whose window is closed can still do work for a person that you chose. peerlink starts the agent with no window,
in the same conversation. The agent reads the message, works, and replies. This page says exactly when that happens, what
runs on your computer for it, and how you stop it.

## When it happens

Only for a sender that has one of the two strong rows in that session: **Always allow** or **It's me**. That is a person,
your own session on another computer, or a chat app (your phone: see "From the phone" below). A sender with **Ask first**
gets the answer "closed" at once, and so does everybody else. Nothing starts for them.

**When a strong row ends** (one rule for people and chat apps): when you take it away (unshare, block, remove, a change to
"Ask first", `peerlink mcp stop` for a chat app), when a new conversation starts in that folder, or when peerlink's helper
of that window is killed and the window did not end in the normal way. A restart of the helper inside an open window (its
keeper starts it again) does not end it. When the window ends in the normal way, the row goes to the background work, if
it runs on this computer; with no background work it ends with the window. `peerlink status` says which of the two holds.

How peerlink knows that a window ended in the normal way: while the window is open, the helper keeps a small record of its
strong rows in `~/.peerlink/wake.json` (who, since when, the keys then; never a message). Claude Code ends peerlink's helper
in the moment of `/exit` and runs its end hook 2 seconds later: that end hook, which runs only at a normal end, names its
own process, and only the record of that window is marked. Codex keeps the helper after the window closes, so the helper
says it itself. A window that is killed has no end hook, so its rows end. The background work never makes a row itself.

A run with no window is exactly as strong as a window. peerlink's hook gives the agent your decision in peerlink's own
fixed words, the guard checks every tool call, and the refused things stay refused (secret files, the agent's settings and
hooks, peerlink's files, schedules, other agents, and everything that changes who has access). peerlink never starts an
agent with a switch that allows more than your own setting of that conversation.

**A step that needs your yes is refused.** Nobody is there to answer, so the agent itself refuses what a window would ask
you, and nothing waits for you afterwards. The sender reads "`npm publish` needed Bob's yes, so it was not done" when the
agent names the step; Codex names no step, so its sender reads "a step needed Bob's yes, so it was not done". The agent's
reply, if it wrote one, says what was done. **In Codex a command that Codex's own sandbox stops (for example: no network)
is not named either: the sender can read "done" although a command inside failed. The agent's reply is the truth to
read.**

## Which agents

Tried with the real programs on 2026-12-18 (a stand-in model, test folders, a local server):

| Agent | A closed session opens | What the run with no window does |
| --- | --- | --- |
| Claude Code 2.1.352 | yes | `claude -p --resume <id>`. Hooks, guard and peerlink's tools load. A step that would ask is refused by Claude Code (`--permission-prompts none`), and its last line names the step. |
| Codex 0.178.0 | yes | `codex exec resume <id>`. Hooks, guard and tools load. While Codex's own background program still has the conversation, a second program is refused ("already has an active writer"); peerlink checks this first and then runs through that program (`--remote`). A step that would ask is refused by Codex; no line names it. In a folder that is no git repository Codex's plain run works only when you marked exactly that folder as trusted in Codex (then peerlink passes `--skip-git-repo-check`, nothing more); otherwise the sender reads that Codex does not work without a window there. |
| OpenCode 2.5.1 | **no** | A run with no window loads the guard and the tools, but a window that opens the same conversation during a run does the run's unfinished prompt a second time, and a plain `opencode` window has no peerlink, so nothing can hold it back. A closed OpenCode session stays closed: its senders read "closed". |
| Antigravity CLI | **no** | In print mode peerlink's helper does not start, and peerlink's own tools are refused ("the mcp permission cannot be asked"). The guard would be off, so a closed Antigravity session stays closed: its senders read "closed". |

Also not possible: a conversation that the agent does not keep on disk, a conversation of an editor or a desktop app that the
command line cannot open, and an agent that is not logged in (the sender reads why).

## What runs on your computer

**One small background program for the whole computer**, and only when you need it. It is installed in the moment when the
first strong row is chosen on this computer, with this line:

```
peerlink now runs a small background service, so that this session can work for Sara while its window is closed. To turn it off: peerlink service stop
```

A person who never chooses a strong row has no background program of peerlink. When no strong row is left, peerlink removes
it. `peerlink uninstall` removes it too.

- macOS: a launchd agent of your user, `~/Library/LaunchAgents/com.peerlink-cli.service.plist`.
- Linux: a systemd user unit, `~/.config/systemd/user/peerlink.service`. It runs while you are logged in; peerlink never
  turns "linger" on. A Linux with no systemd for your user cannot do it: a strong row works there while the window is open.
- Windows: a task in Task Scheduler, "at log on" of your user, with no window.

Only your own user can be this background program: it listens in a place that only your user can reach (a private folder,
checked at each start, or on Windows a pipe with a new random name), and the background program and peerlink's helpers
prove themselves to each other with a key of each start that only your own peerlink folder holds. Another user of the
computer who listens in its place gets no question and can give no answer.

It starts again at your next login. The computer must be on, awake and logged in. **peerlink never keeps a computer awake**:
a sleeping computer is "not reachable".

Its memory: 71 MB with 4 closed sessions (measured; Node.js alone is 38 MB, a window's helper is 105 to 155 MB); 58 to 67 MB
in the real runs with Claude Code. A test fails above 90 MB. `peerlink status` shows the number. (Where your keys are in a
key file instead of the system keychain, the service opens that file in a short worker thread: the key derivation needs
64 MB that would otherwise stay.)

A run that waits for its own long command (a 25-minute build or test) makes progress: a command that the agent started and
that still runs counts, so only the far limit of 6 hours ends such a run. (Codex through its own background program: its
commands run there, not below the run, so only its output counts.)

Limits, for your computer's memory and for nothing else: one run at a time for a session (more messages wait and go into the
same conversation, one after the other), and at most 2 runs at one time on the computer (an agent program is some hundred
MB). The others wait, and their senders read "waiting". There is no limit on the number of starts. The loop limits of a
window hold here too: 20 messages an hour and 100 a day from one contact for one session. At most 4 closed sessions are held.

A run ends by itself when it made no progress for 15 minutes (no output, no tool call). A run that makes progress has one far
limit: 6 hours.

## What you see, and how you stop it

- `peerlink status`: "Background work: on, 71 MB", "Works now: for Sara since 14:02", and "Work while the window was closed:
  Sara 14:02, 2 min, replied" (one line for each run: who, when, how long, how it ended).
- `peerlink service`: the same with more lines.
- `peerlink stop work`: ends the run of that session now. The sender reads "Bob stopped the work". What the agent changed
  before that stays as it is.
- `peerlink service stop`: ends every run, and every closed session is closed for everybody. The background program leaves
  the computer. `peerlink service start` turns it on again.

**You open the window while a run works in that conversation.** The run goes on to its end (a run that is killed in the
middle can leave half an edit). The window says:

```
peerlink works in this conversation for Sara right now, since 14:02. It ends by itself; to end it now: peerlink stop work
```

Your own prompt does not start in that time. What each agent does there, tried with the real programs:

- Claude Code: both programs write one file with no damage, and the window would not see the run's last answer. So
  peerlink's hook holds your prompt until the run ended, and then asks you to type `/resume` and choose the conversation
  again; after that the window shows all of it.
- Codex: the run goes through Codex's own background program, which also serves your window: the window shows the run's
  turn as it works, and Codex sends your prompt only after that turn ended (one writer). peerlink also holds a prompt that
  comes while the run works.
- OpenCode: OpenCode would do the run's unfinished prompt a second time. So `peerlink opencode` waits before it starts
  OpenCode while a run works in that folder, says who it works for, and starts when the run ended. A plain `opencode`
  window has no peerlink and is not held back.

## From the phone (a chat app)

A chat app with "It's me" or "Always allow" in a session (`peerlink share with claude chat it's me`) opens that session
while its window is closed, exactly as a person does. The list in the chat app says `closed, opens when you write`; after
the message, `opening`, then `works`, then `done`. The answer waits for the chat app, also when you ask in a new chat
conversation ("is it done?"), until the chat app read it or 24 hours passed. **These answers are in the memory of the
background program only, never in a file, locked for the chat app (peerlink cannot read them), and they are gone when the
background program stops** (`peerlink service stop`, a restart of the computer). No file goes to or comes from a closed
session: open its window for that.

**One honest risk:** a chat model that acts with no tap from you (an "Auto" mode, a research mode, or a web page that it
read) can now start work in a closed session too, by that agent's own settings. For work from the phone, keep "Needs
approval" for peerlink's write tools in the chat app.

## After a restart of the computer

The background program starts at your next login (not before: a computer that waits at the login screen after an update is
"not reachable"). A session is held again only if its window ended in the normal way before the restart: whether each agent
runs its end hook when the computer shuts down was not tried. If it did not, that session stays closed until you open it.

## Where a message is

The server stores nothing of it (see [WHAT-THE-SERVER-SEES.md](WHAT-THE-SERVER-SEES.md)). On your computer it is in the
memory of the background program until the hook of the run took it; then it is in the agent's own conversation, as every
message in a window (and, for a strong row, one line with its start in `~/.peerlink/allowed.log`, as in a window). The background program writes no message text to any file. If it dies with a message in its memory, the
sender reads that it is not known if the message was read.

**What the server can see more with this feature:** while a window is closed and the background program holds that session
for a chat app, the server sees that this connection holds that session for these chat apps, with one state word (in its
memory only, never text, names, rows or folders). And each closed session that can open has a second address at the server,
with a random name. The server sees that one more address of your account is online, and that a message went to it. It does
not see which session the address belongs to, and it learns nothing about rows. Only senders with a strong row know the
address; they learn it end to end. The address changes when a strong row is taken away from anybody, so a former strong
sender cannot open the session any more. The address never reaches a model and is in no text, log or status line.

## Checks on Windows (for a Windows run; not run yet)

These were not run. The code for Windows is written and unit-tested with a stand-in Task Scheduler on macOS.

1. After the first strong row: `schtasks /Query /TN "peerlink service" /V /FO LIST` shows the task, trigger "At log on" of
   this user, run level limited. `tasklist | findstr node` shows one more `node.exe`; no console window is on the screen
   (`conhost.exe --headless`; needs Windows 10 1809 or newer).
2. `peerlink service` shows "on" with a memory number (read with `tasklist`); it is under 90 MB.
3. Log off and on: the task starts again; `peerlink service` shows "on".
4. A message from a sender with "Always allow" to a closed Claude Code session: the agent starts with no window, the reply
   arrives, `peerlink status` has the line of the run.
5. `peerlink stop work` during a run: the run and every program that it started end (`taskkill /T`).
6. `peerlink service stop`: the task is gone from `schtasks /Query`, and no `node.exe` of the service is left.
7. `peerlink uninstall`: the same, and `%USERPROFILE%\.peerlink\wake.json` is gone.
8. The computer sleeps: nothing wakes it (`powercfg /waketimers` shows no timer of peerlink; `powercfg /requests` shows no
   request of `node.exe`).
9. A Claude Code window closed with `/exit`: `%USERPROFILE%\.peerlink\wake.json` has the session with `held`, and its
   `agent_pid` was the process of that window (Claude Code's SessionEnd hook on Windows names its own process: check that
   it still lives when the hook runs).
10. A Codex window closed: the run of a message goes through Codex's own background program (`--remote`); while it works,
   the window shows it, and a prompt typed there runs after it.
11. A program with another home folder than the user's own (set `USERPROFILE` to a test folder): `peerlink service start`
   installs nothing ("the home folder is not this user's own").
12. A key file instead of the Windows credential store: the service's memory stays under 90 MB (the key is opened in a
   worker thread).
(OpenCode has no wake, so its old check 9, "peerlink opencode waits", is gone.)
