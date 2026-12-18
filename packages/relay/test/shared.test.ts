// What other people share with me comes from the server's own list: the owner's helper says the list of a session with
// one sealed entry for each person (the session's name and the row; the server cannot open it), and the server gives each
// person their entries: to an open helper at once, to a closed one at its next login. No notice between two helpers has
// to wait anywhere for it.
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { randomBytes, toB64 } from "@peerlink/protocol";
import type { Mailbox } from "../src/presence.ts";
import { connect, newClient, register, sleep, type Client, type Conn } from "./helpers.ts";
import { cost, meter } from "./rows-helper.ts";

/** A sealed entry as a helper makes it (here: random bytes of that size). */
const sealed = (): string => toB64(randomBytes(70));
const rows = <T>(c: Client, q: string): Promise<T[]> => runInDurableObject(env.MAILBOX.getByName(c.code), (_i: Mailbox, s) => s.storage.sql.exec(q).toArray() as T[]);
const shared = (c: Conn) => c.frames.filter((f) => f.t === "shared");
async function people(n: number): Promise<Client[]> {
  const all = Array.from({ length: n }, () => newClient());
  for (const c of all) await register(c);
  return all;
}
/** Owner and friend are contacts of each other. */
async function pair(): Promise<{ o: Client; f: Client; oc: Conn; fc: Conn }> {
  const [o, f] = (await people(2)) as [Client, Client];
  const [oc, fc] = [await connect(o, "web"), await connect(f, "main")];
  await oc.req("allow", { code: f.code });
  await fc.req("allow", { code: o.code });
  return { o, f, oc, fc };
}

describe("a share reaches the other person through the server's list", () => {
  it("an open helper gets the entry at once; the same list again tells nobody and writes nothing; an unshare takes it away", async () => {
    const { o, f, oc, fc } = await pair();
    const name = sealed();
    expect((await oc.req("set_shares", { session: "web", codes: [f.code], names: { [f.code]: name } })).ok).toBe(true);
    const got = await fc.next((x) => x.t === "shared");
    expect(got).toMatchObject({ code: o.code, session: "web", name, rev: 1 });
    expect(((await fc.req("shared_list")).data as { rev: number; list: unknown[] })).toEqual({ rev: 1, list: [{ code: o.code, session: "web", name }] });
    // The login says the same list again: nothing.
    await meter(o.code);
    await meter(f.code);
    expect((await oc.req("set_shares", { session: "web", codes: [f.code], names: { [f.code]: name } })).ok).toBe(true);
    await sleep(100);
    expect(shared(fc)).toEqual([]);
    expect((await cost(o.code)).rows + (await cost(f.code)).rows).toBe(0);
    expect((await cost(f.code)).requests).toBe(0);
    // Another name or row for the same person: a new entry.
    const renamed = sealed();
    await oc.req("set_shares", { session: "web", codes: [f.code], names: { [f.code]: renamed } });
    expect(await fc.next((x) => x.t === "shared")).toMatchObject({ session: "web", name: renamed, rev: 2 });
    // Unshare.
    await oc.req("set_shares", { session: "web", codes: [], names: {} });
    expect(await fc.next((x) => x.t === "shared")).toMatchObject({ code: o.code, session: "web", name: null, rev: 3 });
    expect(((await fc.req("shared_list")).data as { list: unknown[] }).list).toEqual([]);
    for (const c of [oc, fc]) c.close();
  });

  it("a closed person gets it at the next login, and nothing waited for it as a message", async () => {
    const { o, f, oc, fc } = await pair();
    fc.close();
    await sleep(50);
    const name = sealed();
    await oc.req("set_shares", { session: "web", codes: [f.code], names: { [f.code]: name } });
    // No envelope for it, in neither mailbox.
    for (const c of [o, f]) expect(await rows(c, "SELECT id FROM envelopes")).toEqual([]);
    const back = await connect(f, "main");
    await sleep(100);
    // (The login's answer has the number of the list; a helper with an older number asks for the list.)
    expect(shared(back)).toEqual([]);
    expect(((await back.req("shared_list")).data as { rev: number; list: unknown[] })).toEqual({ rev: 1, list: [{ code: o.code, session: "web", name }] });
    for (const c of [oc, back]) c.close();
  });

  it("nothing reaches a person who blocked the owner or who is no contact of the owner; a person who allows the owner later gets what was shared before", async () => {
    const [o, blocker, stranger] = (await people(3)) as [Client, Client, Client];
    const oc = await connect(o, "web");
    const [bc, sc] = [await connect(blocker, "main"), await connect(stranger, "main")];
    for (const c of [blocker, stranger]) await oc.req("allow", { code: c.code });
    await bc.req("block", { code: o.code });
    const forStranger = sealed();
    await oc.req("set_shares", { session: "web", codes: [blocker.code, stranger.code], names: { [blocker.code]: sealed(), [stranger.code]: forStranger } });
    await sleep(150);
    for (const c of [bc, sc]) expect(shared(c)).toEqual([]);
    for (const c of [blocker, stranger]) expect(await rows(c, "SELECT * FROM shared_to_me")).toEqual([]);
    // The stranger allows the owner now.
    await sc.req("allow", { code: o.code });
    expect(await sc.next((x) => x.t === "shared")).toMatchObject({ code: o.code, session: "web", name: forStranger });
    // A block later takes the entry away.
    await sc.req("block", { code: o.code });
    expect(await rows(stranger, "SELECT * FROM shared_to_me")).toEqual([]);
    for (const c of [oc, bc, sc]) c.close();
  });

  it("an entry that is no sealed entry, or one for a code that is not on the list, is not kept; a helper that names no entries changes none", async () => {
    const { o, f, oc, fc } = await pair();
    const other = newClient();
    await oc.req("set_shares", { session: "web", codes: [f.code], names: { [f.code]: "plain words, not sealed", [other.code]: sealed() } });
    await sleep(100);
    expect(shared(fc)).toEqual([]);
    expect(await rows<{ names: string }>(o, "SELECT names FROM shares")).toEqual([{ names: "{}" }]);
    const name = sealed();
    await oc.req("set_shares", { session: "web", codes: [f.code], names: { [f.code]: name } });
    await fc.next((x) => x.t === "shared");
    // (A helper before 0.3.0 says only codes.)
    await oc.req("set_shares", { session: "web", codes: [f.code] });
    await sleep(100);
    expect(shared(fc)).toEqual([]);
    expect(await rows<{ names: string }>(o, "SELECT names FROM shares")).toEqual([{ names: JSON.stringify({ [f.code]: name }) }]);
    for (const c of [oc, fc]) c.close();
  });

  it("the owner leaves peerlink: the entry goes from the other person's list", async () => {
    const { o, f, oc, fc } = await pair();
    await oc.req("set_shares", { session: "web", codes: [f.code], names: { [f.code]: sealed() } });
    await fc.next((x) => x.t === "shared");
    // (The connection ends with the account, before an answer can come.)
    await oc.req("unregister").catch(() => {});
    expect(await fc.next((x) => x.t === "shared")).toMatchObject({ code: o.code, session: "web", name: null });
    expect(await rows(f, "SELECT * FROM shared_to_me")).toEqual([]);
    fc.close();
  });
});
