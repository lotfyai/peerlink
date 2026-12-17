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
/** After "peerlink mcp start" the door takes one new app, for this long. */
export const NEW_APP_MS = 10 * MINUTE;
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
  deliver: (env: Envelope, session: string) => Promise<void>;
  /** A notice of the relay to one session, sealed. */
  notify: (event: string, text: string, data: Record<string, string | number | boolean | null>, session: string) => Promise<void>;
  directory: { put: (hash: string) => Promise<void>; del: (hash: string) => Promise<void> };
  links: () => FileLinks;
  /** Delete what ended, soon. */
  wake: () => Promise<void>;
}

type DoorRow = { hash: string; session: string; created: number };

/** What the sign-in page may know about an address. */
export interface DoorInfo {
  /** One new app can connect now. */
  takes: boolean;
  closed: boolean;
  /** The helper is from before this way to connect. */
  old: boolean;
  /** The name of the session, locked with a key from the address itself. */
  label: string;
}

const arg = (v: unknown, name: string, re: RegExp, max = 400): string => {
  if (typeof v !== "string" || v.length > max || !re.test(v)) throw new RelayError(400, "bad_request", `${name} is not valid`);
  return v;
};
const gone = (): RelayError => new RelayError(404, "not_found", "this MCP address is not open");
const notLetIn = (): RelayError => new RelayError(401, "unauthorized", "this app is not connected any more");

