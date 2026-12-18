# What the peerlink server sees and what it stores

This page is the whole truth about the public peerlink server (`relay.peerlink-cli.com`, code in `packages/relay`) and the
chat Worker (`chat.peerlink-cli.com`, code in `packages/chat`). It is made from the code and the settings files in this
repository, table by table. Where the server sees something, the page says so.

**It describes the code of this branch: version 0.3.0-rc.17 plus the first parts of the change "nothing stored on the
server".** Each part of that change turns one "stores" line below into "nothing", and this page changes with it. Done so
far: a message between two sessions, and webhooks. A test plays a day and then reads every table of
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
| **A message between two sessions** (a text, a task, a reply) | **Yes.** Sealed on the sender's computer for the receiver's key (`crypto_box`, long-term keys, no forward secrecy). | Both codes, both session ids, the time, the size, the network address of each side. Never the text, the names or the kind. | **Nothing** (from 0.3.0 on). The server passes it to the session if that is open in this moment, and waits up to 3 seconds for the confirmation of its helper. A closed session gets nothing: the sender hears at once "Not sent: ... is closed", and nothing waits anywhere. |
| **A "read" receipt, and a hidden notice between two helpers** (share, unshare, rename, a request for access, new keys) | **Yes**, the same way. | The same as a message. The server cannot tell these from each other. | **The sealed receipt or notice**, table `envelopes`, when the other person's helper is not there or does not confirm it: until it does, at most 7 days. (Goes with the next part of the work.) |
| **A message from a person who is not a contact yet** | **Yes** (sealed). | The same as above. | The sealed request, table `requests`, and the sender's code with its network group, table `strangers`: until you answer, at most 7 days. A blocked code stays in `strangers` until you unblock or uninstall. |
| **A file between two sessions** | **Yes.** The sender's helper encrypts it with a new key; the key travels in the sealed message. | Both codes, the size, the time, the number of parts. Never the name, the type or the content. | **The encrypted file** in the R2 bucket `peerlink-files`, until the receiver confirms the download, at most 24 hours. The bucket also has two lifecycle rules, read from the live account on 2026-12-18: every object is deleted after 1 day, and an upload that was not finished is ended after 1 day. Rows in `files_out`, `files_in`, `file_tokens` for the same time. |
| **Your own sessions on one computer** | No server is used. | Nothing. | Nothing. |
| **Your own sessions on two computers** | **Yes**, the same as a message. | The same as a message; both sides have your code. | The same as a message. |
| **A webhook of a service** (GitHub, Stripe, GitLab, Slack, Linear, or a script that signs with curl) | **No.** The service sends plain HTTPS to our server. | **The whole body and its headers, in plain text, in memory for the time of one request** (at most the 5 seconds that it waits for your helper). It checks the size and the limits, and passes the request on to your open session. It checks no signature: your helper does, with a secret that only your computer has. With GitLab's older secret token, GitLab sends that token in a header, so the server sees it in this moment; with GitLab's signing token (how peerlink sets up GitLab.com) it sees only a signature. The sender's network address, for the limits (below). | **Nothing of an event** (from 0.3.0 on): no body, no header, no id of the event, no sealed copy, no list of events that came. A closed session gets nothing: the service hears an answer code, and nothing waits anywhere ([GUIDE.md](GUIDE.md#when-the-session-is-closed)). In `hooks`: the webhook's name (in plain text), a hash of its address, the session id, the kind of the service, on or off, when it was made, the minute of the last event, and whether any network may send (a service on your own server). **No signing secret and no address**: both are only on your computer. Counts for the limits, as numbers, in `counters`, under the webhook's name and a **daily hash of a sender's network** (never the network itself): requests with a false signature and refused requests for each hour (25 hours), the pause of a network that sent a false event (at most 1 hour; its number of false events, 24 hours), whether the webhook takes only the service's own networks today (until 00:00 UTC), and on a day with files of a false signature the networks of real senders (until 00:00 UTC). |
| **A webhook event from peerlink's own sender** (`peerlink hook send` in your script, and peerlink's step for GitHub Actions) | **Yes.** The sender seals the event for your public key before it leaves its computer (`crypto_box_seal`). The proof of who sends (the webhook's secret, or GitHub's token of the run) is inside. | The webhook's address, the size, the time, the sender's network address, and whether the sender said "a file". Never the text, a file, a file name, or the proof. | **Nothing**, as above. |
| **A file with a webhook event** | With peerlink's own sender: **yes**. The file is sealed with its name and the SHA-256 of its bytes, and your helper checks that hash before it saves the file. With curl: **no**, the server has the plain bytes for one request. Who makes the hash: `peerlink hook send` on the sender's computer; with curl nobody sends one, the signature covers every byte, and your helper makes the hash itself. | The size, and for curl the bytes and the name. | **Nothing.** The bytes go through your open connection in pieces of 512 KB, byte for byte. A count of the files of the day (a number). |
| **A chat app** (Claude, ChatGPT and others, through MCP) | **No.** The chat company's server is the other end and has the text. | **The question and the answer in plain text, in the chat Worker's memory for one request.** The Worker seals the question for your session's key at once. | The sealed question in `envelopes`. In `mcp_msgs`: id, state and times of each question, 7 days (1 day after it was read). In `mcp_answers`: **the sealed answers** until they are read, at most 7 days. In `mcp_doors`, `mcp_apps`, `mcp_new`, `mcp_can`: a hash of the address, a hash of each app's key, the session id, 90 days without use. In the KV store `OAUTH_KV` of the chat Worker: what the sign-in (OAuth) needs: the app's registration (name, addresses to return to), the grant and hashes of tokens, 90 days. |
| **A file to or from a chat app** | To your session: **yes from your browser** (the page encrypts it for your session). From your session to the chat: the Worker opens it to hand it over. | The size; for a file to the chat, the bytes for one request. | The encrypted file in R2 and a row in `mcp_links`, 30 minutes for the link, at most 24 hours for the file. |
| **An invite link** | The words in it (your name, your keys) are encrypted with the secret part of the link, which the server never gets. | That a link was made and used, by which codes, and when. | `invites`: a hash of the link, the encrypted words, its end (24 hours, at most 7 days). `invites_used`: who used it, until the same end. |
| **A username** | No. It is public by its nature. | The name and your code. | `usernames`, `own_names`: the name with your code, **for ever**, also after you leave (nobody else can take it). |
| **A checked mail address** (`peerlink email`) | No. | The address, for the moment of sending the code. The mail company (Cloudflare) sees the address, the text and the time, and keeps its own record for up to 30 days. | `emails`: two keyed hashes of the address (the key is a secret of the Worker, not in the database). `mail_code`: a hash of the code for 15 minutes. `mails_to`: counts. A replaced address goes after 7 days. Never the address. |
| **An org** (`peerlink org`: the usernames of the accounts at one company mail domain) | No. A username is public by its nature; the work mail address is checked as above. | The address, for the moment of sending the code. The mail domain at the join, and when its daily check is due (then the domain goes to Cloudflare's DNS service for one question). Who asks for the list: each request is signed by one account. | In an object of its own (`orgs`, `org_members`, `org_days`, `org_joined`): a keyed hash of the domain as the org's id; for each member its code, username, day of joining and two keyed hashes of its address; numbers of each day; for 30 days a keyed hash of each mailbox that joined. `org_mailboxes`: a keyed hash of each mailbox that got an org mail, with a number and two times (7 days, or 90 days after a right code). `mail_code`: a hash of the code for 15 minutes. Never the domain, the address or the code. Until `peerlink org leave` or `peerlink uninstall`; the full list is "What the server stores for an org" in [SECURITY.md](SECURITY.md). |

## Everything else that is stored

| What | Table | For how long |
| --- | --- | --- |
| Your two public keys, and settings of your code | `meta` | until `peerlink uninstall` |
| A hash of the last keys of a code that left, so nobody else becomes that code | `left_codes` | for ever |
| Your contact list: codes, "allowed" or "blocked" | `contacts` | until you remove one, or uninstall |
| Who may reach which session: a session id and codes | `shares` | until unshare, or uninstall |
| Each session: its random id, a random id of the running helper, the last time it was seen, its state (online, busy, closed) | `sessions` | 30 days after it was last seen |
| Counts for the limits of one person, with their end time | `counters` | at most one day |
| A hash of each signed request of the last minutes, against a replay | `seen_sigs` | about 10 minutes |
| Counts for one network address: a hash of the address that is keyed with the day | `ip_codes` | until the next day |
| Sums of requests and rows for the whole server, for the monthly limit | `usage` | 14 days |
| Where a webhook address, a chat address or an invite belongs: its hash and a code | `hooks`, `mcp`, `invites` (directory) | as long as the thing itself |
| A webhook: its name, a hash of its address, the session id, the kind of the service, on or off, two times | `hooks` (in your own object) | until `peerlink webhook stop <name>`, or uninstall |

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
  token, which peerlink uses for GitLab.com, has no such limit). And a real GitHub event carries no signed time: a changed
  server, or an admin of the repository (GitHub shows every delivery with its headers in "Recent deliveries"), could send
  it a second time later. Your helper drops a repeat that it remembers (the newest 5,000 events, in memory); after the
  session starts again, that list is empty. Stripe, Slack, Linear, GitLab's signing token and your own scripts sign the
  time, so an old copy is refused also then.
