# Troubleshooting

`/peer doctor` prints one fix per problem. Common ones:

- *Claude Code X is too old for peerlink. Run: claude update*
- *Your organization turns Claude Code channels off.* (only when Claude Code was started with the old channel option: start `claude` as usual; peerlink needs no channels)
- *This computer has no password store … export PEERLINK_PASSPHRASE …* (headless Linux, containers; Codex passes `PEERLINK_PASSPHRASE` on to peerlink when it is set where you start Codex. Codex's background process keeps the variables of its first start: after you set a new one, run `codex app-server daemon stop`, then start Codex again)
- *Your peerlink keys are protected by the passphrase that you chose at setup, and it is not set here.* Set the same passphrase again; a new one does not open your keys.
- *The Node.js that setup used is gone …* (a Node.js update or a version switch, for example with nvm): run `npx -y peerlink-cli setup` again.
- A screen reader, or a terminal where the spinner does not work: set `PEERLINK_PLAIN=1` for plain lines.
