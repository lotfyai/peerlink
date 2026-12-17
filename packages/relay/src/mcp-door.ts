// The MCP of a session, the relay's part ("peerlink mcp start"): which session an address leads to, which chat apps
// its owner let in, and the messages between them. The Worker that chat apps talk to is packages/chat; it reaches this
// through ChatDoor (chat-entry.ts) inside Cloudflare, never through a public route.
//
// This file never sees a text: a question comes sealed to the owner's key, an answer comes encrypted with the key of one
// app, and the relay has only the hash of that key. Every rule that a chat app could try to break is checked here again.
import { ulid, type Envelope, type Limits } from "@peerlink/protocol";
import type { FileLinks } from "./file-links.ts";
import { RelayError } from "./util.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** A question "which number?" waits this long. */
export const PAIR_MS = 5 * MINUTE;
/** Refused or missed questions in one hour: then the door takes no new app until it is opened again. */
const PAIR_REFUSALS = 3;
/** An app that did not write for this long is forgotten. */
const APP_KEEP_MS = 90 * DAY;
/** Messages wait this long, like all others; an answer goes one day after it was read. */
const MESSAGE_KEEP_MS = 7 * DAY;
const READ_KEEP_MS = DAY;
/** The same text from the same app in this time is the same message: chat apps repeat a call that took too long. */
const REPEAT_MS = 10 * MINUTE;
/** Questions of one app that have no answer yet. */
const MAX_OPEN = 20;
const MAX_ANSWERS = 50;
const MAX_BOX = 200_000;

const ID = /^[A-Za-z0-9_-]{16,64}$/;
const HASH = /^[0-9a-f]{64}$/;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

export type AppAuth = { app: string; keyHash: string };
/** What the session says about a message: it has it, it works on it, it waits for its owner, it ended. */
/** Before that, a message with a file: "upload" waits for the file, "expired": the file never came. */
export type MessageState = "upload" | "sent" | "working" | "waiting" | "done" | "expired";
export interface ReadResult {
  id: string;
  state: MessageState;
  answers: string[];
  session: "open" | "busy" | "waiting" | "closed";
  /** A file of this message waits for its session until then (milliseconds); after that it is deleted. */
  file_until?: number;
}

/** What the door needs from its mailbox. */
export interface DoorHost {
  sql: SqlStorage;
  limits: Limits;
  /** The address of the chat Worker; empty: off. */
  chatUrl: string;
  code: () => string;
  boxPk: () => string;
  /** The live state of one of the owner's sessions, or null when it is closed. */
  live: (session: string) => "idle" | "busy" | "waiting_permission" | null;
  /** Count one message (its bytes) or one state in the totals of this code for today. Throws when the day is used up. */
  spend: (kind: "question" | "answer" | "state", bytes: number) => void;
  /** Give a sealed envelope to one session (it waits when the session is closed). */
  deliver: (env: Envelope, session: string) => void;
  /** A notice of the relay to one session, sealed. */
  notify: (event: string, text: string, data: Record<string, string | number | boolean | null>, session: string) => Promise<void>;
  directory: { put: (hash: string) => Promise<void>; del: (hash: string) => Promise<void> };
  links: () => FileLinks;
  /** Delete what ended, soon. */
  wake: () => Promise<void>;
}

type DoorRow = { hash: string; session: string; created: number; refused: number; refused_at: number };
type PairRow = { id: string; door: string; number: number; until: number; state: "open" | "yes" | "no"; app: string | null; box: string | null };

const arg = (v: unknown, name: string, re: RegExp, max = 400): string => {
  if (typeof v !== "string" || v.length > max || !re.test(v)) throw new RelayError(400, "bad_request", `${name} is not valid`);
  return v;
};
const gone = (): RelayError => new RelayError(404, "not_found", "this MCP address is not open");
const notLetIn = (): RelayError => new RelayError(401, "unauthorized", "this app is not connected any more");

