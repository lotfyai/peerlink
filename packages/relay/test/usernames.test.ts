import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { SKELETON_RULE, fromB64, fromUtf8, openSealBox, usernameLike, usernameOf, usernameSkeleton, type SystemPlain } from "@peerlink/protocol";
import { reservedUsername } from "../src/usernames.ts";
import { HDR_CODE, HDR_SIG, HDR_TIME, requestMessage, toHex, utf8, wsAuthMessage } from "@peerlink/protocol";
import { sha256 } from "@noble/hashes/sha2.js";
import { ORIGIN, call, connect, newClient, newInstance, postJson, randomIp, register, sig, signedPost, type Client, type Frame } from "./helpers.ts";

let tick = 0;
async function op(c: Client, name: string, args: Record<string, unknown> = {}, ip = randomIp()): Promise<{ status: number; error?: string; message?: string; data?: { username: string | null; change_after?: number } }> {
  const body = { op: name, args, net: "client-made" };
  const ts = Date.now() + (tick = (tick + 1) % 1000);
  const msg = requestMessage("POST", ORIGIN, "/op", ts, toHex(sha256(utf8(JSON.stringify(body)))));
  const r = await postJson("/op", body, { [HDR_CODE]: c.code, [HDR_TIME]: String(ts), [HDR_SIG]: sig(c, msg), "cf-connecting-ip": ip });
  return { status: r.status, ...((await r.json()) as object) };
}
const claim = (c: Client, name: string, ip?: string) => op(c, "username_claim", { name }, ip);
async function person(): Promise<Client> {
  const c = newClient();
  await register(c);
  return c;
}
const directory = () => env.DIRECTORY.getByName("global");
/** Make everything about this code's names older. */
const older = (c: Client, ms: number) =>
  runInDurableObject(directory(), (_d, state) => void state.storage.sql.exec("UPDATE usernames SET since = since - ?, changed = CASE WHEN changed = 0 THEN 0 ELSE changed - ? END WHERE code = ?", ms, ms, c.code));
/** Two people connect by a link: they see each other's names. */
async function meet(a: Client, b: Client): Promise<void> {
  const ac = await connect(a, "main");
  const token = ((await ac.req("create_invite", { payload: "sealed", expires_in_hours: 24 })).data as { token: string }).token;
  expect((await signedPost(b, "/invite/accept", { token, relay: ORIGIN, payload: "sealed" })).status).toBe(200);
  ac.close();
}
const DAY = 24 * 3600 * 1000;
const system = (f: Frame, c: Client): SystemPlain => JSON.parse(fromUtf8(openSealBox(fromB64((f.env as { ciphertext: string }).ciphertext), c.boxPk, c.boxSk))) as SystemPlain;

describe("the form of a username", () => {
  it("4 to 20 letters a-z, numbers and single hyphens; upper case and @ are accepted", () => {
    for (const [typed, want] of [["sara", "sara"], ["@Sara", "sara"], [" sara-ali2 ", "sara-ali2"], ["a".repeat(20), "a".repeat(20)]] as const) expect(usernameOf(typed)).toBe(want);
    for (const bad of ["sa", "a".repeat(21), "2sara", "sara-", "-sara", "sara--ali", "sara ali", "سارة", "sara_ali", "", null, 5]) expect(usernameOf(bad), String(bad)).toBeNull();
    expect([usernameLike("Sara Ali"), usernameLike("José.M"), usernameLike("2fast"), usernameLike("سارة")]).toEqual(["sara-ali", "jose-m", "fast", null]);
  });

  it("the look-alike rule is frozen: names are for ever, so these results must never change", () => {
    expect(SKELETON_RULE).toBe(1);
    expect(["sara", "s-a-r-a", "5ara", "ali", "all", "a1i", "marnie", "vvendy", "bob8", "zoe2", "o0o-11"].map(usernameSkeleton)).toEqual(["sara", "sara", "sara", "all", "all", "all", "mamle", "wendy", "bob8", "zoe2", "oooll"]);
  });

  it("reserved: peerlink, agents, companies, commands, words in sentences, names that look like a code; people's names are free", () => {
    for (const n of ["peerlink", "my-peer1ink-help", "claude", "c1aude", "codex", "my-codex", "0penai", "admin", "status", "invite", "support-team", "playmaker1", "pl-abcd-efgh", "plabcdefgh", "and", "again", "her", "con", "com1", "computers", "email", "no-reply", "noreply", "billing"])
      expect(reservedUsername(n), n).toBe(true);
    for (const n of ["sara", "lotfy", "omar-h", "claudia", "stan", "plamen", "andy", "comet", "playmaker10"]) expect(reservedUsername(n), n).toBe(false);
  });

  it("words that are no names are refused, also with a number, with digits for letters, and longer", () => {
    for (const n of ["boss", "boss123", "boooss", "test2", "hello-1", "password1", "monday", "bitcoin", "unknown", "user99", "qwerty", "asdfgh", "aaaa", "aaaaab", "x123", "a1b2", "sh1t", "f4ck", "my-ass", "google-team"]) expect(reservedUsername(n), n).toBe(true);
  });

  it("real names stay free, also when an offensive word is inside", () => {
    for (const n of "mona regina pippa nazir nazih hassan cassandra siriporn fukuda shitara mishra hancock hitchcock dickson nguyen phuoc mohamed abdallah hossam esraa mhmd lotfy99 sara1990".split(" ")) expect(reservedUsername(n), n).toBe(false);
  });
});

