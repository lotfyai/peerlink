// Chat apps (Claude, ChatGPT and others), the relay's part. A person connects a chat app one time ("peerlink mcp start"),
// and then shares a session with it, in that session ("peerlink share with claude chat"). The Worker that chat apps talk
// to is packages/chat; it reaches this through ChatDoor (chat-entry.ts) inside Cloudflare, never through a public route.
//
// What is stored here, and nothing else (docs/WHAT-THE-SERVER-SEES.md):
//   chat_apps    one row for each chat app: a random id, the hash of its address, the hash of its key, times, four counts
//   chat_shares  which session a chat app reaches: the session's random id, a tag of its name, its name locked with the
//                app's key (the relay has only the hash of that key)
//   chat_links   a link for one file, for its 30 minutes: its hash, the session's id, the app's id
//
// No question, no answer and no file is stored: a question goes to the session's open helper or it is refused, and its
// answer lives in that helper's memory. This object asks the helper on its open connection when the chat app wants it.
import { CHAT_APP_RE, CHAT_PART_BYTES, CHAT_PROTOCOL, CHAT_START_MS, CHECKED_FILE_EXTRA, ULID_RE, fromB64, toB64, toHex, type ChatGot, type ChatMessageState, type Envelope, type Limits } from "@peerlink/protocol";
import { RelayError, SETUP_LINE } from "./util.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** A fresh address takes one sign-in, in this time. After the sign-in nothing opens it again. */
export const NEW_APP_MS = CHAT_START_MS;
/** A chat app that did not come for this long is forgotten, with its shares. */
const APP_KEEP_MS = 90 * DAY;
/** A share list of a session that this relay did not see for this long goes (as for people: presence.ts). */
const SHARE_KEEP_MS = 30 * DAY;
/** Links of one app that wait for their file. */
const MAX_OPEN_LINKS = 5;
/** How long the helper has for the pieces of one file. */
const FILE_MS = 30_000;
const MAX_BOX = 200_000;

const HASH = /^[0-9a-f]{64}$/;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const SESSION = /^[A-Za-z0-9_-]{1,64}$/;

export type AppAuth = { app: string; keyHash: string };
/**
 * The state of a session for a chat app. open, busy, waiting (its agent waits at a permission question at the computer),
 * closed (it said goodbye), offline (its computer is not reachable: it sleeps, it has no internet, or its window ended
 * with no goodbye). While the window is closed and the background service holds the session for this app (frame
 * "chat_hold"): opens (it opens when the app writes), opening (a run starts), works (a run works), done (answers wait).
 */
export type SessionWord = "open" | "busy" | "waiting" | "closed" | "offline" | HoldWord;
/** The words of the frame "chat_hold". */
export type HoldWord = "opens" | "opening" | "works" | "done";
const HOLD_WORDS: readonly string[] = ["opens", "opening", "works", "done"];
/** Sessions in one frame "chat_hold". */
export const MAX_HOLD_SESSIONS = 10;

/** What the sign-in page may know about an address. */
export interface AddrInfo {
  /** One app can sign in now. */
  takes: boolean;
  /** An app signed in with this address: nothing opens it again. */
  used: boolean;
  /** The session that typed the start is not open: the notice with the key cannot arrive. */
  closed: boolean;
  /** The person's username, or null. */
  account: string | null;
  /** For "mcp start <row>": that session's name and the row, locked with a key from the plain address. */
  first: string;
}

export interface SharedSession {
  /** The name, locked with the app's key. */
  label: string;
  state: SessionWord;
}

/** The answer to a message or a file of a chat app. Nothing was sent unless `status` is "sent". */
export interface SendAnswer {
  status: "sent" | "closed" | "offline" | "unconfirmed" | "not_shared" | "no_file";
  /** The state of the session now. */
  session: SessionWord;
  /** For "not_shared": what is shared with this app. */
  sessions?: SharedSession[];
  account: string | null;
}

export interface ReadAnswer {
  /** The message exists in the session's helper. */
  got?: ChatGot;
  /** The session is not open now: its helper, and what it had for this message, is not there. */
  gone?: "closed" | "offline";
  /** The locked name of the session. */
  label: string;
  session: SessionWord;
  account: string | null;
  /** A call with no id, and no answer was unread: `got` is the newest message of this app, read before. */
  again?: true;
  /** A call with no id: nothing could be read at all (`label` is ""); `sessions` says why. */
  none?: true;
  /** A call with no id: every session that is shared with this app, with its state. */
  sessions?: SharedSession[];
}

/** What the page behind a link for one file may know. */
export interface LinkInfo {
  dir: "in" | "out";
  /** The id of the file (a part of the key that the browser seals it with). */
  id: string;
  state: "open" | "used";
  until: number;
  maxBytes: number;
  /** For "in": the key that the file is sealed to. */
  boxPk: string;
  /** The session's name, locked with a key from the plain link. */
  name: string;
}

