// A key change that stops halfway: the new keys are saved before the server learns them, and the keys that
// the server has decide. Unit tests with a stand-in for the connection and for fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { deriveCode, toB64, ulid, utf8, type Envelope } from "@peerlink/protocol";
import { boxBeforeNm, boxEncryptAfterNm, genBoxKeyPair, genSignKeyPair } from "@peerlink/protocol/sodium";
import { PeerApp } from "../src/app.ts";
import { loadIdentity, loadOrCreateIdentity, type Identity } from "../src/identity.ts";
import { loadContacts, loadState, updateContacts, updateState } from "../src/store.ts";

let dir: string;
let id: Identity;
let app: PeerApp;
let before: string;
const shown: string[] = [];

/** The connection loses the answer; GET /keys then answers with these keys (null: the server cannot be reached). */
function lostAnswer(keys: () => { sign_pk: string; box_pk: string } | null): void {
  app.conn = { request: async () => Promise.reject(new Error("relay did not answer rotate_keys")) } as never;
  vi.stubGlobal("fetch", async () => {
    const k = keys();
    if (!k) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ ok: true, code: id.code, ...k }));
  });
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-keys-"));
  process.env.PEERLINK_HOME = path.join(dir, ".peerlink");
  id = (await loadOrCreateIdentity({ relay: "https://relay.example.com" })).identity;
  before = id.file.sign_pk;
  shown.length = 0;
  app = new PeerApp({ session: "main", notify: async (content: string) => void shown.push(content), log: () => {} });
  app.identity = id;
  app.session = "main";
});

afterEach(async () => {
  vi.unstubAllGlobals();
  delete process.env.PEERLINK_HOME;
  await fs.rm(dir, { recursive: true, force: true });
});

describe("rotateKeys when the server's answer is lost", () => {
  it("the server has the new keys: the change is finished and saved", async () => {
    lostAnswer(() => id.secrets.next!);
    expect(await app.rotateKeys()).toMatchObject({ rotated: true });
    const saved = (await loadIdentity())!;
    expect(saved.file.sign_pk).not.toBe(before);
    expect(saved.secrets.previous![0]!.sign_pk).toBe(before);
    expect(saved.secrets.next).toBeUndefined();
  });

  it("the server has the old keys: nothing changed", async () => {
    lostAnswer(() => id.publicKeysB64);
    await expect(app.rotateKeys()).rejects.toThrow("relay did not answer rotate_keys");
    const saved = (await loadIdentity())!;
    expect(saved.file.sign_pk).toBe(before);
    expect(saved.secrets.next).toBeUndefined();
  });

  it("the server cannot be reached: both key pairs stay saved, and the text says what to do", async () => {
    lostAnswer(() => null);
    await expect(app.rotateKeys()).rejects.toThrow("Both key pairs are saved. Check the internet connection");
    const saved = (await loadIdentity())!;
    expect(saved.file.sign_pk).toBe(before);
    expect(saved.secrets.next!.sign_pk).toBeTruthy();
  });
});

describe("what a contact's helper can send", () => {
  /** A saved contact, and an envelope from them with this body. */
  async function fromSara(body: Record<string, unknown>): Promise<Envelope> {
    const keys = { sign: genSignKeyPair(), box: genBoxKeyPair() };
    const code = deriveCode({ sign: keys.sign.pk, box: keys.box.pk });
    await updateContacts((l) => void l.push({ name: "Sara", code, relay: "https://relay.example.com", sign_pk: toB64(keys.sign.pk), box_pk: toB64(keys.box.pk), added_at: 1, verified: "invite" }));
    const mid = ulid();
    const ts = Date.now();
    const inner = { id: mid, from: code, to: id.code, to_session: "main", created_at: ts, hop: 0, relay_origin: "https://relay.example.com", ...body };
    const { nonce, ciphertext } = boxEncryptAfterNm(utf8(JSON.stringify(inner)), boxBeforeNm(id.boxPk, keys.box.sk));
    return { v: 1, id: mid, kind: "peer", from: code, to: id.code, session: "main", hop: 0, ts, nonce: toB64(nonce), ciphertext: toB64(ciphertext) };
  }

  it("a kind of message from a newer version: nothing enters the session, and the next answer says to update", async () => {
    await app.handleEnvelope(1, await fromSara({ t: "future", text: "x" }));
    expect(shown).toEqual([]);
    expect(app.takeHint()).toContain("Sara sent something that this version of peerlink does not know, so it was dropped. To update peerlink");
    expect(app.takeHint()).toBeNull();
  });

  it("a message for keys that this computer does not have any more: dropped, and the next answer says to send a new invite", async () => {
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("fetch failed")));
    const env = await fromSara({ t: "msg", text: "hi" });
    await app.handleEnvelope(1, { ...env, ciphertext: toB64(new Uint8Array(64)) });
    expect(shown).toEqual([]);
    expect(app.takeHint()).toContain("A message from sara could not be opened, so it was dropped: they can have your old keys.");
  });

  it("a key change with a wrong signature changes nothing", async () => {
    const other = { sign: genSignKeyPair(), box: genBoxKeyPair() };
    const env = await fromSara({ t: "key_change", ts: Date.now(), sign_pk: toB64(other.sign.pk), box_pk: toB64(other.box.pk), sig: toB64(new Uint8Array(64)) });
    const had = await loadContacts();
    await app.handleEnvelope(1, env);
    expect(await loadContacts()).toEqual(had);
  });
});

