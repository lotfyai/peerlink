// The proof for docs/WHAT-THE-SERVER-SEES.md: a day of normal use, and then EVERYTHING that the server holds is read: every
// table of every object, every object in the bucket, every key in the KV store. Each value must be of a kind that the page
// names (a code, a hash, a number, a short id, a public key). Everything else is "content", sealed or not, and is a find.
//
// Today the server still stores content (the list STILL_STORED below, with the step of the work that removes each entry).
// The first test holds that list exact: nothing new may appear, and an entry that is gone must leave the list. The second
// test is the goal, "no find at all"; it is marked as failing until the list is empty.
//
// Not played yet in this day: a chat app (its tables are read, and are empty here) and a checked mail address. They come in
// with their steps.
import { env as testEnv, evictDurableObject, listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { HDR_CODE, HDR_SIG, HDR_TIME, randomBytes, requestMessage, toB64, toHex, ulid, utf8 } from "@peerlink/protocol";
import type { Env } from "../src/util.ts";
import { ORIGIN, call, connect, newClient, peerEnvelope, postJson, randomIp, receiptEnvelope, register, sig, signedPost, type Client, type Conn } from "./helpers.ts";
import { MAY_STAY as OPERATOR_RULES, checkWorker, report, type Api } from "../scripts/storage-check.ts";

const env = testEnv as unknown as Env & { OAUTH_KV: KVNamespace };
const SECRET = ["day", "signing", "secret", "1234567890"].join("-"); // fake; split so secret scanners skip it
/** Words that only the people of this day know: none of them may be readable anywhere at the server. */
const WORDS = ["DAY-TEXT-OPEN", "DAY-TEXT-CLOSED", "DAY-REQUEST-TEXT", "DAY-NOTICE-TEXT", "DAY-FILE-BYTES", "DAY-HOOK-TITLE", "DAY-HOOK-BODY"];

interface Find {
  /** Which kind of object, which table (or "bucket", "kv"), which column. */
  where: string;
  why: string;
}

// ------------------------------------------------------------------------------------------------ what a value may be
const CODE = /^pl-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const HASH = /^[0-9a-f]{64}$/;
/** A short id, name of a limit, state word, day, session id, version: no room for content, and no sealed bytes. */
const SHORT = /^[A-Za-z0-9 _.:~#@/+=,-]{0,80}$/;
/** One sealed entry of a share list: the name of a session and a row, for one person (at most 400 characters). */
const SEALED_NAME = /^[A-Za-z0-9+/]{56,400}={0,2}$/;
/** A public key (32 bytes in base64). */
const KEY = /^[A-Za-z0-9+/]{43}=$/;
const kind = (v: unknown): string => {
  if (v === null || typeof v === "number" || typeof v === "bigint") return "number";
  const s = typeof v === "string" ? v : `<${(v as ArrayBuffer).byteLength} bytes>`;
  if (typeof v !== "string") return `bytes(${(v as ArrayBuffer).byteLength})`;
  if (CODE.test(s)) return "code";
  if (HASH.test(s)) return "hash";
  if (KEY.test(s)) return "key";
  if (SHORT.test(s)) return "short";
  if (SEALED_NAME.test(s) && s.length <= 400) return "sealed-name";
  try {
    const o = JSON.parse(s) as unknown;
    if (o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).length > 0 && Object.entries(o).every(([k, v]) => CODE.test(k) && typeof v === "string" && SEALED_NAME.test(v) && v.length <= 400)) return "sealed-names";
  } catch {
    /* not JSON */
  }
  // Counts and settings as JSON: only numbers, booleans, codes, hashes, keys and short words inside.
  try {
    const walk = (x: unknown): boolean =>
      x === null || typeof x === "number" || typeof x === "boolean"
        ? true
        : typeof x === "string"
          ? CODE.test(x) || HASH.test(x) || KEY.test(x) || (SHORT.test(x) && x.length <= 40)
          : Array.isArray(x)
            ? x.every(walk)
            : typeof x === "object" && Object.entries(x as object).every(([k, y]) => SHORT.test(k) && walk(y));
    if (/^[[{]/.test(s) && walk(JSON.parse(s))) return "plain-json";
  } catch {
    /* not JSON */
  }
  return `other(${s.length})`;
};

// --------------------------------------------------------------------------- what may stay, column by column
// The list of docs/WHAT-THE-SERVER-SEES.md, "what must stay": each table, each column, and the kinds of values it may hold.
// A table that is not here must have no row. A column that is not here must be empty. (A value that is null is always fine.)
const N = "number";
const S = "short";
const ANY = "code|hash|key|short|number|plain-json";
const MAY_STAY: Record<string, Record<string, string>> = {
  // A person's own object.
  "mailbox.meta": { k: S, v: ANY },
  "mailbox.contacts": { code: "code", state: S, ts: N },
  // (names: for each code of the list, the session's name and the row, sealed for that one person: sealed-names.)
  "mailbox.shares": { session: S, codes: "plain-json", at: N, names: "sealed-names|plain-json" },
  "mailbox.shared_to_me": { code: "code", session: S, name: "sealed-name", at: N },
  "mailbox.sessions": { name: S, instance: S, machine: S, folder: S, last_seen: N, state: S, since: N, wip_next: N, wip_step: N },
  "mailbox.strangers": { code: "code", net: "short|hash", ts: N, blocked: N },
  // The small mark: that this code has a notice (a receipt, a request for access, new keys) for this person, or this person
  // has one for that code. Two codes and a time, until both are online together, at most 7 days.
  "mailbox.marks": { peer: "code", dir: S, at: N },
  "mailbox.counters": { k: S, n: N, exp: N },
  "mailbox.seen_sigs": { h: "hash", exp: N },
  // An invite keeps no words: a check value of the inviter's code and keys, made with the link's secret (a hash), until its
  // end. A used one: the accepter's code, public keys, server and username, and its check value, until a helper of the
  // inviter took it (then only the hash, the code and the inviter's check stay, until the link's end).
  // (name, their_name: a display name sealed with the link's secret, which the server never gets: sealed-name.)
  "mailbox.invites": { hash: "hash", expires: N, payload: "hash", name: "sealed-name|short" },
  "mailbox.invites_used": { hash: "hash", code: "code", payload: "hash", expires: N, theirs: "hash", sign_pk: "key", box_pk: "key", relay: S, username: S, their_name: "sealed-name|short", at: N, seen: N },
  "mailbox.hooks": { name: S, hash: "hash", prev_hash: "hash", prev_until: N, session: S, signing: S, header: S, ts_header: S, allow_text: N, extra_fields: "short|plain-json", enabled: N, created: N, last_event: N },
  "mailbox.mcp_doors": { hash: "hash", session: S, created: N },
  "mailbox.mcp_apps": { app: S, door: "hash", key_hash: "hash", created: N, last: N },
  "mailbox.mcp_new": { door: "hash", until: N, label: S },
  "mailbox.mcp_can": { k: S },
  "mailbox.mail_code": { id: N, exact: "hash", base: "hash", hash: "hash", tries: N, until: N, sent: N },
  // The directory: where an address belongs, names, and the counts of the limits.
  "directory.moved": { epoch: S, until: N },
  "directory.hooks": { hash: "hash", code: "code" },
  "directory.mcp": { hash: "hash", code: "code" },
  "directory.invites": { hash: "hash", code: "code", expires: N },
  "directory.usernames": { name: S, skel: S, rule: N, code: "code", state: S, since: N, changed: N, seen: N },
  "directory.own_names": { code: "code", name: S, state: S, since: N },
  "directory.left_codes": { code: "code", keys: "hash|short" },
  "directory.ip_codes": { k: "hash|short", n: N, day: S },
  "directory.usage": { day: S, data: "plain-json", alerted: N },
  "directory.emails": { exact: "hash", base: "hash", person: "code", key_version: N, state: S, at: N, until: N, prev: "hash" },
  "directory.mails_to": { base: "hash", at: N },
  "directory.email_key": { id: N, check_hash: "hash" },
};

/** Every table of one object, as finds. */
async function readObject(ns: DurableObjectNamespace, id: DurableObjectId, label: string): Promise<{ finds: Find[]; text: string; rows: Record<string, number> }> {
  return runInDurableObject(ns.get(id), (_i: unknown, state: DurableObjectState) => {
    const sql = state.storage.sql;
    const finds: Find[] = [];
    const rows: Record<string, number> = {};
    let text = "";
    const names = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").toArray();
    for (const { name } of names) {
      const all = sql.exec(`SELECT * FROM "${name}"`).toArray() as Array<Record<string, unknown>>;
      const table = `${label}.${name}`;
      rows[table] = all.length;
      for (const r of all) for (const v of Object.values(r)) text += typeof v === "string" ? `${v}\n` : "";
      if (!all.length) continue;
      const may = MAY_STAY[table];
      if (!may) {
        finds.push({ where: table, why: "a table that must have no row" });
        continue;
      }
      const bad = new Map<string, string>();
      for (const r of all)
        for (const [col, v] of Object.entries(r)) {
          if (v === null) continue;
          const k = kind(v).replace(/\(\d+\)/, "");
          if (!may[col]) bad.set(col, "a column that must be empty");
          else if (!may[col].split("|").includes(k)) bad.set(col, `${k}, not ${may[col]}`);
        }
      for (const [col, why] of bad) finds.push({ where: `${table}.${col}`, why });
    }
    return { finds, text, rows };
  });
}

/** All that the server holds now. */
async function everything(): Promise<{ finds: Find[]; text: string; rows: Record<string, number>; objects: number }> {
  const finds: Find[] = [];
  const rows: Record<string, number> = {};
  let text = "";
  let objects = 0;
  for (const [label, ns] of [["mailbox", env.MAILBOX], ["directory", env.DIRECTORY]] as const) {
    for (const id of await listDurableObjectIds(ns as unknown as DurableObjectNamespace)) {
      objects += 1;
      const r = await readObject(ns as unknown as DurableObjectNamespace, id, label);
      finds.push(...r.finds);
      text += r.text;
      for (const [k, n] of Object.entries(r.rows)) rows[k] = (rows[k] ?? 0) + n;
    }
  }
  const bucket = await env.FILES!.list();
  rows.bucket = bucket.objects.length;
  for (const o of bucket.objects) {
    finds.push({ where: "bucket.object", why: "a file" });
    text += `${o.key}\n${new TextDecoder("latin1").decode(await (await env.FILES!.get(o.key))!.arrayBuffer())}\n`;
  }
  const kv = await env.OAUTH_KV.list();
  rows.kv = kv.keys.length;
  for (const k of kv.keys) {
    const v = (await env.OAUTH_KV.get(k.name)) ?? "";
    text += `${k.name}\n${v}\n`;
    if (/^other/.test(kind(v))) finds.push({ where: `kv.${k.name.split(":")[0]}`, why: "other" });
  }
  const seen = new Set<string>();
  return { finds: finds.filter((f) => !seen.has(f.where) && seen.add(f.where)).sort((a, b) => a.where.localeCompare(b.where)), text, rows, objects };
}

// ---------------------------------------------------------------------------------------------------------- the day
let tick = 0;
async function op(c: Client, name: string, args: Record<string, unknown> = {}): Promise<{ status: number; data?: unknown }> {
  const body = { op: name, args, net: "client-made" };
  const ts = Date.now() + (tick = (tick + 1) % 1000);
  const msg = requestMessage("POST", ORIGIN, "/op", ts, toHex(sha256(utf8(JSON.stringify(body)))));
  const r = await postJson("/op", body, { [HDR_CODE]: c.code, [HDR_TIME]: String(ts), [HDR_SIG]: sig(c, msg), "cf-connecting-ip": randomIp() });
  return { status: r.status, ...((await r.json()) as object) };
}
async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(data))));
}
const ok = async (c: Conn, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const r = await c.req(name, args);
  expect(r.ok, `${name}: ${JSON.stringify(r)}`).toBe(true);
  return (r.data ?? {}) as Record<string, unknown>;
};

