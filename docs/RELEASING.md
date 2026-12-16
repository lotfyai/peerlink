# Releasing peerlink-cli

The npm package is `peerlink-cli`; its command is `peerlink`. Releases are published by the `release` workflow through npm trusted publishing (OIDC), after a maintainer approves the run in the `npm-release` environment. No npm token is stored anywhere. (0.1.0 is the exception: npm trusted publishing can be set up only for a package that already exists, so the first version is published once by hand, without provenance.)

## Steps

1. Change the version in every place that carries it: `packages/peerlink/package.json`, `VERSION` in `packages/peerlink/src/setup.ts` and in `src/server.ts`, `plugin/.mcp.json` (`npx -y peerlink-cli@<version> serve`), `plugin/.claude-plugin/plugin.json`, the plugin's `ref` (`v<version>`) in `.claude-plugin/marketplace.json`, the version in `README.md` and `docs/SECURITY.md`, and `test/setup.test.ts`. (`git grep -n "0\.1\.0"` finds them.)
2. Commit on `main`, tag that commit `v<version>`, push the tag, and publish a GitHub release for it. The plugin hooks are installed from this tag: `setup` adds the marketplace as `lotfyai/peerlink#v<version>`, and `marketplace.json` names the same tag, so a later push to `main` never changes what a release installs. Release tags are protected (no update, no deletion).
3. The `release` workflow waits for approval (environment `npm-release`), runs every test, packs with pnpm, publishes through trusted publishing with provenance (npm 11.5.1 or later), and adds the SHA-256 of the tarball to the release notes.

## What the package contains

```bash
cd packages/peerlink && corepack pnpm build && npm pack --dry-run
```

10 files: `LICENSE`, `README.md`, `GEMINI.md`, `package.json`, `gemini-extension.json`, `hooks/hooks.json`, `dist/cli.js`, `dist/opencode-plugin.js`, `dist/gemini-hook.js`, `dist/THIRD_PARTY_LICENSES.txt`. No install scripts and no `dependencies` (only the optional `@napi-rs/keyring`): the runtime code is bundled at the versions in `pnpm-lock.yaml`, and `dist/THIRD_PARTY_LICENSES.txt` lists the bundled packages.

## Verify a release

```bash
npm pack peerlink-cli@<version>          # downloads the published tarball
shasum -a 256 peerlink-cli-<version>.tgz # compare with the SHA-256 in the GitHub release notes
npm view peerlink-cli@<version> dist.attestations   # provenance (every version after 0.1.0)
```