export class McpDoor {
  constructor(private h: DoorHost) {
    h.sql.exec(`
      CREATE TABLE IF NOT EXISTS mcp_doors (hash TEXT PRIMARY KEY, session TEXT NOT NULL UNIQUE, created INTEGER NOT NULL, refused INTEGER NOT NULL DEFAULT 0, refused_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS mcp_apps (app TEXT PRIMARY KEY, door TEXT NOT NULL, key_hash TEXT NOT NULL, created INTEGER NOT NULL, last INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mcp_pairs (id TEXT PRIMARY KEY, door TEXT NOT NULL, number INTEGER NOT NULL, until INTEGER NOT NULL, state TEXT NOT NULL, app TEXT, box TEXT);
      CREATE TABLE IF NOT EXISTS mcp_msgs (id TEXT PRIMARY KEY, door TEXT NOT NULL, app TEXT NOT NULL, dedupe TEXT, state TEXT NOT NULL, at INTEGER NOT NULL, read_at INTEGER);
      CREATE TABLE IF NOT EXISTS mcp_answers (seq INTEGER PRIMARY KEY AUTOINCREMENT, msg TEXT NOT NULL, box TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mcp_can (k TEXT PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS mcp_msgs_app ON mcp_msgs (app, at);`);
  }

  private get sql(): SqlStorage {
    return this.h.sql;
  }

  // ---------------------------------------------------------------- the owner's helper