/** What Ali heard for his two messages. */
const sent: { open?: string; closed?: string } = {};
/** Ali and Sara are contacts and share one session each; Omar is a stranger. Returns what a later test needs. */
async function day(): Promise<{ ali: Client; sara: Client; omar: Client }> {
  const [ali, sara, omar] = [newClient(), newClient(), newClient()];
  for (const c of [ali, sara, omar]) await register(c);
  const [ac, sc] = [await connect(ali, "main", { auto: true }), await connect(sara, "main", { auto: true })];
  for (const [x, o] of [[ac, sara], [sc, ali]] as const) {
    await ok(x, "allow", { code: o.code });
    // (The session's name, sealed by the helper for that one person: random bytes of that size here.)
    await ok(x, "set_shares", { session: "main", codes: [o.code], names: { [o.code]: toB64(randomBytes(70)) } });
  }
  // A username.
  expect((await op(ali, "username_claim", { name: `ali-${Date.now().toString(36)}` })).status).toBe(200);
  // A message to an open session: Sara's helper confirms it at once.
  sent.open = ((await ac.req("send", { env: peerEnvelope(ali, sara, "DAY-TEXT-OPEN", "main") })).data as { status: string }).status;
  // A message from a stranger while Sara is open: her helper gets it as a request (and keeps it on her computer).
  const oc = await connect(omar, "main", { auto: true });
  await oc.req("send", { env: peerEnvelope(omar, sara, "DAY-REQUEST-TEXT", null) });
  expect((await sc.next((f) => f.t === "env" && f.request === 1)).env).toMatchObject({ from: omar.code });
  // A file between the two open sessions: Sara's helper asks, Ali's gives it in pieces, Sara says she has it.
  const fileId = ulid();
  await sc.req("file_want", { from: ali.code, id: fileId, session: "main", at: 0 });
  await ac.next((f) => f.t === "file_want");
  await ok(ac, "file_offer", { n: 1, bytes: 3000 });
  expect((await ac.req("file_piece", { to: sara.code, session: "main", id: fileId, i: 0, n: 1, data: toB64(utf8("DAY-FILE-BYTES".padEnd(3000, "-"))) })).data).toEqual({ passed: true });
  await sc.next((f) => f.t === "file_piece");
  await sc.req("file_news", { to: ali.code, ids: [fileId], outcome: "downloaded" });
  // An invite that nobody used yet. (The helper encrypts its words with the secret part of the link: random bytes here.)
  await ok(ac, "create_invite", { payload: toHex(randomBytes(32)), expires_in_hours: 24 });
  // A webhook of Sara.
  const hook = (await ok(sc, "create_hook", { name: "gh", signing: "github", signing_secret: SECRET })).url_path as string;
  // Sara closes her session (her helper says goodbye). From here on nothing can be handed over.
  sc.ws.send(JSON.stringify({ t: "bye" }));
  await new Promise((r) => setTimeout(r, 50));
  sc.close();
  await new Promise((r) => setTimeout(r, 300));
  // A message to the closed session: Ali hears at once that it is closed.
  sent.closed = ((await ac.req("send", { env: peerEnvelope(ali, sara, "DAY-TEXT-CLOSED", "main") })).data as { status: string }).status;
  // A request for access (a notice between the two helpers) and a receipt for Sara, who is closed: only the small mark.
  await ac.req("send", { env: peerEnvelope(ali, sara, "DAY-NOTICE-TEXT", "x-control") });
  await ac.req("send", { env: receiptEnvelope(ali, sara, ulid(), "done", "main") });
  // The stranger again, now that nobody is there: lost, with the same answer.
  expect((await oc.req("send", { env: peerEnvelope(omar, sara, "DAY-REQUEST-TEXT", null) })).data).toMatchObject({ status: "request_sent" });
  // A file for the closed session: the old way through the bucket is refused ("update peerlink"), and the new way asks the
  // sender's open session, which only an open receiver can do.
  expect((await ac.req("file_put_start", { to: sara.code, to_session: "main", size: 3000 })).ok).toBe(false);
  // A GitHub event for the closed session.
  const body = JSON.stringify({ action: "opened", repository: { full_name: "acme/shop", html_url: "https://github.com/acme/shop" }, sender: { login: "someone" }, pull_request: { number: 7, title: "DAY-HOOK-TITLE", body: "DAY-HOOK-BODY", author_association: "OWNER", html_url: "https://github.com/acme/shop/pull/7", head: { ref: "f" }, base: { ref: "main" } } });
  await call(hook, { method: "POST", body, headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": `sha256=${await hmac(SECRET, body)}`, "user-agent": "GitHub-Hookshot/abc" } });
  ac.close();
  oc.close();
  await new Promise((r) => setTimeout(r, 300));
  // Omar uses Ali's link while Ali is closed: a small row, no notice that waits.
  const lc = await connect(ali, "other", { auto: true });
  const link = (await ok(lc, "create_invite", { payload: toHex(randomBytes(32)), name: toB64(randomBytes(48)), expires_in_hours: 24 })) as { token: string };
  lc.close();
  await new Promise((r) => setTimeout(r, 300));
  expect((await signedPost(omar, "/invite/accept", { token: link.token, relay: ORIGIN, payload: toHex(randomBytes(32)), name: toB64(randomBytes(48)) })).status).toBe(200);
  return { ali, sara, omar };
}

// ------------------------------------------------------------------------------- what is still stored, and until when
/** Each find that is known today, with the step of "nothing stored" that removes it. Nothing else may be found. */
const STILL_STORED: Record<string, string> = {
  "mailbox.envelopes": "a message of a person, a contact request, the notice 'that session closed', a receipt, a notice between two helpers and 'accepted your invite' are not kept any more. Still kept on this branch: a webhook event for a closed session (the branch nd-hooks passes it through) and a chat question (nd-chat)",
  "mailbox.hooks.signing_secret": "step 6: the service's signing secret moves to the person's computer",
  "mailbox.hooks.secret_sealed": "step 6: the address stays on the person's computer only",
  "mailbox.hook_dedupe": "step 6: the helper knows which events came",
};

describe("what the server holds after a day", () => {
  let all: Awaited<ReturnType<typeof everything>>;
  beforeAll(async () => {
    await day();
    all = await everything();
  }, 120_000);

  it("no word of the day is readable anywhere: not in a column, a file or a key", () => {
    expect(all.objects).toBeGreaterThan(3);
    for (const w of WORDS) expect(all.text.includes(w), `"${w}" is readable at the server`).toBe(false);
  });

  it("holds only what the page names, plus the known list of what is still stored (nothing new, and nothing that is gone)", () => {
    expect(Object.fromEntries(all.finds.map((f) => [f.where, f.why]))).toEqual(Object.fromEntries(Object.keys(STILL_STORED).map((k) => [k, expect.any(String)])));
  });

  it("a receipt and a notice between helpers for a closed person leave only the mark: two codes and a time", async () => {
    expect(all.rows["mailbox.marks"]).toBe(1);
  });

  it("a message between sessions leaves no row: not for the open session, and not for the closed one", async () => {
    let kept = 0;
    for (const id of await listDurableObjectIds(env.MAILBOX as unknown as DurableObjectNamespace))
      kept += await runInDurableObject((env.MAILBOX as unknown as DurableObjectNamespace).get(id), (_i: unknown, state: DurableObjectState) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM envelopes WHERE from_code IS NOT NULL").one().n);
    expect(kept).toBe(0);
    expect(sent).toMatchObject({ open: "delivered", closed: "closed" });
  });

  // The goal of "nothing stored on the server". It fails today; when the list above is empty, take the ".fails" away.
  it.fails("holds nothing with content, sealed or not", () => {
    expect(all.finds).toEqual([]);
  });

  it("the list of what may stay names no table that does not exist (a typing mistake would allow nothing, but hide nothing either)", () => {
    for (const t of Object.keys(all.rows).filter((t) => all.rows[t]! > 0 && !/^(bucket|kv)$/.test(t))) expect(Object.keys(MAY_STAY).includes(t) || Object.keys(STILL_STORED).some((k) => k === t || k.startsWith(`${t}.`)), t).toBe(true);
  });

  // Step 9: the same proof for the operator of a deployed relay (scripts/check-storage.ts). It reads through Cloudflare's
  // API (here: the same calls, answered from this test's objects), not through the relay's code.
  it("the operator's check uses this same list, reads every object through Cloudflare's API, and finds the same; it shows no value", async () => {
    expect(OPERATOR_RULES).toEqual(MAY_STAY);
    const r = await checkWorker({ api: cloudflareApi(), account: "acc", worker: "peerlink-relay" });
    expect(r.notRead).toEqual([]);
    expect(Object.values(r.objects).reduce((x, y) => x + y, 0)).toBe(all.objects);
    expect(r.finds.map((f) => f.where)).toEqual(all.finds.filter((f) => !/^(bucket|kv)\./.test(f.where)).map((f) => f.where));
    for (const [t, n] of Object.entries(all.rows)) if (/^(mailbox|directory)\./.test(t) && n) expect(r.rows[t], t).toBe(n);
    const out = report(r);
    expect(out.code).toBe(all.finds.length ? 1 : 0);
    for (const w of WORDS) expect(out.text.includes(w)).toBe(false);
    // A place that it cannot read: nothing is proved, and it says so.
    const more = await checkWorker({ api: cloudflareApi([{ name: "DB", type: "d1" }]), account: "acc", worker: "peerlink-relay", rules: { ...MAY_STAY, ...Object.fromEntries(Object.keys(STILL_STORED).map((k) => [k.split(".").slice(0, 2).join("."), {}])) } });
    expect(more.notRead).toEqual(["DB (d1): a place for data that this check cannot read"]);
  });
});

/**
 * Cloudflare's API as the operator's check calls it, answered from the objects of this test: the Worker's bindings, the
 * namespaces of the account, the objects of a namespace (in pages of 5, with a cursor), and SQL in one object.
 */
function cloudflareApi(extra: Array<Record<string, string>> = []): Api {
  const spaces: Record<string, DurableObjectNamespace> = { "ns-m": env.MAILBOX as unknown as DurableObjectNamespace, "ns-d": env.DIRECTORY as unknown as DurableObjectNamespace };
  return async (path, body) => {
    if (path === "/accounts/acc/workers/scripts/peerlink-relay/settings")
      return {
        result: {
          bindings: [
            { name: "MAILBOX", type: "durable_object_namespace", class_name: "Mailbox" },
            { name: "DIRECTORY", type: "durable_object_namespace", class_name: "Directory" },
            ...(env.FILES ? [{ name: "FILES", type: "r2_bucket", bucket_name: "peerlink-files" }] : []),
            { name: "RL_IP", type: "ratelimit" },
            { name: "BUDGET", type: "plain_text" },
            { name: "OPERATOR_CODE", type: "secret_text" },
            ...extra,
          ],
        },
      };
    if (/^\/accounts\/acc\/workers\/durable_objects\/namespaces\?page=1&/.test(path))
      return { result: [{ id: "ns-x", class: "Mailbox", script: "another-worker" }, { id: "ns-m", class: "Mailbox", script: "peerlink-relay" }, { id: "ns-d", class: "Directory", script: "peerlink-relay" }] };
    let m = /^\/accounts\/acc\/workers\/durable_objects\/namespaces\/(ns-[md])\/objects\?limit=\d+(?:&cursor=(\d+))?$/.exec(path);
    if (m) {
      const ids = (await listDurableObjectIds(spaces[m[1]!]!)).map((id) => id.toString()).sort();
      const at = Number(m[2] ?? 0);
      return { result: ids.slice(at, at + 5).map((id) => ({ id, hasStoredData: true })), result_info: { cursor: at + 5 < ids.length ? String(at + 5) : "" } };
    }
    m = /^\/accounts\/acc\/workers\/durable_objects\/namespaces\/(ns-[md])\/query\/v2$/.exec(path);
    if (m) {
      const ns = spaces[m[1]!]!;
      const q = body as { durable_object_id: string; queries: Array<{ sql: string }> };
      expect(q.queries.every((x) => /^SELECT /.test(x.sql))).toBe(true);
      return {
        result: await runInDurableObject(ns.get(ns.idFromString(q.durable_object_id)), (_i: unknown, state: DurableObjectState) => {
          try {
            return {
              results: q.queries.map((x) => {
                const c = state.storage.sql.exec(x.sql);
                const rows = [...c.raw()].map((row) => row.map((v) => (v instanceof ArrayBuffer ? [...new Uint8Array(v)] : v)));
                return { columns: c.columnNames, rows, meta: { rows_read: rows.length, rows_written: 0 } };
              }),
            };
          } catch (e) {
            return { results: [], error: (e as Error).message };
          }
        }),
      };
    }
    if (path === "/accounts/acc/r2/buckets/peerlink-files/objects?per_page=1000") return { result: (await env.FILES!.list()).objects.map((o) => ({ key: o.key })) };
    throw new Error(`a call that Cloudflare's API does not have here: ${path}`);
  };
}

// ------------------------------------------------------------------- a harder day: restarts, breaks, a hard stop
// NODATA-098, 099: many messages, receipts and notices for closed people, files in pieces, objects that leave memory
// (a restart), connections that break with no goodbye, and an object that stops hard in the middle of a message. Then
// everything is read again: no word of this day is anywhere, and nothing new is stored.
const HARD = "HARD-DAY-TEXT";
describe("what the server holds after a harder day", () => {
  let all: Awaited<ReturnType<typeof everything>>;
  beforeAll(async () => {
    const [ali, sara] = [newClient(), newClient()];
    for (const c of [ali, sara]) await register(c);
    let [ac, sc] = [await connect(ali, "main", { auto: true }), await connect(sara, "main", { auto: true })];
    for (const [x, o] of [[ac, sara], [sc, ali]] as const) {
      await ok(x, "allow", { code: o.code });
      await ok(x, "set_shares", { session: "main", codes: [o.code], names: { [o.code]: toB64(randomBytes(70)) } });
    }
    for (let round = 0; round < 6; round++) {
      // Ten messages to the open session, and a receipt for each back.
      for (let i = 0; i < 10; i++) {
        const e = peerEnvelope(ali, sara, `${HARD}-${round}-${i}`, "main");
        await ac.req("send", { env: e });
        await sc.req("send", { env: receiptEnvelope(sara, ali, e.id, "done", "main") });
      }
      // A file in pieces, through both connections.
      const id = ulid();
      await sc.req("file_want", { from: ali.code, id, session: "main", at: 0 });
      await ac.next((f) => f.t === "file_want");
      await ac.req("file_piece", { to: sara.code, session: "main", id, i: 0, n: 1, data: toB64(utf8(`${HARD}-FILE-${round}`)) });
      if (round % 2 === 0) {
        // Sara's connection breaks with no goodbye; a message, a notice and a receipt for her meanwhile.
        sc.ws.close(4000, "the line broke");
        await new Promise((r) => setTimeout(r, 100));
        await ac.req("send", { env: peerEnvelope(ali, sara, `${HARD}-while-broken-${round}`, "main") });
        await ac.req("send", { env: peerEnvelope(ali, sara, `${HARD}-notice-${round}`, "x-control") });
        await ac.req("send", { env: receiptEnvelope(ali, sara, ulid(), "done", "main") });
        // Both objects leave memory (a restart of the server), then Sara comes back.
        for (const c of [ali, sara]) await evictDurableObject(env.MAILBOX.getByName(c.code), { webSockets: "hibernate" });
        sc = await connect(sara, "main", { auto: true });
      } else {
        // A hard stop of Sara's object while a message is on its way to her helper.
        sc.auto = false;
        const first = ac.req("send", { env: peerEnvelope(ali, sara, `${HARD}-stopped-${round}`, "main") });
        await sc.next((f) => f.t === "env");
        await runInDurableObject(env.MAILBOX.getByName(sara.code), (_i: unknown, s: DurableObjectState) => void s.abort("test: a hard stop")).catch(() => {});
        await first.catch(() => {});
        ac.close();
        ac = await connect(ali, "main", { auto: true });
        sc = await connect(sara, "main", { auto: true });
      }
    }
    for (const c of [ac, sc]) c.close();
    await new Promise((r) => setTimeout(r, 300));
    all = await everything();
  }, 180_000);

  it("no word of the harder day is readable anywhere", () => {
    expect(all.text.includes(HARD)).toBe(false);
  });

  it("nothing new is stored: only what the page names, and the known list", () => {
    for (const f of all.finds) expect(Object.keys(STILL_STORED), `${f.where}: ${f.why}`).toContain(f.where);
  });
});
