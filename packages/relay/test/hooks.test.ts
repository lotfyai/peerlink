// Webhooks at the server: a request passes through to the open session, and nothing of it is stored. The server checks no
// signature and has no signing secret (the helper does that: packages/peerlink/test/hook-events.test.ts). Here: what is
// passed on, what each service hears when the session is closed, the limits, and what the tables hold.
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { HOOK_PART_BYTES, fromB64, fromUtf8, openSealBox, randomBytes, toHex, utf8, type HookAnswerFrame, type SystemPlain } from "@peerlink/protocol";
import { sha256 } from "@noble/hashes/sha2.js";
import type { Mailbox } from "../src/presence.ts";
import { RETRY_FOR_MS, answerMs, closedAnswer, helperAnswer, hookHeaders, noAnswer, SIGNING_KINDS } from "../src/hooks.ts";
import { call, connect, newClient, register, sleep, type Conn, type Frame } from "./helpers.ts";

const KINDS = SIGNING_KINDS;
type Kind = (typeof KINDS)[number];

async function owner(session = "ci"): Promise<{ c: ReturnType<typeof newClient>; conn: Conn }> {
  const c = newClient();
  await register(c);
  return { c, conn: await connect(c, session) };
}

async function createHook(conn: Conn, kind: Kind = "github", name = "gh", more: Record<string, unknown> = {}): Promise<string> {
  const r = await conn.req("create_hook", { name, signing: kind, ...more });
  if (!r.ok) throw new Error(JSON.stringify(r));
  return (r.data as { url_path: string }).url_path;
}

interface Passed {
  hook: string;
  headers: Record<string, string>;
  body: Uint8Array;
  file?: { name: string | null };
}

/** The session's helper, played: it takes the next request that the server passes on, and answers it. */
async function helper(conn: Conn, answer: Partial<HookAnswerFrame> | null = { r: "taken" }, timeoutMs = 5000): Promise<Passed> {
  const f = await conn.next((x) => x.t === "hook", timeoutMs);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < (f.parts as number); i++) {
    const p = await conn.next((x) => x.t === "hook_part" && x.n === f.n, timeoutMs);
    expect(p.i).toBe(i);
    parts.push(fromB64(p.d as string));
  }
  const body = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) (body.set(p, at), (at += p.length));
  expect(body.length).toBe(f.bytes);
  if (answer) conn.ws.send(JSON.stringify({ t: "hook_ok", n: f.n, ...answer }));
  return { hook: f.hook as string, headers: f.headers as Record<string, string>, body, ...(f.file ? { file: f.file as { name: string | null } } : {}) };
}

const post = (path: string, body: string | Uint8Array = "{}", headers: Record<string, string> = {}) => call(path, { method: "POST", body: body as string, headers });
/** Post, with the helper answering. Returns the service's answer and what the helper got. */
async function through(conn: Conn, path: string, body: string | Uint8Array = "{}", headers: Record<string, string> = {}, answer: Partial<HookAnswerFrame> = { r: "taken" }) {
  const [res, got] = await Promise.all([post(path, body, headers), helper(conn, answer)]);
  return { status: res.status, json: (await res.json()) as Record<string, unknown>, got };
}
const inside = <T>(code: string, f: (i: Mailbox, sql: SqlStorage) => T) => runInDurableObject(env.MAILBOX.getByName(code), (i: Mailbox, state: DurableObjectState) => f(i, state.storage.sql));
/** The connection ends (with a goodbye: a closed session; without: a lost one), and the server has seen it. */
async function hangUp(c: { code: string }, conn: Conn, bye = false): Promise<void> {
  if (bye) {
    conn.ws.send(JSON.stringify({ t: "bye" }));
    await sleep(30);
  }
  conn.close();
  for (let i = 0; i < 150; i++) {
    if ((await inside(c.code, (m) => (m as unknown as { sockets: () => unknown[] }).sockets().length)) === 0) return;
    await sleep(20);
  }
  throw new Error("the server did not see the end of the connection");
}
const isHook = (f: Frame) => f.t === "hook" || f.t === "hook_part" || (f.t === "env" && (f.env as { kind: string }).kind === "hook");

