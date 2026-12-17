// Links for one file between a chat app's person and a session ("peerlink mcp", tool send_file). A chat app cannot hand a
// file to a connector that was added by its address, so the person (or the app's own computer) uses a link of the chat
// Worker (packages/chat). Here is what a link is: whose session, which app, how long, one time.
//
// The relay never sees a name or a content: a file comes sealed to the owner's key or locked with a key that only the link
// has. The links are known here by their hash only.
import type { Envelope, Limits } from "@peerlink/protocol";
import { RelayError } from "./util.ts";

/** Links of one app that wait for their file. */
const MAX_OPEN = 5;
/** A broken connection: the same link takes the file again, some times. */
const MAX_TRIES = 10;
const MAX_TAKES = 5;

interface LinkRow extends Record<string, SqlStorageValue> {
  hash: string;
  id: string;
  door: string;
  app: string;
  msg: string;
  dir: "in" | "out";
  env: string;
  obj: string;
  size: number;
  state: "open" | "busy" | "used";
  tries: number;
  until: number;
}

/** What the page behind a link may know. */
export interface LinkInfo {
  dir: "in" | "out";
  id: string;
  state: "open" | "busy" | "used";
  until: number;
  maxBytes: number;
  /** For "in": the key that the file is sealed to. */
  boxPk: string;
}

export interface LinkHost {
  sql: SqlStorage;
  limits: Limits;
  boxPk: () => string;
  /** The session behind an address of a chat app. */
  sessionOf: (door: string) => string | null;
  /** The one path for files from outside (mailbox.ts). */
  reserve: (from: string, session: string, size: number, id: string) => Promise<string>;
  ready: (id: string) => void;
  drop: (id: string) => Promise<void>;
  /** Delete a stored file of the session for a chat, and free its space. */
  free: (obj: string, size: number) => Promise<void>;
  deliver: (env: Envelope, session: string) => Promise<void>;
  code: () => string;
  closed: (session: string) => boolean;
  directory: { put: (hash: string) => Promise<void>; del: (hash: string) => Promise<void> };
  wake: () => Promise<void>;
}

const gone = (): RelayError => new RelayError(410, "link_used", "this link does not work any more");

export class FileLinks {
  // (Its table is made with the others of the mailbox: the alarm asks it for the next end.)
  constructor(private h: LinkHost) {}

  private row(hash: string): LinkRow | undefined {
    return this.h.sql.exec<LinkRow>("SELECT * FROM mcp_links WHERE hash = ? AND until > ?", hash, Date.now()).toArray()[0];
  }

