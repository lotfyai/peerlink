# Releasing peerlink-cli

The npm package is `peerlink-cli`; its command is `peerlink`. Releases are published by the `release` workflow through npm trusted publishing (OIDC), after a maintainer approves the run in the `npm-release` environment. No npm token is stored anywhere. (0.1.0 is the exception: npm trusted publishing can be set up only for a package that already exists, so the first version is published once by hand, without provenance.)

## Steps

1. Change the version in every place that carries it: `packages/peerlink/package.json`, `VERSION` in `packages/peerlink/src/setup.ts` and in `src/server.ts`, `plugin/.mcp.json` (`npx -y peerlink-cli@<version> serve`), `plugin/.claude-plugin/plugin.json`, the plugin's `ref` (`v<version>`) in `.claude-plugin/marketplace.json`, the version in `README.md`, and `packages/peerlink/gemini-extension.json`. Add the version to `CHANGELOG.md`. When the relay changed, also `VERSION` in `packages/relay/src/index.ts` (the relay's `/` page shows it) and `packages/relay/package.json`. (`git grep -n "<old version>"` finds them.)
2. Commit on `main`, then tag that commit `v<version>` and push the tag. A test version has a dash (`0.3.0-rc.1`): the workflow publishes it under the npm tag `next` (`npx -y peerlink-cli@next setup`), so `latest` stays on the last release. Release tags are protected (no update, no deletion).
3. The `release` workflow (`.github/workflows/release.yml`) runs every test, packs with pnpm, and stages the package on npm through trusted publishing with provenance (`npm stage publish`). Nothing is public yet.
4. The owner approves the staged version on npmjs.com (Staged Packages) with two-factor authentication. Then the GitHub release shows the SHA-256 of the tarball.

npm trusted publisher settings (npmjs.com > peerlink-cli > Settings > Trusted Publisher > GitHub Actions): organization or user `lotfyai`, repository `peerlink`, workflow filename `release.yml`, environment `npm-release`.

The relay is not part of a release. `.github/workflows/deploy-relay.yml` deploys it when a push to `main` changes `packages/relay`, `packages/protocol`, `pnpm-lock.yaml` or that workflow file, and only while the repository variable `RELAY_DEPLOY` is `true`. Setting the variable starts nothing by itself.

## Deploy the relay

Deploy the relay first, then publish the npm version. An older helper works with a newer relay. A newer helper on an older relay works too, but some things are missing there (for example webhook events when a project is open in two windows).

Before:

1. Run `curl -s https://relay.peerlink-cli.com/`. Write down the version that it prints.
2. In `packages/relay`, run `npx wrangler deployments list`. Write down the id of the present version: you need it to go back.
3. Run `npx wrangler secret list`. It must show `IP_HASH_KEY`. Without it, every sign-up answers 503.
4. If `OPERATOR_CODE` or `LIMITS` was set in the Cloudflare dashboard, write the same value in `packages/relay/wrangler.jsonc`. A deploy writes the values of that file over the dashboard's values.
5. Run `npx wrangler r2 bucket list`. It must show `peerlink-files`.

Deploy:

6. Set the repository variable `RELAY_DEPLOY` to `true`.
7. If the change is on `main` already, start the workflow by hand: Actions > deploy-relay > Run workflow > `main`. It runs the tests of the protocol and the relay first.

Check:

8. `curl -s https://relay.peerlink-cli.com/` prints the new version (`VERSION` in `packages/relay/src/index.ts`).
9. `curl -s https://relay.peerlink-cli.com/h/abc` answers "this webhook URL is not complete" (status 404).
10. An open session shows "connected" again in `peerlink status`. A deploy closes every connection; the helpers connect again by themselves.
11. Send one message each way between a session with the last release and one with the new version.
12. Send one signed webhook event (`peerlink webhook <name>` prints a test command).

### Roll back the relay

1. Set `RELAY_DEPLOY` to `false` first. Otherwise the next push that changes the relay deploys it again.
2. In `packages/relay`, run `npx wrangler rollback <id from step 2>`. (Or in the dashboard: Workers > peerlink-relay > Deployments.)
3. `curl -s https://relay.peerlink-cli.com/` prints the old version.

The stored data does not go back, and secrets stay as they are. After a rollback to 0.2.5, webhooks made for GitLab, Slack or Linear answer 401 for every event, with no notice: tell their owners. A message can be lost if it was on its way at the moment of the rollback.

## What the package contains

```bash
cd packages/peerlink && corepack pnpm build && npm pack --dry-run
```

`LICENSE`, `README.md`, `GEMINI.md`, `package.json`, `gemini-extension.json`, `hooks/hooks.json` and `commands/peerlink.toml` (Gemini CLI), `claude-plugin/` (a copy of `plugin/`), `plugin-anywhere/`, and in `dist/`: `cli.js`, `opencode-plugin.js`, `opencode-tui.js`, `gemini-hook.js`, `THIRD_PARTY_LICENSES.txt`. No install scripts and no `dependencies` (only the optional `@napi-rs/keyring`): the runtime code is bundled at the versions in `pnpm-lock.yaml`, and `dist/THIRD_PARTY_LICENSES.txt` lists the bundled packages.

## Verify a release

```bash
npm pack peerlink-cli@<version>          # downloads the published tarball
shasum -a 256 peerlink-cli-<version>.tgz # compare with the SHA-256 in the GitHub release notes
npm view peerlink-cli@<version> dist.attestations   # provenance (every version after 0.1.0)
```