/** What this part needs from its mailbox. */
export interface ChatHost {
  sql: SqlStorage;
  limits: Limits;
  /** The address of the chat Worker; empty: off. */
  chatUrl: string;
  code: () => string;
  boxPk: () => string;
  account: () => string | null;
  /** The open connection of a session, with its state; null: it has none. */
  socket: (session: string) => { ws: WebSocket; state: "idle" | "busy" | "waiting_permission" } | null;
  /** The newest open session whose helper has the file of the chat apps, or null. Never the background service. */
  beside: () => string | null;
  /** No connection: did the session say goodbye, or is it only not reachable now? */
  notThere: (session: string) => "closed" | "offline";
  /** Count one question (its bytes) or the bytes of an answer in the totals of this code for today. Throws when the day is used up. */
  spend: (kind: "question" | "answer", bytes: number) => void;
  /** Count one file from outside for this sender today. Throws when the day is used up. */
  countFile: (from: string) => void;
  /**
   * Hand an envelope to an open session and wait for its helper's confirmation. Nothing is stored in any case. `via`: the
   * connection of the background service that holds this closed session (frame "chat_hold") in the place of its own.
   */
  hand: (env: Envelope, session: string, via?: WebSocket) => Promise<"delivered" | "closed" | "offline" | "unconfirmed">;
  /** A notice of the relay to one open session, sealed. false: its helper did not confirm it. Never stored. */
  notice: (event: string, text: string, data: Record<string, string | number | boolean | null>, session: string) => Promise<boolean>;
  /** Where an address or a link of this person stands in the Directory. `owner`: the code that has this hash there now, or null. */
  directory: { owner: (hash: string) => Promise<string | null>; put: (hash: string) => Promise<void>; del: (hash: string) => Promise<void> };
  /** Delete what ended, soon. */
  wake: () => Promise<void>;
}

interface AppRow extends Record<string, SqlStorageValue> {
  app: string;
  addr: string;
  key_hash: string;
  new_until: number;
  opener: string;
  first: string;
  created: number;
  last: number;
  hour: number;
  hour_n: number;
  day: number;
  day_n: number;
}
interface ShareRow extends Record<string, SqlStorageValue> {
  app: string;
  session: string;
  tag: string;
  label: string;
  at: number;
}
interface LinkRow extends Record<string, SqlStorageValue> {
  hash: string;
  session: string;
  app: string;
  dir: "in" | "out";
  until: number;
}

const arg = (v: unknown, name: string, re: RegExp, max = 400): string => {
  if (typeof v !== "string" || v.length > max || !re.test(v)) throw new RelayError(400, "bad_request", `${name} is not valid`);
  return v;
};
const gone = (): RelayError => new RelayError(404, "not_found", "this address of a chat app is not open");
const notLetIn = (): RelayError => new RelayError(401, "unauthorized", "this chat app is not connected any more");
const deadLink = (): RelayError => new RelayError(410, "link_used", "this link does not work any more");
const OLD_HELPER = `update peerlink: this peerlink is too old for chat apps. Run in a terminal: ${SETUP_LINE}`;

const word = (s: "idle" | "busy" | "waiting_permission" | null | undefined): SessionWord => (!s ? "closed" : s === "busy" ? "busy" : s === "waiting_permission" ? "waiting" : "open");
/** The states of a message that a helper (or the background service) may say. */
const STATES: ChatMessageState[] = ["upload", "expired", "sent", "working", "waiting", "held", "done", "full"];
const sha256Hex = async (b: Uint8Array): Promise<string> => toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>)));

interface Ask {
  ws: WebSocket;
  done: (v: Record<string, unknown> | null) => void;
  /** Pieces of a file that the helper sends before its answer (only when `max` > 0). */
  parts: string[];
  chars: number;
  max: number;
}

export class ChatApps {
  constructor(private h: ChatHost) {
    // (The tables of the version before, one address for each session, go in the mailbox's own migrate(): there are no users yet.)
    h.sql.exec(`
      CREATE TABLE IF NOT EXISTS chat_apps (
        app TEXT PRIMARY KEY, addr TEXT NOT NULL UNIQUE, key_hash TEXT NOT NULL, new_until INTEGER NOT NULL, opener TEXT NOT NULL, first TEXT NOT NULL,
        created INTEGER NOT NULL, last INTEGER NOT NULL, hour INTEGER NOT NULL DEFAULT 0, hour_n INTEGER NOT NULL DEFAULT 0, day INTEGER NOT NULL DEFAULT 0, day_n INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS chat_shares (
        app TEXT NOT NULL, session TEXT NOT NULL, tag TEXT NOT NULL, label TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (app, session), UNIQUE (app, tag)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS chat_links (hash TEXT PRIMARY KEY, session TEXT NOT NULL, app TEXT NOT NULL, dir TEXT NOT NULL, until INTEGER NOT NULL) WITHOUT ROWID;`);
  }

  private get sql(): SqlStorage {
    return this.h.sql;
  }
  private get on(): boolean {
    return this.h.limits.mcpApps > 0 && !!this.h.chatUrl;
  }

  // ---------------------------------------------------------------- the owner's helper

