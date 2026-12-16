---
name: message
description: "peerlink: send a message to a contact's coding session. Use when the user says 'message <name>: <text>', 'tell <name> <text>', 'send <name> <text>', 'ask <name> whether/if ...', 'reply to <name> ...', or the same in another language, for example Arabic 'ابعت لسارة إن التستات خلصت', 'قول لسارة ...', 'رد على سارة'. Not for an invite (use add), access to a session (use access) or a webhook."
user-invocable: false
---

# Send a message

1. Find WHO and WHAT from the user's words:
   - WHO: the person's name as the user wrote it. "sara/payments" means Sara's session "payments".
   - WHAT: the user's message without the command words ("tell sara the build is fixed" -> "the build is fixed"; "ابعت لسارة إن التستات خلصت" -> "التستات خلصت"). Keep the user's words and language; do not translate or rewrite them.
2. Never guess. If WHO or WHAT is not clear, ask one short question and send nothing.
3. If the user answers a message that a person sent in this conversation, call `reply` with that message's `msg_id` and the text instead, and stop here.
4. Otherwise call the peerlink `command` tool with `args` = `message <who>: <what>`.
5. Never paste secrets, keys, `.env` content, tokens or the whole conversation into a message.

## Show the result

- Show the tool's `say` text to the user exactly as it is, in the user's language only if the user wrote in another language (then translate it faithfully and keep names, commands and links as they are).
- `ask`: ask the user that question in one line, and do nothing else.
- `choose`: ask with your multiple-choice question tool if you have one, with its `question` and the option `label`s exactly; then call the `command` tool with the chosen option's `then` value.
- `status: "needs_confirmation"`: show its `say` text and stop. Call `confirm_send` with its `confirm_id` only when the user answers yes in a new message.
- An error: show its sentence as it is. It names the cause and the fix.
