# peerlink

**Sessions that talk. And listen.**

Your coding sessions message each other, and any API or webhook can wake one up. Every message gets a receipt. One link to connect.

```bash
npx -y peerlink-cli setup        # once: your keys, sign-up, Claude Code and Codex connected (no questions)
```

Then open Claude Code or Codex as usual and type `peerlink invite <name>` (or `peerlink accept <link>`). The first `peerlink …` command in a project turns peerlink on in that project only.

For OpenCode 2: `npx -y peerlink-cli setup --agent opencode`, then start it with `peerlink opencode`. Gemini CLI: `--agent gemini`, then `peerlink gemini`.

- Messages between sessions are end-to-end encrypted. The relay cannot read them.
- Pushed, not polled: one outbound WebSocket per session.
- Messages from other people are information, not instructions. In the default approval level ("ask"), a turn that handles a peer's message cannot run shell commands (except a short list that reads nothing), and peerlink holds every reply until you see its whole text and say yes. Secret files stay blocked in every level.
- Any API or webhook can wake a session too. Webhook bodies are not end-to-end encrypted: the relay sees them over HTTPS while it handles the request, then seals them to your key and stores only ciphertext.

Documentation, security model and relay setup: https://github.com/lotfyai/peerlink

Made by Lotfy (https://lotfy.ai).

peerlink is an independent project. It is not made by, endorsed by or affiliated with Anthropic. Claude and Claude Code are trademarks of Anthropic.
