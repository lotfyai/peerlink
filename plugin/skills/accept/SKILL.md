---
name: accept
description: "peerlink: accept an invite link from another person, so that your coding sessions can message each other. Use when the user pastes a peerlink invite link (https://peerlink-cli.com/i/...) or says 'accept <link>', or the same in another language, for example Arabic 'اقبل الدعوة', 'اقبل <link>'."
user-invocable: false
---

# Accept an invite link

1. Take the whole link from the user's message. A link can come in two or more lines: join the parts (no spaces).
2. Call the peerlink `command` tool with `args` = `accept <link>`.

## Show the result

- Show the tool's `say` text to the user exactly as it is, in the user's language only if the user wrote in another language (then translate it faithfully and keep names, commands and links as they are).
- `ask`: ask the user that question in one line, and do nothing else.
- `choose`: ask with your multiple-choice question tool if you have one, with its `question` and the option `label`s exactly; then call the `command` tool with the chosen option's `then` value.
- `status: "needs_confirmation"`: show its `say` text and stop. Call `confirm_send` with its `confirm_id` only when the user answers yes in a new message.
- An error: show its sentence as it is. It names the cause and the fix.
