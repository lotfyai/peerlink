// Directory: the small indexes of the whole relay, spread over many objects of this class (shards.ts says which row is where).
//   hook secret hash  -> owner code
//   invite token hash -> owner code, expiry
//   new codes and requests per IP hash per day (registration abuse)
//   usernames         -> owner code (here, because a name is unique on the whole relay)
//   keyed hashes of mail addresses -> owner code (email.ts; never an address)
//   approximate daily usage counters for GET /stats (one row per day)
// Secrets, tokens and IP addresses are stored only as SHA-256 hashes.
import { DurableObject } from "cloudflare:workers";
import { FREE_PLAN, LEAVE_REASONS, PAID_PLAN, SKELETON_RULE, mailPartOf, normalizeCode, usernameSkeleton, type MailPart } from "@peerlink/protocol";
import { GLOBAL, codeShard, global, keyShard, nameShard, names } from "./shards.ts";
import type { Env } from "./util.ts";
import { limitsFromEnv, netFactor, utcDay } from "./util.ts";
import { dayOf, learn, levelOf, modeOf, periodOf, type Level } from "./month.ts";
import { reservedUsername } from "./usernames.ts";
import type { EmailPlace, EmailState } from "./email.ts";
import { OrgBook, type OrgAsk } from "./org-book.ts";
import { OrgMail, orgMailTables, type OrgMailAnswer } from "./org-mail.ts";

/** The exact numbers of people (weight 1, never sampled): sign-ups, deleted accounts, and the kinds of a deleted account. */
const PEOPLE_KEY = /^(?:sign_ups|sign_ups_test|left|left_test|left_(?:in_10_min|in_1_hour|in_1_day|in_7_days|later|age_unknown|with_contacts|with_chat_app|with_webhook|with_sessions_only|used_nothing|old_client)|left_reason_(?:not_working|only_trying|not_needed|too_hard|privacy|none)|old_client_accounts)$/;
const LEFT_AGE = ["10_min", "1_hour", "1_day", "7_days", "later", "unknown"] as const;
const LEFT_USE = ["contacts", "chat_app", "webhook", "sessions_only", "nothing"] as const;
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
  /** Exact: every sign-up and every deleted account (peerlink uninstall), today and since counted_since. Numbers only. */
  people: {
    sign_ups_today: number;
    left_today: number;
    sign_ups_total: number;
    left_total: number;
    counted_since: string | null;
    /** Of the accounts that were deleted since `details_since`: how long each one lived. */
    left_by_age: Record<(typeof LEFT_AGE)[number], number>;
    /** The same accounts: the most that each one used before it left. */
    left_by_use: Record<(typeof LEFT_USE)[number], number>;
    details_since: string | null;
    /** Accounts that met an answer "update peerlink" (an old peerlink, for example npm's 0.2.x), and of the deleted accounts, those. */
    old_client_accounts: number;
    left_old_client: number;
    /** The row that each person chose at `peerlink uninstall` (none: Skip, no question, or an older peerlink). */
    left_by_reason: Record<(typeof LEAVE_REASONS)[number] | "none", number>;
    /** peerlink's own tests (PEERLINK_TEST_ACCOUNT=1): not in the numbers above. */
    test_sign_ups: number;
    test_left: number;
  };
  counters: Counters;
  plan: Plan;
  /** Of one day: the Free plan's hard limits, or a day's share of what the Paid plan includes. */
  percent_of_plan: { worker_requests: number; durable_object_requests: number; rows_written: number };
  /** The soft stop (month.ts): where the month (Free plan: the day) is now. */
  budget: Level;
  note: string;
}

export type Plan = "free" | "paid";
const planOf = (env: Env): Plan => (modeOf(env) === "free" ? "free" : "paid");
/** One day far above its share of the month: an early word about a flood. (The steps of the month are in month.ts.) */
const DAY_ALERTS = [500];

/** The operator's alerts. Also in the client (onSystemEvent), which never shows a sentence that a relay wrote. */
export const usageText = (percent: number, metric: string): string =>
  `The relay used ${percent}% of one day's share of the month for ${metric} today. If nobody expected that, look who sends so much.`;
export const METRIC_WORDS: Record<Level["metric"], string> = { worker_requests: "Worker requests", object_requests: "Durable Object requests", gb_seconds: "Durable Object time", rows_written: "rows written", dollars: "dollars of EXTRA_USD" };
const ENDS: Record<number, string> = {
  50: "Nothing changes for people yet.",
  70: "Now strangers cannot write to people, and few new people of one network can sign up.",
  85: "Now nobody new can sign up, files stop, and one person has a quarter of the daily amounts.",
  95: "Now webhook events and messages of chat apps stop too.",
  98: "Now new messages and new connections stop.",
};
export const monthText = (l: Level, full: string | null): string =>
  `The relay used ${Math.floor(l.percent)}% of ${l.per === "day" ? "what one day may use" : "the month"} (${METRIC_WORDS[l.metric]}). ${ENDS[l.step]} The ${l.per} starts again on ${dayOf(l)}, 00:00 UTC.${full ? ` At this pace it is full on ${full}.` : ""} To give it more room: EXTRA_USD (docs/CAPACITY.md).`;
/** What else the operator hears about early. The client has its own words for each (app.ts, usage_alert). */
export const WATCH = {
  /** Requests that failed because one object had too much work, moved or restarted. Some a day are normal. */
  busy: { levels: [100, 1000], text: (n: number) => `${n} requests to the relay failed today because an object was too busy. See "Capacity" in docs/CAPACITY.md.` },
  sign_ups: { levels: [1000, 10_000], text: (n: number) => `About ${n} new people signed up at the relay today.` },
} as const;
const DAY_MS = 24 * 3600 * 1000;

