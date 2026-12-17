# peerlink protocol (v1)

## Parts

- **Helper** (`packages/peerlink`): the MCP server that the coding agent starts over stdio, one per session. It holds the keys, keeps one outbound WebSocket to the home relay, and brings messages into the session (Claude Code: the plugin monitor, or channel events in the advanced mode; Codex: `codex queue`; Antigravity CLI: `agy agentapi` and its hooks; OpenCode: its plugin).
- **Relay** (`packages/relay`): a Cloudflare Worker with two Durable Object classes, both SQLite-backed:
  - **Mailbox**, one per code (`getByName(code)`): sockets of that code's sessions (Hibernation API), envelopes until acked, receipts, contacts, invites, hooks.
  - **Directory**, one global object: hook-secret hash → code, invite-token hash → code, new codes per IP hash per day, daily usage counters.
- **Plugin** (`plugin/`): the MCP server config, the skills, the task subagents, the monitor, the sharing bar, and the hooks (`signal.mjs`, `guard.mjs`).
- **Filter** (`plugin-anywhere/`): the prompt filter that runs exact `peerlink …` commands in sessions where peerlink is not on yet.

## Identity

- Keys: Ed25519 (signing) and X25519 (box).
- Code: `pl-XXXX-XXXX` = Crockford base32 of the first 40 bits of SHA-256(sign_pk ‖ box_pk). Fixed at registration; after a rotation the relay keeps the code and replaces the keys.
- Key fingerprint (invite links): base64url of the first 128 bits of SHA-256("peerlink-fp-v1\n" ‖ sign_pk ‖ box_pk).
- Safety number (two parties): 60 digits in 12 groups of 5, as in Signal. Each person's half is 30 digits from their own keys only: SHA-512 iterated 5200 times over `"peerlink-safety-v2\n" || sign_pk || box_pk` (each round hashes the previous result and the keys again), then 6 chunks of 5 bytes, each mod 100000. The lower half comes first, so both people see the same number.

## Signed strings

| Purpose | Bytes signed (Ed25519) |
| :- | :- |
| Registration | `peerlink-register-v1\n<origin>\n<code>\n<challenge>` |
| WebSocket login | `peerlink-auth-v1\n<origin>\n<code>\n<session>~<instance>\n<nonce>` |
| HTTP request | `peerlink-request-v1\n<METHOD>\n<origin>\n<path?query>\n<unix ms>\n<sha256 hex of body>` |
| Key rotation | `peerlink-rotate-v1\n<code>\n<new sign_pk>\n<new box_pk>\n<unix ms>` (by the old key, and by the new key) |

`origin` is scheme + host of the relay, e.g. `https://relay.example.com`. Challenges and nonces are single-use and expire after 60 s. Signed HTTP requests carry `x-peerlink-code`, `x-peerlink-time`, `x-peerlink-signature`; the time must be within ±5 minutes (else the answer says how far the clock is off) and a signature is accepted once.

## Registration

1. `POST /register {sign_pk, box_pk}` → `{code, challenge, pow}`. `pow`: the proof-of-work bits (default 20); 0 with the pass of this code (below). The relay stores nothing and opens no mailbox: the challenge holds the code, the keys, the bits and the end time with a tag of the relay (HMAC), so it is good for these keys only. It can be used again in its time; the second use changes nothing.
2. `POST /register/verify {code, challenge, sig, nonce}`; → `{code, created, pass}`. SHA-256(`<challenge>:<nonce>`) must start with `pow` zero bits. A new code costs `pow` bits: 20, plus 1 for every 20 new codes from the same network that day after the first 20, at most 24; the bits are checked again now, so many challenges asked at once save no work (401, "unknown or expired challenge": ask for a new one); at most 100 new codes per network per day. The challenge lives 60 s, doubled for each extra bit. 409 `conflict`: the code has other keys here (they were rotated), or its person left with other keys: a code has 40 bits, so the relay keeps a hash of the last keys after `unregister`, and only these keys can sign up for that code again. 503 `not_configured`: the operator did not set `IP_HASH_KEY`.

