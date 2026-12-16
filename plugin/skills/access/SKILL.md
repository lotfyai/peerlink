---
name: access
description: "peerlink: ask a contact for access to one of their coding sessions, or answer such requests (allow or deny). Use when the user says 'ask <name> for access', 'ask <name> to share a session with me', 'access requests', 'allow <name>', 'deny <name>', or the same in another language, for example Arabic 'اطلب من سارة تشاركني جلسة', 'اسمح لعمر', 'ارفض عمر'."
user-invocable: false
---

# Access to sessions

Call the peerlink `command` tool with one of:

- `ask <name>`: ask that contact to share one of their sessions with you.
- `requests`: the open requests (the user then chooses Allow or Deny).
- `allow <name>` or `deny <name>`: answer a request, in the session the user wants to share.

## Show the result

- Show the tool's `say` text to the user exactly as it is, in the user's language only if the user wrote in another language (then translate it faithfully and keep names, commands and links as they are).
- `ask`: ask the user that question in one line, and do nothing else.
- `choose`: ask with your multiple-choice question tool if you have one, with its `question` and the option `label`s exactly; then call the `command` tool with the chosen option's `then` value.
- `status: "needs_confirmation"`: show its `say` text and stop. Call `confirm_send` with its `confirm_id` only when the user answers yes in a new message.
- An error: show its sentence as it is. It names the cause and the fix.
