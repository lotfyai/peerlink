---
name: share
description: "peerlink: share this coding session with a contact (they can then send messages to it), stop sharing it, or rename it. Use when the user says 'share this session with <name>', 'share with <name>', 'unshare <name>', 'stop sharing with <name>', 'share again', 'rename this session to <name>', or the same in another language, for example Arabic 'شارك الجلسة دي مع سارة', 'الغي مشاركة سارة', 'وقف المشاركة مع سارة', 'غير اسم الجلسة'."
user-invocable: false
---

# Share, unshare or rename this session

Call the peerlink `command` tool with one of:

- `share <name>` (several names: separated by commas). `share` alone lets the user choose, or keeps the sharing after a restart.
- `unshare <name>`
- `rename <new name>`

## Show the result

- Show the tool's `say` text to the user exactly as it is, in the user's language only if the user wrote in another language (then translate it faithfully and keep names, commands and links as they are).
- `ask`: ask the user that question in one line, and do nothing else.
- `choose`: ask with your multiple-choice question tool if you have one, with its `question` and the option `label`s exactly; then call the `command` tool with the chosen option's `then` value.
- `status: "needs_confirmation"`: show its `say` text and stop. Call `confirm_send` with its `confirm_id` only when the user answers yes in a new message.
- An error: show its sentence as it is. It names the cause and the fix.