/** "unavailable" never says why: taken, retired, reserved and look-alike give the same answer. */
export type ClaimResult = { ok: true } | { ok: false; why: "unavailable" | "final" | "code_limit" | "network_limit"; own?: string };

/**
 * A person chooses one name, one time, and it never changes (owner's decision, 2026-12-17). "retired": its person left peerlink.
 * Nobody else gets it, and silence changes nothing. (The columns "changed" and "seen" are from before and stay 0.)
 */
type NameRow = { name: string; code: string; state: "active" | "retired" | "pending"; since: number };
const NAME_COLUMNS = "name, code, state, since";
const ADD_NAME = "INSERT OR IGNORE INTO usernames (name, skel, rule, code, state, since) VALUES (?, ?, ?, ?, ?, ?)";

/** An address after a change, and after "remove it, I forgot the address": kept for this time. */
const EMAIL_KEEP_MS = 7 * DAY_MS;
/** Mails to one mailbox: nobody can fill a stranger's mailbox. */
const MAILS_TO_HOUR = 3;
const MAILS_TO_DAY = 5;
/** The three parts of the daily budget (limits.ts, mailPartOf). "login" comes with the second computer. */
export type MailHalf = MailPart;
/** "active": checked. "old": replaced, can come back until `until`. "left": the person left peerlink. `until` of an active one: it is removed then. */
type EmailRow = { exact: string; base: string; person: string; state: "active" | "old" | "left"; at: number; until: number };

/** Rows that one object asks from "global" at its first use (the relay before shards.ts had everything there). */
export interface Moved {
  hooks: Array<{ hash: string; code: string }>;
  mcp: Array<{ hash: string; code: string }>;
  invites: Array<{ hash: string; code: string; expires: number }>;
  names: NameRow[];
  left: Array<{ code: string; keys: string }>;
  /** Until this time a mailbox with the older code can still write in "global": one hour after the first object asked. */
  until: number;
}
const LATE_MS = 3600_000;
/** In that hour, one object asks at most this often for what came late. */
const LATE_EVERY_MS = 3000;

