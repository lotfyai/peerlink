// Directory: one global Durable Object with small indexes.
//   hook secret hash  -> owner code
//   invite token hash -> owner code, expiry
//   new codes per IP hash per day (registration abuse)
//   usernames         -> owner code (here, because a name is unique on the whole relay)
//   approximate daily usage counters for GET /stats (one row per day)
// Secrets, tokens and IP addresses are stored only as SHA-256 hashes.
import { DurableObject } from "cloudflare:workers";
import { FREE_PLAN, PAID_PLAN, SKELETON_RULE, normalizeCode, usernameSkeleton } from "@peerlink/protocol";
import type { Env } from "./util.ts";
import { limitsFromEnv, netFactor, utcDay } from "./util.ts";
import { reservedUsername } from "./usernames.ts";

export type Counters = Record<string, number>;

/** Extra proof-of-work bits for the next new code from a network that made `today` codes today. */
export function powExtraBits(today: number, l: { freeCodesPerIpDay: number; codesPerExtraPowBit: number; maxExtraPowBits: number }): number {
  if (today < l.freeCodesPerIpDay) return 0;
  return Math.min(l.maxExtraPowBits, 1 + Math.floor((today - l.freeCodesPerIpDay) / Math.max(1, l.codesPerExtraPowBit)));
}

/** Sign-ups that may end between a challenge and its answer: people of one office at the same moment lose no work. */
const POW_SLACK_CODES = 1;

export interface Stats {
  day: string;
  counters: Counters;
  plan: Plan;
  /** Of one day: the Free plan's hard limits, or a day's share of what the Paid plan includes. */
  percent_of_plan: { worker_requests: number; durable_object_requests: number; rows_written: number };
  hooks: number;
  invites: number;
  note: string;
}

export type Plan = "free" | "paid";
const planOf = (env: { PLAN?: string }): Plan => (env.PLAN === "paid" ? "paid" : "free");
/** Free: before everything stops. Paid: nothing stops, so the operator hears about a day that costs more, and about one far above that. */
const ALERT_LEVELS: Record<Plan, number[]> = { free: [70, 90], paid: [100, 500] };

/** The operator's alert. Also in the client (onSystemEvent), which never shows a sentence that a relay wrote. */
export const usageText = (plan: Plan, percent: number, metric: string): string =>
  plan === "paid"
    ? `The relay used ${percent}% of one day's share of what the Workers Paid plan includes for ${metric}. Nothing stops; Cloudflare charges for what is above the month's amount.`
    : `The relay used ${percent}% of today's Workers Free plan limit for ${metric}. Above 100%, requests fail until 00:00 UTC.`;
const DAY_MS = 24 * 3600 * 1000;

export interface OwnUsername {
  name: string;
  /** When the name can change again (0: now). */
  change_after: number;
  /** A change now is a correction: the first day of this name, and nobody saw it. The old name is then free again. */
  free: boolean;
}

/** "unavailable" never says why: taken, retired, reserved and look-alike give the same answer. */
export type ClaimResult = ({ ok: true } & OwnUsername) | { ok: false; why: "unavailable" | "early" | "code_limit" | "network_limit"; change_after?: number };

/** A name belongs to one person for ever: "retired" is a name that its person left. Nobody else gets it, and silence changes nothing. */
type NameRow = { name: string; code: string; state: "active" | "retired"; since: number; changed: number; seen: number };
const NAME_COLUMNS = "name, code, state, since, changed, seen";