  async op(op: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.h.limits.mcpDoors || !this.h.chatUrl) throw new RelayError(501, "mcp_off", "this peerlink server has no MCP for chat apps");
    this.purge();
    switch (op) {
      case "mcp_open":
        this.helperCan(args);
        return this.open(arg(args.hash, "hash", HASH), arg(args.session, "session", /^[A-Za-z0-9_-]{1,64}$/));
      case "mcp_close":
        return this.close(arg(args.session, "session", /^[A-Za-z0-9_-]{1,64}$/));
      case "mcp_list":
        this.helperCan(args);
        return { doors: this.sql.exec<DoorRow>("SELECT * FROM mcp_doors ORDER BY created").toArray().map((d) => ({ session: d.session, created: d.created, takes_apps: !this.tooManyRefusals(d), apps: this.sql.exec("SELECT app, created, last FROM mcp_apps WHERE door = ? ORDER BY created", d.hash).toArray() })) };
      case "mcp_pair_answer":
        return this.pairAnswer(args);
      case "mcp_app_off":
        this.dropApp(arg(args.app, "app", ID));
        return { ok: true };
      case "mcp_state": {
        const state = args.state === "working" || args.state === "waiting" || args.state === "done" ? args.state : null;
        if (!state) throw new RelayError(400, "bad_request", "state is not valid");
        this.h.spend("state", 0);
        // "done" is the end: a late "working" does not open it again.
        this.sql.exec("UPDATE mcp_msgs SET state = ? WHERE id = ? AND state <> 'done'", state, arg(args.id, "id", ID));
        return { ok: true };
      }
      case "mcp_answer":
        return this.answer(args);
      default:
        throw new RelayError(400, "bad_request", `unknown op ${op}`);
    }
  }

  /** Does the owner's peerlink take files of a chat? An older one would show the message and lose the file. */
  private helperCan(args: Record<string, unknown>): void {
    const can = this.sql.exec("SELECT 1 FROM mcp_can WHERE k = 'files'").toArray().length > 0;
    if (args.files === true && !can) this.sql.exec("INSERT INTO mcp_can (k) VALUES ('files')");
    if (args.files !== true && can) this.sql.exec("DELETE FROM mcp_can");
  }

  private async open(hash: string, session: string): Promise<{ ok: true; chat: string }> {
    // Opening again ends the old address with everything in it.
    await this.close(session);
    const n = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mcp_doors").one().n;
    if (n >= this.h.limits.mcpDoors) throw new RelayError(429, "rate_limited", `max ${this.h.limits.mcpDoors} sessions with an open MCP`);
    this.sql.exec("INSERT INTO mcp_doors (hash, session, created) VALUES (?, ?, ?)", hash, session, Date.now());
    await this.h.directory.put(hash);
    return { ok: true, chat: this.h.chatUrl };
  }

  async close(session: string): Promise<{ ok: true; was_open: boolean }> {
    const d = this.sql.exec<DoorRow>("SELECT * FROM mcp_doors WHERE session = ?", session).toArray()[0];
    if (!d) return { ok: true, was_open: false };
    for (const a of this.sql.exec<{ app: string }>("SELECT app FROM mcp_apps WHERE door = ?", d.hash).toArray()) this.dropApp(a.app);
    this.sql.exec("DELETE FROM mcp_pairs WHERE door = ?", d.hash);
    this.sql.exec("DELETE FROM mcp_doors WHERE hash = ?", d.hash);
    await this.h.directory.del(d.hash);
    await this.h.wake();
    return { ok: true, was_open: true };
  }

  /** The owner leaves peerlink: every address ends. */
  async closeAll(): Promise<void> {
    for (const d of this.sql.exec<{ session: string }>("SELECT session FROM mcp_doors").toArray()) await this.close(d.session);
    await this.h.links().expire();
  }

  private dropApp(app: string): void {
    this.h.links().dropApp(app);
    this.sql.exec("DELETE FROM mcp_answers WHERE msg IN (SELECT id FROM mcp_msgs WHERE app = ?)", app);
    this.sql.exec("DELETE FROM mcp_msgs WHERE app = ?", app);
    this.sql.exec("DELETE FROM mcp_apps WHERE app = ?", app);
  }

  /** The number that the owner picked. The right one lets the app in: its key, sealed for the page, goes back with it. */
  private pairAnswer(args: Record<string, unknown>): { ok: boolean } {
    const id = arg(args.pair, "pair", ID);
    const p = this.sql.exec<PairRow>("SELECT * FROM mcp_pairs WHERE id = ?", id).toArray()[0];
    if (!p || p.state !== "open" || p.until < Date.now()) return { ok: false };
    if (args.number !== p.number) {
      this.sql.exec("UPDATE mcp_pairs SET state = 'no' WHERE id = ?", id);
      this.countRefusal(p.door);
      return { ok: false };
    }
    const app = arg(args.app, "app", ID);
    const keyHash = arg(args.key_hash, "key_hash", HASH);
    const box = arg(args.box, "box", B64, 2000);
    const now = Date.now();
    this.sql.exec("INSERT INTO mcp_apps (app, door, key_hash, created, last) VALUES (?, ?, ?, ?, ?)", app, p.door, keyHash, now, now);
    this.sql.exec("UPDATE mcp_pairs SET state = 'yes', app = ?, box = ? WHERE id = ?", app, box, id);
    this.sql.exec("UPDATE mcp_doors SET refused = 0 WHERE hash = ?", p.door);
    return { ok: true };
  }

  private countRefusal(door: string): void {
    const now = Date.now();
    this.sql.exec("UPDATE mcp_doors SET refused = CASE WHEN refused_at > ? THEN refused + 1 ELSE 1 END, refused_at = ? WHERE hash = ?", now - 60 * MINUTE, now, door);
  }

  /** Once it is reached, only a new start opens the door for new apps (somebody tries, or tires the owner). */
  private tooManyRefusals(d: DoorRow): boolean {
    return d.refused >= PAIR_REFUSALS;
  }

  private answer(args: Record<string, unknown>): { ok: true } {
    const box = arg(args.box, "box", B64, MAX_BOX);
    const now = Date.now();
    this.h.spend("answer", box.length);
    let id = typeof args.id === "string" ? arg(args.id, "id", ID) : null;
    if (id === null) {
      // The session writes first: to an app that the owner let in.
      const app = arg(args.app, "app", ID);
      const a = this.sql.exec<{ door: string }>("SELECT door FROM mcp_apps WHERE app = ?", app).toArray()[0];
      if (!a) throw notLetIn();
      id = ulid();
      this.sql.exec("INSERT INTO mcp_msgs (id, door, app, state, at) VALUES (?, ?, ?, 'done', ?)", id, a.door, app, now);
    }
    if (!this.sql.exec("SELECT 1 FROM mcp_msgs WHERE id = ?", id).toArray().length) throw new RelayError(404, "not_found", "this message is not open any more");
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mcp_answers WHERE msg = ?", id).one().n >= MAX_ANSWERS) throw new RelayError(429, "rate_limited", `max ${MAX_ANSWERS} answers to one message`);
    this.sql.exec("INSERT INTO mcp_answers (msg, box, at) VALUES (?, ?, ?)", id, box, now);
    this.sql.exec("UPDATE mcp_msgs SET read_at = NULL WHERE id = ?", id);
    return { ok: true };
  }

  // ---------------------------------------------------------------- the chat Worker (chat-entry.ts)

  private door(hash: string): DoorRow {
    const d = this.h.limits.mcpDoors ? this.sql.exec<DoorRow>("SELECT * FROM mcp_doors WHERE hash = ?", hash).toArray()[0] : undefined;
    if (!d) throw gone();
    return d;
  }

  private authed(hash: string, a: AppAuth): DoorRow {
    const d = this.door(hash);
    const row = this.sql.exec<{ last: number }>("SELECT last FROM mcp_apps WHERE app = ? AND door = ? AND key_hash = ?", a.app, hash, a.keyHash).toArray()[0];
    if (!row) throw notLetIn();
    const now = Date.now();
    if (now - row.last > 60 * MINUTE) this.sql.exec("UPDATE mcp_apps SET last = ? WHERE app = ?", now, a.app);
    return d;
  }

  /** Is the address open? (Nothing more is said before the sign-in.) */
  exists(hash: string): boolean {
    return this.h.limits.mcpDoors > 0 && this.sql.exec("SELECT 1 FROM mcp_doors WHERE hash = ?", hash).toArray().length > 0;
  }

  /** A chat app wants in: the page shows `number`, and the session asks its owner which number the page shows. */
  async pairStart(hash: string, a: { name: string; host: string; known: boolean; pagePk: string }): Promise<{ pair: string; number: number }> {
    this.purge();
    const d = this.door(hash);
    if (this.tooManyRefusals(d)) throw new RelayError(403, "pairs_closed", "this session takes no new app now");
    if (!this.h.live(d.session)) throw new RelayError(409, "session_closed", "the session is closed");
    if (this.sql.exec("SELECT 1 FROM mcp_pairs WHERE door = ? AND state = 'open' AND until > ?", hash, Date.now()).toArray().length >= 2) throw new RelayError(429, "rate_limited", "two other apps wait for an answer");
    if (this.sql.exec("SELECT 1 FROM mcp_apps WHERE door = ?", hash).toArray().length >= this.h.limits.mcpApps) throw new RelayError(429, "rate_limited", `max ${this.h.limits.mcpApps} apps for one session`);
    const numbers = new Set<number>();
    while (numbers.size < 3) numbers.add(10 + (crypto.getRandomValues(new Uint32Array(1))[0]! % 90));
    const list = [...numbers];
    const number = list[crypto.getRandomValues(new Uint32Array(1))[0]! % 3]!;
    const id = `${ulid()}${ulid().slice(10)}`;
    const until = Date.now() + PAIR_MS;
    this.sql.exec("INSERT INTO mcp_pairs (id, door, number, until, state) VALUES (?, ?, ?, ?, 'open')", id, hash, number, until);
    // Sorted: the place in the list tells nothing about the right one.
    const shown = list.sort((x, y) => x - y).join(",");
    await this.h.notify("mcp_pair", `${a.name} wants to connect to this session.`, { pair: id, app_name: a.name, host: a.host, known: a.known, numbers: shown, page_pk: a.pagePk, until }, d.session);
    return { pair: id, number };
  }

  /** The page asks until the owner answered. The sealed key goes out one time. */
  pairState(hash: string, pair: string): { state: "open" | "no" | "yes"; app?: string; box?: string } {
    const p = this.sql.exec<PairRow>("SELECT * FROM mcp_pairs WHERE id = ? AND door = ?", pair, hash).toArray()[0];
    if (!p) return { state: "no" };
    if (p.state === "open") {
      if (p.until > Date.now()) return { state: "open" };
      this.sql.exec("UPDATE mcp_pairs SET state = 'no' WHERE id = ?", pair);
      this.countRefusal(hash);
      return { state: "no" };
    }
    if (p.state === "no" || !p.app || !p.box) return { state: "no" };
    this.sql.exec("DELETE FROM mcp_pairs WHERE id = ?", pair);
    return { state: "yes", app: p.app, box: p.box };
  }

  /** The session of an open address. */
  sessionOf(hash: string): string | null {
    return this.sql.exec<{ session: string }>("SELECT session FROM mcp_doors WHERE hash = ?", hash).toArray()[0]?.session ?? null;
  }

  /** The app of one of the owner's sessions, for a file to its person. */
  appOf(app: string, session: string): string {
    const r = this.sql.exec<{ door: string }>("SELECT a.door FROM mcp_apps a JOIN mcp_doors d ON d.hash = a.door WHERE a.app = ? AND d.session = ?", app, session).toArray()[0];
    if (!r) throw notLetIn();
    return r.door;
  }

  boxPk(hash: string, a: AppAuth): string {
    this.authed(hash, a);
    return this.h.boxPk();
  }

  /** A message of a chat app, sealed to the owner. The same text again gives the first message back. */
  send(hash: string, a: AppAuth, m: { id: string; dedupe: string; ciphertext: string }): { id: string; repeated: boolean } {
    const d = this.authed(hash, a);
    this.purge();
    const now = Date.now();
    const id = arg(m.id, "id", ID);
    const same = this.sql.exec<{ id: string }>("SELECT id FROM mcp_msgs WHERE app = ? AND dedupe = ? AND at > ?", a.app, arg(m.dedupe, "dedupe", HASH), now - REPEAT_MS).toArray()[0];
    if (same) return { id: same.id, repeated: true };
    this.checkNew(a.app, m.ciphertext, now);
    this.sql.exec("INSERT INTO mcp_msgs (id, door, app, dedupe, state, at) VALUES (?, ?, ?, ?, 'sent', ?)", id, hash, a.app, m.dedupe, now);
    this.h.deliver({ v: 1, id, kind: "mcp", from: `mcp:${a.app}`, to: this.h.code(), session: d.session, hop: 0, ts: now, ciphertext: m.ciphertext }, d.session);
    return { id, repeated: false };
  }

  /** A message that waits for its file. It goes to the session when the file came (file-links.ts). */
  async openFile(hash: string, a: AppAuth, m: { id: string; file: string; link: string; ciphertext: string }): Promise<{ until: number; maxBytes: number; closed: boolean }> {
    const d = this.authed(hash, a);
    this.purge();
    if (!this.sql.exec("SELECT 1 FROM mcp_can WHERE k = 'files'").toArray().length) throw new RelayError(409, "old_helper", "the peerlink of this session is too old for files");
    const now = Date.now();
    const [id, file, link] = [arg(m.id, "id", ID), arg(m.file, "file", ID), arg(m.link, "link", HASH)];
    this.checkNew(a.app, m.ciphertext, now);
    const r = await this.h.links().openIn({ hash: link, id: file, door: hash, app: a.app, msg: id, env: m.ciphertext });
    this.sql.exec("INSERT INTO mcp_msgs (id, door, app, dedupe, state, at) VALUES (?, ?, ?, ?, 'upload', ?)", id, hash, a.app, link, now);
    return { ...r, closed: this.session(d) === "closed" };
  }

  /** The limits of one app, and the size. */
  private checkNew(app: string, ciphertext: string, now: number): void {
    const count = (since: number) => this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mcp_msgs WHERE app = ? AND dedupe IS NOT NULL AND at > ?", app, since).one().n;
    if (count(now - 60 * MINUTE) >= this.h.limits.mcpMessagesPerHour || count(now - DAY) >= this.h.limits.mcpMessagesPerDay) throw new RelayError(429, "rate_limited", "too many messages from this chat");
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mcp_msgs WHERE app = ? AND state NOT IN ('done', 'expired')", app).one().n >= MAX_OPEN) throw new RelayError(429, "rate_limited", "too many messages wait for an answer");
    if (typeof ciphertext !== "string" || ciphertext.length > this.h.limits.maxEnvelopeBytes || !B64.test(ciphertext)) throw new RelayError(413, "too_large", "the message is too long");
    this.h.spend("question", ciphertext.length);
  }

  private session(d: DoorRow): ReadResult["session"] {
    const s = this.h.live(d.session);
    return s === null ? "closed" : s === "busy" ? "busy" : s === "waiting_permission" ? "waiting" : "open";
  }

  state(hash: string, a: AppAuth): ReadResult["session"] {
    return this.session(this.authed(hash, a));
  }

  /** One message of this app with its answers; with no id, the oldest one that has an answer nobody read. */
  read(hash: string, a: AppAuth, id: string | null): ReadResult | null {
    const d = this.authed(hash, a);
    const m = (
      id === null
        ? this.sql.exec<{ id: string; state: MessageState }>("SELECT id, state FROM mcp_msgs WHERE app = ? AND read_at IS NULL AND EXISTS (SELECT 1 FROM mcp_answers WHERE msg = mcp_msgs.id) ORDER BY at LIMIT 1", a.app)
        : this.sql.exec<{ id: string; state: MessageState }>("SELECT id, state FROM mcp_msgs WHERE app = ? AND id = ?", a.app, arg(id, "id", ID))
    ).toArray()[0];
    if (!m) return null;
    const answers = this.sql.exec<{ box: string }>("SELECT box FROM mcp_answers WHERE msg = ? ORDER BY seq", m.id).toArray().map((x) => x.box);
    if (answers.length) this.sql.exec("UPDATE mcp_msgs SET read_at = ? WHERE id = ? AND read_at IS NULL", Date.now(), m.id);
    const until = this.h.links().waitsUntil(m.id);
    return { id: m.id, state: m.state, answers, session: this.session(d), ...(until ? { file_until: until } : {}) };
  }

  /** Old messages, read answers, forgotten apps. Cheap when there is nothing to do. */
  purge(): void {
    const now = Date.now();
    const old = "SELECT id FROM mcp_msgs WHERE at < ? OR (state = 'done' AND read_at IS NOT NULL AND read_at < ?)";
    if (this.sql.exec(old, now - MESSAGE_KEEP_MS, now - READ_KEEP_MS).toArray().length) {
      this.sql.exec(`DELETE FROM mcp_answers WHERE msg IN (${old})`, now - MESSAGE_KEEP_MS, now - READ_KEEP_MS);
      this.sql.exec("DELETE FROM mcp_msgs WHERE at < ? OR (state = 'done' AND read_at IS NOT NULL AND read_at < ?)", now - MESSAGE_KEEP_MS, now - READ_KEEP_MS);
    }
    this.sql.exec("DELETE FROM mcp_pairs WHERE until < ?", now - 10 * MINUTE);
    for (const x of this.sql.exec<{ app: string }>("SELECT app FROM mcp_apps WHERE last < ?", now - APP_KEEP_MS).toArray()) this.dropApp(x.app);
  }
}
