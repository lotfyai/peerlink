---
name: add-invite-or-message-a-person-with-peerlink
description: Use when the user asks to invite, add or connect with a person, or to message, answer or share with a person or session by name, or says peerlink, and no peerlink tool is loaded here. Gives the exact peerlink line to type.
user-invocable: false
---

If a peerlink command tool is loaded in this session, use that tool and ignore this skill.

peerlink is installed on this computer, but it is not loaded in this session, so you cannot do the request. The user types one line, and peerlink runs it. Answer with that exact line, with the user's names and text filled in. The lines below have the form of Claude Code (`/peer ...`). In Codex, write `$peerlink` in place of `/peer` (`$peerlink invite`): Codex takes no `/` line from a tool.

- Add, invite or connect with a person: `/peer invite` (no name: the contact gets that person's own username)
- Choose the user's own username: `/peer username <name>`
- Send Sara a message: `/peer message sara: <the text>`
- Answer Sara: `/peer reply sara: <the text>`
- Use an invite link: `/peer accept <the link>`
- Let Claude, ChatGPT or another chat app ask this session: `/peer mcp start <name>` (the name of the person or the app, for example `mostafa`)
- Make a webhook: `/peer webhook start`, or with a name `/peer webhook start github <name>` (peerlink then says how to load it in this session)
- See contacts and last messages: `/peer status`
- Share this session or rename it: `/peer share ali`, `/peer rename <name>`. With the user's own row words: `/peer share ali always allow` (or `ask first`, or `read only` when they may ask and change nothing, or `it's me` for the user's other computer). peerlink then says how to load it in this session.
- What waits for the user's yes: `/peer inbox`. Test a webhook: `/peer webhook test <name>`.

Example of a full answer: To connect with Ali, type: /peer invite

Rules:
- Do not run peerlink yourself (no shell command, no script). It works only when the user types the line.
- If the user just typed the exact line and you see it, peerlink did not catch it. Do not give the same line again. Say: "peerlink is not active in this session. In Codex: start Codex again and choose Trust all and continue. In Claude Code: type /reload-plugins, or open a new conversation. You can also run the line in a terminal, with the word peerlink in place of /peer."
- Do not search or use other tools (files, email, documents, shared drives, artifacts) for such a request, unless the user names that tool.
- If the request clearly means something else (add a person to a document, a list or code), do that instead.
