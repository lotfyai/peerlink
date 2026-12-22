// The small mark (DESIGN-no-data.md section 13): what still passes between two helpers and has no home at the server (a
// request for access and its answer, a notice of new keys, a receipt) is never kept here. When nobody takes it, the server
// keeps one fact for the pair, "X has something for Y": two codes and a time. When a helper of Y logs in, X's open helpers
// hear `{t:"again", code: Y}` and send it again from X's own computer. If X is closed then, the mark turns around and waits
// for X's own login. An invisible person keeps no mark and turns none around.
import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { Mailbox } from "../src/presence.ts";
import { connect, newClient, peerEnvelope, receiptEnvelope, register, sleep, type Client, type Conn } from "./helpers.ts";

const rows = <T>(c: Client, q: string): Promise<T[]> => runInDurableObject(env.MAILBOX.getByName(c.code), (_i: Mailbox, s) => s.storage.sql.exec(q).toArray() as T[]);
const marks = (c: Client) => rows<{ peer: string; dir: string; at: number }>(c, "SELECT peer, dir, at FROM marks ORDER BY peer, dir");
const envelopes = async (c: Client) => (await rows<{ n: number }>(c, "SELECT COUNT(*) AS n FROM envelopes"))[0]!.n;
const agains = (c: Conn) => c.frames.filter((f) => f.t === "again");

/** Ali and Sara are contacts of each other; both helpers are closed at the end. */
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

