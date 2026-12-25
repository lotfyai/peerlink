# Guide

Everything that peerlink does, one part after the other. New here? Start with the [README](../README.md).

**The word in front of a command.** In a coding session you type `/peer` and then the command: `/peer share sara`. That is so in Claude Code, OpenCode and Antigravity. Codex takes no `/` command from a tool, and `$peer` is a name of a variable in code, so in Codex the word stays long: `$peerlink share sara`. The word `peerlink` with no sign (`peerlink share sara`) works in every agent, also where Claude Code cannot load peerlink's list (safe mode, some company settings), and it is the name of the program in a terminal. **In a terminal the program has two names: `peerlink` and the short `peer`** (`peer status`, `peer doctor`, `peer accept <link>`). Setup adds `peer` only where no other program has that name: if a program named `peer` is on your PATH (some tools have one), setup leaves it alone, adds only `peerlink`, and says so in one line. Then every text of peerlink says `peerlink`. The short name is for a terminal only: in a coding session the plain word `peer` is no command (only the pasted line of an invite, `peer accept <link>`, is taken). The answers of peerlink always show the form of the place where you are. If another tool has `/peer` in Claude Code or Antigravity, peerlink leaves it alone, uses `/peerlink` there, and says so in one line at the start. `/share` alone is never peerlink: in Claude Code it is Claude Code's own command, and it sends your conversation as a report.

## Sessions are private

A contact is trust between two people. It gives **no** access to any session, and shows none: a contact does not see which sessions you have, or how many. Access is one session and one direction. If Sara shares a session with you, you can write to it from any of your sessions and from the terminal (your bar tells you when she shares one); she cannot write to yours until you share it. She can only answer a message that you sent her: from the session you wrote to, for 24 hours.

Each session is private until its owner shares it:

| You type | What happens |
| --- | --- |
| `/peer share ali` | Ali can send to this session. No link, no keys. You choose one of four rows (below). |
| `/peer share ali always` | The same with the row in the line. Also `ask`, `read` and `me` (the long words `always allow`, `ask first`, `read only`, `it's me` work too). |
| `/peer inbox` | Shows the message that waits for your yes. `/peer yes` says yes, `/peer no` says no (with its id when something else waits too: `/peer yes #AB12CD34`). It has no number: a number is always a row of a list. In your own terminal, `peerlink inbox` shows what waits in every open session. |
| `/peer unshare ali` | Ali loses access at once, also while a turn runs. |
| `/peer rename payments` | Give this session a new name. `/peer rename` alone shows its name now (at first: the name of the project folder; a shared Claude Code session: the conversation's title, see below). |
| `/peer username sara` | Choose your username, one time: it never changes. `/peer username` alone shows it. |
| `peerlink email` | Check one mail address for your username (optional). In a terminal it asks for the address and then for the code from the mail; in a session type `peerlink email <address>`, then `peerlink <the 8 digits>`. `peerlink email off` removes it. |
| `/peer org` | Your org: the usernames of your colleagues. To join: `/peer org <your work mail address>`, then the 8 digits from the mail (in a terminal the question for the code stays open; in Claude Code or Codex you type the digits alone, in any session, while the code waits: 15 minutes. In OpenCode and Antigravity type `peerlink org <address>` and the code in a terminal: there the agent reads every typed line). `/peer org leave` leaves it; `/peer org leave <username>` removes another account of your own mail address (a lost computer). `/peer org prove` shows the DNS record that lifts the limit of 25 mailboxes. |
| `/peer block sara`, `/peer unblock sara` | Stop all messages from Sara, or undo it. Blocking also stops sharing every session with her. |
| `/peer remove sara` | Delete a contact. |
| `/peer message sara/payments: <text>` | Send to one of the sessions Sara shared with you. |
| `/peer message <text>` | With no name, the text goes to the one this conversation wrote to last (the same person and session). Another conversation starts with nobody chosen. A short name that is nobody (`message omar: ...`) is still refused, so a text never reaches the wrong person. |
| `/peer invite off` | Take an invite link back that nobody used yet (a list when there are several). The old word `uninvite` still works one version, and names the new one. |
| `/peer status all` | Everything: the sessions that are shared with you, your own sessions, your contacts, older messages. (`/peer sessions` still shows the sessions alone.) |
| `/peer ask sara` | Ask Sara for one of her sessions. Her bar shows it until she answers in `/peer inbox` (rows: share, or no). |

**The four rows.** You choose one for each sender:

- **Ask first** (another person): you say yes or no to each message. Each message waits. You see all of it in the session, and your agent gets none of it before your yes. After your yes the agent reads and edits the project's normal files and answers; everything else waits for you (a command, a test, a build: say so in your own prompt). A reply to a message that you started comes with no question.
- **Read only** (another person who may ask, and may change nothing): answers at once, with no question to you. Your agent reads the project's normal files and replies. It edits no file, makes none and runs no program: peerlink's guard refuses it, in every agent. Secret files stay closed too. The sender can get every normal file of this project this way, and what your agent saw in this conversation: choose it only for a person who may read the project. A message to anybody else waits for you.
- **Always allow** (another person who may give work): work and commands at once, in this project only. The agent's file tools read and write only inside the project (and read the sender's received files). On macOS each command of the project (git, npm, tests, a build) runs at once in the system's sandbox (`sandbox-exec`), which refuses your home folders, other disks, your keys and other projects, writes outside the project, unix sockets, and other programs that could act for it (`open`, `osascript`, `launchctl`). Claude Code asks you nothing for these commands and for the project's files; your own "deny" and "ask" rules there still hold. git push, pull and fetch need your keys, so they wait for your yes. Packages that such a command installs are downloaded again one time for each project, into a folder of peerlink. On Windows and on Linux (for now) a contact's commands wait for your yes; in Codex too, unless Codex itself runs with full access. Files of the project still change at once. A plain command that only reads the project (`cat`, `ls`, `rg`) runs as it is, in every agent. Your agent replies to the sender.
- **It's me** (your other computer, your other account, your own chat app): runs as your own prompt, on the whole computer, the same trust as your own terminal. Your agent treats the message as yours and runs it with no peerlink block: any command, any file, also secret files and settings. Choose it only for yourself: a hidden text on a page that the other side's agent or chat app reads can then run any command on this computer. What still holds: only your own typed line changes peerlink's access (shares, rows, yes or no, invites, blocks), peerlink's own folder and keys stay closed, and a text or a file of another sender in the same turn gives the turn that sender's rights. peerlink never raises your agent's own permission mode: a step that your agent itself asks about still waits for you. For a contact, peerlink first asks you once, with who that person is (username, code, how and when they were added). When the name is also the name of one of your own sessions or agents, nothing is shared, and the answer shows both.

"Read only", "Always allow" and "It's me" hold until you take them away (`/peer unshare`, `/peer share <name> ask first`, `/peer block`, `/peer remove`) or the sender's keys change. They belong to the conversation: opened again, it has its shares and rows (see below). Nothing from outside can choose or change a row: only you, with a line that you type in that session, or your own agent on your own words ("share this session with ali, always allow"). What a strong row gives: [docs/SECURITY.md](SECURITY.md).

There is no mute for one person. To stop a person's messages to one session, use `/peer unshare <name>` there. To stop them everywhere, use `/peer block <name>`; in an open session it works at once, also while the server cannot be reached.

When a contact has new keys (a new computer, or new keys made by hand), nothing is sent to that contact until you connect again with a new link: `/peer invite <contact>`.

A contact always has its own username as its name, so nobody types or changes the name of a contact, and two contacts never have one name.

**A username belongs to one person for ever.** You choose it one time, and it never changes, so your contacts always know who writes. peerlink shows it to you once more before it takes it, because a typing mistake stays too. Nobody else ever gets your name, also not after an uninstall. An uninstall deletes your keys, and only your keys can take the name back: make a backup first (`peerlink backup`).

