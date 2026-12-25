// Mailbox: one Durable Object per code (getByName(code)), SQLite storage.
// Holds the WebSockets of that code's sessions (Hibernation API), stores
// ciphertext envelopes until the session acks them, and pushes new ones
// immediately. The Mailbox never sees plaintext of peer messages. It creates
// system envelopes itself and seals them to the owner's key at once. A webhook request is passed on to the open session
// and never stored (hooks.ts).
import { DurableObject } from "cloudflare:workers";
import {
  CONTROL_SESSION,
  LEAVE_REASONS,
  FILE_PIECE_BYTES,
  ULID_RE,
  OUTSIDE_FILE_EXTRA,
  CHALLENGE_TTL_MS,
  CLOSE,
  INSTANCE_RE,
  REQUEST_MAX_SKEW_MS,
  deriveCode,
  envelopeBytes,
  fromB64,
  isCode,
  isSessionName,
  ab,
  isSessionTarget,
  keysFromB64,
  leadingZeroBits,
  nameWork,
  powInput,
  originOf,
  randomToken,
  rotateMessage,
  sealBox,
  splitTarget,
  toB64,
  ulid,
  usernameOf,
  utf8,
  validateEnvelope,
  wsAuthMessage,
  type Envelope,
  type Limits,
  type SendResult,
  type SystemPlain,
} from "@peerlink/protocol";
import { RelayError, isYoung, limitsFromEnv, netFactor, parseRelayError, passFor, sha256Hex, utcDay, verifyEd25519, type Env, SETUP_LINE } from "./util.ts";
import { EmailDesk, type EmailState } from "./email.ts";
import { OrgDesk, codeColumns } from "./org.ts";
import { again, codes, global, keys as addresses, names, nets as networks, stats } from "./shards.ts";
import { FILE_SIGNING, HookPass, SIGNING_KINDS, answerMs, backMs, closedAnswer, helperAnswer, limitAnswer, noAnswer, outsideAnswer, type HookAnswer, type HookHeaders, type SigningKind } from "./hooks.ts";
import { STRICT_KINDS, WIDE_AFTER, pauseMs, paused as pausedSentence, type Learned, type Verdict } from "./hook-gate.ts";
import { ChatApps, type AddrInfo, type AppAuth, type LinkInfo, type ReadAnswer, type SendAnswer, type SharedSession } from "./chat-apps.ts";
import { ALL, FILES, LESS_FOR_ONE, NEW_PEOPLE, STRANGERS, learn, levelNow, modeOf, sentence, stepNow, type Level, type Step } from "./month.ts";

export interface Attachment {
  state: "auth" | "ok";
  code: string;
  /** Session name. */
  session: string;
  /** Random id of the helper process; several live sessions may share a name. */
  instance: string;
  machine: string;
  folder: string;
  nonce: string;
  origin: string;
  /** Connect time, then login time. */
  at: number;
  /** The networks of this connection as daily hashes (the Worker says it, never the client). */
  net?: string;
  /** busy | idle | waiting_permission, reported by the helper (kept here, not in SQLite: no rows written). */
  status?: string;
  status_since?: number;
  /** The helper said goodbye before closing: a normal session end. */
  bye?: boolean;
  /** Messages that this session confirmed in the last hour: when it closes, their senders hear it. Here, so it costs no row. */
  got?: Array<{ id: string; from: string; session: string | null; at: number }>;
  /** Today's counts of this code (dayChanged). */
  day?: { day: string; n: Partial<Record<DayKind, number>> };
  /** Its helper has the file of the chat apps (it said a list of them, also an empty one): it can take a sign-in. */
  chat?: 1;
  /** The next check if a session that works on a message is still there. */
  check?: { at: number; step: number };
  /** A login with many waiting messages: the last one that was pushed, until all of them are. */
  pushed?: number;
}

export interface Keys {
  code: string;
  sign_pk: string;
  box_pk: string;
}

export interface SessionInfo {
  /** Value to put in the envelope "session" field to reach it. */
  target: string;
  session: string;
  instance: string | null;
  machine: string | null;
  folder: string | null;
  online: boolean;
  last_active: number | null;
}

export type DeliverResult = SendResult & { choices?: SessionInfo[] };

/** What the service hears for one request to a webhook address, and what the Worker learns from it (hook-gate.ts). */
export type HookResult = HookAnswer & { learn?: Learned };

/** Who sends a webhook request, as the Worker saw it: daily hashes of the source and of its wider network, and the services whose published networks hold it. */
export interface HookFrom {
  id: string;
  wide: string;
  svcs: string[];
  /** A service's network with no id of the sender's webhook (hook-gate.ts Source.shared): never paused; only real events count. */
  shared?: boolean;
}
const NO_SOURCE: HookFrom = { id: "", wide: "", svcs: [] };

export interface DeliverOpts {
  /** The sender reached its daily limit of new contact requests. */
  noNewRequests?: boolean;
  /** Session target the sender would like when the envelope says "any session". */
  prefer?: string | null;
  /** Sender's session (for notices back to it). */
  fromSession?: string | null;
  /** How long an open session has to confirm, when the sender must not learn that it is open. */
  waitMs?: number;
  /** The networks the sender writes from, as daily hashes (for contact requests). */
  net?: string;
  /** The org of the sender, for a hidden notice only. The sender's mailbox says it (the relay's code), never a client. */
  org?: string;
}

/** What the person who accepts a link gets about its owner. `username`: null for none; absent on a relay with no usernames. */
type InviteOwner = Keys & { payload: string; username?: string | null; name?: string };

type UsernameAnswer = { username: string | null };

const MAX_INVITE_HOURS = 24 * 7;
/** A display name of an invite, sealed with the link's secret (base64, at most 200 characters), or null. */
const sealedName = (v: unknown): string | null => (typeof v === "string" && v.length >= 56 && v.length <= 200 && /^[A-Za-z0-9+/]+={0,2}$/.test(v) ? v : null);
/** A file between two sessions, in pieces through the open connections (fileWant). */
const PIECE_B64 = Math.ceil(FILE_PIECE_BYTES / 3) * 4;
/** The pieces of one file between people: as many as its largest size takes (limits.peerFileBytes). */
const maxPieces = (bytes: number): number => Math.ceil(bytes / FILE_PIECE_BYTES) + 1;
const OLD_FILES = `update peerlink: files go straight between the two sessions now, and this server keeps none. Run in a terminal: ${SETUP_LINE}`;
/** The small marks of one person (see mark): how many at most, how many a login works on, and how long one lives. */
const MAX_MARKS = 200;
const MARKS_AT_LOGIN = 50;
const MARK_MS = 7 * 24 * 3600 * 1000;
/** Files that one request can refuse: the most that one person sends in a day. */
const MAX_REJECT = 50;

const keysHash = (k: { sign_pk: string; box_pk: string }): Promise<string> => sha256Hex(`${k.sign_pk}\n${k.box_pk}`);
const DAY_MS = 24 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;
/** A session that did not connect for this long is forgotten (its random id and last-seen time). */
const SESSION_KEEP_MS = 30 * DAY_MS;

/** What only the operator's code can ask about an org (org.ts). */
const ORG_OPERATOR = ["org_close", "org_open", "org_reset", "org_remove", "org_sweep"];

/** Ops a client may run through POST /op with a signed request (no WebSocket needed). */
export const HTTP_OPS = new Set([
  "send",
  "unregister",
  "list_sessions",
  "allow",
  "block",
  "unblock",
  "list_requests",
  "accept_request",
  "rotate_keys",
  "whoami",
  "create_invite",
  "cancel_invite",
  "accept_invite",
  "get_status",
  "set_shares",
  "shared_list",
  "username_claim",
  "username_get",
  "email_start",
  "email_code",
  "email_get",
  "email_off",
  "org_start",
  "org_get",
  "org_list",
  "org_leave",
  "org_prove",
  ...ORG_OPERATOR,
]);

function str(v: unknown, name: string, max = 4096): string {
  if (typeof v !== "string" || v.length === 0 || v.length > max) throw new RelayError(400, "bad_request", `${name} must be a string`);
  return v;
}

function codeArg(v: unknown, name = "code"): string {
  if (!isCode(v)) throw new RelayError(400, "bad_request", `${name} must be a code`);
  return v;
}

function closeQuietly(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    /* already closed */
  }
}

function label(v: string | null, max = 64): string {
  return (v ?? "").replace(/[^\p{L}\p{N} ._-]/gu, "").slice(0, max);
}


/** One session open in two windows: the newest connection. */
const newestOf = <T extends { a: Attachment }>(m: T[]): T | null => [...m].sort((x, y) => y.a.at - x.a.at)[0] ?? null;


/** What one code may do in one UTC day (limits.ts): one row in this mailbox. */
type DayKind = "messages" | "receipts" | "bytes" | "ops" | "logins" | "frames" | "hooks" | "hookBytes" | "calls" | "file_bytes";
const DAY_WORDS: Record<DayKind, string> = {
  messages: "messages", receipts: "receipts", bytes: "data in messages", ops: "peerlink actions", logins: "connections", frames: "requests", hooks: "webhook events", hookBytes: "data in webhook events", calls: "requests to other people", file_bytes: "data in files",
};

/** Operations that only read: they cost no row and do not count for opsPerDay. (Messages, receipts and changed share lists have their own counts.) */
const READS = new Set(["send", "list_sessions", "list_requests", "whoami", "stats", "get_status", "shared_list", "list_hooks", "file_put_status", "unregister", "_http", "mcp_list", "mcp_state", "mcp_answer", "set_shares"]);

/** Cloudflare takes at most 100 values in one statement: long lists go in parts. */
export const parts = <T>(list: T[], n = 90): T[][] => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));

/** Refused logins in one hour before the helper is told to wait (refuseLogin). */
const REFUSED_LOGINS = 5;

/** See tellWork. */
const WORK_PART = 100;

/** See inSameTime. */
const QUIET_MS = 250;

/** What a login gets at once from a full mailbox. The rest follows when the helper confirmed this part: 2,000 long messages do not fit in this object's memory. */
const PUSH_BYTES = 4_000_000;
const PUSH_MAX = 200;

