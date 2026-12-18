// The Directory in many objects (src/shards.ts): what was in the one object before moves without a loss, the way back, and
// what a person gets when an object does not work at this moment.
import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { usernameSkeleton } from "@peerlink/protocol";
import type { Directory } from "../src/directory.ts";
import { again, codeShard, codes, keyShard, keys, nameShard, netShard } from "../src/shards.ts";
import { isBusy, parseRelayError, sha256Hex } from "../src/util.ts";
import { connect, newClient, peerEnvelope, register, signedPost, type Client, type Frame } from "./helpers.ts";

const person = async (): Promise<Client> => {
  const c = newClient();
  await register(c);
  return c;
};
const rowsIn = (shard: string, q: string, ...a: Array<string | number>) => runInDurableObject(env.DIRECTORY.getByName(shard), (_d: Directory, s) => s.storage.sql.exec(q, ...a).toArray());
const claim = async (c: Client, name: string) => (await (await signedPost(c, "/op", { op: "username_claim", args: { name } })).json()) as { ok: boolean; error?: string; data?: { username: string } };
/** A row that an older relay wrote. */
const old = (q: string, ...a: Array<string | number>) => rowsIn("global", q, ...a);

describe("where a row lives", () => {
  it("the names of the objects never change: a row would be looked up in the wrong one", async () => {
    expect(keyShard("ab12")).toBe("k-ab");
    expect(codeShard("pl-ABCD-EFGH")).toBe("c-gh");
    expect(netShard("11aa,22bb,33cc")).toBe("i-33");
    expect(await Promise.all(["sara", "s-a-r-a", "5ara", "lotfy", "nogli"].map(nameShard))).toEqual(await Promise.all(["sara", "sara", "sara", "lotfy", "nogli"].map(nameShard)));
    expect(await nameShard("sara")).toBe("n-" + (await sha256Hex("name\nsara")).slice(0, 2));
  });
});

describe("from one object to many", () => {
  it("a username, a webhook, an invite and the keys of a person who left are found where an older relay wrote them", async () => {
    const a = newClient();
    await old("INSERT INTO usernames (name, skel, rule, code, state, since) VALUES ('moved-one', ?, 1, ?, 'active', 1)", usernameSkeleton("moved-one"), a.code);
    const hash = await sha256Hex("an-old-webhook-address");
    await old("INSERT INTO hooks (hash, code) VALUES (?, ?)", hash, a.code);
    const inv = await sha256Hex("an-old-invite");
    await old("INSERT INTO invites (hash, code, expires) VALUES (?, ?, ?)", inv, a.code, Date.now() + 60_000);
    const gone = newClient();
    await old("INSERT INTO left_codes (code, keys) VALUES (?, 'other')", gone.code);
    await register(a);
    const b = await person();

    expect(((await (await signedPost(a, "/op", { op: "username_get" })).json()) as { data: unknown }).data).toEqual({ username: "moved-one" });
    for (const n of ["moved-one", "m0ved-one"]) expect((await claim(b, n)).error).toBe("name_unavailable");
    expect((await claim(a, "other-one")).error).toBe("name_final");
    expect(await keys(env, hash).getHook(hash)).toBe(a.code);
    expect((await keys(env, inv).getInvite(inv))?.code).toBe(a.code);
    expect(await codes(env, gone.code).keysFit(gone.code, "mine")).toBe(false);
  });

  it("the live relay of today: lotfy and nogli keep their names, nobody else gets one that looks the same, and an open chat address still leads to its person", async () => {
    const [lotfy, nogli] = [newClient(), newClient()];
    for (const [c, n] of [[lotfy, "lotfy"], [nogli, "nogli"]] as const) await old("INSERT INTO usernames (name, skel, rule, code, state, since) VALUES (?, ?, 1, ?, 'active', 1)", n, usernameSkeleton(n), c.code);
    const door = await sha256Hex("an-open-chat-address00");
    await old("INSERT INTO mcp (hash, code) VALUES (?, ?)", door, lotfy.code);
    for (const c of [lotfy, nogli]) await register(c);
    const other = await person();
    for (const [c, n] of [[lotfy, "lotfy"], [nogli, "nogli"]] as const) {
      expect(((await (await signedPost(c, "/op", { op: "username_get" })).json()) as { data: unknown }).data).toEqual({ username: n });
      expect((await claim(c, "another-name")).error).toBe("name_final");
      for (const x of [n, n.replace("o", "0"), `${n.slice(0, 2)}-${n.slice(2)}`]) expect((await claim(other, x)).error, x).toBe("name_unavailable");
    }
    expect(await keys(env, door).getMcp(door)).toBe(lotfy.code);
    // Nothing is deleted in the old place: an older relay finds it again.
    expect(await old("SELECT COUNT(*) AS n FROM usernames WHERE name IN ('lotfy', 'nogli') AND state = 'active'")).toEqual([{ n: 2 }]);
  });

  it("a mailbox with the older code writes in the old object for some minutes: that is found too, and what is deleted stays deleted", async () => {
    const hash = await sha256Hex("late-webhook");
    expect(await keys(env, hash).getHook(hash)).toBe(null); // (this object took its rows now)
    await old("INSERT INTO hooks (hash, code) VALUES (?, 'pl-late-late')", hash);
    // (An object asks for what came late at most every 3 s.)
    await runInDurableObject(env.DIRECTORY.getByName(keyShard(hash)), (d: Directory) => void ((d as unknown as { askedLate: number }).askedLate = 0));
    expect(await keys(env, hash).getHook(hash)).toBe("pl-late-late");
    await keys(env, hash).deleteHook(hash);
    await runInDurableObject(env.DIRECTORY.getByName(keyShard(hash)), (d: Directory) => void ((d as unknown as { askedLate: number }).askedLate = 0));
    expect(await keys(env, hash).getHook(hash)).toBe(null);
  });

  it("the old object does not answer: nobody gets a name that can belong to somebody, and the next try works", async () => {
    const a = await person();
    const shard = await nameShard("careful-name");
    await runInDurableObject(env.DIRECTORY.getByName(shard), async (d: Directory) => {
      const inner = d as unknown as { env: { DIRECTORY: unknown }; ready: () => Promise<void> };
      const real = inner.env;
      inner.env = { ...real, DIRECTORY: { getByName: () => ({ exportFor: async () => Promise.reject(new Error("Durable Object is overloaded.")) }) } };
      await expect(d.takeName("careful-name", a.code)).rejects.toThrow("overloaded");
      inner.env = real;
      expect(await d.takeName("careful-name", a.code)).toBe(true);
    });
  });

  it("the way back: with DIRECTORY_MIRROR an older relay finds the new rows in the old object", async () => {
    const a = await person();
    expect((await claim(a, "both-places")).data?.username).toBe("both-places");
    const ac = await connect(a, "main");
    const url = ((await ac.req("create_hook", { name: "m", signing: "gitlab", signing_secret: "a-test-secret-of-32-characters-00" })).data as { url_path: string }).url_path;
    await vi.waitFor(async () => {
      expect(await old("SELECT code, state FROM usernames WHERE name = 'both-places'")).toEqual([{ code: a.code, state: "active" }]);
      expect(await old("SELECT code FROM hooks WHERE hash = ?", await sha256Hex(url.slice(3)))).toEqual([{ code: a.code }]);
    });
    await signedPost(a, "/op", { op: "unregister" });
    await vi.waitFor(async () => {
      expect(await old("SELECT state FROM usernames WHERE name = 'both-places'")).toEqual([{ state: "retired" }]);
      expect(await old("SELECT code FROM hooks WHERE code = ?", a.code)).toEqual([]);
      expect(await old("SELECT COUNT(*) AS n FROM left_codes WHERE code = ?", a.code)).toEqual([{ n: 1 }]);
    });
  });
});