export class McpDoor {
  constructor(private h: DoorHost) {
    h.sql.exec(`
      CREATE TABLE IF NOT EXISTS mcp_doors (hash TEXT PRIMARY KEY, session TEXT NOT NULL UNIQUE, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mcp_apps (app TEXT PRIMARY KEY, door TEXT NOT NULL, key_hash TEXT NOT NULL, created INTEGER NOT NULL, last INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS mcp_new (door TEXT PRIMARY KEY, until INTEGER NOT NULL, label TEXT NOT NULL);
      DROP TABLE IF EXISTS mcp_pairs;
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
        return this.open(arg(args.hash, "hash", HASH), arg(args.session, "session", /^[A-Za-z0-9_-]{1,64}$/), args.label === undefined ? "" : arg(args.label, "label", B64, 400));
      case "mcp_close":
        return this.close(arg(args.session, "session", /^[A-Za-z0-9_-]{1,64}$/));
      case "mcp_list":
        this.helperCan(args);
        return { doors: this.sql.exec<DoorRow>("SELECT * FROM mcp_doors ORDER BY created").toArray().map((d) => ({ session: d.session, created: d.created, new_until: this.newUntil(d.hash), apps: this.sql.exec("SELECT app, created, last FROM mcp_apps WHERE door = ? ORDER BY created", d.hash).toArray() })) };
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

  /** Is the owner's peerlink new enough? (2: it takes files of a chat, and it lets an app in without a number.) */
  private helperCan(args: Record<string, unknown>): void {
    if ((args.v === 2) === this.can()) return;
    if (args.v === 2) this.sql.exec("INSERT INTO mcp_can (k) VALUES ('2')");
    else this.sql.exec("DELETE FROM mcp_can");
  }
  private can(): boolean {
    return this.sql.exec("SELECT 1 FROM mcp_can WHERE k = '2'").toArray().length > 0;
  }

  /** Open an address, or open the one that this session has for one more app: the connected apps stay. */
  private async open(hash: string, session: string, label: string): Promise<{ ok: true; chat: string; until: number }> {
    const until = Date.now() + NEW_APP_MS;
    if (this.sessionOf(hash) !== session) {
      // Another address of this session ends with everything in it.
      await this.close(session);
      const n = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mcp_doors").one().n;
      if (n >= this.h.limits.mcpDoors) throw new RelayError(429, "rate_limited", `max ${this.h.limits.mcpDoors} sessions with an open MCP`);
      this.sql.exec("INSERT INTO mcp_doors (hash, session, created) VALUES (?, ?, ?)", hash, session, Date.now());
      await this.h.directory.put(hash);
    }
    this.sql.exec("INSERT OR REPLACE INTO mcp_new (door, until, label) VALUES (?, ?, ?)", hash, until, label);
    return { ok: true, chat: this.h.chatUrl, until };
  }

  private newUntil(hash: string): number {
    return this.sql.exec<{ until: number }>("SELECT until FROM mcp_new WHERE door = ?", hash).toArray()[0]?.until ?? 0;
  }

  async close(session: string): Promise<{ ok: true; was_open: boolean }> {
    const d = this.sql.exec<DoorRow>("SELECT * FROM mcp_doors WHERE session = ?", session).toArray()[0];
    if (!d) return { ok: true, was_open: false };
    for (const a of this.sql.exec<{ app: string }>("SELECT app FROM mcp_apps WHERE door = ?", d.hash).toArray()) this.dropApp(a.app);
    this.sql.exec("DELETE FROM mcp_new WHERE door = ?", d.hash);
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

  /** The owner's key, for the sign-in: a new app's key is sealed to it. (Only for an open address.) */
  ownerPk(hash: string): string {
    this.door(hash);
    return this.h.boxPk();
  }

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

  /** For the sign-in page. Null: not open. */
  look(hash: string): DoorInfo | null {
    const d = this.h.limits.mcpDoors ? this.sql.exec<DoorRow>("SELECT * FROM mcp_doors WHERE hash = ?", hash).toArray()[0] : undefined;
    if (!d) return null;
    const n = this.sql.exec<{ until: number; label: string }>("SELECT until, label FROM mcp_new WHERE door = ?", hash).toArray()[0];
    return { takes: (n?.until ?? 0) > Date.now(), closed: !this.h.live(d.session), old: !this.can(), label: n?.label ?? "" };
  }

  /**
   * A chat app connects. The address is the secret that lets it in: one app for each "peerlink mcp start", in 10 minutes.
   * From the check to the end of the INSERT nothing waits, so of two apps at the same moment exactly one gets in. Its key
   * comes sealed for the owner's helper: the relay has only the hash.
   */
  async connect(hash: string, a: { app: string; keyHash: string; name: string; host: string; known: boolean; box: string }): Promise<void> {
    this.purge();
    const d = this.door(hash);
    const [app, keyHash, box] = [arg(a.app, "app", ID), arg(a.keyHash, "key_hash", HASH), arg(a.box, "box", B64, 2000)];
    if (!this.can()) throw new RelayError(409, "old_helper", "the peerlink of this session is too old for this way to connect");
    if (!this.h.live(d.session)) throw new RelayError(409, "session_closed", "the session is closed");
    const until = this.newUntil(hash);
    const now = Date.now();
    if (until < now) throw new RelayError(403, "door_shut", "this session takes no new app now");
    if (this.sql.exec("SELECT 1 FROM mcp_apps WHERE door = ?", hash).toArray().length >= this.h.limits.mcpApps) throw new RelayError(429, "rate_limited", `max ${this.h.limits.mcpApps} apps for one session`);
    this.sql.exec("UPDATE mcp_new SET until = 0 WHERE door = ?", hash);
    this.sql.exec("INSERT INTO mcp_apps (app, door, key_hash, created, last) VALUES (?, ?, ?, ?, ?)", app, hash, keyHash, now, now);
    try {
      await this.h.notify("mcp_connected", `${a.name} is connected to this session now.`, { app, app_name: a.name, host: a.host, known: a.known, box }, d.session);
    } catch (e) {
      // The owner did not hear it: then nobody is in, and the door is as before.
      this.dropApp(app);
      this.sql.exec("UPDATE mcp_new SET until = ? WHERE door = ?", until, hash);
      throw e;
    }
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
  async send(hash: string, a: AppAuth, m: { id: string; dedupe: string; ciphertext: string }): Promise<{ id: string; repeated: boolean }> {
    const d = this.authed(hash, a);
    this.purge();
    const now = Date.now();
    const id = arg(m.id, "id", ID);
    const same = this.sql.exec<{ id: string }>("SELECT id FROM mcp_msgs WHERE app = ? AND dedupe = ? AND at > ?", a.app, arg(m.dedupe, "dedupe", HASH), now - REPEAT_MS).toArray()[0];
    const first = same?.id ?? this.going.get(`${a.app} ${m.dedupe}`);
    if (first) return { id: first, repeated: true };
    this.checkNew(a.app, m.ciphertext, now);
    // "dedupe" is written when the session has the message (or it is stored): when this object stops before that, the app's next
    // try with the same text is a new message, and not "sent already".
    this.sql.exec("INSERT INTO mcp_msgs (id, door, app, state, at) VALUES (?, ?, ?, 'sent', ?)", id, hash, a.app, now);
    this.going.set(`${a.app} ${m.dedupe}`, id);
    await this.h.deliver({ v: 1, id, kind: "mcp", from: `mcp:${a.app}`, to: this.h.code(), session: d.session, hop: 0, ts: now, ciphertext: m.ciphertext }, d.session);
    this.sql.exec("UPDATE mcp_msgs SET dedupe = ? WHERE id = ?", m.dedupe, id);
    this.going.delete(`${a.app} ${m.dedupe}`);
    return { id, repeated: false };
  }
  /** Messages on their way to the session at this moment: app and text -> id. */
  private going = new Map<string, string>();

  /** A message that waits for its file. It goes to the session when the file came (file-links.ts). */
  async openFile(hash: string, a: AppAuth, m: { id: string; file: string; link: string; ciphertext: string }): Promise<{ until: number; maxBytes: number; closed: boolean }> {
    const d = this.authed(hash, a);
    this.purge();
    if (!this.can()) throw new RelayError(409, "old_helper", "the peerlink of this session is too old for files");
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
    for (const x of this.sql.exec<{ app: string }>("SELECT app FROM mcp_apps WHERE last < ?", now - APP_KEEP_MS).toArray()) this.dropApp(x.app);
  }
}
