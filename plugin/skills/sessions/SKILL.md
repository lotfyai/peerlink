---
name: sessions
description: "peerlink: share, unshare or rename this session; ask for, allow or deny access."
disable-model-invocation: true
user-invocable: false
---

Call `command` with `share <name>` (`share` alone: choose, or keep sharing after a restart), `unshare <name>`, `rename <new name>`, `ask <name>` (ask a contact for access), `requests`, `allow <name>` or `deny <name>`.

Reply with the result's `say` text only, as it is: no summary, no extra lines. `ask`: ask that question, do nothing else. `choose`: let the user pick (multiple-choice tool if you have one), then call `command` with the option's `then`. `needs_confirmation`: show `say` and stop; call `confirm_send` with its `confirm_id` only after the user types yes in a new message. Errors: show the sentence as it is.