describe("a webhook request passes through", () => {
  it("an open session gets the request as it came: the headers, and every byte; the service hears the helper's answer", async () => {
    const { conn } = await owner();
    const path = await createHook(conn);
    const body = JSON.stringify({ action: "completed", text: "PASS-THROUGH-TEXT ü" });
    const r = await through(conn, path, body, { "content-type": "application/json", "x-github-event": "workflow_run", "x-github-delivery": "d-1", "x-hub-signature-256": `sha256=${"ab".repeat(32)}`, cookie: "a=b" });
    expect([r.status, r.json]).toEqual([200, { ok: true }]);
    expect(r.got.hook).toBe("gh");
    expect(fromUtf8(r.got.body)).toBe(body);
    expect(r.got.headers).toMatchObject({ "content-type": "application/json", "x-github-event": "workflow_run", "x-github-delivery": "d-1", "x-hub-signature-256": `sha256=${"ab".repeat(32)}` });
    // Nothing about the network path of the sender goes to the helper.
    for (const h of ["cf-connecting-ip", "cookie", "host", "content-length"]) expect(r.got.headers[h]).toBeUndefined();
    conn.close();
  });

  it("the server checks no signature: a false event reaches the helper, the helper says so, and the sender hears 401", async () => {
    const { conn } = await owner();
    const path = await createHook(conn);
    const r = await through(conn, path, "{}", { "x-hub-signature-256": "sha256=wrong" }, { r: "false", message: "bad signature" });
    expect([r.status, r.json]).toEqual([401, { ok: false, error: "unauthorized", message: "bad signature" }]);
    conn.close();
  });

  it("the helper's other answers: a repeat, an event that wakes nobody, a challenge, a refused file", async () => {
    const { conn } = await owner();
    const path = await createHook(conn, "slack", "sl");
    expect((await through(conn, path, "{}", {}, { r: "duplicate" })).json).toEqual({ ok: true, duplicate: true, message: "this event came before, so it was not delivered again" });
    expect((await through(conn, path, "{}", {}, { r: "ignored", message: "only finished checks and workflows are delivered" })).json).toEqual({ ok: true, ignored: true, message: "only finished checks and workflows are delivered" });
    expect((await through(conn, path, "{}", {}, { r: "challenge", challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" })).json).toEqual({ ok: true, challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" });
    const refused = await through(conn, path, "{}", {}, { r: "refused", message: "the file is empty. Nothing was delivered" });
    expect([refused.status, refused.json.message]).toEqual([400, "the file is empty. Nothing was delivered"]);
    // A challenge that is not one plain token, and an answer that the server does not know: no answer of the helper.
    const markup = await through(conn, path, "{}", {}, { r: "challenge", challenge: "<script>alert(1)</script>" });
    expect([markup.status, markup.json.error]).toEqual([503, "no_answer"]);
    // A sentence of the helper is plain and short in the sender's log.
    const long = await through(conn, path, "{}", {}, { r: "false", message: `line\nbreak ${"x".repeat(900)}` });
    expect(String(long.json.message)).toMatch(/^line break x+$/);
    expect(String(long.json.message).length).toBe(300);
    conn.close();
  });

  it("a body in several pieces arrives byte for byte (a file, 1.3 MB of random bytes)", async () => {
    const { conn } = await owner();
    const path = await createHook(conn, "hmac-sha256", "report");
    const bytes = randomBytes(HOOK_PART_BYTES * 2 + 300_001);
    const r = await through(conn, `${path}?file=report.bin`, bytes, { "x-timestamp": "1", "x-signature": "00" });
    expect(r.status).toBe(200);
    expect(r.got.file).toEqual({ name: "report.bin" });
    expect(r.got.body.length).toBe(bytes.length);
    expect(toHex(sha256(r.got.body))).toBe(toHex(sha256(bytes)));
    expect(r.got.body.every((b, i) => b === bytes[i])).toBe(true);
    conn.close();
  });

  it("one session open in two windows: the newest window gets the request", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn);
    await sleep(5);
    const second = await connect(c, "ci");
    const [res] = await Promise.all([post(path), helper(second)]);
    expect(res.status).toBe(200);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    for (const x of [conn, second]) x.close();
  });

  it("only the connection that got a request can answer it", async () => {
    const { c, conn } = await owner();
    const other = await connect(c, "other");
    const path = await createHook(conn, "slack", "sl");
    const waiting = post(path);
    const f = await conn.next((x) => x.t === "hook");
    other.ws.send(JSON.stringify({ t: "hook_ok", n: f.n, r: "taken" }));
    await sleep(50);
    conn.ws.send(JSON.stringify({ t: "hook_ok", n: f.n, r: "false", message: "bad signature" }));
    expect((await waiting).status).toBe(401);
    for (const x of [conn, other]) x.close();
  });
});