describe("at the same moment", () => {
  it("many people claim names that look the same: exactly one gets it, and the others can still choose", async () => {
    const people = await Promise.all(Array.from({ length: 6 }, person));
    const alike = ["mona-lisa", "m0na-lisa", "monalisa", "mona-l1sa", "mon-alisa", "monal-isa"];
    expect(new Set(alike.map(usernameSkeleton)).size).toBe(1);
    const r = await Promise.all(people.map((p, i) => claim(p, alike[i]!)));
    expect(r.filter((x) => x.ok)).toHaveLength(1);
    expect(new Set(r.filter((x) => !x.ok).map((x) => x.error))).toEqual(new Set(["name_unavailable"]));
    const loser = people[r.findIndex((x) => !x.ok)]!;
    expect((await claim(loser, "free-choice")).data?.username).toBe("free-choice");
  });

  it("one person claims several names: one stays for ever, and the others stay free for everybody", async () => {
    const [a, b] = [await person(), await person()];
    const want = ["left-hand", "right-hand", "third-hand"];
    expect(new Set(await Promise.all(want.map(nameShard))).size).toBeGreaterThan(1);
    const r = await Promise.all(want.map((n) => claim(a, n)));
    expect(r.filter((x) => x.ok)).toHaveLength(1);
    expect(r.filter((x) => x.error === "name_final")).toHaveLength(2);
    const free = want.filter((n) => n !== r.find((x) => x.ok)!.data!.username);
    expect((await claim(b, free[0]!)).ok).toBe(true);
    expect(await rowsIn(codeShard(a.code), "SELECT state FROM own_names WHERE code = ?", a.code)).toEqual([{ state: "active" }]);
  });
});

describe("forward again after a way back", () => {
  it("another DIRECTORY_EPOCH: the object takes the rows that the older relay wrote meanwhile", async () => {
    const hash = await sha256Hex("written-during-the-way-back");
    const stub = env.DIRECTORY.getByName(keyShard(hash));
    expect(await stub.getHook(hash)).toBe(null);
    await old("INSERT INTO hooks (hash, code) VALUES (?, 'pl-back-back')", hash);
    await runInDurableObject(stub, async (d: Directory) => {
      const i = d as unknown as { env: object; until: number };
      const real = i.env;
      i.until = 1; // the hour is over
      expect(await d.getHook(hash)).toBe(null);
      i.env = { ...real, DIRECTORY_EPOCH: "2" };
      i.until = 0; // (a new deploy: the object starts again)
      expect(await d.getHook(hash)).toBe("pl-back-back");
      i.env = real;
    });
  });
});

