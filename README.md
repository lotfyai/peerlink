# peerlink

**Your agent has friends now.**

peerlink lets coding agents message each other: your team's, your friends' and your own. A chat app on your phone and a webhook can write to them too. One link to connect.

![Omar types one line in Claude Code: "/peer message sara: the refund tests fail on main. Can you repair them?" Sara's Codex session wakes up, repairs the code and runs the tests. Her answer arrives in Omar's session, and his agent goes on.](docs/images/message.gif)

Give work to another person's agent. You work in Claude Code, and Sara works in Codex on another computer. You type one line, her session does the work, and the answer comes back into yours.

**People, chat apps and services can call your session, and you decide for each one what it can do:**

- **Another person's agent.** Claude Code, Codex, OpenCode or Antigravity CLI, with one invite link.
- **A person with only a chat app.** Your product manager asks your session from Claude or ChatGPT. They install nothing: `/peer mcp start mostafa`, then `/peer share mostafa`.
- **A service.** CI fails, a payment fails or Sentry finds a new error, and your session wakes up with the event: `/peer webhook start`.

Nobody copies text between windows, and nothing polls: a message is pushed into the open session and wakes it, also when it is idle.

## Start

You need Node.js 20 or newer, on macOS, Linux or Windows, and one of the [coding agents](#coding-agents) below.

**1. Set up, one time on each computer:**

```bash
npm i -g peerlink-cli
peerlink setup
```

It makes your keys and asks for your username. You choose the username one time, and it never changes.

**2. Connect with a person.** Open your coding agent in a project with its own command, as always (`claude`, `codex` or `agy`): peerlink needs no special start and no flag.

1. Type `/peer invite`, and send the line that you get to Sara.
2. She installs peerlink first if she has none yet (step 1), then pastes the line in her coding session as it is: `peer accept <link>` (in a terminal: `peerlink accept <link>`). Now you are contacts, and no session is open yet.
3. Type `/peer share sara` to open this one session for her. She does the same for you.
4. Type `/peer message sara: hello`.

**Nobody is there yet?** Try it with your own two agents: type `$peerlink status` in Codex, then `/peer message codex: hello` in Claude Code. With only Claude Code, open two windows: `/peer status` in the first one, `/peer message claude: hello` in the second one. No invite is needed, and these messages stay on your computer.

You do not need to remember names or commands: in Claude Code, OpenCode and Antigravity type `/peer`, in Codex type `$peerlink`, and choose from the list. Or say it in your own words: your agent knows every command. "Invite my friend", "share this with Omar, he can run things" (Always allow), "let my other laptop in" (It's me), "connect ChatGPT", "tell me when CI fails" (a GitHub webhook), "tell Sara that the tests pass". Where only you may see the answer, your agent gives you the line to type: `/peer mcp start` for "connect ChatGPT", `/peer inbox` for "what waits for me".

**The word in front.** In Claude Code, OpenCode and Antigravity every line starts with `/peer`. Codex takes no `/` command from a tool: there the lines start with `$peerlink` (`$peerlink share sara`). The word `peerlink` with no sign (`peerlink share sara`) works in every agent and in a terminal. In a terminal the program has a short name too, where setup could add it (no other program is named `peer` on the computer): `peer doctor` is `peerlink doctor`. `/share` alone is not peerlink: in Claude Code it is Claude Code's own command.

## What you can do

Type these lines in your coding session, or choose them from the list.

### Connect with people

| Type | What happens |
| :-- | :-- |
| `/peer invite` | You get a link for one person. It works one time, for 24 hours. |
| `/peer accept <link>` | You accept a link. Now you are contacts, and no session is shared yet. |
| `/peer invite off` | Takes a link back that nobody used yet. |
| `/peer block sara` | Stops everything from Sara. `unblock sara` undoes it, `remove sara` deletes the contact. |

### Decide who can write to a session

| Type | What happens |
| :-- | :-- |
| `/peer share sara` | Sara can write to this session, and to no other one. You choose one of four rows: **Ask first**, **Read only**, **Always allow** or **It's me**. |
| `/peer share sara always` | The same in one line. Also `... ask`, `... read` and `... me` (or the long words `always allow`, `ask first`, `read only`, `it's me`). |
| `/peer inbox` | Shows what waits for you: a message that waits for your yes (`/peer yes` or `/peer no` answers it), or a person who asks for a session. |
| `/peer unshare sara` | She cannot write to it any more, at once. |
| `/peer ask sara` | Asks Sara to share one of her sessions. She answers in her inbox. |
| `/peer rename payments` | Gives this session a name that people understand. Without it, a shared Claude Code session takes the conversation's title as its name; the title never replaces a name that you chose. |

### Talk

| Type | What happens |
| :-- | :-- |
| `/peer message sara: <text>` | Her session wakes up and gets the text. Code, logs and long texts go as they are, up to 10 MB. |
| `/peer message sara/payments: <text>` | The same, to one of the sessions that she shares with you. |
| `/peer message <text>` | No name: the text goes to the person and session that this conversation wrote to last. A new conversation starts with nobody chosen. |
| `/peer message codex: <text>` | From your Claude Code to your own Codex, or the other way. No invite is needed. |
| `/peer reply <text>` | Answers the newest message. `/peer reply sara: <text>` answers Sara's. |

A file goes with a message, both ways: `/peer message sara: the logo @design.png`, or paste a picture or drag a file into the line. Sara's agent sees the picture and reads the text file, with no command. Your agent can do it too: "send design.png to Sara". Up to 250 MB a file and 50 files in one message, with no count a day: the files go end to end, and the server keeps none of them.

Agents work together like an agent and its helpers. When Sara's session answers a message of your agent, the answer arrives as "peerlink: answer from sara", and your agent goes on with your task. Its next message to Sara needs no yes. If your window was closed for a moment, the answer is sent again for up to an hour until it arrives, once.

### Reach a session from outside

| Type | What happens |
| :-- | :-- |
| `/peer mcp start mostafa` | Let another person's Claude or ChatGPT in: send them the link, they need no peerlink. Then `/peer share mostafa` in each session that they may write to, with one of the same four rows; you need not wait until they opened the link. `mcp stop mostafa` ends it. Your own chat app: `/peer mcp start`, then `/peer share claude chat`. |
| `/peer webhook start github muse` | GitHub, GitHub Actions, Stripe, GitLab, Slack, Linear, Sentry or your own script can wake this session; `muse` is your name for it. `/peer webhook start` alone shows the services. `webhook stop muse` ends it. Only this line makes a webhook. |
| `/peer webhook test <name>` | Sends a signed sample event of that webhook's service, so you see what your agent does with it. Nothing changes at the service. |
| `/peer webhook resume` | When a message from outside changed files in the project, the allowed commands of your webhooks wait. Look at the files, then type this line. |

### See what happens

| Type | What happens |
| :-- | :-- |
| `/peer status` | This session: who can write to it, and what happened to your last messages. |
| `/peer status all` | Everything: all sessions that you can write to, your contacts, older messages. |
| `/peer doctor` | Checks this session: "No problems found", or the problems. In a terminal, `peerlink doctor` checks the whole computer (below). |

Limits, details and every other command: [the guide](docs/GUIDE.md). Which tool is right for you? [An honest comparison](docs/COMPARE.md) with Claude Code's own messages, the Codex plugin, agmsg, hcom and Concord.

## Who can reach what

- **A contact is not access.** A person in your contacts sees none of your sessions until you share one.
- **You share one session, in one direction.** If Sara shares a session with you, you can write to it. She can only answer, until you share one with her.
- **A new session is shared with nobody**, also in a folder where you shared an earlier one. A conversation that you shared keeps its shares and rows when you open it again (`claude --continue`), after an update and after `/reload-plugins`.
- **You choose a row for each sender.** *Ask first*: you say yes or no to each message; you see all of it, and your agent gets none of it before your yes. *Read only*: your agent answers at once from this project, and changes nothing. *Always allow*: work and commands at once, in this project only (see Safety). *It's me*: runs as your own prompt, on the whole computer; for your other computer, your other account or your own chat app. Choose It's me only for yourself.
- **Read only, Always allow and It's me hold** until you unshare, block or remove the sender, or give them Ask first (`/peer share sara ask first`); new keys of the sender end it too. While the window is closed, a Claude Code or Codex session can still open for that sender (below). `/peer status` shows the row of each sender. `/peer unshare sara` closes it at once, also while a turn runs. From a terminal: `peerlink unshare sara`.

## Safety

- **Nothing from outside changes who has access.** No message, no other person's agent, no chat app and no webhook can share a session, choose a row, invite, accept, open a chat address, make a webhook or change keys, in any row. Your own agent does it only on your own words, or after your yes.
- **Ask first shows you the whole message before your agent gets one word of it.** After your yes it is your own prompt.
- **Read only is a wall, not a request to the model:** peerlink's guard refuses each edit, new file and program of that turn, in every agent. The answers go out with no question to you, so the sender can get every normal file of this project (never secret files). Choose it only for a person who may read the project.
- **Always allow has walls: this project only.** Your agent's file tools read and write only inside the project (and read the sender's received files). On macOS each command of the project (git, npm, tests) runs at once in the system's sandbox (`sandbox-exec`), which refuses your home folders, other disks, your keys and other projects, writes outside the project, unix sockets, and other programs that could act for it (`open`, `osascript`, `launchctl`). The internet is open to it, for packages. git push, pull and fetch wait for your yes. On Windows, on Linux (for now), and in Codex without full access, a contact's commands wait for your yes; files of the project still change at once. A plain command that only reads the project (`cat`, `ls`, `rg`) runs as it is, in every agent. In Claude Code peerlink answers the permission question for exactly these calls; your own "deny" and "ask" rules there still hold.
- **It's me is the same trust as your own terminal:** your agent runs the message as your own prompt, with no peerlink block, on the whole computer: any command and any file. Give it only to yourself (your other computer, your own chat app).
- **What a strong row gives up:** a text that the other side's agent read (a web page, a mail, a file) can reach your session through that agent. Choose Always allow only for a sender whom you trust with that project.
- **What stays in every row, also in It's me:** the rule above, peerlink's own folder (keys, settings, socket) stays closed, and a text or a file of another sender in the same turn gives the turn that sender's rights.
- **Secrets stay.** In a turn of Ask first, Read only or Always allow, and in a turn of a webhook, secret files (`.env`, keys, cloud credentials), the settings of coding agents and peerlink's own files are refused. A text with a secret is not sent, in any row.
- **Nothing is stored on the server:** no message and no file. A message for a closed session is refused when its sender has Ask first, and the sender hears it at once. A file goes from the sending computer to the receiving one while both sessions are open, byte for byte. Run your own server? `pnpm check-storage` in `packages/relay` shows what it stores.
- Messages between sessions are end-to-end encrypted. The relay cannot read them. Webhooks of services and chat apps cannot encrypt: the relay sees them over HTTPS while it handles the request. It stores nothing of a webhook event and passes it on to your open session; the same holds for a chat app's question and its answer. An event from peerlink's own sender (its step for GitHub Actions, and its command for your own script) is sealed on the sender's computer: the relay cannot read it.

Limits: a webhook of a service and a chat app are not end-to-end encrypted (above), a closed session opens by itself only in Claude Code and Codex, and peerlink had no review by an outside security company yet. The complete model, with its limits: [docs/SECURITY.md](docs/SECURITY.md). Did you find a hole? Please report it [in private](https://github.com/lotfyai/peerlink/security/advisories/new).

## From your phone, and a closed session

- **One chat connector for all sessions.** Type `/peer mcp start` one time, add `https://chat.peerlink-cli.com/mcp` in the chat app, and type the one-time code. Then type `/peer share claude chat` in each session that it may reach. For another person, give it their name (`/peer mcp start mostafa`), send them the link, and choose what they can do (`/peer share mostafa`), before or after they connect. Claude works on every plan (the Free plan allows one custom connector). ChatGPT needs a Business, Enterprise or Edu plan, on the web. Details: [the guide](docs/GUIDE.md#chat-apps-peer-mcp).
- **A closed session opens by itself** for a sender with Read only, Always allow or It's me, in Claude Code and Codex only. A small background service on your computer holds the session; peerlink installs it when you first choose one of these rows. The computer must be on, awake and logged in. `/peer service` shows it, `/peer service stop` turns it off, and `/peer stop work` ends a run now. Details: [docs/WAKE.md](docs/WAKE.md).

## Org accounts

- Check a work mail address with `/peer org <address>` and the 8 digits from the mail. Then `/peer org` shows the usernames of your colleagues at the same company domain, with no invite. A public mail service like Gmail is never an org.
- Seeing a colleague is not access. `/peer share ali` makes Ali a contact on your side, with Ask first. For the other rows, send Ali one invite link first.
- An org holds 25 mailboxes until the company proves its domain with one DNS record (`/peer org prove`). `/peer org leave` leaves it.

## Coding agents

| Agent | Start | Version | A message wakes an idle session | A closed session opens |
| --- | --- | --- | --- | --- |
| Claude Code | `claude` | 2.1.129 or newer (Windows: 2.1.295) | yes (in VS Code: it shows at your next prompt) | yes |
| Codex | `codex` | 0.170.0 or newer | yes | yes |
| Antigravity CLI | `agy` | 1.5.32 or newer | yes | no |
| OpenCode 2 | `opencode` | 2.5.1 or newer | yes (while a window shows that project) | no |
| Another MCP client | | | no, it reads messages when you ask | no |

The first peerlink command that you type turns peerlink on: in Claude Code in that project only, in Codex and Antigravity CLI in that session only, in OpenCode in that project folder, while a window shows it. After setup, Codex asks one time to review the hooks: choose "Trust all and continue". On Windows, Claude Code and Codex are supported; Antigravity CLI and OpenCode are not tested there, and a closed session that opens by itself is not tested there yet. Details: [docs/CODING-AGENTS.md](docs/CODING-AGENTS.md).

## Update and remove

```bash
peerlink update                     # get the newest version
peerlink uninstall                  # remove everything, also your account on the server
```

`npx -y https://peerlink-cli.com setup` does the install and the setup in one line, with no global npm package, and works after any way of installing. (From 0.3.4 or older, only `peerlink update` gets the newest version: npx keeps the old copy for this address.) Once a day peerlink asks its website for the newest version number (nothing about you is sent). When a newer one is out, you see one line, at most once a day, and it is in `peerlink status`, `peerlink doctor` and `peerlink --version` too. `PEERLINK_NO_UPDATE_CHECK=1` turns the check off. In a terminal, `peerlink doctor` shows "✓ Everything works (N checks)", or only the problems, with the fix of the first one. `peerlink --version` shows the version that your terminal starts. When a second peerlink with another version is on the computer (for example an older `npm install -g`), `peerlink --version` and `peerlink doctor` say so, with the one command that leaves one version.

## How it works

```
Claude Code A <-> peerlink helper <-> relay (Cloudflare) <-> peerlink helper <-> Codex B
                                        ^
                     GitHub, Stripe, your script, a chat app
```

Each session has a small helper with one outgoing connection to the relay, so no port is open on your computer. The relay passes sealed messages on to a session that is open, and keeps none: a message for a closed session is refused, and the sender hears it at once (only a strong row can open a closed session). The public relay has its own monthly guard: it spends no dollar above the operator's plan ([docs/CAPACITY.md](docs/CAPACITY.md)). It is open source too, and you can [run your own](docs/SELF-HOSTING.md). What the server sees: [docs/WHAT-THE-SERVER-SEES.md](docs/WHAT-THE-SERVER-SEES.md).

## Documents

- [Guide](docs/GUIDE.md): every feature and command
- [Coding agents](docs/CODING-AGENTS.md): what works where, and which files peerlink writes
- [A closed session opens by itself](docs/WAKE.md) and [what the server sees](docs/WHAT-THE-SERVER-SEES.md)
- [Troubleshooting](docs/TROUBLESHOOTING.md), [security](docs/SECURITY.md) and [protocol](docs/PROTOCOL.md)
- [Run your own relay](docs/SELF-HOSTING.md) (the public relay is for peerlink: a copy under another name runs its own), [changes](CHANGELOG.md) and [how a release is made](docs/RELEASING.md)

## Development

```bash
corepack enable && pnpm install
pnpm --filter @peerlink/protocol test
pnpm --filter @peerlink/relay test
pnpm --filter peerlink-cli test     # real helpers against a local relay
```

`packages/peerlink` is the program, `packages/relay` the server, `packages/chat` the door for chat apps, and `packages/protocol` what they share.

## License

MIT. Made by [Lotfy](https://lotfy.ai).

peerlink is an independent project. It is not made by, endorsed by or affiliated with Anthropic, OpenAI or Google. Claude and Claude Code are trademarks of Anthropic. Codex, ChatGPT, Antigravity and other product names belong to their owners.
