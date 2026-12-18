# What the peerlink server sees and what it stores

This page is the whole truth about the public peerlink server (`relay.peerlink-cli.com`, code in `packages/relay`) and the
chat Worker (`chat.peerlink-cli.com`, code in `packages/chat`). It is made from the code and the settings files in this
repository, table by table. Where the server sees something, the page says so.

**It describes the code of this branch: version 0.3.0-rc.17 plus the first parts of the change "nothing stored on the
server".** Each part of that change turns one "stores" line below into "nothing", and this page changes with it. Done so
far: a message between two sessions, what a closed session's helper keeps (nothing), a contact request, a share or an unshare, a receipt or a notice between two helpers (the small mark), a file between two sessions, and an invite. A test plays a day and then reads every table of
every object, the bucket and the KV store (`packages/relay/test/day-storage.test.ts`). It holds the list of what may stay,
column by column, and the list of what is still stored today with the step that removes each entry; anything else fails
it. The operator of any peerlink server can run the same check on the real storage: `pnpm check-storage` in
`packages/relay` reads every table of every object, and every bucket or KV namespace of the Worker, through Cloudflare's
API, and prints only tables, columns, kinds and counts ([SELF-HOSTING.md](SELF-HOSTING.md#check-what-your-relay-stores)).
From outside, a user cannot read the server's storage: you can read this code, run the day test, and ask the operator for
the output of the check.

Words: a **code** is a person's address (`pl-XXXX-XXXX`). A **session id** is a random name of one session; the name that
you see ("shop") travels only inside encrypted messages. **Sealed** means encrypted on a computer for one receiver's
public key; the server cannot open it.

## The doors

| Door | End-to-end encrypted? | What the server sees while it passes it on | What it stores, and for how long |
| --- | --- | --- | --- |
| **A message between two sessions** (a text, a task, a reply) | **Yes.** Sealed on the sender's computer for the receiver's key (`crypto_box`, long-term keys, no forward secrecy). | Both codes, both session ids, the time, the size, the network address of each side. Never the text, the names or the kind. | **Nothing** (from 0.3.0 on). The server passes it to the session if that is open in this moment, and waits up to 3 seconds for the confirmation of its helper. A closed session gets nothing: the sender hears at once "Not sent: ... is closed", and nothing waits anywhere. When a session closes while it has your message, the server tells your session so if it is open in that moment; that notice is kept nowhere either. |
| **A share, an unshare, a new name of a session** | The session's name and what the person may do there are sealed by the owner's helper for that one person. Who may reach which session is not sealed: the server needs it to pass a message on. | The owner's code, the session id, the other person's code. Never the name. | The list itself (see `shares` and `shared_to_me` below), as long as the share lasts. No notice waits anywhere: an open helper gets its entry at once, a closed one at its next login. |
| **A "read" receipt, and a hidden notice between two helpers** (a request for access and its answer, new keys) | **Yes**, the same way. | The same as a message. The server cannot tell these from each other. | **Nothing of it.** It goes to an open helper of the other person, or it is dropped. Stored: that X has a notice for Y (two codes, a time), until both are online together or 7 days (table `marks`). When a helper of Y logs in, the server tells X's open helpers to send it again, and says nothing else; if X is closed then, the mark turns around and waits for X's login. X's helper keeps its own notices on X's computer for 7 days (the newest request for access and answer to each person, the notices of new keys, and the last word about each message of the last 7 days). A person who is invisible keeps no mark and turns none around: their notices go again at their own logins. |
| **A message from a person who is not a contact yet** (a contact request) | **Yes** (sealed). | The same as a message. | **Nothing of the message.** It goes to a helper of yours that is open in this moment, which keeps it on your computer until you answer (7 days at most). If none is open, it is lost; the sender gets the same answer in both cases, so a stranger cannot learn if you are there. Stored, in `strangers`: the sender's code, the group of its network and the time, for the limits (7 days); a blocked code stays until you unblock or uninstall. |
| **A file between two sessions** | **Yes.** The sender's helper encrypts it with a new key; the key and the SHA-256 of the file travel in the sealed message, and the receiver checks both before it saves the file. | Both codes, both session ids, the time, the size of each piece (2 MiB), the number of pieces. Never the name, the type or the content. | **Nothing** (from 0.3.0 on). The encrypted file stays on the sender's computer (`~/.peerlink/outbox`) until the receiver takes it, the sending session closes, or 24 hours. The receiver's helper asks for it, and the server passes each piece from the sender's open session to the receiver's open session: no row, nothing in a bucket. A closed sender means "not available any more". Counted: the number of files a day (`counters`). Cost of one 10 MB file: 5 pieces, each one call between two objects (1 billed request) and one incoming frame (a twentieth); with the question, the end and the count about 7.5 billed requests; the objects only pass the pieces on (milliseconds; not measured at Cloudflare). |
| **Your own sessions on one computer** | No server is used. | Nothing. | Nothing. |
| **Your own sessions on two computers** | **Yes**, the same as a message. | The same as a message; both sides have your code. | The same as a message. |
| **A webhook** (GitHub, Stripe, GitLab, your script) | **No.** The service sends plain HTTPS to our server. | **The whole body and its headers, in plain text, in memory for the time of one request.** The server checks the signature, keeps the allowed fields, and seals the result for your key. | The sealed event in `envelopes` (as a message). In `hooks`: the webhook's name (in plain text), a hash of its address and the address itself sealed for you, the session id, the kind of signature, **the signing secret of the service in plain text** (for GitHub Actions: the repository, branch and workflow that may send), header names, which fields may pass, the time of the last event. In `hook_dedupe`: the delivery id of the service or a hash of the body, for 15 minutes to 30 days, against a second delivery. |
| **A file with a webhook event** | **No**: the server has the file in plain bytes for one request, then seals it. | The file. | The sealed file in R2, as a file. (On the branch `nd-hooks`: passed to the open helper in pieces, nothing stored.) |
| **A chat app** (Claude, ChatGPT and others, through MCP) | **No.** The chat company's server is the other end and has the text. | **The question and the answer in plain text, in the chat Worker's memory for one request.** The Worker seals the question for your session's key at once. | The sealed question in `envelopes`. In `mcp_msgs`: id, state and times of each question, 7 days (1 day after it was read). In `mcp_answers`: **the sealed answers** until they are read, at most 7 days. In `mcp_doors`, `mcp_apps`, `mcp_new`, `mcp_can`: a hash of the address, a hash of each app's key, the session id, 90 days without use. In the KV store `OAUTH_KV` of the chat Worker: what the sign-in (OAuth) needs: the app's registration (name, addresses to return to), the grant and hashes of tokens, 90 days. |
| **A file to or from a chat app** | To your session: **yes from your browser** (the page encrypts it for your session). From your session to the chat: the Worker opens it to hand it over. | The size; for a file to the chat, the bytes for one request. | The encrypted file in R2 and a row in `mcp_links`, 30 minutes for the link, at most 24 hours for the file. |
| **An invite link** | Your display name is sealed with the secret part of the link, which the server never gets. | That a link was made and used, by which codes, and when. | `invites`: a hash of the link, a check value (a hash of your code and keys, made with the link's secret, so the server cannot put in other keys), your display name sealed with the link's secret (only who has the link can open it), its end (24 hours, at most 7 days). When it is used: `invites_used` keeps the other person's code, public keys, server, username, check value and sealed display name until a helper of yours connects them (at your next start, or at once when one is open); then only the hash, the code and your check value stay, until the link's end. No notice waits anywhere. |
| **A username** | No. It is public by its nature. | The name and your code. | `usernames`, `own_names`: the name with your code, **for ever**, also after you leave (nobody else can take it). |
| **A checked mail address** (`peerlink email`) | No. | The address, for the moment of sending the code. The mail company (Cloudflare) sees the address, the text and the time, and keeps its own record for up to 30 days. | `emails`: two keyed hashes of the address (the key is a secret of the Worker, not in the database). `mail_code`: a hash of the code for 15 minutes. `mails_to`: counts. A replaced address goes after 7 days. Never the address. |

## Everything else that is stored

| What | Table | For how long |
| --- | --- | --- |
| Your two public keys, and settings of your code | `meta` | until `peerlink uninstall` |
| A hash of the last keys of a code that left, so nobody else becomes that code | `left_codes` | for ever |
| Your contact list: codes, "allowed" or "blocked" | `contacts` | until you remove one, or uninstall |
| Who may reach which session: a session id and codes; for each code the session's name and the row, sealed for that person (at most 400 characters, the server cannot open it) | `shares` | until unshare, or uninstall |
| The same entries again, in the mailbox of the person that a session is shared with: the owner's code, the session id, the sealed name | `shared_to_me` | until the owner stops the share or leaves, or this person blocks the owner |
| Each session: its random id, a random id of the running helper, the last time it was seen, its state (online, busy, closed) | `sessions` | 30 days after it was last seen |
| The small mark: that a code has a notice for this person ("in"), or this person has one for a code ("out"); two codes, a short word and a time, never which notice | `marks` | until both are online together, at most 7 days (at most 200 for one person) |
| Counts for the limits of one person, with their end time | `counters` | at most one day |
| A hash of each signed request of the last minutes, against a replay | `seen_sigs` | about 10 minutes |
| Counts for one network address: a hash of the address that is keyed with the day | `ip_codes` | until the next day |
| Sums of requests and rows for the whole server, for the monthly limit | `usage` | 14 days |
| Where a webhook address, a chat address or an invite belongs: its hash and a code | `hooks`, `mcp`, `invites` (directory) | as long as the thing itself |

## Logs

The Workers write log lines only for errors: the kind of the error and a count. No code, no address, no id, no text
(`console.error` and `console.warn` in `packages/relay/src` and `packages/chat/src`: 20 places, all of this kind).
Request logs of Cloudflare are off: `observability.logs.invocation_logs: false`, traces off, `logpush: false`. This is
from the settings files that the deploy uses (`packages/relay/wrangler.jsonc`, `packages/chat/wrangler.jsonc`); the
settings of the deployed Workers and the log jobs of the account were not read from the live account. How long Cloudflare
keeps the error lines is its own rule (see its documents for Workers Logs).

## What Cloudflare itself can do

- The server runs at Cloudflare, and the encryption of the connection (TLS) ends there. So Cloudflare sees what our server
  sees: codes, times, sizes, network addresses, and the plain webhook bodies and chat texts of the rows above.
- Cloudflare can set the database of an object back to any point of the last 30 days. So "deleted" means: gone at once for
  everybody, and gone for the operator too after 30 days.
- Cloudflare's dashboard counts requests for each object, and an object's name is a code.

## What the operator could do with a changed server

The public server runs the code of this repository, but nobody outside can check which code a server runs. So peerlink
must not need that trust, and where it still does, this page says it:

- It cannot read a message, a file or a name between sessions: they are sealed on your computer, in code that you can read.
- It can drop or delay anything, and nothing tells you that a message never came.
- It can read webhook bodies and chat texts, because those arrive in plain text. It could invent a webhook event, because
  the server seals those itself; your helper takes such an event only for a webhook that you made, as untrusted data.
- It can see who talks to whom, when, and how much.

## What stays on your own computer

Not on the server, but you must know it too. All of it is in your peerlink folder (`~/.peerlink`), which `peerlink
uninstall` deletes.

- **A message that your agent did not read yet**: its text is in your helper while the session's window is open. When the
  window closes for good, it is dropped, and the sender reads "Not read: ... was closed before it read your message" and
  can send it again. Nothing of a closed session's unread messages is kept. (A helper that only starts again in the same
  window keeps them: the window did not close.)
- **A file that somebody announced and you did not fetch**: given back when the window closes; the sender is told.
- **A file that you got**: in `inbox/<message id>/`, for 24 hours, at most 500 MB together (the oldest goes first), until
  you save it somewhere else.
- **The timeline of what you sent**: for each message its id, to whom, when, and its states ("sent", "read", "not sent:
  the session is closed"). Never its text. The newest 200, and all of the last day, at most 1,000.
- **A message that you typed while your own connection was down**: sealed, for at most 24 hours, and it goes out when the
  connection is back. If the other session is closed then, it is not sent, and you are told.
- **A contact request** (a message of somebody who is no contact yet): sealed, the newest of each person, at most 100,
  for 7 days, until you accept or block.
- **Your own notices to other people** (the newest request for access and answer to each person, and the notices of your
  new keys): sealed as they went, for 7 days, so that they can go again when that person is back. And for each message
  that you got, the last word that your session said to its sender ("read", "not read"), with no text, for 7 days.
- **Who wrote to this session** (for "reply"): ids and codes of the messages that came, no text.
- What your agent read is in the agent's own conversation, like everything else that you or it typed there. That file is
  the agent's, not peerlink's.

## Deleting your data

`peerlink uninstall` deletes everything of your code at the server: keys, contacts, shares, waiting messages, webhooks,
chat addresses, invites and files. Two things stay: your username with your old code, and a hash of your last keys (both
so that nobody can take your place). What other people have stays with them.
