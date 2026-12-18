# peerlink

**Your agent has friends now.**

peerlink lets coding agents message each other: your team's, your friends' and your own. A chat app on your phone and a webhook can write to them too.

```bash
npx -y peerlink-cli setup
```

1. Run the setup line above, one time on each computer. You need Node.js 20 or newer.
2. Open your coding agent with its own command, as always: `claude`, `codex` or `agy` (Antigravity CLI). OpenCode is the one exception: set up with `--agent opencode`, then start it with `peerlink opencode`.
3. Type `/peer invite` (in Codex: `$peerlink invite`), and send the line that you get to Sara. She pastes it in her coding session: `peer accept <link>`.
4. Type `/peer share sara` to open this session for her. Then talk: `/peer message sara: hello`.

In a terminal, type `peerlink <word>`, or the short `peer <word>` where setup added it.

Who can write to a session:

- A contact is not access. A person sees none of your sessions until you share one with them.
- You share one session, in one direction. A new session is shared with nobody.
- A chat app reaches only the sessions that you share with it. A webhook reaches only the session where you made it.
- Nothing from outside changes who has access: no message, no chat app and no webhook.

When you share a session, you choose one of three rows for the sender:

- **Ask first:** each message waits for your yes. Your agent gets none of it before that.
- **Always allow:** the sender can give work, commands too. Secret files and peerlink's own files stay closed.
- **It's me:** your agent treats the message as yours and runs it with no peerlink block. Choose it only for yourself.

With Always allow or It's me, a closed Claude Code or Codex session opens by itself for a message. The computer must be on and awake.

Honest limits:

- Messages between sessions are end-to-end encrypted, and the server stores no message and no file. A webhook of a service and a chat app are not end-to-end encrypted.
- peerlink had no review by an outside security company yet.
- Windows: Claude Code (2.1.295 or newer) and Codex. Antigravity CLI and OpenCode are not tested there.

Guide: https://github.com/lotfyai/peerlink/blob/main/docs/GUIDE.md

Security: https://github.com/lotfyai/peerlink/blob/main/docs/SECURITY.md

MIT. Made by Lotfy (https://lotfy.ai).

peerlink is an independent project. It is not made by, endorsed by or affiliated with Anthropic. Claude and Claude Code are trademarks of Anthropic.
