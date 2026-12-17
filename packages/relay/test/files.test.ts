// Files through the relay: only ciphertext, single-use tokens, limits, resume, deletion after download or expiry.
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { fromB64, fromUtf8, openSealBox, type SystemPlain } from "@peerlink/protocol";
import type { Directory } from "../src/directory.ts";
import type { Mailbox } from "../src/presence.ts";
import { call, connect, newClient, register, type Frame } from "./helpers.ts";

const PART = 5 * 1024 * 1024;
const SESSION = "e0123456789abcdefghij";

function openSystem(f: Frame, c: { boxPk: Uint8Array; boxSk: Uint8Array }): SystemPlain {
  return JSON.parse(fromUtf8(openSealBox(fromB64((f.env as { ciphertext: string }).ciphertext), c.boxPk, c.boxSk))) as SystemPlain;
}

async function pair() {
  const a = newClient();
  const b = newClient();
  await register(a);
  await register(b);
  const ac = await connect(a, "main");
  const bc = await connect(b, "main");
  await bc.req("allow", { code: a.code }); // a is b's contact
  return { a, b, ac, bc };
}

function bytes(n: number, seed = 7): Uint8Array {
  const u = new Uint8Array(n);
  for (let i = 0; i < n; i++) u[i] = (i * 31 + seed) & 255;
  return u;
}

async function upload(ac: Awaited<ReturnType<typeof connect>>, to: string, data: Uint8Array, opts: { skipPart?: number } = {}) {
  const r = await ac.req("file_put_start", { to, to_session: SESSION, size: data.length });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  const { id, upload } = r.data as { id: string; upload: string };
  const n = Math.ceil(data.length / PART);
  for (let i = 1; i <= n; i++) {
    if (i === opts.skipPart) continue;
    const part = data.slice((i - 1) * PART, Math.min(i * PART, data.length));
    const put = await call(`${upload}?part=${i}`, { method: "PUT", body: part, headers: { "content-length": String(part.length) } });
    expect(put.status, await put.clone().text()).toBe(200);
  }
  return { id, upload };
}

async function bucketCount(): Promise<number> {
  return (await (env as unknown as { FILES: R2Bucket }).FILES.list({ prefix: "f/" })).objects.length;
}