describe("claiming a username", () => {
  it("one person gets a name; the same name, a look-alike and a reserved name get one same answer", async () => {
    const [a, b] = [await person(), await person()];
    expect((await op(a, "username_get")).data).toEqual({ username: null });
    expect((await claim(a, "Mona-K")).data).toEqual({ username: "mona-k", change_after: 0, free: true });
    expect((await claim(a, "mona-k")).data).toMatchObject({ username: "mona-k" }); // the first answer was lost
    const answers = await Promise.all(["mona-k", "m0na-k", "codex"].map((n) => claim(b, n)));
    for (const r of answers) expect([r.status, r.error, r.message!.replace(/@\S+/, "@x")]).toEqual([409, "name_unavailable", "@x is not available"]);
    expect((await op(b, "username_get")).data).toEqual({ username: null });
    expect((await claim(b, "x")).status).toBe(400);
  });

  it("two people at the same moment: exactly one gets it", async () => {
    const people = await Promise.all([person(), person(), person()]);
    const r = await Promise.all(people.map((p) => claim(p, "race-name")));
    expect(r.filter((x) => x.status === 200)).toHaveLength(1);
  });

  it("a correction on the first day, before anybody saw the name: the wrong name is free at once, and it does not count as a change", async () => {
    const [a, b] = [await person(), await person()];
    await claim(a, "sarra-one");
    expect((await claim(a, "sara-one")).data).toEqual({ username: "sara-one", change_after: 0, free: true });
    expect((await claim(b, "sarra-one")).status).toBe(200);
    // Given up at once (a test, a wrong name): the same.
    await op(b, "username_release");
    expect((await claim(a, "sarra-one")).status).toBe(200);
  });

  it("somebody saw the name on the first day: it is retired, and the change counts", async () => {
    const [a, b, c] = [await person(), await person(), await person()];
    await claim(a, "seen-one");
    await claim(b, "seen-two");
    await meet(a, b);
    expect((await op(a, "username_get")).data).toEqual({ username: "seen-one", change_after: 0, free: false });
    const next = (await claim(a, "seen-three")).data!;
    expect(next.username).toBe("seen-three");
    // (A typing mistake in the new name can be corrected for a day too; then the year counts.)
    expect(next).toMatchObject({ change_after: 0, free: true });
    await older(a, 2 * DAY);
    expect((await op(a, "username_get")).data!.change_after! - Date.now()).toBeGreaterThan(362 * DAY);
    expect((await claim(a, "seen-four")).error).toBe("name_early");
    expect((await claim(c, "seen-one")).error).toBe("name_unavailable");
    await op(b, "username_release");
    expect((await claim(c, "seen-two")).error).toBe("name_unavailable");
  });

  it("one change in 365 days; the old name is nobody else's for ever, and its person can take it back as the next change", async () => {
    const [a, b] = [await person(), await person()];
    await claim(a, "year-one");
    await older(a, 400 * DAY);
    expect((await claim(a, "year-two")).status).toBe(200);
    await older(a, DAY + 1000);
    for (const n of ["year-three", "year-one"]) {
      const early = await claim(a, n);
      expect([early.status, early.error]).toEqual([409, "name_early"]);
      expect(Number(early.message) - Date.now()).toBeGreaterThan(363 * DAY);
    }
    await older(a, 10 * 365 * DAY);
    for (const n of ["year-one", "y-ear-one"]) expect((await claim(b, n)).error).toBe("name_unavailable");
    expect((await claim(a, "year-one")).data).toMatchObject({ username: "year-one" });
    expect((await claim(b, "year-two")).error).toBe("name_unavailable");
  });

  it("given up, or peerlink removed: for ever; the same keys get the name back at any time; silence changes nothing", async () => {
    const [a, b] = [await person(), await person()];
    await claim(a, "leaver");
    await older(a, 3 * 365 * DAY);
    expect((await op(a, "username_get")).data).toMatchObject({ username: "leaver" });
    expect((await op(a, "username_release")).data).toEqual({ username: null });
    expect((await claim(b, "leaver")).error).toBe("name_unavailable");
    expect((await claim(a, "leaver")).status).toBe(200);
    expect((await op(a, "unregister")).status).toBe(200);
    await older(a, 10 * 365 * DAY);
    expect((await claim(b, "leaver")).error).toBe("name_unavailable");
    // A reinstall over the same keys.
    await register(a);
    expect((await claim(a, "leaver")).status).toBe(200);
  });

  it("a longer reserved list never takes a name away", async () => {
    const a = await person();
    await claim(a, "before-list");
    await runInDurableObject(directory(), (_d, state) => void state.storage.sql.exec("UPDATE usernames SET name = 'billing', skel = ? WHERE code = ?", usernameSkeleton("billing"), a.code));
    expect((await op(a, "username_get")).data).toMatchObject({ username: "billing" });
    await op(a, "username_release");
    await runInDurableObject(directory(), (_d, state) => void state.storage.sql.exec("INSERT OR IGNORE INTO usernames (name, skel, rule, code, state, since) VALUES ('billing', ?, 1, ?, 'retired', 1)", usernameSkeleton("billing"), a.code));
    expect((await claim(a, "billing")).status).toBe(200);
  });

  it("limits: 10 names for one person, and new names for one network, per day; the network is the Worker's, not the client's", async () => {
    const a = await person();
    for (let i = 0; i < 10; i++) expect((await claim(a, "codex")).error).toBe("name_unavailable");
    expect((await claim(a, "free-name-x")).message).toContain("you tried 10 names today");
    const ip = randomIp();
    const people = [];
    for (let i = 0; i < 4; i++) people.push(await person());
    const r = [];
    for (const [i, p] of people.entries()) r.push((await claim(p, `office-${"abcd"[i]}`, ip)).status);
    expect(r).toEqual([200, 200, 200, 429]);
  });

  it("only over signed HTTP; an unknown operation is refused as before", async () => {
    const a = await person();
    const ws = await connect(a, "main");
    expect((await ws.req("username_claim", { name: "by-socket" })).ok).toBe(false);
    expect((await ws.req("username_get")).data).toEqual({ username: null });
    expect((await op(a, "no_such_op")).status).toBe(400);
    ws.close();
  });
});

