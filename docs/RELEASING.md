# Releasing peerlink-cli

The npm package is `peerlink-cli`; its command is `peerlink`. Releases are published by the `release` workflow through npm trusted publishing (OIDC), after a maintainer approves the run in the `npm-release` environment. No npm token is stored anywhere. (0.1.0 is the exception: npm trusted publishing can be set up only for a package that already exists, so the first version is published once by hand, without provenance.)

## Steps

1. Change the version in every place that carries it: `packages/peerlink/package.json`, `VERSION` in `packages/peerlink/src/setup.ts` and in `src/server.ts`, `plugin/.mcp.json` (`npx -y peerlink-cli@<version> serve`), `plugin/.claude-plugin/plugin.json`, the plugin's `ref` (`v<version>`) in `.claude-plugin/marketplace.json`, the version in `README.md`, and `packages/peerlink/gemini-extension.json`. When the relay changed, also `VERSION` in `packages/relay/src/index.ts` (the relay's `/` page shows it) and `packages/relay/package.json`. (`git grep -n "<old version>"` finds them.)
2. Commit on `main`, then tag that commit `v<version>` and push the tag. A test version has a dash (`0.3.0-rc.1`): the workflow publishes it under the npm tag `next` (`npx -y peerlink-cli@next setup`), so `latest` stays on the last release. Release tags are protected (no update, no deletion).
3. The `release` workflow (`.github/workflows/release.yml`) runs every test, packs with pnpm, and stages the package on npm through trusted publishing with provenance (`npm stage publish`). Nothing is public yet.
4. The owner approves the staged version on npmjs.com (Staged Packages) with two-factor authentication. Then the GitHub release shows the SHA-256 of the tarball.

npm trusted publisher settings (npmjs.com > peerlink-cli > Settings > Trusted Publisher > GitHub Actions): organization or user `lotfyai`, repository `peerlink`, workflow filename `release.yml`, environment `npm-release`.

The relay is not part of a release. `.github/workflows/deploy-relay.yml` deploys it when a push to `main` changes `packages/relay` or `packages/protocol`, and only while the repository variable `RELAY_DEPLOY` is `true`.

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
