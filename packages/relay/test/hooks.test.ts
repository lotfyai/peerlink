// Webhooks at the server: a request passes through to the open session, and nothing of it is stored. The server checks no
// signature and has no signing secret (the helper does that: packages/peerlink/test/hook-events.test.ts). Here: what is
// passed on, what each service hears when the session is closed, the limits, and what the tables hold.
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { HOOK_PART_BYTES, fromB64, fromUtf8, openSealBox, randomBytes, toHex, utf8, type HookAnswerFrame, type SystemPlain } from "@peerlink/protocol";
import { sha256 } from "@noble/hashes/sha2.js";
import type { Mailbox } from "../src/presence.ts";
import { RETRY_FOR_MS, answerMs, backMs, closedAnswer, helperAnswer, hookHeaders, noAnswer, SIGNING_KINDS } from "../src/hooks.ts";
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

/** A request of a service. `ip`: the network it comes from (without one, each request comes from a new random network). */
const post = (path: string, body: string | Uint8Array = "{}", headers: Record<string, string> = {}, ip?: string) => call(path, { method: "POST", body: body as string, headers: { ...headers, ...(ip ? { "cf-connecting-ip": ip } : {}) } });
/** Post, with the helper answering. Returns the service's answer and what the helper got. */
async function through(conn: Conn, path: string, body: string | Uint8Array = "{}", headers: Record<string, string> = {}, answer: Partial<HookAnswerFrame> = { r: "taken" }, ip?: string) {
  const [res, got] = await Promise.all([post(path, body, headers, ip), helper(conn, answer)]);
  return { status: res.status, json: (await res.json()) as Record<string, unknown>, got };
}
/** GitHub's own network (api.github.com/meta "hooks"), with the id of the person's GitHub webhook. */
const GITHUB = "140.82.115.10";
const FROM_GITHUB = { "x-github-hook-id": "4242", "x-github-event": "workflow_run" };
const hooksOf = async (conn: Conn) => ((await conn.req("list_hooks")).data as { hooks: Array<Record<string, unknown>> }).hooks;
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
    expect(all.columns.sort()).toEqual(["any_network", "created", "enabled", "hash", "last_event", "name", "prev_hash", "prev_until", "session", "signing"]);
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
    expect(Object.keys(list[0]!).sort()).toEqual(["created", "enabled", "false_day", "last_event", "name", "refused_day", "session", "signing"]);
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
    expect(Object.keys(after.hooks[0]!).sort()).toEqual(["any_network", "created", "enabled", "hash", "last_event", "name", "prev_hash", "prev_until", "session", "signing"]);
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
    // (Sentry tries again after a 502, and never after a 503.)
    expect([a.sentry.status, a.sentry.accepted, a.sentry.message]).toEqual([502, undefined, "The session of this webhook is closed. Nothing was saved. Sentry sends it again by itself, 2 times in the next 10 minutes."]);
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
    // Sentry turns nothing off for an answer that comes in time: its list shows each event as failed.
    expect(a.sentry.status).toBe(502);
  });

  it("the table of the answers: for each service, how long 'try again' is said, and never a failure for GitLab", () => {
    expect(RETRY_FOR_MS).toEqual({ github: Infinity, "hmac-sha256": Infinity, "github-actions": Infinity, stripe: 24 * 3600_000, slack: 120_000, linear: 120_000, gitlab: 0, sentry: Infinity });
    // A session that was never open, or whose row is gone: as one that is closed for long.
    expect(closedAnswer("stripe", Infinity).status).toBe(200);
    expect(closedAnswer("github", Infinity).status).toBe(503);
    expect(noAnswer("gitlab")).toMatchObject({ status: 200, body: { ok: true, accepted: false } });
    expect(noAnswer("github")).toMatchObject({ status: 503, headers: { "retry-after": "60" }, body: { error: "no_answer" } });
    expect(noAnswer("sentry")).toMatchObject({ status: 502, headers: { "retry-after": "60" }, body: { error: "no_answer" } });
    // Sentry waits one second for the whole request: the wait for a helper that comes back and its answer stay under it.
    expect([answerMs("sentry", false), backMs("sentry")]).toEqual([750, 375]);
    expect([backMs("github"), backMs("slack"), backMs("github", 300)]).toEqual([2000, 2000, 150]);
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

  it("a file: only for peerlink's own senders, at most 12 MB here, and a number of files in a day; after many files with a wrong signature, files come only from a network whose events arrived today (events still pass)", async () => {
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
    // A file with a wrong signature went to the person's computer too: it counts, apart, against the files of strangers.
    const sender = "198.51.100.61";
    expect((await through(conn, `${other}?file=a.png`, "x", {}, { r: "taken" }, sender)).status).toBe(200);
    await inside(c.code, (_i, sql) => void sql.exec("DELETE FROM counters WHERE k LIKE 'outside:%'"));
    expect((await through(conn, `${other}?file=a.png`, "x", {}, { r: "false", message: "bad signature" })).status).toBe(401);
    const stranger = await post(`${other}?file=a.png`, "x");
    expect([stranger.status, ((await stranger.json()) as { message: string }).message]).toEqual([429, expect.stringContaining("files come only from a network whose events arrived today")]);
    await sleep(50);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    // The real sender's network still sends files, and an event with no file passes from anywhere.
    expect((await through(conn, `${other}?file=c.png`, "z", {}, { r: "taken" }, sender)).status).toBe(200);
    expect((await through(conn, own)).status).toBe(200);
    conn.close();
  });

  it("the data of events that goes to one person's computer in a day has an end; false events do not count in it", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn, "hmac-sha256", "deploy");
    await inside(c.code, (i) => void ((i as unknown as { limits: Record<string, number> }).limits = { ...(i as unknown as { limits: Record<string, number> }).limits, hookBytesPerDay: 1000 }));
    for (let i = 0; i < 3; i++) expect((await through(conn, path, "x".repeat(600), {}, { r: "false", message: "bad signature" })).status).toBe(401);
    const script = "203.0.113.40";
    expect((await through(conn, path, "x".repeat(600), {}, { r: "taken" }, script)).status).toBe(200);
    const over = await post(path, "x".repeat(600), {}, script);
    expect([over.status, await over.json()]).toEqual([429, { ok: false, error: "rate_limited", message: "the webhooks of this person got too much data today. They work again at 00:00 UTC. Nothing was delivered." }]);
    expect((await through(conn, path, "x".repeat(300), {}, { r: "taken" }, script)).status).toBe(200);
    await sleep(50);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    conn.close();
  });

  it("60 requests a minute from one network to one webhook are passed on; more hear the limit's answer, and the helper gets none of them; another network goes on", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn);
    // The limit counts per clock minute: start early in one. (Then the limit of this test: an object that waits 10 seconds leaves memory, and its limits are the real ones again.)
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 10_000) await sleep(left + 100);
    await inside(c.code, (i) => void ((i as unknown as { limits: Record<string, number> }).limits = { ...(i as unknown as { limits: Record<string, number> }).limits, hookPerMinute: 5 }));
    const service = "198.51.100.71";
    const status: number[] = [];
    for (let i = 0; i < 5; i++) status.push((await through(conn, path, "{}", {}, { r: "taken" }, service)).status);
    const over = await post(path, "{}", {}, service);
    expect([...status, over.status]).toEqual([200, 200, 200, 200, 200, 429]);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    await sleep(50);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    // GitLab would count the 429 as a failure: it hears 200 with "accepted": false.
    const gl = await createHook(conn, "gitlab", "gl", { any_network: true });
    for (let i = 0; i < 5; i++) await through(conn, gl, "{}", {}, { r: "taken" }, service);
    const glOver = await post(gl, "{}", {}, service);
    expect([glOver.status, ((await glOver.json()) as { accepted: boolean }).accepted]).toEqual([200, false]);
    expect((await through(conn, path, "{}", {}, { r: "taken" }, "198.51.100.72")).status).toBe(200);
    conn.close();
  });

  it("S8: a webhook turned off while its session is closed: nothing waits in envelopes; the session hears it at its next login, one time", async () => {
    const { c, conn } = await owner("ci");
    const path = await createHook(conn);
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 15_000) await sleep(left + 100);
    await inside(c.code, (i) => void ((i as unknown as { limits: Record<string, number> }).limits = { ...(i as unknown as { limits: Record<string, number> }).limits, hookPerMinute: 3 }));
    type Rate = { hookRate: Map<string, { real: number; refused: boolean; overSince: number | null }> };
    for (let i = 0; i < 3; i++) expect((await through(conn, path, "{}", FROM_GITHUB, { r: "taken" }, GITHUB)).status).toBe(200);
    conn.close();
    await sleep(100);
    // (The session is closed now; the service goes on sending, as GitHub does.)
    expect((await post(path, "{}", FROM_GITHUB, GITHUB)).status).not.toBe(200);
    await inside(c.code, (i) => void Object.assign((i as unknown as Rate).hookRate.get("gh")!, { real: 3, overSince: Date.now() - 11 * 60_000 }));
    expect((await post(path, "{}", FROM_GITHUB, GITHUB)).status).toBe(410);
    expect(await inside(c.code, (_i, sql) => [sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM envelopes").one().n, sql.exec<{ enabled: number }>("SELECT enabled FROM hooks").one().enabled])).toEqual([0, -1]);
    const again = await connect(c, "ci");
    const notice = await again.next((f) => f.t === "env" && (f.env as { kind: string }).kind === "system", 5000);
    expect((JSON.parse(fromUtf8(openSealBox(fromB64((notice.env as { ciphertext: string }).ciphertext), c.boxPk, c.boxSk))) as SystemPlain).event).toBe("hook_disabled");
    expect(await inside(c.code, (_i, sql) => [sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM envelopes").one().n, sql.exec<{ enabled: number }>("SELECT enabled FROM hooks").one().enabled])).toEqual([0, 0]);
    again.close();
    const third = await connect(c, "ci");
    await sleep(300);
    expect(third.frames.filter((f) => f.t === "env")).toEqual([]);
    third.close();
  });

  it("false events never turn a webhook off; real events at the limit for 10 minutes do, and the owner hears it", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn);
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 15_000) await sleep(left + 100);
    await inside(c.code, (i) => void ((i as unknown as { limits: Record<string, number> }).limits = { ...(i as unknown as { limits: Record<string, number> }).limits, hookPerMinute: 3 }));
    type Rate = { hookRate: Map<string, { real: number; refused: boolean; overSince: number | null }> };
    // Somebody who has the address and not the secret, from one network: one false event, then that network is paused.
    const eve = "198.51.100.81";
    await through(conn, path, "{}", {}, { r: "false", message: "bad signature" }, eve);
    // (A GitHub webhook takes only GitHub's networks now: 403. Elsewhere the network would be paused: 429.)
    for (let i = 0; i < 5; i++) expect((await post(path, "{}", {}, eve)).status).toBe(403);
    await inside(c.code, (i) => void ((i as unknown as Rate).hookRate.get("gh")!.overSince = Date.now() - 11 * 60_000));
    expect((await post(path, "{}", {}, eve)).status).toBe(403);
    expect(await inside(c.code, (_i, sql) => sql.exec<{ enabled: number }>("SELECT enabled FROM hooks").one().enabled)).toBe(1);
    // The service itself sends too much: every passed event was real.
    await inside(c.code, (i) => void Object.assign((i as unknown as Rate).hookRate.get("gh")!, { real: 0, refused: false, overSince: null }));
    for (let i = 0; i < 3; i++) expect((await through(conn, path, "{}", FROM_GITHUB, { r: "taken" }, GITHUB)).status).toBe(200);
    expect((await post(path, "{}", FROM_GITHUB, GITHUB)).status).toBe(429);
    await inside(c.code, (i) => void ((i as unknown as Rate).hookRate.get("gh")!.overSince = Date.now() - 11 * 60_000));
    expect((await post(path, "{}", FROM_GITHUB, GITHUB)).status).toBe(410);
    const notice = await conn.next((f) => f.t === "env" && (f.env as { kind: string }).kind === "system", 5000);
    expect((JSON.parse(fromUtf8(openSealBox(fromB64((notice.env as { ciphertext: string }).ciphertext), c.boxPk, c.boxSk))) as SystemPlain).event).toBe("hook_disabled");
    expect((await post(path, "{}", FROM_GITHUB, GITHUB)).status).toBe(410);
    // A new address turns it on again.
    const next = ((await conn.req("rotate_hook", { name: "gh" })).data as { url_path: string }).url_path;
    expect((await through(conn, next, "{}", FROM_GITHUB, { r: "taken" }, GITHUB)).status).toBe(200);
    conn.close();
  });

  it("all webhooks of one person: a number of real events for one day, stored; false events do not count in it", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn, "gitlab", "gl", { any_network: true });
    await inside(c.code, (i) => void ((i as unknown as { limits: Record<string, number> }).limits = { ...(i as unknown as { limits: Record<string, number> }).limits, hookEventsPerDay: 3 }));
    for (let i = 0; i < 4; i++) expect((await through(conn, path, JSON.stringify({ i }), {}, { r: "false", message: "bad signature" })).status).toBe(401);
    const real: number[] = [];
    for (let i = 0; i < 3; i++) real.push((await through(conn, path, JSON.stringify({ i }))).status);
    // The day is full: GitLab hears 200 with "accepted": false, never a failure that turns the webhook off.
    const over = await post(path, "{}");
    expect([...real, over.status, ((await over.json()) as { accepted: boolean }).accepted]).toEqual([200, 200, 200, 200, false]);
    expect(await inside(c.code, (i) => (i as unknown as { today(): { n: { hooks?: number } } }).today().n.hooks)).toBe(3);
    conn.close();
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

describe("a stranger who has the address of a webhook (the audit's attacks WH-44, WH-45)", () => {
  it("61 false requests in one minute from one network, then the real event in the same minute: the real event arrives; the helper checked only the first false one", async () => {
    const { conn } = await owner();
    // The address of the GitHub Actions step is in the workflow file: anybody who reads the repository has it.
    const path = await createHook(conn, "github-actions", "ci");
    const eve = "198.51.100.90";
    const first = await through(conn, path, "{}", { "content-type": "application/vnd.peerlink.sealed" }, { r: "false", message: "missing GitHub Actions token" }, eve);
    expect(first.status).toBe(401);
    const rest: number[] = [];
    for (let i = 0; i < 60; i++) rest.push((await post(path, "{}", { "content-type": "application/vnd.peerlink.sealed" }, eve)).status);
    expect(new Set(rest)).toEqual(new Set([429]));
    await sleep(50);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    // The real event of the person's own run, from another network (a GitHub runner), in the same minute.
    const real = await through(conn, path, "SEALED-RUN", { "content-type": "application/vnd.peerlink.sealed" }, { r: "taken" }, "203.0.113.17");
    expect([real.status, real.json, fromUtf8(real.got.body)]).toEqual([200, { ok: true }, "SEALED-RUN"]);
    conn.close();
  });

  it("false requests from many networks to ONE webhook never use up the person's day: real events to another webhook and to another session still arrive, also after the day's number of events", async () => {
    const { c, conn } = await owner("shop");
    const api = await connect(c, "api");
    const ci = await createHook(conn, "hmac-sha256", "ci");
    const gh = await createHook(conn, "github", "gh");
    const deploy = await createHook(api, "hmac-sha256", "deploy", { session: "api" });
    // The audit lowered the day's numbers to see the effect in seconds: 40 events of the person.
    await inside(c.code, (i) => void ((i as unknown as { limits: Record<string, number> }).limits = { ...(i as unknown as { limits: Record<string, number> }).limits, hookEventsPerDay: 40 }));
    for (let i = 0; i < 45; i++) expect((await through(conn, ci, JSON.stringify({ n: 1000 + i }), {}, { r: "false", message: "bad signature" })).status).toBe(401);
    expect((await through(conn, gh, '{"run":"failed"}', FROM_GITHUB, { r: "taken" }, GITHUB)).status).toBe(200);
    expect((await through(api, deploy, '{"n":3}', {}, { r: "taken" }, "203.0.113.30")).status).toBe(200);
    for (let i = 0; i < 20; i++) await through(conn, ci, "{}", {}, { r: "false", message: "bad signature" });
    expect((await through(conn, gh, '{"run":"failed again"}', FROM_GITHUB, { r: "taken" }, GITHUB)).status).toBe(200);
    expect(await inside(c.code, (i) => (i as unknown as { today(): { n: { hooks?: number } } }).today().n.hooks)).toBe(3);
    // The person learns it: the list counts them (peerlink status and peerlink webhook list say one line).
    const ciRow = (await hooksOf(conn)).find((h) => h.name === "ci")!;
    expect(ciRow).toMatchObject({ false_day: 65, refused_day: 0 });
    for (const x of [conn, api]) x.close();
  });

  it("a GitHub webhook that got a false event takes events only from GitHub's networks for the rest of the day; GitLab.com hears 200 for that refusal; a GitLab of the person's own server stays open to all", async () => {
    const { conn } = await owner();
    const gh = await createHook(conn, "github", "gh");
    await through(conn, gh, "{}", {}, { r: "false", message: "bad signature" }, "198.51.100.101");
    const outside = await post(gh, "{}", {}, "198.51.100.102");
    expect([outside.status, ((await outside.json()) as { error: string }).error]).toEqual([403, "forbidden"]);
    expect((await through(conn, gh, "{}", FROM_GITHUB, { r: "taken" }, GITHUB)).status).toBe(200);
    // Somebody who points their own GitHub webhook at the address: GitHub's network too, but another webhook id. Its false
    // event pauses only that webhook of GitHub.
    const strangersGithub = { "x-github-hook-id": "666", "x-github-event": "push" };
    expect((await through(conn, gh, "{}", strangersGithub, { r: "false", message: "bad signature" }, "140.82.115.11")).status).toBe(401);
    expect((await post(gh, "{}", strangersGithub, "140.82.115.11")).status).toBe(429);
    expect((await through(conn, gh, "{}", FROM_GITHUB, { r: "taken" }, "140.82.115.11")).status).toBe(200);
    const glcom = await createHook(conn, "gitlab", "glcom");
    await through(conn, glcom, "{}", {}, { r: "false", message: "bad signature" }, "198.51.100.103");
    const notGitlab = await post(glcom, "{}", {}, "198.51.100.104");
    expect([notGitlab.status, ((await notGitlab.json()) as { accepted: boolean }).accepted]).toEqual([200, false]);
    const own = await createHook(conn, "gitlab", "own", { any_network: true });
    await through(conn, own, "{}", {}, { r: "false", message: "bad signature" }, "198.51.100.105");
    expect((await through(conn, own, "{}", {}, { r: "taken" }, "198.51.100.106")).status).toBe(200);
    expect((await hooksOf(conn)).find((h) => h.name === "own")).toMatchObject({ any_network: true });
    await sleep(50);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    conn.close();
  });

  it("the list of webhooks counts the false and the refused requests of the last 24 hours; a new address starts again from 0", async () => {
    const { conn } = await owner();
    const path = await createHook(conn, "hmac-sha256", "deploy");
    const eve = "198.51.100.111";
    await through(conn, path, "{}", {}, { r: "false", message: "bad signature" }, eve);
    for (let i = 0; i < 3; i++) await post(path, "{}", {}, eve);
    await sleep(100);
    const row = (await hooksOf(conn)).find((h) => h.name === "deploy")!;
    expect(row.false_day).toBe(1);
    expect(row.refused_day).toBeGreaterThanOrEqual(1);
    await conn.req("rotate_hook", { name: "deploy" });
    expect((await hooksOf(conn)).find((h) => h.name === "deploy")).toMatchObject({ false_day: 0, refused_day: 0 });
    conn.close();
  });
});

describe("S3 of the sixth pass: a stranger with the address and an account at the same service", () => {
  const STRIPE = "3.18.12.63";
  const LINEAR = "34.134.222.122";
  it("false events from Stripe's own network never pause it, and never use up its number: the owner's real event passes", async () => {
    const { conn } = await owner();
    const path = await createHook(conn, "stripe", "pay");
    // (Stripe names no webhook: every Stripe sender is one source. A stranger's own Stripe account sends false events.)
    for (let i = 0; i < 5; i++) {
      const [res] = await Promise.all([post(path, `{"id":"evt_x${i}"}`, {}, STRIPE), helper(conn, { r: "false", message: "bad signature" }).catch(() => null)]);
      expect(res.status, `false event ${i}: ${await res.clone().text()}`).toBe(401);
    }
    const real = await through(conn, path, '{"id":"evt_real"}', {}, { r: "taken" }, STRIPE);
    expect(real.status).toBe(200);
    // (On this day the webhook takes events only from Stripe's networks: a false event from another network is not even passed on.)
    expect((await post(path, '{"id":"evt_z"}', {}, "198.51.100.91")).status).not.toBe(200);
    conn.close();
  });

  it("a Linear sender is named by the webhookId in Linear's body: a stranger's own Linear webhook is paused, the owner's goes on", async () => {
    const { conn } = await owner();
    const path = await createHook(conn, "linear", "lin");
    await through(conn, path, '{"webhookId":"stranger-hook-1","type":"Issue"}', {}, { r: "false", message: "bad signature" }, LINEAR);
    expect((await post(path, '{"webhookId":"stranger-hook-1","type":"Issue"}', {}, LINEAR)).status).toBe(429);
    expect((await through(conn, path, '{"webhookId":"owner-hook-1","type":"Issue"}', {}, { r: "taken" }, LINEAR)).status).toBe(200);
    conn.close();
  });
});

describe("Sentry", () => {
  const SENTRY = "35.184.238.160";
  const body = (uuid: string, id = "1") => JSON.stringify({ action: "created", installation: { uuid }, data: { issue: { id } } });
  it("the headers and the exact body go to the helper; a helper that does not answer: Sentry hears 502 inside its one second", async () => {
    const { conn } = await owner();
    const path = await createHook(conn, "sentry", "errors");
    const h = { "sentry-hook-resource": "issue", "sentry-hook-timestamp": "1700000000", "sentry-hook-signature": "ab".repeat(32), "request-id": "r1" };
    const r = await through(conn, path, body("me"), h, { r: "taken" }, SENTRY);
    expect([r.status, r.got.headers, fromUtf8(r.got.body)]).toMatchObject([200, h, body("me")]);
    const t0 = Date.now();
    const [res] = await Promise.all([post(path, body("me", "2"), h, SENTRY), helper(conn, null)]);
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([502, "no_answer"]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(700);
    expect(Date.now() - t0).toBeLessThan(2000);
    conn.close();
  });

  it("a stranger's own Sentry is paused at your address, and yours goes on; after a false event a Sentry on a company's own server still passes", async () => {
    const { conn } = await owner();
    const path = await createHook(conn, "sentry", "errors");
    await through(conn, path, body("stranger"), {}, { r: "false", message: "bad signature" }, SENTRY);
    expect((await post(path, body("stranger"), {}, SENTRY)).status).toBe(502);
    expect((await through(conn, path, body("me"), {}, { r: "taken" }, SENTRY)).status).toBe(200);
    // (GitHub, Stripe, GitLab.com and Linear take only their own networks on such a day.)
    expect((await through(conn, path, body("own-server"), {}, { r: "taken" }, "198.51.100.94")).status).toBe(200);
    // A false event with no name of its sender, from Sentry's network: nobody is paused for it.
    await through(conn, path, "{}", {}, { r: "false", message: "bad signature" }, SENTRY);
    expect((await through(conn, path, "{}", {}, { r: "taken" }, SENTRY)).status).toBe(200);
    conn.close();
  });
});

describe("a helper that lost its agent (the audit's WH-33: a closed window, or a reload of peerlink)", () => {
  it("it answers 'closed': the service hears the answer for a closed session at once, and the next request does not go to it", async () => {
    const { conn } = await owner();
    const path = await createHook(conn, "stripe", "pay");
    const t0 = Date.now();
    const r = await through(conn, path, '{"id":"evt_1"}', {}, { r: "closed", message: "the agent of this session is gone" });
    expect([r.status, r.json.error]).toEqual([503, "session_closed"]);
    expect(Date.now() - t0).toBeLessThan(5000);
    const next = await post(path, '{"id":"evt_2"}');
    expect(next.status).toBe(503);
    await sleep(50);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
    // GitLab: no failure that turns the webhook off.
    const gl = await createHook(conn, "gitlab", "gl", { any_network: true });
    const glr = await post(gl, "{}");
    expect([glr.status, ((await glr.json()) as { accepted: boolean }).accepted]).toEqual([200, false]);
    conn.close();
  });

  it("a reload: the helper whose agent is gone says 'closed', and the other helper of the session takes the event", async () => {
    const { c, conn } = await owner();
    const path = await createHook(conn, "github", "gh");
    await sleep(5);
    const reloaded = await connect(c, "ci");
    const waiting = post(path, "{}", FROM_GITHUB, GITHUB);
    // The newest connection gets it first: here that helper lost its agent.
    await helper(reloaded, { r: "closed" });
    const got = await helper(conn, { r: "taken" });
    const res = await waiting;
    expect([res.status, got.hook]).toEqual([200, "gh"]);
    for (const x of [conn, reloaded]) x.close();
  });
});

describe("a body with no Content-Length (the audit's WH-41)", () => {
  it("is read piece by piece, and the reading stops at the first byte over the limit: an 8 MB stream is never read whole", async () => {
    const { conn } = await owner();
    const path = await createHook(conn);
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (pulled >= 8 * 1024 * 1024) return ctl.close();
        pulled += chunk.length;
        ctl.enqueue(chunk);
      },
    });
    const res = await call(path, { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThan(2 * 1024 * 1024);
    await sleep(50);
    expect(conn.frames.filter(isHook)).toHaveLength(0);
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
