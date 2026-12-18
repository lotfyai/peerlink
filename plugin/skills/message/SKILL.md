---
name: message
description: "peerlink: send a message to a contact's session, or reply, with files if the user gives some (message, tell, send, ask <name> ...)."
disable-model-invocation: true
user-invocable: false
---

Find WHO and WHAT; if either is unclear, ask and send nothing. Keep the user's words. Answering a message from a person in this conversation: `reply` with its `msg_id`. Otherwise call `command` with `message <who>: <what>` (`<who>/<session>` for one of their sessions). A file goes with the message: `@<path>` in the text (a pasted picture stays as `[Image #N]`), or `files` of `reply` and `send_message`. Never send secrets or the conversation.

Reply with the result's `say` text only, as it is: no summary, no extra lines. `ask`: ask that question, do nothing else. `choose`: let the user pick (multiple-choice tool if you have one), then call `command` with the option's `then`. `needs_confirmation`: show `say` and stop; call `confirm_send` with its `confirm_id` only after the user types yes in a new message. Errors: show the sentence as it is.
