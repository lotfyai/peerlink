import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";
import { SHAPE_LOG } from "./test/fixtures/shape-log.ts";

export default defineConfig({
  test: {
    // RAM budget: one test file at a time, in one forked worker.
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    globalSetup: ["./test/fixtures/global-setup.ts"],
    // Tests never touch the real OS keychain: keys go to an encrypted file with a cheap KDF.
    // And setup never writes shell completions to this computer's real folders: no zsh folder, a data folder that
    // does not exist, and a login shell that has no completions. Tests that need them set their own.
    env: {
      PEERLINK_KEYSTORE: "file",
      PEERLINK_PASSPHRASE: "test passphrase 123",
      PEERLINK_TEST_FAST_KDF: "1",
      // Every screen that breaks the rule of a screen goes here (src/screen-gate.ts); the teardown fails on it.
      PEERLINK_SHAPE_LOG: SHAPE_LOG,
      PEERLINK_NO_CLIPBOARD: "1",
      PEERLINK_ZSH_DIRS: "",
      XDG_DATA_HOME: path.join(os.tmpdir(), "peerlink-tests-no-data"),
      SHELL: "/bin/sh",
      // The tests can run inside a Claude Code session: its id is no conversation of a test.
      CLAUDE_CODE_SESSION_ID: "",
      // Windows: the hooks look for the Codex window above them, and here there is none.
      ...(process.platform === "win32" ? { PEERLINK_TEST_CODEX_ARGS: "codex" } : {}),
      // `peerlink setup` from an installed copy hands over to npx (one-peerlink.ts): never the real one, and never the network.
      PEERLINK_NPX: path.join(os.tmpdir(), "peerlink-tests-no-npx"),
      // The peerlink programs of this computer itself (a real setup, a global npm install) are not the tests' own: the
      // check for two peerlink versions (one-peerlink.ts) does not see the folders that hold them.
      PEERLINK_TEST_OTHER_DIRS: (process.env.PATH ?? "").split(path.delimiter).filter((d) => d && ["peerlink", "peerlink.cmd"].some((n) => existsSync(path.join(d, n)))).join(path.delimiter),
      // An Antigravity CLI on this computer is never found, and its real folder never written.
      PEERLINK_AGY_BIN: path.join(os.tmpdir(), "peerlink-tests-no-agy"),
      GEMINI_CLI_HOME: path.join(os.tmpdir(), "peerlink-tests-no-gemini"),
      PEERLINK_AGY_CONFIG: path.join(os.tmpdir(), "peerlink-tests-no-agy-config"),
      // The same for OpenCode: setup finds it by itself, and writes in its plugins folder. Tests that need OpenCode's
      // folder set their own (OPENCODE_CONFIG_DIR "" and XDG_CONFIG_HOME).
      PEERLINK_OPENCODE_BIN: path.join(os.tmpdir(), "peerlink-tests-no-opencode"),
      OPENCODE_CONFIG_DIR: path.join(os.tmpdir(), "peerlink-tests-no-opencode-config"),
    },
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
