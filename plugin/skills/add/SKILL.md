---
name: add
description: "peerlink: invite a person so that your coding sessions can message each other; makes an invite link. Use when the user says 'add <name>', 'connect <name>', 'invite <name>', 'connect me with <name>', 'a peerlink link for <name>', or the same in another language, for example Arabic 'ضيف سارة', 'ضيف سارة على peerlink', 'وصلني بسارة', 'ابعت دعوة لسارة'. Not for sending a message (use message)."
user-invocable: false
---

# Add a person (invite link)

1. Take the person's name from the user's words, as the user wrote it (for example "sara", or "سارة").
2. Call the peerlink `command` tool with `args` = `add <name>`.
3. Never send the link anywhere yourself (no email, chat or file). The user sends it.

## Show the result

- Show the tool's `say` text to the user exactly as it is, in the user's language only if the user wrote in another language (then translate it faithfully and keep names, commands and links as they are).
- `ask`: ask the user that question in one line, and do nothing else.
- `choose`: ask with your multiple-choice question tool if you have one, with its `question` and the option `label`s exactly; then call the `command` tool with the chosen option's `then` value.
- `status: "needs_confirmation"`: show its `say` text and stop. Call `confirm_send` with its `confirm_id` only when the user answers yes in a new message.
- An error: show its sentence as it is. It names the cause and the fix.
