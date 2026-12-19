# Run your own relay

The relay is the peerlink server. The public one is `https://relay.peerlink-cli.com`; you can run your own.

**The public relay is for peerlink.** A copy of peerlink under another name, or another program that speaks its protocol, must run its own relay (this page shows how). We can block a program that uses the public relay against this rule. The code stays MIT: you can copy and change it, but not use our server for your copy.

## Set it up

The relay is one Worker with two Durable Object classes (SQLite storage, required on the Free plan).

```bash
git clone https://github.com/lotfyai/peerlink && cd peerlink
corepack enable && pnpm install
cd packages/relay
npx wrangler login
npx wrangler r2 bucket create peerlink-files   # encrypted files of webhook events only; R2 must be on in your Cloudflare account
npx wrangler r2 bucket lifecycle add peerlink-files expire-1-day --expire-days 1 --abort-multipart-days 1
npx wrangler deploy
openssl rand -base64 33 | npx wrangler secret put IP_HASH_KEY   # required: key of the daily IP hash
# optional, for "peerlink email" and "peerlink org": EMAIL_KEY, MAIL_FROM and a mail company (RELEASING.md, "Turn on mail")
```

`wrangler.jsonc` turns off the `*.workers.dev` address (`"workers_dev": false`), because the public relay uses only its custom domain. For your own relay, attach a custom domain (see below), or set `"workers_dev": true` to get `https://peerlink-relay.<you>.workers.dev`. Then each person runs `npx -y https://peerlink-cli.com setup --relay https://<your relay>`.

Every request is signed for the address of the relay. So give everyone the same address, and put no proxy in front that changes the host name: the relay then answers "bad signature" and names the address it was reached at. Files between sessions never use the bucket: they go straight between two open sessions. To run a relay without webhook files, remove `r2_buckets` from `wrangler.jsonc`.

Optional settings in `packages/relay/wrangler.jsonc` (`vars`):

- `OPERATOR_CODE`: your peerlink code (`peerlink whoami`), best as a secret: `npx wrangler secret put OPERATOR_CODE`. Only this code can read `GET /stats` (signed), and it gets a notice at each step of the soft stop (50%, 70%, 85%, 95%, 98%). It also hears when requests fail because the relay is too busy, when the file storage is 70% full, and about 1,000 sign-ups in a day. The code must be signed up on this relay. With no operator, the alert is only a line in the Worker's log.
- `LIMITS`: JSON overrides, for example `{"peerPerMinute": 30, "hookPerMinute": 60, "powBits": 20}`. Defaults are in `packages/protocol/src/limits.ts`. A wrong value keeps its default, and the Worker's log names it.
- `BUDGET`, `BILLING_DAY`, `EXTRA_USD`: the relay slows down in steps before the amounts of your Cloudflare plan end ([CAPACITY.md](CAPACITY.md)). **On the Workers Free plan, write `"BUDGET": "free"`.** On Workers Paid, write the day of your own billing month. (`PLAN` from older versions is still read when `BUDGET` is missing.)
- `STATS`: `"off"` turns off the Durable Object usage counters. They are a sample: 1 of `STATS_EVERY` counts (500 on the Paid plan, 20 on the Free plan).
- `DIRECTORY_MIRROR`, `DIRECTORY_EPOCH`: only for an update from an older relay ([CAPACITY.md](CAPACITY.md)).

How many people a relay can carry, and what it costs: [CAPACITY.md](CAPACITY.md).

On the Free plan, requests above a daily limit fail and cost nothing. (One code that uses all its daily limits writes about 98,000 rows, 6% of a day of the Paid plan but a whole day of the Free plan. On the Free plan, set lower ones, for example `LIMITS` `{"messagesPerDay": 300, "receiptsPerDay": 1500, "opsPerDay": 300, "loginsPerDay": 300}`.) On the Paid plan they go on and cost money: the soft stop ends that, and you should also set a spending limit in the Cloudflare dashboard. Stored files never pass `bucketBytes` (5 GB; R2 has 10 GB free) and are gone after a day.

## Check what your relay stores

One command reads everything that your deployed relay holds and says if any value is content. It reads through
Cloudflare's API, not through the relay's code: every table of every Durable Object, and every bucket, KV namespace or
other place of the Worker. It shows only tables, columns, kinds and counts, never a value, so you can share its output.

```bash
cd packages/relay
CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<account id> pnpm check-storage   # --worker <name> if yours has another name
```

- The token: Account, Workers Scripts Write (Cloudflare's API asks for it to run SQL in an object; the check sends only
  `SELECT`), and Workers R2 Storage Read if the Worker has a bucket.
- The result: exit 0 "No content found"; exit 1 "Content found" with each table and column; exit 2 "Not proved" when a
  place could not be read.
- The cost: about 2 requests for each object (each person has one), and the rows that it reads. It needs Node.js 22.7 or
  newer.
- The rules are the list of [WHAT-THE-SERVER-SEES.md](WHAT-THE-SERVER-SEES.md). The day test
  (`test/day-storage.test.ts`) plays a day of use and runs the same check.
- What it cannot prove: that the relay does not send data somewhere else, and what Cloudflare keeps in its own backups
  (30 days, see [WHAT-THE-SERVER-SEES.md](WHAT-THE-SERVER-SEES.md)).

## Custom domain (recommended for webhooks)

Every `*.workers.dev` request passes Cloudflare's Browser Integrity Check, which you cannot turn off. Clients that send a default library User-Agent get **error 1010** before the Worker runs, so some webhook senders fail. Put the Worker on a custom domain (Workers > your Worker > Settings > Domains & Routes) and give that URL to webhook senders.

## Rate limiting in front of the Worker

The Worker already uses the Workers Rate Limiting binding (300 requests a minute per network for every route but `/`, 3,000 for requests with the pass of a registered code, or per webhook URL for a URL that exists, and 600 per code and network for signed routes), counts the requests of one network for the whole day (`networkRequestsPerDay`), and rejects all of that before it touches a Durable Object. But a refused request has already started the Worker. On a custom domain, add one free WAF rule in front, which stops a flood before the Worker:

1. Cloudflare dashboard > your zone > Security > WAF > Rate limiting rules > Create rule.
2. If incoming requests match (Edit expression): `(http.host eq "relay.example.com" and not starts_with(http.request.uri.path, "/h/"))`, with your own host name. Webhook URLs stay out: one service sends the events of many people from few addresses.
3. Characteristics: IP. Requests: 100. Period: 10 seconds. Action: Block. Duration: 10 seconds. (Normal use of one office is far below that: an open session is one request.)

Free plan WAF rules count by IP only, use a 10-second window, allow one rule, and work on your own zone only (not on `workers.dev`). **Do blocked requests count toward the Workers daily limit?** No: Cloudflare's pricing page says "Only requests that hit a Worker will count against your limits and your bill", and a WAF block stops the request before the Worker. (This is from the docs; it was not measured, because it needs a deployed custom domain.)

## Free plan budget (measured)

- Hook path: 0.54 ms CPU per 21.7 KB GitHub event with WebCrypto X25519 (1.39 ms with pure JavaScript), far under the 10 ms limit. The crypto runs inside the Mailbox Durable Object, which has its own CPU budget. libsodium's WASM build cannot run in Workers (run-time WASM compilation is refused); the relay uses WebCrypto + audited @noble code, byte-compatible with libsodium.
- One message, end to end on a local relay: about 1.3 Durable Object requests and 8.7 rows written (including setup), latency p50 34 ms, p95 58 ms.
