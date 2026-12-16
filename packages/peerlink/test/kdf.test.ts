// The key-derivation defaults, and the limits for parameters read from files.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { toB64 } from "@peerlink/protocol";
import { PWHASH_MAX, pwhashKey, sodiumReady } from "@peerlink/protocol/sodium";

let home = "";
let fast: string | undefined;

beforeAll(async () => {
  await sodiumReady();
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-kdf-"));
  process.env.PEERLINK_HOME = home;
  // The tests elsewhere use a cheap KDF; here the real defaults run.
  fast = process.env.PEERLINK_TEST_FAST_KDF;
  delete process.env.PEERLINK_TEST_FAST_KDF;
});

afterAll(async () => {
  if (fast !== undefined) process.env.PEERLINK_TEST_FAST_KDF = fast;
  delete process.env.PEERLINK_HOME;
  await fs.rm(home, { recursive: true, force: true });
});

describe("key derivation (Argon2id)", () => {
  it("defaults: Argon2id 1.3, opslimit MODERATE (3), 64 MiB", () => {
    const { params } = pwhashKey("a passphrase for the test");
    expect(params).toMatchObject({ alg: "argon2id13", ops: 3, mem: 64 * 1024 * 1024 });
    expect(params.salt).toHaveLength(16);
  });

  it("the key file uses the defaults, and opens again", async () => {
    const { FileKeyStore } = await import("../src/keystore.ts");
    const ks = new FileKeyStore("a passphrase for the test");
    await ks.save({ sign_sk: "c2lnbg==", box_sk: "Ym94" } as never);
    const f = JSON.parse(await fs.readFile(path.join(home, "secrets.enc"), "utf8"));
    expect(f).toMatchObject({ alg: "argon2id13+xsalsa20poly1305", ops: 3, mem: 64 * 1024 * 1024 });
    expect(await new FileKeyStore("a passphrase for the test").load()).toMatchObject({ sign_sk: "c2lnbg==" });
    await expect(new FileKeyStore("a wrong passphrase!!").load()).rejects.toThrow(/Wrong PEERLINK_PASSPHRASE/);
  });

  it("parameters from a file are bounded: a crafted file cannot make the machine hang", async () => {
    expect(() => pwhashKey("x", { ops: PWHASH_MAX.ops + 1 })).toThrow(/ops out of range/);
    expect(() => pwhashKey("x", { mem: PWHASH_MAX.mem * 2 })).toThrow(/memory out of range/);
    expect(() => pwhashKey("x", { ops: 0 })).toThrow();
    const crafted = { kind: "peerlink-backup", v: 1, kdf: { alg: "argon2id13", salt: toB64(new Uint8Array(16)), ops: 3, mem: 4 * 1024 * 1024 * 1024 }, ct: toB64(new Uint8Array(48)) };
    const file = path.join(home, "crafted.backup");
    await fs.writeFile(file, JSON.stringify(crafted));
    const { restore } = await import("../src/backup.ts");
    const t0 = Date.now();
    await expect(restore(file, "a passphrase for the test")).rejects.toThrow(/memory out of range/);
    expect(Date.now() - t0).toBeLessThan(1000);
    await fs.writeFile(path.join(home, "secrets.enc"), JSON.stringify({ v: 1, alg: "argon2id13+xsalsa20poly1305", salt: toB64(new Uint8Array(16)), ops: 10_000, mem: 8192, ct: "AAAA" }));
    const { FileKeyStore } = await import("../src/keystore.ts");
    await expect(new FileKeyStore("a passphrase for the test").load()).rejects.toThrow(/ops out of range/);
  });
});