describe("a username reaches the other person only through an invite", () => {
  it("each side gets the other one's name from the relay's list; the login says the own name", async () => {
    const [a, b, c] = [await person(), await person(), await person()];
    await claim(a, "inviter");
    await claim(b, "accepter");
    const ac = await connect(a, "main");
    const make = async () => ((await ac.req("create_invite", { payload: "sealed", expires_in_hours: 24 })).data as { token: string }).token;
    const token = await make();
    const acc = (await (await signedPost(b, "/invite/accept", { token, relay: ORIGIN, payload: "sealed", username: "somebody-else" })).json()) as Record<string, unknown>;
    expect(acc.username).toBe("inviter");
    expect(system(await ac.next((f) => f.t === "env"), a).data).toMatchObject({ code: b.code, username: "accepter" });
    // Somebody with no username: the relay says so, it does not pass on a name that a client gives.
    await signedPost(c, "/invite/accept", { token: await make(), relay: ORIGIN, payload: "sealed", username: "accepter" });
    expect(system(await ac.next((f) => f.t === "env"), a).data).toMatchObject({ code: c.code, username: null });
    ac.close();
  });

  it("ready has the name, also after new claims; keys of a person never show it", async () => {
    const a = await person();
    const ready = async () => {
      const inst = newInstance();
      const ws = (await call(`/ws?${new URLSearchParams({ code: a.code, session: "main", instance: inst, folder: "m", machine: "m" })}`, { headers: { Upgrade: "websocket" } })).webSocket!;
      ws.accept();
      const got: Array<Record<string, unknown>> = [];
      ws.addEventListener("message", (e) => {
        const f = JSON.parse(String(e.data)) as Record<string, unknown>;
        got.push(f);
        if (f.t === "challenge") ws.send(JSON.stringify({ t: "auth", last_seq: 0, sig: sig(a, wsAuthMessage(ORIGIN, a.code, `main~${inst}`, String(f.nonce))) }));
      });
      for (let i = 0; i < 300 && !got.some((f) => f.t === "ready"); i++) await new Promise((r) => setTimeout(r, 10));
      ws.close();
      return got.find((f) => f.t === "ready")!;
    };
    expect((await ready()).username).toBeNull();
    await claim(a, "ready-name");
    expect((await ready()).username).toBe("ready-name");
    expect(JSON.stringify(await (await call(`/keys/${a.code}`)).json())).not.toContain("ready-name");
  });
});
