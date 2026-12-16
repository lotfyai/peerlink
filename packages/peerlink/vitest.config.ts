import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // RAM budget: one test file at a time, in one forked worker.
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    globalSetup: ["./test/fixtures/global-setup.ts"],
    // Tests never touch the real OS keychain: keys go to an encrypted file with a cheap KDF.
    env: { PEERLINK_KEYSTORE: "file", PEERLINK_PASSPHRASE: "test passphrase 123", PEERLINK_TEST_FAST_KDF: "1", PEERLINK_NO_CLIPBOARD: "1" },
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
