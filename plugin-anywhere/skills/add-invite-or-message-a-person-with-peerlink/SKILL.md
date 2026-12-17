---
name: add-invite-or-message-a-person-with-peerlink
description: Use when the user asks to invite, add or connect with a person, or to message, answer, share with or give a task to a person or session by name, or says peerlink, and no peerlink tool is loaded here. Gives the exact peerlink line to type.
user-invocable: false
---

If a peerlink command tool is loaded in this session, use that tool and ignore this skill.

peerlink is installed on this computer, but it is not loaded in this session, so you cannot do the request. The user types one line, and peerlink runs it. Answer with that exact line, with the user's names and text filled in:

- Add, invite or connect with a person: `peerlink invite` (no name: the contact gets that person's own username)
- Choose the user's own username: `peerlink username <name>`
- Send Sara a message: `peerlink message sara: <the text>`
- Answer Sara: `peerlink reply sara: <the text>`
- Give Sara a task: `peerlink task sara: <the text>`
- Use an invite link: `peerlink accept <the link>`
- Let Claude, ChatGPT or another chat app ask this session: `peerlink mcp start`
- Make a webhook: `peerlink webhook start` (peerlink then says how to load it in this session)
- See contacts and last messages: `peerlink status`
- Share this session, rename it, or allow tasks: `peerlink share with ali`, `peerlink rename <name>`, `peerlink tasks on ali`. peerlink then says how to load it in this session.

Example of a full answer: To connect with Ali, type: peerlink invite

Rules:
- Do not run peerlink yourself (no shell command, no script). It works only when the user types the line.
- If the user just typed the exact line and you see it, peerlink did not catch it. Do not give the same line again. Say: "peerlink is not active in this session. In Codex: start Codex again and choose Trust all and continue. In Claude Code: type /reload-plugins, or open a new conversation. You can also run the line in a terminal."
- Do not search or use other tools (files, email, documents, shared drives, artifacts) for such a request, unless the user names that tool.
- If the request clearly means something else (add a person to a document, a list or code), do that instead.