  /** A link for a file to the session. `env`: the sealed message that goes to the session with the file. */
  async openIn(l: { hash: string; id: string; door: string; app: string; msg: string; env: string }): Promise<{ until: number; maxBytes: number }> {
    if (this.h.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mcp_links WHERE app = ? AND dir = 'in' AND state <> 'used' AND until > ?", l.app, Date.now()).one().n >= MAX_OPEN)
      throw new RelayError(429, "rate_limited", `max ${MAX_OPEN} links that wait for a file`);
    const until = Date.now() + this.h.limits.fileLinkMs;
    this.h.sql.exec("INSERT INTO mcp_links (hash, id, door, app, msg, dir, env, obj, size, state, tries, until) VALUES (?, ?, ?, ?, ?, 'in', ?, '', 0, 'open', 0, ?)", l.hash, l.id, l.door, l.app, l.msg, l.env, until);
    await this.h.directory.put(l.hash);
    await this.h.wake();
    return { until, maxBytes: this.h.limits.maxFileBytes };
  }

  /** A link to a file that the session stored for this app's person. */
  async openOut(l: { hash: string; id: string; door: string; app: string; obj: string; size: number }): Promise<{ until: number }> {
    const until = Date.now() + this.h.limits.fileTtlMs;
    this.h.sql.exec("INSERT INTO mcp_links (hash, id, door, app, msg, dir, env, obj, size, state, tries, until) VALUES (?, ?, ?, ?, '', 'out', '', ?, ?, 'open', 0, ?)", l.hash, l.id, l.door, l.app, l.obj, l.size, until);
    await this.h.directory.put(l.hash);
    await this.h.wake();
    return { until };
  }

  info(hash: string): LinkInfo | null {
    const r = this.row(hash);
    return r ? { dir: r.dir, id: r.id, state: r.state, until: r.until, maxBytes: this.h.limits.maxFileBytes, boxPk: r.dir === "in" ? this.h.boxPk() : "" } : null;
  }

  /** The file comes now: one sender at a time. Returns where to store it. */
  async start(hash: string, size: number): Promise<{ obj: string }> {
    const r = this.row(hash);
    if (!r || r.dir !== "in" || r.state === "used" || r.tries >= MAX_TRIES) throw gone();
    if (r.state === "busy") throw new RelayError(409, "link_busy", "this link takes a file right now");
    const session = this.h.sessionOf(r.door);
    if (!session) throw gone();
    this.h.sql.exec("UPDATE mcp_links SET state = 'busy', tries = tries + 1 WHERE hash = ?", hash);
    try {
      return { obj: await this.h.reserve(`mcp:${r.app}`, session, size, r.id) };
    } catch (e) {
      this.h.sql.exec("UPDATE mcp_links SET state = 'open' WHERE hash = ?", hash);
      throw e;
    }
  }

  /** It is stored: the message goes to the session, and the link is used. */
  async stored(hash: string): Promise<{ closed: boolean }> {
    const r = this.row(hash);
    const session = r ? this.h.sessionOf(r.door) : null;
    if (!r || r.state !== "busy" || !session) throw gone();
    const now = Date.now();
    this.h.ready(r.id);
    this.h.sql.exec("UPDATE mcp_msgs SET state = 'sent', at = ? WHERE id = ? AND state = 'upload'", now, r.msg);
    // First the message, then the link is over: when this object stops between the two, the same link works again (the message has one id).
    await this.h.deliver({ v: 1, id: r.msg, kind: "mcp", from: `mcp:${r.app}`, to: this.h.code(), session, hop: 0, ts: now, ciphertext: r.env }, session);
    this.h.sql.exec("UPDATE mcp_links SET state = 'used', env = '', until = ? WHERE hash = ?", now + this.h.limits.fileTtlMs, hash);
    return { closed: this.h.closed(session) };
  }

  /** Until when the file of this message waits for its session; null: it has none, or the session took it. */
  waitsUntil(msg: string): number | null {
    return this.h.sql.exec<{ expires: number }>("SELECT f.expires FROM mcp_links l JOIN files_in f ON f.id = l.id WHERE l.msg = ?", msg).toArray()[0]?.expires ?? null;
  }

  /** It did not work: nothing is stored, and the link waits again. */
  async back(hash: string): Promise<void> {
    const r = this.row(hash);
    if (!r || r.state !== "busy") return;
    await this.h.drop(r.id);
    this.h.sql.exec("UPDATE mcp_links SET state = 'open' WHERE hash = ?", hash);
  }

  /** The person takes a file of the session. (Some tries: a phone loses its connection.) */
  take(hash: string): { obj: string; size: number } {
    const r = this.row(hash);
    if (!r || r.dir !== "out" || r.tries >= MAX_TAKES) throw gone();
    this.h.sql.exec("UPDATE mcp_links SET tries = tries + 1 WHERE hash = ?", hash);
    return { obj: r.obj, size: r.size };
  }

  /** It arrived in the browser: the copy here goes at once. */
  async taken(hash: string): Promise<void> {
    if (this.row(hash)?.dir === "out") await this.end(hash);
  }

  private async end(hash: string): Promise<void> {
    const r = this.h.sql.exec<LinkRow>("SELECT * FROM mcp_links WHERE hash = ?", hash).toArray()[0];
    if (!r) return;
    this.h.sql.exec("DELETE FROM mcp_links WHERE hash = ?", hash);
    if (r.dir === "out") await this.h.free(r.obj, r.size);
    else if (r.state !== "used") {
      if (r.state === "busy") await this.h.drop(r.id);
      this.h.sql.exec("UPDATE mcp_msgs SET state = 'expired' WHERE id = ? AND state = 'upload'", r.msg);
    }
    await this.h.directory.del(hash);
  }

  /** The app is not connected any more: its links stop now, and the alarm deletes what they hold. */
  dropApp(app: string): void {
    this.h.sql.exec("UPDATE mcp_links SET until = 0 WHERE app = ?", app);
    this.h.sql.exec("UPDATE files_in SET expires = 0 WHERE from_code = ?", `mcp:${app}`);
  }

  async expire(): Promise<void> {
    for (const r of this.h.sql.exec<{ hash: string }>("SELECT hash FROM mcp_links WHERE until < ?", Date.now()).toArray()) await this.end(r.hash).catch(() => {});
  }

  nextEnd(): number | null {
    return this.h.sql.exec<{ t: number | null }>("SELECT MIN(until) AS t FROM mcp_links").one().t;
  }
}

