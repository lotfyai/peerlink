import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { deriveCode, isCode } from "@peerlink/protocol";
import { applyRotation, loadOrCreateIdentity, identityPath, normalizeRelay, loadIdentity, saveIdentity } from "../src/identity.ts";
import { backup, restore } from "../src/backup.ts";
import { OsKeyStore } from "../src/keystore.ts";
import { genBoxKeyPair, genSignKeyPair } from "@peerlink/protocol/sodium";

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
    await expect(loadOrCreateIdentity()).rejects.toThrow("export PEERLINK_PASSPHRASE");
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

  it("after a key change the old keys still open messages for 7 days, the newest 3 only", async () => {
    const { identity } = await loadOrCreateIdentity();
    const first = identity.file.box_pk;
    identity.secrets.next = { sign_pk: "", sign_sk: "", box_pk: "", box_sk: "", at: 1 };
    applyRotation(identity, { sign: genSignKeyPair(), box: genBoxKeyPair() });
    expect(identity.secrets.next).toBeUndefined();
    expect(identity.secrets.previous!.map((p) => p.box_pk)).toEqual([first]);
    expect(identity.boxKeyPairs).toHaveLength(2);
    identity.secrets.previous![0]!.until = Date.now() - 1;
    expect(identity.boxKeyPairs).toHaveLength(1);
    for (let i = 0; i < 4; i++) applyRotation(identity, { sign: genSignKeyPair(), box: genBoxKeyPair() });
    expect(identity.boxKeyPairs).toHaveLength(4);
  });

  it("a damaged identity.json or state file: a plain sentence with the file and the fix", async () => {
    const { identity } = await loadOrCreateIdentity();
    const { loadState } = await import("../src/store.ts");
    const state = path.join(process.env.PEERLINK_HOME!, "state.json");
    await fs.writeFile(state, '{"v":1,');
    await expect(loadState()).rejects.toThrow(`${state} is damaged (it is not valid JSON). Correct the file, or move it to another folder`);
    await fs.writeFile(identityPath(), "");
    await expect(loadOrCreateIdentity()).rejects.toThrow("is damaged (it is not valid JSON). If you have a backup, run: peerlink restore <file>");
    expect(identity.code).toBeTruthy();
  });

  it("identity.json without its keys: says both ways out", async () => {
    await loadOrCreateIdentity();
    await fs.rm(path.join(process.env.PEERLINK_HOME!, "secrets.enc"));
    await expect(loadIdentity()).rejects.toThrow(/peerlink restore <file>.*peerlink uninstall --yes --local, then: npx -y https:\/\/peerlink-cli\.com\/latest setup/);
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

  it("--force over another identity: the backup's contacts come, the old identity's files stay aside, and a backup with other keys of the same code needs --force", async () => {
    const at = (f: string) => path.join(process.env.PEERLINK_HOME!, f);
    const contacts = (name: string) => JSON.stringify({ v: 1, contacts: [{ name, code: "pl-AAAA-AAAA" }] });
    const { identity } = await loadOrCreateIdentity();
    await fs.writeFile(at("contacts.json"), contacts("Sara"));
    const file = path.join(dir, "b.json");
    await backup(file, "correct horse battery");
    await expect(backup(file, "correct horse battery")).rejects.toThrow("already exists, so nothing was written");
    // Keys changed after the backup.
    applyRotation(identity, { sign: genSignKeyPair(), box: genBoxKeyPair() });
    await saveIdentity(identity);
    await expect(restore(file, "correct horse battery")).rejects.toThrow("with other keys than the backup");
    expect((await loadIdentity())!.file.sign_pk).toBe(identity.file.sign_pk);
    process.env.PEERLINK_HOME = path.join(dir, "other");
    await loadOrCreateIdentity();
    await fs.writeFile(at("contacts.json"), contacts("Old friend"));
    await fs.writeFile(at("state.json"), '{"v":1}');
    expect(await restore(file, "correct horse battery", { force: true })).toBe(identity.code);
    expect(JSON.parse(await fs.readFile(at("contacts.json"), "utf8")).contacts[0].name).toBe("Sara");
    expect(await fs.readFile(at("contacts.json.old"), "utf8")).toContain("Old friend");
    await expect(fs.stat(at("state.json"))).rejects.toThrow();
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
