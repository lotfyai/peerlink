// The native part for the system password store is not installed (npm without optional packages).
import { expect, it, vi } from "vitest";

vi.mock("@napi-rs/keyring", () => {
  throw new Error("Cannot find module '@napi-rs/keyring'");
});

it("says that the part is missing and how to get it, not that this computer has no password store", async () => {
  const saved = { store: process.env.PEERLINK_KEYSTORE, pass: process.env.PEERLINK_PASSPHRASE };
  delete process.env.PEERLINK_KEYSTORE;
  delete process.env.PEERLINK_PASSPHRASE;
  try {
    const { openKeyStore } = await import("../src/keystore.ts");
    await expect(openKeyStore("pl-TEST-TEST")).rejects.toThrow(/its part for this computer is not installed.*npx -y peerlink-cli setup.*PEERLINK_PASSPHRASE/);
  } finally {
    process.env.PEERLINK_KEYSTORE = saved.store;
    process.env.PEERLINK_PASSPHRASE = saved.pass;
  }
});
