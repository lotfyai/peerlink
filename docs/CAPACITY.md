# Capacity of the relay

How many people one relay can carry, where its limits are, what happens at a limit, and how to see it early. Numbers marked *measured* come from the load test in this repository (`packages/relay/load`). Numbers marked *calculated* follow from Cloudflare's published limits (read on 2026-12-17) and the measured calls for each action. No test at the size of Cloudflare ran yet.

## The rule

One Durable Object does about 1,000 simple requests a second (Cloudflare's soft limit). There can be as many objects as needed. So nothing that grows with the number of people may meet in one object:

- **Each person has an own object** (Mailbox): sessions, waiting messages, limits. One busy person slows nobody else down.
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
- **Files:** all waiting files together, 5 GB (`LIMITS` `bucketBytes`). A file waits until it is downloaded, at most 24 hours.
- **One address** (one office, one mobile network that hides many people behind one IPv4 address): registered people together 3,000 requests a minute and 200,000 a day, enough for about 10,000 active people. Requests of nobody known: 300 a minute and 5,000 a day. New people from one address: 100 sign-ups and 20 new usernames a day (`newCodesPerIpDay`, `newUsernamesPerIpDay`). For a launch in a country where mobile networks share addresses, 20 usernames is the first limit that people meet.
- **Mail:** 90 a day, so a month stays under the 3,000 that Workers Paid includes (`mailsPerDay`), when the verified email is on.

## At a limit

- Open sessions stay connected: their connection belongs to their own object.
- A message that the relay took is stored before the sender hears "sent", and waits up to 7 days. When there is no connection, or the relay is busy, the message waits on the computer of the sender, sealed, and goes out by itself within 24 hours (one id, so it never arrives twice). The sender reads exactly that. In a terminal command, which ends at once, it is not kept, and the person is told that nothing was sent.
- An object with too much work answers `503 busy` with a random `retry-after`, never "internal error". Questions are asked again when an object only moved or restarted.
- The limits of one network fail open: when their object does not answer, requests go on. A name is never given away when its object cannot say whose it is.
- After a lost connection, each helper waits a random time (0.5 to 1.5 s, then up to 45 s), so a restart does not bring all sessions back at one moment. (Helpers before 0.3.0 wait 1 to 2 s.)
- A deploy does not close the connections of objects that sleep (Cloudflare's "deferred" code update, the default; read in its documents, not tested here). Objects sleep some seconds after their last message, because no timer keeps them awake any more.
- A session that comes back to more than 200 waiting messages, or 4 MB, gets them in parts.

## Cost for a month (calculated, Workers Paid, US dollars)

With the same assumed use. Rows written are most of it: about 20 for a message with its receipts (measured).

| Active people a day | Before | Now |
| --- | --- | --- |
| 1,000 | about 50 | about 6 |
| 10,000 | about 610 | about 110 |
| 100,000 | about 6,600 | about 1,600 |

The difference is one thing: a 5-second timer for the counters kept each object in memory, and Cloudflare bills that time.

## See it early

Set `OPERATOR_CODE` to your peerlink code (`npx wrangler secret put OPERATOR_CODE`, or a var). Your session then gets one line, one time a day for each level:

- the use of the plan: 100% and 500% of one day's share of the Paid plan (70% and 90% of the Free plan);
- 100 and 1,000 requests that failed because an object was busy;
- about 1,000 and 10,000 sign-ups in one day;
- the file storage at 70% and 90%.

`peerlink stats` shows the counters of today. Without an operator, the alerts are only lines in the Worker's log. Also set a budget alert in the Cloudflare dashboard (Manage Account > Billing). A Durable Objects *spending limit* stops the relay for everybody when it is reached: set it only if you want that.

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
