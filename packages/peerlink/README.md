# peerlink

**Sessions that talk. And listen.**

Your coding sessions message each other, and any API or webhook can wake one up. Every message gets a receipt. One link to connect.

```bash
npx -y peerlink-cli setup
```

Then, in Claude Code or Codex, in your project:

```
peerlink invite                    a link for one person
peerlink share with sara           Sara can write to this session
peerlink message sara: hello       her session wakes up and answers
```

- Works with Claude Code, Codex, Antigravity CLI and OpenCode 2, on macOS, Linux and Windows (Windows: Claude Code and Codex).
- A contact sees none of your sessions until you share one. A new session is shared with nobody.
- Messages between sessions are end-to-end encrypted. The relay cannot read them. Webhooks of services and chat apps cannot encrypt: the relay sees them over HTTPS while it handles the request. It stores nothing of a webhook event and passes it on to your open session; a chat question it seals to your key and stores only ciphertext. An event from peerlink's own sender (its step for GitHub Actions, and its command for your own script) is sealed on the sender's computer: the relay cannot read it.
- A person with access to a session can ask for work on its files; commands wait for you. Secret files are never read or sent.

Guide, security model and source: https://github.com/lotfyai/peerlink

MIT. Made by Lotfy (https://lotfy.ai).

peerlink is an independent project. It is not made by, endorsed by or affiliated with Anthropic. Claude and Claude Code are trademarks of Anthropic.