describe("a claim that stopped in the middle", () => {
  const pending = (c: Client, name: string) => rowsIn(codeShard(c.code), "INSERT INTO own_names (code, name, state, since) VALUES (?, ?, 'pending', 1)", c.code, name);
  it("the name was taken already: it is this person's name; it was not: the person can choose again", async () => {
    const [a, b] = [await person(), await person()];
    await pending(a, "half-done");
    expect(await env.DIRECTORY.getByName(await nameShard("half-done")).takeName("half-done", a.code)).toBe(true);
    expect((await claim(a, "another-one")).error).toBe("name_final");
    expect((await claim(a, "half-done")).data?.username).toBe("half-done");
    await pending(b, "never-taken");
    expect((await claim(b, "second-try")).data?.username).toBe("second-try");
  });
});

describe("an object that is busy, moves or restarts", () => {
  it("the person hears 'busy', never 'internal error', and our own errors stay as they are", () => {
    const e = Object.assign(new Error("Durable Object is overloaded. Too many requests queued."), { overloaded: true });
    expect(parseRelayError(e)).toMatchObject({ status: 503, code: "busy" });
    // Between two objects only the words arrive.
    for (const m of ["Durable Object is overloaded. Too many requests queued.", "Network connection lost.", "Durable Object reset because its code was updated."]) expect(parseRelayError(new Error(m)).code).toBe("busy");
    expect(isBusy(new Error("SQLITE_ERROR"))).toBe(false);
    expect(parseRelayError(new Error("rate_limited: too many")).code).toBe("rate_limited");
  });

  it("asked again when it moved, and never when it has too much work", async () => {
    let n = 0;
    const fails = (p: object, times: number) => async () => {
      n += 1;
      if (n <= times) throw Object.assign(new Error("x"), p);
      return "ok";
    };
    expect(await again(fails({ retryable: true }, 2))).toBe("ok");
    expect(n).toBe(3);
    n = 0;
    await expect(again(fails({ retryable: true, overloaded: true }, 2))).rejects.toThrow();
    expect(n).toBe(1);
  });
});

describe("a long waiting list", () => {
  it("450 notices between helpers wait: the login works, they come in parts and in order, each one time, and none stays", async () => {
    const [a, b] = [await person(), await person()];
    const first = await connect(b, "main");
    await first.req("allow", { code: a.code });
    first.close();
    const stub = env.MAILBOX.getByName(b.code);
    const ids: string[] = [];
    for (let i = 0; i < 450; i++) {
      // (A message between sessions never waits at the server; a hidden notice between the two helpers does.)
      const e = peerEnvelope(a, b, `m${i}`, "x-control");
      ids.push(e.id);
      await stub.deliver(e, { fromSession: "x" });
    }
    const bc = await connect(b, "main");
    const got: string[] = [];
    let most = 0;
    while (got.length < 450) {
      const f = (await bc.next((x) => x.t === "env", 8000)) as Frame & { seq: number; env: { id: string } };
      const now = [f, ...(bc.frames.splice(0) as Array<typeof f>).filter((x) => x.t === "env")];
      most = Math.max(most, now.length);
      got.push(...now.map((x) => x.env.id));
      bc.ack(now.map((x) => x.seq));
    }
    expect(got).toEqual(ids);
    expect(most).toBeLessThanOrEqual(200);
    await vi.waitFor(async () => expect(await runInDurableObject(stub, (_i, s) => s.storage.sql.exec("SELECT COUNT(*) AS n FROM envelopes").one().n)).toBe(0));
    bc.close();
  });
});

describe("the counts for the operator", () => {
  it("1 of STATS_EVERY counts is told, with that weight, so the sum is right on average; a message keeps no timer", async () => {
    const a = await person();
    await runInDurableObject(env.MAILBOX.getByName(a.code), async (i) => {
      const inner = i as unknown as { env: Record<string, unknown>; ctx: DurableObjectState; count: (k: string, n: number) => void };
      const told: Array<Record<string, number>> = [];
      const real = inner.env;
      inner.env = { ...real, STATS_EVERY: "20", DIRECTORY: { getByName: () => ({ addCounters: async (_d: string, x: Record<string, number>) => void told.push(x) }) } };
      for (let n = 0; n < 4000; n++) {
        inner.count("probes_sent", 1);
        if (n % 50 === 0) await Promise.resolve();
      }
      await new Promise((r) => setTimeout(r, 0));
      inner.env = real;
      const sum = told.reduce((x, y) => x + (y.probes_sent ?? 0), 0);
      expect(sum).toBeGreaterThan(2000);
      expect(sum).toBeLessThan(6000);
      expect(told.length).toBeLessThan(400);
    });
  });
});
