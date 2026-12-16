import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { deriveCode, isCode } from "@peerlink/protocol";
import { loadOrCreateIdentity, identityPath, normalizeRelay, loadIdentity } from "../src/identity.ts";
import { backup, restore } from "../src/backup.ts";
import { OsKeyStore } from "../src/keystore.ts";

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-id-"));
  process.env.PEERLINK_HOME = path.join(dir, ".peerlink");
});

afterEach(async () => {
  delete process.env.PEERLINK_HOME;
  await fs.rm(dir, { recursive: true, force: true });
});

describe("identity", () => {
  it("creates identity.json (public data only, mode 600) and keeps private keys in the key store", async () => {
    const { identity, created } = await loadOrCreateIdentity({ relay: "https://relay.example.com/x", displayName: "Ahmed" });
    expect(created).toBe(true);
    expect(isCode(identity.code)).toBe(true);
    expect(identity.code).toBe(deriveCode(identity.publicKeys));
    expect(identity.relay).toBe("https://relay.example.com");
    expect((await fs.stat(identityPath())).mode & 0o777).toBe(0o600);
    expect((await fs.stat(process.env.PEERLINK_HOME!)).mode & 0o777).toBe(0o700);
    const file = await fs.readFile(identityPath(), "utf8");
    expect(file).not.toContain(identity.secrets.sign_sk);
    expect(file).not.toContain(identity.secrets.box_sk);
    expect(file).not.toMatch(/"sk"|_sk"/);
    // The fallback file is encrypted (no key material in clear) and mode 600.
    const enc = await fs.readFile(path.join(process.env.PEERLINK_HOME!, "secrets.enc"), "utf8");
    expect(enc).not.toContain(identity.secrets.sign_sk);
    expect((await fs.stat(path.join(process.env.PEERLINK_HOME!, "secrets.enc"))).mode & 0o777).toBe(0o600);
    expect(identity.signSk.length).toBe(64);
    expect(identity.boxSk.length).toBe(32);
  });

  it("loads the same identity on the second run; a wrong passphrase cannot open the keys", async () => {
    const a = await loadOrCreateIdentity();
    const b = await loadOrCreateIdentity();
    expect(b.created).toBe(false);
    expect(b.identity.code).toBe(a.identity.code);
    const saved = process.env.PEERLINK_PASSPHRASE;
    process.env.PEERLINK_PASSPHRASE = "wrong passphrase";
    await expect(loadIdentity()).rejects.toThrow("Wrong PEERLINK_PASSPHRASE");
    process.env.PEERLINK_PASSPHRASE = saved;
  });

  it("without an OS store and without a passphrase it stops with one clear sentence", async () => {
    const saved = process.env.PEERLINK_PASSPHRASE;
    delete process.env.PEERLINK_PASSPHRASE;
    await expect(loadOrCreateIdentity()).rejects.toThrow("Set PEERLINK_PASSPHRASE");
    process.env.PEERLINK_PASSPHRASE = saved;
  });

  it("migrates a version 1 identity.json (keys inside) to the key store", async () => {
    const { identity } = await loadOrCreateIdentity();
    const v1 = {
      v: 1,
      code: identity.code,
      display_name: "x",
      relay: null,
      sign: { pk: identity.file.sign_pk, sk: identity.secrets.sign_sk },
      box: { pk: identity.file.box_pk, sk: identity.secrets.box_sk },
      created_at: 1,
    };
    await fs.writeFile(identityPath(), JSON.stringify(v1), { mode: 0o600 });
    const m = await loadIdentity();
    expect(m!.code).toBe(identity.code);
    expect(await fs.readFile(identityPath(), "utf8")).not.toContain(identity.secrets.sign_sk);
  });

  it("repairs loose file permissions", async () => {
    await loadOrCreateIdentity();
    await fs.chmod(identityPath(), 0o644);
    await loadIdentity();
    expect((await fs.stat(identityPath())).mode & 0o777).toBe(0o600);
  });

  it("never serializes private keys", async () => {
    const { identity } = await loadOrCreateIdentity();
    const json = JSON.stringify(identity);
    expect(json).not.toContain(identity.secrets.sign_sk);
    expect(json).not.toContain(identity.secrets.box_sk);
  });

  it("only allows https relays (http for localhost)", () => {
    expect(() => normalizeRelay("http://evil.example.com")).toThrow();
    expect(normalizeRelay("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
  });
});

describe("backup and restore", () => {
  it("round trips with the passphrase; a wrong passphrase fails; restore refuses to replace another identity without --force", async () => {
    const { identity } = await loadOrCreateIdentity({ displayName: "Mo" });
    const file = path.join(dir, "backup.json");
    await backup(file, "correct horse battery");
    const text = await fs.readFile(file, "utf8");
    expect(text).not.toContain(identity.secrets.sign_sk);
    // A new device (empty folder) restores the same identity.
    process.env.PEERLINK_HOME = path.join(dir, "device2");
    await expect(restore(file, "wrong passphrase!")).rejects.toThrow("Wrong passphrase");
    expect(await restore(file, "correct horse battery")).toBe(identity.code);
    const back = await loadIdentity();
    expect(back!.secrets.sign_sk).toBe(identity.secrets.sign_sk);
    // A device with another identity needs --force.
    process.env.PEERLINK_HOME = path.join(dir, "device3");
    await loadOrCreateIdentity();
    await expect(restore(file, "correct horse battery")).rejects.toThrow("--force");
    expect(await restore(file, "correct horse battery", { force: true })).toBe(identity.code);
  });
});

describe.runIf(process.platform === "darwin" && process.env.PEERLINK_TEST_KEYCHAIN === "1")("OS credential store (macOS, opt-in)", () => {
  it("stores, reads and deletes the secrets in the Keychain", async () => {
    const mod = (await import("@napi-rs/keyring")) as never;
    const store = new OsKeyStore(mod, `pl-TEST-${Date.now().toString(36).toUpperCase().slice(-4)}`);
    await store.save({ sign_sk: "s", box_sk: "b" });
    expect(await store.load()).toEqual({ sign_sk: "s", box_sk: "b" });
    await store.remove();
    expect(await store.load()).toBeNull();
  });
});
