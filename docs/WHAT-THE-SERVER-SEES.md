# What the peerlink server sees and what it stores

This page is the whole truth about the public peerlink server (`relay.peerlink-cli.com`, code in `packages/relay`) and the
chat Worker (`chat.peerlink-cli.com`, code in `packages/chat`). It is made from the code and the settings files in this
repository, table by table. Where the server sees something, the page says so.

**It describes version 0.3.0: every part of the change "nothing stored on the server" is in.** Done so
far: a message between two sessions, what a closed session's helper keeps (nothing), a contact request, a file between two sessions, everything of a chat app (its questions, its answers, its files), a share or an unshare, a receipt or a notice between two helpers (the small mark), an invite and its accept, webhooks, and an org join. A test plays a day and then reads every table of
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
| **A message between two sessions** (a text, a reply) | **Yes.** Sealed on the sender's computer for the receiver's key (`crypto_box`, long-term keys, no forward secrecy). | Both codes, both session ids, the time, the size, the network address of each side. Never the text, the names or the kind. | **Nothing** (from 0.3.0 on). The server passes it to the session if that is open in this moment, and waits up to 3 seconds for the confirmation of its helper. A closed session gets nothing: the sender hears at once "Not sent: ... is closed", and nothing waits anywhere. (An answer to somebody's own message is sent again by the answering session's helper, from its own computer, for up to an hour while that session is open, with the same id, so it arrives once; the server keeps no copy.) When a session closes while it has your message, the server tells your session so if it is open in that moment; that notice is kept nowhere either. |
| **A share, an unshare, a new name of a session** | The session's name and what the person may do there are sealed by the owner's helper for that one person. Who may reach which session is not sealed: the server needs it to pass a message on. | The owner's code, the session id, the other person's code. Never the name. | The list itself (see `shares` and `shared_to_me` below), as long as the share lasts. No notice waits anywhere: an open helper gets its entry at once, a closed one at its next login. |
| **A "read" receipt, and a hidden notice between two helpers** (a request for access and its answer, new keys) | **Yes**, the same way. | The same as a message. The server cannot tell these from each other. | **Nothing of it.** It goes to an open helper of the other person, or it is dropped. Stored: that X has a notice for Y (two codes, a time), until both are online together or 7 days (table `marks`). When a helper of Y logs in, the server tells X's open helpers to send it again, and says nothing else; if X is closed then, the mark turns around and waits for X's login. X's helper keeps its own notices on X's computer for 7 days (the newest request for access and answer to each person, the notices of new keys, and the last word about each message of the last 7 days). A person who is invisible keeps no mark and turns none around: their notices go again at their own logins. |
| **A message from a person who is not a contact yet** (a contact request) | **Yes** (sealed). | The same as a message. | **Nothing of the message.** It goes to a helper of yours that is open in this moment, which keeps it on your computer until you answer (7 days at most). If none is open, it is lost; the sender gets the same answer in both cases, so a stranger cannot learn if you are there. Stored, in `strangers`: the sender's code, the group of its network and the time, for the limits (7 days); a blocked code stays until you unblock or uninstall. |
| **A file between two sessions** (up to 250 MB, 50 in one message, no count a day) | **Yes.** The sender's helper encrypts it with a new key; the key and the SHA-256 of the file travel in the sealed message, and the receiver checks both before it saves the file. | Both codes, both session ids, the time, the size of each piece (2 MiB), the number of pieces. Never the name, the type or the content. | **Nothing** (from 0.3.0 on). The encrypted file stays on the sender's computer (`~/.peerlink/outbox`) until the receiver takes it, the sending session closes, or 24 hours. The receiver's helper asks for it, and the server passes each piece from the sender's open session to the receiver's open session: no row, nothing in a bucket. A closed sender means "not available any more". Cost of one 10 MB file: 5 pieces, each one call between two objects (1 billed request) and one incoming frame (a twentieth); with the question, the end and the count about 7.5 billed requests; the objects only pass the pieces on (milliseconds; not measured at Cloudflare). |
| **Your own sessions on one computer** | No server is used. | Nothing. | Nothing. |
| **Your own sessions on two computers** | **Yes**, the same as a message. | The same as a message; both sides have your code. | The same as a message. |
| **A webhook of a service** (GitHub, Stripe, GitLab, Slack, Linear, Sentry, or a script that signs with curl) | **No.** The service sends plain HTTPS to our server. | **The whole body and its headers, in plain text, in memory for the time of one request** (at most the 5 seconds that it waits for your helper). It checks the size and the limits, and passes the request on to your open session. It checks no signature: your helper does, with a secret that only your computer has. With GitLab's older secret token, GitLab sends that token in a header, so the server sees it in this moment; with GitLab's signing token (how peerlink sets up GitLab.com) it sees only a signature. The sender's network address, for the limits (below). | **Nothing of an event** (from 0.3.0 on): no body, no header, no id of the event, no sealed copy, no list of events that came. A closed session gets nothing: the service hears an answer code, and nothing waits anywhere ([GUIDE.md](GUIDE.md#when-the-session-is-closed)). In `hooks`: the webhook's name (in plain text), a hash of its address, the session id, the kind of the service, on or off, when it was made, the minute of the last event, and whether any network may send (a service on your own server). **No signing secret and no address**: both are only on your computer. Counts for the limits, as numbers, in `counters`, under the webhook's name and a **daily hash of a sender's network** (never the network itself): requests with a false signature and refused requests for each hour (25 hours), the pause of a network that sent a false event (at most 1 hour; its number of false events, 24 hours), whether the webhook takes only the service's own networks today (until 00:00 UTC), and on a day with files of a false signature the networks of real senders (until 00:00 UTC). |
| **A webhook event from peerlink's own sender** (`peerlink hook send` in your script, and peerlink's step for GitHub Actions) | **Yes.** The sender seals the event for your public key before it leaves its computer (`crypto_box_seal`). The proof of who sends (the webhook's secret, or GitHub's token of the run) is inside. | The webhook's address, the size, the time, the sender's network address, and whether the sender said "a file". Never the text, a file, a file name, or the proof. | **Nothing**, as above. |
| **A file with a webhook event** | With peerlink's own sender: **yes**. The file is sealed with its name and the SHA-256 of its bytes, and your helper checks that hash before it saves the file. With curl: **no**, the server has the plain bytes for one request. Who makes the hash: `peerlink hook send` on the sender's computer; with curl nobody sends one, the signature covers every byte, and your helper makes the hash itself. | The size, and for curl the bytes and the name. | **Nothing.** The bytes go through your open connection in pieces of 512 KB, byte for byte. A count of the files of the day (a number). |
| **A chat app** (Claude, ChatGPT and others, through MCP) | **No.** The chat company's server is the other end and has the text. | **The question and the answer in plain text, in the chat Worker's memory for one request.** The Worker seals the question for your computer's key at once, and gives the relay only the **hash** of the chat app's address. The relay sees: the hash of the address, the id of the chat app, a tag of the session's name (a keyed hash that it cannot turn back into the name), the size, the time. Never the name or the folder of a session, and never the plain address. The chat company sees the names and the last two folder parts of the sessions that you shared with its app. | **No question and no answer** (from 0.3.0 on). A question goes to the session if that is open in this moment, or it is refused: a closed session gets nothing, and the chat app hears at once "closed. Nothing was sent". The answer waits in the memory of the session's helper on your computer until the chat app asks for it, and is gone when that session ends. What is stored is the list below ("What a connected chat app leaves at the server"). |
| **A file to or from a chat app** | To your session: **yes from your browser** (the page encrypts it for your computer, with the SHA-256 of the file inside; `curl` and ChatGPT's own file store give the plain file to the chat Worker, which encrypts it at once). From your session to the chat: **no**. A file that your chat app asks a session for goes through peerlink's chat server to the chat app. The chat server opens it in memory and stores nothing. The chat company and its model read it. A picture (up to 3 MB) goes as a picture and a text file (up to 60 KB) as text; any other file is not shown, and the chat reads one sentence why. | The size; for a file that did not come from the page, the bytes in the chat Worker's memory for one request. For a file from your session: the whole file, in the chat Worker's memory for the one answer that gives it to the chat. The relay passes the encrypted bytes through your session's open connection and compares their SHA-256 with what your computer says it got. | **Nothing of the file.** No object in the bucket, no row of a file. For the time of a link (30 minutes for a file to the session, at most 24 hours for a file from it, and never longer than the session is open): the hash of the link, the session id and the id of the chat app, table `chat_links`. |
| **An invite link** | Your display name is sealed with the secret part of the link, which the server never gets. | That a link was made and used, by which codes, and when. | `invites`: a hash of the link, a check value (a hash of your code and keys, made with the link's secret, so the server cannot put in other keys), your display name sealed with the link's secret (only who has the link can open it), its end (24 hours, at most 7 days). When it is used: `invites_used` keeps the other person's code, public keys, server, username, check value, sealed display name, and the time of the accept by their clock with its own check value (a hash made with the link's secret, so the server cannot move that time) until a helper of yours connects them (at your next start, or at once when one is open); then only the hash, the code and your check value stay, until the link's end. No notice waits anywhere. |
| **A username** | No. It is public by its nature. | The name and your code. | `usernames`, `own_names`: the name with your code, **for ever**, also after you leave (nobody else can take it). |
| **A checked mail address** (`peerlink email`) | No. | The address, for the moment of sending the code. The mail company (Cloudflare) sees the address, the text and the time, and keeps its own record for up to 30 days. | `emails`: two keyed hashes of the address (the key is a secret of the Worker, not in the database). `mail_code`: a hash of the code for 15 minutes. `mails_to`: counts. A replaced address goes after 7 days. Never the address. |
| **An org** (`peerlink org`: the usernames of the accounts at one company mail domain) | No. A username is public by its nature; the work mail address is checked as above. | The address, for the moment of sending the code. The mail domain at the join, and when its daily check is due (then the domain goes to Cloudflare's DNS service for one question). Who asks for the list: each request is signed by one account. | In an object of its own (`orgs`, `org_members`, `org_days`, `org_joined`): a keyed hash of the domain as the org's id; for each member its code, username, day of joining and two keyed hashes of its address; numbers of each day; for 30 days a keyed hash of each mailbox that joined. `org_mailboxes`: a keyed hash of each mailbox that got an org mail, with a number and two times (7 days, or 90 days after a right code). `mail_code`: a hash of the code for 15 minutes. Never the domain, the address or the code. Until `peerlink org leave` or `peerlink uninstall`; the full list is "What the server stores for an org" in [SECURITY.md](SECURITY.md). |

## What a connected chat app leaves at the server

You connect a chat app one time (`peerlink mcp start`), with an address that works for one sign-in. After that you share
sessions with it, one by one (`peerlink share with claude chat`). This is all that the server holds for it:

| Stored | Where | Form | Until | You remove it with |
| --- | --- | --- | --- | --- |
| The address of the chat app | `mcp` (directory), `chat_apps.addr` (your mailbox) | **a hash** | you disconnect it, or 90 days with no use | `peerlink mcp stop <name>`, `peerlink uninstall`, new keys |
| The chat app | `chat_apps` | a random id (your computer made it); **a hash of its key** (the key itself is on your computer and inside the chat app's token); two times (made, last used) | the same | the same |
| Its counts | `chat_apps` | four numbers: the hour and its count, the day and its count (for 30 messages an hour and 200 a day) | the same | the same |
| The 24 hours of a new address | `chat_apps` | the end time; the id of the session where you typed the start; only when you chose a row or a name before the sign-in: the name of one session with its row, how many more sessions it gets, and your name for the connection, **locked** with a key from the address itself (the relay has only the hash of the address, so it cannot open them) | the sign-in, or 24 hours | it ends by itself |
| Which session it reaches | `chat_shares` | the session id (random); a tag of the session's name (a keyed hash; when two sessions of this chat app have one name, of the name and the folder); **the session's name (and, only when two sessions of this chat app have one name, the last two parts of its folder, `client-a/api`), locked** with the chat app's key, which the relay does not have; a time | you unshare it; a new conversation in that folder; 30 days in which the server did not see that session | `peerlink unshare <name>`, `peerlink mcp stop <name>` |
| A link for one file | `chat_links`, `mcp` (directory) | the hash of the link, the session id, the id of the chat app, the end time | the file was saved, 30 minutes (to the session) or 24 hours (from it) | it ends by itself |
| The sign-in | KV store `OAUTH_KV` of the chat Worker, keys `grant:` and `token:` | under the **hash** of the address: the id of the chat app, the id of its registration, hashes of its tokens, and the app's key and your public key **encrypted with the token**. The sign-in library also writes **the address itself** into the grant (`resource`); it opens nothing after the one sign-in. (A sign-in at the shared address writes the shared address there: its grant holds no address of a person.) | you disconnect it (`peerlink mcp stop` tells the chat Worker to delete these records); if that call did not arrive: the chat app's next call, or 90 days with no use | `peerlink mcp stop <name>`, `peerlink uninstall` |
| The one-time code of the shared address (`https://chat.peerlink-cli.com/mcp`, for the directory listings) | KV store, keys `code:` | under a **hash of the code**: the address, **encrypted with a key from the code** | the sign-in, or 24 hours | it ends by itself |
| The chat app's registration | KV store, keys `client:` | the name and the return addresses that the chat app gave; nothing of you | 90 days with no use | it holds nothing of you |

The locked name is the one sealed text that this part keeps at the server: without it the chat app could
not show you the name of a closed session. No question, no answer and no file is in this list.

What the relay learns, and does not store: while a window is closed and peerlink's background service holds that session
for a chat app (with Read only, Always allow or It's me), the relay sees that a second connection of your account holds that
session for these chat apps, with a state word (opens, opening, works, done). It keeps this in memory only, while that
connection is online, and never sees text, names, rows or folders in it. A chat app's call can wait up to 45 seconds for
your session: the relay counts that waiting time as object time of the month.

## Everything else that is stored

| What | Table | For how long |
| --- | --- | --- |
| Your two public keys, and settings of your code (also one mark when an old peerlink of yours met an answer "update peerlink", and one mark for a test account of peerlink itself: for the totals of `peerlink stats`) | `meta` | until `peerlink uninstall` |
| A hash of the last keys of a code that left, so nobody else becomes that code | `left_codes` | for ever |
| Your contact list: codes, "allowed" or "blocked" | `contacts` | until you remove one, or uninstall |
| Who may reach which session: a session id and codes; for each code the session's name and the row, sealed for that person (at most 400 characters, the server cannot open it) | `shares` | until unshare, or uninstall |
| The same entries again, in the mailbox of the person that a session is shared with: the owner's code, the session id, the sealed name | `shared_to_me` | until the owner stops the share or leaves, or this person blocks the owner |
| Each session: its random id, a random id of the running helper, the last time it was seen, its state (online, busy, closed) | `sessions` | 30 days after it was last seen |
| The small mark: that a code has a notice for this person ("in"), or this person has one for a code ("out"); two codes, a short word and a time, never which notice | `marks` | until both are online together, at most 7 days (at most 200 for one person) |
| Counts for the limits of one person, with their end time | `counters` | at most one day |
| A hash of each signed request of the last minutes, against a replay | `seen_sigs` | about 10 minutes |
| Counts for one network address: a hash of the address that is keyed with the day | `ip_codes` | until the next day |
| Sums of requests and rows for the whole server, for its monthly guard (it slows the server down in steps, so that it spends no dollar above the operator's plan: [CAPACITY.md](CAPACITY.md)) | `usage` | 62 days |
| Numbers for the whole server: how many people signed up, and how many deleted their account, with the day when counting began. For a deleted account also one of six ages (10 minutes, 1 hour, 1 day, 7 days, later, not known) and the most it used (contacts, a chat app, a webhook, only sessions, nothing), each as one more in a total. How many accounts met an answer "update peerlink" (an old peerlink), and how many of them deleted their account. The row that a person chose at `peerlink uninstall` for why (or none), as one more in the total of that row. Tests of peerlink itself, counted apart. Never who. Only the operator reads them (`peerlink stats`) | `people` | for ever |
| Usage alerts for the operator that came while no helper of the operator was online: numbers and short words only (which limit, which percent, which day), never a text, at most 20. (Any other alert, for example a paused org, is not kept: an open helper of the operator hears it, or nobody.) | `meta` (key `alerts`, in the operator's own object) | until the operator's next login |
| Where a webhook address, the address of a chat app, a link for a file of a chat, or an invite belongs: its hash and a code | `hooks`, `mcp`, `invites` (directory) | as long as the thing itself |
| A webhook: its name, a hash of its address, the session id, the kind of the service, on or off (off and not told yet: its session hears it at its next login; no notice waits anywhere), two times | `hooks` (in your own object) | until `peerlink webhook stop <name>`, or uninstall |

No notice of the server waits anywhere: from 0.3.0 on, nothing writes to the table `envelopes`. A notice of the server
(a webhook was turned off, a usage alert, "that session closed") goes to a helper that is open in that moment, or it is
not kept; the two exceptions are the two rows above, as state with no text. Rows that a server before 0.3.0 left in
`envelopes` go to the first session that logs in, or end after 7 days.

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
- It can read the webhook bodies of services and chat texts, because those arrive in plain text. It cannot read an event of
  peerlink's own sender (`peerlink hook send`, the step for GitHub Actions): those are sealed for your key.
- It cannot invent a webhook event: your helper takes an event only when its signature is correct for a secret that the
  server never has. Two limits of that, said openly. A GitLab webhook with GitLab's older secret token has no signature,
  only a token that travels with each event: a changed server that saw one such event could make more (GitLab's signing
  token, which peerlink uses for GitLab.com, has no such limit). And a real GitHub or Sentry event carries no signed time: a changed
  server, or an admin of the repository (GitHub shows every delivery with its headers in "Recent deliveries"), could send
  it a second time later. Your helper drops a repeat that it remembers (the newest 5,000 events, in memory); after the
  session starts again, that list is empty. Stripe, Slack, Linear, GitLab's signing token and your own scripts sign the
  time, so an old copy is refused also then.
- It cannot make itself a chat app of yours, and cannot make a message of your chat app. Your computer takes a chat app
  only with the chat Worker's proof of its sign-in: an HMAC with a key from the app's address, which the server never
  gets (it has only the address's hash), so the server can neither make a sign-in nor give a real one of another address
  again. After that each message carries a proof with the app's key, which the server never gets either (it has only the
  key's hash). It cannot give a message for one session to another one, and cannot give it later: your computer checks
  the session and the time in each message, and its own list of shared sessions decides. It cannot give the answer of one
  message, or of one session, for another one: your computer locks each answer with the app's key, with the message's id
  and the session's tag inside, and the chat Worker shows it only for that message of that session. (The one way around this: a
  person who has the address in its 24 hours, for example the chat company or a screenshot of it, can sign in with it
  anyway; with a changed server, that person could also make the proof.)
- It could show a chat app the locked name of a session again after you unshared it. A message for that session is
  refused by your computer.
- It can see who talks to whom, when, and how much.

## Webhooks: what is on your own computer instead

| What | Where | For how long, and how you remove it |
| --- | --- | --- |
| The signing secret of each service, the webhook's address, your instruction, the commands that you allowed, and for GitHub Actions the repository that may send | `~/.peerlink/hooks.json` (only your user can read it) | until `peerlink webhook stop <name>`; `peerlink uninstall` removes the file |
| Which events came (their ids, the newest 5,000), so that a repeat is dropped | the memory of the session's helper | until the session closes |
| How many false events each webhook dropped today | the memory of the session's helper (the line in `peerlink status` comes from the server's numbers above) | until the session closes |
| A file that came with a message or an event | the folder of received files (`~/Library/Caches/peerlink-received` on a Mac, `~/.cache/peerlink-received` on Linux, `%LOCALAPPDATA%\peerlink-received` on Windows) | 24 hours, at most 500 MB together |
| An event that the agent did not read yet (a window that cannot wake up, or more events than 20 an hour): the allowed fields of the event, never the whole body | `~/.peerlink/state.json` | until the agent reads it |

To check a GitHub Actions event, your helper asks GitHub for its public keys (`token.actions.githubusercontent.com`), at
most one time in 5 minutes. GitHub sees that request from your computer. No other webhook makes your computer call anybody.

Once a day, peerlink reads the newest version number from its website (`https://peerlink-cli.com/latest.json`, a public
file), with nothing about you in the request. The website (at Vercel) sees that request from your computer.
`PEERLINK_NO_UPDATE_CHECK=1` turns it off.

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
chat apps with their addresses and shares, invites, files and your place in an org. For each chat app it also tells the chat Worker to delete the
sign-in records (if the computer is offline at that moment, they go at the chat app's next call, or after 90 days with no use). Two things stay: your username with your old code, and a hash of your last keys (both
so that nobody can take your place). What other people have stays with them.