  async op(op: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.on) throw new RelayError(501, "mcp_off", "this peerlink server has no chat apps");
    await this.expire();
    switch (op) {
      case "mcp_open":
        // (A helper of a version before: one address for each session (v 2), or a sign-in box with no proof of the chat
        // Worker (v 3, M5 of the sixth review). It hears that it must update, and changes nothing.)
        if (args.v !== CHAT_PROTOCOL || typeof args.app !== "string") throw new RelayError(409, "old_helper", OLD_HELPER);
        return this.open(arg(args.app, "app", CHAT_APP_RE), arg(args.hash, "hash", HASH), arg(args.session, "session", SESSION), args.first === undefined ? "" : arg(args.first, "first", B64, 800), Array.isArray(args.keep) ? args.keep.slice(0, 20).map(String) : []);
      case "mcp_first":
        return this.setFirst(arg(args.app, "app", CHAT_APP_RE), args.first === "" ? "" : arg(args.first, "first", B64, 800));
      case "mcp_close":
        if (typeof args.app !== "string") return { ok: true, was_open: false };
        return { ok: true, was_open: await this.drop(arg(args.app, "app", CHAT_APP_RE)) };
      case "mcp_list":
        if (args.v !== CHAT_PROTOCOL) return { doors: [] };
        return {
          apps: this.sql.exec<AppRow>("SELECT * FROM chat_apps ORDER BY created").toArray().map((a) => ({
            app: a.app,
            connected: a.key_hash !== "",
            new_until: a.new_until,
            created: a.created,
            last: a.last,
            sessions: this.sql.exec<{ session: string }>("SELECT session FROM chat_shares WHERE app = ? ORDER BY at", a.app).toArray().map((s) => s.session),
          })),
        };
      // The requests of the version before change nothing in these tables.
      case "mcp_app_off":
      case "mcp_state":
        return { ok: true };
      case "mcp_answer":
        throw new RelayError(404, "not_found", "this message is not open any more");
      default:
        throw new RelayError(400, "bad_request", `unknown op ${op}`);
    }
  }

  /**
   * "peerlink mcp start [name]": a fresh address for one chat app. `keep`: the fresh addresses that go on waiting (one for
   * each name that the person gave: only the helper knows the names); every other one ends now. Fresh and connected ones
   * together are at most `mcpApps` for one account.
   */
  private async open(app: string, hash: string, session: string, first: string, keep: string[] = []): Promise<{ ok: true; chat: string; until: number; v: typeof CHAT_PROTOCOL }> {
    await this.expire();
    for (const old of this.sql.exec<{ app: string }>("SELECT app FROM chat_apps WHERE key_hash = '' AND app <> ?", app).toArray()) if (!keep.includes(old.app)) await this.drop(old.app);
    if (this.sql.exec("SELECT 1 FROM chat_apps WHERE app = ? OR addr = ?", app, hash).toArray().length) throw new RelayError(409, "conflict", "this address exists already: make a new one");
    const n = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_apps").one().n;
    if (n >= this.h.limits.mcpApps) throw new RelayError(429, "rate_limited", `max ${this.h.limits.mcpApps} chat apps for one account`);
    // A hash that another person has in the Directory (an address, or a link for a file) is never taken over.
    await this.free(hash);
    const now = Date.now();
    const until = now + NEW_APP_MS;
    this.sql.exec("INSERT INTO chat_apps (app, addr, key_hash, new_until, opener, first, created, last) VALUES (?, ?, '', ?, ?, ?, ?, 0)", app, hash, until, session, first, now);
    await this.h.directory.put(hash);
    await this.h.wake();
    // (`v`: a helper of this version knows by it that this relay has one address for each chat app, and not one for each session.)
    return { ok: true, chat: this.h.chatUrl, until, v: CHAT_PROTOCOL };
  }

  /**
   * The owner chose what a waiting app gets, or gave it another name, before it signed in: the page of the sign-in says it.
   * (Locked with the address, as at the start: this server cannot read it. The computer decides what the app gets.)
   */
  private setFirst(app: string, first: string): { ok: true; waits: boolean } {
    const a = this.sql.exec<AppRow>("SELECT * FROM chat_apps WHERE app = ? AND key_hash = ''", app).toArray()[0];
    if (a && a.first !== first) this.sql.exec("UPDATE chat_apps SET first = ? WHERE app = ?", first, app);
    return { ok: true, waits: a !== undefined };
  }

  private async free(hash: string): Promise<void> {
    const owner = await this.h.directory.owner(hash);
    if (owner !== null && owner !== this.h.code()) throw new RelayError(409, "conflict", "this address exists already: make a new one");
  }

  /** The chat app is disconnected, everywhere: its address, its shares and its links end now. true: it was there. */
  private async drop(app: string): Promise<boolean> {
    const a = this.sql.exec<AppRow>("SELECT * FROM chat_apps WHERE app = ?", app).toArray()[0];
    if (!a) return false;
    for (const l of this.sql.exec<{ hash: string }>("SELECT hash FROM chat_links WHERE app = ?", app).toArray()) await this.endLink(l.hash);
    this.sql.exec("DELETE FROM chat_shares WHERE app = ?", app);
    this.sql.exec("DELETE FROM chat_apps WHERE app = ?", app);
    await this.h.directory.del(a.addr);
    return true;
  }

  /** The owner leaves peerlink, or has new keys: every chat app is disconnected. */
  async closeAll(): Promise<void> {
    for (const a of this.sql.exec<{ app: string }>("SELECT app FROM chat_apps").toArray()) await this.drop(a.app);
    for (const l of this.sql.exec<{ hash: string }>("SELECT hash FROM chat_links").toArray()) await this.endLink(l.hash);
  }

  /**
   * The chat apps that one session is shared with, said by the helper together with the people ("set_shares"): the whole
   * list for this session, also an empty one. The same list again (every login says it) writes nothing.
   *   unknown  an app that is not connected here (it was stopped, or only the computer has it)
   *   full     the app reaches the most sessions already
   *   taken    another session has this name for this app
   */
  async setShares(session: string, list: unknown): Promise<{ unknown: string[]; full: string[]; taken: string[] }> {
    const out = { unknown: [] as string[], full: [] as string[], taken: [] as string[] };
    if (!this.on) return out;
    if (!Array.isArray(list) || list.length > Math.max(1, this.h.limits.mcpApps)) throw new RelayError(400, "bad_request", "apps must be a list of chat apps");
    const want = new Map<string, { tag: string; label: string }>();
    for (const x of list as Array<Record<string, unknown>>) {
      if (typeof x !== "object" || x === null) throw new RelayError(400, "bad_request", "apps must be a list of chat apps");
      want.set(arg(x.app, "app", CHAT_APP_RE), { tag: arg(x.tag, "tag", HASH), label: arg(x.label, "label", B64, 200) });
    }
    const have = new Map(this.sql.exec<ShareRow>("SELECT * FROM chat_shares WHERE session = ?", session).toArray().map((r) => [r.app, r]));
    for (const [app] of have) {
      if (want.has(app)) continue;
      this.sql.exec("DELETE FROM chat_shares WHERE app = ? AND session = ?", app, session);
      // A link that was made for this session never moves to another one: it ends with the share.
      for (const l of this.sql.exec<{ hash: string }>("SELECT hash FROM chat_links WHERE app = ? AND session = ?", app, session).toArray()) await this.endLink(l.hash);
    }
    const now = Date.now();
    for (const [app, w] of want) {
      const old = have.get(app);
      // (The locked name has a new random part each time: the tag says if the name changed. A locked name of another length
      // is new too: helpers before 0.3.6 put the folder in it, and it goes with the first list of a newer one.)
      if (old?.tag === w.tag && old.label.length === w.label.length) continue;
      if (!this.sql.exec("SELECT 1 FROM chat_apps WHERE app = ? AND key_hash <> ''", app).toArray().length) {
        out.unknown.push(app);
        continue;
      }
      if (this.sql.exec("SELECT 1 FROM chat_shares WHERE app = ? AND tag = ? AND session <> ?", app, w.tag, session).toArray().length) {
        out.taken.push(app);
        continue;
      }
      if (!old && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_shares WHERE app = ?", app).one().n >= this.h.limits.chatSessionsPerApp) {
        out.full.push(app);
        continue;
      }
      this.sql.exec("INSERT INTO chat_shares (app, session, tag, label, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(app, session) DO UPDATE SET tag = excluded.tag, label = excluded.label, at = excluded.at", app, session, w.tag, w.label, old?.tag === w.tag ? old.at : now);
    }
    return out;
  }

  // ---------------------------------------------------------------- the chat Worker (chat-entry.ts)

  private addr(hash: string): AppRow {
    const a = this.on ? this.sql.exec<AppRow>("SELECT * FROM chat_apps WHERE addr = ?", hash).toArray()[0] : undefined;
    if (!a) throw gone();
    return a;
  }

  private authed(hash: string, a: AppAuth): AppRow {
    const row = this.addr(hash);
    if (row.key_hash === "" || row.app !== a.app || row.key_hash !== a.keyHash) throw notLetIn();
    const now = Date.now();
    if (now - row.last > 60 * MINUTE) this.sql.exec("UPDATE chat_apps SET last = ? WHERE app = ?", now, row.app);
    return row;
  }

  /**
   * Who takes the sign-in: the session where the start was typed; when it is closed, the newest open one
   * whose helper has the file of the chat apps (the address waits in that file). The code is often for another person, who
   * signs in hours later. That helper checks the sign-in as the first one would.
   */
  private takerOf(opener: string): string | null {
    return this.h.socket(opener) ? opener : this.h.beside();
  }

  /** For the sign-in page. Null: no such address. */
  async look(hash: string): Promise<AddrInfo | null> {
    await this.expire();
    const a = this.on ? this.sql.exec<AppRow>("SELECT * FROM chat_apps WHERE addr = ?", hash).toArray()[0] : undefined;
    if (!a) return null;
    const fresh = a.key_hash === "";
    return { takes: fresh && a.new_until > Date.now(), used: !fresh, closed: fresh && !this.takerOf(a.opener), account: this.h.account(), first: fresh ? a.first : "" };
  }

  /** The owner's key, for the sign-in: a new app's key is sealed to it. (Only for an address that takes an app now.) */
  ownerPk(hash: string): string {
    const a = this.addr(hash);
    if (a.key_hash !== "") throw new RelayError(403, "door_used", "this address was used already");
    return this.h.boxPk();
  }

  /**
   * A chat app signs in. The address is the secret that lets it in: one app, one time, in the 24 hours after "peerlink mcp
   * start". From the check to the UPDATE nothing waits, so of two apps at the same moment exactly one gets in. Its key comes
   * sealed for the owner's helper: the relay has only the hash. When the helper does not confirm the notice with the key,
   * nobody is in, and the address is open as before.
   */
  async letIn(hash: string, a: { keyHash: string; host: string; known: boolean; box: string }): Promise<{ app: string }> {
    await this.expire();
    const row = this.addr(hash);
    const [keyHash, box] = [arg(a.keyHash, "key_hash", HASH), arg(a.box, "box", B64, 2000)];
    if (row.key_hash !== "") throw new RelayError(403, "door_used", "this address was used already");
    if (row.new_until < Date.now()) throw new RelayError(403, "door_shut", "this address is not open any more");
    const taker = this.takerOf(row.opener);
    if (!taker) throw new RelayError(409, "session_closed", "no session is open on the computer that made this address");
    if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_apps WHERE key_hash <> ''").one().n >= this.h.limits.mcpApps) throw new RelayError(429, "rate_limited", `max ${this.h.limits.mcpApps} chat apps for one account`);
    const now = Date.now();
    // (`last` stays 0 until the app's first call with its token: "never used".)
    this.sql.exec("UPDATE chat_apps SET key_hash = ?, new_until = 0, created = ?, last = 0 WHERE app = ?", keyHash, now, row.app);
    let told = false;
    try {
      told = await this.h.notice("mcp_connected", "A chat app is connected.", { app: row.app, host: String(a.host).slice(0, 100), known: a.known === true, box }, taker);
    } finally {
      // The owner's computer did not hear it: then nobody is in.
      if (!told) this.sql.exec("UPDATE chat_apps SET key_hash = '', new_until = ? WHERE app = ? AND key_hash = ?", row.new_until, row.app, keyHash);
    }
    if (!told) throw new RelayError(409, "session_closed", "the computer that made this address did not answer");
    // The sign-in is over: what was kept for it goes.
    this.sql.exec("UPDATE chat_apps SET opener = '', first = '' WHERE app = ?", row.app);
    return { app: row.app };
  }

  boxPk(hash: string, a: AppAuth): string {
    this.authed(hash, a);
    return this.h.boxPk();
  }

  /**
   * The state of one session for one app: its own connection first; else the background service that holds it for this
   * app; else why it is not there (one source for the list and for a message: audit F-14).
   */
  private stateOf(session: string, app: string): SessionWord {
    const own = this.h.socket(session);
    if (own) return word(own.state);
    return this.holder(session, app)?.word ?? (this.h.notThere(session) === "closed" ? "closed" : "offline");
  }

  private shared(app: string): SharedSession[] {
    return this.sql.exec<ShareRow>("SELECT * FROM chat_shares WHERE app = ? ORDER BY at, session", app).toArray().map((s) => ({ label: s.label, state: this.stateOf(s.session, app) }));
  }

  // ---------------------------------------------------------------- a closed session that the background service holds

  /**
   * What the background service of this account holds, said on its own connection: `{ t: "chat_hold", sessions: [{
   * session, apps: [app ids], word }] }`, the whole list of that connection each time (at most 10 sessions). Kept in
   * memory only, for that connection, and forgotten when it ends: nothing is written.
   */
  private holds = new Map<WebSocket, Map<string, { apps: Set<string>; word: HoldWord }>>();

  hold(ws: WebSocket, f: Record<string, unknown>): void {
    const list = Array.isArray(f.sessions) ? (f.sessions as unknown[]).slice(0, MAX_HOLD_SESSIONS) : [];
    const out = new Map<string, { apps: Set<string>; word: HoldWord }>();
    for (const x of list) {
      const h = (typeof x === "object" && x !== null ? x : {}) as Record<string, unknown>;
      const apps = Array.isArray(h.apps) ? (h.apps as unknown[]).slice(0, Math.max(1, this.h.limits.mcpApps)).filter((a): a is string => typeof a === "string" && CHAT_APP_RE.test(a)) : [];
      if (typeof h.session !== "string" || !SESSION.test(h.session) || !apps.length || typeof h.word !== "string" || !HOLD_WORDS.includes(h.word)) continue;
      out.set(h.session, { apps: new Set(apps), word: h.word as HoldWord });
    }
    if (out.size) this.holds.set(ws, out);
    else this.holds.delete(ws);
  }

  /** The connection that holds this closed session for this app, and its word. (Only for an app that the frame named.) */
  private holder(session: string, app: string): { ws: WebSocket; word: HoldWord } | null {
    for (const [ws, m] of this.holds) {
      const h = m.get(session);
      if (h?.apps.has(app)) return { ws, word: h.word };
    }
    return null;
  }

  /** Where a question of this app for this session goes now: the session's own connection, or the service that holds it. */
  private reach(session: string, app: string): { ws: WebSocket; word: SessionWord; held: boolean } | null {
    const own = this.h.socket(session);
    if (own) return { ws: own.ws, word: word(own.state), held: false };
    const h = this.holder(session, app);
    return h ? { ws: h.ws, word: h.word, held: true } : null;
  }

  /** The sessions that are shared with this chat app: the locked name and the state of each. Nothing of any other session. */
  sessions(hash: string, a: AppAuth): { account: string | null; sessions: SharedSession[] } {
    const row = this.authed(hash, a);
    return { account: this.h.account(), sessions: this.shared(row.app) };
  }

  /** 30 messages an hour and 200 a day for one chat app, over all its sessions: four numbers in its row. */
  private counted(row: AppRow, now: number): { hour: number; hour_n: number; day: number; day_n: number } {
    const [hour, day] = [Math.floor(now / (60 * MINUTE)), Math.floor(now / DAY)];
    const c = { hour, hour_n: row.hour === hour ? row.hour_n : 0, day, day_n: row.day === day ? row.day_n : 0 };
    // Two sentences with the real time when it works again (audit F-10).
    if (c.day_n >= this.h.limits.mcpMessagesPerDay) throw new RelayError(429, "rate_limited", "too many messages from this chat app today; it works again at 00:00 UTC");
    if (c.hour_n >= this.h.limits.mcpMessagesPerHour) throw new RelayError(429, "rate_limited", `too many messages from this chat app in this hour; it works again at ${String(new Date((hour + 1) * 60 * MINUTE).getUTCHours()).padStart(2, "0")}:00 UTC`);
    return c;
  }

  /**
   * A message of a chat app for the session with this name tag, sealed to the owner. It goes to the session's open helper or
   * it is refused: nothing is stored. A tag that is not shared with this app has one answer, whether such a session exists or not.
   */
  async send(hash: string, a: AppAuth, m: { id: string; tag: string; ciphertext: string; link?: { hash: string } }): Promise<SendAnswer & { until?: number; maxBytes?: number }> {
    const row = this.authed(hash, a);
    await this.expire();
    const [id, tag] = [arg(m.id, "id", ULID_RE), arg(m.tag, "tag", HASH)];
    const account = this.h.account();
    const s = this.sql.exec<ShareRow>("SELECT * FROM chat_shares WHERE app = ? AND tag = ?", row.app, tag).toArray()[0];
    if (!s) return { status: "not_shared", session: "closed", sessions: this.shared(row.app), account };
    const now = Date.now();
    const count = this.counted(row, now);
    if (typeof m.ciphertext !== "string" || m.ciphertext.length > this.h.limits.maxEnvelopeBytes || !B64.test(m.ciphertext)) throw new RelayError(413, "too_large", "the message is too long");
    const link = m.link ? arg(m.link.hash, "link", HASH) : null;
    if (link && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_links WHERE app = ? AND dir = 'in' AND until > ?", row.app, now).one().n >= MAX_OPEN_LINKS)
      throw new RelayError(429, "rate_limited", `max ${MAX_OPEN_LINKS} links that wait for a file`);
    const to = this.reach(s.session, row.app);
    if (!to) return { status: this.h.notThere(s.session), session: this.stateOf(s.session, row.app), account };
    // A file goes only to an open window: the background service takes no file for a closed session.
    if (link && to.held) return { status: "no_file", session: to.word, account };
    this.h.spend("question", m.ciphertext.length);
    const status = await this.h.hand({ v: 1, id, kind: "mcp", from: `mcp:${row.app}`, to: this.h.code(), session: s.session, hop: 0, ts: now, ciphertext: m.ciphertext }, s.session, to.held ? to.ws : undefined);
    if (status !== "delivered") return { status, session: this.stateOf(s.session, row.app), account };
    this.sql.exec("UPDATE chat_apps SET hour = ?, hour_n = ?, day = ?, day_n = ? WHERE app = ?", count.hour, count.hour_n + 1, count.day, count.day_n + 1, row.app);
    if (!link) return { status: "sent", session: to.word, account };
    // The link belongs to this one session and this one app from now on. The relay keeps its hash to find the session.
    await this.free(link);
    const until = now + this.h.limits.fileLinkMs;
    this.sql.exec("INSERT OR REPLACE INTO chat_links (hash, session, app, dir, until) VALUES (?, ?, ?, 'in', ?)", link, s.session, row.app, until);
    await this.h.directory.put(link);
    await this.h.wake();
    return { status: "sent", session: to.word, account, until, maxBytes: this.h.limits.maxFileBytes };
  }

  /**
   * What the session has for a message of this app. `id`: the message's id and the first part of its session's tag; null:
   * the oldest answer that nobody read, of any shared session. `waitMs`: how long the helper may wait for news.
   * Null: there is no such message for this app.
   */
  async read(hash: string, a: AppAuth, msg: { id: string; tag: string } | null, waitMs: number): Promise<ReadAnswer | null> {
    const row = this.authed(hash, a);
    const account = this.h.account();
    const wait = Math.max(0, Math.min(Number(waitMs) || 0, 60_000));
    let s: ShareRow | undefined;
    let id: string;
    if (msg) {
      id = arg(msg.id, "id", ULID_RE);
      s = this.sql.exec<ShareRow>("SELECT * FROM chat_shares WHERE app = ? AND substr(tag, 1, 16) = ?", row.app, arg(msg.tag, "tag", /^[0-9a-f]{16}$/)).toArray()[0];
      // The session was renamed after the message came: its tag is another one now. The helper that has the message still
      // knows it by its id: each open session that is shared with this app is asked (as for a call with no id).
      if (!s) s = await this.holderOf(row.app, id);
      if (!s) return null;
    } else {
      // Each session that is shared with this app and open (or held by the service) is asked on its connection: frames out
      // cost nothing. Nothing unread: the newest message of this app, read before ("is it done?" in a new chat conversation).
      const all = this.sql.exec<ShareRow>("SELECT * FROM chat_shares WHERE app = ? ORDER BY at, session", row.app).toArray();
      const sessions = all.map((x) => ({ label: x.label, state: this.stateOf(x.session, row.app) }));
      const open = all.flatMap((x) => {
        const to = this.reach(x.session, row.app);
        return to ? [{ x, ws: to.ws }] : [];
      });
      const said = await Promise.all(open.map(async (o) => ({ o, r: await this.ask(o.ws, { do: "peek", app: row.app }, 3000) })));
      const fresh = said.filter((n) => typeof n.r?.id === "string" && ULID_RE.test(n.r.id) && typeof n.r.at === "number").sort((p, q) => (p.r!.at as number) - (q.r!.at as number))[0];
      const lastOf = (r: Record<string, unknown> | null) => (typeof r?.last === "object" && r.last !== null ? (r.last as { id?: unknown; at?: unknown }) : null);
      const old = fresh ? undefined : said.filter((n) => typeof lastOf(n.r)?.id === "string" && ULID_RE.test(lastOf(n.r)!.id as string) && typeof lastOf(n.r)!.at === "number").sort((p, q) => (lastOf(q.r)!.at as number) - (lastOf(p.r)!.at as number))[0];
      if (!fresh && !old) return { none: true, label: "", session: "closed", account, sessions };
      [s, id] = fresh ? [fresh.o.x, fresh.r!.id as string] : [old!.o.x, lastOf(old!.r)!.id as string];
      const to = this.reach(s.session, row.app)!;
      const r = await this.ask(to.ws, { do: "get", app: row.app, id, wait: 0 }, 3000);
      if (!r || r.found !== true) return { none: true, label: "", session: "closed", account, sessions };
      const answers = Array.isArray(r.answers) ? r.answers.filter((b): b is string => typeof b === "string" && b.length <= MAX_BOX && B64.test(b)).slice(0, 50) : [];
      const state = STATES.find((x) => x === r.state) ?? "sent";
      if (answers.length) this.h.spend("answer", answers.reduce((n, b) => n + b.length, 0));
      return { got: { id: typeof r.id === "string" && ULID_RE.test(r.id) ? r.id : id, state, answers }, label: s.label, session: to.word, account, sessions, ...(fresh ? {} : { again: true as const }) };
    }
    const to = this.reach(s.session, row.app);
    if (!to) return { gone: this.h.notThere(s.session), label: s.label, session: this.stateOf(s.session, row.app), account };
    const r = await this.ask(to.ws, { do: "get", app: row.app, id, wait }, wait + 3000);
    const now = this.reach(s.session, row.app);
    if (!r) return { gone: now ? "offline" : this.h.notThere(s.session), label: s.label, session: this.stateOf(s.session, row.app), account };
    if (r.found !== true) return null;
    const answers = Array.isArray(r.answers) ? r.answers.filter((b): b is string => typeof b === "string" && b.length <= MAX_BOX && B64.test(b)).slice(0, 50) : [];
    const state = STATES.find((x) => x === r.state) ?? "sent";
    if (answers.length) this.h.spend("answer", answers.reduce((n, b) => n + b.length, 0));
    // (`same`: the helper's proof that the asked message is a repeat of this one; the chat Worker checks it with the app's key.)
    const same = typeof r.same === "string" && /^[0-9a-f]{64}$/.test(r.same) ? { same: r.same } : {};
    return { got: { id: typeof r.id === "string" && ULID_RE.test(r.id) ? r.id : id, state, answers, ...same }, label: s.label, session: this.stateOf(s.session, row.app), account };
  }

  /** The open session, of those that are shared with this app, whose helper has this message of the app. */
  private async holderOf(app: string, id: string): Promise<ShareRow | undefined> {
    const open = this.sql.exec<ShareRow>("SELECT * FROM chat_shares WHERE app = ?", app).toArray().flatMap((x) => {
      const to = this.reach(x.session, app);
      return to ? [{ x, ws: to.ws }] : [];
    });
    const has = await Promise.all(open.map(async (o) => ((await this.ask(o.ws, { do: "has", app, id }, 3000))?.found === true ? o.x : null)));
    return has.find((x): x is ShareRow => x !== null);
  }

  // ---------------------------------------------------------------- links for one file

  private link(hash: string): LinkRow | undefined {
    return this.on ? this.sql.exec<LinkRow>("SELECT * FROM chat_links WHERE hash = ? AND until > ?", hash, Date.now()).toArray()[0] : undefined;
  }

  private async endLink(hash: string): Promise<void> {
    const l = this.sql.exec<LinkRow>("SELECT * FROM chat_links WHERE hash = ?", hash).toArray()[0];
    if (!l) return;
    this.sql.exec("DELETE FROM chat_links WHERE hash = ?", hash);
    // The helper forgets it too (it holds the message, or the file, in its memory).
    const sock = this.h.socket(l.session);
    if (sock) this.tell(sock.ws, { do: "end", link: hash });
    await this.h.directory.del(hash);
  }

  /** The session gives its chat app's person a file: a link for it, for this app, while the session is open. */
  async openOut(session: string, app: string, hash: string): Promise<{ until: number }> {
    if (!this.sql.exec("SELECT 1 FROM chat_shares WHERE app = ? AND session = ?", arg(app, "app", CHAT_APP_RE), session).toArray().length) throw notLetIn();
    await this.free(arg(hash, "link", HASH));
    if (this.sql.exec("SELECT 1 FROM chat_apps WHERE addr = ?", hash).toArray().length) throw new RelayError(409, "conflict", "this is the address of a chat app, not a link");
    const until = Date.now() + this.h.limits.fileTtlMs;
    this.sql.exec("INSERT OR REPLACE INTO chat_links (hash, session, app, dir, until) VALUES (?, ?, ?, 'out', ?)", hash, session, app, until);
    await this.h.directory.put(hash);
    await this.h.wake();
    return { until };
  }

  /** For the page. Null: no such link, or its session is not open (a link ends with its session). */
  async linkInfo(hash: string): Promise<LinkInfo | null> {
    const l = this.link(hash);
    const sock = l ? this.h.socket(l.session) : null;
    if (!l || !sock) return null;
    const r = await this.ask(sock.ws, { do: "link", link: hash }, 5000);
    if (r?.found !== true || typeof r.id !== "string" || !ULID_RE.test(r.id)) return null;
    return { dir: l.dir, id: r.id, state: r.state === "used" ? "used" : "open", until: l.until, maxBytes: this.h.limits.maxFileBytes, boxPk: l.dir === "in" ? this.h.boxPk() : "", name: typeof r.name === "string" && r.name.length <= 400 && B64.test(r.name) ? r.name : "" };
  }

  /**
   * A file for the session, sealed in the person's browser for the owner's key. It goes to the session's helper in pieces on
   * its open connection, and the helper says the SHA-256 of what it got: the same bytes, or nothing. Nothing is stored here.
   */
  async putFile(hash: string, sealed: Uint8Array): Promise<{ ok: true }> {
    const l = this.link(hash);
    const sock = l ? this.h.socket(l.session) : null;
    if (!l || l.dir !== "in" || !sock) throw deadLink();
    if (sealed.length > this.h.limits.maxFileBytes + CHECKED_FILE_EXTRA) throw new RelayError(413, "file_too_big", `a file can be at most ${Math.round(this.h.limits.maxFileBytes / 1_000_000)} MB`);
    this.h.countFile(`mcp:${l.app}`);
    const sha = await sha256Hex(sealed);
    const n = crypto.randomUUID();
    const parts = Math.ceil(sealed.length / CHAT_PART_BYTES);
    try {
      for (let i = 0; i < parts; i++) sock.ws.send(JSON.stringify({ t: "chat_part", n, i, data: toB64(sealed.subarray(i * CHAT_PART_BYTES, (i + 1) * CHAT_PART_BYTES)) }));
    } catch {
      throw deadLink();
    }
    const r = await this.ask(sock.ws, { do: "put", link: hash, size: sealed.length, sha, parts }, FILE_MS, 0, n);
    if (!r) throw new RelayError(503, "link_busy", "the session did not confirm the file; try again");
    if (r.ok !== true || r.sha !== sha) {
      const why = typeof r.error === "string" ? r.error : "";
      if (why === "link_used" || why === "not_found") throw deadLink();
      throw new RelayError(400, "file_refused", why === "changed" ? "the file did not arrive complete; try again" : "the session did not take this file");
    }
    // The link took its one file: it ends now, here and in the Directory. (Nothing of the file was stored.)
    await this.endLink(hash);
    return { ok: true };
  }

  /** The person takes a file of the session: the helper sends it locked, in pieces, with the SHA-256 of all of them. */
  async takeFile(hash: string): Promise<Uint8Array> {
    const l = this.link(hash);
    const sock = l ? this.h.socket(l.session) : null;
    if (!l || l.dir !== "out" || !sock) throw deadLink();
    const max = this.h.limits.maxFileBytes + CHECKED_FILE_EXTRA;
    const n = crypto.randomUUID();
    const r = await this.ask(sock.ws, { do: "take", link: hash }, FILE_MS, Math.ceil((max * 4) / 3) + 8, n);
    const data = this.taken.get(n) ?? "";
    this.taken.delete(n);
    if (r?.ok !== true || typeof r.sha !== "string") throw deadLink();
    let bytes: Uint8Array;
    try {
      bytes = fromB64(data);
    } catch {
      throw deadLink();
    }
    if (bytes.length > max || (await sha256Hex(bytes)) !== r.sha) throw new RelayError(502, "file_refused", "the file did not arrive complete; try again");
    return bytes;
  }
  /** The pieces of a file on its way to the chat Worker: ask -> base64. */
  private taken = new Map<string, string>();

  /** It arrived in the browser: the link and the helper's copy go at once. */
  async fileTaken(hash: string): Promise<void> {
    if (this.link(hash)?.dir === "out") await this.endLink(hash);
  }

  // ---------------------------------------------------------------- asking the helper on its open connection

  private asks = new Map<string, Ask>();

  private tell(ws: WebSocket, body: Record<string, unknown>): void {
    try {
      ws.send(JSON.stringify({ t: "chat", n: "", ...body }));
    } catch {
      /* closed under us */
    }
  }

  /** Ask one helper, and wait for its answer. Null: no answer in time, or its connection ended. `max`: it may send so many base64 characters of a file first. */
  private ask(ws: WebSocket, body: Record<string, unknown>, waitMs: number, max = 0, n: string = crypto.randomUUID()): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => {
      const done = (v: Record<string, unknown> | null) => {
        const a = this.asks.get(n);
        if (!a) return;
        this.asks.delete(n);
        clearTimeout(late);
        if (a.max > 0 && v) this.taken.set(n, a.parts.join(""));
        if (this.taken.size > 20) this.taken.delete(this.taken.keys().next().value!);
        resolve(v);
      };
      const late = setTimeout(() => done(null), waitMs);
      this.asks.set(n, { ws, done, parts: [], chars: 0, max });
      try {
        ws.send(JSON.stringify({ t: "chat", n, ...body }));
      } catch {
        done(null);
      }
    });
  }

  /** A frame of a helper. true: it was the answer to a question of this relay (so it does not count as a frame of the person). */
  onFrame(ws: WebSocket, f: Record<string, unknown>): boolean {
    if (f.t !== "chat_ok" && f.t !== "chat_part") return false;
    const a = typeof f.n === "string" ? this.asks.get(f.n) : undefined;
    if (!a || a.ws !== ws) return false; // (Late, or not asked: a frame like any other, and dropped.)
    if (f.t === "chat_ok") return a.done(f), true;
    if (a.max <= 0 || typeof f.data !== "string" || f.i !== a.parts.length) return a.done(null), true;
    a.chars += f.data.length;
    if (a.chars > a.max) return a.done(null), true;
    a.parts.push(f.data);
    return true;
  }

  /** A connection ended: nobody waits for its answers. */
  socketGone(ws: WebSocket): void {
    for (const a of [...this.asks.values()]) if (a.ws === ws) a.done(null);
    this.holds.delete(ws);
  }

  // ---------------------------------------------------------------- what ends by itself

  /** A fresh address that nobody used, an app that did not come for 90 days, a link after its time, a share list of a session that is gone. Cheap when there is nothing to do. */
  async expire(): Promise<void> {
    const now = Date.now();
    for (const a of this.sql.exec<{ app: string }>("SELECT app FROM chat_apps WHERE (key_hash = '' AND new_until < ?) OR (key_hash <> '' AND MAX(last, created) < ?)", now, now - APP_KEEP_MS).toArray()) await this.drop(a.app);
    for (const l of this.sql.exec<{ hash: string }>("SELECT hash FROM chat_links WHERE until < ?", now).toArray()) await this.endLink(l.hash);
    this.sql.exec("DELETE FROM chat_shares WHERE at < ? AND session NOT IN (SELECT name FROM sessions)", now - SHARE_KEEP_MS);
  }

  nextEnd(): number | null {
    const t = this.sql
      .exec<{ t: number | null }>(
        `SELECT MIN(t) AS t FROM (SELECT MIN(new_until) AS t FROM chat_apps WHERE key_hash = '' UNION ALL SELECT MIN(MAX(last, created)) + ${APP_KEEP_MS} AS t FROM chat_apps WHERE key_hash <> '' UNION ALL SELECT MIN(until) AS t FROM chat_links)`,
      )
      .one().t;
    return t;
  }
}