export class MailboxBase extends DurableObject<Env> {
  protected sql: SqlStorage;
  protected limits: Limits;
  private keyCache: Keys | null | undefined;
  /** Does this object have its tables? A code that nobody registered has none, and stores nothing. */
  private open = false;
  /** Send times of this sender in the last minute (in memory; resets on eviction). */
  private sendTimes: number[] = [];
  /** Cached alarm time: undefined = not loaded. */
  private alarmAt: number | null | undefined;
  protected probes = new Map<string, (ok: boolean) => void>();


  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const real = ctx.storage.sql;
    // Count rows written by every statement (rowsWritten is final right after exec).
    this.open = real.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0;
    this.sql = new Proxy(real, {
      get: (t, prop) => {
        if (prop === "exec") {
          return (q: string, ...args: SqlStorageValue[]) => {
            // Every way in ends here for a made-up code: no table, so no row and no stored object.
            if (!this.open) throw new RelayError(404, "unknown_code", "this code is not registered");
            const c = t.exec(q, ...args);
            if (c.rowsWritten) {
              this.written += c.rowsWritten;
              this.count("rows_written", c.rowsWritten);
            }
            return c;
          };
        }
        const v = Reflect.get(t, prop) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    this.limits = limitsFromEnv(env);
    if (this.open) this.migrate();
    // Keepalive: clients send WebSocket protocol ping frames. The runtime answers
    // them without waking this object, so no auto-response string is needed.
  }

  /**
   * "WITHOUT ROWID": a table with a text key is then one tree and not two, so a row costs one written row and not two, and an
   * empty mailbox is smaller. (A mailbox from before keeps its tables; the same statements work on both.)
   */
  protected migrate(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS envelopes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, session TEXT, instance TEXT,
        from_code TEXT, from_session TEXT, ts INTEGER NOT NULL, pushed_at INTEGER, body TEXT NOT NULL);
      -- (Before 0.3.0 a message of a stranger waited here. It goes to an open helper now, or nowhere: passRequest.)
      DROP TABLE IF EXISTS requests;
      -- The small mark (see mark()): "peer has a notice for this person" (in), or "this person has one for peer" (out). Two
      -- codes and a time: no content, and not which notice.
      CREATE TABLE IF NOT EXISTS marks (peer TEXT NOT NULL, dir TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (peer, dir)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS contacts (code TEXT PRIMARY KEY, state TEXT NOT NULL, ts INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS counters (k TEXT PRIMARY KEY, n INTEGER NOT NULL, exp INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS seen_sigs (h TEXT PRIMARY KEY, exp INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS sessions (name TEXT PRIMARY KEY, instance TEXT, machine TEXT, folder TEXT, last_seen INTEGER NOT NULL, state TEXT, since INTEGER, wip_next INTEGER, wip_step INTEGER) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS invites (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL, payload TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS invites_used (hash TEXT PRIMARY KEY, code TEXT NOT NULL, payload TEXT NOT NULL, expires INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS hooks (
        name TEXT PRIMARY KEY, hash TEXT NOT NULL, prev_hash TEXT, prev_until INTEGER, session TEXT NOT NULL,
        signing TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, last_event INTEGER,
        any_network INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
      DROP TABLE IF EXISTS files_out;
      DROP TABLE IF EXISTS files_in;
      DROP TABLE IF EXISTS file_tokens;
      DROP TABLE IF EXISTS mcp_doors;
      DROP TABLE IF EXISTS mcp_apps;
      DROP TABLE IF EXISTS mcp_new;
      DROP TABLE IF EXISTS mcp_can;
      DROP TABLE IF EXISTS mcp_pairs;
      DROP TABLE IF EXISTS mcp_msgs;
      DROP TABLE IF EXISTS mcp_answers;
      DROP TABLE IF EXISTS mcp_links;
      CREATE TABLE IF NOT EXISTS strangers (code TEXT PRIMARY KEY, net TEXT NOT NULL, ts INTEGER NOT NULL, blocked INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS mail_code (
        id INTEGER PRIMARY KEY, exact TEXT NOT NULL, base TEXT NOT NULL, hash TEXT NOT NULL, tries INTEGER NOT NULL,
        until INTEGER NOT NULL, sent INTEGER NOT NULL, old_enc TEXT);
    `);
    // (0.3.0: an accepted invite is a small row, not a notice that waits; see acceptInvite.)
    const usedCols = new Set(this.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('invites_used')").toArray().map((c) => c.name));
    for (const [col, type] of [["theirs", "TEXT"], ["sign_pk", "TEXT"], ["box_pk", "TEXT"], ["relay", "TEXT"], ["username", "TEXT"], ["their_name", "TEXT"], ["at", "INTEGER"], ["seen", "INTEGER NOT NULL DEFAULT 0"], ["at_check", "TEXT"]] as const)
      if (!usedCols.has(col)) this.sql.exec(`ALTER TABLE invites_used ADD COLUMN ${col} ${type}`);
    // (The display name of an invite, sealed with the link's secret: only who has the link can open it.)
    if (!this.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('invites')").toArray().some((c) => c.name === "name")) this.sql.exec("ALTER TABLE invites ADD COLUMN name TEXT");
    this.forgetHookSecrets();
  }

  /**
   * A mailbox from before 0.3.0 held, for each webhook, the signing secret of the service, the webhook's address sealed for
   * its owner, and a list of the events that came. Nothing of that is stored any more: the columns and the list go, one time.
   * (The secret and the address are on the owner's computer, where they were from the start.)
   */
  private forgetHookSecrets(): void {
    const made = this.sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'hooks'").toArray()[0]?.sql ?? "";
    for (const column of ["signing_secret", "secret_sealed", "instruction_sealed", "header", "ts_header", "allow_text", "extra_fields"]) if (new RegExp(`\\b${column}\\b`).test(made)) this.sql.exec(`ALTER TABLE hooks DROP COLUMN ${column}`);
    if (this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hook_dedupe'").toArray().length) this.sql.exec("DROP TABLE hook_dedupe; DELETE FROM meta WHERE k LIKE 'hook_refused:%'");
    // (0.3.0: "any network may send". A GitLab webhook from before can be one of a company's own server: it stays open to all.)
    if (made && !/\bany_network\b/.test(made)) {
      this.sql.exec("ALTER TABLE hooks ADD COLUMN any_network INTEGER NOT NULL DEFAULT 0");
      this.sql.exec("UPDATE hooks SET any_network = 1 WHERE signing = 'gitlab'");
    }
  }

  /** Rows written since this object is in memory (what a request costs; the tests measure it). */
  protected written = 0;

  /** Count one billed request. */
  protected req(kind: "do_requests" | "ws_messages" = "do_requests"): void {
    this.count(kind, 1);
  }

  /**
   * For /stats and the operator's alerts: 1 of `every` counts goes to the one object that adds them up, with the weight
   * `every`. So the sum is right on average, and the shared object hears almost nothing. No timer here: a waiting timer keeps
   * this object in memory, and that costs more than everything else it does.
   */
  protected count(kind: string, n: number, weight?: number): void {
    // (A made-up code counts nothing: a flood of them would reach the shared object.)
    if (!this.open || this.env.STATS === "off") return;
    const every = weight ?? Math.max(1, Number(this.env.STATS_EVERY) || (modeOf(this.env) === "free" ? 20 : 500));
    if (Math.random() * every >= 1) return;
    this.sample[kind] = (this.sample[kind] ?? 0) + n * every;
    if (this.sampleGoes) return;
    this.sampleGoes = true;
    this.soon(() => {
      const deltas = { ...this.sample, do_requests: (this.sample.do_requests ?? 0) + 1 };
      [this.sample, this.sampleGoes] = [{}, false];
      this.ctx.waitUntil(Promise.resolve(stats(this.env).addCounters(utcDay(), deltas)).then(learn).catch(() => {}));
    });
  }
  private sample: Record<string, number> = {};
  private sampleGoes = false;

  /** After the synchronous part that runs now: several changes at one moment become one write. */
  private soon(f: () => void): void {
    queueMicrotask(() => {
      try {
        f();
      } catch (e) {
        console.error("a late write failed", e);
      }
    });
  }

  // ---------------------------------------------------------------- one code, one day

  /** `to`: messages to each person today. */
  private day: { day: string; n: Partial<Record<DayKind, number>>; to?: Record<string, number> } | null = null;

  /** Count `n` for today. An error with one sentence when the day is used up (then nothing is counted). */
  protected spend(kind: DayKind, n: number, max: number): void {
    const day = this.today();
    // Near the end of the month (month.ts) one person gets a quarter, so that it is enough for everybody. (Coming in stays possible.)
    if (n > 0 && kind !== "logins" && stepNow() >= LESS_FOR_ONE) max = Math.ceil(max / 4);
    const used = day.n[kind] ?? 0;
    if (n > 0 && Number.isFinite(max) && (kind === "calls" || kind === "frames") && this.netOver === day.day) throw new RelayError(429, "rate_limited", "this network did too much on the peerlink server today. It starts again at 00:00 UTC");
    if (used + n > max) throw new RelayError(429, "rate_limited", `you reached the most ${DAY_WORDS[kind]} for today (${max.toLocaleString("en-US")}). It starts again at 00:00 UTC`);
    const before = MailboxBase.work(day.n);
    day.n[kind] = Math.max(0, used + n);
    // (A frame is a twentieth of a request: a row for each 30 of them would cost more than it protects.)
    this.dayChanged(kind === "frames" ? 0.1 : 1);
    if (Math.floor(MailboxBase.work(day.n) / WORK_PART) > Math.floor(before / WORK_PART)) this.tellWork(day.day);
  }

  /** What this code cost today inside its mailbox, in paid requests. */
  private static work(n: Partial<Record<DayKind, number>>): number {
    return (n.calls ?? 0) + (n.frames ?? 0) / 20;
  }
  /** The day on which the network of this person used up its work. */
  private netOver = "";
  /** Each 100 of them go to the count of the network: somebody with many codes is one network. */
  private tellWork(day: string): void {
    const net = newestOf(this.sockets())?.a.net;
    const max = this.limits.networkWorkPerDay;
    if (!net || max <= 0) return;
    const hs = net.split(",");
    this.ctx.waitUntil(
      Promise.resolve(networks(this.env, net).addRequests(hs.map((h) => ({ k: `work:${h}`, n: WORK_PART }))))
        .then((sums) => void (sums.some((s, i) => s > max * netFactor(i)) && (this.netOver = day)))
        .catch(() => {}),
    );
  }

  /** The mailbox of another person, for something that this code asked for. */
  protected other(code: string): ReturnType<Env["MAILBOX"]["getByName"]> {
    this.spend("calls", 1, this.limits.callsPerDay);
    return this.env.MAILBOX.getByName(code);
  }

  /**
   * Stops what does not go any more at this point of the month. This isolate hears the step with each login and with each report
   * of its counts; one that heard nothing for hours asks at 1 of 50 of these moments.
   */
  private async month(from: Step, what: string): Promise<void> {
    if (modeOf(this.env) === "off") return;
    if (Date.now() >= levelNow().fresh && Math.random() < 0.02) learn(await Promise.resolve(stats(this.env).level()).catch(() => null));
    if (stepNow() >= from) throw new RelayError(503, "server_limit", sentence(what));
  }

  private today(): NonNullable<MailboxBase["day"]> {
    const today = utcDay();
    if (this.day?.day !== today) {
      const saved = JSON.parse(this.getMeta("day") ?? "null") as MailboxBase["day"];
      this.day = saved?.day === today ? saved : { day: today, n: {} };
      // A connection remembers the newest counts while this object sleeps.
      for (const { a } of this.sockets())
        if (a.day?.day === today)
          for (const [k, n] of Object.entries(a.day.n) as Array<[DayKind, number]>)
            if (n > (this.day.n[k] ?? 0)) [this.day.n[k], this.dayNew] = [n, Math.max(this.dayNew, 1)];
    }
    return this.day;
  }

  /**
   * The counts are in memory, and after each event in the newest connection (Cloudflare keeps that while this object sleeps): no
   * row. A row is written after 30 counts, when a session ends, and for a request without a connection. So a counter is never
   * forgotten by waiting, and a stop of this object forgets at most 29 counts.
   */
  private dayChanged(weight = 1): void {
    this.dayNew += weight;
    if (this.dayWaits) return;
    this.dayWaits = true;
    this.soon(() => {
      this.dayWaits = false;
      const s = this.open && this.dayNew < 30 ? newestOf(this.sockets()) : null;
      if (s && this.day) s.ws.serializeAttachment({ ...s.a, day: { day: this.day.day, n: this.day.n } });
      else this.saveDay();
    });
  }
  private dayNew = 0;
  private dayWaits = false;
  private saveDay(): void {
    if (!this.open || !this.day || !this.dayNew) return;
    this.dayNew = 0;
    this.setMeta("day", JSON.stringify(this.day));
  }

  /**
   * Operator alerts (from the Directory and the org objects). An open helper of the operator hears it at once, and nothing
   * keeps it. Nobody open: a usage alert waits as numbers and short words only (which limit, which percent; no text), at most
   * 20, until the operator's next login (alertsAtLogin); any other alert is not kept (false: the caller writes its log line).
   */
  async operatorNotice(event: string, text: string, data: Record<string, string | number>): Promise<boolean> {
    this.req();
    if (!this.keys()) return false;
    if (this.sockets().length) {
      await this.tell(event, text, data, null);
      return true;
    }
    if (event !== "usage_alert") return false;
    const small = Object.fromEntries(Object.entries(data).filter(([k, v]) => /^[a-z_]{1,20}$/.test(k) && (typeof v === "number" ? Number.isFinite(v) : /^[A-Za-z0-9_.:-]{0,40}$/.test(v))));
    const list = (JSON.parse(this.getMeta("alerts") ?? "[]") as Array<Record<string, string | number>>).concat([small]).slice(-20);
    this.setMeta("alerts", JSON.stringify(list));
    return true;
  }

  /** The operator logs in: the usage alerts that waited go to this helper, then nothing of them stays. */
  private async alertsAtLogin(att: Attachment): Promise<void> {
    const waiting = this.getMeta("alerts");
    if (!waiting) return;
    this.sql.exec("DELETE FROM meta WHERE k = 'alerts'");
    for (const data of JSON.parse(waiting) as Array<Record<string, string | number>>) await this.tell("usage_alert", "", data, att.session);
  }

  /**
   * A webhook was turned off (too many real events): its session hears it at once if it is open, else at its next login.
   * Kept meanwhile: only the state of the webhook's own row (enabled = -1: off, not told yet; 0: off, told). No notice waits.
   */
  private async hookOffTell(name: string, session: string): Promise<void> {
    if (!this.sockets().some((s) => s.a.session === session)) return;
    await this.tell("hook_disabled", `The event URL "${name}" was turned off: it received too many real events for ${this.limits.hookDisableAfterMinutes} minutes. Ask me for a new event URL to turn it on again.`, { hook_name: name }, session);
    this.sql.exec("UPDATE hooks SET enabled = 0 WHERE name = ? AND enabled = -1", name);
  }

  // ---------------------------------------------------------------- keys

  protected keys(): Keys | null {
    if (!this.open) return null;
    if (this.keyCache !== undefined) return this.keyCache;
    const rows = this.sql.exec<{ k: string; v: string }>("SELECT k, v FROM meta WHERE k IN ('code','sign_pk','box_pk')").toArray();
    const m = Object.fromEntries(rows.map((r) => [r.k, r.v]));
    this.keyCache = m.code && m.sign_pk && m.box_pk ? { code: m.code, sign_pk: m.sign_pk, box_pk: m.box_pk } : null;
    return this.keyCache;
  }

  protected requireKeys(): Keys {
    const k = this.keys();
    if (!k) throw new RelayError(404, "unknown_code", "this code is not registered");
    return k;
  }

  protected getMeta(k: string): string | null {
    return this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v ?? null;
  }

  protected setMeta(k: string, v: string): void {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
  }

  getKeys(): Keys | null {
    this.req();
    return this.keys();
  }

  /**
   * The last step of the sign-up. The Worker checked the challenge, the signature and that the work fits the challenge;
   * `work` is the number of bits that were really done. Only now a new code gets its tables.
   */
  async registerFinish(code: string, sign_pk: string, box_pk: string, nets: string, work: number, test = false): Promise<{ code: string; created: boolean; since: number }> {
    this.req();
    if (deriveCode(keysFromB64({ sign_pk, box_pk })) !== code) throw new RelayError(400, "bad_request", "code does not match keys");
    const same = (): { code: string; created: boolean; since: number } | null => {
      const cur = this.keys();
      if (!cur) return null;
      if (cur.sign_pk !== sign_pk || cur.box_pk !== box_pk)
        throw new RelayError(409, "conflict", "this code has other keys here: its keys were changed after this copy was made. Use a backup from after that key change");
      return { code, created: false, since: this.since() };
    };
    const known = same();
    if (known) return known;
    const hash = await keysHash({ sign_pk, box_pk });
    const left = await again(async () => codes(this.env, code).leftAs(code, hash));
    if (left === "deleted") throw new RelayError(410, "deleted", `this peerlink account was deleted (peerlink uninstall), and a deleted account never comes back, also not from a backup. To use peerlink again, make a new one: ${SETUP_LINE}`);
    if (left === "other") throw new RelayError(409, "conflict", "this code belonged to other keys on this server, and nobody else can get it. Make new keys");
    const r = await networks(this.env, nets).allowNewCode(nets, work, stepNow() >= STRANGERS);
    if (r === "limit") throw new RelayError(429, "rate_limited", `max ${this.limits.newCodesPerIpDay} new codes per network per day`);
    if (r === "work") throw new RelayError(401, "unauthorized", "unknown or expired challenge: many people of this network sign up now, so the work is larger");
    // (The same sign-up can run two times at the same moment.)
    const raced = same();
    if (raced) return raced;
    this.open = true;
    this.migrate();
    this.setMeta("code", code);
    this.setMeta("sign_pk", sign_pk);
    this.setMeta("box_pk", box_pk);
    this.setMeta("created", String(Date.now()));
    // (A test of peerlink's own (PEERLINK_TEST_ACCOUNT=1) is counted apart, so that the totals of people stay true.)
    if (test) this.setMeta("test", "1");
    this.keyCache = undefined;
    // (Every sign-up is told, weight 1: /stats shows the exact number of people, never who.)
    this.count(test ? "sign_ups_test" : "sign_ups", 1, 1);
    return { code, created: true, since: this.since() };
  }

  /** When this code signed up. (0: before the relay wrote it.) */
  protected since(): number {
    return Number(this.getMeta("created") ?? 0);
  }

  // ---------------------------------------------------------------- websockets

  override async fetch(req: Request): Promise<Response> {
    this.req();
    learn(JSON.parse(req.headers.get("x-relay-month") ?? "null") as Level | null);
    const url = new URL(req.url);
    if (url.pathname !== "/ws") return new Response("not found", { status: 404 });
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("expected websocket", { status: 426 });
    const keys = this.keys();
    if (!keys) return Response.json({ ok: false, error: "unknown_code", message: "register first" }, { status: 404 });
    const session = url.searchParams.get("session");
    if (!isSessionName(session)) return Response.json({ ok: false, error: "bad_request", message: "bad session name" }, { status: 400 });
    const instance = url.searchParams.get("instance") ?? "";
    if (!INSTANCE_RE.test(instance)) return Response.json({ ok: false, error: "bad_request", message: "bad instance id" }, { status: 400 });
    this.dropStaleLogins();
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    // Hibernation API: never server.accept().
    this.ctx.acceptWebSocket(server, [`s:${session}`, `i:${instance}`]);
    const nonce = randomToken(256);
    const att: Attachment = {
      state: "auth",
      code: keys.code,
      session,
      instance,
      machine: label(url.searchParams.get("machine")),
      folder: label(url.searchParams.get("folder")),
      nonce,
      origin: originOf(url),
      at: Date.now(),
      net: req.headers.get("x-relay-net") ?? "",
    };
    server.serializeAttachment(att);
    server.send(JSON.stringify({ t: "challenge", nonce, ts: Date.now() }));
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Sockets that never log in must not lock the owner out (anyone can open them: the code is
   * public). Close those past the login deadline, and keep at most maxPendingLogins waiting: the
   * oldest goes first. Logged-in sessions are limited separately (limits.maxSessions, at login).
   */
  private dropStaleLogins(): void {
    const now = Date.now();
    const waiting: Array<{ ws: WebSocket; at: number }> = [];
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (!a || a.state !== "auth") continue;
      if (a.at === 0 || now - a.at > this.limits.loginDeadlineMs) {
        closeQuietly(ws, CLOSE.AUTH_FAILED, "login timeout");
        continue;
      }
      waiting.push({ ws, at: a.at });
    }
    waiting.sort((x, y) => x.at - y.at);
    while (waiting.length >= this.limits.maxPendingLogins) {
      const w = waiting.shift()!;
      w.ws.serializeAttachment({ ...(w.ws.deserializeAttachment() as Attachment), at: 0 });
      closeQuietly(w.ws, CLOSE.AUTH_FAILED, "too many logins waiting");
    }
  }

  /** WebSocket frames after login, all sessions of this code together, in the current minute. */
  private frames = { minute: 0, n: 0 };

  /** Authenticated sockets with their attachments. */
  protected sockets(): Array<{ ws: WebSocket; a: Attachment }> {
    const out: Array<{ ws: WebSocket; a: Attachment }> = [];
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (a?.state === "ok") out.push({ ws, a });
    }
    return out;
  }

  /** Live session names (several instances may share one). */
  protected onlineNames(): string[] {
    return [...new Set(this.sockets().map((s) => s.a.session))].sort();
  }

  protected sessionInfos(): SessionInfo[] {
    const live = this.sockets();
    const byName = new Map<string, number>();
    for (const s of live) byName.set(s.a.session, (byName.get(s.a.session) ?? 0) + 1);
    const out: SessionInfo[] = live.map(({ a }) => ({
      target: (byName.get(a.session) ?? 0) > 1 ? `${a.session}~${a.instance}` : a.session,
      session: a.session,
      instance: a.instance,
      machine: a.machine || null,
      folder: a.folder || null,
      online: true,
      last_active: a.at,
    }));
    for (const r of this.sql.exec<{ name: string; machine: string | null; folder: string | null; last_seen: number }>("SELECT name, machine, folder, last_seen FROM sessions ORDER BY last_seen DESC LIMIT 10")) {
      if (byName.has(r.name)) continue;
      out.push({ target: r.name, session: r.name, instance: null, machine: r.machine, folder: r.folder, online: false, last_active: r.last_seen });
    }
    return out.sort((x, y) => Number(y.online) - Number(x.online) || (y.last_active ?? 0) - (x.last_active ?? 0));
  }

  /**
   * On-demand liveness check: send {"t":"probe"} to one socket and wait for
   * {"t":"probe_ok"}. Used only when it matters (delivery, takeover, get_status).
   */
  protected async probe(ws: WebSocket, timeoutMs: number): Promise<boolean> {
    const n = randomToken(64);
    this.countProbe("sent");
    const ok = await new Promise<boolean>((resolve) => {
      const t = setTimeout(() => {
        this.probes.delete(n);
        resolve(false);
      }, timeoutMs);
      this.probes.set(n, (v) => {
        clearTimeout(t);
        this.probes.delete(n);
        resolve(v);
      });
      try {
        ws.send(JSON.stringify({ t: "probe", n }));
      } catch {
        this.probes.get(n)?.(false);
      }
    });
    if (!ok) this.countProbe("failed");
    return ok;
  }

  protected countProbe(what: "sent" | "failed"): void {
    this.count(what === "sent" ? "probes_sent" : "probes_failed", 1);
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.req("ws_messages");
    const t = Date.now();
    try {
      await this.onMessage(ws, message);
    } finally {
      // (The clock of a Worker stands still while it computes, so 2 ms for that.)
      this.count("do_ms", Date.now() - t + 2);
    }
  }

  private async onMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return ws.close(CLOSE.PROTOCOL, "text frames only");
    // Hard cap per frame. Envelopes over the limit get a "too_large" reply instead.
    // (A piece of a file between two sessions is the largest frame: fileWant.)
    if (message.length > Math.max(this.limits.maxEnvelopeBytes * 4, 256 * 1024, PIECE_B64 + 64 * 1024)) return ws.close(CLOSE.PROTOCOL, "frame too large");
    let f: Record<string, unknown>;
    try {
      f = JSON.parse(message) as Record<string, unknown>;
    } catch {
      return ws.close(CLOSE.PROTOCOL, "bad json");
    }
    const att = ws.deserializeAttachment() as Attachment;
    if (att.state === "auth") return this.onAuth(ws, att, f);
    // The answer to a check that this relay asked for does not count: a contact who asks for the
    // status again and again must not use up this code's frames.
    if (f.t === "probe_ok") {
      const done = this.probes.get(String(f.n));
      if (done) return done(true);
    }
    // (The same for the answer to a webhook request that this relay passed on, from the connection that got it, one time.
    // Any other hook_ok, probe_ok or chat answer is a frame like every other: counted below, then dropped. M6.)
    if (f.t === "hook_ok" && this.hookPass.answer(ws, f)) return;
    // One code must not use up the relay's daily quota with frames after login.
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== this.frames.minute) this.frames = { minute, n: 0 };
    this.frames.n += 1;
    if (this.frames.n > this.limits.framesPerMinute) {
      if (f.t === "req") ws.send(JSON.stringify({ t: "res", rid: typeof f.rid === "string" ? f.rid.slice(0, 64) : "", ok: false, error: "rate_limited", message: "too many frames" }));
      if (this.frames.n > this.limits.framesPerMinute * 2) closeQuietly(ws, CLOSE.RATE_LIMITED, "too many frames");
      return;
    }
    // The answer of a helper to a question of this relay for a chat app (chat-apps.ts): it counts like the answer to a check.
    if ((f.t === "chat_ok" || f.t === "chat_part") && this.chatApps?.onFrame(ws, f)) return;
    // Confirming goes on over the limit: else the message would come again and again. Far over it, the connection ends for today.
    if (f.t !== "req") {
      if ((this.today().n.frames ?? 0) >= 1.5 * this.limits.framesPerDay) return closeQuietly(ws, CLOSE.RATE_LIMITED, "too many frames today");
      this.spend("frames", 1, Infinity);
    }
    // (An answer that nobody waits for: counted, and dropped.)
    if (f.t === "probe_ok" || f.t === "hook_ok" || f.t === "chat_ok" || f.t === "chat_part") return;
    if (f.t === "ack") return this.onAck(ws, att, f);
    // The background service of this account holds closed sessions for chat apps (chat-apps.ts hold): in memory only.
    if (f.t === "chat_hold") return void (this.chatUsed() && this.chat.hold(ws, f));
    if (f.t === "req") {
      const rid = typeof f.rid === "string" ? f.rid.slice(0, 64) : "";
      try {
        this.spend("frames", 1, this.limits.framesPerDay);
        const data = await this.op(String(f.op), (f.args as Record<string, unknown>) ?? {}, att).catch((e: unknown) => this.oldClient(e));
        ws.send(JSON.stringify({ t: "res", rid, ok: true, data }));
      } catch (e) {
        const { code, message: msg } = parseRelayError(e);
        if (code === "internal") console.error("op failed", f.op, e instanceof Error ? e.stack : e);
        ws.send(JSON.stringify({ t: "res", rid, ok: false, error: code, message: msg }));
      }
      return;
    }
    await this.onFrame(ws, att, f);
  }

  /** Extension point for later frame types. */
  protected async onFrame(_ws: WebSocket, _att: Attachment, _f: Record<string, unknown>): Promise<void> {}

  /**
   * A login with a wrong signature. A helper with old keys (a restored copy) tries again every 30 seconds for ever, and each
   * try costs several requests. From the 5th in one hour on, it hears the word that makes peerlink (0.3.0-rc.13 too) wait 10
   * minutes. Only the refused login hears it: the right keys always come in, so nobody can lock the owner out.
   */
  private refuseLogin(ws: WebSocket): void {
    const now = Date.now();
    const last = JSON.parse(this.getMeta("refused") ?? "null") as { n: number; at: number } | null;
    const n = last && now - last.at < 3600_000 ? last.n + 1 : 1;
    // (No more rows after the 5th.)
    if (n <= REFUSED_LOGINS) this.setMeta("refused", JSON.stringify({ n, at: n === 1 ? now : last!.at }));
    if (n < REFUSED_LOGINS) return ws.close(CLOSE.AUTH_FAILED, "auth failed");
    ws.close(CLOSE.RATE_LIMITED, "this computer has other keys than this code; too many logins were refused today");
  }

  private async onAuth(ws: WebSocket, att: Attachment, f: Record<string, unknown>): Promise<void> {
    const keys = this.keys();
    // The nonce is single-use: it lives only in this attachment and expires after 60 s.
    if (f.t !== "auth" || !keys || Date.now() - att.at > CHALLENGE_TTL_MS) return ws.close(CLOSE.AUTH_FAILED, "auth failed");
    const target = `${att.session}~${att.instance}`;
    const ok = typeof f.sig === "string" && (await verifyEd25519(keys.sign_pk, f.sig, wsAuthMessage(att.origin, att.code, target, att.nonce)));
    if (!ok) return this.refuseLogin(ws);
    const pass = await passFor(this.env, att.code, this.since()).catch(() => "");
    // Before the old socket of this helper goes: a session that cannot come in must not close one that works.
    try {
      this.spend("logins", 1, this.limits.loginsPerDay);
    } catch (e) {
      return ws.close(CLOSE.RATE_LIMITED, parseRelayError(e).message.slice(0, 120));
    }
    // The same helper reconnecting (same instance id): its old socket is dead. Replace it.
    for (const other of this.ctx.getWebSockets(`i:${att.instance}`)) {
      if (other === ws) continue;
      const oa = other.deserializeAttachment() as Attachment | null;
      if (oa?.state !== "ok" || oa.session !== att.session) continue;
      other.serializeAttachment({ ...oa, state: "auth", at: 0 });
      try {
        other.close(CLOSE.REPLACED, "replaced by a new connection of the same helper");
      } catch {
        /* already closed */
      }
    }
    if (this.sockets().length >= this.limits.maxSessions) return ws.close(CLOSE.SESSION_TAKEN, `too many sessions (${this.limits.maxSessions})`);
    att.state = "ok";
    att.at = Date.now();
    att.nonce = "";
    ws.serializeAttachment(att);

    // Only an ack deletes an envelope. The client's last_seq is not used: it can come from other relay
    // data (a reset relay, a restored client), and a message below it may still wait in the helper. An
    // envelope whose ack was lost comes again, and the helper drops it by its id.
    this.purgeExpired();
    this.sql.exec(
      "INSERT INTO sessions (name, instance, machine, folder, last_seen, state, since) VALUES (?, ?, ?, ?, ?, 'online', ?) ON CONFLICT(name) DO UPDATE SET instance = excluded.instance, machine = excluded.machine, folder = excluded.folder, last_seen = excluded.last_seen, state = 'online', since = excluded.since",
      att.session,
      att.instance,
      att.machine,
      att.folder,
      Date.now(),
      Date.now(),
    );
    ws.send(
      JSON.stringify({
        t: "ready",
        code: att.code,
        session: att.session,
        instance: att.instance,
        online: this.onlineNames(),
        share_status: this.getMeta("share_status") === "off" ? "invisible" : "contacts",
        // The number of the list "what other people share with me" (presence.ts): a helper with an older number asks for the list.
        shared_rev: Number(this.getMeta("shared_rev") ?? 0),
        // A file between two sessions goes live, through the open connections, and this server keeps none (fileWant).
        files: "live",
        // Absent: this relay has no usernames. null: this person has none yet.
        ...(this.usernamesOn() ? { username: this.myUsername() } : {}),
        // For the next connection (the Worker then knows that this code is registered). None without the relay's secret.
        ...(pass ? { pass } : {}),
        // Absent: this relay sends no mail. Is the mail address of this person checked?
        ...(this.desk.on() ? { email: this.emailKnown() } : {}),
        ts: Date.now(),
      }),
    );
    this.pushPending(ws, att);
    this.ctx.waitUntil(this.marksAtLogin(ws).catch((e) => console.warn("marks", (e as Error).message)));
    this.ctx.waitUntil(this.alertsAtLogin(att).catch((e) => console.warn("alerts", (e as Error).message)));
    for (const h of this.sql.exec<{ name: string }>("SELECT name FROM hooks WHERE enabled = -1 AND session = ?", att.session).toArray())
      this.ctx.waitUntil(this.hookOffTell(h.name, att.session).catch((e) => console.warn("hook off", (e as Error).message)));
    await this.onSessionOnline(ws, att);
  }

  /** Send every stored envelope meant for this socket. */
  /**
   * Envelopes for "any session" (control messages, notices) stay with no session: each session that logs in
   * gets them, until one acks. So a session that ends before its ack takes nothing with it. They keep their
   * seq, so an "accepted your invite" notice still comes before a message sent after it.
   */
  protected pushPending(ws: WebSocket, att: Attachment): void {
    const liveInstances = new Set(this.sockets().filter((s) => s.a.session === att.session).map((s) => s.a.instance));
    const sent: number[] = [];
    let bytes = 0;
    let more: number | undefined;
    for (const r of this.sql.exec<{ seq: number; body: string; instance: string | null }>("SELECT seq, body, instance FROM envelopes WHERE (session = ? OR session IS NULL) AND seq > ? ORDER BY seq", att.session, att.pushed ?? 0)) {
      // Meant for another live instance with the same name: leave it for that one.
      if (r.instance !== null && r.instance !== att.instance && liveInstances.has(r.instance)) continue;
      if (sent.length && (bytes + r.body.length > PUSH_BYTES || sent.length >= PUSH_MAX)) {
        more = sent.at(-1);
        break;
      }
      ws.send(`{"t":"env","seq":${r.seq},"env":${r.body}}`);
      sent.push(r.seq);
      bytes += r.body.length;
    }
    if (more !== att.pushed) {
      att.pushed = more;
      ws.serializeAttachment({ ...(ws.deserializeAttachment() as Attachment), pushed: more });
    }
    if (sent.length) this.afterPush(sent, Date.now());
  }

  /** Extension point (receipts / delivery checks). */
  protected afterPush(_seqs: number[], _at: number): void {}

  /** Extension point (presence). */
  protected async onSessionOnline(_ws: WebSocket, _att: Attachment): Promise<void> {}

  private onAck(ws: WebSocket, att: Attachment, f: Record<string, unknown>): void {
    if (!Array.isArray(f.seqs)) return;
    const all = f.seqs.filter((s): s is number => typeof s === "number" && Number.isInteger(s)).slice(0, 500);
    for (const s of all) this.onWay.get(s)?.(true);
    // (A row exists only from before 0.3.0: nothing writes to "envelopes" now.)
    const ids = all.filter((s) => s > 0);
    if (ids.length === 0) return;
    this.onAcked(ws, att, ids);
    for (const some of parts(ids)) this.sql.exec(`DELETE FROM envelopes WHERE (session = ? OR session IS NULL) AND seq IN (${some.map(() => "?").join(",")})`, att.session, ...some);
    // The first part of a long waiting list is confirmed: now the next one.
    if (att.pushed !== undefined && !this.sql.exec("SELECT 1 FROM envelopes WHERE (session = ? OR session IS NULL) AND seq <= ? AND pushed_at IS NOT NULL LIMIT 1", att.session, att.pushed).toArray().length) this.pushPending(ws, att);
    this.scheduleAlarm().catch((e) => console.error("alarm", e));
  }

  /** Extension point (receipts). Runs before the acked rows are deleted. */
  protected onAcked(_ws: WebSocket, _att: Attachment, _seqs: number[]): void {}

  override async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    // Reply to the Close frame unless the connection died without one (1006).
    if (code !== 1006) {
      try {
        if (code === 1005) ws.close();
        else ws.close(code, reason);
      } catch {
        /* already closed */
      }
    }
    const att = ws.deserializeAttachment() as Attachment | null;
    if (att?.state === "ok") await this.sessionGone(ws, att, code);
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    const att = ws.deserializeAttachment() as Attachment | null;
    if (att?.state === "ok") await this.sessionGone(ws, att, 1006);
  }

  /** A live socket ended. */
  protected async sessionGone(ws: WebSocket, att: Attachment, code: number): Promise<void> {
    ws.serializeAttachment({ ...att, state: "auth", at: 0 });
    for (const done of [...(this.waitingOn.get(ws) ?? [])]) done(false);
    this.hookPass.gone(ws);
    this.chatApps?.socketGone(ws);
    if (this.open) {
      if (!this.day && att.day) [this.day, this.dayNew] = [att.day, 1];
      this.saveDay();
    }
    // This person left peerlink: nothing is stored any more.
    if (!this.open) return;
    const stillLive = this.sockets().some((s) => s.a.session === att.session && s.ws !== ws);
    await this.onSessionClosed(att, code, stillLive);
  }

  /** Extension point (presence). */
  protected async onSessionClosed(_att: Attachment, _code: number, _stillLive: boolean): Promise<void> {}

  // ---------------------------------------------------------------- ops

  /** Signed HTTP request from the Worker: verify, block replays, then run the op. */
  async signedOp(code: string, msgB64: string, sig: string, ts: number, op: string, args: Record<string, unknown>): Promise<unknown> {
    this.req();
    const keys = this.requireKeys();
    if (keys.code !== code) throw new RelayError(401, "unauthorized", "wrong mailbox");
    const skew = ts - Date.now();
    if (!Number.isFinite(ts) || Math.abs(skew) > REQUEST_MAX_SKEW_MS)
      throw new RelayError(401, "unauthorized", `the clock of this computer is about ${Math.round(Math.abs(skew) / 60_000)} minutes ${skew > 0 ? "ahead" : "behind"}. Set the correct time, then try again`);
    if (!(await verifyEd25519(keys.sign_pk, sig, fromB64(msgB64)))) throw new RelayError(401, "unauthorized", "bad signature");
    // The bytes, not the text: base64 has several spellings for the same bytes.
    const h = await sha256Hex(fromB64(sig));
    const now = Date.now();
    // Each signed request writes a row, also one that only reads. (Leaving is always possible.)
    if (String(args.op) !== "unregister") this.spend("ops", 1, this.limits.opsPerDay);
    this.sql.exec("DELETE FROM seen_sigs WHERE exp < ?", now);
    if (this.sql.exec("SELECT 1 FROM seen_sigs WHERE h = ?", h).toArray().length) throw new RelayError(401, "unauthorized", "replayed request");
    this.sql.exec("INSERT INTO seen_sigs (h, exp) VALUES (?, ?)", h, now + REQUEST_MAX_SKEW_MS * 2);
    return this.op(op, args, null).catch((e: unknown) => this.oldClient(e));
  }

  /**
   * An old peerlink (for example npm's 0.2.x) met an answer "update peerlink": /stats counts it (each time, approximate) and
   * the account once (exact), and a deleted account says it too. Numbers only, never who. Throws the error again.
   */
  private oldClient(e: unknown): never {
    if (e instanceof RelayError && e.code === "old_helper") this.markOld();
    throw e;
  }

  /** The Worker refused the connection of an old peerlink (a helper before 0.3.0) for this code. */
  async oldClientSeen(): Promise<void> {
    this.markOld();
  }

  private markOld(): void {
    if (!this.open) return;
    this.count("old_client_refused", 1);
    if (this.getMeta("old_client") || this.getMeta("test")) return;
    this.setMeta("old_client", "1");
    this.count("old_client_accounts", 1, 1);
  }

  /** Operations for the authenticated owner of this mailbox. `att` is null for signed HTTP requests. */
  protected async op(op: string, args: Record<string, unknown>, att: Attachment | null): Promise<unknown> {
    // (A signed request counted already.)
    if (att && !READS.has(op)) this.spend("ops", 1, this.limits.opsPerDay);
    switch (op) {
      case "_http": {
        // Only the Worker says it (`net` is its word): never a frame of a session.
        if (att) throw new RelayError(400, "bad_request", "unknown op _http");
        const inner = String(args.op ?? "");
        if (!HTTP_OPS.has(inner)) throw new RelayError(400, "bad_request", `op ${inner} is not available over HTTP`);
        // Only here: the Worker knows the network of this request, for the limits per network.
        if (inner === "username_claim") return this.claimUsername((args.args as Record<string, unknown>) ?? {}, str(args.net, "net", 100));
        if (inner === "email_start") {
          const r = await this.desk.start(this.requireKeys().code, this.myUsername(), (args.args as Record<string, unknown>) ?? {}, str(args.net, "net", 100));
          await this.scheduleAlarm();
          return r;
        }
        if (inner === "org_start") {
          // Near the end of the month, joining waits as other new things do. (A list and a leave still answer.)
          await this.month(NEW_PEOPLE, "new org members");
          const r = await this.orgs.start((args.args as Record<string, unknown>) ?? {}, str(args.net, "net", 100));
          await this.scheduleAlarm();
          return r;
        }
        // `net` is the Worker's word, never the client's.
        return this.op(inner, { ...((args.args as Record<string, unknown>) ?? {}), net: args.net }, null);
      }
      case "send":
        return this.sendEnvelope(args.env, {
          prefer: typeof args.prefer === "string" && isSessionTarget(args.prefer) ? args.prefer : null,
          fromSession: att?.session ?? null,
          net: att ? (att.net ?? "") : typeof args.net === "string" ? args.net : "",
        });
      case "list_sessions":
        return this.listSessionsOf(codeArg(args.code));
      case "allow":
        this.setContact(codeArg(args.code), "allowed");
        await this.onAllowed(codeArg(args.code));
        return { ok: true };
      case "block": {
        const c = codeArg(args.code);
        // Somebody who never was a contact goes on as a stranger whose request waits: the same answers as before.
        if (this.contactState(c) === null) this.sql.exec("INSERT INTO strangers (code, net, ts, blocked) VALUES (?, '', ?, 1) ON CONFLICT(code) DO UPDATE SET blocked = 1", c, 0);
        this.setContact(c, "blocked");
        this.onContactGone(c);
        this.sql.exec("DELETE FROM marks WHERE peer = ?", c);
        return { ok: true };
      }
      case "unblock":
        this.sql.exec("DELETE FROM contacts WHERE code = ? AND state = 'blocked'", codeArg(args.code));
        this.sql.exec("DELETE FROM strangers WHERE code = ?", codeArg(args.code));
        return { ok: true };
      case "list_requests":
        // The server keeps no request: the list is on the person's computer, in the helper that was open when it came.
        return { requests: [] };
      case "accept_request":
        return this.acceptRequest(codeArg(args.code));
      case "rotate_keys":
        return this.rotateKeys(args);
      case "whoami": {
        const k = this.requireKeys();
        return { ...k, online: this.onlineNames() };
      }
      case "create_invite":
        return this.createInvite(args);
      case "accept_invite":
        return this.acceptInviteOut(args);
      case "cancel_invite":
        return this.cancelInvite(str(args.hash, "hash", 64));
      case "invites_done":
        return this.invitesDone();
      case "invite_seen": {
        // A helper of mine connected the person: the accepter's keys and check value go; the row stays until the link's
        // end, for the same person's second try after a lost answer.
        this.sql.exec("UPDATE invites_used SET seen = 1, theirs = NULL, sign_pk = NULL, box_pk = NULL, relay = NULL, username = NULL, their_name = NULL, at_check = NULL WHERE hash = ?", str(args.hash, "hash", 64));
        return { ok: true };
      }
      case "username_get":
        this.needUsernames();
        return this.syncUsername();
      case "email_get":
        return this.emailMeta(await this.desk.state(this.requireKeys().code));
      case "email_code":
        // One open code at a time: the newest mail says what the 8 digits are for.
        if (this.orgs.takesCode()) return this.orgs.code(args);
        return this.emailMeta(await this.desk.code(this.requireKeys().code, args));
      case "org_get":
        return this.orgs.get(args);
      case "org_list":
        return this.orgs.list(args);
      case "org_leave":
        return this.orgs.leave(args);
      case "org_prove":
        return this.orgs.prove(args);
      case "org_close":
      case "org_open":
      case "org_reset":
      case "org_remove":
      case "org_sweep":
        if (!this.env.OPERATOR_CODE || this.requireKeys().code !== this.env.OPERATOR_CODE) throw new RelayError(403, "forbidden", "only the relay operator can do this");
        return this.orgs.operator(op, args);
      case "email_off":
        return this.emailMeta(await this.desk.off(this.requireKeys().code, args));
      case "unregister":
        return this.unregister(args.forget === true, typeof args.reason === "string" ? args.reason : "");
      case "stats": {
        const me = this.requireKeys();
        if (!this.env.OPERATOR_CODE || me.code !== this.env.OPERATOR_CODE) throw new RelayError(403, "forbidden", "only the relay operator can read /stats");
        return stats(this.env).stats(utcDay());
      }
      default:
        return this.extraOp(op, args, att);
    }
  }

  /**
   * The owner deletes this identity (`peerlink uninstall`): webhooks and invites leave the directory,
   * open sessions close, and every row of this mailbox is deleted. Afterwards the code is unknown.
   */
  private async unregister(forget = false, reason = ""): Promise<{ deleted: true }> {
    const me = this.requireKeys();
    // (Told while this account is still open: /stats counts the people who left, numbers only: also how long the account
    // lived, what it used, and the row that the person chose for why (or none), each as one more in a total. Never who.
    // A test account is one more test, nothing else.)
    if (this.getMeta("test")) this.count("left_test", 1, 1);
    else {
      this.count("left", 1, 1);
      for (const k of this.leftKinds()) this.count(k, 1, 1);
      this.count(`left_reason_${(LEAVE_REASONS as readonly string[]).includes(reason) ? reason : "none"}`, 1, 1);
    }
    await this.onLeaving().catch((e) => console.warn("share entries not taken back", (e as Error).message));
    for (const h of this.sql.exec<{ hash: string; prev_hash: string | null }>("SELECT hash, prev_hash FROM hooks").toArray()) await this.forgetHooks(h.hash, h.prev_hash);
    for (const { hash } of this.sql.exec<{ hash: string }>("SELECT hash FROM invites UNION SELECT hash FROM invites_used").toArray()) await again(async () => addresses(this.env, hash).deleteInvite(hash));
    // The member row of an org goes before the account (org.ts): when its object does not answer, nothing was deleted yet.
    await this.orgs.gone();
    const gone = await keysHash(me);
    await again(async () => codes(this.env, me.code).codeLeft(me.code, gone));
    await again(async () => global(this.env).emailLeft(me.code, forget));
    if (this.chatUsed()) await this.chat.closeAll();
    this.chatApps = undefined; // (its tables go with the rest)
    for (const s of this.sockets()) {
      try {
        s.ws.close(CLOSE.DELETED, "identity deleted");
      } catch {
        /* already closed */
      }
    }
    // The whole database goes: the code is unknown afterwards, and Cloudflare stores nothing for it.
    this.open = false;
    this.keyCache = undefined;
    this.day = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.alarmAt = null;
    return { deleted: true };
  }

  /** How long this account lived, the most that it used (contacts, a chat app, a webhook, only sessions, nothing), and an old peerlink. */
  private leftKinds(): string[] {
    const created = Number(this.getMeta("created") ?? 0);
    const age = created > 0 ? Date.now() - created : -1;
    const when =
      age < 0 ? "left_age_unknown" : age < 10 * 60_000 ? "left_in_10_min" : age < HOUR_MS ? "left_in_1_hour" : age < DAY_MS ? "left_in_1_day" : age < 7 * DAY_MS ? "left_in_7_days" : "left_later";
    const n = (q: string): number => Number(this.sql.exec<{ n: number }>(q).toArray()[0]?.n ?? 0);
    const used = n("SELECT COUNT(*) AS n FROM contacts WHERE state = 'allowed'")
      ? "left_with_contacts"
      : this.chatUsed() && n("SELECT COUNT(*) AS n FROM chat_apps")
        ? "left_with_chat_app"
        : n("SELECT COUNT(*) AS n FROM hooks")
          ? "left_with_webhook"
          : n("SELECT COUNT(*) AS n FROM sessions")
            ? "left_with_sessions_only"
            : "left_used_nothing";
    return this.getMeta("old_client") ? [when, used, "left_old_client"] : [when, used];
  }

  // ---------------------------------------------------------------- files
  //
  // No file is stored here (from 0.3.0 on): a file between two sessions goes live (below), a file of a chat app through
  // its session's open connection (chat-apps.ts), a file of a webhook through the open connection too (hooks).

  private static nextUtcMidnight(now = Date.now()): string {
    const d = new Date(now);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
  }

  private async expireFiles(): Promise<void> {
    if (this.chatUsed()) await this.chat.expire();
  }

  // ---------------------------------------------------------------- a file between two sessions, live
  //
  // The sender's helper keeps its file (encrypted with a key that only the message carries) on its own computer. The
  // receiver's helper asks for it; this server passes the question to the sender's open session, and each piece from there
  // to the receiver's open session. Nothing is written here: no row, no object in a bucket. A closed sender: "closed".
  // Cost of one piece (2 MiB): one incoming frame at each end (a twentieth of a request each) and one call between the two
  // objects (one request); the objects only pass it on, so they are awake for milliseconds.

  /** The sender's helper sends files with a message: the files of one day are counted first (the server keeps none of them). */
  private async fileOffer(args: Record<string, unknown>): Promise<{ ok: true }> {
    await this.month(FILES, "new files");
    const n = Number(args.n);
    const bytes = Number(args.bytes ?? 0);
    if (!Number.isInteger(n) || n < 1 || n > 50 || !Number.isFinite(bytes) || bytes < 0 || bytes > n * this.limits.peerFileBytes) throw new RelayError(400, "bad_request", "n or bytes is not valid");
    // No count of files a day (the owner, 2026-12-19): a file goes from one helper to the other, end to end, and this server
    // keeps none of it. The month's step above still guards the cost of the whole server.
    return { ok: true };
  }


  /** The receiver asks for the pieces of a file, from piece `at` on. */
  private async fileWant(args: Record<string, unknown>, att: Attachment | null): Promise<{ status: string }> {
    if (!att) throw new RelayError(400, "bad_request", "a file is asked for from an open session");
    const me = this.requireKeys();
    const from = codeArg(args.from);
    const id = str(args.id, "id", 26);
    const session = str(args.session, "session", 64);
    const at = Number(args.at ?? 0);
    if (!ULID_RE.test(id) || !isSessionTarget(session) || !Number.isInteger(at) || at < 0 || at > maxPieces(this.limits.peerFileBytes)) throw new RelayError(400, "bad_request", "id, session or at is not valid");
    if (from === me.code || this.contactState(from) !== "allowed") return { status: "gone" };
    return again(async () => this.other(from).fileWanted(me.code, att.session, id, session, at));
  }

  /** RPC from the receiver's mailbox: ask the sender's session that sent the file (its helper has it). */
  async fileWanted(by: string, bySession: string, id: string, session: string, at: number): Promise<{ status: string }> {
    this.req();
    if (!this.keys() || !isCode(by) || this.contactState(by) !== "allowed") return { status: "gone" };
    const name = splitTarget(session).name;
    const sock = newestOf(this.sockets().filter((s) => s.a.session === name));
    if (!sock) return { status: this.notThere({ v: 1, id, kind: "peer", from: by, to: this.keys()!.code, session: name, hop: 0, ts: Date.now(), ciphertext: "" } as Envelope, name).status };
    try {
      sock.ws.send(JSON.stringify({ t: "file_want", code: by, session: bySession, id, at }));
    } catch {
      return { status: "offline" };
    }
    return { status: "asked" };
  }

  /** The sender's helper passes one piece on, to the session that asked. */
  private async filePieceOut(args: Record<string, unknown>, att: Attachment | null): Promise<{ passed: boolean }> {
    if (!att) throw new RelayError(400, "bad_request", "a piece comes from an open session");
    const me = this.requireKeys();
    const to = codeArg(args.to);
    const id = str(args.id, "id", 26);
    const session = str(args.session, "session", 64);
    // (The sender's helper does not have the file any more: the receiver hears it at once.)
    if (args.gone === true) {
      if (!ULID_RE.test(id) || !isSessionTarget(session) || to === me.code || this.contactState(to) !== "allowed") return { passed: false };
      return again(async () => this.other(to).filePiece(me.code, session, id, 0, 0, "", true));
    }
    const [i, n] = [Number(args.i), Number(args.n)];
    const data = typeof args.data === "string" ? args.data : "";
    if (!ULID_RE.test(id) || !isSessionTarget(session) || !Number.isInteger(n) || n < 1 || n > maxPieces(this.limits.peerFileBytes) || !Number.isInteger(i) || i < 0 || i >= n) throw new RelayError(400, "bad_request", "id, session, i or n is not valid");
    if (data.length > PIECE_B64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new RelayError(413, "too_large", `a piece is at most ${FILE_PIECE_BYTES} bytes`);
    if (to === me.code || this.contactState(to) !== "allowed") return { passed: false };
    return again(async () => this.other(to).filePiece(me.code, session, id, i, n, data));
  }

  /** RPC from the sender's mailbox: one piece for a session of this person that asked for it. */
  async filePiece(from: string, session: string, id: string, i: number, n: number, data: string, gone = false): Promise<{ passed: boolean }> {
    this.req();
    if (!this.keys() || !isCode(from) || this.contactState(from) !== "allowed") return { passed: false };
    const sock = newestOf(this.sockets().filter((s) => s.a.session === splitTarget(session).name));
    if (!sock) return { passed: false };
    try {
      sock.ws.send(JSON.stringify(gone ? { t: "file_piece", code: from, id, gone: 1 } : { t: "file_piece", code: from, id, i, n, data }));
      return { passed: true };
    } catch {
      return { passed: false };
    }
  }

  /** The receiver says what happened to a file (it took it, or it refused it): to the sender's open helpers, kept nowhere. */
  private async fileNewsOut(args: Record<string, unknown>): Promise<{ ok: true }> {
    const me = this.requireKeys();
    const to = codeArg(args.to);
    const ids = (Array.isArray(args.ids) ? args.ids : [args.id]).slice(0, MAX_REJECT).map((x) => str(x, "id", 26));
    const outcome = args.outcome === "downloaded" ? "downloaded" : "refused";
    const reason = typeof args.reason === "string" ? args.reason.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 200) : "";
    if (!ids.every((x) => ULID_RE.test(x))) throw new RelayError(400, "bad_request", "ids are not valid");
    if (to === me.code || this.contactState(to) === null) return { ok: true };
    await again(async () => this.other(to).fileNews(me.code, ids, outcome, reason)).catch(() => {});
    return { ok: true };
  }

  /** RPC from the receiver's mailbox. A closed sender hears nothing: its copy ends with its session anyway. */
  async fileNews(from: string, ids: string[], outcome: string, reason: string): Promise<void> {
    this.req();
    if (!this.keys() || !isCode(from) || this.contactState(from) === null) return;
    const frame = JSON.stringify({ t: "file_news", code: from, ids: ids.slice(0, MAX_REJECT), outcome, reason: reason.slice(0, 200) });
    for (const s of this.sockets()) {
      try {
        s.ws.send(frame);
      } catch {
        /* closed under us */
      }
    }
  }

  /** Ops added by later phases. */
  protected async extraOp(op: string, args: Record<string, unknown>, att: Attachment | null): Promise<unknown> {
    switch (op) {
      // The old way of a file, through a bucket: gone. A file goes live between the open sessions (file_want, file_piece).
      case "file_put_start":
      case "file_put_status":
      case "file_put_done":
      case "file_put_abort":
      case "file_get":
      case "file_done":
      case "file_reject":
        throw new RelayError(409, "old_helper", OLD_FILES);
      case "file_offer":
        return this.fileOffer(args);
      case "file_want":
        return this.fileWant(args, att);
      case "file_piece":
        return this.filePieceOut(args, att);
      case "file_news":
        return this.fileNewsOut(args);
      case "create_hook":
        return this.createHook(args, att);
      case "list_hooks":
        return this.listHooks();
      case "revoke_hook":
        return this.revokeHook(str(args.name, "name", 40));
      case "rotate_hook":
        return this.rotateHook(str(args.name, "name", 40));
      case "move_hook": {
        // The same URL, for another session of this person.
        const session = str(args.session, "session", 64);
        if (!isSessionName(session) || session === CONTROL_SESSION) throw new RelayError(400, "bad_request", "session is not valid");
        if (!this.sql.exec("UPDATE hooks SET session = ? WHERE name = ?", session, str(args.name, "name", 40)).rowsWritten) throw new RelayError(404, "not_found", "no hook with that name");
        return { ok: true };
      }
      case "mcp_open":
      case "mcp_first":
      case "mcp_close":
      case "mcp_list":
      case "mcp_app_off":
      case "mcp_state":
      case "mcp_answer":
        return this.chat.op(op, args);
      case "mcp_link":
        // A file of this session for the person of a chat app: the link's hash, to find the session. The file stays in the helper.
        if (!att) throw new RelayError(400, "bad_request", "only a session can make this link");
        return this.chat.openOut(att.session, str(args.app, "app", 64), str(args.link, "link", 64));
      default:
        return this.moreOp(op, args, att);
    }
  }

  /** Ops of the presence layer (subclass). */
  protected async moreOp(op: string, _args: Record<string, unknown>, _att: Attachment | null): Promise<unknown> {
    throw new RelayError(400, "bad_request", `unknown op ${op}`);
  }

  // ---------------------------------------------------------------- chat apps (chat-apps.ts)

  private chatApps: ChatApps | undefined;
  /**
   * Did this person ever connect a chat app? Most people never do: then no table is made for it, and nothing of this part
   * runs at a login, an alarm or a share list (a mailbox with no chat app costs nothing more than before).
   */
  private chatUsed(): boolean {
    return this.chatApps !== undefined || this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_apps'").toArray().length > 0;
  }
  private get chat(): ChatApps {
    const sockOf = (session: string) => newestOf(this.sockets().filter((x) => x.a.session === session));
    // (A getter: a test, and the end of the month, can give this object other limits.)
    const limits = () => this.limits;
    return (this.chatApps ??= new ChatApps({
      sql: this.sql,
      get limits() {
        return limits();
      },
      chatUrl: (this.env.CHAT_URL ?? "").replace(/\/+$/, ""),
      code: () => this.requireKeys().code,
      boxPk: () => this.requireKeys().box_pk,
      account: () => this.myUsername(),
      socket: (session) => {
        const m = sockOf(session);
        return m ? { ws: m.ws, state: m.a.status === "busy" || m.a.status === "waiting_permission" ? m.a.status : "idle" } : null;
      },
      beside: () => newestOf(this.sockets().filter((x) => x.a.chat === 1))?.a.session ?? null,
      notThere: (session) => (this.sql.exec<{ state: string | null }>("SELECT state FROM sessions WHERE name = ?", session).toArray()[0]?.state === "closed" ? "closed" : "offline"),
      // Questions from chat apps take at most half of the day: people can always write. Answers count in the whole day.
      spend: (kind, bytes) => {
        const part = kind === "question" ? 2 : 1;
        this.spend("bytes", bytes, this.limits.envelopeBytesPerDay / part);
        if (kind === "question") this.spend("messages", 1, this.limits.messagesPerDay / part);
      },
      countFile: (from) => {
        const day = utcDay();
        const [one, all] = [`outside:${from}:${day}`, `outside:${day}`];
        const n = (k: string) => this.sql.exec<{ n: number }>("SELECT n FROM counters WHERE k = ?", k).toArray()[0]?.n ?? 0;
        if (n(one) >= this.limits.outsideFilesPerDay || n(all) >= this.limits.outsideFilesPerPersonDay) throw new RelayError(429, "files_limit", `too many files today; the limit resets at ${MailboxBase.nextUtcMidnight()} (midnight UTC)`);
        for (const k of [one, all]) this.sql.exec("INSERT INTO counters (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1", k, Date.now() + 2 * 24 * 3600 * 1000);
      },
      // (A message of a chat app passes or it is refused, like a message of a person: put() stores none of them.)
      // (`via`: the connection of the background service that holds this closed session for the chat app, frame "chat_hold".)
      hand: async (env, session, via) => (await this.put(env, session, via ? (this.sockets().find((x) => x.ws === via) ?? null) : sockOf(session))).status as "delivered" | "closed" | "offline" | "unconfirmed",
      notice: async (event, text, data, session) => {
        const sock = sockOf(session);
        if (!sock) return false;
        const me = this.requireKeys();
        const id = ulid();
        const plain: SystemPlain = { t: "system", id, to: me.code, ts: Date.now(), event, text, data };
        const env: Envelope = { v: 1, id, kind: "system", from: "relay", to: me.code, session, hop: 0, ts: Date.now(), ciphertext: toB64(await sealBox(utf8(JSON.stringify(plain)), fromB64(me.box_pk))) };
        return this.hand(env, sock.ws, -(1 + Math.floor(Math.random() * 2 ** 46)), this.limits.confirmMs, false);
      },
      wake: () => this.scheduleAlarm(),
      directory: {
        owner: async (hash) => again(async () => addresses(this.env, hash).getMcp(hash)),
        put: async (hash) => again(async () => addresses(this.env, hash).putMcp(hash, this.requireKeys().code)),
        del: async (hash) => again(async () => addresses(this.env, hash).deleteMcp(hash)),
      },
    }));
  }

  /** The chat apps of one session's share list (presence.ts, "set_shares"). */
  protected async chatShares(session: string, apps: unknown): Promise<{ unknown: string[]; full: string[]; taken: string[] }> {
    // (Every login says its lists: a person with no chat app says an empty one, and no table is made for it.)
    if (Array.isArray(apps) && !apps.length && !this.chatUsed()) return { unknown: [], full: [], taken: [] };
    return this.chat.setShares(session, apps);
  }

  // (RPC from ChatDoor only. An address of a person who left is not open.)
  private chatRpc(): ChatApps {
    this.req();
    if (!this.keys() || !this.chatUsed()) throw new RelayError(404, "not_found", "this address of a chat app is not open");
    return this.chat;
  }
  async mcpLook(hash: string): Promise<AddrInfo | null> {
    return this.chatRpc().look(hash);
  }
  mcpOwnerPk(hash: string): string {
    return this.chatRpc().ownerPk(hash);
  }
  async mcpLetIn(hash: string, a: { keyHash: string; host: string; known: boolean; box: string }): Promise<{ app: string }> {
    return this.chatRpc().letIn(hash, a);
  }
  mcpBoxPk(hash: string, a: AppAuth): string {
    return this.chatRpc().boxPk(hash, a);
  }
  mcpSessions(hash: string, a: AppAuth): { account: string | null; sessions: SharedSession[] } {
    return this.chatRpc().sessions(hash, a);
  }
  async mcpSend(hash: string, a: AppAuth, m: { id: string; tag: string; ciphertext: string; link?: { hash: string } }): Promise<SendAnswer & { until?: number; maxBytes?: number }> {
    return this.awake(() => this.chatRpc().send(hash, a, m));
  }
  async mcpRead(hash: string, a: AppAuth, msg: { id: string; tag: string } | null, waitMs: number): Promise<ReadAnswer | null> {
    return this.awake(() => this.chatRpc().read(hash, a, msg, waitMs));
  }
  /**
   * A call of a chat app can wait for its session's helper (up to 45 seconds): this object is awake all that time, and the
   * month counts that time as object time (audit F-11), not only the 100 ms of a request.
   */
  private async awake<T>(run: () => Promise<T>): Promise<T> {
    const t = Date.now();
    try {
      return await run();
    } finally {
      this.count("do_ms", Date.now() - t);
    }
  }
  async mcpLinkInfo(hash: string): Promise<LinkInfo | null> {
    return this.chatRpc().linkInfo(hash);
  }
  async mcpFilePut(hash: string, sealed: Uint8Array): Promise<{ ok: true }> {
    return this.chatRpc().putFile(hash, sealed);
  }
  async mcpFileTake(hash: string): Promise<Uint8Array> {
    return this.chatRpc().takeFile(hash);
  }
  async mcpFileTaken(hash: string): Promise<void> {
    await this.chatRpc().fileTaken(hash);
  }

  // ---------------------------------------------------------------- public webhooks
  //
  // The server knows of a webhook: its name, a hash of its address, the session it wakes, the kind of the service, on or off,
  // and two times. It has no signing secret, and it stores nothing of an event: a request is passed on to the open session
  // (hooks.ts), where the helper checks the signature.

  /** Real events of one webhook in the current minute, and whether a limit refused one of them in it (for the switch off). */
  private hookRate = new Map<string, { bucket: number; real: number; refused: boolean; overSince: number | null }>();
  /** Real events of all webhooks of this person in the current minute. */
  private hookTotal = { minute: 0, n: 0 };
  /** Requests of one source at one webhook in the current minute (hook-gate.ts): all that came this far. */
  private hookFrom = new Map<string, { minute: number; n: number }>();
  private hookPass = new HookPass();

  private async createHook(args: Record<string, unknown>, att: Attachment | null): Promise<{ url_path: string; name: string; session: string; signing: string; passes: true }> {
    const me = this.requireKeys();
    const name = str(args.name, "name", 40);
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name)) throw new RelayError(400, "bad_request", "hook name: lowercase letters, digits, - and _");
    const session = typeof args.session === "string" && isSessionName(args.session) ? args.session : att?.session;
    if (!session) throw new RelayError(400, "bad_request", "session is required");
    // The kind of the service: it chooses the answer for a closed session (hooks.ts). The check itself is the helper's.
    const signing = String(args.signing ?? "") as SigningKind;
    if (!SIGNING_KINDS.includes(signing)) throw new RelayError(400, "bad_request", `signing must be one of: ${SIGNING_KINDS.join(", ")}`);
    // A GitLab (or GitHub) on the person's own server sends from its own network: the service's published list does not hold it.
    const anyNetwork = args.any_network === true ? 1 : 0;
    const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hooks").one().n;
    if (count >= 20 && !this.sql.exec("SELECT 1 FROM hooks WHERE name = ?", name).toArray().length) throw new RelayError(429, "rate_limited", "max 20 hooks per code");
    const old = this.sql.exec<{ hash: string; prev_hash: string | null }>("SELECT hash, prev_hash FROM hooks WHERE name = ?", name).toArray()[0];
    const secret = randomToken(128);
    const hash = await sha256Hex(secret);
    if (old) await this.forgetHooks(old.hash, old.prev_hash);
    await again(async () => addresses(this.env, hash).putHook(hash, me.code));
    this.sql.exec(
      `INSERT INTO hooks (name, hash, session, signing, enabled, created, any_network) VALUES (?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(name) DO UPDATE SET hash = excluded.hash, prev_hash = NULL, prev_until = NULL, session = excluded.session, signing = excluded.signing, enabled = 1, created = excluded.created, last_event = NULL, any_network = excluded.any_network`,
      name,
      hash,
      session,
      signing,
      Date.now(),
      anyNetwork,
    );
    this.forgetHookRate(name);
    this.forgetHookCounts(name, true);
    // The address is told one time, here: it is not kept, sealed or not. `passes`: this server passes events on and checks none.
    return { url_path: `/h/${secret}`, name, session, signing, passes: true };
  }

  private listHooks(): { hooks: Array<Record<string, unknown>> } {
    const rows = this.sql
      .exec<{ name: string; session: string; signing: string; enabled: number; created: number; last_event: number | null; prev_until: number | null; any_network: number }>(
        "SELECT name, session, signing, enabled, created, last_event, prev_until, any_network FROM hooks ORDER BY name",
      )
      .toArray();
    return {
      hooks: rows.map((r) => ({
        name: r.name,
        session: r.session,
        signing: r.signing,
        enabled: r.enabled === 1,
        created: r.created,
        last_event: r.last_event,
        // In the last 24 hours: requests with a wrong signature, and requests that a limit refused (F-H02: the person learns it).
        false_day: this.hookDay("false", r.name),
        refused_day: this.hookDay("no", r.name),
        ...(r.any_network ? { any_network: true } : {}),
        ...(r.prev_until && r.prev_until > Date.now() ? { old_url_valid_until: r.prev_until } : {}),
      })),
    };
  }

  /** These URLs lead nowhere from now on. */
  private async forgetHooks(...hashes: Array<string | null>): Promise<void> {
    for (const h of hashes) if (h) await again(async () => addresses(this.env, h).deleteHook(h));
  }

  private async revokeHook(name: string): Promise<{ revoked: boolean }> {
    const row = this.sql.exec<{ hash: string; prev_hash: string | null }>("SELECT hash, prev_hash FROM hooks WHERE name = ?", name).toArray()[0];
    if (!row) throw new RelayError(404, "not_found", `no hook named ${name}`);
    await this.forgetHooks(row.hash, row.prev_hash);
    this.sql.exec("DELETE FROM hooks WHERE name = ?", name);
    this.forgetHookRate(name);
    this.forgetHookCounts(name, true);
    return { revoked: true };
  }

  /** New URL; the old one keeps working for 24 hours. A hook that was turned off is on again. */
  private async rotateHook(name: string): Promise<{ url_path: string; old_url_valid_until: number }> {
    const me = this.requireKeys();
    const row = this.sql.exec<{ hash: string; prev_hash: string | null }>("SELECT hash, prev_hash FROM hooks WHERE name = ?", name).toArray()[0];
    if (!row) throw new RelayError(404, "not_found", `no hook named ${name}`);
    const secret = randomToken(128);
    const hash = await sha256Hex(secret);
    await this.forgetHooks(row.prev_hash);
    await again(async () => addresses(this.env, hash).putHook(hash, me.code));
    const until = Date.now() + 24 * 3600 * 1000;
    this.sql.exec("UPDATE hooks SET prev_hash = hash, prev_until = ?, hash = ?, enabled = 1 WHERE name = ?", until, hash, name);
    this.forgetHookRate(name);
    // (The person did what the line said: it starts again from 0. The pauses of senders stay.)
    this.forgetHookCounts(name, false);
    return { url_path: `/h/${secret}`, old_url_valid_until: until };
  }

  /** Since when no connection of this session is here (ms). Infinity: it was never open, or its row is gone. */
  private closedFor(session: string, now: number): number {
    const r = this.sql.exec<{ last_seen: number }>("SELECT last_seen FROM sessions WHERE name = ?", session).toArray()[0];
    return r ? Math.max(0, now - r.last_seen) : Infinity;
  }

  /** Files from webhooks today: of this webhook, and of this person (with the files of chat apps); then the same for files with a wrong signature. */
  private hookFileKeys(name: string): [string, string, string, string] {
    return [`outside:hook:${name}:${utcDay()}`, `outside:${utcDay()}`, `outside-no:hook:${name}:${utcDay()}`, `outside-no:${utcDay()}`];
  }

  /** The newest connection of this session whose helper still has its agent. */
  private hookSocket(session: string): { ws: WebSocket; a: Attachment } | null {
    return newestOf(this.sockets().filter((x) => x.a.session === session && this.hookPass.takes(x.ws)));
  }

  /** Did this session's connection end with no goodbye in the last 10 seconds? */
  private brokeJustNow(session: string, now: number): boolean {
    const r = this.sql.exec<{ state: string | null; last_seen: number }>("SELECT state, last_seen FROM sessions WHERE name = ?", session).toArray()[0];
    return r !== undefined && r.state === "lost" && now - r.last_seen < 10_000;
  }

  // The counts of the webhooks, in `counters` (numbers, with a daily hash of a sender's network; docs/WHAT-THE-SERVER-SEES.md):
  //   hookfalse:<name>:<hour>, hookno:<name>:<hour>   requests with a wrong signature, and requests that a limit refused (25 hours)
  //   hookbad:<name>:<source>                         false events of one source at this webhook (24 hours after the last one)
  //   hookpause:<name>:<source>                       that source is refused here until `exp`
  //   hookok:<name>:<source>                          that source sent a real event here today (for files, on a day with many false ones)
  //   hookstrict:<name>                               only the service's own networks may send until `exp` (00:00 UTC)

  /** The end time of a counter, or 0 when there is none (or it ended). */
  private counterExp(k: string, now = Date.now()): number {
    const exp = this.sql.exec<{ exp: number }>("SELECT exp FROM counters WHERE k = ?", k).toArray()[0]?.exp ?? 0;
    return exp > now ? exp : 0;
  }

  private counterN(k: string, now = Date.now()): number {
    const r = this.sql.exec<{ n: number; exp: number }>("SELECT n, exp FROM counters WHERE k = ?", k).toArray()[0];
    return r && r.exp > now ? r.n : 0;
  }

  private setCounter(k: string, n: number, exp: number): void {
    this.sql.exec("INSERT INTO counters (k, n, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n, exp = excluded.exp", k, n, exp);
  }

  /** One more request of this kind in this hour. */
  private hookCount(kind: "false" | "no", name: string, n = 1): void {
    const hour = Math.floor(Date.now() / HOUR_MS);
    this.sql.exec("INSERT INTO counters (k, n, exp) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = n + excluded.n", `hook${kind}:${name}:${hour}`, n, (hour + 26) * HOUR_MS);
  }

  /** Requests of this kind in the last 24 hours. */
  private hookDay(kind: "false" | "no", name: string): number {
    const first = Math.floor(Date.now() / HOUR_MS) - 23;
    const prefix = `hook${kind}:${name}:`;
    // (A range, not LIKE: "_" in a name is a wildcard of LIKE. ";" comes right after ":".)
    return this.sql
      .exec<{ k: string; n: number }>("SELECT k, n FROM counters WHERE k >= ? AND k < ?", prefix, `hook${kind}:${name};`)
      .toArray()
      .filter((r) => Number(r.k.slice(prefix.length)) >= first)
      .reduce((s, r) => s + r.n, 0);
  }

  /** The counts of this minute of a webhook (it is made again, gets a new address, or ends). */
  private forgetHookRate(name: string): void {
    this.hookRate.delete(name);
    for (const k of [...this.hookFrom.keys()]) if (k.startsWith(`${name}|`)) this.hookFrom.delete(k);
  }

  /** A webhook made again or ended: its counts go. `all`: the pauses of senders too. */
  private forgetHookCounts(name: string, all: boolean): void {
    for (const kind of all ? ["hookfalse", "hookno", "hookbad", "hookpause", "hookok", "hookstrict"] : ["hookfalse", "hookno"]) this.sql.exec("DELETE FROM counters WHERE k >= ? AND k < ?", `${kind}:${name}:`, `${kind}:${name};`);
    if (all) this.sql.exec("DELETE FROM counters WHERE k = ?", `hookstrict:${name}`);
  }

  /** The Worker refused requests for this address by itself (hook-gate.ts): they count for the line that the person reads. */
  hookRefused(hash: string, n: number): void {
    this.req();
    const row = this.sql.exec<{ name: string }>("SELECT name FROM hooks WHERE hash = ? OR prev_hash = ?", hash, hash).toArray()[0];
    if (row && Number.isInteger(n) && n > 0 && n <= 1000) this.hookCount("no", row.name, n);
  }

  /**
   * POST /h/<secret>: the limits first, then the request goes to the open session as it came, and the answer of its helper
   * goes back to the service. Nothing is stored: no body, no header, no id of the event. When the session is not open, the
   * service hears the answer of closedAnswer(), and nothing waits anywhere.
   *
   * `from`: who sends (hook-gate.ts), as daily hashes. A stranger who has the address can never stop real events: the limits
   * of this person count only events that the helper took as real, and a false event is counted against its source, which is
   * then refused at this address for a growing time (other sources still pass).
   */
  async hookIn(hash: string, headers: HookHeaders, body: ArrayBuffer | Uint8Array, file: { name: string | null } | null = null, from: HookFrom = NO_SOURCE): Promise<HookResult> {
    this.req();
    if (!this.keys()) return { status: 404, body: { ok: false, error: "not_found" } };
    const now = Date.now();
    const row = this.sql
      .exec<{ name: string; session: string; signing: string; enabled: number; last_event: number | null; any_network: number }>(
        "SELECT name, session, signing, enabled, last_event, any_network FROM hooks WHERE hash = ? OR (prev_hash = ? AND prev_until > ?)",
        hash,
        hash,
        now,
      )
      .toArray()[0];
    if (!row) {
      // A rotated URL past its 24 hours: forget it in the Directory too.
      await this.forgetHooks(hash);
      return { status: 404, body: { ok: false, error: "not_found" } };
    }
    const kind = row.signing as SigningKind;
    const name = row.name;
    // Does the service publish the networks of its webhooks (hook-ranges.ts), and is it the service's own server, not one of the person's?
    const ranged = STRICT_KINDS.includes(kind) && !row.any_network && this.limits.hookServiceNetworks !== 0;
    const out = (a: HookAnswer, verdict: Verdict, more: Partial<Learned> = {}): HookResult => ({ ...a, learn: { kind, strict: ranged ? this.counterExp(`hookstrict:${name}`) : 0, verdict, ...more } });
    const refuse = (a: HookAnswer, more: Partial<Learned> = {}): HookResult => (this.hookCount("no", name), out(a, "refused", more));
    if (row.enabled !== 1) return out({ status: 410, body: { ok: false, error: "gone", message: "hook disabled" } }, "refused");
    if (file && !FILE_SIGNING.includes(kind)) return out({ status: 415, body: { ok: false, error: "no_files", message: "this webhook takes no files. Files work with a webhook of the kind github-actions or hmac-sha256" } }, "refused");
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
    const midnight = Date.parse(MailboxBase.nextUtcMidnight(now));

    // 1. On a day with false events, a webhook of a service that publishes its networks takes events only from them.
    if (ranged && this.counterExp(`hookstrict:${name}`, now) && !from.svcs.includes(kind)) return refuse(outsideAnswer(kind));
    // 2. A source that sent false events to this address is refused here for a growing time.
    const pause = Math.max(this.counterExp(`hookpause:${name}:${from.id}`, now), from.wide ? this.counterExp(`hookpause:${name}:${from.wide}`, now) : 0);
    if (pause) return refuse(limitAnswer(kind, (pause - now) / 1000, pausedSentence(pause)), { pause, ...(from.wide && this.counterExp(`hookpause:${name}:${from.wide}`, now) ? { widePause: pause } : {}) });

    // 3. A minute: one source at this webhook (it counts every request), and the real events of all webhooks of this person.
    const minute = Math.floor(now / 60_000);
    const restOfMinute = 60 - (now % 60_000) / 1000;
    const fk = `${name}|${from.id}`;
    if (this.hookFrom.size > 5000) this.hookFrom.clear();
    const f = this.hookFrom.get(fk)?.minute === minute ? this.hookFrom.get(fk)! : { minute, n: 0 };
    // (A shared source of a service counts only its real events, after the helper's answer: a stranger's false ones must not
    // use up the owner's number. S3.)
    const shared = from.shared === true;
    if (!shared) f.n += 1;
    this.hookFrom.set(fk, f);
    const r = this.hookRate.get(name) ?? { bucket: minute, real: 0, refused: false, overSince: null };
    if (minute !== r.bucket) {
      if (!(r.real >= this.limits.hookPerMinute && r.refused && minute - r.bucket === 1)) r.overSince = null;
      [r.bucket, r.real, r.refused] = [minute, 0, false];
    }
    this.hookRate.set(name, r);
    if ((shared ? f.n + 1 : f.n) > this.limits.hookPerMinute) {
      r.refused = true;
      // Real events above the limit for 10 minutes turn the webhook off (somebody who has only the address makes no real event).
      if (r.real >= this.limits.hookPerMinute) {
        r.overSince ??= minute * 60_000;
        if (now - r.overSince >= this.limits.hookDisableAfterMinutes * 60_000) {
          this.sql.exec("UPDATE hooks SET enabled = -1 WHERE name = ?", name);
          await this.hookOffTell(name, row.session);
          return out({ status: 410, body: { ok: false, error: "gone", message: "hook disabled" } }, "refused");
        }
      }
      return refuse(limitAnswer(kind, restOfMinute, "too many events for this webhook from this network in this minute. Nothing was delivered."));
    }
    if (this.hookTotal.minute !== minute) this.hookTotal = { minute, n: 0 };
    if (this.hookTotal.n >= this.limits.hookEventsPerMinuteTotal) return refuse(limitAnswer(kind, restOfMinute, "the webhooks of this person got too many events in this minute. Nothing was delivered."));

    // 4. A day of this person: real events, and their bytes (files: a number of them).
    if ((this.today().n.hooks ?? 0) >= this.limits.hookEventsPerDay / (stepNow() >= LESS_FOR_ONE ? 4 : 1))
      return refuse(limitAnswer(kind, (midnight - now) / 1000, "the webhooks of this person got too many events today. They work again at 00:00 UTC. Nothing was delivered."), { full: midnight });
    const counts = file ? this.hookFileKeys(name) : null;
    const n = (k: string) => this.sql.exec<{ n: number }>("SELECT n FROM counters WHERE k = ?", k).toArray()[0]?.n ?? 0;
    if (counts) {
      await this.month(FILES, "new files");
      if (n(counts[0]) >= this.limits.outsideFilesPerDay || n(counts[1]) >= this.limits.outsideFilesPerPersonDay)
        return refuse({ status: 429, body: { ok: false, error: "files_limit", message: `too many files today; the limit resets at ${MailboxBase.nextUtcMidnight()} (midnight UTC)` } });
      // Many files with a wrong signature today (each one went to the person's computer): from now on files come only from a
      // network that sent a real event here today. Events still pass from every network.
      if ((n(counts[2]) >= this.limits.outsideFilesPerDay || n(counts[3]) >= this.limits.outsideFilesPerPersonDay) && !this.counterExp(`hookok:${name}:${from.id}`, now))
        return refuse({ status: 429, body: { ok: false, error: "files_limit", message: `too many files with a wrong signature came today; until ${MailboxBase.nextUtcMidnight()} (midnight UTC) files come only from a network whose events arrived today` } });
    } else if ((this.today().n.hookBytes ?? 0) + bytes.length > this.limits.hookBytesPerDay) {
      return refuse(limitAnswer(kind, (midnight - now) / 1000, "the webhooks of this person got too much data today. They work again at 00:00 UTC. Nothing was delivered."));
    }

    // 5. The open session.
    let sock = this.hookSocket(row.session);
    // A short break of the connection (no goodbye, some seconds ago): the helper is back in a moment, and the request waits for it.
    if (!sock && this.brokeJustNow(row.session, now)) for (const end = now + backMs(kind, this.limits.hookAnswerMs); !sock && Date.now() < end; sock = this.hookSocket(row.session)) await new Promise((x) => setTimeout(x, 100));
    if (!sock) return out(closedAnswer(kind, this.closedFor(row.session, now)), "closed");
    // (Sentry's second is counted from the start of the request; every other service leaves room for a wait before it.)
    const waitMs = () => answerMs(kind, file !== null, this.limits.hookAnswerMs) - (kind === "sentry" ? Math.min(Date.now() - now, backMs(kind, this.limits.hookAnswerMs)) : 0);
    const passOn = (to: { ws: WebSocket }) => this.hookPass.pass(to.ws, randomToken(96), { hook: name, at: now, headers, file }, bytes, waitMs());
    let got = await passOn(sock);
    // The helper lost its agent (the window closed, or the agent loads peerlink again): nothing was delivered. A newer helper of
    // the session (a reload) gets it, also one that comes in the next 2 seconds; else the service hears "closed".
    if (got?.r === "closed") {
      this.hookPass.agentGone(sock.ws);
      let next = this.hookSocket(row.session);
      for (const end = Date.now() + backMs(kind, this.limits.hookAnswerMs); !next && Date.now() < end; next = this.hookSocket(row.session)) await new Promise((x) => setTimeout(x, 100));
      if (!next) return out(closedAnswer(kind, 0), "closed");
      [sock, got] = [next, await passOn(next)];
      if (got?.r === "closed") {
        this.hookPass.agentGone(next.ws);
        return out(closedAnswer(kind, 0), "closed");
      }
    }
    const answer = got && helperAnswer(got);
    if (!answer) {
      // (Is that helper still there? One that answers nothing is closed as "lost", so the next event hears "closed" at once.)
      const there = sock;
      if (!got && this.sockets().some((x) => x.ws === there.ws)) this.onUnconfirmed(there.ws, there.a);
      return out(noAnswer(kind), "none");
    }
    const add = (k: string) => this.sql.exec("INSERT INTO counters (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1", k, now + 2 * DAY_MS);
    if (got!.r === "false" && shared) {
      // A shared source of a service (Stripe; GitHub or GitLab with no id): the owner's real events come from it too, so it
      // is never paused (S3): a stranger who has the address can never stop the real events. Counted for the person's line.
      if (ranged) this.setCounter(`hookstrict:${name}`, 1, midnight);
      this.hookCount("false", name);
      if (counts) for (const k of counts.slice(2)) add(k);
      return out(answer, "false");
    }
    if (got!.r === "false") {
      // Counted against its source, never against the person: that source is refused at this address for a growing time.
      const strikes = this.counterN(`hookbad:${name}:${from.id}`, now) + 1;
      const until = now + pauseMs(strikes, this.limits.hookPauseMs);
      this.setCounter(`hookbad:${name}:${from.id}`, strikes, now + DAY_MS);
      if (until > now) this.setCounter(`hookpause:${name}:${from.id}`, 1, until);
      let widePause = 0;
      if (from.wide) {
        const wide = this.counterN(`hookbad:${name}:${from.wide}`, now) + 1;
        this.setCounter(`hookbad:${name}:${from.wide}`, wide, now + DAY_MS);
        if (wide >= WIDE_AFTER && this.limits.hookPauseMs > 0) this.setCounter(`hookpause:${name}:${from.wide}`, 1, (widePause = now + pauseMs(wide - WIDE_AFTER + 1, this.limits.hookPauseMs)));
      }
      if (ranged) this.setCounter(`hookstrict:${name}`, 1, midnight);
      this.hookCount("false", name);
      if (counts) for (const k of counts.slice(2)) add(k);
      return out(answer, "false", { ...(until > now ? { pause: until } : {}), ...(widePause ? { widePause } : {}) });
    }
    if (got!.r === "duplicate") return out(answer, "duplicate");
    // A real sender (taken, ignored, a challenge, or a file that the session does not take): it counts for this person.
    if (shared) f.n += 1;
    this.hookTotal.n += 1;
    r.real += 1;
    this.spend("hooks", 1, Infinity);
    if (counts) for (const k of counts.slice(0, 2)) add(k);
    else this.spend("hookBytes", bytes.length, Infinity);
    // The networks of real senders, for a day with many files of a wrong signature (then files come only from them): for a
    // file, and for an event on a day with such files. (Else no row: an event writes nothing for this.)
    if ((counts || n(this.hookFileKeys(name)[3]) > 0) && !this.counterExp(`hookok:${name}:${from.id}`, now)) this.setCounter(`hookok:${name}:${from.id}`, 1, midnight);
    // (The list shows minutes.)
    if (now - (row.last_event ?? 0) >= 60_000) this.sql.exec("UPDATE hooks SET last_event = ? WHERE name = ?", now, name);
    return out(answer, "real");
  }

  protected contactState(code: string): "allowed" | "blocked" | null {
    const r = this.sql.exec<{ state: string }>("SELECT state FROM contacts WHERE code = ?", code).toArray()[0];
    return (r?.state as "allowed" | "blocked" | undefined) ?? null;
  }

  /** Is there room for this code in the contact list (it is there already, or the list is not full)? */
  private hasRoomFor(code: string): boolean {
    return this.contactCount() < this.limits.maxContacts || this.sql.exec("SELECT 1 FROM contacts WHERE code = ?", code).toArray().length > 0;
  }

  protected setContact(code: string, state: "allowed" | "blocked"): void {
    if (this.contactState(code) === state) return; // nothing new: nothing is written
    if (state === "allowed" && !this.hasRoomFor(code)) throw new RelayError(429, "rate_limited", `max ${this.limits.maxContacts} contacts per code`);
    this.sql.exec("INSERT INTO contacts (code, state, ts) VALUES (?, ?, ?) ON CONFLICT(code) DO UPDATE SET state = excluded.state, ts = excluded.ts", code, state, Date.now());
    if (state === "allowed") this.sql.exec("DELETE FROM strangers WHERE code = ?", code);
  }

  private contactCount(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM contacts").one().n;
  }

  /** Envelopes waiting in this mailbox (all sessions). */
  protected queuedCount(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM envelopes").one().n;
  }

  private async listSessionsOf(code: string): Promise<{ sessions: SessionInfo[] }> {
    const me = this.requireKeys();
    if (code === me.code) return { sessions: this.sessionInfos() };
    return this.other(code).sessionsFor(me.code);
  }

  /** Session details, only for accepted contacts. */
  sessionsFor(requester: string): { sessions: SessionInfo[] } {
    this.req();
    this.requireKeys();
    if (this.contactState(requester) !== "allowed") throw new RelayError(403, "forbidden", "you are not an accepted contact of this code");
    // Sessions are private: a contact never learns which sessions exist (not the count, not the ids).
    // Shared sessions are announced by the owner's helper, inside the encryption.
    void requester;
    return { sessions: [] };
  }

  private async rotateKeys(args: Record<string, unknown>): Promise<{ ok: true }> {
    const k = this.requireKeys();
    const sign_pk = str(args.sign_pk, "sign_pk");
    const box_pk = str(args.box_pk, "box_pk");
    keysFromB64({ sign_pk, box_pk });
    const ts = Number(args.ts);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > REQUEST_MAX_SKEW_MS) throw new RelayError(400, "bad_request", "bad ts");
    const msg = rotateMessage(k.code, sign_pk, box_pk, ts);
    if (!(await verifyEd25519(k.sign_pk, str(args.sig_old, "sig_old"), msg))) throw new RelayError(401, "unauthorized", "old key signature invalid");
    if (!(await verifyEd25519(sign_pk, str(args.sig_new, "sig_new"), msg))) throw new RelayError(401, "unauthorized", "new key signature invalid");
    this.setMeta("sign_pk", sign_pk);
    this.setMeta("box_pk", box_pk);
    // New keys: every chat app is disconnected (its key was sealed for the old key).
    if (this.chatUsed()) await this.chat.closeAll();
    this.setMeta("rotated", String(Date.now()));
    this.keyCache = undefined;
    return { ok: true };
  }

  // ---------------------------------------------------------------- usernames
  //
  // The Directory has the one list of names. This mailbox keeps a copy of its owner's name, so a login or an
  // accepted invite costs no extra request. A username goes to one other person only: the one at the other
  // end of an accepted invite link. There is no operation that looks a name up.

  private usernamesOn(): boolean {
    return this.limits.newUsernamesPerIpDay > 0;
  }

  private needUsernames(): void {
    if (!this.usernamesOn()) throw new RelayError(501, "usernames_off", "this peerlink server has no usernames");
  }

  /** The owner's username, or null. */
  private myUsername(): string | null {
    return this.usernamesOn() ? this.getMeta("username") : null;
  }

  /** The Directory's answer into this mailbox's copy (also after a claim whose second half failed). */
  private async syncUsername(): Promise<UsernameAnswer> {
    const me = this.requireKeys().code;
    const username = await again(async () => codes(this.env, me).getUsername(me));
    if (!username) this.sql.exec("DELETE FROM meta WHERE k = 'username'");
    else if (this.getMeta("username") !== username) this.setMeta("username", username);
    return { username };
  }

  private claiming: Promise<unknown> = Promise.resolve();

  /** One claim after the other: two names at the same moment for one code would both look like its first one. */
  private claimUsername(args: Record<string, unknown>, net: string): Promise<UsernameAnswer> {
    const r = this.claiming.then(() => this.claimNow(args, net));
    this.claiming = r.catch(() => {});
    return r;
  }

  private async claimNow(args: Record<string, unknown>, net: string): Promise<UsernameAnswer> {
    this.needUsernames();
    const name = usernameOf(args.name);
    if (!name) throw new RelayError(400, "bad_request", "a username has 4 to 20 letters a-z, numbers and single hyphens, and starts with a letter");
    const me = this.requireKeys().code;
    const mine = codes(this.env, me);
    const start = await mine.claimStart(me, name);
    if (start.r === "final") throw new RelayError(409, "name_final", `your username is ${start.own}, and a username never changes`);
    if (start.r === "take") {
      const no = async (status: number, code: string, message: string) => {
        await mine.claimDone(me, name, false);
        return new RelayError(status, code, message);
      };
      const today = `names:${utcDay()}`;
      const tries = this.sql.exec<{ n: number }>("SELECT n FROM counters WHERE k = ?", today).toArray()[0]?.n ?? 0;
      if (tries >= this.limits.usernameTriesPerCodeDay) throw await no(429, "rate_limited", `you tried ${this.limits.usernameTriesPerCodeDay} names today, the most for one day`);
      // A busy network: the claim brings proof of work (nameWork: this code, this name, a time of the last 10 minutes).
      const ts = Number(args.ts);
      const work = Number.isFinite(ts) && Math.abs(Date.now() - ts) <= 10 * 60_000 && typeof args.nonce === "string" && args.nonce.length <= 64 ? leadingZeroBits(new Uint8Array(await crypto.subtle.digest("SHA-256", ab(powInput(nameWork(me, name, ts), args.nonce))))) : -1;
      const net_ = await networks(this.env, net).nameTry(net, work);
      if (typeof net_ === "object") throw await no(400, "work_needed", String(net_.bits));
      this.sql.exec("INSERT INTO counters (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1", today, Date.now() + 2 * DAY_MS);
      if (net_ === "limit") throw await no(429, "rate_limited", "too many usernames came from this network today");
      if (!(await (await names(this.env, name)).takeName(name, me))) {
        await networks(this.env, net).nameNotTaken(net);
        throw await no(409, "name_unavailable", `@${name} is not available`);
      }
      await mine.claimDone(me, name, true);
    }
    return this.syncUsername();
  }

  // ---------------------------------------------------------------- email (email.ts)

  private deskOnce: EmailDesk | undefined;
  private get desk(): EmailDesk {
    if (!this.deskOnce) codeColumns(this.sql);
    return (this.deskOnce ??= new EmailDesk(this.sql, this.env, this.limits));
  }

  // ---------------------------------------------------------------- orgs (org.ts)

  private orgsOnce: OrgDesk | undefined;
  private get orgs(): OrgDesk {
    if (!this.orgsOnce) void this.desk;
    return (this.orgsOnce ??= new OrgDesk({ sql: this.sql, env: this.env, limits: this.limits, code: () => this.requireKeys().code, username: () => this.myUsername(), purge: () => this.desk.purge() }));
  }

  /** From another object of this relay: this account was taken off the list of that org (a Durable Object has no public door). */
  orgForgotten(id: string): void {
    this.req();
    if (this.keys()) this.orgs.forgotten(id);
  }

  /** First notices to colleagues that this code sent today, counted here (in memory: the same colleague one time). */
  private orgTold = { day: "", codes: new Set<string>() };

  /** For a hidden notice: my org, while today's number of new colleagues is not used up. */
  private orgOfNotice(): { org?: string } {
    const id = this.orgs.activeId();
    if (!id) return {};
    const n = this.sql.exec<{ n: number }>("SELECT n FROM counters WHERE k = ?", `org-new:${utcDay()}`).toArray()[0]?.n ?? 0;
    return n < this.limits.orgNewContactsPerDay ? { org: id } : {};
  }

  /**
   * A hidden notice of a colleague who is no contact here (a share, a request for access): it goes to the sessions that are
   * open now, and nothing is kept for a closed one. The answer is the one of a dropped notice, at the same speed: the sender
   * learns nothing. (The helper shows one line for the person, and only when that code is in its own org list.)
   */
  private orgNotice(env: Envelope): DeliverResult & { orgNew: true } {
    const frame = (seq: number) => `{"t":"env","seq":${seq},"env":${JSON.stringify(env)}}`;
    for (const s of this.sockets()) {
      try {
        s.ws.send(frame(-(1 + Math.floor(Math.random() * 2 ** 46))));
      } catch {
        /* closed under us */
      }
    }
    return { status: "request_sent", id: env.id, session: null, orgNew: true };
  }

  /** The Directory's answer into this mailbox's copy: a login costs no extra request. */
  private emailMeta<T extends EmailState>(s: T): T {
    if (!s.email) this.sql.exec("DELETE FROM meta WHERE k = 'email'");
    else if (this.getMeta("email") !== String(s.off_at ?? 0)) this.setMeta("email", String(s.off_at ?? 0));
    return s;
  }

  private emailKnown(): boolean {
    const v = this.getMeta("email");
    return v !== null && (v === "0" || Number(v) > Date.now());
  }

  // ---------------------------------------------------------------- invites

  /** Owner creates a single-use invite. The payload is encrypted by the owner with a key the relay never sees. */
  private async createInvite(args: Record<string, unknown>): Promise<{ token: string; expires: number }> {
    const me = this.requireKeys();
    const hours = Math.min(Math.max(Number(args.expires_in_hours ?? 24) || 24, 1 / 60), MAX_INVITE_HOURS);
    // (0.3.0: a check value, not the inviter's words. The words of a helper before it: "update peerlink".)
    const payload = str(args.payload, "payload", 64);
    if (!/^[0-9a-f]{64}$/.test(payload)) throw new RelayError(409, "old_helper", `update peerlink: an invite keeps no words at the server now. Run in a terminal: ${SETUP_LINE}`);
    const name = sealedName(args.name);
    this.sql.exec("DELETE FROM invites WHERE expires < ?", Date.now());
    const open = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM invites").one().n;
    if (open >= this.limits.maxOpenInvites) throw new RelayError(429, "rate_limited", `max ${this.limits.maxOpenInvites} open invites per code`);
    const dayKey = `invites:${utcDay()}`;
    const today = this.sql.exec<{ n: number }>("SELECT n FROM counters WHERE k = ?", dayKey).toArray()[0]?.n ?? 0;
    if (today >= this.limits.invitesPerDay) throw new RelayError(429, "rate_limited", `max ${this.limits.invitesPerDay} new invites per code per day`);
    this.sql.exec("INSERT INTO counters (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1", dayKey, Date.now() + 2 * 24 * 3600 * 1000);
    // The client may choose the token (derived from the link's secret, so the link needs only the
    // secret). 22 base64url characters = 132 bits; a token in use is refused.
    let token: string;
    if (args.token !== undefined) {
      token = str(args.token, "token", 22);
      if (!/^[A-Za-z0-9_-]{22}$/.test(token)) throw new RelayError(400, "bad_request", "token must be 22 base64url characters");
    } else token = randomToken(128);
    const hash = await sha256Hex(token);
    const expires = Date.now() + hours * 3600 * 1000;
    if (!(await addresses(this.env, hash).putInvite(hash, me.code, expires))) throw new RelayError(409, "conflict", "this invite token is in use");
    this.sql.exec("INSERT INTO invites (hash, expires, payload, name) VALUES (?, ?, ?, ?)", hash, expires, payload, name);
    return { token, expires };
  }

  /** The owner takes an open link back (it went to the wrong person), named by the hash of its token. false: used, over, or not one of mine. */
  private async cancelInvite(hash: string): Promise<{ cancelled: boolean }> {
    if (!this.sql.exec("SELECT 1 FROM invites WHERE hash = ? AND expires >= ?", hash, Date.now()).toArray().length) return { cancelled: false };
    this.sql.exec("DELETE FROM invites WHERE hash = ?", hash);
    await again(async () => addresses(this.env, hash).deleteInvite(hash));
    return { cancelled: true };
  }

  /**
   * In the ACCEPTER's mailbox (signed request already verified): look up the
   * invite and accept it in the owner's mailbox, in one round trip for the client.
   */
  private async acceptInviteOut(args: Record<string, unknown>): Promise<unknown> {
    const me = this.requireKeys();
    const token = str(args.token, "token", 64);
    const relay = str(args.relay, "relay", 80);
    const payload = str(args.payload, "payload", 64);
    const hash = await sha256Hex(token);
    // (A used link stays known until it expires: the same person can ask again when the first answer was lost.)
    const inv = await again(async () => addresses(this.env, hash).getInvite(hash));
    if (!inv) throw new RelayError(410, "gone", "this invite link is used, expired or unknown");
    if (inv.code === me.code) {
      // My own link, accepted in another of my sessions (the helper links the two sessions itself):
      // it is used up here too, so nobody else can accept it later. The answer stays the same.
      this.sql.exec("DELETE FROM invites WHERE hash = ?", hash);
      await again(async () => addresses(this.env, hash).deleteInvite(hash));
      throw new RelayError(400, "bad_request", "this is your own invite link");
    }
    if (!/^[0-9a-f]{64}$/.test(payload)) throw new RelayError(409, "old_helper", `update peerlink: an invite keeps no words at the server now. Run in a terminal: ${SETUP_LINE}`);
    // Before the link is used up: a full contact list here would leave the inviter with a one-sided contact.
    if (!this.hasRoomFor(inv.code)) throw new RelayError(429, "rate_limited", `you have ${this.limits.maxContacts} contacts, the most for one person. Remove one, then accept the link again`);
    // Each side gets the other one's username from the relay's own list, never from what a client says.
    const username = this.usernamesOn() ? this.myUsername() : undefined;
    // (The accepter's own time of the accept, keyed with the link's secret: the inviter judges the link's end by it. S9.)
    const at = Number(args.at);
    const atCheck = typeof args.at_check === "string" && /^[0-9a-f]{64}$/.test(args.at_check) && Number.isSafeInteger(at) && at > 0 ? { at, check: args.at_check } : null;
    const owner = (await this.other(inv.code).acceptInvite(hash, me, relay, payload, username, sealedName(args.name), atCheck)) as InviteOwner;
    // Messages from the inviter must not land in "requests".
    this.setContact(owner.code, "allowed");
    return owner;
  }

  /** In the OWNER's mailbox: consume the token, allow the accepter, tell the owner. */
  async acceptInvite(hash: string, accepter: Keys, relay: string, payload: string, theirName?: string | null, sealed: string | null = null, atCheck: { at: number; check: string } | null = null): Promise<InviteOwner> {
    this.req();
    const me = this.requireKeys();
    const mine = this.usernamesOn() ? { username: this.myUsername() } : {};
    const now = Date.now();
    this.sql.exec("DELETE FROM invites_used WHERE expires < ?", now);
    const used = this.sql.exec<{ payload: string }>("SELECT payload FROM invites_used WHERE hash = ? AND code = ?", hash, accepter.code).toArray()[0];
    if (used && this.contactState(accepter.code) === "allowed") return { code: me.code, sign_pk: me.sign_pk, box_pk: me.box_pk, payload: used.payload, ...mine };
    const row = this.sql.exec<{ expires: number; payload: string; name: string | null }>("SELECT expires, payload, name FROM invites WHERE hash = ?", hash).toArray()[0];
    if (row && row.expires >= Date.now() && !this.hasRoomFor(accepter.code))
      throw new RelayError(429, "rate_limited", `the person who made this link has ${this.limits.maxContacts} contacts, the most for one person. The link still works after they remove one`);
    // One step with no wait in it: two people with one link can never both get it.
    this.sql.exec("DELETE FROM invites WHERE hash = ?", hash);
    if (!row || row.expires < now) throw new RelayError(410, "gone", "this invite link is used, expired or unknown");
    // What the inviter's helper needs to connect the accepter, when it is open now or at its next login: the code, the public
    // keys, the server, the username (all of it account data that this server has anyway) and the accepter's check value.
    // No words, and no notice that waits: an open helper hears it at once (tell), a closed one asks at its login.
    this.sql.exec(
      "INSERT OR REPLACE INTO invites_used (hash, code, payload, expires, theirs, sign_pk, box_pk, relay, username, their_name, at, seen, at_check) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)",
      // (username: "" = this person has no username; NULL = this server has no usernames.)
      hash, accepter.code, row.payload, row.expires, payload, accepter.sign_pk, accepter.box_pk, relay, theirName === null ? "" : (theirName ?? null), sealed, atCheck?.at ?? now, atCheck?.check ?? null,
    );
    this.setContact(accepter.code, "allowed");
    await this.tell("invite_accepted", `${accepter.code} accepted your invite.`, MailboxBase.acceptedData(hash, { code: accepter.code, sign_pk: accepter.sign_pk, box_pk: accepter.box_pk, relay, theirs: payload, username: theirName, name: sealed, atCheck }), null);
    return { code: me.code, sign_pk: me.sign_pk, box_pk: me.box_pk, payload: row.payload, ...(row.name ? { name: row.name } : {}), ...mine };
  }

  private static acceptedData(hash: string, r: { code: string; sign_pk: string; box_pk: string; relay: string; theirs: string; username: string | null | undefined; name?: string | null; atCheck?: { at: number; check: string } | null }): Record<string, string | null> {
    // (username: null says "this person has no username", and the inviter's helper never takes a name that a client gave;
    // no username at all: this server has no usernames.)
    return { code: r.code, sign_pk: r.sign_pk, box_pk: r.box_pk, relay: r.relay, payload: r.theirs, token_hash: hash, ...(r.username === undefined ? {} : { username: r.username }), ...(r.name ? { name: r.name } : {}), ...(r.atCheck ? { at: String(r.atCheck.at), at_check: r.atCheck.check } : {}) };
  }

  /** The inviter's helper at its login: the links of mine that people used, which no helper of mine has taken yet. */
  private invitesDone(): { used: Array<Record<string, string | number>> } {
    this.sql.exec("DELETE FROM invites_used WHERE expires < ?", Date.now());
    const rows = this.sql.exec<{ hash: string; code: string; theirs: string | null; sign_pk: string | null; box_pk: string | null; relay: string | null; username: string | null; their_name: string | null; at: number | null; at_check: string | null }>(
      "SELECT hash, code, theirs, sign_pk, box_pk, relay, username, their_name, at, at_check FROM invites_used WHERE seen = 0 AND theirs IS NOT NULL ORDER BY at LIMIT 50",
    ).toArray();
    return { used: rows.map((r) => ({ ...MailboxBase.acceptedData(r.hash, { code: r.code, sign_pk: r.sign_pk!, box_pk: r.box_pk!, relay: r.relay!, theirs: r.theirs!, username: r.username === "" ? null : (r.username ?? undefined), name: r.their_name, atCheck: r.at_check && r.at ? { at: r.at, check: r.at_check } : null }), at: r.at ?? 0 })) };
  }

  // ---------------------------------------------------------------- send and deliver

  /** From the owner: validate, apply sender limits, and hand to the recipient's Mailbox. */
  protected async sendEnvelope(raw: unknown, opts: DeliverOpts): Promise<DeliverResult> {
    const me = this.requireKeys();
    let env: Envelope;
    try {
      env = validateEnvelope(raw);
    } catch (e) {
      throw new RelayError(400, "bad_envelope", e instanceof Error ? e.message : "bad envelope");
    }
    if (env.kind !== "peer" && env.kind !== "receipt") throw new RelayError(400, "bad_request", "clients send only peer and receipt envelopes");
    if (env.from !== me.code) throw new RelayError(403, "forbidden", "from must be your own code");
    await this.month(isYoung(this.since()) ? NEW_PEOPLE : ALL, "new messages");
    if (env.kind === "receipt") return this.sendReceipt(env);
    if (envelopeBytes(env) > this.limits.maxEnvelopeBytes) throw new RelayError(413, "too_large", `envelope over ${this.limits.maxEnvelopeBytes} bytes`);

    const now = Date.now();
    this.sendTimes = this.sendTimes.filter((t) => now - t < 60_000);
    if (this.sendTimes.length >= this.limits.peerPerMinute) throw new RelayError(429, "rate_limited", `max ${this.limits.peerPerMinute} messages per minute`);
    const sentTo = (n: number) => {
      const to = (this.today().to ??= {});
      to[env.to] = Math.max(0, (to[env.to] ?? 0) + n);
    };
    if ((this.today().to?.[env.to] ?? 0) >= this.limits.peerPerDayPair) throw new RelayError(429, "rate_limited", `max ${this.limits.peerPerDayPair} messages per day to one code`);
    const reqKey = `req_out:${utcDay(now)}`;
    const reqOut = this.sql.exec<{ n: number }>("SELECT n FROM counters WHERE k = ?", reqKey).toArray()[0]?.n ?? 0;
    const bytes = envelopeBytes(env);
    this.spend("messages", 1, this.limits.messagesPerDay);
    this.spend("bytes", bytes, this.limits.envelopeBytesPerDay);
    // Reserve before the await: sends that run at the same time must not all pass the same check.
    const slot = now + Math.random();
    this.sendTimes.push(slot);
    sentTo(1);
    // A place for a new contact request, before the answer: but to a contact it will almost never be one (no rows for nothing).
    const countRequest = () => void this.sql.exec("INSERT INTO counters (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1", reqKey, now + 2 * 24 * 3600 * 1000);
    const known = env.to === me.code || this.contactState(env.to) === "allowed";
    const reserved = !known && reqOut < this.limits.requestsPerSenderDay;
    if (reserved) countRequest();
    const release = (requestToo: boolean) => {
      this.sendTimes = this.sendTimes.filter((t) => t !== slot);
      sentTo(-1);
      this.spend("messages", -1, this.limits.messagesPerDay);
      this.spend("bytes", -bytes, this.limits.envelopeBytesPerDay);
      if (requestToo && reserved) this.sql.exec("UPDATE counters SET n = MAX(n - 1, 0) WHERE k = ?", reqKey);
    };

    const o = { ...opts, noNewRequests: reqOut >= this.limits.requestsPerSenderDay, ...(env.session === CONTROL_SESSION ? this.orgOfNotice() : {}) };
    let result: DeliverResult & { accepted?: true; orgNew?: true };
    try {
      if (env.to === me.code) result = await this.deliver(env, o);
      else result = await this.other(env.to).deliver(env, o);
    } catch (e) {
      release(true);
      throw e;
    }
    // Between Mailboxes only: the client never learns it (a blocked sender must not learn that it is blocked).
    const accepted = result.accepted === true;
    delete result.accepted;
    // The same: a first notice to a colleague counts for today (10 new colleagues a day), and the client never learns it.
    if (result.orgNew) {
      const day = utcDay(now);
      if (this.orgTold.day !== day) this.orgTold = { day, codes: new Set() };
      if (!this.orgTold.codes.has(env.to)) this.sql.exec("INSERT INTO counters (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1", `org-new:${day}`, now + 2 * 24 * 3600 * 1000);
      this.orgTold.codes.add(env.to);
    }
    delete result.orgNew;
    // The new-request slot counts only when a new request was made.
    if (result.status !== "request_sent" && reserved) this.sql.exec("UPDATE counters SET n = MAX(n - 1, 0) WHERE k = ?", reqKey);
    if (result.status === "request_sent" && known) countRequest();

    // Count only what the recipient took. (A message that was refused because the session is not open still counts for this
    // minute: a sender that tries again and again must slow down.)
    if (result.status === "closed" || result.status === "offline") {
      sentTo(-1);
      this.spend("messages", -1, this.limits.messagesPerDay);
      this.spend("bytes", -bytes, this.limits.envelopeBytesPerDay);
    } else if (result.status === "needs_session_choice") release(false);
    else {
      this.sql.exec("DELETE FROM counters WHERE exp < ?", now);
      // Replies from someone you write to must not land in "requests", but only from a code that accepted
      // you: a message to a stranger (a mistyped code) is a contact request and makes nobody a contact.
      if (accepted && env.to !== me.code && this.contactCount() < this.limits.maxContacts) this.sql.exec("INSERT OR IGNORE INTO contacts (code, state, ts) VALUES (?, 'allowed', ?)", env.to, now);
    }
    await this.afterSend(env, result, opts);
    return result;
  }

  private receiptTimes: number[] = [];

  /**
   * An end-to-end encrypted receipt for the code that sent us a message. Small, its own per-minute
   * limit, never a contact request, and only to a code that this one may write to.
   */
  private async sendReceipt(env: Envelope): Promise<DeliverResult> {
    if (envelopeBytes(env) > 4096) throw new RelayError(413, "too_large", "receipt over 4096 bytes");
    this.spend("receipts", 1, this.limits.receiptsPerDay);
    const now = Date.now();
    this.receiptTimes = this.receiptTimes.filter((t) => now - t < 60_000);
    if (this.receiptTimes.length >= this.limits.receiptsPerMinute) throw new RelayError(429, "rate_limited", `max ${this.limits.receiptsPerMinute} receipts per minute`);
    this.receiptTimes.push(now);
    const me = this.requireKeys();
    if (env.to === me.code) return this.deliverReceipt(env);
    return this.other(env.to).deliverReceipt(env);
  }

  /** RPC from the receipt sender's Mailbox: push to the session that sent the message, or any live one. */
  async deliverReceipt(env: Envelope): Promise<DeliverResult> {
    this.req();
    const me = this.requireKeys();
    if (env.to !== me.code || env.kind !== "receipt") throw new RelayError(400, "bad_request", "wrong mailbox");
    // Only from a code this mailbox wrote to (or allowed); the answer never tells the sender.
    const quiet: DeliverResult = { status: "queued", id: env.id, session: null };
    if (env.from !== me.code && this.contactState(env.from) !== "allowed") return quiet;
    if (this.queuedCount() >= this.limits.maxQueued) return quiet;
    const live = this.sockets();
    const name = env.session ? splitTarget(env.session).name : null;
    const sock = (name ? live.find((s) => s.a.session === name) : undefined) ?? live[0] ?? null;
    return this.inSameTime(async () => {
      await this.put(env, sock ? sock.a.session : name, sock, null, null, QUIET_MS);
      return quiet;
    });
  }

  /** Extension point (presence, receipts). */
  protected async afterSend(_env: Envelope, _result: DeliverResult, _opts: DeliverOpts): Promise<void> {}

  /** RPC from the sender's Mailbox. `accepted`: this code accepted the sender (for the sender's Mailbox only). */
  async deliver(env: Envelope, opts: DeliverOpts = {}): Promise<DeliverResult & { accepted?: true; orgNew?: true }> {
    this.req();
    const me = this.requireKeys();
    if (env.to !== me.code) throw new RelayError(400, "bad_request", "wrong mailbox");
    const state = env.from === me.code ? "allowed" : this.contactState(env.from);
    // Do not tell a blocked sender that it is blocked: a person who was a contact gets the answer for a session that is not
    // shared; somebody who never was one gets the answers for a request that waits.
    if (state === "blocked") {
      if (this.sql.exec("SELECT 1 FROM strangers WHERE code = ? AND blocked = 1", env.from).toArray().length)
        return env.session === CONTROL_SESSION ? { status: "request_sent", id: env.id, session: null } : this.passRequest(env, opts, true);
      return env.session === CONTROL_SESSION ? MailboxBase.unseen(env) : this.inSameTime(async () => MailboxBase.unseen(env));
    }
    // A hidden notice (share, rename, access) from someone who is not a contact is no contact request. It is dropped, but
    // for a colleague: both are members of one org now. Two ids are compared inside this object and no other object is
    // asked, so the answer and its time are the same for a stranger, for a member of another org and for an individual.
    if (state === null && env.session === CONTROL_SESSION) return opts.org !== undefined && opts.org === this.orgs.activeId() ? this.orgNotice(env) : { status: "request_sent", id: env.id, session: null };
    if (state === null) return this.passRequest(env, opts);
    if (this.queuedCount() >= this.limits.maxQueued) throw new RelayError(429, "rate_limited", "the recipient's mailbox is full");
    // Not shared with the sender (an answer, a hidden notice, no session named): open or closed, the answer is the same.
    if (env.from !== me.code && this.hiddenFrom(env.from, env.session)) {
      if (env.session === CONTROL_SESSION) await this.route(env, opts);
      else await this.inSameTime(() => this.route(env, { ...opts, waitMs: QUIET_MS }));
      return { ...MailboxBase.unseen(env), accepted: true };
    }
    return { ...(await this.route(env, opts)), accepted: true };
  }

  /**
   * An answer that must not say if the session is open, and not by its speed either: an open session confirms in some hundredths
   * of a second, a closed one at once. So this answer always takes the same time.
   */
  private async inSameTime<T>(f: () => Promise<T>): Promise<T> {
    const [r] = await Promise.all([f(), new Promise((done) => setTimeout(done, QUIET_MS))]);
    return r;
  }

  /** "It waits or it arrived": the sender does not learn which. */
  private static unseen(env: Envelope): DeliverResult {
    return { status: "queued", id: env.id, session: env.session === CONTROL_SESSION ? null : env.session, hidden: true };
  }

  /** Extension point (share lists): may this sender not see the state of this session? */
  protected hiddenFrom(_from: string, session: string | null): boolean {
    return session === null || session === CONTROL_SESSION;
  }

  /** Pick the target session and store + push. */
  protected async route(env: Envelope, opts: DeliverOpts): Promise<DeliverResult> {
    const live = this.sockets();
    const invisible = this.getMeta("share_status") === "off";
    const choicesResult = (): DeliverResult => ({
      status: "needs_session_choice",
      id: env.id,
      session: null,
      sessions: [...new Set(live.map((s) => s.a.session))].sort(),
      choices: this.sessionInfos().filter((s) => s.online),
    });
    const choices = async (): Promise<DeliverResult> => {
      // Invisible: no list of sessions goes back to the sender; the most recently active one gets it.
      if (invisible) {
        const cand = env.session !== null ? pick(env.session) : live;
        const best = [...cand].sort((x, y) => (y.a.status_since ?? y.a.at) - (x.a.status_since ?? x.a.at))[0]!;
        return this.put(env, best.a.session, best, null, opts.fromSession, opts.waitMs);
      }
      return choicesResult();
    };
    const pick = (target: string): Array<{ ws: WebSocket; a: Attachment }> => {
      const { name, instance } = splitTarget(target);
      return live.filter((s) => s.a.session === name && (instance === null || s.a.instance === instance));
    };
    // A hidden notice between the two people's helpers (never shown in a session): every open helper of this person gets
    // it. Nothing keeps it: with nobody there, or nobody who confirms it, only the small mark stays (passNotice).
    if (env.session === CONTROL_SESSION) return this.passNotice(env);
    if (env.session !== null) {
      const { name, instance } = splitTarget(env.session);
      const m = pick(env.session);
      // The same session open twice: the newest connection takes it (no list goes back to the sender).
      if (m.length > 1) {
        return this.put(env, name, newestOf(m), null, opts.fromSession, opts.waitMs);
      }
      if (m.length === 1) return this.put(env, name, m[0]!, null, opts.fromSession, opts.waitMs);
      return this.put(env, name, null, instance, opts.fromSession, opts.waitMs);
    }
    // No session from another person: never a list back. The most recently active live session gets it
    // (the recipient's helper drops it unless that session is shared with the sender).
    if (env.from !== env.to && live.length) {
      const newest = [...live].sort((x, y) => (y.a.status_since ?? y.a.at) - (x.a.status_since ?? x.a.at))[0]!;
      return this.put(env, newest.a.session, newest, null, opts.fromSession, opts.waitMs);
    }
    // "Any session": the sender's preference, then the single live session.
    if (opts.prefer) {
      const m = pick(opts.prefer);
      if (m.length === 1) return this.put(env, m[0]!.a.session, m[0]!, null, opts.fromSession, opts.waitMs);
    }
    if (live.length === 1) return this.put(env, live[0]!.a.session, live[0]!, null, opts.fromSession, opts.waitMs);
    if (live.length > 1) return choices();
    // Nobody online, and another person named no session (their key change): the first session that logs in gets it.
    if (env.from !== env.to) return this.put(env, null, null, null, opts.fromSession, opts.waitMs);
    // Nobody online: queue for the most recently active session.
    const recent = this.sql.exec<{ name: string }>("SELECT name FROM sessions ORDER BY last_seen DESC LIMIT 1").toArray()[0]?.name ?? null;
    return this.put(env, recent, null, null, opts.fromSession, opts.waitMs);
  }

  // ---------------------------------------------------------------- the small mark
  //
  // A hidden notice between two helpers (a request for access and its answer), a notice of new keys and a receipt have no
  // home at this server: they pass to an open helper, or they are dropped. So that they still arrive, the server keeps one
  // small fact for a pair of people: "X has something for Y". When a helper of Y logs in, the server tells X's open helpers
  // to send it again (X's helper keeps its own notices on X's computer, for 7 days). If X is closed in that moment, the
  // mark turns around and waits for X's login. Two codes and a time; never content, and never which notice.

  /** `peer` has something for this person (in), or this person has something for `peer` (out). */
  protected mark(peer: string, dir: "in" | "out" = "in"): void {
    // An invisible person keeps no mark: nobody may learn from it when they log in.
    if (this.getMeta("share_status") === "off" || !isCode(peer)) return;
    if (peer !== this.keys()?.code && this.contactState(peer) !== "allowed") return;
    this.sql.exec("INSERT INTO marks (peer, dir, at) VALUES (?, ?, ?) ON CONFLICT(peer, dir) DO UPDATE SET at = excluded.at", peer, dir, Date.now());
    this.sql.exec("DELETE FROM marks WHERE (peer, dir) IN (SELECT peer, dir FROM marks ORDER BY at DESC LIMIT -1 OFFSET ?)", MAX_MARKS);
    this.scheduleAlarm().catch((e) => console.error("alarm", e));
  }

  private markFor(env: Envelope): DeliverResult {
    this.mark(env.from);
    return { status: "queued", id: env.id, session: null };
  }

  /**
   * A hidden notice between two helpers: to every open helper of this person, and kept nowhere. Nobody there, or nobody
   * confirms it in time: the mark. The answer is the same in every case and comes at once (it must not say if a helper is
   * there, not by its time either).
   */
  private passNotice(env: Envelope): DeliverResult {
    const live = this.sockets();
    if (!live.length) this.mark(env.from);
    else {
      const seq = -(1 + Math.floor(Math.random() * 2 ** 46));
      this.ctx.waitUntil(
        Promise.all(live.map((s, i) => this.hand(env, s.ws, seq - i, this.limits.confirmMs, false)))
          .then((all) => void (all.some(Boolean) || this.mark(env.from)))
          .catch(() => {}),
      );
    }
    return { status: "queued", id: env.id, session: null };
  }

  /** A helper of this person logged in: who has something for this person hears it; this helper hears who waits for its own. */
  private async marksAtLogin(ws: WebSocket): Promise<void> {
    this.sql.exec("DELETE FROM marks WHERE at < ?", Date.now() - MARK_MS);
    const rows = this.sql.exec<{ peer: string; dir: string }>("SELECT peer, dir FROM marks ORDER BY at LIMIT ?", MARKS_AT_LOGIN).toArray();
    if (!rows.length) return;
    const me = this.requireKeys();
    // Invisible now: nobody is called (they would learn that this person is online). The marks end.
    const quiet = this.getMeta("share_status") === "off";
    for (const r of rows) {
      this.sql.exec("DELETE FROM marks WHERE peer = ? AND dir = ?", r.peer, r.dir);
      if (r.dir === "out") this.sayAgain([ws], r.peer);
      // (My own sessions: their helpers are on this mailbox too.)
      else if (r.peer === me.code) this.sayAgain(this.sockets().map((s) => s.ws), me.code);
      else if (!quiet) await again(async () => this.other(r.peer).comeAgain(me.code)).catch((e) => console.warn("mark not passed on", (e as Error).message));
    }
  }

  private sayAgain(to: WebSocket[], code: string): void {
    const frame = JSON.stringify({ t: "again", code });
    for (const ws of to) {
      try {
        ws.send(frame);
      } catch {
        /* closed under us */
      }
    }
  }

  /** RPC from the mailbox of `code`, whose helper just logged in: this person's helpers have something for them. It says nothing else. */
  async comeAgain(code: string): Promise<void> {
    this.req();
    const me = this.keys();
    if (!me || !isCode(code) || this.contactState(code) !== "allowed") return;
    const live = this.sockets();
    if (live.length) this.sayAgain(live.map((s) => s.ws), code);
    else this.mark(code, "out");
  }

  // ---------------------------------------------------------------- to a session that is open now: no row at all
  //
  // The message goes to the session, and the sender hears "delivered" only when the helper confirmed it (it saved the message on
  // its computer before that). Nothing is stored here. No confirmation in 3 seconds, or the connection ends: then it is stored as
  // before, and only then the sender gets an answer. So when this object stops in the middle, the sender has no answer, sends the
  // same message again (the same id, so it arrives one time), and nothing is lost.

  /** Messages on their way to a session, by a number that only they have (negative: no row). */
  private onWay = new Map<number, (confirmed: boolean) => void>();
  private sameId = new Map<string, Promise<boolean>>();

  private hand(env: Envelope, ws: WebSocket, seq: number, waitMs: number, tells: boolean): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (confirmed: boolean) => {
        if (!this.onWay.delete(seq)) return;
        clearTimeout(late);
        this.waitingOn.get(ws)?.delete(done);
        resolve(confirmed);
      };
      const late = setTimeout(() => done(false), waitMs);
      this.onWay.set(seq, done);
      const list = this.waitingOn.get(ws) ?? new Set();
      this.waitingOn.set(ws, list.add(done));
      try {
        // "live": the sender hears from this relay that it arrived, so its helper needs no receipt for that.
        ws.send(`{"t":"env","seq":${seq},${tells ? '"live":1,' : ""}"env":${JSON.stringify(env)}}`);
      } catch {
        done(false);
      }
    });
  }
  /** When a connection ends, nobody waits for its confirmations. */
  private waitingOn = new WeakMap<WebSocket, Set<(confirmed: boolean) => void>>();

  /**
   * A message between sessions (a text, a task, a reply; not a hidden notice between helpers): it goes to an open session or
   * it is refused. The server keeps none, sealed or not.
   */
  private static passesOnly(env: Envelope): boolean {
    return (env.kind === "peer" && env.session !== CONTROL_SESSION) || env.kind === "mcp";
  }

  /** No connection of that session: did it say goodbye (closed), or is it only not reachable now? */
  private notThere(env: Envelope, session: string | null): DeliverResult {
    const row = session === null ? undefined : this.sql.exec<{ state: string | null; since: number | null }>("SELECT state, since FROM sessions WHERE name = ?", session).toArray()[0];
    if (row?.state === "closed") return { status: "closed", id: env.id, session };
    // (A connection that ended a moment ago with no goodbye: the sender's helper tries again for some seconds.)
    const gone = row?.state === "lost" && row.since ? Date.now() - row.since : null;
    return { status: "offline", id: env.id, session, ...(gone !== null && gone >= 0 && gone < 120_000 ? { gone_ms: gone } : {}) };
  }

  /** For one session: handed over when it is open. Not open, or no confirmation: a message is refused, everything else is stored. */
  protected async put(env: Envelope, session: string | null, sock: { ws: WebSocket; a: Attachment } | null, instance: string | null = null, fromSession: string | null = null, waitMs = this.limits.confirmMs): Promise<DeliverResult> {
    const only = MailboxBase.passesOnly(env);
    // A receipt is kept nowhere either: with nobody there it leaves the small mark, and its sender's helper says its last
    // word again when both are online. The same for a notice with no session named (new keys): the mark, and the refusal.
    const receipt = env.kind === "receipt";
    const keysNotice = only && session === null && env.from !== env.to;
    if (!sock) {
      if (receipt) return this.markFor(env);
      if (keysNotice) this.mark(env.from);
      return this.notThere(env, session);
    }
    const target = sock.a.session;
    const seq = -(1 + Math.floor(Math.random() * 2 ** 46));
    // (The sender asks again while the first one is on its way.)
    const twin = this.sameId.get(`${target} ${env.id}`);
    const on = twin ?? this.hand(env, sock.ws, seq, Math.min(waitMs, this.limits.confirmMs), waitMs === this.limits.confirmMs);
    if (!twin) this.sameId.set(`${target} ${env.id}`, on);
    const confirmed = await on;
    this.sameId.delete(`${target} ${env.id}`);
    if (confirmed) {
      if (!twin) this.onTaken(sock.ws, env, fromSession);
      return { status: "delivered", id: env.id, session: target };
    }
    if (twin) return { status: "unconfirmed", id: env.id, session: target };
    if (receipt) return this.markFor(env);
    if (keysNotice) this.mark(env.from);
    // The same session can be back on a new connection already: then it goes there. One more try there, and no row in any
    // case: the sender hears that it is not known, and sends the same message again.
    const now = newestOf(this.sockets().filter((x) => x.a.session === target));
    if (now && now.ws !== sock.ws && (await this.hand(env, now.ws, seq - 1, this.limits.confirmMs, true))) {
      this.onTaken(now.ws, env, fromSession);
      return { status: "delivered", id: env.id, session: target };
    }
    // (Is that helper still there? One that answers nothing is closed as "lost", so the next try hears "offline" at once.)
    if (now) this.onUnconfirmed(now.ws, now.a);
    return now ? { status: "unconfirmed", id: env.id, session: target } : this.notThere(env, target);
  }

  /** Extension points (presence, the list of shared sessions): this person allowed a code, dropped one, or leaves. */
  protected async onAllowed(_code: string): Promise<void> {}
  protected onContactGone(_code: string): void {}
  protected async onLeaving(): Promise<void> {}

  /** Extension point (presence): a message was passed to this connection, and its helper did not confirm it. */
  protected onUnconfirmed(_ws: WebSocket, _a: Attachment): void {}

  /** Extension point (presence): this session has the message now. */
  protected onTaken(_ws: WebSocket, _env: Envelope, _fromSession: string | null): void {}

  /**
   * A message from somebody who is not a contact: a contact request. It goes to a helper of this person that is open in
   * this moment, which keeps it on the person's computer. Nobody open: it is lost, and nothing is stored here. The answer
   * is the same in both cases and comes at once, so a stranger never learns if somebody is there. (What stays here: that
   * this code asked, with its network group and the time, for the limits. One network can place few new ones a day, and
   * when the list is full, the network with the most loses its oldest: so nobody can close this way for honest people.)
   * `drop`: the sender is blocked; the answers stay the same, and nothing is passed on.
   */
  private async passRequest(env: Envelope, opts: DeliverOpts, drop = false): Promise<DeliverResult> {
    await this.month(STRANGERS, "messages to people who did not accept you yet");
    const now = Date.now();
    const row = this.sql.exec<{ ts: number }>("SELECT ts FROM strangers WHERE code = ?", env.from).toArray()[0];
    // (ts 0: blocked before the first message, or again after its request ended.)
    const isNew = !row || row.ts === 0;
    if (isNew) {
      if (opts.noNewRequests) throw new RelayError(429, "rate_limited", "max 5 new contact requests per day");
      const net = (opts.net ?? "").split(",").pop()!;
      const [all, mine] = [`req_in:${utcDay()}`, `req_net:${utcDay()}:${net}`];
      const count = (k: string) => this.sql.exec<{ n: number }>("SELECT n FROM counters WHERE k = ?", k).toArray()[0]?.n ?? 0;
      if (count(all) >= this.limits.requestsPerRecipientDay) throw new RelayError(429, "rate_limited", "the recipient got too many contact requests today");
      if (net && count(mine) >= this.limits.requestsPerNetworkDay) throw new RelayError(429, "rate_limited", "the recipient got too many contact requests from your network today");
      for (const k of net ? [all, mine] : [all]) this.sql.exec("INSERT INTO counters (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1", k, now + 2 * DAY_MS);
      this.sql.exec("INSERT INTO strangers (code, net, ts) VALUES (?, ?, ?) ON CONFLICT(code) DO UPDATE SET net = excluded.net, ts = excluded.ts", env.from, net, now);
      this.dropFullest();
    }
    if (!drop) {
      const sock = newestOf(this.sockets());
      try {
        // (No wait for a confirmation: the time of the answer must not say if a helper is there.)
        sock?.ws.send(`{"t":"env","seq":${-(1 + Math.floor(Math.random() * 2 ** 46))},"request":1,"env":${JSON.stringify(env)}}`);
      } catch {
        /* closed under us: lost, as with nobody there */
      }
    }
    return { status: "request_sent", id: env.id, session: null };
  }

  /** More strangers wait than fit: the network with the most loses its oldest (a blocked one first). */
  private dropFullest(): void {
    for (;;) {
      if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM strangers WHERE ts > 0").one().n <= this.limits.maxPendingRequests) return;
      const out = this.sql
        .exec<{ code: string }>(
          "SELECT code FROM strangers s WHERE ts > 0 ORDER BY blocked DESC, (SELECT COUNT(*) FROM strangers x WHERE x.ts > 0 AND x.net = s.net) DESC, ts LIMIT 1",
        )
        .one().code;
      this.sql.exec("UPDATE strangers SET ts = 0 WHERE code = ? AND blocked = 1", out);
      this.sql.exec("DELETE FROM strangers WHERE code = ? AND blocked = 0", out);
    }
  }

  private async acceptRequest(code: string): Promise<{ moved: number }> {
    this.setContact(code, "allowed");
    await this.onAllowed(code);
    // (The request itself is on the person's computer: the helper gives it to the session now.)
    this.sql.exec("DELETE FROM strangers WHERE code = ?", code);
    return { moved: 0 };
  }

  /** A sealed "system" envelope for the owner. */
  private async sealed(event: string, text: string, data: SystemPlain["data"], session: string | null): Promise<Envelope> {
    const me = this.requireKeys();
    const id = ulid();
    const plain: SystemPlain = { t: "system", id, to: me.code, ts: Date.now(), event, text, ...(data ? { data } : {}) };
    const ct = await sealBox(utf8(JSON.stringify(plain)), fromB64(me.box_pk));
    return { v: 1, id, kind: "system", from: "relay", to: me.code, session, hop: 0, ts: Date.now(), ciphertext: toB64(ct) };
  }

  /**
   * A notice of the server that is true only in this moment ("that session closed"): it goes to the open session, or to
   * every open one when none is named, and nothing keeps it. No session open: dropped.
   */
  protected async tell(event: string, text: string, data: SystemPlain["data"], session: string | null): Promise<void> {
    const live = this.sockets().filter((s) => session === null || s.a.session === session);
    if (!live.length) return;
    const frame = `{"t":"env","seq":${-(1 + Math.floor(Math.random() * 2 ** 46))},"env":${JSON.stringify(await this.sealed(event, text, data, session))}}`;
    for (const s of session === null ? live : [newestOf(live)!]) {
      try {
        s.ws.send(frame);
      } catch {
        /* closed under us */
      }
    }
  }

  // ---------------------------------------------------------------- expiry and alarms

  protected purgeExpired(): void {
    // While nobody can connect, nothing that waits ends; after that, people have 2 days to open their sessions.
    if (stepNow() >= ALL) this.setMeta("paused", String(levelNow().until + 2 * DAY_MS));
    const paused = Number(this.getMeta("paused") ?? 0);
    if (Date.now() < paused) return;
    if (paused) this.sql.exec("DELETE FROM meta WHERE k = 'paused'");
    const cutoff = Date.now() - this.limits.envelopeTtlMs;
    this.onExpire(cutoff);
    this.sql.exec("DELETE FROM envelopes WHERE ts < ?", cutoff);
    this.sql.exec("DELETE FROM strangers WHERE ts < ? AND blocked = 0", cutoff);
    this.sql.exec("DELETE FROM marks WHERE at < ?", Date.now() - MARK_MS);
    this.sql.exec("UPDATE strangers SET ts = 0 WHERE ts > 0 AND ts < ?", cutoff);
    this.desk.purge();
    const now = Date.now();
    this.sql.exec("DELETE FROM counters WHERE exp < ?", now);
    const live = new Set(this.onlineNames());
    for (const { name } of this.sql.exec<{ name: string }>("SELECT name FROM sessions WHERE last_seen < ?", now - SESSION_KEEP_MS).toArray()) {
      if (!live.has(name)) this.sql.exec("DELETE FROM sessions WHERE name = ?", name);
    }
  }

  /** Extension point: tell senders about envelopes that expire now. */
  protected onExpire(_cutoff: number): void {}

  /** Next time an alarm is needed, or null. */
  protected nextAlarm(): number | null {
    const r = this.sql.exec<{ t: number | null }>("SELECT MIN(ts) AS t FROM envelopes").one();
    const envExpiry = r.t === null ? null : r.t + this.limits.envelopeTtlMs + 1000;
    const codeT = this.desk.nextEnd();
    const markT = this.sql.exec<{ t: number | null }>("SELECT MIN(at) AS t FROM marks").one().t;
    const linkT = this.chatUsed() ? this.chat.nextEnd() : null;
    const paused = Number(this.getMeta("paused") ?? 0);
    const all = [envExpiry === null ? null : Math.max(envExpiry, paused + 1000), linkT === null ? null : linkT + 1000, codeT === null ? null : codeT + 1000, markT === null ? null : markT + MARK_MS + 1000, this.nextExtraDeadline()].filter((t): t is number => t !== null);
    return all.length ? Math.min(...all) : null;
  }

  /** Extension point: other deadlines (delivery checks, probes). */
  protected nextExtraDeadline(): number | null {
    return null;
  }

  protected async scheduleAlarm(): Promise<void> {
    const want = this.nextAlarm();
    if (this.alarmAt === undefined) this.alarmAt = await this.ctx.storage.getAlarm();
    // (Rows are cheap beside requests: what is included in a month is 50 rows for each request. So an alarm that nobody needs any
    // more is deleted, one row, and does not fire, one request.)
    // The end of a message after 7 days is far away: that alarm stays, and one alarm serves all messages of a week.
    const far = this.alarmAt !== null && this.alarmAt > Date.now() + 3600_000;
    if (want === null) {
      if (this.alarmAt === null || far) return;
      await this.ctx.storage.deleteAlarm();
      this.alarmAt = null;
    } else {
      if (this.alarmAt !== null && (Math.abs(want - this.alarmAt) <= 500 || (far && want > this.alarmAt))) return;
      await this.ctx.storage.setAlarm(want);
      this.alarmAt = want;
    }
    this.count("rows_written", 1);
  }

  override async alarm(): Promise<void> {
    if (!this.open) return;
    this.alarmAt = null;
    this.countAlarm();
    // (Alarms are few: something waited. Before it ends, ask if people could come at all.)
    if (modeOf(this.env) !== "off" && Date.now() >= levelNow().fresh) learn(await Promise.resolve(stats(this.env).level()).catch(() => null));
    this.purgeExpired();
    await this.expireFiles();
    await this.onAlarm();
    await this.scheduleAlarm();
  }

  protected countAlarm(): void {
    this.count("alarms", 1);
    this.req();
  }

  /** Extension point (presence checks). */
  protected async onAlarm(): Promise<void> {}
}