export class Directory extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS hooks (hash TEXT PRIMARY KEY, code TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS invites (hash TEXT PRIMARY KEY, code TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, data TEXT NOT NULL, alerted INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS ip_codes (k TEXT PRIMARY KEY, n INTEGER NOT NULL, day TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usernames (
        name TEXT PRIMARY KEY, skel TEXT NOT NULL UNIQUE, rule INTEGER NOT NULL, code TEXT NOT NULL, state TEXT NOT NULL,
        since INTEGER NOT NULL, changed INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS usernames_code ON usernames (code);
      CREATE TABLE IF NOT EXISTS left_codes (code TEXT PRIMARY KEY, keys TEXT NOT NULL);
    `);
  }

  putHook(hash: string, code: string): void {
    this.sql.exec("INSERT OR REPLACE INTO hooks (hash, code) VALUES (?, ?)", hash, code);
  }

  getHook(hash: string): string | null {
    const r = this.sql.exec<{ code: string }>("SELECT code FROM hooks WHERE hash = ?", hash).toArray()[0];
    return r?.code ?? null;
  }

  deleteHook(hash: string): void {
    this.sql.exec("DELETE FROM hooks WHERE hash = ?", hash);
  }

  putInvite(hash: string, code: string, expires: number): void {
    this.sql.exec("INSERT OR REPLACE INTO invites (hash, code, expires) VALUES (?, ?, ?)", hash, code, expires);
    // Lazy cleanup of expired invites. Writes only when rows exist.
    this.sql.exec("DELETE FROM invites WHERE expires < ?", Date.now() - 24 * 3600 * 1000);
  }

  getInvite(hash: string): { code: string; expires: number } | null {
    const r = this.sql.exec<{ code: string; expires: number }>("SELECT code, expires FROM invites WHERE hash = ?", hash).toArray()[0];
    if (!r || r.expires < Date.now()) return null;
    return r;
  }

  deleteInvitesOf(code: string): void {
    this.sql.exec("DELETE FROM invites WHERE code = ?", code);
  }

  deleteInvite(hash: string): void {
    this.sql.exec("DELETE FROM invites WHERE hash = ?", hash);
  }

  private countOf(k: string): number {
    return this.sql.exec<{ n: number }>("SELECT n FROM ip_codes WHERE k = ?", `${utcDay()}:${k}`).toArray()[0]?.n ?? 0;
  }

  /** New codes today from these networks (ipHash): the largest of /64, half of /56 and a quarter of /48. */
  codesToday(nets: string): number {
    return Math.max(...nets.split(",").map((h, i) => Math.floor(this.countOf(h) / netFactor(i))));
  }

  /** Requests of networks, told by the Worker's isolates: add them, and give the sums of today back. */
  addRequests(list: Array<{ k: string; n: number }>): number[] {
    const day = utcDay();
    return list.map(({ k, n }) => {
      const before = this.countOf(k);
      this.sql.exec("INSERT INTO ip_codes (k, n, day) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = n + excluded.n", `${day}:${k}`, n, day);
      if (!before) this.sql.exec("DELETE FROM ip_codes WHERE day < ?", day);
      return before + n;
    });
  }

  /** When the count was last compared with the real storage. */
  private recounted = 0;

  /** Reserve bytes in the file bucket (the bucket has no size API, so the relay counts). */
  async bytesReserve(n: number, nets = ""): Promise<"ok" | "full" | "network"> {
    // What one network announced today counts, also when the upload never came.
    const hs = nets ? nets.split(",") : [];
    if (hs.some((h, i) => this.countOf(`file:${h}`) + n > limitsFromEnv(this.env).fileBytesPerNetworkDay * 1.01 * netFactor(i))) return "network";
    if (!(await this.reserveOrRecount(n))) return "full";
    if (hs.length) this.addRequests(hs.map((h) => ({ k: `file:${h}`, n })));
    return "ok";
  }

  private async reserveOrRecount(n: number): Promise<boolean> {
    if (this.reserve(n)) return true;
    // Full by the count. A failure between two objects can leave bytes in the count that are not stored any
    // more: add up the real objects (at most every 10 minutes) and try again.
    if (!this.env.FILES || Date.now() - this.recounted < 600_000) return false;
    this.recounted = Date.now();
    let real = 0;
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const l = await this.env.FILES.list({ prefix: "f/", ...(cursor ? { cursor } : {}) });
      for (const o of l.objects) real += o.size;
      if (!l.truncated) {
        this.sql.exec("UPDATE ip_codes SET n = MIN(n, ?) WHERE k = 'bucket:bytes'", real);
        return this.reserve(n);
      }
      cursor = l.cursor;
    }
    return false;
  }

  private reserve(n: number): boolean {
    const used = this.sql.exec<{ n: number }>("SELECT n FROM ip_codes WHERE k = 'bucket:bytes'").toArray()[0]?.n ?? 0;
    // Encrypted bytes are a little more than the files: 1% margin.
    if (used + n > limitsFromEnv(this.env).bucketBytes * 1.01) return false;
    this.sql.exec("INSERT INTO ip_codes (k, n, day) VALUES ('bucket:bytes', ?, '9999-12-31') ON CONFLICT(k) DO UPDATE SET n = n + ?", n, n);
    return true;
  }

  bytesRelease(n: number): void {
    this.sql.exec("UPDATE ip_codes SET n = MAX(0, n - ?) WHERE k = 'bucket:bytes'", n);
  }

  bytesUsed(): number {
    return this.sql.exec<{ n: number }>("SELECT n FROM ip_codes WHERE k = 'bucket:bytes'").toArray()[0]?.n ?? 0;
  }

  /**
   * Count a NEW code for these networks today. "limit": too many today. "work": the work was for a moment with fewer
   * sign-ups (many challenges asked at once): a new challenge names the work of now.
   */
  allowNewCode(nets: string, work: number, code: string, keys: string): "ok" | "limit" | "work" | "other_keys" {
    const l = limitsFromEnv(this.env);
    const left = this.sql.exec<{ keys: string }>("SELECT keys FROM left_codes WHERE code = ?", code).toArray()[0];
    if (left && left.keys !== keys) return "other_keys";
    if (!this.countNets("", nets, l.newCodesPerIpDay, false)) return "limit";
    if (work < l.powBits + powExtraBits(Math.max(0, this.codesToday(nets) - POW_SLACK_CODES), l)) return "work";
    this.countNets("", nets, l.newCodesPerIpDay);
    return "ok";
  }

  /**
   * A person left. A code has 40 bits, so other keys with the same code can be found with much work: the hash of the last
   * keys stays, and only these keys can sign up for this code again. So nobody gets the code or its username.
   */
  codeLeft(code: string, keys: string): void {
    this.sql.exec("INSERT INTO left_codes (code, keys) VALUES (?, ?) ON CONFLICT(code) DO UPDATE SET keys = excluded.keys", code, keys);
  }

  // ---------------------------------------------------------------- usernames

  /** Count one more for each network of ipHash (/64, /56, /48: the limit, 2 and 4 times); false (and not counted) when one is full. */
  private countNets(prefix: string, nets: string, max: number, add = true): boolean {
    const hs = nets.split(",");
    if (hs.some((h, i) => this.countOf(prefix + h) >= max * netFactor(i))) return false;
    if (add) for (const h of hs) this.countToday(prefix + h, Infinity);
    return true;
  }

  /** Count one more of `k` today; false (and not counted) at the limit. */
  private countToday(k: string, max: number): boolean {
    const day = utcDay();
    const key = `${day}:${k}`;
    const n = this.sql.exec<{ n: number }>("SELECT n FROM ip_codes WHERE k = ?", key).toArray()[0]?.n ?? 0;
    if (n >= max) return false;
    this.sql.exec("INSERT INTO ip_codes (k, n, day) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1", key, day);
    if (!n) this.sql.exec("DELETE FROM ip_codes WHERE day < ?", day);
    return true;
  }

  private namesOf(code: string): NameRow[] {
    return this.sql.exec<NameRow>(`SELECT ${NAME_COLUMNS} FROM usernames WHERE code = ?`, code).toArray();
  }

  /** A typing mistake (also in a changed name): the first day of this name, and no other person saw it. */
  private correctable(r: NameRow): boolean {
    return Date.now() - r.since < DAY_MS && !r.seen;
  }

  private ownName(r: NameRow): OwnUsername {
    const free = this.correctable(r);
    return { name: r.name, free, change_after: free || !r.changed ? 0 : r.changed + limitsFromEnv(this.env).usernameChangeMs };
  }

  /** The name of this code, or null. */
  getUsername(code: string): OwnUsername | null {
    const r = this.namesOf(code).find((x) => x.state === "active");
    return r ? this.ownName(r) : null;
  }

  /** These people show their names to each other now (an accepted invite): from here on a name is never free again. */
  namesShown(codes: string[]): void {
    for (const code of codes) this.sql.exec("UPDATE usernames SET seen = 1 WHERE code = ? AND seen = 0", code);
  }

  /** Claim or change a username, in one step with no wait in it: two people can never both get a name. */
  claimUsername(code: string, name: string, ipHash: string): ClaimResult {
    const l = limitsFromEnv(this.env);
    const now = Date.now();
    const own = this.namesOf(code);
    const active = own.find((r) => r.state === "active");
    if (active?.name === name) return { ok: true, ...this.ownName(active) };
    if (!this.countToday(`name-code:${code}`, l.usernameTriesPerCodeDay)) return { ok: false, why: "code_limit" };
    if (!this.countNets("name-ip:", ipHash, l.usernameTriesPerIpDay)) return { ok: false, why: "network_limit" };
    const skel = usernameSkeleton(name);
    const hit = this.sql.exec<NameRow>(`SELECT ${NAME_COLUMNS} FROM usernames WHERE skel = ?`, skel).toArray()[0];
    // (The reserved list can grow: a person's own name is never taken away by it.)
    if (hit ? hit.code !== code : reservedUsername(name)) return { ok: false, why: "unavailable" };
    const correction = active !== undefined && this.correctable(active);
    // A change: from one name to another, also with "off" between them. Back to an own old name with none now: no change.
    const change = own.length > 0 && !correction && !(hit && !active);
    const changed = Math.max(0, ...own.map((r) => r.changed));
    if (change && changed && changed + l.usernameChangeMs > now) return { ok: false, why: "early", change_after: changed + l.usernameChangeMs };
    if (!this.countNets("name-new:", ipHash, l.newUsernamesPerIpDay)) return { ok: false, why: "network_limit" };
    if (hit) this.sql.exec("DELETE FROM usernames WHERE skel = ?", skel);
    if (active && active.name !== hit?.name) this.leave(active);
    const row: NameRow = { name, code, state: "active", since: hit?.since ?? now, changed: change ? now : changed, seen: hit?.seen ?? 0 };
    this.sql.exec("INSERT INTO usernames (name, skel, rule, code, state, since, changed, seen) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)", name, skel, SKELETON_RULE, code, row.since, row.changed, row.seen);
    return { ok: true, ...this.ownName(row) };
  }

  /** The owner gives the name up, or leaves peerlink. */
  releaseUsername(code: string): void {
    for (const r of this.namesOf(code)) if (r.state === "active") this.leave(r);
  }

  /** Retired for ever; only a correction makes the old name free. */
  private leave(r: NameRow): void {
    if (this.correctable(r)) this.sql.exec("DELETE FROM usernames WHERE name = ?", r.name);
    else this.sql.exec("UPDATE usernames SET state = 'retired' WHERE name = ?", r.name);
  }

  /** Add batched counter deltas (one row per day, so one row written per flush). */
  async addCounters(day: string, deltas: Counters): Promise<void> {
    const row = this.sql.exec<{ data: string; alerted: number }>("SELECT data, alerted FROM usage WHERE day = ?", day).toArray()[0];
    const data: Counters = row ? (JSON.parse(row.data) as Counters) : {};
    for (const [k, n] of Object.entries(deltas)) if (n) data[k] = (data[k] ?? 0) + n;
    const plan = planOf(this.env);
    const pct = percentages(data, plan);
    const max = Math.max(pct.worker_requests, pct.durable_object_requests, pct.rows_written);
    let alerted = row?.alerted ?? 0;
    const crossed = ALERT_LEVELS[plan].filter((l) => max >= l && alerted < l).pop();
    if (crossed) alerted = crossed;
    this.sql.exec("INSERT INTO usage (day, data, alerted) VALUES (?, ?, ?) ON CONFLICT(day) DO UPDATE SET data = excluded.data, alerted = excluded.alerted", day, JSON.stringify(data), alerted);
    if (!row) this.sql.exec("DELETE FROM usage WHERE day < ?", utcDay(Date.now() - 14 * 24 * 3600 * 1000));
    if (crossed) {
      const which = Object.entries(pct).sort((a, b) => b[1] - a[1])[0]!;
      const text = usageText(plan, Math.floor(which[1]), which[0].replace(/_/g, " "));
      const operator = normalizeCode(this.env.OPERATOR_CODE ?? "");
      const told =
        operator !== null &&
        (await this.env.MAILBOX.getByName(operator)
          .operatorNotice("usage_alert", text, { percent: Math.floor(which[1]), metric: which[0], level: crossed, plan })
          .catch(() => false));
      // Nobody to tell: the log is the only place left.
      if (!told) console.warn(`${text} No operator got this alert: set OPERATOR_CODE to the peerlink code of someone who is signed up on this relay.`);
    }
  }

  stats(day: string): Stats {
    const row = this.sql.exec<{ data: string }>("SELECT data FROM usage WHERE day = ?", day).toArray()[0];
    const counters: Counters = row ? (JSON.parse(row.data) as Counters) : {};
    const hooks = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hooks").one().n;
    const invites = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM invites WHERE expires >= ?", Date.now()).one().n;
    return {
      day,
      counters,
      plan: planOf(this.env),
      percent_of_plan: percentages(counters, planOf(this.env)),
      hooks,
      invites,
      note: "Approximate: each Worker isolate and Durable Object sends its counts about once a minute; counts kept only in memory are lost when it is evicted.",
    };
  }
}

/** Durable Object requests as billed: incoming WebSocket messages count 20:1. */
export function percentages(c: Counters, plan: Plan = "free"): Stats["percent_of_plan"] {
  const has = plan === "paid" ? PAID_PLAN : FREE_PLAN;
  const doReq = (c.do_requests ?? 0) + (c.ws_messages ?? 0) / 20;
  const r = (n: number, max: number) => Math.round((n / max) * 1000) / 10;
  return {
    worker_requests: r(c.worker_requests ?? 0, has.workerRequests),
    durable_object_requests: r(doReq, has.doRequests),
    rows_written: r(c.rows_written ?? 0, has.rowsWritten),
  };
}
