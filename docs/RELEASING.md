# Releasing peerlink-cli

The npm package is `peerlink-cli`; its command is `peerlink`. Releases are published by the `release` workflow through npm trusted publishing (OIDC), after a maintainer approves the run in the `npm-release` environment. No npm token is stored anywhere. (0.1.0 is the exception: npm trusted publishing can be set up only for a package that already exists, so the first version is published once by hand, without provenance.)

## Steps

1. `node scripts/set-version.mjs <version>` writes the version in every place that carries it (four `package.json` files, `version.ts`, the relay, the chat Worker, the plugin, the marketplace entry, the docs), and names the lines that still have the old one. Add the version to `CHANGELOG.md`.
2. Commit, and push that commit to the branch `release-check`. The `ci` workflow runs every test one time, in 13 groups at the same time, with Windows, the types, the secret scan and the package: about 3 minutes. On a Mac, run the tests of what only macOS has at the same time: `npx vitest run test/always-allow-sandbox.test.ts test/access-rows.test.ts test/antigravity.test.ts test/guard-program.test.ts test/guard.test.ts test/guard-reading.test.ts test/read-only.test.ts test/identity.test.ts test/wake-install.test.ts` in `packages/peerlink`. `node scripts/test-group.mjs list` shows the groups; `node scripts/test-group.mjs times <log ...>` renews the known times when a group gets much longer than the others.
3. Is it green? Push the same commit to `main`, and the tag `v<version>` with it. A test version has a dash (a version such as `x.y.z-rc.n`): the workflow publishes it under the npm tag `next` (only a person who asks for `next` gets it), so `latest` stays on the last release, and its GitHub release is marked "Pre-release". A plain version (`0.3.0`) goes to `latest`. Release tags are protected (no update, no deletion).
4. The `release` workflow (`.github/workflows/release.yml`) refuses a commit whose check is not green, builds and packs, and waits. It runs no test a second time. After a maintainer approves the run in the environment `npm-release`, it publishes with provenance, and the GitHub release shows the SHA-256 of the tarball. npm shows the version some minutes later.

npm trusted publisher settings (npmjs.com > peerlink-cli > Settings > Trusted Publisher > GitHub Actions): organization or user `lotfyai`, repository `peerlink`, workflow filename `release.yml`, environment `npm-release`.

The website carries each release too, beside npm. Put the workflow's tarball at `dl/peerlink-cli-<version>.tgz` (each version keeps its own address: npx keeps one copy for each address, for ever), point `/latest` at it, and write the number into `latest.json` (`{"latest": "<version>"}`) LAST: from that moment every peerlink since 0.3.6 says that it is out. Then check on a computer with the version before: `peerlink update`.

The relay is not part of a release. `.github/workflows/deploy-relay.yml` deploys it when a push to `main` changes `packages/relay`, `packages/protocol`, `pnpm-lock.yaml` or that workflow file, and only while the repository variable `RELAY_DEPLOY` is `true`. Setting the variable starts nothing by itself.

## Deploy the relay