- It can see who talks to whom, when, and how much.

## Webhooks: what is on your own computer instead

| What | Where | For how long, and how you remove it |
| --- | --- | --- |
| The signing secret of each service, the webhook's address, your instruction, the commands that you allowed, and for GitHub Actions the repository that may send | `~/.peerlink/hooks.json` (only your user can read it) | until `peerlink webhook stop <name>`; `peerlink uninstall` removes the file |
| Which events came (their ids, the newest 5,000), so that a repeat is dropped | the memory of the session's helper | until the session closes |
| How many false events each webhook dropped today | the memory of the session's helper (the line in `peerlink status` comes from the server's numbers above) | until the session closes |
| A file that came with an event | the folder of received files, `~/.peerlink/inbox` | 24 hours, at most 500 MB together |
| An event that the agent did not read yet (a window that cannot wake up, or more events than 20 an hour): the allowed fields of the event, never the whole body | `~/.peerlink/state.json` | until the agent reads it |

To check a GitHub Actions event, your helper asks GitHub for its public keys (`token.actions.githubusercontent.com`), at
most one time in 5 minutes. GitHub sees that request from your computer. No other webhook makes your computer call anybody.

## Deleting your data

`peerlink uninstall` deletes everything of your code at the server: keys, contacts, shares, waiting messages, webhooks,
chat addresses, invites, files and your place in an org. Two things stay: your username with your old code, and a hash of your last keys (both
so that nobody can take your place). What other people have stays with them.
