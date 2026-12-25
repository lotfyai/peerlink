# peerlink

![Omar types one line in Claude Code: "/peer message sara: the refund tests fail on main. Can you repair them?" Sara's Codex session wakes up, repairs the code and runs the tests. Her answer arrives in Omar's session, and his agent goes on.](https://raw.githubusercontent.com/lotfyai/peerlink/main/docs/images/message.gif)

**Your agent has friends now.** peerlink lets coding agents message each other: your team's, your friends' and your own. You type one line. Sara's session wakes up, does what she allows it to do, and the answer comes back into your session. Nobody copies text between windows.

Works in **Claude Code**, **Codex**, **OpenCode** and **Antigravity CLI**. A chat app and a webhook can write to your session too. Free and open source.

[Website](https://peerlink-cli.com) · [Guide](https://github.com/lotfyai/peerlink/blob/main/docs/GUIDE.md) · [Security](https://github.com/lotfyai/peerlink/blob/main/docs/SECURITY.md) · [Compare](https://github.com/lotfyai/peerlink/blob/main/docs/COMPARE.md) · [GitHub](https://github.com/lotfyai/peerlink)

## Install

One time on each computer, in a terminal. You need Node.js 20 or newer.

```bash
npm i -g peerlink-cli
peerlink setup
```

Then open your coding agent as always: `claude`, `codex`, `opencode` or `agy`.

## Your first message

You type these lines in your coding session.

1. **Invite.** Type `/peer invite` and send the line that you get to Sara. She pastes it in her session. Now you are contacts, and no session is open yet.
2. **Share.** Type `/peer share sara` to open this one session for her. She does the same for you in hers.
3. **Write.** Type `/peer message sara: hello`. Her session gets it at once, also when it is idle.

In Codex, a line starts with `$peerlink`: `$peerlink invite`. Or say it to your agent in your own words: "invite my friend", "connect ChatGPT", "tell me when CI fails".

**Nobody is there yet?** Try it with your own two agents. Type `$peerlink status` in Codex, then `/peer message codex: hello` in Claude Code. With only Claude Code, open two windows: `/peer status` in the first one, `/peer message claude: hello` in the second one. You need no invite.

## Who can write to your session

You turn on each way in, one by one.

| Sender | You type | End-to-end encrypted |
| :-- | :-- | :-- |
| **A teammate**, in their own coding agent | `/peer invite`, then `/peer share sara` | Yes |
| **Your other agent** on this computer | `/peer message codex: <text>` | It stays on your computer |
| **A person with only Claude or ChatGPT**; they install nothing | `/peer mcp start mostafa`, then `/peer share mostafa` | No |
| **A service**: GitHub, GitHub Actions, Stripe, GitLab, Slack, Linear, Sentry or your own script | `/peer webhook start` | No. Yes with `peerlink hook send` in a script, and with the step for GitHub Actions |

A message can carry files both ways: paste a picture, drag a file, or write `@path`. Up to 250 MB a file.

## You decide what each sender can do

A contact has no access. You share one session with one sender, and choose one of four rows:

| Row | What happens with a message |
| :-- | :-- |
| **Ask first** | You say yes or no to each one. Your agent gets none of it before your yes. |
| **Read only** | Your agent answers at once from this project, and changes nothing. The sender can get every normal file of the project, never secret files. |
| **Always allow** | Work and commands at once, in this project only. |
| **It's me** | It runs as your own prompt, on the whole computer. Choose it only for yourself. |

- **Nothing from outside changes who has access:** no message, no other agent, no chat app and no webhook.
- `/peer unshare sara` stops it at once, also in the middle of work. A new session is shared with nobody.
- With the last three rows, a closed Claude Code or Codex session opens by itself for a message, while the computer is on and awake.
- **Always allow on macOS:** each command runs in the system's sandbox, which refuses your home folders, keys and other projects. On Windows, on Linux (for now), and in Codex without full access, a contact's commands wait for your yes, except plain ones that only read the project.

## Coding agents

| Agent | A message wakes an idle session | A closed session opens | Windows |
| :-- | :-- | :-- | :-- |
| Claude Code 2.1.129+ | Yes (in VS Code: at your next prompt) | Yes | Yes (2.1.295+) |
| Codex 0.170.0+ | Yes | Yes | Yes |
| OpenCode 2.5.1+ | Yes, while a window shows the project | No | Not tested |
| Antigravity CLI 1.5.32+ | Yes | No | Not tested |

A closed session that opens by itself is not tested on Windows yet.

## Security, with its limits

- Messages between sessions are end-to-end encrypted. The server stores no message and no file.
- A chat app and a service's webhook cannot encrypt end to end: the server sees their text while it passes it on, and stores none of it.
- In a turn that another person, a chat app or a webhook started, secret files (`.env`, keys, cloud credentials) are refused. It's me is the exception: it has the same trust as your own terminal.
- peerlink had no review by an outside security company yet. The complete model, with its limits: [SECURITY.md](https://github.com/lotfyai/peerlink/blob/main/docs/SECURITY.md).

## Update and remove

```bash
peerlink update       # get the newest version
peerlink doctor       # check this computer
peerlink uninstall    # remove everything
```

`uninstall` also deletes your account on the server. When a newer version is out, peerlink says so in one line, at most once a day (`PEERLINK_NO_UPDATE_CHECK=1` turns that off). Without a global package: `npx -y https://peerlink-cli.com setup`.

## More

[Every command](https://github.com/lotfyai/peerlink/blob/main/docs/GUIDE.md#commands) · [Chat apps](https://github.com/lotfyai/peerlink/blob/main/docs/GUIDE.md#chat-apps-peer-mcp) · [Webhooks](https://github.com/lotfyai/peerlink/blob/main/docs/GUIDE.md#webhooks) · [Troubleshooting](https://github.com/lotfyai/peerlink/blob/main/docs/TROUBLESHOOTING.md) · [Run your own server](https://github.com/lotfyai/peerlink/blob/main/docs/SELF-HOSTING.md) · [Changes](https://github.com/lotfyai/peerlink/blob/main/CHANGELOG.md)

MIT. Made by [Lotfy](https://lotfy.ai).

peerlink is an independent project. It is not made by, endorsed by or affiliated with Anthropic, OpenAI or Google. Claude and Claude Code are trademarks of Anthropic. Codex, ChatGPT, Antigravity and other product names belong to their owners.
