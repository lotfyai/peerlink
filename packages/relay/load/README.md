# Load test of the relay

Simulated people with real keys: sign-up, login, usernames, invites, messages with receipts, all sessions back at one moment, and a burst of webhook events. It prints the speed, p50/p95/p99, the errors, and the calls to each shared object. It refuses to run against `*.peerlink-cli.com`.

```sh
pnpm --filter @peerlink/relay load                                   # 300 people, a relay on this computer
pnpm --filter @peerlink/relay load --people 1000 --rate 80 --seconds 30
pnpm --filter @peerlink/relay load --people 400 --object-rps 40      # each shared object does only 40 requests a second
```

A computer cannot reach Cloudflare's limit of about 1,000 requests a second for one object. `--object-rps` makes the limit smaller instead, and shows what happens at it. 1,000 people need about 2 GB of memory.

## Against Cloudflare (a relay only for this test)

It is a Worker of its own, `peerlink-relay-load`, with own objects. It never touches the live relay. **Only with the yes of the account's owner: it can cost money.**

```sh
cd packages/relay/load
npx wrangler deploy                                        # prints its *.workers.dev address
openssl rand -base64 33 | npx wrangler secret put IP_HASH_KEY
cd ..
node --experimental-transform-types load/run.ts --url https://peerlink-relay-load.<you>.workers.dev --people 2000 --rate 200 --seconds 300
npx wrangler delete --name peerlink-relay-load             # its data goes too
```

One such run is about 25,000 Worker requests, 400,000 Durable Object requests, and 1.3 million rows written: inside what the Workers Paid plan includes for a month. When the month is used up already, it costs less than 2 dollars. The calls to each object are then in the Cloudflare dashboard (Durable Objects > Metrics), because every isolate of the meter sees only its own part.
