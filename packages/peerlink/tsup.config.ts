import { defineConfig } from "tsup";

export default defineConfig({
  // The OpenCode plugin is loaded by OpenCode itself; it finds cli.js next to it.
  entry: { cli: "src/cli.ts", "opencode-plugin": "src/opencode-plugin.ts", "gemini-hook": "src/gemini-hook.ts" },
  format: ["esm"],
  platform: "node",
  target: "node20",
  bundle: true,
  // Every runtime dependency is bundled at the version in pnpm-lock.yaml, so
  // users run exactly the code we tested (a published version range could pull a newer release).
  // scripts/third-party-licenses.mjs writes their licenses into dist.
  noExternal: [/^(?!@napi-rs\/keyring$|bufferutil$|utf-8-validate$)/],
  // Native and optional: loaded at run time when present. ws works without its two native helpers.
  external: ["@napi-rs/keyring", "bufferutil", "utf-8-validate"],
  clean: true,
  splitting: false,
  sourcemap: false,
  metafile: true,
  // Bundled CommonJS packages (libsodium, ws) call require() for Node built-ins.
  banner: { js: '#!/usr/bin/env node\nimport { createRequire as __plCreateRequire } from "node:module";\nconst require = __plCreateRequire(import.meta.url);' },
});
