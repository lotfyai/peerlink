---
name: peerlink
description: "peerlink typed fallback."
argument-hint: "help"
disable-model-invocation: true
---

Call the peerlink `command` tool with `args` exactly `$ARGUMENTS` (empty: `help`).

Show the result's `say` text as it is. `ask`: ask that question, do nothing else. `choose`: let the user pick (multiple-choice tool if you have one), then call `command` with the option's `then`. `needs_confirmation`: show `say` and stop; call `confirm_send` with its `confirm_id` only after the user types yes in a new message. Errors: show the sentence as it is.