THE ORDER (0.3.0 on, the audit's order): first the npm client (approved, `latest` or `next`), then the relay, then the chat
Worker, then the site. The relay deploy is ONE WAY (see "The 0.3.0 deploy" below). A helper before 0.3.0 is refused by the new
relay with "update peerlink"; a 0.3.0 helper works with the old relay for messages until the relay is deployed.

Before:

1. Run `curl -s https://relay.peerlink-cli.com/`. Write down the version that it prints.
2. In `packages/relay`, run `npx wrangler deployments list`. Write down the id of the present version: you need it to go back.
3. Run `npx wrangler secret list`. It must show `IP_HASH_KEY`. Without it, every sign-up answers 503. It should show `OPERATOR_CODE` too: without it nobody gets the alerts (docs/CAPACITY.md).
4. If `LIMITS` was set in the Cloudflare dashboard, write the same value in `packages/relay/wrangler.jsonc`. A deploy writes the values of that file over the dashboard's values.
5. The relay stores nothing and has no bucket any more (0.3.0). After the deploy and one day, the old bucket `peerlink-files` can be deleted (`npx wrangler r2 bucket delete peerlink-files`, the owner's yes first). Mail: the secret `EMAIL_KEY` ("Turn on mail" below).

Deploy:

6. Set the repository variable `RELAY_DEPLOY` to `true`.
7. If the change is on `main` already, start the workflow by hand: Actions > deploy-relay > Run workflow > `main`. It runs the tests of the protocol and the relay first.

Check:

8. `curl -s https://relay.peerlink-cli.com/` prints the new version (`VERSION` in `packages/relay/src/index.ts`), the protocol number, the build (the first 7 characters of the commit) and the time of the upload.
9. `curl -s https://relay.peerlink-cli.com/h/abc` answers "this webhook URL is not complete" (status 404).
10. An open session shows "connected" again in `peerlink status`. A deploy can close connections; the helpers connect again by themselves.
11. Send one message each way between a session with the last release and one with the new version.
12. Send one signed webhook event (`peerlink webhook <name>` prints a test command).
13. `pnpm --filter @peerlink/relay check-storage` reads all storage of the deployed relay through Cloudflare's API and must end with exit 0 (no content). For the chat Worker (`--worker peerlink-chat`) it only counts the records of its KV namespace OAUTH_KV (the sign-ins of chat apps: registrations, grants and hashes of tokens, 90 days) and names them as finds, which is expected there: it does not read KV values. The day test reads them (relay test day-storage: no word of a question, an answer or a file in them).

### Turn on mail (the verified email, and orgs)

The relay sends mail only when a mail company, `MAIL_FROM` and the secret `EMAIL_KEY` are there. Without them everything else works, `peerlink email` says that this server sends no mail, and `peerlink org` says that this server has no orgs (the line for an org in setup is not shown). Only the owner of the Cloudflare account can do these steps. State for 0.3.0: steps 1, 2 and 5 are done; 3, 4 and 6 are left.

1. Done: Workers Paid plan (on the Free plan, mail goes only to verified addresses of the own account).
2. Done: the sending domain `peerlink-cli.com` is onboarded at Compute > Email Service > Email Sending (its DNS records under `cf-bounce` exist). Leave "Email preview" off (it stores the text of mails) and "Drop suppressed recipients" off (with it, a mail to a blocked address looks sent).
3. The key, at the deploy: `openssl rand -base64 33` prints it one time. Save it in a password manager first, then run `npx wrangler secret put EMAIL_KEY` in `packages/relay` and paste it. Until then the deployed relay sends no mail and says so (the binding alone turns nothing on). A lost or changed key makes every saved address unknown: the relay then turns the feature off and says so in its log.
4. The privacy page must be public before the first mail to another person. For orgs it has the lines of "What the server stores for an org" in SECURITY.md.
5. Done in the code: `"send_email"` in `packages/relay/wrangler.jsonc` is on (sender `login@peerlink-cli.com`).
6. First real mail: in a test identity, `peerlink email <an own address at Gmail>`, then one at Outlook and one at a company, then `peerlink org <an own work address>`. Check: it arrives in a minute, not in spam; "Show original" at Gmail says PASS for SPF, DKIM and DMARC; the code works. An error shows in `npx wrangler tail` as a Cloudflare error code without the address (`E_SENDER_DOMAIN_NOT_AVAILABLE`: step 2 is not ready; `E_RECIPIENT_PLAN_RESTRICTED`: step 1 is missing).

Resend instead, or as the second company when Cloudflare cannot send: `npx wrangler secret put RESEND_API_KEY`, with the domain of `MAIL_FROM` verified at Resend.

Orgs, after the mail works: (a) read the diff of `packages/relay/src/org-domains.gen.ts` when the lists changed (`node scripts/update-org-domains.mjs` writes it; entries are only added; a company that a list has by mistake goes into `ALLOW` in `packages/relay/src/org-own.ts`); (b) one live run with two own mailboxes at one test domain and one at a public mail service: the first two see each other in `peerlink org`, the third reads "No org for ..."; (c) the operator's commands, with the code of `OPERATOR_CODE`: `peerlink operator org close|open|reset <domain>`, `peerlink operator org remove <domain> <username>`, `peerlink operator org sweep`. Of the 90 mails a day, org codes have 40.

Switch it off, with no change of code: `"LIMITS": "{\"mailsPerDay\": 0}"` in `wrangler.jsonc` (with the other limits you set), then deploy. Checked addresses stay, and people can still remove theirs. New Cloudflare accounts have a small daily limit that Cloudflare does not publish; above it the relay says that the mail could not be sent.

### Roll back the relay

1. Set `RELAY_DEPLOY` to `false` first. Otherwise the next push that changes the relay deploys it again.
2. In `packages/relay`, run `npx wrangler rollback <id from step 2>`. (Or in the dashboard: Workers > peerlink-relay > Deployments.)
3. `curl -s https://relay.peerlink-cli.com/` prints the old version.

The stored data does not go back, and secrets stay as they are. After a rollback to 0.2.5, webhooks made for GitLab, Slack or Linear answer 401 for every event, with no notice: tell their owners. A server before 0.3.13 does not know the kind `sentry`: a new Sentry webhook is refused ("this peerlink server is too old"), so deploy the relay before the package. A message can be lost if it was on its way at the moment of the rollback.

## The 0.3.0 deploy ("nothing stored"): one way, in this order

This deploy changes what the server stores, and it is one way: the new relay drops tables and columns at the first start
of each mailbox (`requests`; with the webhook branch also columns of `hooks`). A rollback to an older relay does not get
them back. What waits in the old storage at that moment is dropped, with no word to anybody: messages and notices in
`envelopes` of a helper before 0.3.0, contact requests in `requests`, and files in the bucket (they end by the bucket's
1-day rule). There are no users yet, so nothing is moved over; say it in the release notes.

1. Publish the client (`latest`) first. A 0.3.0 client works with the old relay for messages (the audit tried it), so the
   owner's computers update first: `npx -y peerlink-cli@latest setup`, then close and open every agent window.
2. Then deploy the relay. Every helper reconnects within seconds. A helper before 0.3.0 is refused at its login with
   "update peerlink today: ... In a terminal run: npx -y peerlink-cli setup" (`OLD_CLIENT_REASON`); it tries again every
   20 minutes, and nothing that it sends goes anywhere.
3. Then the chat Worker, then the invite page.
4. A rollback needs the old relay code AND the data of before the deploy, which a Durable Object does not give back from
   outside (Cloudflare can set one object back for 30 days, object by object). So: test the merged build against a local
   relay with old data first (the audit's drivers `up.ts`, `up2.ts`), and roll forward, not back.

## Deploy the chat Worker (MCP for chat apps)

`packages/chat` is a Worker of its own at `https://chat.peerlink-cli.com`. It talks to the relay through a service binding (`ChatDoor`), so **deploy the relay first**: without that entrypoint the deploy of the chat Worker fails.

Once:

1. In `packages/chat`, run `npx wrangler kv namespace create OAUTH_KV`. Write the id that it prints into `packages/chat/wrangler.jsonc` (it is no secret), and commit it.
2. Nothing else: the deploy makes the address `chat.peerlink-cli.com` (DNS record and certificate) itself, because the zone is in the same account.

Each time:

3. In `packages/chat`, run `npx wrangler deployments list` and write down the present id. Then run `npx wrangler deploy`.
4. `curl -s https://chat.peerlink-cli.com/.well-known/oauth-authorization-server` shows the issuer, and `"client_id_metadata_document_supported":true`.
5. `curl -si -X POST https://chat.peerlink-cli.com/m/AAAAAAAAAAAAAAAAAAAAAA -d '{}'` answers 401 with a `www-authenticate` header, and `curl -si https://chat.peerlink-cli.com/s/AAAAAAAAAAAAAAAAAAAAAA -H 'accept: text/html'` answers 410 with the page "This address is from an older peerlink".
6. In a test session type `peerlink mcp start`, open the Claude link that it shows, press Add and Connect. Then type `peerlink share with claude chat ask first` there, and ask the session something from the chat. Then `peerlink mcp stop claude chat`.

The release with one address for each chat app (0.3.0): **the relay first, then the chat Worker, then the npm release.** The addresses of the version before (`/s/...`, one for each session) end at the deploy of the relay: its new tables replace the old ones, and the chat Worker answers them with one page. For some minutes an old object of the relay can still answer the new chat Worker: the chat app then hears "The peerlink server has a problem; try again." No new Worker, KV namespace, bucket or database is needed: the same two Workers, the one KV namespace and the one rate limit binding.

Switch off without a deploy: `LIMITS {"mcpApps": 0}` at the relay closes every address of a chat app for that time. Roll back: `npx wrangler rollback <id>` in `packages/chat`; the relay is not touched.

## What the package contains

```bash
cd packages/peerlink && corepack pnpm build && npm pack --dry-run
```

`LICENSE`, `README.md`, `package.json`, `claude-plugin/` (a copy of `plugin/`), `plugin-anywhere/`, and in `dist/`: `cli.js`, `opencode-plugin.js`, `antigravity-hook.js`, `antigravity-sleep.js`, `THIRD_PARTY_LICENSES.txt`. No install scripts and no `dependencies` (only the optional `@napi-rs/keyring`): the runtime code is bundled at the versions in `pnpm-lock.yaml`, and `dist/THIRD_PARTY_LICENSES.txt` lists the bundled packages.

## Verify a release

```bash
npm pack peerlink-cli@<version>          # downloads the published tarball
shasum -a 256 peerlink-cli-<version>.tgz # compare with the SHA-256 in the GitHub release notes
npm view peerlink-cli@<version> dist.attestations   # provenance (every version after 0.1.0)
```
