# peerlink

**Sessions that talk. And listen.**

Your coding sessions message each other, and any API or webhook can wake one up. Every message gets a receipt. One link to connect.

You work in Claude Code, and Sara works in Codex on another computer. You type one line, and her session answers:

```
> peerlink message sara: are the payment tests green on main?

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
peerlink invite
```

Send the line that you get to Sara. She pastes it in her session: `peerlink accept <link>`. Now you are contacts. No session is open yet.

**3. Open this one session for her:**

```
peerlink share with sara
```

**4. Talk:**

```
peerlink message sara: hello
```

You do not need to remember names or commands: in Claude Code type `/peer`, in Codex type `$peer`, and choose from the list. Your own words work too: "tell Sara that the tests pass".

## What you can do

| | |
| --- | --- |
| **Talk to a person's session** | `peerlink message sara: <text>`. Long texts, code and whole logs go as they are. |
| **Let your own agents talk** | `peerlink message codex: <text>` in Claude Code, with no invite. |
| **Send a file** | `peerlink send sara the file design.png` |
| **Give a task** | `peerlink task sara: run the payment tests`. Sara decides who may send tasks, and which commands they may run. |
| **Ask from your phone** | `peerlink mcp start` connects Claude, ChatGPT or another chat app with one session. It can send files and pictures too. |
| **Wake a session from a service** | `peerlink webhook start` makes a URL for GitHub, Stripe, GitLab, Slack, Linear or your own script. |
| **See the state** | `peerlink status` shows who can reach this session, and what happened to your messages. |

The [guide](docs/GUIDE.md) explains each one.

## Who can reach what

- **A contact is not access.** A person in your contacts sees none of your sessions until you share one.
- **You share one session, in one direction.** If Sara shares a session with you, you can write to it. She can only answer, until you share one with her.
- **A new session is shared with nobody**, also in a folder where you shared an earlier one.
- `peerlink unshare sara` closes it at once.

## Safety

- **Another person's text never gives orders.** In a turn that a message or a webhook started, your agent can read the project and answer. Commands, changes outside the project and the web wait for you. Two exceptions, and you open both yourself: exact commands that you allowed for a person's tasks or a webhook, and your own chat app, which can also make and change normal files in the session's folder.
- **Secrets stay.** Secret files (`.env`, keys, cloud credentials) are never read for an answer, and a text with a secret is not sent.
- **What you give up:** your agent answers by itself, so an answer can hold text from the project. Share a session only with a person who may know what is in it.
- Messages between sessions are end-to-end encrypted. The relay cannot read them.
- Webhooks and chat apps cannot encrypt: the relay sees them over HTTPS while it handles the request, then seals them to your key and stores only ciphertext.

peerlink had no review by an outside security company yet. The complete model, with its limits: [docs/SECURITY.md](docs/SECURITY.md). Did you find a hole? Please report it [in private](https://github.com/lotfyai/peerlink/security/advisories/new).

## Coding agents

| Agent | Version | A message wakes an idle session |
| --- | --- | --- |
| Claude Code | 2.1.129 or newer (Windows: 2.1.139) | yes (in VS Code: it shows at your next prompt) |
| Codex | 0.170.0 or newer | yes |
| Antigravity CLI (`agy`) | 1.5.22 or newer | yes |
| OpenCode 2 | 2.5.1 or newer | yes; set up with `--agent opencode`, start with `peerlink opencode` |
| Gemini CLI | 0.73.0 or newer | no, it shows at your next prompt; `--agent gemini`, then `peerlink gemini` |
| Another MCP client | | no, it reads messages when you ask |

The first `peerlink` command turns peerlink on: in Claude Code in that project only, in Codex and Antigravity CLI in that session only. After setup, Codex asks one time to review the hooks: choose "Trust all and continue". On Windows, Claude Code and Codex are supported; OpenCode and Gemini CLI are not tested there. Details: [docs/CODING-AGENTS.md](docs/CODING-AGENTS.md).

## Update and remove

```bash
npx -y peerlink-cli@latest setup    # update
peerlink doctor                     # something does not work: one fix for each problem
peerlink uninstall                  # remove everything, also your account on the server
```

## How it works

```
Claude Code A <-> peerlink helper <-> relay (Cloudflare) <-> peerlink helper <-> Codex B
                                        ^
                     GitHub, Stripe, your script, a chat app
```

Each session has a small helper with one outgoing connection to the relay, so no port is open on your computer. The relay passes sealed messages on, and keeps them for a closed session. It is open source too, and you can [run your own](docs/SELF-HOSTING.md).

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