**Pass.** A registered code gets a pass at the sign-up and in each `ready`: an HMAC of the code with the relay's secret. The helper sends it as `x-peerlink-pass` on every connection and request (with `x-peerlink-code`, also on `GET /keys/<code>`). It opens nothing: logins and requests still need the signature. It tells a registered code from a made-up one before a mailbox opens, and only requests without it count for the small limit (`unknownRequestsPerDay`). Older helpers send none and work as before, under that limit. A code that nobody registered stores nothing at the relay, whatever is asked about it.

**Networks.** A limit per network counts an IPv4 address or an IPv6 /64. For IPv6 the /56 and the /48 around it have their own counts, with 2 and 4 times the limit. Stored only as a keyed hash for one day.

## Envelope

```json
{ "v": 1, "id": "<ULID>", "kind": "peer|receipt|hook|system", "from": "<code | hook:<name> | relay>",
  "to": "<code>", "session": "<name | name~instance | null>", "hop": 0, "ts": 1765000000000,
  "nonce": "<base64, 24 bytes, peer and receipt only>", "ciphertext": "<base64>" }
```

- **peer**: `crypto_box_easy(JSON, nonce, recipient box_pk, sender box_sk)`. Inner fields: `t:"msg"`, `id`, `from`, `to`, `to_session`, `created_at`, `hop`, `relay_origin`, `text`, `name` (sender's display name, untrusted), `from_session`, `from_session_name`, `reply_to`, `thread`, and optionally `task: true` (a task: the receiver's session may run it when its owner turned tasks on for the sender; otherwise it arrives as a message) and `result_for` (this message is the result of the task with that id). Older helpers ignore fields they do not know. Key rotation notices use `t:"key_change"` with the new keys and a signature by the old key. Session access uses `t:"control"` (below).
- **hook** and **system**: `crypto_box_seal(JSON, owner box_pk)`, created by the relay.
- The helper rejects a peer envelope when an outer field differs from the inner one, when `relay_origin` is not its home relay, when it is older than 7 days or more than 5 minutes in the future, and drops ids it saw in the last 30 days.
- Maximum size 160 KB; the text of one message at most 64 KB.

## Session access (control messages)