describe("files (relay)", () => {
  it("a 2-part file: upload resumes after a dropped part, the receiver downloads it once (with a resumed range), and the object is deleted", async () => {
    const { a, b, ac, bc } = await pair();
    const data = bytes(PART + 1000);
    const { id, upload: up } = await upload(ac, b.code, data, { skipPart: 2 });
    // The upload was cut after part 1: the status says what is stored; done refuses until part 2 is there.
    expect((await ac.req("file_put_status", { id })).data).toMatchObject({ state: "uploading", parts: [1] });
    expect((await ac.req("file_put_done", { id })).ok).toBe(false);
    const last = data.slice(PART);
    expect((await call(`${up}?part=2`, { method: "PUT", body: last, headers: { "content-length": String(last.length) } })).status).toBe(200);
    expect((await ac.req("file_put_done", { id })).data).toMatchObject({ state: "uploaded" });
    // The receiver: a token, a download cut after 100 bytes, then a new token with a range.
    const g1 = (await bc.req("file_get", { id })).data as { download: string; size: number };
    expect(g1.size).toBe(data.length);
    const first = new Uint8Array(await (await call(g1.download)).arrayBuffer()).slice(0, 100);
    expect((await call(g1.download)).status).toBe(403); // single use
    const g2 = (await bc.req("file_get", { id })).data as { download: string };
    const rest = await call(g2.download, { headers: { range: "bytes=100-" } });
    expect(rest.status).toBe(206);
    const all = new Uint8Array([...first, ...new Uint8Array(await rest.arrayBuffer())]);
    expect(all).toEqual(data);
    expect(await bucketCount()).toBe(1);
    expect((await bc.req("file_done", { id })).data).toMatchObject({ deleted: true });
    expect(await bucketCount()).toBe(0);
    // The sender hears "downloaded"; a second download is refused.
    const n = await ac.next((f) => f.t === "env" && (f.env as { kind: string }).kind === "system");
    expect(openSystem(n, a)).toMatchObject({ event: "file_downloaded", data: { file_id: id } });
    expect(JSON.stringify(await bc.req("file_get", { id }))).toContain("no longer on the peerlink server");
  });

  it("refuses a part of the wrong size, and an upload link used for another part number", async () => {
    const { b, ac } = await pair();
    const r = (await ac.req("file_put_start", { to: b.code, to_session: SESSION, size: 1000 })).data as { upload: string };
    expect((await call(`${r.upload}?part=1`, { method: "PUT", body: bytes(999), headers: { "content-length": "999" } })).status).toBe(403);
    expect((await call(`${r.upload}?part=2`, { method: "PUT", body: bytes(1000), headers: { "content-length": "1000" } })).status).toBe(403);
  });

  it("only a contact can send; a file bigger than the limit is refused", async () => {
    const x = newClient();
    const b = newClient();
    await register(x);
    await register(b);
    const xc = await connect(x, "main");
    expect(JSON.stringify(await xc.req("file_put_start", { to: b.code, to_session: SESSION, size: 10 }))).toContain("only to your contacts");
    const { b: b2, ac } = await pair();
    expect(JSON.stringify(await ac.req("file_put_start", { to: b2.code, to_session: SESSION, size: 12_000_000 + 64 * 1024 + 1 }))).toContain("at most 12 MB");
  });

  it("the waiting limit of one session, and the daily limit per person with its reset time", async () => {
    const { b, ac } = await pair();
    // 13 MB may wait for one session: 7 MB fits, a second 7 MB does not.
    expect((await ac.req("file_put_start", { to: b.code, to_session: SESSION, size: 7_000_000 })).ok).toBe(true);
    expect(JSON.stringify(await ac.req("file_put_start", { to: b.code, to_session: SESSION, size: 7_000_000 }))).toContain("files waiting, the most is 13 MB");
    // Another session of the same person has its own room. 6 files a day (test setting), the 7th is refused.
    for (let i = 0; i < 5; i++) expect((await ac.req("file_put_start", { to: b.code, to_session: `${SESSION.slice(0, -1)}x`, size: 10 })).ok).toBe(true);
    const r = await ac.req("file_put_start", { to: b.code, to_session: `${SESSION.slice(0, -1)}x`, size: 10 });
    expect(JSON.stringify(r)).toMatch(/already sent 6 files today, the most for one day; the limit resets at \d{4}-\d\d-\d\dT00:00:00\.000Z \(midnight UTC\)/);
  });

  it("one sender gets 3/4 of a session's room; another sender still has the rest", async () => {
    const { b, ac, bc } = await pair();
    // 13 MB for one session: 9.75 MB from one person.
    expect((await ac.req("file_put_start", { to: b.code, to_session: SESSION, size: 7_000_000 })).ok).toBe(true);
    expect(JSON.stringify(await ac.req("file_put_start", { to: b.code, to_session: SESSION, size: 3_000_000 }))).toContain("the most from one person is 10 MB");
    const d = newClient();
    await register(d);
    await bc.req("allow", { code: d.code });
    const dc = await connect(d, "main");
    expect((await dc.req("file_put_start", { to: b.code, to_session: SESSION, size: 3_000_000 })).ok).toBe(true);
  });

  it("a blocked sender does not learn it: the upload works, the file is deleted at once and nobody can read it", async () => {
    const { a, b, ac, bc } = await pair();
    await bc.req("block", { code: a.code });
    const before = await bucketCount();
    const used = await env.DIRECTORY.getByName("global").bytesUsed();
    const { id } = await upload(ac, b.code, bytes(2000));
    expect((await ac.req("file_put_done", { id })).data).toMatchObject({ state: "uploaded" });
    expect(await bucketCount()).toBe(before);
    expect(await env.DIRECTORY.getByName("global").bytesUsed()).toBe(used);
    expect((await bc.req("file_get", { id })).ok).toBe(false);
  });

  it("the bucket limit (counted by the relay) refuses new uploads with a clear error", async () => {
    // The count is compared with the real storage at most once an hour: not in this test.
    await runInDurableObject(env.DIRECTORY.getByName("global"), (inst: Directory) => void ((inst as unknown as { recounted: number }).recounted = Date.now()));
    const used = await env.DIRECTORY.getByName("global").bytesUsed();
    const fill = 40_000_000 * 1.01 - used;
    const ok = await env.DIRECTORY.getByName("global").bytesReserve(fill);
    expect(ok).toBe(true);
    const { b, ac } = await pair();
    expect(JSON.stringify(await ac.req("file_put_start", { to: b.code, to_session: SESSION, size: 100 }))).toContain("file storage is full");
    await env.DIRECTORY.getByName("global").bytesRelease(fill);
  });

  it("a file that waits 24 hours expires: the object is deleted and the sender hears it", async () => {
    const { a, b, ac } = await pair();
    const { id } = await upload(ac, b.code, bytes(2000));
    await ac.req("file_put_done", { id });
    expect(await bucketCount()).toBe(1);
    const stub = env.MAILBOX.getByName(b.code);
    await runInDurableObject(stub, async (inst: Mailbox, state) => {
      state.storage.sql.exec("UPDATE files_in SET expires = ? WHERE id = ?", Date.now() - 1000, id);
      await (inst as unknown as { expireFiles(): Promise<void> }).expireFiles();
    });
    expect(await bucketCount()).toBe(0);
    const n = await ac.next((f) => f.t === "env" && (f.env as { kind: string }).kind === "system");
    expect(openSystem(n, a)).toMatchObject({ event: "file_expired", data: { file_id: id } });
  });

  it("the receiver refuses a file (for example: files turned off): deleted, and the sender hears why", async () => {
    const { a, b, ac, bc } = await pair();
    const { id } = await upload(ac, b.code, bytes(500));
    await ac.req("file_put_done", { id });
    await bc.req("file_reject", { id, reason: "files from you are turned off" });
    expect(await bucketCount()).toBe(0);
    const n = await ac.next((f) => f.t === "env" && (f.env as { kind: string }).kind === "system");
    expect(openSystem(n, a)).toMatchObject({ event: "file_refused", data: { file_id: id, reason: "files from you are turned off" } });
  });

  it("not ready while it uploads; a range past the end is refused; the sender can give up, and the space is free at once", async () => {
    const { b, ac, bc } = await pair();
    const data = bytes(7_000_000);
    const { id } = await upload(ac, b.code, data, { skipPart: 2 });
    expect(JSON.stringify(await bc.req("file_get", { id }))).toContain("still uploading");
    // 13 MB may wait for one session: a second 7 MB fits only after the first upload was given up.
    expect((await ac.req("file_put_start", { to: b.code, to_session: SESSION, size: 7_000_000 })).ok).toBe(false);
    expect((await ac.req("file_put_abort", { id })).ok).toBe(true);
    const second = await upload(ac, b.code, data);
    await ac.req("file_put_done", { id: second.id });
    const g = (await bc.req("file_get", { id: second.id })).data as { download: string };
    expect((await call(g.download, { headers: { range: `bytes=${data.length}-` } })).status).toBe(416);
    // Giving up after the upload (the message could not go): the stored object goes too. Twice is harmless.
    const stored = await bucketCount();
    expect((await ac.req("file_put_abort", { id: second.id })).ok).toBe(true);
    expect(await bucketCount()).toBe(stored - 1);
    expect((await ac.req("file_put_abort", { id: second.id })).ok).toBe(true);
    expect(JSON.stringify(await bc.req("file_get", { id: second.id }))).toContain("no longer on the peerlink server");
  });

  it("an upload that is unfinished after its link ended holds no space", async () => {
    const { b, ac } = await pair();
    const r = (await ac.req("file_put_start", { to: b.code, to_session: SESSION, size: 7_000_000 })).data as { id: string };
    await runInDurableObject(env.MAILBOX.getByName(b.code), (_inst: Mailbox, state) => void state.storage.sql.exec("UPDATE files_in SET expires = expires - ? WHERE id = ?", 66 * 60_000, r.id));
    expect((await ac.req("file_put_start", { to: b.code, to_session: SESSION, size: 7_000_000 })).ok).toBe(true);
  });

  it("a storage count that is too high is compared with the real storage before a file is refused", async () => {
    const dir = env.DIRECTORY.getByName("global");
    await runInDurableObject(dir, (inst: Directory) => void ((inst as unknown as { recounted: number }).recounted = 0));
    const used = await dir.bytesUsed();
    expect(await dir.bytesReserve(40_000_000 * 1.01 - used)).toBe(true); // bytes that no object has
    const { b, ac } = await pair();
    expect((await ac.req("file_put_start", { to: b.code, to_session: SESSION, size: 100 })).ok).toBe(true);
    expect(await dir.bytesUsed()).toBeLessThan(20_000_000);
  });
});
