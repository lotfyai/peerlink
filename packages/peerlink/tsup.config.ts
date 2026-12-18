import { writeFileSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "tsup";
import { keeperSh } from "./src/keeper-sh";

export default defineConfig((options) => ({
  // The OpenCode plugin is loaded by OpenCode itself; it finds cli.js next to it.
  entry: { cli: "src/entry.ts", main: "src/cli.ts", keeper: "src/keeper.ts", "codex-sleep": "src/codex-sleep.ts", "opencode-plugin": "src/opencode-plugin.ts", "antigravity-hook": "src/antigravity-hook.ts", "antigravity-sleep": "src/antigravity-sleep.ts", service: "src/service.ts" },
  format: ["esm"],
  platform: "node",
  target: "node20",
  bundle: true,
  // Every runtime dependency is bundled at the version in pnpm-lock.yaml, so
  // users run exactly the code we tested (a published version range could pull a newer release).
  // scripts/third-party-licenses.mjs writes their licenses into dist.
  // (noExternal wins over external in tsup, so the external ones are left out here too.)
  noExternal: [/^(?!@napi-rs\/keyring$|bufferutil$|utf-8-validate$)/],
  // Native and optional: loaded at run time when present. ws works without its two native helpers.
  external: ["@napi-rs/keyring", "bufferutil", "utf-8-validate"],
  // The tests build with PEERLINK_TEST_BUILD=1 (test/fixtures/global-setup.ts). Every other build, so every published
  // one, has "false" here: then no environment variable can give a strong row to a contact (app.ts openRow).
  define: { __PEERLINK_TEST_BUILD__: process.env.PEERLINK_TEST_BUILD === "1" ? "true" : "false" },
  clean: true,
  // The keeper as a shell script (src/keeper-sh.ts has its text): setup and the agents start this file. Into the folder of
  // this build (a build with --out-dir must not change dist/); the switches of the tests only in the tests' build.
  onSuccess: async () => writeFileSync(path.join(options.outDir ?? "dist", "keeper.sh"), keeperSh(process.env.PEERLINK_TEST_BUILD === "1"), { mode: 0o755 }),
  splitting: false,
  sourcemap: false,
  metafile: true,
  // Bundled CommonJS packages (libsodium, ws) call require() for Node built-ins.
  banner: { js: '#!/usr/bin/env node\nimport { createRequire as __plCreateRequire } from "node:module";\nconst require = __plCreateRequire(import.meta.url);' },
}));