describe("nothing of a webhook event is stored", () => {
  it("after events for an open and for a closed session: no row with an event, no list of events, no secret and no address", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn, "github", "gh", { signing_secret: "a-secret-that-the-server-must-not-keep", secret_sealed: "x", instruction: "KEEP-NOTHING" });
    const body = JSON.stringify({ title: "STORED-NOWHERE-TITLE" });
    expect((await through(conn, path, body, { "x-github-delivery": "stored-nowhere-id", "x-hub-signature-256": "sha256=stored-nowhere-signature" })).status).toBe(200);
    await hangUp(c, conn, true);
    expect((await post(path, body, { "x-github-delivery": "stored-nowhere-id-2" })).status).toBe(503);
    const all = await inside(c.code, (_i, sql) => {
      const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((t) => t.name);
      let text = "";
      for (const t of tables.filter((n) => !/^(sqlite_|_cf_)/.test(n))) for (const row of sql.exec(`SELECT * FROM "${t}"`).toArray()) text += `${JSON.stringify(row)}\n`;
      return { tables, text, columns: sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('hooks')").toArray().map((x) => x.name), envelopes: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM envelopes").one().n };
    });
    expect(all.tables).not.toContain("hook_dedupe");
    expect(all.columns.sort()).toEqual(["created", "enabled", "hash", "last_event", "name", "prev_hash", "prev_until", "session", "signing"]);
    expect(all.envelopes).toBe(0);
    for (const word of ["STORED-NOWHERE", "stored-nowhere", "a-secret-that-the-server-must-not-keep", "KEEP-NOTHING", path.slice(3)]) expect(all.text.includes(word), word).toBe(false);
    // The session opens again: nothing waited for it.
    const again = await connect(c, "ci");
    await sleep(150);
    expect(again.frames.filter(isHook)).toHaveLength(0);
    again.close();
  });

  it("the list of webhooks has no address and no secret; the address is told one time, when it is made", async () => {
    const { conn } = await owner();
    const made = await conn.req("create_hook", { name: "gh", signing: "github" });
    expect(made.data).toMatchObject({ name: "gh", session: "ci", signing: "github", passes: true });
    expect((made.data as { url_path: string }).url_path).toMatch(/^\/h\/[A-Za-z0-9_-]{22}$/);
    const list = ((await conn.req("list_hooks")).data as { hooks: Array<Record<string, unknown>> }).hooks;
    expect(Object.keys(list[0]!).sort()).toEqual(["created", "enabled", "last_event", "name", "session", "signing"]);
    conn.close();
  });

  it("a webhook needs the kind of its service, and nothing else", async () => {
    const { conn } = await owner();
    for (const signing of ["none", "", undefined]) expect((await conn.req("create_hook", { name: "open", signing })).error).toBe("bad_request");
    for (const k of KINDS) expect((await conn.req("create_hook", { name: `k-${k}`, signing: k })).ok, k).toBe(true);
    conn.close();
  });

  it("a mailbox from before: the secrets, the sealed address and the list of events go, and the webhook still works", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn);
    await inside(c.code, (i, sql) => {
      // The tables as peerlink 0.2 made them, with one webhook and one remembered event.
      const row = sql.exec<{ hash: string }>("SELECT hash FROM hooks").one();
      sql.exec("DROP TABLE hooks");
      sql.exec(`CREATE TABLE hooks (
        name TEXT PRIMARY KEY, hash TEXT NOT NULL, prev_hash TEXT, prev_until INTEGER, session TEXT NOT NULL,
        signing TEXT NOT NULL, signing_secret TEXT, header TEXT, ts_header TEXT, instruction_sealed TEXT,
        allow_text INTEGER NOT NULL DEFAULT 0, extra_fields TEXT, secret_sealed TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, last_event INTEGER) WITHOUT ROWID`);
      sql.exec("INSERT INTO hooks (name, hash, session, signing, signing_secret, header, secret_sealed, extra_fields, created) VALUES ('gh', ?, 'ci', 'github', 'OLD-SIGNING-SECRET', 'X-Sig', 'OLD-SEALED-ADDRESS', '[\"a.b\"]', 1)", row.hash);
      sql.exec("CREATE TABLE hook_dedupe (k TEXT PRIMARY KEY, exp INTEGER NOT NULL) WITHOUT ROWID");
      sql.exec("INSERT INTO hook_dedupe (k, exp) VALUES ('gh:gh:OLD-DELIVERY', 9999999999999)");
      sql.exec("INSERT INTO meta (k, v) VALUES ('hook_refused:gh', '{\"refused_at\":1}')");
      (i as unknown as { migrate: () => void }).migrate();
      (i as unknown as { migrate: () => void }).migrate(); // a second start changes nothing
    });
    const after = await inside(c.code, (_i, sql) => ({
      tables: sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((t) => t.name),
      hooks: sql.exec("SELECT * FROM hooks").toArray(),
      meta: sql.exec<{ k: string }>("SELECT k FROM meta").toArray().map((m) => m.k),
    }));
    expect(after.tables).not.toContain("hook_dedupe");
    expect(after.meta.filter((k) => k.startsWith("hook_refused"))).toEqual([]);
    expect(Object.keys(after.hooks[0]!).sort()).toEqual(["created", "enabled", "hash", "last_event", "name", "prev_hash", "prev_until", "session", "signing"]);
    expect(JSON.stringify(after.hooks)).not.toMatch(/OLD-/);
    expect((await through(conn, path)).status).toBe(200);
    conn.close();
  });
});

