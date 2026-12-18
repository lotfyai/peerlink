# peerlink

**Sessions that talk. And listen.**

Your coding sessions message each other, and any API or webhook can wake one up. Every message gets a receipt. One link to connect.

You work in Claude Code, and Sara works in Codex on another computer. You type one line, and her session answers:

```
> /peer message sara: are the payment tests green on main?

  peerlink: new message from sara · payments: "2 of 48 fail, both in refunds. I am on it."
```

Nobody copies text between windows, and nothing polls: a message is pushed into the open session and wakes it, also when it is idle.

> Version 0.3 is in test now, and this page describes it. Until it is released, write `npx -y peerlink-cli@next setup`.

## Start

You need Node.js 20 or newer, on macOS, Linux or Windows, and one of the [coding agents](#coding-agents) below.

**1. Set up, one time on each computer:**

```bash
npx -y peerlink-cli setup
```

It makes your keys and asks for your username. You choose the username one time, and it never changes.

**2. Open your coding agent in a project, and connect with a person:**

```
/peer invite
```

Send the line that you get to Sara. She runs the setup line first if she has no peerlink yet, then pastes the line in her coding session as it is: `peer accept <link>` (in a terminal: `peerlink accept <link>`). Now you are contacts. No session is open yet.

**3. Open this one session for her:**

```
/peer share sara
```

**4. Talk:**

```
/peer message sara: hello
```

You do not need to remember names or commands: in Claude Code, OpenCode and Antigravity type `/peer`, in Codex type `$peerlink`, and choose from the list. Your own words work too: "tell Sara that the tests pass".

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
| `/peer share sara` | Sara can write to this session, and to no other one. You choose one of three rows: **Ask first**, **Always allow** or **It's me**. |
| `/peer share sara always` | The same in one line. Also `... ask` and `... me` (or the long words `always allow`, `ask first`, `it's me`). |
| `/peer inbox` | Shows what waits for you: a message that waits for your yes (`/peer yes` or `/peer no` answers it), or a person who asks for a session. |
| `/peer unshare sara` | She cannot write to it any more, at once. |
| `/peer ask sara` | Asks Sara to share one of her sessions. She answers in her inbox. |
| `/peer rename payments` | Gives this session a name that people understand. |

### Talk

| Type | What happens |
| :-- | :-- |
| `/peer message sara: <text>` | Her session wakes up and gets the text. Code, logs and long texts go as they are, up to 10 MB. |
| `/peer message sara/payments: <text>` | The same, to one of the sessions that she shares with you. |
| `/peer message <text>` | No name: the text goes to the person and session that this conversation wrote to last. A new conversation starts with nobody chosen. |
| `/peer message codex: <text>` | From your Claude Code to your own Codex, or the other way. No invite is needed. |
| `/peer reply <text>` | Answers the newest message. `/peer reply sara: <text>` answers Sara's. |

Your agent can send files too. Ask it in your own words: "send design.png to Sara".

### Reach a session from outside

| Type | What happens |
| :-- | :-- |
| `/peer mcp start` | Connect Claude, ChatGPT or another chat app, one time. Then `/peer share claude chat` in each session that it may write to, also from your phone, with one of the same three rows. `mcp stop <name>` disconnects it. |
| `/peer webhook start` | GitHub, GitHub Actions, Stripe, GitLab, Slack, Linear or your own script can wake this session. `webhook stop` ends it. |

### See what happens

| Type | What happens |
| :-- | :-- |
| `/peer status` | This session: who can write to it, and what happened to your last messages. |
| `/peer status all` | Everything: all sessions that you can write to, your contacts, older messages. |
| `/peer doctor` | Finds a problem and gives one fix for it. |

Limits, details and every other command: [the guide](docs/GUIDE.md).

## Who can reach what

- **A contact is not access.** A person in your contacts sees none of your sessions until you share one.
- **You share one session, in one direction.** If Sara shares a session with you, you can write to it. She can only answer, until you share one with her.
- **A new session is shared with nobody**, also in a folder where you shared an earlier one.
- **You choose a row for each sender.** *Ask first*: each message waits, you see all of it, and your agent gets none of it before your yes. *Always allow*: another person may give work, and it is done at once. *It's me*: your other computer, your other account or your own chat app; your agent knows that you write.
- **Always allow and It's me end when the session ends.** The share stays, and you are asked first again.
- `/peer unshare sara` closes it at once, also while a turn runs. From a terminal: `peerlink unshare sara`.

## Safety

- **Nothing from outside changes who has access.** No message, no other person's agent, no chat app and no webhook can share a session, choose a row, invite, accept, open a chat address, make a webhook or change keys, in any row. Your own agent does it only on your own words, or after your yes.
- **Ask first shows you the whole message before your agent gets one word of it.** After your yes it is your own prompt.
- **What a strong row gives:** with Always allow or It's me, the other side can do in that session what you can do, commands too. A text that the other side's agent read (a web page, a mail, a file) can reach your session through that agent. Choose a strong row only for a sender whom you trust with that project.
- **Secrets stay.** Secret files (`.env`, keys, cloud credentials), the settings of coding agents and peerlink's own files are refused for every message, and a text with a secret is not sent.
- Messages between sessions are end-to-end encrypted. The relay cannot read them.
- Webhooks of services and chat apps cannot encrypt: the relay sees them over HTTPS while it handles the request. It stores nothing of a webhook event and passes it on to your open session; the same holds for a chat app's question and its answer. An event from peerlink's own sender (its step for GitHub Actions, and its command for your own script) is sealed on the sender's computer: the relay cannot read it.

peerlink had no review by an outside security company yet. The complete model, with its limits: [docs/SECURITY.md](docs/SECURITY.md). Did you find a hole? Please report it [in private](https://github.com/lotfyai/peerlink/security/advisories/new).

## Coding agents

| Agent | Version | A message wakes an idle session |
| --- | --- | --- |
| Claude Code | 2.1.129 or newer (Windows: 2.1.295) | yes (in VS Code: it shows at your next prompt) |
| Codex | 0.170.0 or newer | yes |
| Antigravity CLI (`agy`) | 1.5.32 or newer | yes |
| OpenCode 2 | 2.5.1 or newer | yes (while a window shows that project) |
| Another MCP client | | no, it reads messages when you ask |

Each agent starts with its own command (`claude`, `codex`, `agy`, `opencode`). The first `peerlink` command turns peerlink on: in Claude Code in that project only, in Codex and Antigravity CLI in that session only, in OpenCode in that project folder. After setup, Codex asks one time to review the hooks: choose "Trust all and continue". On Windows, Claude Code and Codex are supported; Antigravity CLI and OpenCode are not tested there. Details: [docs/CODING-AGENTS.md](docs/CODING-AGENTS.md).

## Update and remove

```bash
npx -y peerlink-cli@latest setup    # update
peerlink uninstall                  # remove everything, also your account on the server
```

## How it works

```
Claude Code A <-> peerlink helper <-> relay (Cloudflare) <-> peerlink helper <-> Codex B
                                        ^
                     GitHub, Stripe, your script, a chat app
```

Each session has a small helper with one outgoing connection to the relay, so no port is open on your computer. The relay passes sealed messages on to a session that is open, and keeps none: a message for a closed session is refused, and the sender hears it at once. It is open source too, and you can [run your own](docs/SELF-HOSTING.md).

## Documents

- [Guide](docs/GUIDE.md): every feature and command
- [Coding agents](docs/CODING-AGENTS.md): what works where, and which files peerlink writes
- [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Security](docs/SECURITY.md) and [protocol](docs/PROTOCOL.md)
- [Run your own relay](docs/SELF-HOSTING.md)
- [Changes](CHANGELOG.md) and [how a release is made](docs/RELEASING.md)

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

peerlink is an independent project. It is not made by, endorsed by or affiliated with Anthropic. Claude and Claude Code are trademarks of Anthropic.