- A **session** at the relay is an endpoint id: `e` and 19 random characters, one for each conversation, kept in `~/.peerlink/endpoints.json` with the session's name and its share list. The relay never sees the name or the folder; the helper sends no machine or folder name.
- Share, unshare, rename, access requests and their answers are peer envelopes with inner `t:"control"` and `op` = `share` | `unshare` | `access_request` | `access_answer`, sent with `session` = `x-control`. The relay keeps one copy of an `x-control` envelope for no session and pushes it to every live session of the recipient; a session that logs in later gets it too, until the first ack deletes it. The helper handles it and never shows it to the agent. An `x-control` envelope from a code that the recipient did not accept is dropped (the sender gets `request_sent`); it makes no contact request. A share, unshare or access answer that cannot go out (no connection, or the contact's changed keys are not confirmed) waits in `state.json` and goes at the next connection; a waiting share or unshare then says what is true at that moment. One notice that cannot go does not hold back the others. A share or unshare that the relay deleted after 7 days goes again.
- **The answer to a send** (`status`): `delivered` or `queued` tells whether a session is open, so it is true only for a session that is shared with the sender. In every other case (a reply into a session that is not shared, a control message, no session named, an invisible recipient) the answer is always `queued` with `hidden: true`. Somebody who is not a contact always gets `request_sent`, also when blocked. A recipient whose older helper never sent `set_shares` is answered as before.
- `cancel_invite {hash}` takes an open link back (`hash`: SHA-256 of its token) → `{cancelled}`.
- A peer message enters a session only when that session is shared with the sender, or replies to a message that session sent (from the session that got it, for 24 hours, at most 20 replies). Otherwise the helper drops it and answers with the receipt state `not_shared`; the sender's timeline shows `refused` ("that session is not shared with you").
- An access request shows only in the owner's peerlink bar and status, with the requester's name, until it is answered. It never enters or wakes a session.
- An endpoint belongs to one conversation of the coding agent (`convs` in `endpoints.json`: the agent's own ids). A new conversation in the same folder gets a new endpoint with an empty share list. The earlier one is kept, its list at the relay is empty and its contacts get `unshare`, until the same conversation is opened again: then it gets its endpoint and share list back, and its contacts get `share`. What waited for an endpoint goes only to that conversation.
- `move_hook {name, session}` gives a webhook to another session of the same person: the URL and the secret stay.

## WebSocket (`GET /ws?code&session&instance`)

Server → client: `challenge {nonce}`, `ready {code, session, instance, online, requests, share_status, username, pass}` (`username`: null for none yet; absent on a relay with no usernames), `env {seq, env}`, `res {rid, ok, data|error}`, `probe {n}`, `requests {n, from}`.

Client → server: `auth {sig, last_seq}`, `ack {seqs}`, `req {rid, op, args}`, `status {status, since}`, `bye`, `probe_ok {n}`.

Keepalive uses WebSocket **protocol** ping frames every 30 s; the Cloudflare runtime answers them without waking the Durable Object. No pong within 10 s → the helper reconnects with backoff (1 s, 2 s, 4 s … 30 s, plus jitter). The relay never uses pings for liveness.

Delivery is at-least-once: the Mailbox keeps each envelope until it is acked, and only an ack deletes it. At each login the helper gets every envelope that is not acked yet, in `seq` order; the relay ignores `last_seq` (relays up to 0.2.6 used it). The helper brings the event into the session and then acks (if it dies in between, the relay resends and the dedupe cache drops the copy). Envelopes for no session (notices, control messages, and a message with `session` null while nobody is online) stay with no session: each session that logs in gets them, until the first ack deletes them. So a session that ends before its ack takes nothing with it. They keep their `seq`, so an `invite_accepted` notice comes before a message that was sent after it. The helper does not ack an envelope that a problem of its own computer stopped (a busy lock, a damaged file); it tries again.

## Routing

- `session` = `name~instance`: that instance. `name` (an endpoint id): the newest live instance with that id, else queued for that id.
- `session` = `x-control`: every live session of the recipient (see Session access).
- `session` = null from another person: the recipient's most recently active live session, else the first session that logs in; the helper there checks access, and the answer names no session. The relay never returns a list of another person's sessions (`list_sessions` answers an empty list), and `get_status` without a session answers `unknown`.
- `get_status` about one session of another person answers only when that session is shared with the asker now. The owner's helper says who that is with `set_shares {session, codes}` (the whole list, also an empty one): at each login and after each share, unshare, block or removal, for any of its own sessions. No list known, not on the list, blocked, invisible or no such session: the same answer, `unknown`. A person who is not on a known list gets no `closed` or `lost` notice about that session either.
- Webhook events and notices for one session: the newest live instance, like a message.
- Unknown sender: stored in `requests`; the recipient's helper mentions it in one line of its next answer (a tool result or a typed command). Blocked sender: dropped, and the sender is told "queued"; its file uploads are accepted and deleted when complete.

## Invites

Link: `https://peerlink-cli.com/i/#<secret>` for the public relay (50 characters), and `https://peerlink-cli.com/i/#<secret>,r=<relay>` for another relay (`r` is the host, or the full origin for a relay on `http://127.0.0.1` in tests). The separator is a comma because a shell cuts an unquoted link at `&`; the older form with `&r=` is still accepted. `<secret>` is 16 random bytes in base64url (22 characters). The page is a static file on the website (`site/i/index.html`); the relay serves no page, and the website never sees the secret (it stays after `#`).

1. The inviter's helper makes the 128-bit `secret`, seals `{name, fingerprint, code}` with a key derived from it (`invite`), derives the relay token from it with a one-way function (`token = first 16 bytes of KDF(secret, "invite-token")`, base64url), and stores the sealed payload under that token at the relay (`create_invite`). The relay sees the token, never the secret.
2. Opening the link in a browser shows that static page; it reads the part after `#` in the browser only (to check and copy the link) and sends nothing. The helper parses the link itself and never fetches it.
3. The accepter's helper derives the same token and sends a signed `POST /invite/accept {token, relay, payload}` (its own `{name, fingerprint}` sealed with the same key). In one round trip the relay uses the token up, allows both codes, notifies the inviter (sealed `invite_accepted`), and returns the inviter's keys and payload. The same accepter gets the same answer again until the link expires (the first answer can get lost), as long as the inviter still has that code as a contact; everybody else gets 410. The inviter's helper compares the link's end with the time in the notice, not with the time when it reads the notice.
4. Each side opens the other's payload (only the secret opens it) and checks that the keys the relay returned match the fingerprint inside. A relay that swaps keys cannot make a payload that opens. The contact is saved, verified, with the other person's username (see [Usernames](#usernames)); with no username (another relay, an older client) with the name in the payload. A name that another contact has gets a number (`sara-2`). A contact is pinned to its code and keys: a username is never looked up again, and a later change shows only after a new link.

The older long form `https://peerlink-cli.com/i/<token>#k=<fingerprint>.<secret>&r=<relay>` (0.1.0) is still accepted.

## Usernames

One name for one person **for ever**, unique on a relay: 4 to 20 letters a-z, numbers and single hyphens, starting with a letter. Names that look the same (`sara`, `s-a-r-a`, `5ara`) count as one name. This look-alike rule (`usernameSkeleton`, version 1, saved with each row) is frozen: a stricter one would make two existing names equal. Reserved: peerlink, agents, companies, commands, words of sentences, names for fake mail, and every name that the client reads as a code (`pl-abcd-efgh`, `playmaker1`). The list can grow; a person who has a name keeps it.

- Operations, signed `POST /op`: `username_claim {name}`, `username_get` → `{username}`. `username_claim` works over HTTP only, because the Worker adds the network for the limits. Errors: `name_unavailable` (taken, retired, reserved or look-alike: never which), `name_final` (this code has a username already), `usernames_off`.
- **One name, one time.** A code claims one username, and it never changes: there is no correction and no second name. After `unregister` the name is **retired**: nobody else can get it, and the same keys get only this name back. Silence changes nothing: a name never ends because its person does not log in.
- Limits per day: 10 names tried per code, 60 per network, 20 new names per network. `newUsernamesPerIpDay: 0` turns usernames off: the relay then answers like a relay without them.
- **Who learns a username:** only the person at the other end of an accepted invite. `POST /invite/accept` returns the inviter's `username`, and the `invite_accepted` notice has the accepter's (null: none), both from the relay's own list and never from what a client sends. There is no operation that looks a name up or lists names.

## Verified email

Optional: one mail address for one username, checked with a code. It opens nothing alone; it is there for using the username on a second computer later. A relay with no mail company, no `EMAIL_KEY` or `mailsPerDay: 0` works as before: `ready` has no `email`, and the operations answer `email_off` (only `email_get` and `email_off` still work).

- `ready.email`: is an address checked? Absent: this relay sends no mail.
- `email_get` → `{email, at?, off_at?, work, can}`. `at`: when it was checked. `off_at`: it is removed then. `work`: proof-of-work bits for one mail. `can`: this relay sends mail.
- `email_start {address, ts, nonce, computer?, old?}` → `{ok, until, from}` (`from`: the sender of the mail), over signed `POST /op` only (the Worker adds the network for the limits). The work is the one of the sign-up, over `peerlink-email-v1\n<code>\n<clean address>\n<ts>`; `ts` is at most 10 minutes old. `computer`: a name for the mail (letters, digits, spaces, hyphens; 30 characters). `old`: the address until now, needed for a change.
- `email_code {code}` → the state. The code has 8 digits, works for 15 minutes, 5 tries, and only for the code (person) that asked. A new code after 60 seconds ends the old one.
- `email_off {address?}`: with the right address at once, without one in 7 days.
- `unregister {forget: true}` deletes the hashes of the address too. Without it they stay, so that the same address can prove later who the person was.
- **One answer:** `email_start` answers the same for a new address, for one that belongs to another username, and for a mailbox that got its 3 mails this hour. The difference is only in the mail. Errors that say something about the own computer, or about the typed word, are told: `need_username`, `bad_address`, `no_mail_there` (the domain gets no mail, or mail to this address came back), `public_mailbox`, `work_needed` (message: bits), `code_wait` (seconds), `old_needed`, `old_wrong`, `same_email`, `mail_limit`, `mail_budget`, `mail_down`; for the code `no_code`, `code_wrong` (tries left), `code_old`, `code_dead`, `email_taken`.
- **Two hashes** (HMAC-SHA-256 with `EMAIL_KEY`): `exact`, the address in lower case with the domain in punycode, decides who a person is. `base` (no `+tag`, no dots at Gmail) only limits how many usernames and mails one mailbox gets. They are never mixed: on some servers `sara+x@` is another person.
- After a change the old address gets a mail, stays reserved for 7 days, and can come back in this time with a code to it.
- Limits: 5 mails a day for one code and 10 for one network; 3 an hour and 5 a day to one mailbox; `mailsPerDay` for the relay, in two halves (new addresses; logins). The operator gets `usage_alert` at 70% and at 100% of a half.

## Files

1. `file_put_start {to, to_session, size}` (signed, sender): the relay checks the sender's daily count (`filesPerPersonDay`, UTC day), the recipient's contact list, the waiting bytes of that session (`waitingBytesPerSession`, at most 3/4 of it from one sender) and the bucket total (`bucketBytes`, counted by the relay), creates an R2 multipart upload under a random name, and returns `{id, upload: "/f/<code>/<token>", part_bytes}`.
2. `PUT /f/<code>/<token>?part=N` with `Content-Length` (5 MiB parts, the last one shorter): the Worker streams the part into R2. `file_put_status {id}` lists stored parts, so a dropped upload resumes. `file_put_done {id}` completes the object. `file_put_abort {id}` gives up (the upload or its message failed): the relay deletes what is stored and frees the space; an upload that is unfinished 65 minutes after its start no longer holds space.
3. The sender's helper sends a normal peer envelope (`t: "msg"`) with `files: FileManifest[]` (`id, name, size, type, sha256, csize, csha256, key, expires, sig`); `sig` is Ed25519 over `fileSignMessage()`.
4. The receiver: `file_get {id}` returns a single-use download link (2 minutes); `GET /f/<code>/<token>` (with `Range: bytes=N-` to resume); then `file_done {id}`: the relay deletes the object and sends the sender a sealed `file_downloaded` notice. `file_reject {id, reason}` (or `{ids, reason}`, at most 50) deletes it with `file_refused`; an upload that did not end 65 minutes after its start is dropped; the relay's alarm deletes waiting files after `fileTtlMs` with `file_expired` (the sender's note of the file stays one hour longer, so that this notice always finds it). A helper that could not send `file_done` sends it at its next connection.

## Hooks

`GET` or `HEAD /h/<secret>` answers 200 when the URL exists, and returns a plain token from `?challenge=` or `?hub.challenge=` as text. `POST /h/<secret>` → Directory (hash → code) → owner's Mailbox: signature check first (GitHub `X-Hub-Signature-256`; Stripe `Stripe-Signature` with a 5-minute window; `hmac-sha256`: hex or base64 HMAC of `"<timestamp>.<raw body>"`, over the exact bytes of the body, timestamp required in `X-Timestamp` (or the hook's header) within 5 minutes; Slack `X-Slack-Signature` with its 5-minute timestamp; Linear `Linear-Signature`; GitLab `X-Gitlab-Token`, compared with the secret), then Slack's signed `url_verification` gets its challenge back, then GitHub's `ping` and a `workflow_run`, `workflow_job`, `check_run` or `check_suite` whose `action` is not `completed` are answered with `{"ok":true,"ignored":true}` and not delivered, then dedupe before any limit counts (the headers of GitHub count only for a GitHub webhook. GitHub: delivery id and body hash, 30 days; Stripe: event id, 30 days; `hmac-sha256`: hash of the signed timestamp and body, 15 minutes; Linear: body hash, 30 days; Slack, GitLab, `none`: body hash, 24 h; a repeat answers `{"ok":true,"duplicate":true}` with a message and is not delivered), rate limits (60/min per hook, turned off after 10 minutes above; 120/min and 2000/day per code; at most half of the mailbox), allowlist summary (a GitHub form body, `payload=<JSON>`, goes through the same allowlist; a GitHub payload that cannot be read gives only the event type and a note, never the raw body), seal to the owner's key, queue for the bound session. The relay sees the body in plain text during the request: webhook delivery is not end-to-end encrypted. The owner's instruction and allowed commands stay on the owner's machine (`~/.peerlink/hooks.json`), and so does the mark that only failures count (the default GitHub instruction): the helper then drops a run that ended with `success`, `skipped` or `neutral`; `instruction_sealed` in the event is always null. A refused signature answers 401 with the reason, and the owner gets one sealed `hook_refused` notice (`reason`: `no_signature`, `bad_signature`, `no_timestamp`, `old_timestamp`, or `other_github`, `other_stripe`, `other_gitlab`, `other_slack`, `other_linear` when the event carries the signature of another kind of webhook) a day, or again after a good event.

`github-actions`: `create_hook {name, signing: "github-actions", repository, repository_id?, branch?, workflow?}`, no signing secret. An event is `POST /h/<secret>` with `Authorization: Bearer <GitHub OIDC token>` whose `aud` is this URL, and a JSON body with an optional `status` and `text`. Refused: 401 with one reason. A token that came before: 200 with `duplicate: true`.

## MCP for chat apps

The chat Worker (`packages/chat`) talks to chat apps; the relay has the state. They are connected with a service binding to the relay's entrypoint `ChatDoor`, which has no public route. `CHAT_URL` at the relay is the chat Worker's address; empty turns the feature off (`501 mcp_off`).

- Address: `<CHAT_URL>/s/<id>` (22 characters, 128 random bits). The helper makes the id; the relay stores only its SHA-256.
- Operations of the helper (WebSocket): `mcp_open {hash, session, label, v: 2}` (a new address ends the older one of that session; the same hash again keeps its apps; both let one new app in for 10 minutes; `label` is the name of the session, locked with the SHA-256 of `peerlink session name\n<id>`, so the relay cannot read it), `mcp_close {session}`, `mcp_list {v: 2}`, `mcp_app_off {app}`, `mcp_state {id, state: working|waiting|done}`, `mcp_answer {id | app, box}`.
- Sign-in: OAuth 2.1 with PKCE, and one page with one button. The chat Worker makes the app id and a new 32-byte key. It gives the relay the id, the SHA-256 of the key, and `box`: `{key}` sealed to the owner. The relay lets in one app for each `mcp_open`, in one step with the check, and sends the session the notice `mcp_connected {app, app_name, host, known, box}`. The helper checks its own 10 minutes too, and puts an app out that it did not expect (`mcp_app_off`). `v` is missing in helpers before this: they get no new app, and the page says to update.
- Files: `send_file` makes a link `<CHAT_URL>/f/<id>` (the relay stores its SHA-256). `PUT` takes the sealed file (`packages/protocol/src/outside-file.ts`), or a plain one with its name in the path. The message goes to the session after the file is stored, with `file`, the id of the file; then `proof` covers `file\n<file>\n<id>\n<text>`. The helper takes it with `file_get` and `file_done`. A file for the chat: `file_put_start {to: "mcp:<app>", ...}` and `file_put_done {id, link}`.
- A question: an envelope of kind `mcp` from `mcp:<app>`, sealed to the owner: `McpPlain {t, id, app, text, at, proof}`, with `proof` = HMAC-SHA256 of `<id>\n<text>` with the app's key. An answer is encrypted for that one app with libsodium's `crypto_secretbox`, the 24-byte nonce first.
- The same text from the same app within 10 minutes is the same message. Messages wait 7 days; a read answer goes after one day.

## Presence and receipts

- **Receipts are envelopes of kind `receipt`**, end-to-end encrypted with `crypto_box` from the recipient's helper to the sender's helper, like messages. The relay sees only that a receipt exists (its size and time), never its state. Body: `{t:"receipt", for:<msg id>, state, at}` plus the bound fields, and optionally `pos` (the message's place in the recipient's queue, 1 = next) and `eta_s` (about how many seconds until it starts); no message text, tool or file names. States, detected on the recipient's machine: `delivered` (the helper got and decrypted the message), `queued` (pushed while that session is in another turn), `started` (a `UserPromptSubmit` prompt carries the message's `msg_id`; Claude Code injects a message into a running turn between tool calls and fires `UserPromptSubmit` then, checked with a real session on Claude Code 2.1.348), `waiting_approval` (that turn shows a permission prompt), `done` (the `Stop` of that turn: the turn ended, not "the task worked"), `not_shared` (the target session is not shared with the sender; nothing entered it), `dropped` (the session will not read it; `why` is `unreadable`, `full` (too many unread messages waited) or `time_limit` (a task ran too long); the sender's timeline shows `refused` with a fixed sentence; helpers before 0.3.0 ignore it). One prompt with several `msg_id`s marks all of them. An invisible recipient sends only `delivered`. Receipts have their own limit (600 a minute per code), are never contact requests, and are accepted only from an accepted contact of the mailbox (allowed by its owner, joined through an invite, or a code that had accepted the owner when the owner wrote to it; a message to a code that has not accepted you is a contact request and makes nobody a contact).
- The sender's helper keeps a timeline per message in `~/.peerlink/state.json` (last 200): `sent` (with a note when it waits at the relay), the receipt states, `replied` (a reply with `reply_to` arrived; for a task, also the first message with `result_for`, kept as the task's result), `closed`/`lost` (relay notice naming the message ids, only for messages that were not done or replied), `refused` (the relay refused the send), `expired`. A later receipt implies `delivered`. `message_status` and `peerlink status-line` read it; neither sends a request.
- The recipient's Mailbox keeps only transport facts per message: `accepted` (stored), `delivered` (the helper acked it), `failed` (its delivery check failed).
- Status (`busy`, `idle`, `waiting_permission`) comes from the plugin hooks, is sent only on change after 2 s of stability, and is kept in the WebSocket attachment (no rows written). `closed` (the helper sent `bye`) and `lost` (closed without `bye`, or a probe failed) are kept per session name.
- On-demand probes (`probe`/`probe_ok`): 10 s after a push without ack (5 s timeout), at 2, 4, 8, 16 then every 30 minutes while that session has messages delivered in the last hour and is not idle, and on `get_status` (3 s). A failed probe closes the socket as lost, except for `get_status`: it only answers `lost`, so a contact's question never closes a busy session.
- A turn starts on the sender's side only for a reply and a failure: `closed` or `lost` for a message that was not done or replied, `expired`. (`refused` is the answer of the send itself.) Receipts never start a turn. An invisible recipient's mailbox sends no `closed` or `lost` notices.
- One alarm per Mailbox, set to the earliest of: a push waiting for its ack, the next work-in-progress probe, the 7-day expiry of a stored envelope. Nothing pending → no alarm.