describe("when the session of a webhook is closed", () => {
  /** A webhook of each kind for one session that said goodbye `agoMs` before. */
  async function closed(agoMs: number): Promise<Record<Kind, string>> {
    const { c, conn } = await owner();
    const paths = {} as Record<Kind, string>;
    for (const k of KINDS) paths[k] = await createHook(conn, k, `k-${k}`);
    await hangUp(c, conn, true);
    await inside(c.code, (_i, sql) => void sql.exec("UPDATE sessions SET last_seen = ?, since = ?", Date.now() - agoMs, Date.now() - agoMs));
    return paths;
  }
  const answers = async (paths: Record<Kind, string>) => {
    const out = {} as Record<Kind, { status: number; accepted: unknown; retry: string | null; message: string }>;
    for (const k of KINDS) {
      const r = await post(paths[k], '{"event":"CLOSED-EVENT"}');
      const j = (await r.json()) as { accepted?: boolean; message: string };
      out[k] = { status: r.status, accepted: j.accepted, retry: r.headers.get("retry-after"), message: j.message };
    }
    return out;
  };

  it("closed a moment ago: every service that sends again, or shows a failed event, hears 503; GitLab hears 200 with accepted false", async () => {
    const a = await answers(await closed(1000));
    for (const k of ["github", "stripe", "slack", "linear", "hmac-sha256", "github-actions"] as const) expect([k, a[k].status, a[k].retry], k).toEqual([k, 503, "300"]);
    expect([a.gitlab.status, a.gitlab.accepted]).toEqual([200, false]);
    expect(a.github.message).toBe('The session of this webhook is closed. Nothing was saved. GitHub does not send it again by itself: open the session, then press "Redeliver" on this delivery (possible for 3 days).');
    expect(a.stripe.message).toBe("The session of this webhook is closed. Nothing was saved. Stripe sends it again by itself (in live mode for up to 3 days).");
    expect(a.gitlab.message).toBe('The session of this webhook is closed. Nothing was saved, and this event is lost. To send it again: open the session, then select "Resend Request" for this event at GitLab (possible for 2 days).');
    expect(a["hmac-sha256"].message).toBe("The session of this webhook is closed. Nothing was saved. Send it again when the session is open.");
  });

  it("closed for 10 minutes: Slack and Linear hear 200 with accepted false too (their next tries would only count as failures)", async () => {
    const a = await answers(await closed(10 * 60_000));
    for (const k of ["slack", "linear", "gitlab"] as const) expect([k, a[k].status, a[k].accepted], k).toEqual([k, 200, false]);
    for (const k of ["github", "stripe", "hmac-sha256", "github-actions"] as const) expect([k, a[k].status], k).toEqual([k, 503]);
    expect(a.slack.message).toBe("The session of this webhook is closed. Nothing was saved, and this event is lost.");
  });

  it("closed for 25 hours: Stripe hears 200 with accepted false, so that errors never go on for days; GitHub and peerlink's own senders still hear 503", async () => {
    const a = await answers(await closed(25 * 3600_000));
    expect([a.stripe.status, a.stripe.accepted]).toEqual([200, false]);
    expect(a.stripe.message).toBe('The session of this webhook is closed. Nothing was saved, and this event is lost. To send it again: open the session, then press "Resend" for this event at Stripe (possible for 15 days).');
    for (const k of ["github", "hmac-sha256", "github-actions"] as const) expect([k, a[k].status], k).toEqual([k, 503]);
  });

  it("the table of the answers: for each service, how long 'try again' is said, and never a failure for GitLab", () => {
    expect(RETRY_FOR_MS).toEqual({ github: Infinity, "hmac-sha256": Infinity, "github-actions": Infinity, stripe: 24 * 3600_000, slack: 120_000, linear: 120_000, gitlab: 0 });
    // A session that was never open, or whose row is gone: as one that is closed for long.
    expect(closedAnswer("stripe", Infinity).status).toBe(200);
    expect(closedAnswer("github", Infinity).status).toBe(503);
    expect(noAnswer("gitlab")).toMatchObject({ status: 200, body: { ok: true, accepted: false } });
    expect(noAnswer("github")).toMatchObject({ status: 503, headers: { "retry-after": "60" }, body: { error: "no_answer" } });
    expect([answerMs("github", false), answerMs("slack", false), answerMs("linear", false), answerMs("hmac-sha256", true)]).toEqual([5000, 2500, 4000, 30_000]);
    expect(helperAnswer({ t: "hook_ok", n: "1", r: "nonsense" as "taken" })).toBeNull();
  });

  it("a helper that does not answer in time: the service hears 503 'not known', and nothing is kept for later", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn, "slack", "sl");
    await inside(c.code, (i) => void ((i as unknown as { limits: Record<string, number> }).limits = { ...(i as unknown as { limits: Record<string, number> }).limits, hookAnswerMs: 300 }));
    const [res] = await Promise.all([post(path), helper(conn, null)]);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: "no_answer", message: "The session of this webhook did not answer in time. It is not known if it has the event. If you send it again, it arrives one time." });
    expect(await inside(c.code, (_i, sql) => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM envelopes").one().n)).toBe(0);
    conn.close();
  });

  it("a short break of the connection, with no goodbye: the request waits a moment, and the helper that comes back gets it", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn, "gitlab", "gl");
    await hangUp(c, conn);
    const waiting = post(path, '{"object_kind":"pipeline"}');
    await sleep(100);
    const back = await connect(c, "ci");
    const [res, got] = await Promise.all([waiting, helper(back)]);
    expect([res.status, await res.json(), fromUtf8(got.body)]).toEqual([200, { ok: true }, '{"object_kind":"pipeline"}']);
    back.close();
  });

  it("the connection ends while a request is on its way: the service hears 503 at once", async () => {
    const { conn } = await owner();
    const path = await createHook(conn);
    const waiting = post(path);
    await conn.next((x) => x.t === "hook");
    const t0 = Date.now();
    conn.close();
    expect((await waiting).status).toBe(503);
    expect(Date.now() - t0).toBeLessThan(3000);
  });
});