describe("two windows, and contacts that cannot be told yet", () => {
  const onServer = () => {
    const asked: string[] = [];
    app.conn = { request: async (op: string, a: { sign_pk: string }) => void asked.push(`${op} ${a.sign_pk}`) } as never;
    return asked;
  };

  it("a window with the old keys makes new keys: it starts from the keys that another window saved", async () => {
    const other = (await loadIdentity())!;
    onServer();
    await app.rotateKeys();
    const first = id.file.sign_pk;
    const second = new PeerApp({ session: "b", notify: async () => {}, log: () => {} });
    second.identity = other;
    second.session = "b";
    expect(other.file.sign_pk).toBe(before);
    second.conn = app.conn;
    await second.rotateKeys();
    const saved = (await loadIdentity())!;
    expect(saved.secrets.previous!.map((k) => k.sign_pk)).toEqual([first, before]);
  });

  it("a contact that could not be told hears about the new keys at a later connection, once", async () => {
    const box = genBoxKeyPair();
    const s = genSignKeyPair();
    const code = deriveCode({ sign: s.pk, box: box.pk });
    await updateContacts((l) => void l.push({ name: "Sara", code, relay: "https://relay.example.com", sign_pk: toB64(s.pk), box_pk: toB64(box.pk), verified: "invite", added_at: 1 } as never));
    onServer();
    const sent: Envelope[] = [];
    let online = false;
    (app as any).sendEnvelope = async (e: Envelope) => {
      if (!online) throw new Error("no connection");
      sent.push(e);
      return { status: "delivered" };
    };
    const r = await app.rotateKeys();
    expect(r.notified).toEqual([]);
    expect(String(r.failed)).toContain("Sara: no connection (peerlink tries again");
    online = true;
    // At each connection the notices that never went out go (null, true); one that went does not go again then.
    await (app as any).sendKeyNotices(null, true);
    await (app as any).sendKeyNotices(null, true);
    expect(sent.map((e) => e.to)).toEqual([code]);
    // It stays on this computer for 7 days, marked as sent: the server keeps none and does not say if Sara's helper took
    // it, so it goes again when Sara logs in ("again", notices-again.test.ts) or at a later login of this computer.
    expect((await loadState()).key_notices).toEqual([expect.objectContaining({ code, sent: true })]);
    await (app as any).sendKeyNotices(code);
    expect(sent.map((e) => e.to)).toEqual([code, code]);
    await updateState((st) => void (st.key_notices = st.key_notices!.map((n) => ({ ...n, at: Date.now() - 8 * 24 * 3_600_000 }))));
    await (app as any).sendKeyNotices();
    expect(sent).toHaveLength(2);
    expect((await loadState()).key_notices).toBeUndefined();
  });

  it("nothing changed at the server: no contact is told", async () => {
    await updateState((s) => void (s.key_notices = []));
    lostAnswer(() => ({ sign_pk: before, box_pk: id.file.box_pk }));
    await expect(app.rotateKeys()).rejects.toThrow();
    expect((await loadState()).key_notices).toBeUndefined();
  });
});
