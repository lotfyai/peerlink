# Changelog

## Unreleased

- **The word in front of a command is `/peer`.** In Claude Code, OpenCode and Antigravity you type `/peer share sara`, `/peer message sara: hi`, `/peer status`; `/peer` alone opens the home screen. The old names `/peerlink`, `/peerlink-<command>` and `/peerlink-to-<session>` are gone.
- **Codex keeps `$peerlink`** (`$peerlink share sara`; the texts that named the list `$peer` say `$peerlink` now): Codex takes no `/` command from a tool, and `$peer` is a normal name of a variable in code.
- **The word `peerlink` with no sign still works everywhere** (`peerlink share sara`): in every agent, where Claude Code cannot load peerlink's list, and in a terminal.
- **A shorter list in your agent.** Seven rows for every day (`/peer-message`, `/peer-reply`, `/peer-send`, `/peer-share`, `/peer-unshare`, `/peer-inbox`, `/peer-status`) and at most six rows for sessions (`/peer-to-sara-payments`), where 23 and 20 stood. Every other command is typed after `/peer`.
- **Every answer names its next step in the form of the place where you are**: `/peer unshare sara` in Claude Code, `$peerlink unshare sara` in Codex, `peerlink unshare sara` in a terminal.
- **A name that another tool has.** If another tool has `/peer` in Claude Code or a skill `peer` in Antigravity, peerlink leaves it alone, uses `/peerlink` there, and says so in one line. One taken name no longer stops peerlink's other names.
- **The line of an invite is `peer accept <link>`.** Paste it as it is in a session of any agent (with no slash too); a line that a paste broke in two is joined again. In a terminal: `peerlink accept <link>`. The copied text and the invite page name the setup line first, for a person who has nothing yet. The invite page says that peerlink works on Windows.
- **Two names in a terminal: `peer` and `peerlink`.** `peer status`, `peer doctor` and `peer accept <link>` run the same program as `peerlink ...`. The package has one program, `peerlink` (so `npm install -g` never stops at another tool's `peer`); setup adds the short name `peer` beside it. The Tab key, `doctor` and `uninstall` know both names. Setup never replaces another program named `peer`: if one is on your PATH, setup adds only `peerlink` and says so in one line. A text for a terminal shows `peer <word>` only where the `peer` that your shell finds first is peerlink's own; `doctor` looks again each time.
- In an agent's shell, `peer ...` counts as `peerlink ...` for the guard: a message cannot run it. The guard takes `peer` and `peerlink` only in the place of a program (also after `sudo`, `env`, `npx`, `&&`, a path), so `grep peer src`, `npm ls --peer` and a commit message about peers pass.
- **A shorter bar, with no time: `peer>● sara · read<link`.** The names after the dot are the people who can write to this session; a strong row has its word (`sara always`, `laptop is you`). One thing that happens now stands behind them in at most three words (`read`, `answered`, `waits for a yes`, `not delivered`, `wrote`, `answer sent`). What needs you is amber and stays until you answer (`waits for your yes`, `ali asks`, `new: claude chat`). No time, no command and no word "working" or "online" stand in the bar: a green dot is online, `○ reconnecting`, `✗ not connected` and `– off` are the other states. The line aims at 40 signs: a name has at most 12, and many people become a number (`5 people (2 always)`).
- The time and the session of your last message, who waits for your yes, and a new chat app with the line that stops it are in `/peer status`.
- Codex and Antigravity show the same line under each answer of peerlink.
- A notice ("Sara accepted your invite") is one line for you at your next prompt in Claude Code too; the bar holds only its short form (`sara · accepted`).
- **A plain line is never a command.** A line is for peerlink only when it starts with `/peer` (Codex: `$peerlink`) or the word `peerlink`. `share with sara`, `reply: ok`, `tasks` or `yes` with no root go to your agent as your own text, in every agent. The one line with no root that peerlink takes is a pasted invite: `peer accept <link>`. You can still ask your agent in your own words.
- **A question of peerlink names its answer**: `To answer: /peer yes   or   /peer no` (before: "Type yes or no").
- `msg` is a short word for `message`: `/peer msg sara: hi`.
- `/share` alone is not peerlink: in Claude Code it is Claude Code's own command, and it sends your conversation as a report.
- **Tasks are gone. "Always allow" does that work.** `task <name>: <text>`, `tasks`, `tasks on|off <name>` and `allow|disallow <name> to run: <command>` are removed, with the tool `wait_task`, the two task agents in Claude Code, the "peerlink tasks" list in OpenCode's sidebar and the words `task started` and `task done` in the bar. To let a person give work to your agent, choose the row for them: `/peer share sara always`.
- A typed task word gets one answer in every agent and in a terminal: `✗ peerlink does not know "task"`, that tasks are gone, and the line that sends the same text as a message (`To send it as a message: /peer message sara: run the tests`). Nothing is done.
- A task from an older peerlink still arrives: as a normal message, under the row that you chose for its sender (under "Ask first" it waits for your yes). Its sender gets one line back that tasks are gone. The settings of the old versions (who could send tasks, and the commands for them) leave `approval.json`.
- **Fewer words.** `share sara always`, `share sara ask`, `share laptop me` (the long words still work). `inbox` shows what waits for you: a message that waits for your yes, a person who asks for a session, a code that wrote. `invite off` takes a link back. `help` shows the seven words of every day; `help all` shows all. The old words `requests` and `uninvite` still work for this version, and name the new one.
- A word that peerlink does not know after `/peer` gets `✗ peerlink does not know "shar"` and `Did you mean: /peer share sara`; never "is not a contact". An old `/peerlink ...` line names the new form where peerlink can see it.
- **A message never goes out on a guess.** `/peer message hi` with nobody before asks `Who gets "hi"?` and keeps the text: `/peer 1` sends it. After 8 hours with no message to the last one, it asks one time, with that one as row 1. `/peer message sara said the tests fail` (no colon) shows one row for each reading. `/peer message sara` asks what to write. The colon of a link is in the text; words before a colon that name nobody are text (three words or more go to the last one; one or two give the rows, with `No contact is named "done".`).
- **`/peer send` is for a file, never a text.** `/peer send a.png` with no name shows who can get it, the last one first. `/peer send sara` asks which file. `/peer send sara hello there`: `"hello there" is not a file here`, and the line that sends it as a message.
- **`/peer files` has a number for each file that waits**: `/peer 1` gets it (into peerlink's own folder). `/peer save a.png` copies a file into the project under its own name; when that name is there already, two rows: replace it, or a second name. `get` still works and names the new word.
- `/peer status` stays one screen of at most 8 lines; `/peer status all` also holds everything of `/peer sessions`: the sessions shared with you, with their state and your row there, and your own sessions with who can write to them (also closed ones that are still shared). The word `sessions` keeps working.
- Every text for you names the short form `share sara` (and `share sara always`); `share with sara` still works.
- A list is good for 10 minutes. A number for an older one answers `✗ That list is not open any more` and the line that shows it again.
- `/peer reply` with no text, while a message waits, names whom the answer goes to. After a reply, `/peer message <text>` with no name answers the same person again.
- **A fence while a strong row's message is worked on.** In such a turn (and after your yes) the agent may run programs, and a program can type keys, run peerlink under a hidden name, make a terminal of its own, or write to peerlink's socket. So while such a turn runs in any session of the computer, and for 5 seconds after it, no typed line and no terminal opens or changes access, answers a waiting message or sends; reading and taking access away always work. Before, a typed message waited for the end of the turn and then went out. A terminal counts as yours only when no coding agent is above it and the program that holds it (Terminal, tmux, sshd) started before every agent that runs. What stays open is in docs/SECURITY.md.
- **The question about another peerlink server is answered only by a line of its own**: `/peer yes relay.example.com`, typed after the question. A "yes" in the line of a link is no answer, and a link's server never becomes your home server. A cut link says that it is not complete.
- **Two kinds of account: Individual and Org.** With a checked work mail address (`/peer org <address>`, in a terminal `peerlink org <address>`, then the 8 digits from the mail) you see the usernames of the accounts at the same company domain, and they see yours. Never at a public mail service and never at a school. The org list is a phone book, not a permission: a colleague reaches no session until you share it, and a colleague becomes your contact only by your own line that names them. A colleague from the list starts with "Ask first"; a strong row needs one invite link first. An invite link of an org member shows nothing of the org. An org with no proof by the company holds 25 mailboxes; `/peer org prove` shows the DNS record that lifts this. The server keeps keyed hashes, never an address or a domain ("Orgs" in docs/SECURITY.md). Needs a server that sends mail.
- In a terminal, the question for the code of an org mail stays open; setup has one new line after the username (Enter skips it). In Claude Code and Codex, while a code waits for your account (15 minutes), a typed line of only 8 digits is the code in every session, and your agent never gets it. OpenCode and Antigravity say where to type the code.
- Org mails that outsiders cannot use up: a mailbox that never answered gets 2 org mails in 7 days; an account or a network with codes that nobody used gets fewer and needs more work; the last places of a company's day and of the relay's day are kept for a clean request ("Mail as a target" in docs/SECURITY.md). The 25 new mailboxes in 30 days count mailboxes, not joins. A colleague's notices do not use your 10 looks at the list a day. A domain with other letters shows its readable form when that is safe.
- The relay counts every mail against a part of its day before the mail leaves (also the warning to an old address), in three parts.
- **The peerlink server keeps nothing of a webhook event.** An event goes to its session when that session is open, and the server stores no event, no sealed copy, no file and no list of the events that came. A closed session gets nothing: the service hears an answer that peerlink chooses for each service, so that the service does not turn your webhook off. GitHub does not send a failed event again by itself: open the session, then press "Redeliver" at GitHub. The table for every service, with the links to their own pages: [docs/GUIDE.md](docs/GUIDE.md#when-the-session-is-closed).
- **The signing secret of a service is only on your computer.** Your session's helper checks each signature there, before the agent sees anything. An event with a wrong signature is dropped silently; `/peer status` and `/peer webhook list` say one line with the number of the last 24 hours, in fixed words. The server has no secret and no webhook address any more; a server that had them deletes them at its first start with this version.
- **`peerlink hook send`: your script's events are end-to-end encrypted.** The command seals an event (and a file) for your public key before it leaves the sender's computer, so the server passes sealed bytes on and cannot read them. `/peer webhook start other` shows the lines to copy. Signing with curl still works; then the server sees the text for the moment of the request.
- **The step for GitHub Actions changed: copy it again** (`/peer webhook start github-actions`). It runs `peerlink hook send`, which seals the event on GitHub's computer, and GitHub's token now names the event that it belongs to. The old step (curl with the token in a header) is refused. A `github-actions` webhook from an older version must be made again: its repository rule was on the server.
- A file with a webhook event arrives byte for byte, and with `peerlink hook send` the helper checks the sender's SHA-256 before it saves the file.
- The address of a webhook is shown only on the computer where you made it: the server cannot show it again.
- **Somebody who has the address of a webhook can no longer stop your real events.** The server counts by the sender's network: a false event never counts against you, its network is paused at that address (1 minute, then longer, at most 1 hour), and other networks go on. On a day with a false event, a GitHub, Stripe, GitLab.com or Linear webhook takes events only from that service's own published networks (`gitlab-server` for a GitLab of your own server). At a limit, GitLab hears an answer that does not turn your webhook off.
- **A service hears "accepted" only after your agent has the event.** In the seconds after you close a window, or while the agent loads peerlink again, the service hears the answer for a closed session, and tries again where it can. Before, such events were answered 200 and lost.
- **GitLab's signing token** (GitLab 19.0 and newer) works, and is the way to set up a GitLab.com webhook: `/peer webhook start gitlab <token>`. **Linear's signed time** is checked: an event more than a minute old is refused.
- **The GitHub Actions step runs one fixed version of peerlink** (`npx -y peerlink-cli@<version>`), never the newest one from npm, and tries for 1 minute (`--wait 60`) when the session is closed. Copy it again from `/peer webhook start github-actions`.
- The server reads a body with no Content-Length piece by piece, and stops at the first byte over the limit.
- **Connect a chat app one time, then share any session with it.** Before, each session had its own address, and you added one more connector in Claude or ChatGPT for each session. Now `/peer mcp start` connects a chat app one time. In each session that it may write to, type `/peer share claude chat` and choose a row (Ask first, Always allow, It's me), like for a person. One connector in the chat app reaches every session that you shared. `/peer mcp` shows your chat apps and their sessions, `/peer unshare claude chat` ends it for one session, `/peer mcp stop claude chat` disconnects it everywhere.
- **The chat app names the session.** It sees a list of the sessions that you shared with it, and nothing of your other sessions. Each message names one session, exactly. No name or a wrong name: nothing is sent. Every answer says which session it came from.
- **An address works for one sign-in.** After your chat app connected, a copy of the address opens nothing. A connected chat app reaches no session until you share one with it.
- **Nothing of a chat app is stored on the server.** A question goes to the open session or it is refused: a closed session gets nothing, and the chat says so at once. The answer waits in the session on your computer. A file arrives byte for byte, with a SHA-256 check, and is not kept on the way.
- **Two sessions with one name stay apart.** The chat app sees the folder of each session (`client-a/api`). A message that names only `api` while two sessions have that name is not sent: the chat asks which folder. No session gets a number that could move to another one. A session cannot be renamed to the name of a chat app.
- **The chat hears the truth.** A session whose agent waits at a permission question says so (nobody can answer it from the phone). A computer that sleeps reads "not reachable now: the computer may sleep or be offline", not "try again in a minute". An answer that waits for your yes (the same turn had a message from somebody else) says so. "Is it done?" in a new chat conversation gives the newest answer, also one that was read, and the state of each session. The limits of a chat app say when they end (the next full hour, or 00:00 UTC).
- **Honest tools.** The two tools that write say that they reach a coding agent that can run commands, and that the chat may call them only for your own request. The share question says it too: keep "Needs approval" for peerlink in the chat app.
- **Ready for the background service.** While a window is closed, the service can hold the session for a chat app with Always allow or It's me (frame `chat_hold`, in memory only): the relay passes that app's messages to it, and the chat reads "closed, opens when you write". A file goes only to an open session.
- **You must connect again one time.** The old addresses (one for each session) do not work any more. Remove the old peerlink connectors in your chat app, type `/peer mcp start`, and share each session again. If your chat app keeps an old list of tools, press "refresh" there: the four tools have new names (`peerlink_list_sessions`, `peerlink_ask_session`, `peerlink_send_file`, `peerlink_get_answer`).
- **A talk or a company behind one address is never locked out of usernames.** The first 20 new names of a network in a day need nothing; after that peerlink does a short proof of work for each name on your computer (a few seconds, a little more for each further 20 names). The last guard is 500 new names on one network in a day. Its sentence says when it works again (00:00 UTC, in hours) and that another network works, for example a phone hotspot. (server)
- **Setup: Enter at "Take X for ever?" means No**, as in `peerlink username`. A username needs a typed yes, because it never changes.

## 0.3.0-rc.18

- **One list for everybody who can get a session.** `peerlink share with` now shows your contacts, a chat app (`mcp`) and a service (`webhook`). `peerlink share with mcp` and `peerlink share with webhook` work as typed lines too.
- The list above the input box has an empty line over it: it no longer touches the text above.

- **Three rows for each sender of a session.** `peerlink share with sara` now asks how Sara can use the session. **Ask first**: each message waits, you see all of it, and your agent gets none of it before your yes (`peerlink inbox`, `peerlink yes`, `peerlink no`). **Always allow**: everything from that sender is done at once, commands too. **It's me**: your other computer, your other account or your own chat app; your agent hears that you write from another place. In one line: `peerlink share with sara always allow`. `peerlink mcp start` asks for the same three rows.
- **One hard rule: nothing from outside changes who has access.** No message in any row, no other person's agent, no chat app and no webhook can share, unshare, choose a row, invite, accept, open a chat address, make a webhook or change keys. Your own agent does it only on your own words, or after your yes.
- **A strong row ends with the session.** The share stays, and you are asked first again; the next start says so in one line. `unshare`, `block` and `share with <name> ask first` work at once, also while a turn runs.
- **Update:** every share from before asks first now. Between two people an agent no longer works by itself on a new message: it waits for a yes, or you choose a strong row. A reply to a message that you started still comes with no question. Your own sessions on one computer and webhooks do not change. Both sides need this version: an older helper does not know the rows.
- **A message that waits is answered with its own words, never with a number.** Its screen ends with "To answer: peerlink yes   or   peerlink no", and its head shows its id (`peerlink yes #AB12CD34`). A number is always a row of a list, so a number that you typed for a list can never become a yes. When a question of peerlink is open too, a bare yes is for neither: the answer names the line for the message.
- **No word of a waiting message reaches your agent before your yes.** `peerlink inbox`, `yes` and `no` are answered only where you alone read the answer: the line that you type in the session (also while your agent works), or your own terminal (`peerlink inbox` there shows the messages of every open session). The agent's own tool call gets a fixed refusal, also when it passes on your typed line. After your yes the message comes to the agent as a message of the session, with exactly the text that you saw.
- **Files and long messages of a sender who is asked first stay off your computer until your yes.** Nothing is downloaded and no list names them. A message over 64 KB is fetched into memory when you open it with `peerlink inbox` (in your terminal when it is longer than about 20,000 characters).
- **Your own running turn is never touched by a message that asks first**, however long it runs. Its line comes when the turn ends; the bar says that a message waits.
- **A prompt that you type while a guarded turn runs joins that turn: its guard ends only when the turn ends.** Before, any typed prompt ended the guard at once. Your prompt after the turn is clean, as always. A message, reply or task waits and goes out by itself when the turn ends (as in rc.17), before any message that waited. `unshare`, `block`, `remove`, `share with <name> ask first` and `mcp stop` work at once, in every agent. `peerlink status`, `sessions`, `help` and `inbox` are answered for you alone; a line that opens something says "when it has ended, type it again".
- **A file is never part of your yes.** When the agent takes a file of the message after your yes, the rest of that turn has the data guard. A no is always possible with the id: `peerlink no #AB12CD34`.
- **A turn after your yes has the same fences as a strong row:** no secret files, no settings of coding agents, nothing of peerlink's own files, no prompt for later, no other agent, never peerlink itself.
- A strong row belongs to the helper process that it was given in: after a crash or a kill the next helper asks first from its first moment. A schedule tool cannot make a prompt that is a peerlink command. `/peerlink-inbox` is in the list of slash commands.
- The agent hears your decision from the hook in peerlink's own words ("your user lets sara give work here", "your user wrote this from another place"). Not proved with a real model yet.

## 0.3.0-rc.17

- **A task to a closed session no longer looks like it hangs.** Claude Code started a follower for it, which waited up to ten minutes and cost model turns while nothing could change. Now a follower starts only for a task that the other session has; a task that waits shows in the bar, and its result comes as a normal line.
- **Every slash command of the list answers.** Some lines went to the model or answered with a mistake: `/peerlink-reply <text>` (now the answer to the newest message), `/peerlink-send a.png to sara` and `/peerlink-send sara a.png`, `/peerlink-ask` and `/peerlink-send` with no words, `/peerlink-sessions sara`, `/peerlink-status all`, `/peerlink-help <word>`. A new test runs each command of the list through the real hook.
- **You choose the person one time.** After `peerlink message sara/payments: ...`, a plain `peerlink message <text>` goes to the same person and session. It holds for this conversation; a new one starts with nobody chosen.
- **A pasted picture is no longer sent as if it were your file.** Your agent program keeps only a changed copy of a pasted picture (smaller, other colours), so the picture that arrived looked different. peerlink now says so and names the exact way: `peerlink send sara the file <path>`. A file that goes by its path arrives byte for byte.
- **A picture arrives byte for byte.** peerlink took the camera data out of a JPEG, PNG or WebP before it left (and out of a picture from a chat app or a webhook when it arrived). With the camera data went the picture's rotation and its HDR data, so it could look different on the other side. Now nothing is changed; when a photo carries camera data, which can hold its place, the sender is told.
- **A message typed while your agent works is not lost any more.** It waits, and goes out by itself when the turn ends. Before, peerlink answered "Nothing done" and you had to type it again.

## 0.3.0-rc.16

- A person with access asks for work, and the agent now does it. In rc.15 it could still answer "the request comes from sara, not from you": peerlink told it two opposite things, and it never heard that you gave this person access. Now peerlink's hook tells the agent what you decided for that person.

## 0.3.0-rc.15

- **A person with access can ask for work.** When somebody whom you shared a session with asks for a page or a change, your agent does it in that session's folder and says what it made. Before, it stopped and asked you. Commands still wait for you, and a contact whose keys nobody checked gets no work done.

## 0.3.0-rc.14

**Answers that you read at once**

- Every answer has one form: first the result, then why, then at most one next step, with space between them. `peerlink status` shows what needs you and at most 8 lines; `peerlink status all` shows everything. `peerlink sessions` has one column for names and one for the state.
- Claude Code in a terminal and the normal terminal draw them with weight and color: names are strong, labels are quiet, the state has a sign and a word. Codex shows no color in these answers, so there the same form is plain text. `NO_COLOR` and `PEERLINK_PLAIN=1` work as before.
- `/peerlink` alone opens a home screen: this session, what waits, the sessions to write to with their state, and what most people do. Choose with the arrow keys.
- The bar stands inside the mark: `peer>● shared with sara · 5m ago<link`. The dot is the state, and no name stands two times.
- `peerlink unshare` with no name shows a list.

**Codex: no second start**

- Your first `peerlink ...` command in a Codex session turns peerlink on in that window in about a second. Before, you had to quit Codex and open it again in each folder.
- Setup adds peerlink to your own Codex settings, where it sleeps in every session: no connection, no keys, and nobody can reach the session until you type a peerlink command in it. After the update, Codex asks one time to review the hooks: choose "Trust all and continue". It does not ask again for each folder.
- Setup takes out what older versions wrote in your projects (`.codex/config.toml`, `.codex/hooks.json`).
- Two Codex windows in one folder are two sessions (`name`, `name-2`), as in Claude Code.
- After `/new` or `/clear`, the shared conversation closes at once, so no message starts a turn that you do not see. It opens again at your next prompt in it.

**Antigravity CLI (agy)**

- peerlink works in Antigravity CLI 1.5.32 or newer, the terminal program that replaces Gemini CLI for personal accounts. Setup finds it and connects it by itself.
- Type `/peer` to see every command, and one row for each session that you can write to: `/peerlink:message sara: hi`, `/peerlink:to-sara-payments hi`. `peerlink status` works too. peerlink answers with no model turn.
- A message wakes an idle window. Its text is shown to you, and the agent answers the person by itself. Each window is a session of its own.
- In a window where you never type a peerlink command, peerlink sleeps: no connection, and nobody can reach it.
- **Gemini CLI has no support any more.** Antigravity CLI takes its place. Setup and uninstall take the old peerlink extension away, and nothing else there. `peerlink gemini` is gone.

**Fixed**

- The first command of a session waits for the connection that is just starting. Before, it could answer "not connected, try again in a few seconds".
- A window that closed while peerlink was still starting left a peerlink process behind.
- After Esc stopped a turn, the bar and your contacts saw "working" until the next prompt. Now the session is online again after about 2 seconds, in Claude Code, Codex and Antigravity CLI.

**Chat apps and webhooks**

- **Connect a chat app in one press.** `peerlink mcp start` shows a link that opens Claude's dialog with the address filled in. Press Add and Connect, and it is done: no number to type. Each start lets one new app in, for 10 minutes, and the session shows at once who came in. The address stays for the connected app.
- **A chat can send files to your session** (`peerlink mcp`). Tell Claude or ChatGPT to send a picture, a PDF or a text file. Claude shows a link where you choose the file; ChatGPT sends it itself. Your browser encrypts it for your computer. The session can put it into its folder when the chat asks, and it can give the chat a link to a file of the project.
- **A webhook can bring a file**: a test report, a log or a picture, from GitHub Actions or any program that signs (`hmac-sha256`). The [guide](docs/GUIDE.md#webhooks) has a ready example for each. The session gets one line with the name, and your instruction decides what happens.
- `peerlink save <file> as <path>` copies a file that you got into your project.

**The server for many thousand people** (server)

- Nothing that each message, login or turn of an agent does meets in one place any more. Before, one shared part of the server got 1 to 4 calls for each message and 2 for each turn, and everybody's sign-ups, invites, webhooks and chat apps depended on it. [docs/CAPACITY.md](docs/CAPACITY.md) has the numbers, and a load test comes with the code.
- A session with more than 100 waiting messages connects without an error, and gets a long list in parts.
- **A message typed without a connection waits on your computer** and goes out by itself when you are connected again, within 24 hours. Before, it was refused.
- More than 1,000 active people can share one internet address.
- One person, one webhook, one chat app and one network can use only a small part of the server in a day, and one day only a fifth of the month. So nobody can stop the service for everybody for long.
- A server that is too busy at a moment says so, and the message waits in the same way. After a lost connection, sessions come back at random moments, not all together.
- The person who runs a server hears early about failed requests, a full file storage and a wave of sign-ups.
- **The server slows down in steps before its month is used up**, and never makes a surprise bill: strangers and sign-ups stop first, messages between contacts last. Each answer says on which day it works again. Your own sessions on one computer need no server, so they always go on. The public relay may use up to 5 dollars above its plan in a month (`EXTRA_USD`), so that a small attack cannot stop it for a day.
- A message between two open sessions is not stored on the server any more.
- A peerlink that the server refuses waits minutes and then hours, not 30 seconds, before it asks again.

## 0.3.0-rc.13

**A share belongs to one conversation**

- A new session is shared with nobody, also in a folder where an earlier session was shared. Before, each new session in that folder was open for the same people. Only the same conversation, opened again (`claude --continue`, `claude --resume`, `codex resume`, the same session in OpenCode), has its share again. `/clear` keeps it.
- What people wrote to a closed conversation waits for it and goes to no other one. The same for its chat link (`peerlink mcp`) and its webhooks: `peerlink mcp start` and `peerlink webhook start <name>` bring them to a new session, with the same address.
- Two Codex windows in one folder are two sessions now.
- **This update:** folders that you shared before are closed for new sessions. Type `peerlink share with <name>` again where you want it.

**Also new**

- **A username is chosen one time and never changes.** There is no correction, no change once a year, and no `peerlink username off`. peerlink shows the name to you once more before it takes it. (server)
- A chat that you connected with `peerlink mcp` can ask your session to make or change normal files, and the session does it with no question. Commands, secret files and files outside its folder stay closed for a chat.
- Windows: `peerlink setup` again while a session is open no longer stops with "this user has no permission".
- Claude Code no longer runs a `/peerlink` command a second time when the next message wakes it: it is told that peerlink did it already.
- Windows: the first command in a Claude Code session finds your keys. Before, it answered that peerlink could not read the private keys.
- Windows: a project is the same one however a program writes its folder (`C:/shop`, `c:\shop`), and a peerlink command in a shell there finds its session through Git Bash, PowerShell and cmd.
- Windows: the guard knows your own secret paths (`guard.json`) written with `\` or `/`, and never changes the Startup folder, PowerShell profiles and AppData in another person's turn.
- Claude Code older than 2.1.345: after the first command in a project, peerlink says to start Claude Code again in that folder. Before, it said `/reload-plugins`, which does not load peerlink in those versions.

**Messages go without questions**

- What you send goes out at once: the first message to a person too, also code, long text, files, and one message to several people whom you name. Before, each of these asked first.
- Your agent reads a message and answers it by itself, only to the one who wrote. **This gives something up:** a contact's message can get text of the shared project in an answer, with no question to you. Secrets are still refused. See docs/SECURITY.md.
- **The approval levels are gone** (`peerlink level`, `setup --level`, `peerlink mcp level`, and the tools for them). One fixed rule stays: in a turn that another person's text started, the agent can read this project and answer; commands, changes outside the project, the web and messages to others wait for you. A level that you had chosen is removed at the next start, and peerlink says it one time. To let a contact's tasks run one exact command, type `peerlink allow sara to run: npm test`.
- In such a turn the agent no longer reads files outside the project by itself. When the agent runs in the home folder or on a whole disk (`C:\`), it reads no files there for another person.

**Codex**

- Codex 0.170.0 or newer is needed (before: 0.150.0). In older versions nobody proved that the guard sees every command of the newer models.
- Type `$peer`: Codex shows a list with the peerlink commands, and one row for each session that you can write to. (Codex refuses `/peerlink`; with a space before it, it works too.)
- peerlink's answers no longer have the red label "Blocked by hook". Codex now writes "Hook stopped".
- Each answer ends with the state of this session, for example: `This session: online · shared with sara`.
- A session where peerlink is not loaded yet says so, and gives the exact line that opens the same conversation again (`codex resume <id>`). Before, the answer also said that you see an answer "here", which was not true.
- The sender no longer reads "the session is not open" when it is open and only peerlink is not loaded in it.

**Texts**

- A username keeps its letters ("lotfy replied", not "Lotfy replied").
- The line at the start of a shared session has the whole command: `peerlink unshare lotfy`.
- Setup's last screen names the list: `/peer` or `$peer`.

**Share in your own words**

- "Share this session with sara" opens the session with no second question, in many languages. The same for accept, allow, tasks on, files on, unblock, a webhook and `mcp start`. peerlink reads what you typed itself, so a web page or a file that asks for it gets a question, and opens nothing.
- A peerlink command in the agent's shell, or as a `!` line, runs in the session around it. Before, it was refused. Where peerlink is not on yet, it turns itself on and says the one step.
- Each refusal says what is wrong, then the one thing that works there.

## 0.3.0-rc.12

- `peerlink share`, `peerlink mcp start`, `peerlink rename` and the other commands about a session work as the first command in it. Before, they asked to load peerlink and to type them again.
- Setup: a Claude Code session that is open now gets peerlink with `/reload-plugins`. It does not need to be opened again.

## 0.3.0-rc.11

- **peerlink works in coding sessions on Windows**, without WSL: the peerlink commands in Claude Code (in a terminal) and Codex, messages that wake a session, several windows, the bar and the guard. Before, only the terminal commands worked.
- The guard knows PowerShell and cmd: in a turn that handles another person's message, they cannot read secrets, change what runs later, or hide what they do.
- `peerlink uninstall` removes everything, also the files that Windows keeps while the command runs. Keys and settings go first.
- Long keys are kept in several items of the Windows Credential Manager (one item holds 1,280 characters).
- **Ask a session from a chat app.** `peerlink mcp start` gives a session its own address for Claude, ChatGPT and other chat apps with MCP. A chat app gets in only with the number that its page shows and you type. `peerlink mcp stop` closes it at once, and the next start makes a new address. Not end-to-end encrypted, because a chat app cannot encrypt: the screen says it. (server)
- **`peerlink webhook start` and `peerlink webhook stop`.** A list of the services, and a list of this session's webhooks. Each one belongs to one session.
- **GitHub Actions without a secret.** `peerlink webhook start github-actions` gives you a workflow step; the server checks GitHub's own token for your repository. (server)
- A webhook without a signature check cannot be made any more. (server)

## 0.3.0-rc.10

Security (from an independent review)

- **A yes is a yes.** Only a short, clear yes to a question that you saw confirms it; before, any next prompt did. `peerlink yes` always answers peerlink's own question, and one that the agent did not show you is shown first.
- **An agent opens nothing by itself.** When you did not type the command, accept, share, allow, tasks on, files on, a webhook, unblock and a username ask first, and the question names exactly what opens for whom.
- In a turn that handles another person's message, files change only in the project and the temporary folder. Hidden files of the home folder, programs and system folders stay blocked in every level.
- The guard reads every marker of a Codex patch, follows links, and `uniq` is no longer a reading command (it can write).
- A person without a username is shown with their code, not with the name that they wrote in the link. A contact from another server has that server in the name (`sara@relay.example`).
- An event of a webhook that was not made on this computer, or for another session, is dropped.
- A person who accepts your link can no longer name a server on your own computer.

Other changes

- Older agents: Claude Code 2.1.129 and newer (before: 2.1.348), and Codex 0.150.0 and newer (before: 0.178.0). Without the newest Claude Code, the list over the input box and "/pe" are missing; the numbered lists work in every version.
- An agent that is too old or missing does not stop the setup of the others: setup connects the good ones and says what to run for the rest. Several problems stand on their own lines: first what is wrong, then the one command.
- A message that names a file as `@path` cannot make an older Claude Code read that file.
- In the terminal, `peerlink message` asks for the person (a number) and then for the text. A text typed there can have every sign; on the command line, a shell takes `i'm` as an open quote and waits.
- Claude Code with the channel flag: a message that arrives while waiting messages go in is shown at once. Before, it could wait for the next event.
- A session without a screen (`claude -p`) runs no typed command in the first moments after its start either.

## 0.3.0-rc.9

- Windows: `peerlink` works in Git Bash, cmd and PowerShell, right after setup. Before, setup could put it in a folder that only Git Bash knows, and without a file that Git Bash starts.
- Windows: Codex and other programs that npm installed are found and started. Before, setup said that Codex gives no version.
- A message that waited for a session is shown one time. Before, two events at the same moment could show it two times (seen with Codex on a slow computer).
- The setup screen names no agent: one waiting line, then what to type next.
- `peerlink uninvite` takes an invite link back that nobody used yet, with a list when there are several. The question before your first message to a person says when they used your link. (server)
- A link to another peerlink server stops and names that server. Only a line that you type yourself goes on: `peerlink accept <link> yes`. A server inside a private network is refused.
- A contact whose keys nobody checked is always at level "ask", also when the level is "auto".
- The answer to a message says if a session is open only when that session is shared with you. A blocked person cannot see the block. (server)
- The server: daily limits for one code and one network, counted before a mailbox opens; nothing is stored for a code that nobody registered; the proof of work is checked again at the end of a sign-up; one IPv6 customer counts as one network; strangers of one network cannot fill your contact requests or the file storage; a code that somebody gave up opens only for the same keys. (server)
- A message with many made-up files cannot cut the connection of its receiver any more.
- The operator's numbers and alerts fit the Workers Paid plan (`PLAN` in `wrangler.jsonc`).

## 0.3.0-rc.8
- **Usernames.** Each person has one unique username, for ever (`peerlink username sara`; setup asks for it one time). It can be corrected on the first day and changed once a year; nobody else gets a name that was left. (server)
- A username has 4 to 20 characters. Words that are no names (about 600 plain words, about 1,100 offensive words in 9 languages, rows of keys) are refused, also with numbers. (server)
- `peerlink invite` takes no name. The invite shows your username, and each side gets the other one's username as the contact's name.
- A contact has no other name any more: `peerlink rename` changes only the session, and two contacts never have one name.
- The server answers a status question about a session only to a contact that the session is shared with now. (server)
- `peerlink email`: a username can have one checked mail address. A code goes to it; the server keeps only keyed hashes, your computer only a masked form, and your agent never sees the address or the code. It is the first step for using a username on a second computer; today it opens nothing else. A server without mail works as before. (server)
- `peerlink uninstall --forget` also deletes the hashes of the checked address. (server)

## 0.3.0-rc.7

(0.3.0-rc.5 and rc.6 were not published; this version has their changes.)

- Claude Code, OpenCode and Gemini CLI: each open window is a session of its own. A second window in the same folder is called `<name>-2`, is shared with nobody, and can write to the first one. Before, a share in one window opened the other one too.
- Claude Code in a terminal: the clean answer also shows in a window that opens in a project where peerlink is on. Before, "Operation stopped by hook" came back there.

## 0.3.0-rc.5

- **Access is now one session, one direction, and only after you share it.** An invite and its accept make a contact and open no session, on neither side. Before, both sessions were opened by themselves.
- If a person shared a session with you, you can write to it. That person can only answer your message: from that session, for 24 hours, at most 20 times.
- A turn that another person's message started gets no list of your contacts and sessions. It needs your yes before it writes to another of your sessions, at every approval level.
- **Nobody needs to type a name.** Claude Code in a terminal: while you type `peerlink ...`, a list over the input box shows the commands, then the people and their sessions that are shared with you (`sara/payments`). Arrow keys, then Enter.
- Every other window (Codex, VS Code, OpenCode, Gemini CLI, a terminal): `peerlink message` shows the same list with numbers. `peerlink 2: hello` writes to row 2.
- Claude Code: `/pe` lists every peerlink command and every session you can write to (`/peerlink-message`, `/peerlink-to-sara-payments`, ...).
- `peerlink sessions` shows all sessions that are shared with you, with their state, and which of yours you share with whom.
- When a person shares a session with you, you see it in the bar (or as one line), with the command to write to it. You can write to it from any of your sessions and from the terminal.
- `peerlink share with sara` also answers an open access request of Sara.
- `peerlink message codex: ...` with more than one open Codex session sends nothing and lists them.

## 0.3.0-rc.4

- Your own agents need no invite: in Claude Code type `peerlink message codex: <text>`, and in Codex `peerlink message claude: <text>`.
- Codex works in the home folder too. peerlink's entries there do nothing in other folders.
- Claude Code in a terminal: an answer of peerlink looks like an answer. "Operation stopped by hook" is gone.
- Claude Code in a terminal: the first command in a project also loads peerlink in that session, with no `/reload-plugins`.
- Every answer says first what happened; each thing to do is on a line of its own.
- The setup screen, the invite and `peerlink status` are much shorter.
- An access request shows in the peerlink bar beside the sharing status until it is answered. Before, it was an alert of the operating system.
- A contact with new keys: peerlink gives one way on, a new link (`peerlink invite <name>`). `peerlink verify` is gone.
- `peerlink rename` alone, and the help, show the session's name.
- Claude Code: the Tab key completes `peerlink` commands, contacts and their sessions, with a list under the prompt, and the dot of the mark moves when a message goes out or comes in.
- The Tab key completes `peerlink` commands, contacts and sessions in zsh, bash and fish. Setup adds it, and uninstall removes it.

## 0.3.0-rc.3

Some of these fixes are in the relay (the peerlink server). They work after the server you use has the new version; they are marked with (server).

### Fixed

Codex

- peerlink starts in every Codex window. Before, Codex often started it only at the first tool use, so messages could not arrive.
- Codex windows are told apart: a command runs in its own project, and one message shows in one window only.

Names and people

- Two names that differ only in their vowel signs (Hindi, Thai and others), and names of emoji only, no longer count as one name. A message could go to the wrong person.
- With Sara and Sarah as contacts, `peerlink message sara: ...` reaches Sara.
- `peerlink level auto for sara` in a terminal changes the level for Sara only. Before, it changed the level for everyone.
- An invite can name a person with up to 4 words, accents, vowel marks, quotes or an apostrophe, also in a session where peerlink is not loaded yet.

Invites and contacts

- An invite that was accepted in time connects, also when the other computer reads it days later.
- An accept whose answer got lost can be typed again. (server)
- An invite that was interrupted in the middle no longer connects one side only.
- `peerlink block` works in an open session while the server cannot be reached; the server hears it later.
- One share notice that cannot go no longer stops the others.

Messages and files

- A typed command that takes longer than 2 seconds shows its real answer.
- A short message that was on the screen when the session closed shows again at the next start.
- Long texts in Arabic and other scripts arrive without damaged letters.
- An answer to a message that was written in a terminal goes to a session of that person.
- A command that failed in a session without peerlink can be typed again at once.
- The first message can be sent in a terminal with `PEERLINK_PLAIN=1`.
- A file that arrived is never reported as "not downloaded", and a stuck upload or download ends and tries again.

Webhooks

- A project that is open in two windows gets its webhook events. (server)
- GitHub: a run that only starts no longer wakes the session. (server)
- Stripe: peerlink asks for Stripe's own `whsec_` secret. Before, every event was refused.
- A webhook URL of the wrong kind (for example a generic one used in GitHub) is named as the problem. (server)

Keys

- New keys made in a second window no longer overwrite the keys of the first one.
- A key change that was interrupted is finished at the next connection. Contacts that could not be told hear it later.
- When `PEERLINK_PASSPHRASE` is not set, peerlink asks for the same passphrase, not for a new one.
- `restore` tells your contacts that the sessions of the old computer ended.

Agents and settings

- Codex: windows in different projects are told apart. A command or a message no longer reaches the wrong project.
- VS Code: peerlink's notices show at your next prompt, and the next step is one that works there.
- peerlink no longer changes a settings file that your team has in git, or that it cannot read.
- `setup --relay` with a wrong address no longer keeps that address.

### Changed

- New commands: `peerlink webhook list`, `peerlink webhook rotate <name>` and `peerlink webhook off <name>`.
- A GitHub webhook listens to `workflow_run` only, and by default only runs that did not pass wake the session.
- Invite links of your own server use `,r=` in place of `&r=`, so a terminal does not cut them. Old links still work; peerlink versions before this one cannot read the new form.
- `peerlink status` shows open invites and messages that wait. In a terminal it lists every session that you share.
- A session in a folder with an Arabic, Chinese or other non-Latin name keeps that name.
- The invite page shows the steps for a person who is new to peerlink, and copies the whole line to paste.
