# What the peerlink server sees and what it stores

This page is the whole truth about the public peerlink server (`relay.peerlink-cli.com`, code in `packages/relay`) and the
chat Worker (`chat.peerlink-cli.com`, code in `packages/chat`). It is made from the code and the settings files in this
repository, table by table. Where the server sees something, the page says so.

**It describes the code of this branch: version 0.3.0-rc.17 plus the first parts of the change "nothing stored on the
server".** Each part of that change turns one "stores" line below into "nothing", and this page changes with it. Done so
far: a message between two sessions, what a closed session's helper keeps (nothing), a contact request, everything of a chat app (its questions, its answers, its files), and a share or an unshare. A test plays a day and then reads every table of
every object, the bucket and the KV store (`packages/relay/test/day-storage.test.ts`). It holds the list of what may stay,
column by column, and the list of what is still stored today with the step that removes each entry; anything else fails
it. A command that lets the operator of any peerlink server run the same check on the real storage comes with the last
step.

Words: a **code** is a person's address (`pl-XXXX-XXXX`). A **session id** is a random name of one session; the name that
you see ("shop") travels only inside encrypted messages. **Sealed** means encrypted on a computer for one receiver's
public key; the server cannot open it.

## The doors

| Door | End-to-end encrypted? | What the server sees while it passes it on | What it stores, and for how long |
| --- | --- | --- | --- |
| **A message between two sessions** (a text, a task, a reply) | **Yes.** Sealed on the sender's computer for the receiver's key (`crypto_box`, long-term keys, no forward secrecy). | Both codes, both session ids, the time, the size, the network address of each side. Never the text, the names or the kind. | **Nothing** (from 0.3.0 on). The server passes it to the session if that is open in this moment, and waits up to 3 seconds for the confirmation of its helper. A closed session gets nothing: the sender hears at once "Not sent: ... is closed", and nothing waits anywhere. When a session closes while it has your message, the server tells your session so if it is open in that moment; that notice is kept nowhere either. |
| **A share, an unshare, a new name of a session** | The session's name and what the person may do there are sealed by the owner's helper for that one person. Who may reach which session is not sealed: the server needs it to pass a message on. | The owner's code, the session id, the other person's code. Never the name. | The list itself (see `shares` and `shared_to_me` below), as long as the share lasts. No notice waits anywhere: an open helper gets its entry at once, a closed one at its next login. |
| **A "read" receipt, and a hidden notice between two helpers** (a request for access and its answer, new keys) | **Yes**, the same way. | The same as a message. The server cannot tell these from each other. | **The sealed receipt or notice**, table `envelopes`, when the other person's helper is not there or does not confirm it: until it does, at most 7 days. (Goes with the next part of the work.) |
| **A message from a person who is not a contact yet** (a contact request) | **Yes** (sealed). | The same as a message. | **Nothing of the message.** It goes to a helper of yours that is open in this moment, which keeps it on your computer until you answer (7 days at most). If none is open, it is lost; the sender gets the same answer in both cases, so a stranger cannot learn if you are there. Stored, in `strangers`: the sender's code, the group of its network and the time, for the limits (7 days); a blocked code stays until you unblock or uninstall. |
| **A file between two sessions** | **Yes.** The sender's helper encrypts it with a new key; the key travels in the sealed message. | Both codes, the size, the time, the number of parts. Never the name, the type or the content. | **The encrypted file** in the R2 bucket `peerlink-files`, until the receiver confirms the download, at most 24 hours. The bucket also has two lifecycle rules, read from the live account on 2026-12-18: every object is deleted after 1 day, and an upload that was not finished is ended after 1 day. Rows in `files_out`, `files_in`, `file_tokens` for the same time. |
| **Your own sessions on one computer** | No server is used. | Nothing. | Nothing. |
| **Your own sessions on two computers** | **Yes**, the same as a message. | The same as a message; both sides have your code. | The same as a message. |
| **A webhook** (GitHub, Stripe, GitLab, your script) | **No.** The service sends plain HTTPS to our server. | **The whole body and its headers, in plain text, in memory for the time of one request.** The server checks the signature, keeps the allowed fields, and seals the result for your key. | The sealed event in `envelopes` (as a message). In `hooks`: the webhook's name (in plain text), a hash of its address and the address itself sealed for you, the session id, the kind of signature, **the signing secret of the service in plain text** (for GitHub Actions: the repository, branch and workflow that may send), header names, which fields may pass, the time of the last event. In `hook_dedupe`: the delivery id of the service or a hash of the body, for 15 minutes to 30 days, against a second delivery. |
| **A file with a webhook event** | **No**: the server has the file in plain bytes for one request, then seals it. | The file. | The sealed file in R2, as a file. |
| **A chat app** (Claude, ChatGPT and others, through MCP) | **No.** The chat company's server is the other end and has the text. | **The question and the answer in plain text, in the chat Worker's memory for one request.** The Worker seals the question for your computer's key at once, and gives the relay only the **hash** of the chat app's address. The relay sees: the hash of the address, the id of the chat app, a tag of the session's name (a keyed hash that it cannot turn back into the name), the size, the time. Never the name or the folder of a session, and never the plain address. The chat company sees the names and the last two folder parts of the sessions that you shared with its app. | **No question and no answer** (from 0.3.0 on). A question goes to the session if that is open in this moment, or it is refused: a closed session gets nothing, and the chat app hears at once "closed. Nothing was sent". The answer waits in the memory of the session's helper on your computer until the chat app asks for it, and is gone when that session ends. What is stored is the list below ("What a connected chat app leaves at the server"). |
| **A file to or from a chat app** | To your session: **yes from your browser** (the page encrypts it for your computer, with the SHA-256 of the file inside; `curl` and ChatGPT's own file store give the plain file to the chat Worker, which encrypts it at once). From your session to the chat: the file is locked on your computer with a key that stands only in the link. | The size; for a file that did not come from the page, the bytes in the chat Worker's memory for one request. The relay passes the encrypted bytes through your session's open connection and compares their SHA-256 with what your computer says it got. | **Nothing of the file.** No object in the bucket, no row of a file. For the time of a link (30 minutes for a file to the session, at most 24 hours for a file from it, and never longer than the session is open): the hash of the link, the session id and the id of the chat app, table `chat_links`. |
| **An invite link** | The words in it (your name, your keys) are encrypted with the secret part of the link, which the server never gets. | That a link was made and used, by which codes, and when. | `invites`: a hash of the link, the encrypted words, its end (24 hours, at most 7 days). `invites_used`: who used it, until the same end. |
| **A username** | No. It is public by its nature. | The name and your code. | `usernames`, `own_names`: the name with your code, **for ever**, also after you leave (nobody else can take it). |
| **A checked mail address** (`peerlink email`) | No. | The address, for the moment of sending the code. The mail company (Cloudflare) sees the address, the text and the time, and keeps its own record for up to 30 days. | `emails`: two keyed hashes of the address (the key is a secret of the Worker, not in the database). `mail_code`: a hash of the code for 15 minutes. `mails_to`: counts. A replaced address goes after 7 days. Never the address. |

## What a connected chat app leaves at the server

You connect a chat app one time (`peerlink mcp start`), with an address that works for one sign-in. After that you share
sessions with it, one by one (`peerlink share with claude chat`). This is all that the server holds for it:

| Stored | Where | Form | Until | You remove it with |
| --- | --- | --- | --- | --- |
| The address of the chat app | `mcp` (directory), `chat_apps.addr` (your mailbox) | **a hash** | you disconnect it, or 90 days with no use | `peerlink mcp stop <name>`, `peerlink uninstall`, new keys |
| The chat app | `chat_apps` | a random id (your computer made it); **a hash of its key** (the key itself is on your computer and inside the chat app's token); two times (made, last used) | the same | the same |
| Its counts | `chat_apps` | four numbers: the hour and its count, the day and its count (for 30 messages an hour and 200 a day) | the same | the same |
| The 10 minutes of a new address | `chat_apps` | the end time; the id of the session where you typed the start; only after `peerlink mcp start <row>`: that session's name and the row, **locked** with a key from the address itself (the relay has only the hash of the address, so it cannot open them) | the sign-in, or 10 minutes | it ends by itself |
| Which session it reaches | `chat_shares` | the session id (random); a tag of the session's name (a keyed hash; when two sessions of this chat app have one name, of the name and the folder); **the session's name and the last two parts of its folder (`client-a/api`), locked** with the chat app's key, which the relay does not have; a time | you unshare it; a new conversation in that folder; 30 days in which the server did not see that session | `peerlink unshare <name>`, `peerlink mcp stop <name>` |
| A link for one file | `chat_links`, `mcp` (directory) | the hash of the link, the session id, the id of the chat app, the end time | the file was saved, 30 minutes (to the session) or 24 hours (from it) | it ends by itself |
| The sign-in | KV store `OAUTH_KV` of the chat Worker, keys `grant:` and `token:` | under the **hash** of the address: the id of the chat app, the id of its registration, hashes of its tokens, and the app's key and your public key **encrypted with the token**. The sign-in library also writes **the address itself** into the grant (`resource`); it opens nothing after the one sign-in | you disconnect it (`peerlink mcp stop` tells the chat Worker to delete these records); if that call did not arrive: the chat app's next call, or 90 days with no use | `peerlink mcp stop <name>`, `peerlink uninstall` |
| The chat app's registration | KV store, keys `client:` | the name and the return addresses that the chat app gave; nothing of you | 90 days with no use | it holds nothing of you |

The locked name (with its folder) is the one sealed text that this part keeps at the server: without it the chat app could
not show you the name of a closed session. No question, no answer and no file is in this list.

What the relay learns, and does not store: while a window is closed and peerlink's background service holds that session
for a chat app (only with Always allow or It's me), the relay sees that a second connection of your account holds that
session for these chat apps, with a state word (opens, opening, works, done). It keeps this in memory only, while that
connection is online, and never sees text, names, rows or folders in it. A chat app's call can wait up to 45 seconds for
your session: the relay counts that waiting time as object time of the month.

## Everything else that is stored

| What | Table | For how long |
| --- | --- | --- |
| Your two public keys, and settings of your code | `meta` | until `peerlink uninstall` |
| A hash of the last keys of a code that left, so nobody else becomes that code | `left_codes` | for ever |
| Your contact list: codes, "allowed" or "blocked" | `contacts` | until you remove one, or uninstall |
| Who may reach which session: a session id and codes; for each code the session's name and the row, sealed for that person (at most 400 characters, the server cannot open it) | `shares` | until unshare, or uninstall |
| The same entries again, in the mailbox of the person that a session is shared with: the owner's code, the session id, the sealed name | `shared_to_me` | until the owner stops the share or leaves, or this person blocks the owner |
| Each session: its random id, a random id of the running helper, the last time it was seen, its state (online, busy, closed) | `sessions` | 30 days after it was last seen |
| Counts for the limits of one person, with their end time | `counters` | at most one day |
| A hash of each signed request of the last minutes, against a replay | `seen_sigs` | about 10 minutes |
| Counts for one network address: a hash of the address that is keyed with the day | `ip_codes` | until the next day |
| Sums of requests and rows for the whole server, for the monthly limit | `usage` | 14 days |
| Where a webhook address, the address of a chat app, a link for a file of a chat, or an invite belongs: its hash and a code | `hooks`, `mcp`, `invites` (directory) | as long as the thing itself |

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
- It cannot make a message of your chat app (it has only the hash of the app's key), cannot give a message for one
  session to another one, and cannot give it later: your computer checks the session and the time in each message, and
  its own list of shared sessions decides.
- It could show a chat app the locked name of a session again after you unshared it. A message for that session is
  refused by your computer.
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
- **Who wrote to this session** (for "reply"): ids and codes of the messages that came, no text.
- What your agent read is in the agent's own conversation, like everything else that you or it typed there. That file is
  the agent's, not peerlink's.

## Deleting your data

`peerlink uninstall` deletes everything of your code at the server: keys, contacts, shares, waiting messages, webhooks,
chat apps with their addresses and shares, invites and files. For each chat app it also tells the chat Worker to delete the
sign-in records (if the computer is offline at that moment, they go at the chat app's next call, or after 90 days with no use). Two things stay: your username with your old code, and a hash of your last keys (both
so that nobody can take your place). What other people have stays with them.