describe("the limits stay at the server, before anything is passed on", () => {
  it("answers 405 to PUT, 404 to an unknown or cut URL, 413 to a body over 1 MB (the helper gets nothing of it); a slash at the end is fine", async () => {
    const { conn } = await owner();
    const path = await createHook(conn);
    expect((await call(path, { method: "PUT", body: "{}" })).status).toBe(405);
    expect((await post("/h/AAAAAAAAAAAAAAAAAAAAAA")).status).toBe(404);
    const cut = await post(path.slice(0, -3));
    expect(cut.status).toBe(404);
    expect(((await cut.json()) as { message: string }).message).toContain("this webhook URL is not complete");
    expect((await post(path, "x".repeat(1024 * 1024 + 10))).status).toBe(413);
    await sleep(50);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    expect((await through(conn, `${path}/`)).status).toBe(200);
    conn.close();
  });

  it("a file: only for peerlink's own senders, at most 12 MB here, and a number of files in a day; files that the session did not take have their own number, so a flood of false files ends too", async () => {
    const { c, conn } = await owner();
    const gh = await createHook(conn, "github", "gh");
    const own = await createHook(conn, "hmac-sha256", "report");
    const other = await createHook(conn, "hmac-sha256", "other");
    const no = await post(`${gh}?file=a.png`, "x");
    expect([no.status, ((await no.json()) as { error: string }).error]).toEqual([415, "no_files"]);
    expect((await post(`${own}?file=a.png`, new Uint8Array(12_000_000 + 64 * 1024 + 1))).status).toBe(413);
    await sleep(50);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    await inside(c.code, (i) => void ((i as unknown as { limits: Record<string, number> }).limits = { ...(i as unknown as { limits: Record<string, number> }).limits, outsideFilesPerDay: 1 }));
    expect((await through(conn, `${own}?file=a.png`, "x")).status).toBe(200);
    const over = await post(`${own}?file=b.png`, "y");
    expect([over.status, ((await over.json()) as { error: string }).error]).toEqual([429, "files_limit"]);
    // A file that the helper does not take (a false signature, a wrong kind) went to the person's computer too: it counts, apart.
    expect((await through(conn, `${other}?file=a.png`, "x", {}, { r: "false", message: "bad signature" })).status).toBe(401);
    expect((await post(`${other}?file=a.png`, "x")).status).toBe(429);
    await sleep(50);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    // An event with no file still passes.
    expect((await through(conn, own)).status).toBe(200);
    conn.close();
  });

  it("the data of events that goes to one person's computer in a day has an end, also when every event is false", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn);
    await inside(c.code, (i) => void ((i as unknown as { limits: Record<string, number> }).limits = { ...(i as unknown as { limits: Record<string, number> }).limits, hookBytesPerDay: 1000 }));
    expect((await through(conn, path, "x".repeat(600), {}, { r: "false", message: "bad signature" })).status).toBe(401);
    const over = await post(path, "x".repeat(600));
    expect([over.status, await over.json()]).toEqual([429, { ok: false, error: "rate_limited", message: "the webhooks of this person got too much data today. They work again at 00:00 UTC" }]);
    expect((await through(conn, path, "x".repeat(300))).status).toBe(200);
    await sleep(50);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    conn.close();
  });

  it("60 requests a minute for one webhook are passed on; more hear 429, and the helper gets none of them", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn);
    // The limit counts per clock minute: start early in one. (Then the limit of this test: an object that waits 10 seconds leaves memory, and its limits are the real ones again.)
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 10_000) await sleep(left + 100);
    await inside(c.code, (i) => void ((i as unknown as { limits: Record<string, number> }).limits = { ...(i as unknown as { limits: Record<string, number> }).limits, hookPerMinute: 5 }));
    const status: number[] = [];
    for (let i = 0; i < 5; i++) status.push((await through(conn, path, "{}", {}, { r: "false", message: "bad signature" })).status);
    const over = await post(path);
    expect([...status, over.status, over.headers.get("retry-after")]).toEqual([401, 401, 401, 401, 401, 429, "60"]);
    await sleep(50);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    conn.close();
  });

  it("false events never turn a webhook off; real events above the limit for 10 minutes do, and the owner hears it", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn);
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 15_000) await sleep(left + 100);
    await inside(c.code, (i) => void ((i as unknown as { limits: Record<string, number> }).limits = { ...(i as unknown as { limits: Record<string, number> }).limits, hookPerMinute: 3 }));
    type Rate = { hookRate: Map<string, { count: number; real: number; overSince: number | null }> };
    // Somebody who has the address and not the secret: a flood of false events, for "11 minutes".
    for (let i = 0; i < 3; i++) await through(conn, path, "{}", {}, { r: "false", message: "bad signature" });
    expect((await post(path)).status).toBe(429);
    await inside(c.code, (i) => void ((i as unknown as Rate).hookRate.get("gh")!.overSince = Date.now() - 11 * 60_000));
    expect((await post(path)).status).toBe(429);
    expect(await inside(c.code, (_i, sql) => sql.exec<{ enabled: number }>("SELECT enabled FROM hooks").one().enabled)).toBe(1);
    // The service itself sends too much: every passed event was real.
    await inside(c.code, (i) => void Object.assign((i as unknown as Rate).hookRate.get("gh")!, { count: 0, real: 0, overSince: null }));
    for (let i = 0; i < 3; i++) expect((await through(conn, path)).status).toBe(200);
    expect((await post(path)).status).toBe(429);
    await inside(c.code, (i) => void ((i as unknown as Rate).hookRate.get("gh")!.overSince = Date.now() - 11 * 60_000));
    expect((await post(path)).status).toBe(410);
    const notice = await conn.next((f) => f.t === "env" && (f.env as { kind: string }).kind === "system", 5000);
    expect((JSON.parse(fromUtf8(openSealBox(fromB64((notice.env as { ciphertext: string }).ciphertext), c.boxPk, c.boxSk))) as SystemPlain).event).toBe("hook_disabled");
    expect((await post(path)).status).toBe(410);
    // A new address turns it on again.
    const next = ((await conn.req("rotate_hook", { name: "gh" })).data as { url_path: string }).url_path;
    expect((await through(conn, next)).status).toBe(200);
    conn.close();
  });

  it("all webhooks of one person: a number for one day, stored, also when the session is closed", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn, "gitlab", "gl");
    await hangUp(c, conn);
    await inside(c.code, (i) => void ((i as unknown as { limits: Record<string, number> }).limits = { ...(i as unknown as { limits: Record<string, number> }).limits, hookEventsPerDay: 3 }));
    const status: number[] = [];
    for (let i = 0; i < 5; i++) status.push((await post(path, JSON.stringify({ i }))).status);
    expect(status).toEqual([200, 200, 200, 429, 429]);
    const saved = await inside(c.code, (_i, sql) => JSON.parse(sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'day'").one().v) as { n: { hooks: number } });
    expect(saved.n.hooks).toBe(3);
  });

  it("a URL that exists has its own request budget: a provider's shared address does not use it up for others", async () => {
    const { conn } = await owner();
    const path = await createHook(conn);
    const ip = "192.0.2.55";
    const get = async (p: string) => (await call(p, { headers: { "cf-connecting-ip": ip } })).status;
    expect(await get(path)).toBe(200); // known from now on
    let limited = false;
    for (let i = 0; i < 700 && !limited; i++) limited = (await get("/h/AAAAAAAAAAAAAAAAAAAAAA")) === 429;
    expect(limited).toBe(true);
    expect(await get(path)).toBe(200);
    conn.close();
  });
});

