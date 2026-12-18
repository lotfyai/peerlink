# Capacity of the relay

How many people one relay can carry, where its limits are, what happens at a limit, and how to see it early. Numbers marked *measured* come from the load test in this repository (`packages/relay/load`). Numbers marked *calculated* follow from Cloudflare's published limits (read on 2026-12-17) and the measured calls for each action. No test at the size of Cloudflare ran yet.

## The rule

One Durable Object does about 1,000 simple requests a second (Cloudflare's soft limit). There can be as many objects as needed. So nothing that grows with the number of people may meet in one object:

- **Each person has an own object** (Mailbox): sessions, shares, limits. One busy person slows nobody else down.
- **The shared indexes are spread over 1,792 objects** (`packages/relay/src/shards.ts`): webhook, invite and chat addresses by their hash (256), usernames by their look-alike form (256), what one code owns by the code (1,024), counts of one network by its hash (256). A name is still unique on the whole relay, because all names that look the same meet in one object.
- **The usage counters are a sample**: 1 of 500 counts is sent, with the weight 500 (`STATS_EVERY`). They have an object of their own, so nothing else fails when it is busy.
- **One object, `global`, still has everything for** the bytes in the file bucket (2 or 3 calls for each file) and the verified email (a few calls for each address).

A message, a receipt and a login use no shared object.

## Calls to shared objects for each action (measured)

| Action | Before shards.ts, all to one object | Now | Busiest shared object now |
| --- | --- | --- | --- |
| Sign-up | 3.0 | 3.1, spread | 0.12 (counters) |
| Login | 1.0 | 0.02 | 0.02 (counters) |
| Message with 3 receipts | 1.2 to 4 | 0.05 to 0.1 | 0.1 (counters) |
| Each turn of an agent (busy, idle) | 2 | 0.004 (calculated) | the same |
| Username | 3.0 | 5.0, spread | 0.02 |
| Invite and accept | 4.0 | 2.0, spread | 0.05 |
| Webhook event | 0.3 to 1 | 0.06 to 0.15 | 0.02 |

## The load test (measured on one Mac, 2026-12-17)

1,000 people, real keys and connections, 50 messages a second with 3 receipts each, all 1,000 sessions back at one moment, 2,000 webhook events: **no error**. Messages arrive in 6 ms (p50) and 121 ms (p99). With 2,000 people and 120 messages a second the Mac itself is the limit: nothing is lost, but a message takes about 7 seconds.

The limit of one object, made small on purpose (40 requests a second for each shared object, 400 people, 60 messages a second):

| | Before | Now |
| --- | --- | --- |
| Sign-ups in a second | 14 | 116 |
| Usernames in a second | 12 | 115 |
| Messages, p95 | 994 ms, 6 of 1,200 did not arrive in time | 127 ms, all arrived |
| Calls that the busy object refused | 835 | 0 |

## Where it ends (calculated)

Assumed for one active person and day: 10 logins, 60 turns of an agent, 20 messages sent, 3 receipts for each.

- **Before:** about 210 calls a day for each person to the one object. At 1,000 a second, and a busiest hour with 3 times the average, that is at most about 130,000 active people a day. Much less in three cases: many sessions that connect at the same moment (about 10,000), a wave of sign-ups, or an attacker with about 200 addresses who asks for made-up webhook URLs (then sign-ups, invites, webhooks and chat apps failed for everybody).
- **Now:** the counters are the busiest shared object, with 1,000 calls a second at about 10,000 messages a second. One million active people a day are about 700 messages a second in the busiest hour. Before that number, the cost and the two limits below count.
- **Files:** nothing is stored (from 0.3.0 on): a file goes live from the sender's helper to the receiver's, in pieces through the open connections. Each piece of 2 MiB costs one call between two objects and two incoming frames: a 10 MB file costs about 7.5 billed requests.
- **One address** (one office, one mobile network that hides many people behind one IPv4 address): registered people together 3,000 requests a minute and 40,000 a day, and 80,000 calls inside their mailboxes: enough for more than 1,000 active people. Requests of nobody known: 300 a minute and 5,000 a day. New people from one address: 100 sign-ups a day (`newCodesPerIpDay`). Usernames: the first 20 new names a day need no work (`newUsernamesPerIpDay`); after that each name needs a proof of work that grows by one bit for each 20 further names (`usernamesPerExtraPowBit`, at most `maxUsernamePowBits` 4 more), up to 500 new names a day (`maxUsernamesPerIpDay`). So a talk or a company behind one address is slowed, not locked out; the sign-ups (100) are now the first limit that such a group meets.
- **Mail:** 90 a day, so a month stays under the 3,000 that Workers Paid includes (`mailsPerDay`), when the verified email is on. Three parts, so that an attack on one leaves the others: 25 for the mail of a username, 40 for org codes, 25 for logins. Every mail is counted before it leaves. Of the 40 org codes, 16 are kept for a clean request with more work, so outsiders cannot use up the day (SECURITY.md, "Mail as a target").
- **Orgs:** a look at the list is two object requests (the member's mailbox and the org's object); an account has 10 a day. The lists of public mail domains add 772 KiB to the Worker (281 KiB compressed).

## At a limit

- Open sessions stay connected: their connection belongs to their own object.
- The relay stores no message: it passes it to the open session, and the sender hears "delivered" only after that session's helper confirmed it. A closed session gets nothing, and the sender hears it at once. When there is no connection, or the relay is busy, the message waits on the computer of the sender, sealed, and goes out by itself within 24 hours (one id, so it never arrives twice). The sender reads exactly that. In a terminal command, which ends at once, it is not kept, and the person is told that nothing was sent.
- An object with too much work answers `503 busy` with a random `retry-after`, never "internal error". Questions are asked again when an object only moved or restarted.
- The limits of one network fail open: when their object does not answer, requests go on. A name is never given away when its object cannot say whose it is.
- After a lost connection, each helper waits a random time (0.5 to 1.5 s, then up to 45 s), so a restart does not bring all sessions back at one moment. (Helpers before 0.3.0 wait 1 to 2 s.) A helper that the server refuses (a wrong login, too many sessions, a used-up day or month) waits longer after each try: minutes, then half an hour or some hours.
- A deploy does not close the connections of objects that sleep (Cloudflare's "deferred" code update, the default; read in its documents, not tested here). Objects sleep some seconds after their last message, because no timer keeps them awake any more.
- A session that comes back to more than 200 waiting messages, or 4 MB, gets them in parts.

## What one person uses, and what it costs (calculated)

Assumed for one active person and day: 10 logins, 60 turns of an agent, 20 messages sent, 3 receipts for each. Workers Paid (5 dollars a month) includes 1 million object requests a month, and they are full first. Rows written were most of the cost before; a message between two open sessions writes almost none now (0.2 with 3 receipts, measured; before: 19).

| | Object requests for one person a day | People a day inside the plan | One more dollar |
| --- | --- | --- | --- |
| Before | about 340, and about 134 GB-s of time | about 100 | - |
| Now, helpers of an earlier test version | about 100 | about 320 | about 2,200 more people a day |
| Now, helpers of this version | about 75 | about 440 | about 2,900 more people a day |

**One message, counted** (`packages/relay/test/rows.test.ts`, "what an action costs"): a message between two open sessions with its two receipts ("being read", "read") is 3 calls between the two people's objects and 8 incoming frames on their connections (20 frames are billed as 1 request): **3.4 billed object requests, and no row**. The server keeps no message (docs/WHAT-THE-SERVER-SEES.md), so a message for a closed session is one call to the receiver's object and one frame, and ends there. A later step can make this about 0.2: the sender's helper opens a second connection to the receiver's object (a "guest connection"), so no call between objects is needed. It is not built; it changes only the cost.

Two things are not measured at Cloudflare: how often an object stays awake longer than its work, and the real day of a person. Look at the dashboard (Durable Objects > Metrics) some days after the deploy.

## The soft stop: the bill stays where you put it

`packages/relay/src/month.ts` has all amounts and steps. The relay adds up a sample of what it does, from the first day of your billing month, and slows down in a fixed order before the amounts of the plan end. The amount that is full first counts.

| Used | What stops |
| --- | --- |
| 50% | Nothing. The operator hears it, with the day on which the month is full at this pace |
| 70% | Messages from strangers. One network can make 10 new codes a day, not 100, and requests without a pass get a tenth |
| 85% | New people, people who signed up in the last 3 days, new files. One person has a quarter of the daily amounts, and requests without a pass get a fiftieth |
| 95% | Webhook events and messages of chat apps (`503` with `Retry-After`, so a service that repeats does repeat) |
| 98% | New messages and new connections. What closes or ends something still works, and nothing that waits expires |

Each answer names the day on which it works again. Sessions of one person on one computer never use the server, so they go on. Settings in `wrangler.jsonc`:

- `BUDGET`: `"paid-included"` (by the month), `"free"` (Workers Free, by the UTC day) or `"off"`.
- `BILLING_DAY`: the day on which your paid month starts (Manage Account > Billing).
- `EXTRA_USD`: dollars above the plan that the relay may use before it slows down. `"0"`: none. One dollar is about 6.7 million object requests, more than 6 times what the plan includes.

**Cloudflare's own spending limit** (Billing > Spend Management) is the hard end behind it: there every request of everybody fails until the next month. Set it clearly above `EXTRA_USD` (for example 10 dollars more), because the soft stop works with a sample and hears some things minutes late.

**One day can use at most a fifth of the month.** The same steps count for each UTC day (a normal day uses a thirtieth). So an attack, or a fault in peerlink itself, stops the service for the rest of a day, not for the rest of the month. Webhooks and chat apps together can use at most 30% of a day; after that only they stop, until 00:00 UTC.

### What an attacker can do (calculated from the limits)

Every way to an object has a number for one day, counted before the object opens:

- One code: 1,000 requests (each new connection is one, also when nobody logs in), 6,000 calls to other mailboxes, 30,000 frames. The pass proves to the Worker that it is this code, so a stranger cannot use up the number of somebody else.
- One network at one webhook address: 3,000 requests, also refused ones (a network whose request had a false signature is paused there for 1 minute up to 1 hour, by the Worker alone). The real events of all webhooks of one person: 2,000. One chat app: 3,000 calls (it now reaches all sessions that are shared with it, not one), and all chat apps of one account together: 6,000. The sign-in page of one address: 100 looks, in a number of its own. A question of a chat app is about 2 calls to the person's mailbox (the message, and one call that waits for the answer in the session's helper), where it was about 17 before; a list is one. An address that nobody opened asks one Directory object and no mailbox, and "no such address" is remembered for 60 seconds. The chat Worker's own storage (its sign-in store) and the Directory have a number for one network in one day, as the relay's own requests have: 300 requests that found nothing, 20,000 tokens that did not hold (a chat company's network carries the expired tokens of all its people), 100 registrations of a chat app; after it that network is refused before the next read or write.
- **The time that a chat app's call waits.** A question waits up to 45 seconds for the answer in the session's helper, and the person's object is awake for all of it (128 MB). One full wait is about 45 s x 0.128 GB = 5.8 GB-s; the relay counts this waiting time as object time (`do_ms`), so the month and the soft stops see it. A normal day of phone use, 20 questions that each wait the full time, is about 115 GB-s for one person; a heavy day of 100 is about 580 GB-s. Workers Paid includes 400,000 GB-s a month (the number in `packages/relay/src/month.ts`), so about 3,500 normal phone days a month fit in it, or about 115 people who use the phone every day. Not measured at Cloudflare yet: the real share of calls that wait the full 45 seconds. If it is high, the object can wait 20 seconds and the chat Worker can ask a second time.
- One network: 40,000 requests with a pass, 5,000 without one, and 80,000 calls and frames (20 frames are one) inside mailboxes. Together about 120,000 object requests a day. One new person costs the attacker some seconds of computing, and one network can make 100 a day.

| Addresses | Object requests in a day, at most | `EXTRA_USD` 0 (a day has 200,000) | `EXTRA_USD` 5 (a day has 6.9 million) | Only Worker requests, behind the WAF rule |
| --- | --- | --- | --- | --- |
| 1 | 120,000, and 60,000 with webhooks | The day reaches 85%: new people and files stop, others go on | Nobody notices | 0.26 dollars a day |
| 5 | 600,000 | The service stops until 00:00 UTC | Nobody notices | 1.30 dollars a day |
| 200 | 24 million | The same | Stops until 00:00 UTC, about 1 dollar used | 52 dollars a day |
| 1,000 | 120 million | The same | The same | 260 dollars a day |

The last column is what nothing in the relay can stop: a request that the Worker refuses is still a Worker request (0.30 dollars a million above 10 million a month, and some CPU time that is not in the table). The free WAF rule ([SELF-HOSTING.md](SELF-HOSTING.md)) lets at most 100 requests in 10 seconds of one address through, 864,000 a day. Only the spending limit ends it, together with the service, until the next month: with a limit of 15 dollars after about 14 days with 5 addresses, 8 hours with 200, and under 2 hours with 1,000. So **`BUDGET` keeps the bill at the plan plus `EXTRA_USD` for normal use and for attacks on objects, but not in a flood of refused requests.** These requests do not count for the soft stop: it could not lower them.

The rule in SELF-HOSTING.md leaves webhook URLs (`/h/`) out, because one service sends the events of many people from few addresses. A flood of made-up `/h/` URLs is then not held back before the Worker, and the last column can be higher. While your relay has few webhooks, put `/h/` into the rule too.

An attacker who prepares codes for more than 3 days counts as somebody who was here already. The numbers of one network hold for these codes too.

## See it early

Set `OPERATOR_CODE` to your peerlink code (`npx wrangler secret put OPERATOR_CODE`, or a var). Your session then gets one line, one time a day for each level:

- each step of the soft stop: 50%, 70%, 85%, 95% and 98% of the month (Free plan: of the day);
- a day that uses 5 times its share of the month;
- 100 and 1,000 requests that failed because an object was busy;
- about 1,000 and 10,000 sign-ups in one day;
- the file storage at 70% and 90%.

`peerlink stats` shows the counters of today. Without an operator, the alerts are only lines in the Worker's log. `peerlink stats` also shows where the month is (`budget`).

## The first deploy with shards.ts, and the way back

Before, all rows were in the object `global`. Nothing has to be started by hand: each new object takes its rows from `global` before its first answer, one time. For one hour it also looks there for what an object with the older code still wrote. Nothing in `global` is deleted.

1. Write down the id of the present version: `npx wrangler deployments list` (in `packages/relay`).
2. Deploy as always (docs/RELEASING.md). `OPERATOR_CODE` is no longer a var in `wrangler.jsonc`. Right after the deploy, run `npx wrangler secret put OPERATOR_CODE` with your peerlink code (before the deploy, Cloudflare refuses a secret with the name of a var). Until then nobody gets an alert. `DIRECTORY_MIRROR` is `"on"` in `wrangler.jsonc`: every new username, webhook, invite and chat address is also written in `global`.
3. Check: `peerlink username` shows the same name as before, and an old webhook URL works.
4. **Way back:** `npx wrangler rollback <id>`. The older relay finds everything in `global`, also what came after the deploy.
5. **Forward again after a way back:** set `DIRECTORY_EPOCH` to a new word before the deploy. Every object then takes the rows of the time between.
6. After some weeks without problems: remove `DIRECTORY_MIRROR`. From then on there is no way back to a version before shards.ts.

## Run the load test

See [packages/relay/load/README.md](../packages/relay/load/README.md).
