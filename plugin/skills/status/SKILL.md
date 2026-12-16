---
name: status
description: "peerlink: show peerlink status: this session, who can send to it, the sessions shared with you, and your last messages and what happened to them. Use when the user says 'peerlink status', 'what happened to my message to <name>?', 'did <name> get my message?', 'is <name> connected?', 'peerlink help', or the same in another language, for example Arabic 'حالة peerlink', 'إيه اللي حصل لرسالتي لسارة؟', 'سارة وصلتها رسالتي؟'."
user-invocable: false
---

# Status

1. Call the peerlink `command` tool with `args` = `status` (for "peerlink help" or "what can peerlink do": `help`).
2. Show the `say` text. If the user asked about one message or one person, then answer that question in one short sentence from the lines that name that person.

## Show the result

- Show the tool's `say` text to the user exactly as it is, in the user's language only if the user wrote in another language (then translate it faithfully and keep names, commands and links as they are).
- `ask`: ask the user that question in one line, and do nothing else.
- `choose`: ask with your multiple-choice question tool if you have one, with its `question` and the option `label`s exactly; then call the `command` tool with the chosen option's `then` value.
- `status: "needs_confirmation"`: show its `say` text and stop. Call `confirm_send` with its `confirm_id` only when the user answers yes in a new message.
- An error: show its sentence as it is. It names the cause and the fix.