export class Directory extends DurableObject<Env> {
  private sql: SqlStorage;
  /** The name of this object (shards.ts). */
  private readonly shard: string;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.shard = ctx.id.name ?? "";
    // Only what this object is for: an object with all tables is 120 KB, and there are many.
    const kind = this.shard.slice(0, 2);
    const of = (...k: string[]) => k.includes(kind) || this.shard === GLOBAL;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS moved (epoch TEXT PRIMARY KEY, until INTEGER NOT NULL) WITHOUT ROWID;`);
    if (of("k-"))
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS hooks (hash TEXT PRIMARY KEY, code TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS mcp (hash TEXT PRIMARY KEY, code TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS invites (hash TEXT PRIMARY KEY, code TEXT NOT NULL, expires INTEGER NOT NULL) WITHOUT ROWID;`);
    if (of("n-"))
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS usernames (
          name TEXT PRIMARY KEY, skel TEXT NOT NULL UNIQUE, rule INTEGER NOT NULL, code TEXT NOT NULL, state TEXT NOT NULL,
          since INTEGER NOT NULL, changed INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;`);
    if (of("c-"))
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS own_names (code TEXT NOT NULL, name TEXT NOT NULL, state TEXT NOT NULL, since INTEGER NOT NULL, PRIMARY KEY (code, name)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS left_codes (code TEXT PRIMARY KEY, keys TEXT NOT NULL) WITHOUT ROWID;`);
    // (A day's counts: the first count of a new day deletes the old ones.)
    if (of("i-", "st")) this.sql.exec(`CREATE TABLE IF NOT EXISTS ip_codes (k TEXT PRIMARY KEY, n INTEGER NOT NULL, day TEXT NOT NULL) WITHOUT ROWID;`);
    if (of("st"))
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, data TEXT NOT NULL, alerted INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS people (k TEXT PRIMARY KEY, n INTEGER NOT NULL, since TEXT NOT NULL) WITHOUT ROWID;`);
    if (this.shard === GLOBAL)
      this.sql.exec(`
        CREATE INDEX IF NOT EXISTS usernames_code ON usernames (code);
        CREATE TABLE IF NOT EXISTS emails (
          exact TEXT PRIMARY KEY, base TEXT NOT NULL, person TEXT NOT NULL, key_version INTEGER NOT NULL,
          state TEXT NOT NULL, at INTEGER NOT NULL, until INTEGER NOT NULL DEFAULT 0, prev TEXT);
        CREATE INDEX IF NOT EXISTS emails_base ON emails (base);
        CREATE INDEX IF NOT EXISTS emails_person ON emails (person);
        CREATE TABLE IF NOT EXISTS mails_to (base TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS mails_to_base ON mails_to (base);
        CREATE TABLE IF NOT EXISTS email_key (id INTEGER PRIMARY KEY, check_hash TEXT NOT NULL);`);
    if (this.shard === GLOBAL) orgMailTables(this.sql);
  }

  // ---------------------------------------------------------------- from one object to many, and the way back

  /** 0: this object did not take its rows yet. */
  private until = 0;
  private askedLate = 0;
  private moving: Promise<void> | null = null;

  /**
   * Before the first answer, this object takes its rows from "global" (one time, for ever). Without them it answers nothing:
   * a name that somebody has must never look free. When "global" does not answer, the request fails and the next one tries again.
   */
  private async ready(): Promise<void> {
    if (this.until) return;
    this.until = this.untilSaved();
    if (this.until) return;
    this.moving ??= global(this.env)
      .exportFor(this.shard)
      .then((r) => {
        this.add(r);
        this.sql.exec("INSERT OR REPLACE INTO moved (epoch, until) VALUES (?, ?)", this.epoch, r.until);
        this.until = r.until;
      })
      .finally(() => (this.moving = null));
    await this.moving;
  }

  private add(r: Moved): void {
    this.ctx.storage.transactionSync(() => {
      for (const h of r.hooks) this.sql.exec("INSERT OR IGNORE INTO hooks (hash, code) VALUES (?, ?)", h.hash, h.code);
      for (const h of r.mcp) this.sql.exec("INSERT OR IGNORE INTO mcp (hash, code) VALUES (?, ?)", h.hash, h.code);
      for (const h of r.invites) this.sql.exec("INSERT OR IGNORE INTO invites (hash, code, expires) VALUES (?, ?, ?)", h.hash, h.code, h.expires);
      for (const n of r.names)
        if (this.shard.startsWith("c-")) this.sql.exec("INSERT OR IGNORE INTO own_names (code, name, state, since) VALUES (?, ?, ?, ?)", n.code, n.name, n.state, n.since);
        else this.sql.exec(ADD_NAME, n.name, usernameSkeleton(n.name), SKELETON_RULE, n.code, n.state, n.since);
      for (const l of r.left) this.sql.exec("INSERT OR IGNORE INTO left_codes (code, keys) VALUES (?, ?)", l.code, l.keys);
    });
  }

  /** After a way back, the older relay wrote new rows in "global": another DIRECTORY_EPOCH makes every object take its rows again. */
  private get epoch(): string {
    return this.env.DIRECTORY_EPOCH || "1";
  }
  private untilSaved(): number {
    return this.sql.exec<{ until: number }>("SELECT until FROM moved WHERE epoch = ?", this.epoch).toArray()[0]?.until ?? 0;
  }

  private early(): boolean {
    return Date.now() <= this.until;
  }

  /** Not found here: in the first hour it can still be in "global" alone. */
  private async late(): Promise<boolean> {
    if (!this.early() || Date.now() - this.askedLate < LATE_EVERY_MS) return false;
    this.askedLate = Date.now();
    this.add(await global(this.env).exportFor(this.shard));
    return true;
  }

  /** In "global": the rows of one object. */
  async exportFor(shard: string): Promise<Moved> {
    const out: Moved = { hooks: [], mcp: [], invites: [], names: [], left: [], until: 1 };
    const part = shard.slice(2);
    if (this.shard !== GLOBAL || !part) return out;
    out.until = this.untilSaved();
    if (!out.until) {
      // (A new relay has nothing to move, and no older mailbox.)
      const any = ["usernames", "hooks", "invites", "mcp", "left_codes"].some((t) => this.sql.exec(`SELECT 1 FROM ${t} LIMIT 1`).toArray().length);
      out.until = any ? Date.now() + LATE_MS : 1;
      this.sql.exec("INSERT INTO moved (epoch, until) VALUES (?, ?)", this.epoch, out.until);
    }
    if (shard.startsWith("k-")) {
      const end = `${part}~`;
      out.hooks = this.sql.exec<{ hash: string; code: string }>("SELECT hash, code FROM hooks WHERE hash >= ? AND hash < ?", part, end).toArray();
      out.mcp = this.sql.exec<{ hash: string; code: string }>("SELECT hash, code FROM mcp WHERE hash >= ? AND hash < ?", part, end).toArray();
      out.invites = this.sql.exec<{ hash: string; code: string; expires: number }>("SELECT hash, code, expires FROM invites WHERE hash >= ? AND hash < ? AND expires > ?", part, end, Date.now()).toArray();
    } else if (shard.startsWith("n-")) {
      for (const n of this.sql.exec<NameRow>(`SELECT ${NAME_COLUMNS} FROM usernames`).toArray()) if ((await nameShard(n.name)) === shard) out.names.push(n);
    } else if (shard.startsWith("c-")) {
      out.names = this.sql.exec<NameRow>(`SELECT ${NAME_COLUMNS} FROM usernames`).toArray().filter((n) => codeShard(n.code) === shard);
      out.left = this.sql.exec<{ code: string; keys: string }>("SELECT code, keys FROM left_codes").toArray().filter((l) => codeShard(l.code) === shard);
    }
    return out;
  }

  /**
   * The same change in "global" too: for the way back to an older relay (DIRECTORY_MIRROR), and in the first hour, so that
   * late() never brings back what was deleted. Afterwards it never delays or stops a request.
   */
  private async write(q: string, ...a: Array<string | number>): Promise<void> {
    this.sql.exec(q, ...a);
    await this.copy(q, ...a);
  }

  private async copy(q: string, ...a: Array<string | number>): Promise<void> {
    if (this.env.DIRECTORY_MIRROR !== "on" && !this.early()) return;
    const copy = Promise.resolve(global(this.env).mirrored(q, a)).catch(() => console.warn('the copy in the object "global" was not written'));
    if (this.early()) await copy;
    else this.ctx.waitUntil(copy);
  }

  /** In "global", from another object of this class only (a Durable Object has no public door). */
  mirrored(q: string, a: Array<string | number>): void {
    if (this.shard === GLOBAL) this.sql.exec(q, ...a);
  }

  // ---------------------------------------------------------------- addresses, by hash (k-..)

  async putHook(hash: string, code: string): Promise<void> {
    await this.ready();
    await this.write("INSERT OR REPLACE INTO hooks (hash, code) VALUES (?, ?)", hash, code);
  }

  async getHook(hash: string): Promise<string | null> {
    return this.owner("hooks", hash);
  }

  async deleteHook(hash: string): Promise<void> {
    await this.ready();
    await this.write("DELETE FROM hooks WHERE hash = ?", hash);
  }

  private async owner(table: "hooks" | "mcp", hash: string): Promise<string | null> {
    await this.ready();
    const find = () => this.sql.exec<{ code: string }>(`SELECT code FROM ${table} WHERE hash = ?`, hash).toArray()[0]?.code ?? null;
    return find() ?? ((await this.late()) ? find() : null);
  }

  // Addresses of session MCPs ("peerlink mcp start"), by hash.
  async putMcp(hash: string, code: string): Promise<void> {
    await this.ready();
    await this.write("INSERT OR REPLACE INTO mcp (hash, code) VALUES (?, ?)", hash, code);
  }

  async getMcp(hash: string): Promise<string | null> {
    return this.owner("mcp", hash);
  }

  async deleteMcp(hash: string): Promise<void> {
    await this.ready();
    await this.write("DELETE FROM mcp WHERE hash = ?", hash);
  }

  /** false: this token is in use. One step, so two links can never get one token. */
  async putInvite(hash: string, code: string, expires: number): Promise<boolean> {
    if (await this.getInvite(hash)) return false;
    if (this.sql.exec("SELECT 1 FROM invites WHERE hash = ? AND expires >= ?", hash, Date.now()).toArray().length) return false;
    await this.write("INSERT OR REPLACE INTO invites (hash, code, expires) VALUES (?, ?, ?)", hash, code, expires);
    // Lazy cleanup of expired invites. Writes only when rows exist.
    await this.write("DELETE FROM invites WHERE expires < ?", Date.now() - 24 * 3600 * 1000);
    return true;
  }

  async getInvite(hash: string): Promise<{ code: string; expires: number } | null> {
    await this.ready();
    const find = () => this.sql.exec<{ code: string; expires: number }>("SELECT code, expires FROM invites WHERE hash = ?", hash).toArray()[0];
    const r = find() ?? ((await this.late()) ? find() : undefined);
    return !r || r.expires < Date.now() ? null : r;
  }

  async deleteInvite(hash: string): Promise<void> {
    await this.ready();
    await this.write("DELETE FROM invites WHERE hash = ?", hash);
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

  /**
   * Count a NEW code for these networks today. "limit": too many today. "work": the work was for a moment with fewer
   * sign-ups (many challenges asked at once): a new challenge names the work of now.
   */
  allowNewCode(nets: string, work: number, few = false): "ok" | "limit" | "work" {
    const all = limitsFromEnv(this.env);
    const l = few ? { ...all, newCodesPerIpDay: Math.ceil(all.newCodesPerIpDay / 10) } : all;
    if (!this.countNets("", nets, l.newCodesPerIpDay, false)) return "limit";
    if (work < l.powBits + powExtraBits(Math.max(0, this.codesToday(nets) - POW_SLACK_CODES), l)) return "work";
    this.countNets("", nets, l.newCodesPerIpDay);
    return "ok";
  }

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

  /**
   * A network tries a name. Its first names and tries of a day need no work; then each claim needs proof of work that grows
   * with the names (and tries) of that network today, so that a talk or a company behind one address is never locked out
   * (audit F-05). "limit": the last guard (`maxUsernamesPerIpDay`). `{ bits }`: this claim needs that work first (nothing
   * is counted). The place for a new name is taken at once, and given back when the name is not free.
   */
  nameTry(nets: string, work = -1): "ok" | "limit" | { bits: number } {
    const l = limitsFromEnv(this.env);
    const hs = nets.split(",");
    const over = (prefix: string, free: number, per: number): number => Math.max(0, ...hs.map((h, i) => Math.floor((this.countOf(prefix + h) - free * netFactor(i)) / (per * netFactor(i)))));
    if (hs.some((h, i) => this.countOf(`name-new:${h}`) >= l.maxUsernamesPerIpDay * netFactor(i) || this.countOf(`name-ip:${h}`) >= 3 * l.maxUsernamesPerIpDay * netFactor(i))) return "limit";
    const busy = hs.some((h, i) => this.countOf(`name-new:${h}`) >= l.newUsernamesPerIpDay * netFactor(i) || this.countOf(`name-ip:${h}`) >= l.usernameTriesPerIpDay * netFactor(i));
    if (busy) {
      const steps = Math.max(over("name-new:", l.newUsernamesPerIpDay, l.usernamesPerExtraPowBit), over("name-ip:", l.usernameTriesPerIpDay, 3 * l.usernamesPerExtraPowBit));
      const bits = l.powBits + Math.min(l.maxUsernamePowBits, steps);
      if (work < bits) return { bits };
    }
    for (const h of hs) {
      this.countToday(`name-ip:${h}`, Infinity);
      this.countToday(`name-new:${h}`, Infinity);
    }
    return "ok";
  }
  nameNotTaken(nets: string): void {
    for (const h of nets.split(",")) this.sql.exec("UPDATE ip_codes SET n = MAX(0, n - 1) WHERE k = ?", `${utcDay()}:name-new:${h}`);
  }

  // ---------------------------------------------------------------- what one code owns (c-..)
  //
  // A username needs two things that no single object can promise: the name is nobody else's (n-.., by its look-alike form),
  // and this code has no other name (c-.., by the code). The order is always: note it here as "pending", take the name there,
  // then "active" here. A stop in the middle leaves "pending"; the next question about this code asks n-.. whose name it is.
  // The requests of one code come one after the other (its mailbox sees to that).

  /** Do these keys fit a code that its person gave up? (Other keys with the same 40 bits can be found with much work.) */
  async keysFit(code: string, keys: string): Promise<boolean> {
    return (await this.leftAs(code, keys)) !== "other";
  }

  /**
   * A code that its person deleted (`peerlink uninstall`) never comes back, also not with its own keys from a backup
   * ("deleted"); other keys with the same code never get it ("other"). Without keys: "deleted" when the person left.
   */
  async leftAs(code: string, keys?: string): Promise<"free" | "deleted" | "other"> {
    await this.ready();
    const find = () => this.sql.exec<{ keys: string }>("SELECT keys FROM left_codes WHERE code = ?", code).toArray()[0]?.keys;
    const left = find() ?? ((await this.late()) ? find() : undefined);
    return left === undefined ? "free" : keys === undefined || left === keys ? "deleted" : "other";
  }

  /**
   * A person left. A code has 40 bits, so other keys with the same code can be found with much work: the hash of the last
   * keys stays, and only these keys can sign up for this code again. So nobody gets the code or its username.
   */
  async codeLeft(code: string, keys: string): Promise<void> {
    await this.namesOf(code);
    await this.write("INSERT INTO left_codes (code, keys) VALUES (?, ?) ON CONFLICT(code) DO UPDATE SET keys = excluded.keys", code, keys);
    this.sql.exec("UPDATE own_names SET state = 'retired' WHERE code = ? AND state = 'active'", code);
    await this.copy("UPDATE usernames SET state = 'retired' WHERE code = ? AND state = 'active'", code);
  }

  private async namesOf(code: string): Promise<NameRow[]> {
    await this.ready();
    const find = () => this.sql.exec<NameRow>(`SELECT ${NAME_COLUMNS} FROM own_names WHERE code = ?`, code).toArray();
    let own = find();
    if (!own.length && (await this.late())) own = find();
    for (const r of own) if (r.state === "pending") await this.claimDone(code, r.name, (await (await names(this.env, r.name)).nameOwner(r.name)) === code);
    return own.some((r) => r.state === "pending") ? find() : own;
  }

  /** The name of this code, or null. */
  async getUsername(code: string): Promise<string | null> {
    return (await this.namesOf(code)).find((x) => x.state === "active")?.name ?? null;
  }

  /** The first step. "take": nothing speaks against it here. "have": it is this code's name (again). "final": this code has another one. */
  async claimStart(code: string, name: string): Promise<{ r: "take" | "have" } | { r: "final"; own: string }> {
    const own = await this.namesOf(code);
    const active = own.find((r) => r.state === "active");
    if (active?.name === name) return { r: "have" };
    // One name, one time. A person who left and comes back with the same keys gets an own name back, and no other one.
    const back = active ? undefined : own.find((r) => r.name === name);
    if (own.length && !back) return { r: "final", own: (active ?? own[0]!).name };
    if (back) {
      this.sql.exec("UPDATE own_names SET state = 'active' WHERE code = ? AND name = ?", code, name);
      await this.copy("UPDATE usernames SET state = 'active' WHERE name = ?", name);
      return { r: "have" };
    }
    this.sql.exec("INSERT OR REPLACE INTO own_names (code, name, state, since) VALUES (?, ?, 'pending', ?)", code, name, Date.now());
    return { r: "take" };
  }

  /** The last step: the name is ours now, or it was not free. */
  async claimDone(code: string, name: string, ours: boolean): Promise<void> {
    if (!ours) return void this.sql.exec("DELETE FROM own_names WHERE code = ? AND name = ? AND state = 'pending'", code, name);
    if (!this.sql.exec("UPDATE own_names SET state = 'active' WHERE code = ? AND name = ? AND state = 'pending'", code, name).rowsWritten) return;
    await this.copy(ADD_NAME, name, usernameSkeleton(name), SKELETON_RULE, code, "active", Date.now());
  }

  // ---------------------------------------------------------------- usernames, one list by look-alike form (n-..)

  /** Take a name for a code, in one step with no wait in it: two people can never both get it. The same code again: it has it. */
  async takeName(name: string, code: string): Promise<boolean> {
    if (reservedUsername(name)) return false;
    await this.nameOwner(name); // (the rows from before are here now)
    this.sql.exec(ADD_NAME, name, usernameSkeleton(name), SKELETON_RULE, code, "active", Date.now());
    const r = this.sql.exec<NameRow>(`SELECT ${NAME_COLUMNS} FROM usernames WHERE skel = ?`, usernameSkeleton(name)).one();
    return r.code === code && r.name === name;
  }

  /** The code that has exactly this name, or null. */
  async nameOwner(name: string): Promise<string | null> {
    await this.ready();
    const find = () => this.sql.exec<NameRow>(`SELECT ${NAME_COLUMNS} FROM usernames WHERE skel = ?`, usernameSkeleton(name)).toArray()[0];
    const r = find() ?? ((await this.late()) ? find() : undefined);
    return r?.name === name ? r.code : null;
  }

  // ---------------------------------------------------------------- email (hashes only, see email.ts)

  /** Is this the key that made the saved hashes? The first key is saved (as a hash) and stays. */
  emailKey(check: string): boolean {
    const have = this.sql.exec<{ check_hash: string }>("SELECT check_hash FROM email_key WHERE id = 1").toArray()[0];
    if (have) return have.check_hash === check;
    this.sql.exec("INSERT INTO email_key (id, check_hash) VALUES (1, ?)", check);
    return true;
  }

  private emailsOf(person: string): EmailRow[] {
    // Ended, of everybody: an old address after its 7 days, and an address that was removed 7 days ago.
    this.sql.exec("DELETE FROM emails WHERE until > 0 AND until <= ?", Date.now());
    return this.sql.exec<EmailRow>("SELECT exact, base, person, state, at, until FROM emails WHERE person = ?", person).toArray();
  }

  emailState(person: string): EmailState {
    const r = this.emailsOf(person).find((x) => x.state === "active");
    return r ? { email: true, at: r.at, ...(r.until ? { off_at: r.until } : {}) } : { email: false };
  }

  /** May this person use this address? `old`: the hash of the old address as typed (null: none typed). */
  emailPlace(person: string, exact: string, base: string, old: string | null): EmailPlace {
    const mine = this.emailsOf(person);
    const active = mine.find((r) => r.state === "active");
    if (active?.exact === exact) {
      // Typed again while it waits to be removed: it stays.
      if (active.until) this.sql.exec("UPDATE emails SET until = 0 WHERE exact = ?", exact);
      return "same";
    }
    if (active && !mine.some((r) => r.state === "old" && r.exact === exact)) {
      if (old === null) return "needs_old";
      if (!this.rightOld(person, active, old)) return this.oldTries(person) ? "old_wrong" : "old_limit";
    }
    return this.emailTaken(person, exact, base) ? "taken" : mine.some((r) => r.exact === exact) ? "back" : "free";
  }

  private rightOld(person: string, active: EmailRow, old: string): boolean {
    // (After 5 wrong ones the right one does not count either, today.)
    return (this.sql.exec<{ n: number }>("SELECT n FROM ip_codes WHERE k = ?", `${utcDay()}:email-old:${person}`).toArray()[0]?.n ?? 0) < 5 && active.exact === old;
  }
  private oldTries(person: string): boolean {
    return this.countToday(`email-old:${person}`, 5);
  }

  /** One mailbox, one username: also "sara+x@" when "sara@" has one. A person who left peerlink gives the exact address free. */
  private emailTaken(person: string, exact: string, base: string): boolean {
    this.emailsOf(person);
    return this.sql
      .exec<EmailRow>("SELECT exact, base, person, state, at, until FROM emails WHERE base = ? AND person != ?", base, person)
      .toArray()
      .some((r) => !(r.state === "left" && r.exact === exact));
  }

  /** The code was right. The old address stays for 7 days: it can come back, and nobody else gets it. False: taken meanwhile. */
  emailSet(person: string, exact: string, base: string, keyVersion: number): boolean {
    if (this.emailTaken(person, exact, base)) return false;
    const now = Date.now();
    const left = this.sql.exec<{ person: string }>("SELECT person FROM emails WHERE exact = ? AND state = 'left'", exact).toArray()[0];
    this.sql.exec("DELETE FROM emails WHERE exact = ?", exact);
    this.sql.exec("UPDATE emails SET state = 'old', until = ? WHERE person = ? AND state = 'active'", now + EMAIL_KEEP_MS, person);
    this.sql.exec("INSERT INTO emails (exact, base, person, key_version, state, at, until, prev) VALUES (?, ?, ?, ?, 'active', ?, 0, ?)", exact, base, person, keyVersion, now, left && left.person !== person ? left.person : null);
    return true;
  }

  /** `exact`: the typed address, removed at once when it is right. null: no address typed, removed in 7 days. */
  emailOff(person: string, exact: string | null): "ok" | "wrong" | "limit" {
    const active = this.emailsOf(person).find((r) => r.state === "active");
    if (!active) return "ok";
    if (exact === null) this.sql.exec("UPDATE emails SET until = ? WHERE exact = ? AND until = 0", Date.now() + EMAIL_KEEP_MS, active.exact);
    else if (this.rightOld(person, active, exact)) this.sql.exec("DELETE FROM emails WHERE exact = ?", active.exact);
    else return this.oldTries(person) ? "wrong" : "limit";
    return "ok";
  }

  /** This person left peerlink. The hash stays, so that the same address can prove later who they are; `forget` deletes it. */
  emailLeft(person: string, forget: boolean): void {
    if (forget) this.sql.exec("DELETE FROM emails WHERE person = ?", person);
    else {
      this.emailsOf(person);
      this.sql.exec("UPDATE emails SET state = 'left' WHERE person = ? AND state = 'active'", person);
    }
  }

  /**
   * One mail more, when every limit allows it (counted in one step). "address": do not send, and do not say it. An org mail
   * has its own part of the day and its own number for a network (a whole office is behind one address); the number for one
   * account and the number for one mailbox are shared with the mails of a username.
   */
  async mailReserve(half: MailHalf, person: string, base: string, ipHash: string): Promise<"ok" | "code" | "network" | "budget" | "address"> {
    const l = limitsFromEnv(this.env);
    const now = Date.now();
    this.sql.exec("DELETE FROM mails_to WHERE at < ?", now - DAY_MS);
    const n = (k: string) => this.sql.exec<{ n: number }>("SELECT n FROM ip_codes WHERE k = ?", `${utcDay()}:${k}`).toArray()[0]?.n ?? 0;
    const [ipKey, ipMax] = half === "org" ? ["mail-org-ip:", l.orgMailsPerIpDay] : ["mail-ip:", l.mailsPerIpDay];
    if (n(`mail-code:${person}`) >= l.mailsPerCodeDay) return "code";
    if (!this.countNets(ipKey, ipHash, ipMax, false)) return "network";
    // Parts: an attack with new addresses leaves the org codes and the logins open, and the other way round.
    if (n(`mail:${half}`) >= mailPartOf(l.mailsPerDay, half)) {
      await this.mailAlert(half, 100);
      return "budget";
    }
    this.countToday(`mail-code:${person}`, Infinity);
    this.countNets(ipKey, ipHash, ipMax);
    // By "base": "sara+1@", "sara+2@" are one person's mailbox.
    const to = this.sql.exec<{ at: number }>("SELECT at FROM mails_to WHERE base = ?", base).toArray();
    if (to.length >= MAILS_TO_DAY || to.filter((r) => r.at > now - 3600_000).length >= MAILS_TO_HOUR) return "address";
    this.sql.exec("INSERT INTO mails_to (base, at) VALUES (?, ?)", base, now);
    await this.mailCount(half);
    return "ok";
  }

  /**
   * A mail of the relay's daily budget (the operator hears at 70%). false: this part of the day is used up, and the mail
   * must not go out. EVERY mail is counted here before it leaves: only so a month stays under what the plan includes.
   */
  async mailCount(half: MailHalf): Promise<boolean> {
    const max = mailPartOf(limitsFromEnv(this.env).mailsPerDay, half);
    if (!this.countToday(`mail:${half}`, max)) {
      await this.mailAlert(half, 100);
      return false;
    }
    const n = this.sql.exec<{ n: number }>("SELECT n FROM ip_codes WHERE k = ?", `${utcDay()}:mail:${half}`).toArray()[0]?.n ?? 0;
    if (n >= 0.7 * max) await this.mailAlert(half, 70);
    return true;
  }

  /** A counted mail of a part did not go out. */
  mailBack(half: MailHalf): void {
    this.sql.exec("UPDATE ip_codes SET n = MAX(0, n - 1) WHERE k = ?", `${utcDay()}:mail:${half}`);
  }

  /** The mail did not go out: this try does not count. */
  mailRefund(half: MailHalf, person: string, base: string, ipHash: string): void {
    const day = utcDay();
    for (const k of [`mail:${half}`, `mail-code:${person}`, ...ipHash.split(",").map((h) => `${half === "org" ? "mail-org-ip:" : "mail-ip:"}${h}`)]) this.sql.exec("UPDATE ip_codes SET n = MAX(0, n - 1) WHERE k = ?", `${day}:${k}`);
    this.sql.exec("DELETE FROM mails_to WHERE rowid = (SELECT MAX(rowid) FROM mails_to WHERE base = ?)", base);
  }

  // ---------------------------------------------------------------- org mails (org-mail.ts)

  private orgMailDesk: OrgMail | undefined;
  private get orgMail(): OrgMail {
    return (this.orgMailDesk ??= new OrgMail({
      sql: this.sql,
      limits: () => limitsFromEnv(this.env),
      countOf: (k) => this.countOf(k),
      countNets: (prefix, nets, max, add) => this.countNets(prefix, nets, max, add),
      countToday: (k, max) => this.countToday(k, max),
      mailCount: () => this.mailCount("org"),
      alert: (level) => this.mailAlert("org", level),
    }));
  }
  /** One org mail more, when every limit allows it (org-mail.ts). */
  orgMailReserve(person: string, base: string, nets: string, o: { work: number; need: number; cleanAccount: boolean }): Promise<OrgMailAnswer> {
    return this.orgMail.reserve(person, base, nets, o);
  }
  /** An org mail did not go out: this try does not count. */
  orgMailRefund(person: string, base: string, nets: string, real: boolean): void {
    this.orgMail.refund(person, base, nets, real);
  }
  /** The right code of an org mail came. */
  orgMailAnswered(base: string, nets: string, day: string): void {
    this.orgMail.answered(base, nets, day);
  }

  /** Once a day for each half and level. */
  private async mailAlert(half: MailHalf, level: 70 | 100): Promise<void> {
    if (!this.countToday(`mail-alert:${half}:${level}`, 1)) return;
    const what = half === "new" ? "mails to new addresses" : half === "org" ? "mails with an org code" : "mails for logins";
    const text = `The relay used ${level}% of today's ${what} (LIMITS mailsPerDay). ${level < 100 ? "At 100%, peerlink sends no more of them until 00:00 UTC." : "peerlink sends no more of them until 00:00 UTC."}`;
    await this.tellOperator(text, { percent: level, metric: half === "new" ? "mails_new" : half === "org" ? "mails_org" : "mails_login", level });
  }

  // ---------------------------------------------------------------- orgs (o-..; org-book.ts)

  private book: OrgBook | undefined;
  /** One door for every question about the members of an org. Only another object of this relay can knock (a Durable Object has no public door). */
  org(ask: OrgAsk): Promise<unknown> {
    return (this.book ??= new OrgBook(this.sql, this.env, this.shard)).run(ask);
  }

  private async tellOperator(text: string, data: Record<string, string | number>): Promise<void> {
    const operator = normalizeCode(this.env.OPERATOR_CODE ?? "");
    const told = operator !== null && (await this.env.MAILBOX.getByName(operator).operatorNotice("usage_alert", text, data).catch(() => false));
    // Nobody to tell: the log is the only place left.
    if (!told) console.warn(`${text} No operator got this alert: set OPERATOR_CODE to the peerlink code of someone who is signed up on this relay.`);
  }

  /** An early sign of a limit, one time a day for each level. */
  private async watch(metric: keyof typeof WATCH, n: number): Promise<void> {
    const level = WATCH[metric].levels.filter((l) => n >= l).pop();
    if (level !== undefined && this.countToday(`alert:${metric}:${level}`, 1)) await this.tellOperator(WATCH[metric].text(Math.floor(n)), { percent: Math.floor(n), metric, level });
  }

  /** Add batched counter deltas (one row per day, so one row written per flush). The answer: where the month is. */
  async addCounters(day: string, deltas: Counters): Promise<Level> {
    const row = this.sql.exec<{ data: string; alerted: number }>("SELECT data, alerted FROM usage WHERE day = ?", day).toArray()[0];
    const data: Counters = row ? (JSON.parse(row.data) as Counters) : {};
    for (const [k, n] of Object.entries(deltas)) if (n) data[k] = (data[k] ?? 0) + n;
    const paid = modeOf(this.env) !== "free";
    const pct = percentages(data, "paid");
    const max = paid ? Math.max(pct.worker_requests, pct.durable_object_requests, pct.rows_written) : 0;
    let alerted = row?.alerted ?? 0;
    const crossed = DAY_ALERTS.filter((l) => max >= l && alerted < l).pop();
    if (crossed) alerted = crossed;
    this.sql.exec("INSERT INTO usage (day, data, alerted) VALUES (?, ?, ?) ON CONFLICT(day) DO UPDATE SET data = excluded.data, alerted = excluded.alerted", day, JSON.stringify(data), alerted);
    // The people, in all: numbers that no day deletes (every sign-up and every deleted account is told, one by one, and a
    // deleted account also as one kind of age and one kind of use).
    // A number only, never who.
    for (const k of Object.keys(deltas))
      if (PEOPLE_KEY.test(k) && deltas[k]) this.sql.exec("INSERT INTO people (k, n, since) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = n + excluded.n", k, deltas[k], day);
    // (The sum of the month needs 31 days.)
    if (!row) this.sql.exec("DELETE FROM usage WHERE day < ?", utcDay(Date.now() - 62 * DAY_MS));
    if (crossed) {
      const which = Object.entries(pct).sort((a, b) => b[1] - a[1])[0]!;
      await this.tellOperator(usageText(Math.floor(which[1]), which[0].replace(/_/g, " ")), { percent: Math.floor(which[1]), metric: which[0], level: crossed, plan: "paid" });
    }
    const level = this.level();
    await this.tellMonth(level);
    await this.watch("busy", data.busy ?? 0);
    await this.watch("sign_ups", data.sign_ups ?? 0);
    return level;
  }

  /** Where the month (Free plan: the UTC day) is now. */
  level(): Level {
    const sum: Counters = {};
    for (const r of this.sql.exec<{ data: string }>("SELECT data FROM usage WHERE day >= ?", utcDay(periodOf(this.env).start)))
      for (const [k, n] of Object.entries(JSON.parse(r.data) as Counters)) sum[k] = (sum[k] ?? 0) + n;
    const day = this.sql.exec<{ data: string }>("SELECT data FROM usage WHERE day = ?", utcDay()).toArray()[0];
    const l = levelOf(this.env, sum, Date.now(), day ? (JSON.parse(day.data) as Counters) : {});
    learn(l);
    return l;
  }

  /** The operator hears each step one time in a period. */
  private async tellMonth(l: Level): Promise<void> {
    if (!l.step) return;
    const month = l.per === "month";
    const { start, end } = month || modeOf(this.env) === "free" ? periodOf(this.env) : { start: Math.floor(Date.now() / DAY_MS) * DAY_MS, end: l.until };
    const key = `${l.per}:${utcDay(start)}`;
    if (this.countOfKey(key) >= l.step) return;
    this.sql.exec("INSERT INTO ip_codes (k, n, day) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n", key, l.step, utcDay(end));
    const at = Date.now() + ((Date.now() - start) * (100 - l.percent)) / l.percent;
    const full = l.percent < 100 && at < end ? utcDay(at) : null;
    await this.tellOperator(monthText(l, full), { percent: Math.floor(l.percent), metric: "month", which: l.metric, level: l.step, per: l.per, until: dayOf(l), ...(full ? { full } : {}) });
  }

  private countOfKey(k: string): number {
    return this.sql.exec<{ n: number }>("SELECT n FROM ip_codes WHERE k = ?", k).toArray()[0]?.n ?? 0;
  }

  stats(day: string): Stats {
    const row = this.sql.exec<{ data: string }>("SELECT data FROM usage WHERE day = ?", day).toArray()[0];
    const counters: Counters = row ? (JSON.parse(row.data) as Counters) : {};
    const all = new Map(this.sql.exec<{ k: string; n: number; since: string }>("SELECT k, n, since FROM people").toArray().map((r) => [r.k, r]));
    const signUps = all.get("sign_ups")?.n ?? 0;
    const left = all.get("left")?.n ?? 0;
    const n = (k: string): number => all.get(k)?.n ?? 0;
    const details = [...all.values()].filter((r) => r.k.startsWith("left_")).map((r) => r.since).sort()[0] ?? null;
    return {
      day,
      people: {
        sign_ups_today: counters.sign_ups ?? 0,
        left_today: counters.left ?? 0,
        sign_ups_total: signUps,
        left_total: left,
        counted_since: all.get("sign_ups")?.since ?? all.get("left")?.since ?? null,
        left_by_age: Object.fromEntries(LEFT_AGE.map((k) => [k, n(`left_${k === "unknown" ? "age_unknown" : k === "later" ? "later" : `in_${k}`}`)])) as Stats["people"]["left_by_age"],
        left_by_use: Object.fromEntries(LEFT_USE.map((k) => [k, n(k === "nothing" ? "left_used_nothing" : `left_with_${k}`)])) as Stats["people"]["left_by_use"],
        details_since: details,
        old_client_accounts: n("old_client_accounts"),
        left_old_client: n("left_old_client"),
        left_by_reason: Object.fromEntries([...LEAVE_REASONS, "none"].map((k) => [k, n(`left_reason_${k}`)])) as Stats["people"]["left_by_reason"],
        test_sign_ups: n("sign_ups_test"),
        test_left: n("left_test"),
      },
      counters,
      plan: planOf(this.env),
      percent_of_plan: percentages(counters, planOf(this.env)),
      budget: this.level(),
      note: "Approximate counters: the Durable Objects report only a sample of what they do (1 of STATS_EVERY), and so does the Worker. people is exact.",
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
