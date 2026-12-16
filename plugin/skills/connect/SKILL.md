---
name: connect
description: "peerlink: invite a person (add, connect, invite <name>) or accept a peerlink invite link."
user-invocable: false
---

Call the peerlink `command` tool with `add <name>`, or `accept <link>` (join a link split over lines). Never send a link anywhere yourself.

Show the result's `say` text as it is. `ask`: ask that question, do nothing else. `choose`: let the user pick (multiple-choice tool if you have one), then call `command` with the option's `then`. `needs_confirmation`: show `say` and stop; call `confirm_send` with its `confirm_id` only after the user types yes in a new message. Errors: show the sentence as it is.
