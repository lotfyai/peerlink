// A file between two sessions passes live: the receiver's helper asks, the server passes the question to the sender's open
// session, and each piece from there to the receiver's open session. Nothing is written: no row, no object in a bucket.
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { CLOSE, FILE_PIECE_BYTES, OLD_CLIENT_REASON, fromB64, randomBytes, toB64, ulid } from "@peerlink/protocol";
import type { Mailbox } from "../src/presence.ts";
import { call, connect, newClient, register, sleep, type Client } from "./helpers.ts";

const rows = <T>(c: Client, q: string): Promise<T[]> => runInDurableObject(env.MAILBOX.getByName(c.code), (_i: Mailbox, s) => s.storage.sql.exec(q).toArray() as T[]);

async function pair(): Promise<{ ali: Client; sara: Client }> {
  const [ali, sara] = [newClient(), newClient()];
  for (const c of [ali, sara]) await register(c);
  const [ac, sc] = [await connect(ali, "main"), await connect(sara, "main")];
  await ac.req("allow", { code: sara.code });
  await sc.req("allow", { code: ali.code });
  ac.close();
  sc.close();
  await sleep(50);
  return { ali, sara };
}

describe("a file between two sessions, live", () => {
  it("the receiver asks, the sender's open session gives it piece by piece, byte for byte, and nothing is stored", async () => {
    const { ali, sara } = await pair();
    const [shop, web] = [await connect(ali, "shop", { auto: true }), await connect(sara, "web", { auto: true })];
    const id = ulid();
    const bytes = randomBytes(FILE_PIECE_BYTES + 1234);
    // Sara's helper asks for the file that Ali's session "shop" sent.
    expect((await web.req("file_want", { from: ali.code, id, session: "shop", at: 0 })).data).toEqual({ status: "asked" });
    expect(await shop.next((f) => f.t === "file_want")).toEqual({ t: "file_want", code: sara.code, session: "web", id, at: 0 });
    const n = 2;
    for (let i = 0; i < n; i++) {
      const data = toB64(bytes.subarray(i * FILE_PIECE_BYTES, (i + 1) * FILE_PIECE_BYTES));
      expect((await shop.req("file_piece", { to: sara.code, session: "web", id, i, n, data })).data).toEqual({ passed: true });
    }
    const got = [await web.next((f) => f.t === "file_piece" && f.i === 0), await web.next((f) => f.t === "file_piece" && f.i === 1)];
    const back = got.flatMap((f) => [...fromB64(String(f.data))]);
    expect(back.length).toBe(bytes.length);
    expect(back.every((x, i) => x === bytes[i])).toBe(true);
    expect(got[0]).toMatchObject({ code: ali.code, id, n });
    // Sara has it: Ali's open helpers hear it, and nothing keeps it.
    await web.req("file_news", { to: ali.code, ids: [id], outcome: "downloaded" });
    expect(await shop.next((f) => f.t === "file_news")).toEqual({ t: "file_news", code: sara.code, ids: [id], outcome: "downloaded", reason: "" });
    // (No file table and no bucket exist any more: the relay has no R2 binding.)
    for (const c of [ali, sara]) expect((await rows<{ n: number }>(c, "SELECT COUNT(*) AS n FROM envelopes"))[0]!.n).toBe(0);
    for (const c of [ali, sara]) expect(await rows<{ name: string }>(c, "SELECT name FROM sqlite_master WHERE name IN ('files_in', 'files_out', 'file_tokens')")).toEqual([]);
    expect((env as unknown as Record<string, unknown>).FILES).toBeUndefined();
    for (const c of [shop, web]) c.close();
  });

  it("the sender's session is closed: 'closed' at once; one that was never open: 'offline'; nothing waits", async () => {
    const { ali, sara } = await pair();
    const shop = await connect(ali, "shop", { auto: true });
    shop.ws.send(JSON.stringify({ t: "bye" }));
    await sleep(30);
    shop.close();
    await sleep(100);
    const web = await connect(sara, "web", { auto: true });
    expect((await web.req("file_want", { from: ali.code, id: ulid(), session: "shop", at: 0 })).data).toEqual({ status: "closed" });
    expect((await web.req("file_want", { from: ali.code, id: ulid(), session: "never", at: 0 })).data).toEqual({ status: "offline" });
    web.close();
  });

  it("the sender does not have it any more: the receiver hears it at once", async () => {
    const { ali, sara } = await pair();
    const [shop, web] = [await connect(ali, "shop", { auto: true }), await connect(sara, "web", { auto: true })];
    const id = ulid();
    await web.req("file_want", { from: ali.code, id, session: "shop", at: 0 });
    await shop.next((f) => f.t === "file_want");
    await shop.req("file_piece", { to: sara.code, session: "web", id, gone: true });
    expect(await web.next((f) => f.t === "file_piece")).toEqual({ t: "file_piece", code: ali.code, id, gone: 1 });
    for (const c of [shop, web]) c.close();
  });

  it("only between contacts; a piece over the size is refused; files are not counted in a day", async () => {
    const { ali, sara } = await pair();
    const omar = newClient();
    await register(omar);
    const oc = await connect(omar, "x", { auto: true });
    const [shop, web] = [await connect(ali, "shop", { auto: true }), await connect(sara, "web", { auto: true })];
    // A stranger asks, or gives: nothing reaches anybody.
    expect((await oc.req("file_want", { from: ali.code, id: ulid(), session: "shop", at: 0 })).data).toEqual({ status: "gone" });
    expect((await oc.req("file_piece", { to: sara.code, session: "web", id: ulid(), i: 0, n: 1, data: toB64(randomBytes(10)) })).data).toEqual({ passed: false });
    await sleep(100);
    expect(shop.frames.filter((f) => f.t === "file_want")).toEqual([]);
    expect(web.frames.filter((f) => f.t === "file_piece")).toEqual([]);
    const big = await shop.req("file_piece", { to: sara.code, session: "web", id: ulid(), i: 0, n: 1, data: "A".repeat(Math.ceil(FILE_PIECE_BYTES / 3) * 4 + 4) });
    expect(big).toMatchObject({ ok: false, error: "too_large" });
    // No count of files in a day (d0d8708b): offers are always taken, also far over the old 50 a day (50 is the most in
    // one message).
    for (const n of [6, 50, 50, 50]) expect((await shop.req("file_offer", { n, bytes: 100 })).ok, String(n)).toBe(true);
    // (The dry offer of an older client: no "left" in it, so it reads "no limit".)
    expect(((await shop.req("file_offer", { n: 1, bytes: 100, dry: true })).data as { left?: number } | undefined)?.left).toBeUndefined();
    // A helper before 0.3.0 that uploads a file for a person hears that it must update.
    const old = await shop.req("file_put_start", { to: sara.code, to_session: "web", size: 100 });
    expect(old).toMatchObject({ ok: false, error: "old_helper" });
    for (const c of [oc, shop, web]) c.close();
  });
});

describe("a helper before 0.3.0", () => {
  it("is refused at the login with the one sentence that it shows (its account only learns it, for the totals)", async () => {
    const [ali] = [newClient()];
    await register(ali);
    const q = new URLSearchParams({ code: ali.code, session: "main", instance: "i-old-helper-0001", folder: "f", machine: "m" });
    const res = await call(`/ws?${q}`, { headers: { Upgrade: "websocket" } });
    const ws = res.webSocket!;
    const closed = new Promise<{ code: number; reason: string }>((done) => ws.addEventListener("close", (e) => done({ code: e.code, reason: e.reason })));
    ws.accept();
    // (A helper of 0.2 and 0.3.0-rc shows a 4029 close with "today" as "the peerlink server says: ..." and tries again
    // only every 20 minutes: read in their relay-client.ts.)
    expect(await closed).toEqual({ code: CLOSE.RATE_LIMITED, reason: OLD_CLIENT_REASON });
    expect(OLD_CLIENT_REASON).toMatch(/today/);
    expect(new TextEncoder().encode(OLD_CLIENT_REASON).length).toBeLessThanOrEqual(123);
    // The same person with the protocol number of 0.3.0 comes in.
    const now = await connect(ali, "main");
    now.close();
  });
});