describe("the address of a webhook", () => {
  it("a provider can check the URL first: GET, HEAD, a challenge in the query; nothing reaches the session", async () => {
    const { conn } = await owner();
    const path = await createHook(conn);
    expect((await call(path)).status).toBe(200);
    expect((await call(path, { method: "HEAD" })).status).toBe(200);
    expect((await call("/h/AAAAAAAAAAAAAAAAAAAAAA")).status).toBe(404);
    const meta = await call(`${path}?hub.mode=subscribe&hub.challenge=1158201444`);
    expect(await meta.text()).toBe("1158201444");
    expect(meta.headers.get("content-type")).toContain("text/plain");
    // Only a plain token comes back, never markup.
    expect(await (await call(`${path}?challenge=${encodeURIComponent("<script>alert(1)</script>")}`)).text()).not.toContain("<script>");
    await sleep(100);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    conn.close();
  });

  it("rotate_hook: the new URL works, the old URL works for 24 hours, then stops; revoke stops all", async () => {
    const { c, conn } = await owner();
    const oldPath = await createHook(conn);
    const newPath = ((await conn.req("rotate_hook", { name: "gh" })).data as { url_path: string }).url_path;
    expect(newPath).not.toBe(oldPath);
    expect((await through(conn, newPath)).status).toBe(200);
    expect((await through(conn, oldPath)).status).toBe(200);
    await inside(c.code, (_i, sql) => void sql.exec("UPDATE hooks SET prev_until = ?", Date.now() - 1));
    expect((await post(oldPath)).status).toBe(404);
    await conn.req("revoke_hook", { name: "gh" });
    expect((await post(newPath)).status).toBe(404);
    conn.close();
  });

  it("move_hook: the same URL, for another session of the owner", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn);
    expect((await conn.req("move_hook", { name: "nope", session: "other" })).ok).toBe(false);
    expect((await conn.req("move_hook", { name: "gh", session: "x-control" })).ok).toBe(false);
    expect((await conn.req("move_hook", { name: "gh", session: "other" })).ok).toBe(true);
    expect(((await conn.req("list_hooks")).data as { hooks: Array<{ session: string }> }).hooks[0]!.session).toBe("other");
    const other = await connect(c, "other");
    const [res] = await Promise.all([post(path), helper(other)]);
    expect(res.status).toBe(200);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    for (const x of [conn, other]) x.close();
  });

  it("a hook that was turned off answers 410 and passes nothing on", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn);
    await inside(c.code, (_i, sql) => void sql.exec("UPDATE hooks SET enabled = 0"));
    expect((await post(path)).status).toBe(410);
    await sleep(50);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    conn.close();
  });
});

describe("what goes to the helper of a request's headers", () => {
  it("every header of the event, lower case and cut; none about the network path", () => {
    const req = new Request("https://relay.test/h/x", { method: "POST", headers: { "X-Hub-Signature-256": "sha256=aa", "Stripe-Signature": "t=1,v1=bb", "X-Gitlab-Token": "tok", Authorization: `Bearer ${"a".repeat(9000)}`, "X-Long": "b".repeat(3000), "CF-Connecting-IP": "203.0.113.9", "X-Forwarded-For": "203.0.113.9", "X-Real-IP": "203.0.113.9", Cookie: "s=1", "X-Peerlink-Pass": "p" } });
    const h = hookHeaders(req);
    expect(h).toMatchObject({ "x-hub-signature-256": "sha256=aa", "stripe-signature": "t=1,v1=bb", "x-gitlab-token": "tok" });
    expect(h.authorization!.length).toBe(8000);
    expect(h["x-long"]!.length).toBe(2000);
    expect(Object.keys(h).filter((k) => /^(cf-|x-forwarded|x-real-ip|cookie|x-peerlink)/.test(k))).toEqual([]);
    void utf8;
  });
});