## Hook-to-helper link

The helper writes `~/.peerlink/run/h-<pid>.json` with its ancestor process ids and the path of a local socket (Unix socket; named pipe on Windows). A plugin hook gets `CLAUDE_PID` from Claude Code, finds the entry whose ancestors contain it (fallback: the Claude session id), sends one JSON line, and exits. Codex runs the hooks and MCP servers of all its windows from one process, so there the entry also names the conversation (`thread`, from Codex's tool calls, its status bar or a hook) and the folder: a hook takes only the helper of its own conversation, or of its folder while the conversation is not known, and the guard file is named `taint-<pid>-<conversation>.json`. Each entry names its computer and process space (`space`), so a container that shares the folder does not mix up process ids. In Antigravity CLI the hooks find the helper by the `agy` process above them. A helper that still sleeps there has only `agysleep-<pid>.json` (the agy process, and the socket that wakes it); `agy-<agy pid>` marks a window whose helper is awake. The helper never trusts its own `CLAUDE_PID` variable: it is inherited from whatever started Claude Code. Tested on macOS; on Windows only the direct parent is known (a helper started through `npx` may not be found); not tested on Linux or in containers.

## Turn tracking and monitor delivery

Default delivery for Claude Code is a plugin monitor (`experimental.monitors` in `plugin.json`): `hooks/monitor.sh` follows a file that the session's helper writes (on Windows `hooks/monitor.mjs` connects to the helper) and prints one line per held message, for example `peerlink: new message from Sara · payments (#AB12CD34): "the tests are green"`. Claude Code wakes the idle session with a `<task-notification>` prompt that carries the line; the turn is guarded from its first step. A text over 200 characters ends with `…`, and the model reads it with `read_held` (the `#` reference is the last 8 characters of the message id). Checked live on Claude Code 2.1.348: the line wakes an idle plain `claude` session, and `UserPromptSubmit` and `Stop` fire as for a typed prompt. Channel delivery (below) is the advanced mode.

Checked live with Claude Code 2.1.347: a channel event that wakes an idle session fires `UserPromptSubmit`, and its `prompt` is the `<channel …>` tag itself; `Stop` fires at the end of that turn. peerlink uses the `msg_id` attributes in the prompt to mark `started` exactly, and falls back to "every pushed message" when the prompt has none.

## Limits (defaults)

160 KB envelope, 64 KB text · 30 messages/min per sender · 300/day per pair · 7-day expiry · 60 hook events/min per hook, off after 10 minutes above · 30 status questions/min per contact · 100 pending requests per recipient, 1 per sender (the newest) · 5 new requests/day per sender, 100 per recipient, 2 from one network · one code and day: 2000 messages, 10000 receipts, 100 MB of envelopes, 3000 operations that can write, 3000 logins, 60000 frames · one network and day: 20000 requests, 5000 without a pass, 1 GB of files · proof of work 20 bits for a new code, +1 bit for every 20 new codes from one network on one day after the first 20 (at most +4), and at most 100 new codes per network per day · 10 open sessions per code · helper budgets 20/hour and 100/day per contact and per hook · 6 automatic replies per thread.

## Not used: Claude Code's inbox socket

Claude Code's cross-session messaging uses a per-session inbox socket (macOS/Linux) or named pipe (Windows) between a user's own sessions. Its wire protocol is not documented, so peerlink v1 does not use it. It could become a fallback for sessions on one machine if it is ever documented.