describe("the small mark", () => {
  it("a receipt for a sender who is closed: no envelope, one mark with two codes and a time; at the sender's login the open receiver hears 'again', and the mark is gone", async () => {
    const { ali, sara } = await pair();
    const sc = await connect(sara, "main", { auto: true });
    const r = await sc.req("send", { env: receiptEnvelope(sara, ali, "01J00000000000000000000000", "done", "main") });
    expect(r.ok).toBe(true);
    expect(await envelopes(ali)).toBe(0);
    const m = await marks(ali);
    expect(m).toEqual([{ peer: sara.code, dir: "in", at: expect.any(Number) }]);
    expect(Object.keys(m[0]!)).toEqual(["peer", "dir", "at"]);
    // A second receipt changes nothing but the time: one row for the pair, however many notices.
    await sc.req("send", { env: receiptEnvelope(sara, ali, "01J00000000000000000000001", "done", "main") });
    expect(await marks(ali)).toHaveLength(1);
    // Ali logs in: Sara's open helper is told to send its word again, and nothing else.
    const ac = await connect(ali, "main", { auto: true });
    expect(await sc.next((f) => f.t === "again")).toEqual({ t: "again", code: ali.code });
    expect(await marks(ali)).toEqual([]);
    expect(await marks(sara)).toEqual([]);
    await sleep(100);
    expect(agains(sc)).toEqual([]);
    expect(agains(ac)).toEqual([]);
    for (const c of [ac, sc]) c.close();
  });

  it("the receiver is closed too: the mark turns around, and the receiver's own next login brings the call", async () => {
    const { ali, sara } = await pair();
    const sc = await connect(sara, "main", { auto: true });
    await sc.req("send", { env: receiptEnvelope(sara, ali, "01J00000000000000000000002", "done", "main") });
    sc.close();
    await sleep(50);
    const ac = await connect(ali, "main", { auto: true });
    await sleep(150);
    expect(await marks(ali)).toEqual([]);
    expect(await marks(sara)).toEqual([{ peer: ali.code, dir: "out", at: expect.any(Number) }]);
    // Sara's next login: her own helper hears that Ali waits for something of hers.
    const again = await connect(sara, "web", { auto: true });
    expect(await again.next((f) => f.t === "again")).toEqual({ t: "again", code: ali.code });
    expect(await marks(sara)).toEqual([]);
    for (const c of [ac, again]) c.close();
  });

  it("a hidden notice between helpers goes to every open helper and nothing keeps it; with nobody there it leaves only the mark; one that a helper confirmed leaves none", async () => {
    const { ali, sara } = await pair();
    const ac = await connect(ali, "main", { auto: true });
    const [s1, s2] = [await connect(sara, "api", { auto: true }), await connect(sara, "web", { auto: true })];
    const r = await ac.req("send", { env: peerEnvelope(ali, sara, "access please", "x-control") });
    expect(r.data).toMatchObject({ status: "queued", session: null, hidden: true });
    await s1.next((f) => f.t === "env");
    await s2.next((f) => f.t === "env");
    // (Longer than the relay waits for a helper: confirmMs in vitest.config.ts. A mark would be there then.)
    await sleep(900);
    expect(await envelopes(sara)).toBe(0);
    expect(await marks(sara)).toEqual([]);
    // A helper that does not confirm it (a frozen one) is as nobody: the mark.
    s2.close();
    s1.auto = false;
    await ac.req("send", { env: peerEnvelope(ali, sara, "access please, two", "x-control") });
    await s1.next((f) => f.t === "env");
    await vi.waitFor(async () => expect(await marks(sara)).toEqual([{ peer: ali.code, dir: "in", at: expect.any(Number) }]), { timeout: 10_000, interval: 50 });
    s1.close();
    await sleep(50);
    // Nobody there: the same answer, at once, and only the mark.
    const t0 = Date.now();
    const closed = await ac.req("send", { env: peerEnvelope(ali, sara, "access please, three", "x-control") });
    expect(closed.data).toMatchObject({ status: "queued", session: null, hidden: true });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(await envelopes(sara)).toBe(0);
    expect(await marks(sara)).toHaveLength(1);
    // Sara opens: Ali's open helper hears it.
    const s3 = await connect(sara, "main", { auto: true });
    expect(await ac.next((f) => f.t === "again")).toEqual({ t: "again", code: sara.code });
    for (const c of [ac, s3]) c.close();
  });

  it("a notice of new keys (no session named) for a person who is closed is refused as before, and leaves the mark", async () => {
    const { ali, sara } = await pair();
    const ac = await connect(ali, "main", { auto: true });
    const r = await ac.req("send", { env: peerEnvelope(ali, sara, "new keys", null) });
    expect(r.data).toMatchObject({ status: "queued", hidden: true });
    expect(await envelopes(sara)).toBe(0);
    expect(await marks(sara)).toEqual([{ peer: ali.code, dir: "in", at: expect.any(Number) }]);
    ac.close();
  });

  it("an invisible person keeps no mark and turns none around; a stranger and a blocked person leave none", async () => {
    const { ali, sara } = await pair();
    // Sara is invisible: a notice for her leaves nothing (Ali would learn when she logs in).
    let sc = await connect(sara, "main", { auto: true });
    await sc.req("set_status_sharing", { mode: "invisible" });
    sc.close();
    await sleep(50);
    const ac = await connect(ali, "main", { auto: true });
    await ac.req("send", { env: peerEnvelope(ali, sara, "access please", "x-control") });
    expect(await marks(sara)).toEqual([]);
    // Ali has a mark for Sara's receipt; Sara (invisible, closed) is called at Ali's login: nothing turns around.
    ac.close();
    sc = await connect(sara, "main", { auto: true });
    await sc.req("send", { env: receiptEnvelope(sara, ali, "01J00000000000000000000003", "done", "main") });
    sc.close();
    await sleep(50);
    expect(await marks(ali)).toEqual([{ peer: sara.code, dir: "in", at: expect.any(Number) }]);
    const ac2 = await connect(ali, "main", { auto: true });
    await sleep(200);
    expect(await marks(ali)).toEqual([]);
    expect(await marks(sara)).toEqual([]);
    // A stranger's hidden notice is no request and leaves no mark; nor does a blocked person's.
    const omar = newClient();
    await register(omar);
    const oc = await connect(omar, "main");
    await oc.req("send", { env: peerEnvelope(omar, ali, "hello", "x-control") });
    ac2.close();
    await sleep(50);
    const a3 = await connect(ali, "web", { auto: true });
    await a3.req("block", { code: sara.code });
    a3.close();
    await sleep(50);
    sc = await connect(sara, "main", { auto: true });
    await sc.req("set_status_sharing", { mode: "contacts" });
    await sc.req("send", { env: receiptEnvelope(sara, ali, "01J00000000000000000000004", "done", "main") });
    await oc.req("send", { env: peerEnvelope(omar, ali, "hello again", "x-control") });
    expect(await marks(ali)).toEqual([]);
    for (const c of [sc, oc]) c.close();
  });

  it("a mark ends after 7 days, with the alarm, and a person keeps at most 200", async () => {
    const { ali, sara } = await pair();
    const box = env.MAILBOX.getByName(ali.code);
    await runInDurableObject(box, async (m: Mailbox, s) => {
      s.storage.sql.exec("INSERT INTO marks (peer, dir, at) VALUES (?, 'in', ?)", sara.code, Date.now() - 8 * 24 * 3600_000);
      await m.alarm();
    });
    expect(await marks(ali)).toEqual([]);
    await runInDurableObject(box, async (m: Mailbox, s) => {
      for (let i = 0; i < 205; i++) s.storage.sql.exec("INSERT INTO marks (peer, dir, at) VALUES (?, 'out', ?)", `pl-TEST-${String(i).padStart(4, "0")}`, Date.now() - 1000 - i);
      // (Each new mark keeps the newest 200.)
      (m as unknown as { mark(p: string, d: string): void }).mark(sara.code, "in");
    });
    const all = await marks(ali);
    expect(all).toHaveLength(200);
    expect(all.some((r) => r.peer === sara.code)).toBe(true);
  });
});