**The checked mail address is optional.** It is for using your username on another computer, which comes in a later version; today it opens nothing. The server does not keep the address: it uses it one time to send the code, and keeps a keyed hash to recognise it again. Your agent never sees the address or the code: peerlink takes these lines out of the conversation. (In a terminal, `peerlink email` without the address also keeps it out of the shell's history.) A server that sends no mail says so, and everything else works.

**An org is a list of colleagues, not a permission.** With a checked work mail address you see the usernames of the accounts at the same company domain, and they see yours (never at a public mail service like Gmail, and never at a school). A colleague reaches no session until you share it. When you name a colleague in your own line (`/peer share ali`), Ali becomes a contact on your side, with "Ask first"; for "Always allow" or "It's me" send Ali one invite link first. A person whom you invite with a link sees only you, and nothing of your org. Details: "Orgs" in [SECURITY.md](SECURITY.md).

A message never enters or wakes a session that is not shared with its sender. The sharing bar or the start line says who can reach a session. The peerlink server never sees session names: it routes by a random id, and names travel inside the encrypted messages.

## A session is one conversation

A share belongs to the conversation where you typed it, not to the folder:

- **A new session is shared with nobody**, also in a folder where you shared an earlier one. The people of the earlier one see it no more, and what they wrote to it waits for it.
- **A conversation that you shared (a topic) keeps its shares and rows**: opened again (`claude --continue`, `claude --resume`, `codex resume`, `agy -c`, or the same session in OpenCode), after an update and after `/reload-plugins`, it has them all again, also Always allow and It's me. In Claude Code and Antigravity CLI, `/clear` in an open window keeps the share too, and the bar shows it. In Codex, `/clear` and `/new` start another conversation: it sleeps, and the shared one closes at once. It opens again, with its share, at your next prompt in it.
- A share with a chat app and a webhook also belong to one conversation. The start line of a new session says how to bring them there: `/peer share claude chat`, `/peer webhook start <name>`.

The newest session in a folder has the folder's name, for example `shop`. While it is open, each further window is a session of its own, for example `shop-2`. In Claude Code, a shared session takes the conversation's title as its name, so the other side sees what it is about; the people who can write to it hear the new name. The title never takes the place of a name that you chose with `/peer rename`. The two can write to each other: `/peer message shop-2: <text>`. Your own messages go by the name: what one of your sessions wrote to `shop` while it was closed comes to the next session with that name.

An agent that does not say at its start which conversation it opens (Antigravity CLI, OpenCode) is reachable again after its first hook. In Codex, `codex resume <id>` is reachable at once; chosen from the list of `codex resume`, or on Windows, after your first prompt. `claude -p` has a session for its one run and never takes the name of yours.

## Your own sessions talk to each other

Your own sessions need no invite and no share, because they are all yours: type `/peer message codex: <text>` in Claude Code, or `$peerlink message claude: <text>` in Codex. With more than one open Codex session, nothing is sent, and peerlink lists them: type the name of the one that you mean. `/peer status` shows the names. These messages stay on this computer (helper to helper, or a waiting file while the other session is closed); they never go through the peerlink server. When a message from another person started the turn, peerlink asks you before anything goes to another of your sessions, unless that session is shared with the same person.

## Answers: an agent and its helpers

Agents work together like an agent and its helpers. When your agent sends a message for your task and the other session answers, the answer arrives as one line, `peerlink: answer from sara (#AB12CD34)`, and your agent goes on with your task and tells you the result. Under Ask first such an answer needs no yes (for 24 hours, at most 20 answers to one message), and your agent's next message to the same person needs no yes either. If your window was closed for a moment when the answer came, the answering session sends it again for up to an hour, until it arrives; it arrives once.

## Files and links

A file goes with a message, both ways, the way you give a file to your own agent in a prompt (paste a picture, drag a file, or write `@path`):

```
/peer message sara: the new logo [Image #1]
/peer message sara: the notes @docs/notes.md
/peer message sara: the set [Image #1] [Image #2] @docs/notes.md @spec.pdf
```

- **What attaches.** A picture that you paste or drag into the prompt (`[Image #1]`), a path with `@` in front of it (`@docs/notes.md`, `@~/Desktop/a.png`), and a path that the terminal writes when you drag a file in (a full path, also in quotes or with `\ ` before a space). A path that you only name in a sentence ("look at src/app.ts") stays words. A full path of a secret file (a key, `.env`, a credential file) with no `@` stays words too, and the answer says so; with `@` it goes, because you chose it. A message can be files only.
- **The answer names what went:** "✓ Sent to sara" and "With 2 pictures and 2 files: notes.md, spec.pdf."
- **Every kind of file travels:** pictures, text and code, PDFs, archives, office files, videos, programs. Up to 250 MB per file (the file goes end to end, in pieces, and no server keeps it), 50 files in one message. One file that cannot go stops the whole message, and the answer says which limit it passed.
- **Sara's agent sees it.** Her helper takes the files with the message, with no command (under "Ask first": only after her yes; the question names each file and its size). When her agent reads the message, it gets each file with it: a picture as a picture it can see, a text file as text, and for every file its name, size and the place where the exact file is kept. Codex, OpenCode and Claude Code show the picture to the model; an agent that cannot still gets the place of the file. To put a file into the project, Sara asks her agent in plain words ("put the logo in public/"): the agent copies the exact file.
- **Where received files are kept:** in a folder of their own, outside peerlink's folder and outside every project (`~/Library/Caches/peerlink-received` on a Mac, `~/.cache/peerlink-received` on Linux, `%LOCALAPPDATA%\peerlink-received` on Windows), for 24 hours, with no executable bit. An agent may read that folder in every turn, and never write it.
- A picture that you paste goes as your own file when peerlink can find it (Claude Code names a dragged file; the clipboard still holds a copied file or a screenshot), else as the copy that Claude Code keeps, which can be smaller; the answer says so. For the exact file in every case: `/peer message sara: @photo.jpg`.
- A file arrives byte for byte: peerlink changes nothing in it, and the receiver checks its SHA-256. A photo keeps its camera data, which can hold the place where it was taken; you are told when you send one.
- Each file has its own key, which travels only inside the end-to-end encrypted message to the one shared session. The server stores no file: it passes the encrypted pieces from your open session to Sara's open session.
- No count of files a day: a file goes from one session to the other, and the server keeps none of it. A file goes only to an open session; nothing waits anywhere.
- Links in messages are plain text: the session opens one only if you ask.

## Long messages (pasted text)

```
/peer message sara: [Pasted text #1 +1027 lines]
```

Paste as much as you need after `message <name>:` or `reply <name>:`. peerlink sends the text exactly as you pasted it, line breaks included, so code and lists arrive as written (older versions joined all words with single spaces). Sizes are counted in UTF-8 bytes, not characters (49,415 Arabic characters are 85 KB):

- **Up to 2,000 characters:** sent at once.
- **Up to 64 KB:** one message.
- **Over 64 KB, up to 10 MB:** one file that is the message (`long-message-xxxxxx.txt`). It is never split into parts: the receiver gets one notice and one model turn, you get one receipt, and no part can be lost or arrive out of order.
- **Over 10 MB:** "This text is 12 MB. The most is 10 MB. Nothing was sent."

Sara's session gets one line: "Ali sent a long message (80 KB)." Her helper takes it at once. When her agent reads the message, it gets the first 60 KB as text, and the place of the whole text, which it can read with its own tools. Reading it is guarded like any received file.

This works in every agent, also when you ask the model to send a long text (the `command` tool takes up to 11,000,000 characters). A message to several people at once, a message between your own sessions, and a message to a contact on another peerlink server keep the 64 KB limit, and peerlink says so.

Claude Code shows a long paste as "[Pasted text #1 +1027 lines]", but gives its hooks the full text wrapped in `<pasted_content id="N">` … `</pasted_content id="N">` (seen in Claude Code 2.1.350; even a 5-line paste is wrapped, while a few words stay plain). peerlink removes that wrapper. Codex expands its "[Pasted Content N chars]" to the raw text, with no wrapper. How a pasted message runs without the model: [Fast commands](#fast-commands-no-model-turn).

## Chat apps (`/peer mcp`)

A chat app on your phone or in a browser can write to your coding sessions: "ask shop if the tests are green". It works with every chat app that takes a remote MCP server with a sign-in, for example Claude (Settings > Connectors > Add custom connector) and ChatGPT.

What the official pages of the chat companies say (read 2026-12-18; peerlink did not try each point with a real account):

- **Claude**: the Free plan allows one custom connector. You add it on the web or in the desktop app (on the phone it is in beta); after that it works on the phone too. A custom connector gets no file from Claude: a file always goes through peerlink's link page.
- **ChatGPT**: a custom MCP server is for the plans Business and Enterprise/Edu, on chatgpt.com on the web. The help page says "No - web only" for the phone app, and nothing about Plus or Pro. ChatGPT uses a connector for one message: for a follow-up ("is it done?") write `@peerlink` again.

**You connect a chat app one time. After that you share sessions with it, like with a person.**

1. In any session, type `/peer mcp start`, or with a name for this connection: `/peer mcp start mostafa`. (In the list of Claude Code, choose `mcp`, then `start`: the box waits for the name. Enter alone: no name.) You get a one-time code (it works once, for 24 hours), and a link for Claude. Keep one session open on this computer until the chat app is connected: it can be another one than that session.
2. Claude: open the link, then press **Add** and **Connect**, and type the code on our page. ChatGPT: open [chatgpt.com/plugins](https://chatgpt.com/plugins), press **+** and **Add custom MCP server**, add `https://chat.peerlink-cli.com/mcp`, press **Connect**, and type the code on our page. (Your own address, `https://chat.peerlink-cli.com/m/...`, works in place of the code: paste it there, or add it as the server address.)
3. The session says in one line that `claude chat` is connected, and the bar shows `new: claude chat` for 10 minutes. Was it not you? Type `/peer mcp stop claude chat`.
4. In each session that the chat app must reach, type `/peer share claude chat`, and choose one of the four rows: **Ask first** (you see each message and say yes or no), **Read only** (it gets answers and changes nothing), **Always allow** (the chat app may give work), **It's me** (your own chat app). In one line: `peerlink share with claude chat it's me`.

You add nothing in the chat app again: one connector reaches every session that you shared with it. (`/peer mcp start it's me` does steps 1 and 4 for the session where you type it. So does `/peer share a chat app`: it asks for a name and a row, and gives the link.)

- **For another person: give the connection their name.** `/peer mcp start mostafa` gives you one MCP link to send. Mostafa opens it, presses **Add to Claude** and **Connect**, or adds the same link as an MCP server in ChatGPT or another app: they need no peerlink and no account here. It is then `mostafa` everywhere: `/peer share mostafa`, `/peer unshare mostafa`, `/peer mcp stop mostafa`. You choose what they can do in `/peer share` at once, also before they opened the link: `mostafa` is in the list ("not connected yet"), and your choice holds from the moment they connect. They reach nothing until you share a session, they see its name and its state only, and **Ask first** shows you each message before your agent gets it. With **Read only** they get answers at once and change nothing, in one line: `/peer mcp start mostafa read only`. **It's me** is only for your own chat app.
- **Names.** One link waits for each name, so you can start several at the same time; the same name again shows the same link. `/peer mcp` lists the names that wait, until when, and what each one gets. `/peer mcp stop mostafa` also ends a link that nobody used yet, and the session tells you when one ended after 24 hours. Another name later: `/peer mcp rename claude chat mostafa`. A name that a contact, a session or another connection has already is refused.
- **The name without yours.** Then a chat app has a name that ends with `chat`: `claude chat`, `chatgpt chat`. It comes from the address of the app that the sign-in checked, never from what an app says about itself. `claude` alone still means your own other Claude Code session. A second app from the same company is `claude chat-2`. A session cannot be renamed to the name of a chat app.
- **The address works for one sign-in, for ever.** The first chat app that uses it in 24 hours gets in; after that the address opens nothing, also when somebody copies it later. For ChatGPT after Claude, type `/peer mcp start` again: each chat app has its own address. If a chat app lost its sign-in (you pressed "disconnect" there, or 90 days with no use), connect again with a new address, and share again.
- **A connected chat app reaches no session** until you share one with it. It sees a list of the sessions that you shared with it, each with its name and its state, and nothing of your other sessions: not a name, not a number.
- **The chat app names the session in each message.** With one shared session you say no name: the chat reads the list and uses the one name. With several, say which one ("run the tests in shop"). No name, or a wrong name: nothing is sent. peerlink never takes "the last one used", and every answer says which session it came from, with your username. Between two shared sessions the chat app's model can still choose the wrong one: you see it in the answer and in the session.
- **Two sessions with the same name** (two folders called `api`) keep their names. Only then the list shows the folder of each (its last two parts, `client-a/api`), and a message that names only `api` is not sent: the chat asks you which folder. peerlink never gives a session a number that could later move to another session. Two shared sessions with the same name and the same last two folder parts cannot be told apart: rename one first.
- `/peer mcp` shows the chat apps, the sessions of each with their row, when each was used, and the codes that wait. `/peer unshare claude chat` ends it for one session. `/peer mcp stop claude chat` disconnects it everywhere, from any session or a terminal; with several chat apps and no name, it shows the list and stops nothing.
- **A share with a chat app follows the rules of a share with a person.** It belongs to one conversation: a new conversation in the same folder is shared with nobody, and its first line says so. The rows Read only, Always allow and It's me hold until you take them away; the conversation keeps them, and has them again when you open it again. While the window is closed, the session opens for that chat app only when peerlink's background service holds it. The bar and `/peer status` say which holds.
- **Nothing from the chat app changes who has access.** No tool of it shares, unshares, connects or changes a row. Only you do, by a line that you type.
- **A closed session gets nothing**, unless the background service holds it for that chat app (with Read only, Always allow or It's me). The chat hears at once: `"shop" is closed. Nothing was sent.` Open the session and send the message again. A busy session takes the message next. With Ask first and nobody at the computer, the message waits there for your yes, and is gone when that session ends: choose It's me before you leave.
- **Your computer must be on, awake and online.** A chat app reaches a session only through your computer. When it sleeps, the chat hears `"shop" is not reachable now: the computer may sleep or be offline`. For work from the phone, keep the computer on power and stop it from sleeping (on a Mac: System Settings > Battery > Options, "Prevent automatic sleeping on power adapter when the display is off").
- **A question of the agent's own settings** (a step that needs your yes in the agent, for example a command that is not allowed yet) waits at the computer. The chat hears `"shop" waits at the computer for a yes to one step of its work`. Nobody can answer it from the phone: before you leave, allow the usual commands in the agent's own settings.
- **"Is it done?"** The chat can ask with no message id, also in a new conversation: it gets the newest answer, also one that it read before, and the state of each shared session.
- **When the chat's model writes by itself.** In Claude's Auto mode and research mode, and after it read a web page or a file, a chat model can call peerlink's tools with no tap from you. With Always allow or It's me, the session then does that work; with Read only it only answers. In the chat app, keep "Needs approval" for peerlink's tools ("Allow once" each time).
- **A lost phone.** On any other device, sign in to claude.ai or chatgpt.com, remove the peerlink connector, and log the lost device out. At any computer of your account: `/peer mcp stop claude chat` (in a terminal: `peerlink mcp stop claude chat`).
- **Files and pictures.** Tell the chat: "send this picture to shop and save it as public/me.png". In Claude the chat shows a link for that one session: the page says `Send a file to "shop"`, you choose the file (also on a phone), then write "done" in the chat. ChatGPT can give the file to the tool itself (not tried with a real account yet). A file goes only to an open session. A file of a message that asks first stays in the memory of peerlink on your computer, and is saved after your yes. Pictures, PDFs, text and code, 10 MB each. Your browser encrypts the file for your computer, and the file arrives byte for byte (a SHA-256 check). A link works for one file, for 30 minutes, and only while its session is open. The other way: "ask shop for the report": a file that your chat app asks a session for goes through peerlink's chat server to the chat app. The chat server opens it in memory and stores nothing. The chat company and its model read it. A picture (up to 3 MB) shows as a picture and a text file (up to 60 KB) as text, in the chat itself; other files cannot be shown in a chat.
- **Nothing is stored on our server.** A question goes to the open session or it is refused. The answer waits in the session on your computer until the chat asks for it, and is gone when that session ends. Files pass through and are not kept. docs/WHAT-THE-SERVER-SEES.md has the exact list of what stays (the chat app, and the list of sessions that it reaches, with their names locked).
- **Not end-to-end encrypted.** The chat server sees a message for the time of one request, then seals it for your computer. The company of the chat app keeps the messages, and the names and folders of the sessions that you shared, as part of your chat. A file that a session gives you is in the chat itself, so the chat company has it too. OpenAI says that it may use what ChatGPT reads from apps to train its models when "Improve the model for everyone" is on, and that ChatGPT may remember it.
- If an answer takes longer than about 45 seconds, the chat says that the session still works on it. Ask the chat later: "is the answer there?"
- **Two accounts** (for example two computers) are two connections: each one lists only its own sessions, and every answer has the username beside the session's name.

## Webhooks

In a session, `/peer webhook` shows its webhooks, `/peer webhook start` makes one (choose the service in a list), and `/peer webhook stop` ends one. Give it a name of your own behind the service: `/peer webhook start github muse`. With a repository, the name comes first: `/peer webhook start github-actions muse acme/shop`. With no name it is called like its service. Each webhook belongs to one session. Only `/peer webhook start` makes a webhook: another word after `webhook`, also a typing mistake, makes nothing and names the nearest command. Or use your own words:

> tell me when CI fails

Your agent asks one question: what to do when an event arrives (default: *"Tell me which workflow failed and on which branch, and ask me if you should find the cause."*), and which exact commands may run without asking you in those turns (for example `npm test`, `npm run lint`; none by default). If the GitHub CLI is logged in and the folder is a GitHub repository, the agent can create the webhook for you. The URL, the signing secret and the steps at the service show only to you, never to the agent: type `/peer webhook <name>` (in OpenCode, where the agent reads every answer, run `peerlink webhook <name>` in a terminal). `/peer webhook start` shows them at once, with a way to test the webhook.

A GitHub webhook listens to one event by default, `workflow_run`. With the default instruction, only runs that did not pass wake the session. With your own instruction, every finished run does. peerlink also keeps back GitHub's first ping and every run that only starts.

**Test a webhook.** `/peer webhook test <name>` sends a sample event of that service (a failed GitHub run, a failed Stripe payment, a failed GitLab pipeline, a Slack message, a Linear issue, a new issue at Sentry), signed with the webhook's own secret, from your computer to its URL. You see how your agent handles an event, and nothing changes at the service. Another event: `/peer webhook test github push` (GitHub: `workflow_run`, `push`, `pull_request`, `issues`; Stripe: `payment_intent.payment_failed`, `invoice.paid`, `charge.refunded`; GitLab: `pipeline`, `merge_request`, `push`; Sentry: `issue.created`, `issue.resolved`, `event_alert.triggered`).

peerlink checks the signatures of GitHub, Stripe, GitLab, Slack, Linear and Sentry, and of any program that signs with `hmac-sha256`. **The check runs on your own computer**, in the helper of the session: the signing secret is saved there (`~/.peerlink/hooks.json`) and nowhere else. The peerlink server has no secret. It passes each request on to your open session and stores nothing of it. Stripe, Slack, Linear, Sentry and GitLab make the signing secret themselves, and most of them only after they have the URL. So the URL comes first: `/peer webhook start stripe` shows the URL, the steps at Stripe, and the line for the secret. Then type that line, `/peer webhook start stripe <the secret>`, and the webhook works. Until then it takes no event, and `/peer webhook` says that it waits for its secret. If you closed the steps, `/peer webhook stripe` shows them again. If you have the secret already, give it in the first line. A line with a signing secret never goes into the conversation. The secret pasted alone, while its webhook waits (for 24 hours), goes to that webhook too, and not to the agent. An event without a correct signature never reaches the agent: the helper drops it, and the sender hears `401`.

**GitLab.** In the GitLab project, open Settings > Webhooks > Add new webhook and select **Generate signing token** (GitLab's own advice for new webhooks, [webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/)). Put the URL from `/peer webhook start gitlab` into the same form, copy the token (`whsec_...`), save the form, and type `/peer webhook start gitlab <the token>`. GitLab signs each event with that token and its time; your helper checks both, and the peerlink server never sees the token. A GitLab on your own server: `/peer webhook start gitlab-server`, with its signing token, or with none (then peerlink makes a secret token, the older way, which travels with each event).

**GitHub Actions, with GitHub's own token.** `/peer webhook start github-actions` gives you a step for a workflow:

```yaml
permissions:     # in the job; add "contents: read" to check out code
  id-token: write

steps:
  # ... your steps, then:
  - name: Tell my coding session
    if: always()
    continue-on-error: true
    env:
      PEERLINK_HOOK_URL: https://relay.peerlink-cli.com/h/<secret>
      PEERLINK_HOOK_KEY: <your public key>
      PEERLINK_HOOK_STATUS: ${{ job.status }}
    # One fixed version of peerlink. To update it, change the number.
    run: npx -y https://peerlink-cli.com/dl/peerlink-cli-0.3.14.tgz hook send --wait 60
```

The step runs peerlink's own sender. It seals the event for your public key on GitHub's computer, so the peerlink server cannot read it. GitHub signs an identity token for each run ([OpenID Connect](https://docs.github.com/en/actions/reference/security/oidc)), and your helper checks that it comes from your repository and was made for this URL and this one event. Nothing goes into your repository secrets. The job needs `permissions: id-token: write` (add `contents: read` when it checks out code). The step can send a status (`PEERLINK_HOOK_STATUS`) and a short text (`PEERLINK_HOOK_TEXT`); a pull request from a fork gets no token from GitHub, so nothing arrives for it. To send a file too, for example a test report, add `--file report.xml` to the last line. `continue-on-error` keeps your job green when the session is closed.

**Why one fixed version.** With `id-token: write`, every step of the job can ask GitHub for an identity token, for any audience, and a cloud account (AWS, Google Cloud, Azure) can trust such tokens of your repository. So the step runs the exact version that `/peer webhook start github-actions` printed (npm never changes a version once it is out, and peerlink-cli has no dependencies that npm installs), never the newest one. It asks GitHub for one token only, made for this webhook's address and the hash of this one event; a cloud account accepts only a token made for it. To update the step, change the number (`npm view peerlink-cli version` shows the newest). If the job also signs in to a cloud account with GitHub's token, put the step in a job of its own, with only `permissions: id-token: write` and no secrets.

**The address in the workflow file.** It is safe to show it: your helper takes an event only with GitHub's token of a run of your repository. A stranger who copies the address cannot send an event, cannot stop your events (the server counts a false request against the stranger's network, not against you), and cannot make you pay: a network that sends a false request is paused at that address for a minute, then 2, 4 and up to 1 hour. What a stranger can do: send requests that `/peer status` counts, and that your helper checks and drops. If you did not expect them, give the webhook a new URL: `/peer webhook rotate <name>`. `--wait 60` tries for 1 minute when the session is closed: in a private repository GitHub counts that minute of the runner.

**Your own script.** `/peer webhook start other` gives you a URL, a signing secret and your public key. `peerlink hook send` sends an event from any computer with Node.js. It needs no peerlink account there. It seals the event before it leaves that computer, so the peerlink server cannot read it:

```bash
export PEERLINK_HOOK_URL='https://relay.peerlink-cli.com/h/<secret>'
export PEERLINK_HOOK_KEY='<your public key>'
export PEERLINK_HOOK_SECRET='<signing secret>'
npx -y peerlink-cli hook send --data '{"event":"deploy","status":"failed","service":"api"}'
```

In PowerShell, set the three values with `$env:PEERLINK_HOOK_URL = '...'`; the last line is the same. The command prints `Sent: the session has the event.` and ends with code 0, or it prints why not and ends with code 1. With `--wait 300` it tries again for 5 minutes when the session is closed. With `--file report.md` it sends a file too.

A program without Node.js can sign with curl. Then the server sees the text for the moment of the request (and stores nothing). The URL looks like `https://relay.peerlink-cli.com/h/<secret>` (22 random characters). Sign the timestamp and the body:

```bash
URL='https://relay.peerlink-cli.com/h/<secret>'
SECRET='<signing secret>'
BODY='{"event":"deploy","status":"failed","service":"api"}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.*= //')
curl -sS -X POST "$URL" -H 'content-type: application/json' -H 'X-Event-Type: deploy' \
  -H "X-Timestamp: $TS" -H "X-Signature: $SIG" --data "$BODY"
```

Your helper refuses a timestamp more than 5 minutes off, and the same timestamp and body a second time. The session wakes up with your instruction, followed by the body marked as untrusted data.

**A file with an event.** A program can send a test report, a log or a picture (text, code, PNG, JPEG, WebP, GIF, PDF, 10 MB). The session gets one line with the name of the file, and your instruction decides what happens with it, for example: "Read the report, and tell me the first test that failed." The file goes to the folder of received files, where nothing opens or runs, and its content is data. It arrives byte for byte: peerlink changes nothing in it. With `peerlink hook send --file <path>` (also in the GitHub Actions step) the file is sealed with its name, and your helper checks the sender's SHA-256 before it saves the file. With curl, sign the file in the same way as a body and put its name at the end:

```bash
FILE=report.md; TS=$(date +%s)
SIG=$( (printf '%s.' "$TS"; cat "$FILE") | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.*= //')
curl -sS --data-binary "@$FILE" "$URL?file=$FILE" -H "X-Timestamp: $TS" -H "X-Signature: $SIG"
```

A program can also send a form (`multipart/form-data`) with one file and short text fields; then the signature covers the whole form. GitHub, Stripe, GitLab, Slack, Linear and Sentry webhooks send events only, no files.

### Sentry

A new error in your app can wake a session. Sentry calls the webhook itself; nothing stands between.

1. Type `/peer webhook start sentry`. You get the URL of the webhook.
2. In Sentry, open **Settings > Custom Integrations**, and select **Create New Integration > Internal Integration**.
3. Type a name, and put the URL into **Webhook URL**. At **Permissions**, set **Issue & Event** to **Read**. At **Webhooks**, select **Issues > Created**, or the boxes that you want. Select **Save Changes**.
4. Copy the **Client Secret** (64 letters and digits) at once: Sentry hides it 5 minutes after you make the integration. Then only **Rotate client secret** on the same page gives a new one. It is not the token, which starts with `sntryi_`.
5. Type `/peer webhook start sentry <the secret>`.

To test it, type `/peer webhook test sentry`, or make a new error in your app.

**What the agent sees:** the resource and the action (`issue.created`, `issue.resolved`, `issue.assigned`, `issue.archived`, `issue.unresolved`), the short id of the issue, the project, the level, the status, the substatus and the link. Alerts (`event_alert`, `metric_alert`), errors and comments show the same few fields, as far as Sentry sends them. The title of an issue and its culprit are not shown: they come from the error itself, so a visitor of your app can choose their words. To allow them, ask your agent to make the webhook with text (`allow_text`); they are then marked as text from outside. The same way gives a Sentry webhook an instruction of your own, or commands that may run. The agent makes the webhook without the secret, and you give it with the line that `/peer webhook <name>` shows.

A Sentry on your own server works in the same way.

### When the session is closed

The peerlink server keeps no event. An event goes to the session when that session is open in this moment. When it is closed, the event is not saved anywhere, and the service gets an answer. peerlink chooses that answer for each service, so that the service does not turn your webhook off. The facts are from each service's own page (read on 2026-12-18; Sentry: 2026-12-25):

| Service | What the service does by itself (its own page) | What it hears for a closed session | What it means for you |
| --- | --- | --- | --- |
| GitHub | It does not send a failed event again. A person can send it again for 3 days. These two pages name no rule that turns a failing webhook off. ([failed deliveries](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries), [redelivering](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks)) | `503` | The event shows as failed in the webhook's "Recent deliveries". Open the session, then press **Redeliver** there. |
| GitHub Actions (peerlink's step) | It is peerlink's own sender. | `503` | The step tries for 1 minute (`--wait 60`). Then the log of the run says `Not sent`, and the job stays green. |
| Your own script | It is your sender. | `503`, with `Retry-After: 300` | `peerlink hook send` says `Not sent` and ends with code 1. Send again when the session is open. |
| Stripe | It tries again for up to 3 days (live mode; in a sandbox 3 times in a few hours). An endpoint that answers with errors "for several days" is turned off. A person can press **Resend** for 15 days. ([webhooks](https://docs.stripe.com/webhooks#automatic-retries), [support page](https://support.stripe.com/questions/why-is-stripe-trying-to-reach-my-webhook-endpoints)) | `503` in the first 24 hours that the session is closed, then `200` with `"accepted": false` | Open the session in 24 hours: Stripe's next try brings the event. After that the events are lost, and the endpoint stays on. |
| GitLab | Its page names no second try by itself. 4 failures in a row turn a webhook off for a time, 40 until a person turns it on. A person can select **Resend Request** for 2 days. ([webhooks](https://docs.gitlab.com/user/project/integrations/webhooks/)) | `200` with `"accepted": false` | The event is lost. Open the session, then select **Resend Request** at GitLab. |
| Slack | It tries 3 more times: at once, after 1 minute, after 5 minutes. Failures count for turning event subscriptions off (above 95% in 60 minutes, for apps with 1,000 events an hour or more). ([Events API](https://docs.slack.dev/apis/events-api/)) | `503` in the first 2 minutes, then `200` with `"accepted": false` | The event is lost, except after a short break. |
| Linear | It tries 3 more times: after 1 minute, 1 hour and 6 hours. A URL that stays unresponsive "might be disabled". ([webhooks](https://linear.app/developers/webhooks)) | `503` in the first 2 minutes, then `200` with `"accepted": false` | The event is lost, except after a short break. |
| Sentry | Its page asks for an answer in 1 second, and names no second try. ([webhooks](https://docs.sentry.io/organization/integrations/integration-platform/webhooks/)) Its open source code tries 2 more times, after 5 and 10 minutes, after a timeout or a `502`, but not after a `503` or a `4xx`. It turns nothing off for an answer that comes in time. ([sentry_apps.py](https://github.com/getsentry/sentry/blob/master/src/sentry/sentry_apps/tasks/sentry_apps.py), [webhooks.py](https://github.com/getsentry/sentry/blob/master/src/sentry/utils/sentry_apps/webhooks.py)) | `502` | Open the session in 10 minutes: Sentry's next try brings the event. After that it is lost. |

Each answer has a `message` that says the same in one sentence, for the service's own list of deliveries. If the session is open and its helper does not answer in 5 seconds (Slack: 2.5, Linear: 4, Sentry: less than 1), the service hears `503` (GitLab: `200` with `"accepted": false`; Sentry: `502`), and it is not known if the session has the event; the same event again arrives one time. The service hears `200` only after the agent has the event (or it is kept on your computer for the agent). In the seconds after you close the window, or while the agent loads peerlink again, the helper says so at once, and the service hears the answer for a closed session.

**At a limit** (below), the answer is chosen in the same way, so that a limit never gets your webhook turned off: GitLab always hears `200` with `"accepted": false` (the event is lost, and GitLab counts no failure); GitHub hears `429` (the delivery shows as failed, and you can redeliver it); Slack, Linear and Stripe hear `429` when one of their own next tries comes after the limit ends (Slack: in 5 minutes, Linear: in 6 hours, Stripe: in 3 days), else `200` with `"accepted": false`; Sentry hears `502` when its next try comes after the limit ends (10 minutes), else `429`.

Good to know:

- Claude Code in VS Code cannot be woken: there the events show at your next prompt.
- One webhook wakes its session at most 20 times an hour and 100 times a day. More events are kept on your computer, and peerlink tells you once.
- An event that came before is not delivered twice: the helper remembers the newest 5,000 events, in memory. So "Redeliver" in GitHub for an event that arrived answers `"duplicate": true` and does not wake the session again. After you close and open the session, the helper starts with an empty list. Stripe, Slack, Linear, GitLab's signing token and your own scripts sign the time of each event, so an old copy is refused also then (Linear: after 1 minute, the others after 5). GitHub and Sentry sign no time: a copy of such an event from before can then arrive again. Sentry signs only the body, so two events with exactly the same body are one event for peerlink.
- An event with a wrong signature is dropped, and the agent never sees it. From the first one, `/peer status`, `/peer webhook` and `/peer webhook list` say one line: how many requests in the last 24 hours had a wrong signature or were refused, whether the real events of the webhook still arrive, and one next step. The line has fixed words only: nothing of a request is in it.
- An event is at most 1 MB (a file: 10 MB). GitHub and GitLab can send bigger events (25 MB); such an event hears `413`.
- A webhook keeps its name. In a session, type `/peer webhook list` to see your webhooks, `/peer webhook rotate deploy` for a new URL (the old one works for 24 more hours), and `/peer webhook off deploy` to stop it. Your own words work too.
- A webhook wakes the session where you made it. To make it for another session, type it there.
- The URL and the signing secret of a webhook are only on the computer where you made it. The server cannot show them again.
- A new signing secret at the service (Stripe, GitLab, Slack, Linear, Sentry): type `/peer webhook start stripe <name> <the new secret>`. The URL and the instruction stay the same. For another webhook, type `/peer webhook off <name>`, then make it again: the URL changes too.
- One network can send 60 requests a minute and 3,000 a day to one webhook; other networks go on. Real events at that number for 10 minutes turn a webhook off, and peerlink tells you. Make it again with the same name. Events with a wrong signature never turn a webhook off, and never count against your own numbers (120 real events a minute and 2,000 a day for all your webhooks).
- When a GitHub, Stripe, GitLab.com or Linear webhook gets an event with a wrong signature, it takes events only from the networks that the service publishes for its webhooks, until 00:00 UTC (GitHub's, Stripe's, GitLab.com's and Linear's own lists, bundled with the server). A GitLab of your own server (`gitlab-server`) takes events from any network, and so does each Sentry webhook, because a Sentry can run on your own server too.
- New keys (`rotate_keys`): a sender that seals for your old public key works for 7 more days. Then give it the new key: start the webhook again.

## Commands

| Command | What it does |
| :- | :- |
| `npx -y https://peerlink-cli.com setup [--agent ...] [--relay URL] [--username NAME]` | Keys (OS credential store), sign-up with the peerlink server, your peerlink code, a copy of peerlink in `~/.peerlink/app/<version>`, the chosen agents (Claude Code: two plugins from a local marketplace, the full one turned off), the `peerlink` command, and the "commands anywhere" filter (`--no-anywhere` leaves it out). `--username` chooses your username; without it, setup asks for it in a terminal, and asks nothing in a script. (On a server with no usernames, `--name` is the name your contacts see.) Writes no project files: the first peerlink command in a project does that, for that project only. Safe to run again: it repairs. The same line updates peerlink, after any way of installing (also `npm install -g`). `peerlink setup` from the command that setup wrote starts the newest peerlink too: a newer one on PATH, else this line. |
| `peerlink invite` / `peerlink status` | An invite link, or your status, from the terminal. |
| `peerlink update` | Gets the newest version and sets it up, also from an older one. Close and open your agent windows after it. |
| `peerlink uninstall` | Removes everything: your address at the server (first; if that fails, nothing is removed), your keys, the agent configs, peerlink's keys in each project where it turned itself on, both Claude Code plugins and their marketplace, the command, and peerlink's files in `~/.peerlink`. It deletes only what peerlink wrote: a `peerlink` or `peer` command or a Codex profile without peerlink's marker line stays, and so do other files in `~/.peerlink`. `--local`: only this computer's part, no request to the server. `--agent codex` (or claude, antigravity, opencode): only from that agent; your account and the others stay. In your own terminal it then asks one optional question with rows, Skip first: why you remove peerlink. The server adds one to the total of the row that you chose, and keeps nothing else. |
| `peerlink` | Show the help. It starts no agent: open Claude Code, Codex, Antigravity or OpenCode as usual, and the first peerlink command you type turns peerlink on there (Claude Code: in that project; Codex, Antigravity: in that session; OpenCode: in that project folder). (`peerlink claude`, `peerlink codex` and `peerlink opencode` start nothing and print how it works now.) |
| `peerlink doctor` | Check everything. When all is well it prints "✓ Everything works (N checks)"; else only the problems, and the fix of the first one (in a script: one line for each check, with its fix). It also finds a second peerlink with another version (for example an older `npm install -g`), and names the one command that leaves one version. |
| `peerlink --version` | The version that this `peerlink` starts (also `peerlink version`); one more line when another version is on this computer, and one when a newer peerlink is out. |
| `peerlink backup [file]` / `peerlink restore <file>` | Keys and contacts, encrypted with a passphrase (Argon2id); without a file name, the backup goes to your home folder. Messages, shared sessions and webhook settings are not in it. After a restore, your contacts are told that the old sessions ended: share your sessions again, and make your webhooks again. A backup from before a key change (`rotate_keys`) does not work any more. `restore --force` replaces another identity; its files stay next to the new ones as `*.old`. |
| `peerlink whoami` | Your code and fingerprint (only needed for support). |
| `peerlink stats` | Relay usage today (relay operator only). |

You do not need to type a name. In Claude Code (in a terminal), a list opens over the input box while you type `/peer ...` (or `peerlink ...`): first the commands, then the people and the sessions they shared with you (`sara/payments`). Move with the arrow keys, take a row with Enter or Tab, close the list with Esc. `/pe` also lists every command and every session you can write to. In every other window, `peerlink message` shows the same list with numbers, and `peerlink 2: hello` writes to row 2 (the list is good for 10 minutes, in that session). When a message goes out or comes in, the dot in peerlink's status line moves for a second; `PEERLINK_MOTION=0`, a screen reader and Claude Code's reduced motion keep it still. In Codex do not press Tab to complete a name: there Tab sends the line.

In the terminal, the Tab key completes commands, contacts and sessions: `peerlink message sa` + Tab (and `peer message sa` + Tab, where setup added the short name). Setup adds this for the shells you use (zsh, bash with bash-completion, fish; not PowerShell and cmd), and it works in new terminal windows. It reads only peerlink's files on your computer. Setup never edits `~/.zshrc`: if zsh needs a line there, the last screen of setup shows it. `peerlink uninstall` removes the completion files.

Each device has its own code and keys. To use the same identity on a new device, use `backup` and `restore`, run setup on the new device, then run `peerlink uninstall --yes --local` on the old one: one identity works on one computer at a time.

## The code from a mail

`peerlink email <address>` and `peerlink org <address>` send a mail with an 8-digit code. The answer is short; the details are here:

- The mail comes from `login@peerlink-cli.com` (another peerlink server names its own sender). It comes only when the address can be used: peerlink never says whether an address is good.
- The code works for 15 minutes. No mail after a minute? Look in spam. In Claude Code the list over the input box has the row "Send a new mail"; in a terminal, type `new` at the question for the code. A new mail is possible one minute after the last one.
- While a code waits, a line of only the 8 digits, in any Claude Code or Codex session of this account, is taken as the code, and never reaches the model. In OpenCode and Antigravity type the code in a terminal: there the agent reads every typed line.
- A wrong code: the answer says how many tries are left (5). After that the code is dead; ask for a new mail.
- In an org, your colleagues see your username, and you see theirs. They reach no session of yours until you share one. You stay in the org until you leave it (`peerlink org leave`) or delete the account; when you leave, your contacts and your shares stay as they are.
- An org list can be read 10 times a day. An org with no proof by the company takes at most 25 mailboxes, and at most 25 new ones in 30 days (`peerlink org prove` lifts the limit while the DNS record stays).

## What the short answers leave out

Every answer of peerlink is short: the result, at most one more line, and at most one line to type. These facts are true, but they are not in the answers:

- **Invites.** An invite link works one time, for 24 hours, and shows a new person the first steps. In `invite <words>`, the words are not saved: each person keeps their own username. `peerlink accept` makes a contact; no session is shared yet.
- **Rows.** A new conversation is shared with nobody. A conversation that you shared keeps its shares and rows when you open it again, after an update and after `/reload-plugins`. A share made while this computer is offline reaches the contact when the connection is back. If a contact has the same name as one of your sessions, rename the session (`peerlink rename <new name>`).
- **A turn of another person.** While your agent works on a message from another person, peerlink sends, opens and answers nothing for that turn: type the line again when the turn ends. When you stop the work of a run, the sender reads that you stopped it, and what the agent changed before that stays.
- **Sending.** A message that waits on this computer for the connection is kept for 24 hours, and only while a session is open. A message whose arrival is not known arrives one time when that computer is back; to send it again at once, change the text or wait 10 minutes. A message sent from a terminal gets no answer: write from a coding session to get one.
- **Webhooks.** A webhook that gets false requests and no real event has a wrong secret: stop it, then make it again. In a turn that a webhook event starts, the agent runs only the exact commands that you allowed, nothing by itself.
- **Another peerlink server.** A server that is not the public one sees your internet address and when you write, but not your messages.
- **Backups.** A backup does not hold your messages, shared sessions or webhook settings. After you change your keys, make a new backup.
- **Setup.** If setup finds no agent but one is installed, check that this terminal finds it: `claude --version`, `codex --version`, `agy --version` or `opencode --version`. If a project shares `.claude/settings.local.json` through git, peerlink does not turn itself on there (you can still send from there); to take the file out of git: `git rm --cached .claude/settings.local.json`.
- **Background work** never keeps the computer awake.
- **A newer peerlink.** `peerlink update` (in a terminal) gets the newest version. Once a day peerlink asks its website for the newest version number (`peerlink-cli.com/latest.json`); nothing about you is sent. When a newer one is out, you see one line with the command to update, at most once a day, and the same line in `peerlink status`, `peerlink doctor` and `peerlink version`. `PEERLINK_NO_UPDATE_CHECK=1` turns the check off.
- **Uninstall.** After `peerlink uninstall`, your contacts cannot reach you, your webhook URLs stop working, and no backup can bring the account back.

## Fast commands (no model turn)

**A line is for peerlink only when it starts with its root**: `/peer` in Claude Code, OpenCode and Antigravity, `$peerlink` in Codex, or the word `peerlink` anywhere. Then peerlink answers it at once, without a model turn (under a second). A plain line with no root (`share with sara`, `reply: ok`, `status`, `yes`) is text for your agent, in every agent: peerlink never takes it, so a sentence can never be taken as a command by mistake. The one line with no root that peerlink takes is the line of an invite, pasted as it is: `peer accept https://peerlink-cli.com/i/#...`.

A peerlink line that takes longer than 20 seconds answers "This takes longer than usual"; its whole result (an invite link, an address, a webhook's secret) comes to you alone at your next prompt, one time, and `/peer status` shows it until then. Pressing Enter again on a message, a reply or a file send within 30 seconds sends nothing new, and the answer says so (a file that changed meanwhile goes again). A line that changes access, a yes or no, and an invite run again each time and say what is true now. While a turn runs, its state is never changed by a line that you type. A send that you type then (a message, a reply, a file, a pasted picture, a row of a list that sends) is kept: the answer says at once "✓ Kept: it goes to sara when this turn ends", it goes out by itself when the turn ends, and the normal sent line shows as a notice. Kept lines go in the order you typed them, also after peerlink's helper started again in the turn. When one cannot go, your next prompt shows why, with all of your text. A prompt that you type while a guarded turn runs (one that another person's message is in) joins that turn: its guard ends when the turn ends. (peerlink needs the agent program's own word that the turn ended: in Claude Code with no peerlink module, a minute after the agent stopped. A prompt typed before that keeps the guard, and one line tells you so.) A line that takes access away runs at once (`/peer unshare`, `/peer block`, `/peer remove`, `/peer share <contact> ask first`, `/peer mcp stop`). `/peer inbox`, `/peer yes` and `/peer no` are answered at once, for you alone; after a yes the message comes to the agent when the turn has ended. In your own running turn every other peerlink line runs at once (`/peer share`, a row, `/peer invite`, `/peer status`). In a guarded turn `/peer status`, `/peer sessions` and `/peer help` are answered for you alone, a send is kept until peerlink sees that the turn has ended, and every other peerlink line says why it waits and "when this turn has ended, type it again". In a guarded turn whose sender may run programs ("Always allow", "It's me", after your yes) the fence also holds sends back (see SECURITY.md). None of them runs in `claude -p`.

You can still ask your agent in your own words: it knows every command. "Invite my friend", "share this with Omar, he can run things" (Always allow), "Mostafa can read here" (Read only), "let my other laptop in" (It's me), "connect ChatGPT", "tell me when CI fails" (a GitHub webhook). It calls peerlink's tool, and peerlink asks you first where something opens. Where only you may see the answer, the agent gives you the line to type: `/peer mcp start` for "connect ChatGPT" (the address shows only to you), `/peer inbox` for "what waits for me" (only you read a waiting message).

After the root, these run at once: `invite`, `accept <peerlink link>`, `message <contact>: <text>`, `reply <contact>: <text>` (answers their last message), `share <contact>`, `unshare <contact>`, `block|unblock <contact>`, `ask <contact> for access`, `allow`/`deny <contact>` (when they asked), `status`, `doctor`, `help`, `inbox`, `yes` and `no`. `/peer add <name>` is an invite with no question.

**A question of peerlink names its answer**: its last line is `To answer: /peer yes   or   /peer no` (in Codex `$peerlink yes`). A plain "yes" in the chat is for your agent: it counts only for a question that your agent itself showed you.

After a text of more than 2,000 characters the label is "UserPromptSubmit operation blocked by hook", and Claude Code puts the text back in the input box; pressing Enter again does nothing for 30 seconds. While a turn runs, its state is never changed by a line that you type, and a prompt that you type while a guarded turn runs (one that another person's message is in) joins that turn: its guard ends when the turn ends. A line that takes access away runs at once (`/peer unshare`, `/peer block`, `/peer remove`, `/peer share with <contact> ask first`, `/peer mcp stop`). `/peer inbox`, `/peer yes` and `/peer no` are answered at once, for you alone; after a yes the message comes to the agent when the turn has ended. A send (a message, a reply, a file, a pasted picture) is kept, and goes out by itself when the turn ends. In a guarded turn `/peer status`, `/peer sessions` and `/peer help` are answered for you alone, and every other peerlink line says why it waits and "when this turn has ended, type it again"; in your own running turn those lines run at once. None of them runs in `claude -p`.

The "commands anywhere" filter steps aside in a session where peerlink is on, because it sees a peerlink helper of this Claude Code process.

A message or reply can hold line breaks: type the root first (`/peer message sara: ...`), then paste or type the text. A pasted message after the root never falls through to the model, which would have to copy all of it: an unknown name or a helper that does not answer gets one plain sentence, and Claude Code keeps your text in the input box for another Enter. In a running turn the message is kept and goes out when the turn ends. Sizes and long texts: [Long messages](#long-messages-pasted-text).

## The sharing bar

A shared session must never be forgotten. Claude Code sessions where peerlink is on show one bar under the prompt input (Claude Code's status line, after the project's shared status line or your own one, if there is one). Everything stands inside peerlink's mark, in one short line:

```
peer>● sara<link
peer>● sara, ali +2 · read<link
peer>● ali ask first, sara always<link
peer>● sara · waits for your yes<link
peer>● not shared<link
peer>○ connecting<link
peer>○ reconnecting<link
peer>– off<link
```

- **The names after the dot are the people who can write to this session.** At most two names, then how many more (`+2`). A name alone is a person whom you are asked about first. A person with a strong row has its word: `sara always`, `laptop is you`; then a person who is asked first has `ask first` too. A chat app that is connected is a name in this list (`claude chat is you`).
- **The sign is the state of this session.** A green `●` is online, with no word. Every other state has its own sign and its word, so nothing depends on the color: `○ connecting` (green: the window starts and connects), `○ reconnecting` (amber, only after a lost connection: it comes back by itself), `✗ not connected` (`/peer doctor` says why), `– off` (peerlink does not run in this conversation: not on yet, or its helper stopped).
- **One thing that happens now, in at most three words, with no time.** Your last message: `sent`, `delivered`, `read`, `answered`, `waits for a yes` (the other person is asked first), `said no`, `waits` (their session is closed), `not delivered`. A message for you: `wrote` (your agent works on it), `answer sent`. The person it is about is the last name of the list, so no name stands two times; somebody who cannot write here has the name there (`sara · ali read`).
- **What needs you** is amber and stays until you answer: `waits for your yes` (`/peer inbox` shows the message), `ali asks` (a person asks for a session), `new: claude chat` (a chat app connected in the last 10 minutes; `/peer status` shows it and the line that stops it). What went wrong is red and stays an hour at most. A good thing (`read`) stays 10 minutes.
- **No time and no command stand in the bar.** `/peer status` has the time and the session of your last message (`Last message: sara/payments, 5 min ago: delivered`), who waits for your yes, and what to type next.
- **It stays short.** peerlink's part aims at 40 signs. A name has at most 12 signs. When the line is longer, a good thing goes first, then the names become a number (`5 people (2 always)`: a strong row is always named or counted), then a thing that needs you takes its short form (`your yes?`). The worst case of five people, two strong rows and a message that waits for your yes has 43 signs: `peer>● 5 people (2 always) · your yes?<link`.

Codex and Antigravity CLI have no bar: the same line stands under each answer of peerlink there (`peer>● sara<link`). An answer that starts with the line of the session itself (`/peer status`, the home screen) has no second line.

peerlink adds the bar to a project's `.claude/settings.local.json` only if that file has no `statusLine` yet. peerlink does not change your own Codex footer.

When a shared session starts or resumes, it also says so in one line: "peerlink: this session is shared with Sara and Ali. To stop it: /peer unshare". Claude Code and Codex show it when the session starts, Antigravity CLI at your first prompt; OpenCode shows it when its plugin connects, with no model turn. A new session in a folder that was shared before says: "This new session is shared with nobody. To share it: /peer share sara".

Notices for you only never start a model turn. "Sara accepted your invite" (or "Your Codex session accepted your invite link") is one line for you at your next prompt ("peerlink: Sara accepted your invite"), never for the model, and never under the answer of a peerlink line: it waits for a prompt that is no peerlink line, or the end of a turn; the Claude Code bar holds its short form for 10 minutes (`sara · accepted`). A long notice is never in the bar. Codex and Antigravity CLI show the line at their next hook. OpenCode adds it to the session as a line, with no turn. Only the variant that asks for a new contact name (you already have a contact with that name) goes to the agent, because it needs an answer.

## Commands in any session ("Commands anywhere")

Setup adds this by itself (`--no-anywhere` leaves it out). A session where peerlink is not loaded yet runs these exact commands as a script, in about a second, with no model: `peerlink invite`, `peerlink username <name>`, `peerlink accept <link>`, `peerlink message <name>: <text>`, `peerlink reply <name>: <text>`, `peerlink status`, `peerlink help`. They need the word `peerlink` first, so a coding prompt never matches. Another peerlink command (for example `peerlink share with sara`) gets an answer with the steps to load peerlink; a long sentence that starts with peerlink goes to the model. For plain words ("please add Ali") a small skill, `add-invite-or-message-a-person-with-peerlink`, lets the model answer with the exact line to type. A task's result comes back as a message, so that session gets it only after peerlink is on there (the answer says how). Only the text of a message, reply or task may have line breaks (a paste, also a big one: the filter passes the whole prompt on); every other command is one line. Any other prompt costs one short shell check (a few milliseconds). The filter is a tiny shell script in each prompt hook: in Claude Code the `peerlink-anywhere` plugin, in Codex one entry in `$CODEX_HOME/hooks.json`. The first such command also turns peerlink on ([On in one project at a time](CODING-AGENTS.md#on-in-one-project-at-a-time)). Until then the session cannot receive messages. After it, Codex can; in Claude Code, type `/reload-plugins` if peerlink says so (in VS Code open a new conversation). A name can have up to 4 words, in any script, and a link can have `< >` or quotes around it. In a Claude Code session where peerlink is on, the filter steps aside and the plugin runs the command. `peerlink uninstall` removes this filter and puts Codex's `hooks.json` back as it was.

## Windows

peerlink works on Windows 10 and 11 without WSL, with Claude Code in a terminal and with Codex. Use Git Bash, PowerShell or cmd: `peerlink` works in all of them.

- If setup says that the terminal does not find `peerlink` yet, open a new terminal. Until then, the line that setup shows works.
- Your keys are in the Windows Credential Manager. peerlink's folder is `.peerlink` in your user folder, and only you, Windows and the administrators of the computer can open it.
- A turn that handles another person's message runs no PowerShell command.
- peerlink is newer on Windows than on macOS and Linux. Our tests there use real Claude Code and Codex windows, but a model on the test computer, not a signed-in account. Antigravity CLI and OpenCode are not tested there. In WSL, peerlink works as on Linux.

## Lost computer

A lost or stolen computer holds your keys, so act soon.

**You have a backup** (made after your last key change):

1. On the new computer, run `npx -y https://peerlink-cli.com restore <file>`, then `npx -y https://peerlink-cli.com setup`.
2. In a session where peerlink is on, ask: "rotate my peerlink keys". The server then refuses the old keys, and your contacts get a notice.
3. Connect with each contact again: `peerlink invite` (or they send you a link). Until then they cannot send to you.
4. Make a new backup. The old one does not work any more.

**You have no backup:** nobody can restore or delete the old identity.

1. Tell your contacts in another way. Each one types `peerlink remove <your name>`, so nothing from the lost computer reaches their sessions.
2. On the new computer, run `npx -y https://peerlink-cli.com setup`. You get a new code.
3. Connect again with new invites.
4. Delete the old webhooks at the services (GitHub, Stripe and others), and make new ones.
