// The check behind `pnpm --filter @peerlink/relay check-storage` (scripts/check-storage.ts): it reads EVERYTHING that a
// deployed relay Worker holds, through Cloudflare's own API (not through the relay's code), and says if any value is
// content. Every table of every Durable Object, and every other place of the Worker that can hold data (a bucket, a KV
// namespace, a database ...). A value may only be of a kind that docs/WHAT-THE-SERVER-SEES.md names (a code, a hash, a
// public key, a number, a short word, a sealed name), and only in a column that may hold it. Everything else is a find.
//
// The same rules as the day test (test/day-storage.test.ts), which proves them on a day of use: that test also holds this
// list and the test's list equal. The output names tables, columns and kinds, never a value.

// ------------------------------------------------------------------------------------------------ what a value may be
const CODE = /^pl-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const HASH = /^[0-9a-f]{64}$/;
/** A short id, name of a limit, state word, day, session id, version: no room for content, and no sealed bytes. */
const SHORT = /^[A-Za-z0-9 _.:~#@/+=,-]{0,80}$/;
/** One sealed entry of a share list: the name of a session and a row, for one person (at most 400 characters). */
const SEALED_NAME = /^[A-Za-z0-9+/]{56,400}={0,2}$/;
/** A public key (32 bytes in base64). */
const KEY = /^[A-Za-z0-9+/]{43}=$/;
/** A few words that a person's computer locked (24 bytes that are random, 16 of the check, at most 100 of the words), in base64. */
const LOCKED = /^(?=(?:.{4})+$)[A-Za-z0-9+/]{54,188}={0,2}$/;

/** The kind of one stored value. Bytes (an ArrayBuffer, or an array of byte values from Cloudflare's API) are "bytes(n)". */
export function kind(v: unknown): string {
  if (v === null || v === undefined || typeof v === "number" || typeof v === "bigint") return "number";
  if (Array.isArray(v)) return `bytes(${v.length})`;
  if (typeof v !== "string") return `bytes(${(v as ArrayBuffer).byteLength ?? 0})`;
  const s = v;
  if (CODE.test(s)) return "code";
  if (HASH.test(s)) return "hash";
  if (KEY.test(s)) return "key";
  // (Before "short": a locked name of a few letters is not longer than a short id, and it is still a locked name.)
  if (LOCKED.test(s)) return "locked";
  if (SHORT.test(s)) return "short";
  if (SEALED_NAME.test(s) && s.length <= 400) return "sealed-name";
  try {
    const o = JSON.parse(s) as unknown;
    if (o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).length > 0 && Object.entries(o).every(([k, x]) => CODE.test(k) && typeof x === "string" && SEALED_NAME.test(x) && x.length <= 400)) return "sealed-names";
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
}

// --------------------------------------------------------------------------- what may stay, column by column
// The list of docs/WHAT-THE-SERVER-SEES.md, "what must stay": each table, each column, and the kinds of values it may hold.
// A table that is not here must have no row. A column that is not here must be empty. (A value that is null is always fine.)
const N = "number";
const S = "short";
const ANY = "code|hash|key|short|number|plain-json";
export const MAY_STAY: Record<string, Record<string, string>> = {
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
  "mailbox.invites_used": { hash: "hash", code: "code", payload: "hash", expires: N, theirs: "hash", sign_pk: "key", box_pk: "key", relay: S, username: S, their_name: "sealed-name|short", at: N, seen: N, at_check: "hash" },
  // A webhook: its name, a hash of its address, the session, the kind of the service, on or off, two times, and whether any
  // network may send (a service on the person's own server). No secret, no address, no rule, and nothing of an event. A
  // column that is not here must be empty: a new one with content fails the test. (Its counts, in `counters`: numbers, under
  // the webhook's name and a daily hash of a sender's network.)
  "mailbox.hooks": { name: S, hash: "hash", prev_hash: "hash", prev_until: N, session: S, signing: S, enabled: N, created: N, last_event: N, any_network: N },
  // A chat app (chat-apps.ts): its random id, the hash of its address, the hash of its key, times, four counts. While its
  // address is fresh (10 minutes): the session that typed the start, and for "mcp start <row>" that session's name and the row, locked.
  "mailbox.chat_apps": { app: S, addr: "hash", key_hash: "hash|short", new_until: N, opener: S, first: "short|locked", created: N, last: N, hour: N, hour_n: N, day: N, day_n: N },
  // Which session a chat app reaches: the session's random id, a tag of its name, and its name locked with the app's key.
  "mailbox.chat_shares": { app: S, session: S, tag: "hash", label: "locked", at: N },
  // A link for one file, for its time: its hash, the session's id, the app's id.
  "mailbox.chat_links": { hash: "hash", session: S, app: S, dir: S, until: N },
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
  "directory.people": { k: S, n: N, since: S },
  "directory.emails": { exact: "hash", base: "hash", person: "code", key_version: N, state: S, at: N, until: N, prev: "hash" },
  "directory.mails_to": { base: "hash", at: N },
  "directory.email_key": { id: N, check_hash: "hash" },
  // An org (an object "o-.." of the directory): keyed hashes of the domain and of each member's address, the member's code and
  // username (public), numbers and days. Never a domain, an address or a code from a mail.
  "directory.orgs": { id: "hash", state: S, checked: N, list_rule: N, plan: S, paid_by: "code", paid_until: N, proved_at: N, policy: "plain-json" },
  "directory.org_members": { org: "hash", code: "code", name: S, exact: "hash", base: "hash", key_version: N, since: N, until: N, role: S, sig: "hash|key" },
  "directory.org_days": { org: "hash", day: S, mails: N, joins: N },
  "directory.org_joined": { org: "hash", base: "hash", day: N },
  "directory.org_mailboxes": { base: "hash", first: N, n: N, answered: N },
};

export interface Find {
  /** Which kind of object and which table (or which other place), and which column. */
  where: string;
  why: string;
}

/** The finds of the rows of one table (each row: column name to value). */
export function checkRows(table: string, rows: Array<Record<string, unknown>>, rules = MAY_STAY): Find[] {
  if (!rows.length) return [];
  const may = rules[table];
  if (!may) return [{ where: table, why: "a table that must have no row" }];
  const bad = new Map<string, string>();
  for (const r of rows)
    for (const [col, v] of Object.entries(r)) {
      if (v === null || v === undefined) continue;
      let k = kind(v).replace(/\(\d+\)/, "");
      // (A sealed name can look like a locked text too: in a column for sealed names it is a sealed name, as in the day test.)
      if (k === "locked" && may[col]?.split("|").includes("sealed-name") && typeof v === "string" && SEALED_NAME.test(v)) k = "sealed-name";
      if (!may[col]) bad.set(col, "a column that must be empty");
      else if (!may[col].split("|").includes(k)) bad.set(col, `${k}, not ${may[col]}`);
    }
  return [...bad].map(([col, why]) => ({ where: `${table}.${col}`, why }));
}

// ------------------------------------------------------------------------------------------- the deployed Worker
/** One call of Cloudflare's API (https://api.cloudflare.com/client/v4 + path): its "result" and "result_info". */
export type Api = (path: string, body?: unknown) => Promise<{ result: unknown; result_info?: { cursor?: string } }>;

export interface Result {
  worker: string;
  /** Each binding of the Worker and what the check did with it. */
  places: Array<{ name: string; type: string; state: string }>;
  objects: Record<string, number>;
  rows: Record<string, number>;
  /** Content, or a table or column that must be empty: with the number of objects where it is. */
  finds: Array<Find & { objects: number }>;
  /** What could not be read: then nothing is proved. */
  notRead: string[];
}

/** Bindings that hold no data of people (settings, secrets of the operator, limits that count, other services). */
const NO_DATA = new Set(["ratelimit", "plain_text", "secret_text", "json", "send_email", "service", "version_metadata", "assets", "inherit", "secrets_store_secret", "secret_key", "mtls_certificate", "browser", "ai", "images", "worker_loader", "wasm_module", "text_blob", "data_blob"]);
/** The tables of an object (Cloudflare's own tables are not readable and hold no data of the Worker). */
export const TABLES_SQL = "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE '\\_\\_cf\\_%' ESCAPE '\\' ORDER BY name";
const PAGE = 1000;
const quote = (t: string): string => `"${t.replace(/"/g, '""')}"`;

/**
 * Reads everything of one deployed Worker and checks it. `api` calls Cloudflare's API with a token of the account (the
 * token needs: Workers Scripts Write, for the SQL of an object; Workers R2 Storage Read and Workers KV Storage Read if the
 * Worker has a bucket or a KV namespace). Only SELECT is ever sent.
 */
export async function checkWorker(o: { api: Api; account: string; worker: string; rules?: typeof MAY_STAY; progress?: (line: string) => void }): Promise<Result> {
  const { api, account, worker } = o;
  const rules = o.rules ?? MAY_STAY;
  const res: Result = { worker, places: [], objects: {}, rows: {}, finds: [], notRead: [] };
  const finds = new Map<string, Find & { objects: number }>();
  const add = (f: Find): void => {
    const was = finds.get(f.where);
    if (was) was.objects += 1;
    else finds.set(f.where, { ...f, objects: 1 });
  };
  const a = `/accounts/${encodeURIComponent(account)}`;
  const settings = (await api(`${a}/workers/scripts/${encodeURIComponent(worker)}/settings`)).result as { bindings?: Array<Record<string, string>> };
  const bindings = settings.bindings ?? [];
  // The namespaces of the account (one for each class of objects).
  const spaces: Array<{ id: string; class?: string; script?: string }> = [];
  for (let page = 1; page < 1000; page++) {
    const r = (await api(`${a}/workers/durable_objects/namespaces?page=${page}&per_page=1000`)).result as typeof spaces;
    spaces.push(...(r ?? []));
    if (!r || r.length < 1000) break;
  }
  for (const b of bindings) {
    const name = String(b.name ?? "?");
    const type = String(b.type ?? "?");
    try {
      if (type === "durable_object_namespace") {
        const script = b.script_name || worker;
        const ns = spaces.find((s) => s.class === b.class_name && s.script === script);
        if (!ns) {
          res.notRead.push(`${name}: the objects of the class ${b.class_name} were not found`);
          res.places.push({ name, type, state: "not read" });
          continue;
        }
        const label = String(b.class_name).toLowerCase();
        res.objects[label] ??= 0;
        let cursor = "";
        for (;;) {
          const r = await api(`${a}/workers/durable_objects/namespaces/${ns.id}/objects?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
          const list = (r.result as Array<{ id: string; hasStoredData?: boolean }>) ?? [];
          for (const obj of list) {
            if (obj.hasStoredData === false) continue;
            res.objects[label] += 1;
            const got = await readObject(api, `${a}/workers/durable_objects/namespaces/${ns.id}/query/v2`, obj.id);
            if (typeof got === "string") {
              res.notRead.push(`${label} object ${obj.id}: ${got}`);
              continue;
            }
            for (const [t, rows] of Object.entries(got)) {
              const table = `${label}.${t}`;
              res.rows[table] = (res.rows[table] ?? 0) + rows.length;
              for (const f of checkRows(table, rows, rules)) add(f);
            }
            o.progress?.(`${label}: ${res.objects[label]} objects read`);
          }
          cursor = r.result_info?.cursor ?? "";
          if (!cursor || !list.length) break;
        }
        res.places.push({ name, type, state: `read: ${res.objects[label]} objects` });
      } else if (type === "r2_bucket") {
        const r = await api(`${a}/r2/buckets/${encodeURIComponent(b.bucket_name ?? "")}/objects?per_page=1000`);
        const n = Array.isArray(r.result) ? r.result.length : 0;
        res.rows[`r2.${name}`] = n;
        if (n) add({ where: `r2.${name}`, why: `files in the bucket${n >= 1000 ? " (1000 or more)" : ""}` });
        res.places.push({ name, type, state: n ? `${n} files` : "empty" });
      } else if (type === "kv_namespace") {
        const r = await api(`${a}/storage/kv/namespaces/${encodeURIComponent(b.namespace_id ?? "")}/keys?limit=1000`);
        const n = Array.isArray(r.result) ? r.result.length : 0;
        res.rows[`kv.${name}`] = n;
        if (n) add({ where: `kv.${name}`, why: `records in the KV namespace${n >= 1000 ? " (1000 or more)" : ""}` });
        res.places.push({ name, type, state: n ? `${n} records` : "empty" });
      } else if (NO_DATA.has(type)) {
        res.places.push({ name, type, state: "holds no data of people" });
      } else {
        res.notRead.push(`${name} (${type}): a place for data that this check cannot read`);
        res.places.push({ name, type, state: "not read" });
      }
    } catch (e) {
      res.notRead.push(`${name} (${type}): ${(e as Error).message}`);
      res.places.push({ name, type, state: "not read" });
    }
  }
  res.finds = [...finds.values()].sort((x, y) => x.where.localeCompare(y.where));
  return res;
}

/** All tables of one object, as rows (column name to value); or why it could not be read. */
async function readObject(api: Api, path: string, id: string): Promise<Record<string, Array<Record<string, unknown>>> | string> {
  type Out = { error?: string; results?: Array<{ columns: string[]; rows: unknown[][] }> };
  const q = async (queries: Array<{ sql: string }>): Promise<Out> => (await api(path, { durable_object_id: id, queries })).result as Out;
  const first = await q([{ sql: TABLES_SQL }]);
  if (first.error) return first.error;
  const tables = (first.results?.[0]?.rows ?? []).map((r) => String(r[0]));
  const out: Record<string, Array<Record<string, unknown>>> = {};
  let open = tables.map((t) => ({ t, offset: 0 }));
  while (open.length) {
    const got = await q(open.map(({ t, offset }) => ({ sql: `SELECT * FROM ${quote(t)} LIMIT ${PAGE} OFFSET ${offset}` })));
    if (got.error) return got.error;
    const next: typeof open = [];
    open.forEach(({ t, offset }, i) => {
      const r = got.results?.[i];
      const rows = (r?.rows ?? []).map((row) => Object.fromEntries((r?.columns ?? []).map((c, j) => [c, row[j]])));
      (out[t] ??= []).push(...rows);
      if (rows.length === PAGE) next.push({ t, offset: offset + PAGE });
    });
    open = next;
  }
  return out;
}

/** What the operator reads: never a value. 0: no content found; 1: content found; 2: not everything was read. */
export function report(r: Result): { text: string; code: 0 | 1 | 2 } {
  const n = (x: number): string => x.toLocaleString("en-US");
  const objects = Object.values(r.objects).reduce((s, x) => s + x, 0);
  const rows = Object.entries(r.rows).filter(([t]) => !/^(r2|kv)\./.test(t)).reduce((s, [, x]) => s + x, 0);
  const lines: string[] = [];
  if (r.finds.length) lines.push(`Content found in ${r.finds.length} ${r.finds.length === 1 ? "place" : "places"} of the Worker "${r.worker}".`);
  else if (r.notRead.length) lines.push(`Not proved: ${r.notRead.length} ${r.notRead.length === 1 ? "place was" : "places were"} not read. No content was found in the rest.`);
  else lines.push(`No content found: the Worker "${r.worker}" holds only codes, hashes, public keys, numbers, short words and sealed names, each in a column that may hold it.`);
  lines.push(`Read: ${n(objects)} objects (${Object.entries(r.objects).map(([k, x]) => `${k} ${n(x)}`).join(", ") || "none"}), ${n(rows)} rows.`);
  for (const f of r.finds) lines.push(`  FOUND ${f.where}: ${f.why} (in ${n(f.objects)} ${f.objects === 1 ? "object" : "objects"})`);
  for (const x of r.notRead) lines.push(`  NOT READ ${x}`);
  lines.push("Places of the Worker:");
  for (const p of r.places) lines.push(`  ${p.name} (${p.type}): ${p.state}`);
  const full = Object.entries(r.rows).filter(([, x]) => x > 0);
  if (full.length) {
    lines.push("Rows by table:");
    for (const [t, x] of full.sort(([a], [b]) => a.localeCompare(b))) lines.push(`  ${t}: ${n(x)}`);
  }
  return { text: `${lines.join("\n")}\n`, code: r.finds.length ? 1 : r.notRead.length ? 2 : 0 };
}
