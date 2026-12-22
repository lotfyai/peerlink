// Presence, receipts and on-demand liveness, on top of MailboxBase.
//
// Nothing runs on a schedule. The relay checks whether a session is alive
// only when it matters to someone:
//   - 10 s after a push that was not acked (one probe, 5 s timeout),
//   - while a message is being worked on (probes at 2, 4, 8, 16, then every
//     30 minutes),
//   - when a contact asks with get_status about a session that is shared with them (3 s timeout).
// One alarm per Mailbox; its time is computed from the data (pending pushes,
// work in progress, waiting-for-permission). No pending work -> no alarm.
import { CLOSE, isCode, isSessionName, type Envelope } from "@peerlink/protocol";
import { MailboxBase, parts, type Attachment } from "./mailbox.ts";
import { again } from "./shards.ts";
import { RelayError } from "./util.ts";

const ACK_CHECK_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;
const STATUS_PROBE_MS = 3_000;
/** Status questions one contact can ask about this person's sessions per minute (each one checks a live socket). */
const STATUS_PER_MINUTE = 30;
/** Delivered messages count as possibly in progress for this long (for lost and closed notices). */
const RECENT_MS = 3600_000;
/** Share lists kept for one person: more sessions than anybody has; the oldest go first. */
const MAX_SHARE_LISTS = 500;
/** Messages of the last hour that a connection remembers (its place for such data is small). */
const MAX_GOT = 12;
/** Work-in-progress probes: 2, 4, 8, 16 minutes, then every 30 minutes. */
const WIP_BACKOFF_MIN = [2, 4, 8, 16, 30];

/**
 * Transport facts per peer envelope, kept in the recipient's Mailbox: accepted (stored), delivered
 * (the helper acked it), failed (its delivery check failed). What the session did with the message
 * travels in end-to-end encrypted receipts that this relay cannot read.
 */
export type TransportState = "accepted" | "delivered" | "failed";

export interface StatusEntry {
  session: string;
  target: string;
  status: "busy" | "idle" | "waiting_permission" | "closed" | "lost" | "unknown";
  since: number | null;
}

const STATUSES = new Set(["busy", "idle", "waiting_permission"]);
/** A session's name (and row) sealed for one person: base64 of a nonce and a short sealed text. */
const MAX_SEALED_NAME = 400;
const SEALED = /^[A-Za-z0-9+/]{56,}={0,2}$/;
/** Sessions of one person in another person's list. */
const MAX_SHARED_OF_ONE = 50;

export class Mailbox extends MailboxBase {

  protected override migrate(): void {
    super.migrate();
    // (Before, each message had a row in "receipts". A waiting message is a row in "envelopes"; what a session has is in its connection.)
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS shares (session TEXT PRIMARY KEY, codes TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
      DROP TABLE IF EXISTS receipts;
      -- What other people share with this person: a copy of the entry in the owner's "shares", so that this person's helper
      -- learns it at its login with no notice that waits. name: the session's name, sealed by the owner's helper for this
      -- one person (the server cannot open it).
      CREATE TABLE IF NOT EXISTS shared_to_me (code TEXT NOT NULL, session TEXT NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (code, session)) WITHOUT ROWID;
    `);
    // (names: for each code of the list, the session's name sealed for that person. Mailboxes from before have no such column.)
    if (!this.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('shares')").toArray().some((c) => c.name === "names")) this.sql.exec("ALTER TABLE shares ADD COLUMN names TEXT");
  }

  // ---------------------------------------------------------------- receipts

  /** Envelopes pushed again on reconnect start a new 10 s delivery check. */
  protected override afterPush(seqs: number[], at: number): void {
    if (!seqs.length) return;
    for (const some of parts(seqs)) this.sql.exec(`UPDATE envelopes SET pushed_at = ? WHERE seq IN (${some.map(() => "?").join(",")})`, at, ...some);
  }

  /**
   * The helper acked the envelope (transport: it reached that machine). Receipts about what the
   * session did with it (delivered, queued, started, done) go end to end, encrypted, from helper to
   * helper; this relay sees only that they exist. While a session is busy with delivered messages,
   * backoff probes watch it, so a machine that stops is noticed.
   */
  protected override onAcked(ws: WebSocket, att: Attachment, seqs: number[]): void {
    const rows = parts(seqs).flatMap((some) =>
      this.sql.exec<{ id: string; from_code: string; from_session: string | null }>(`SELECT id, from_code, from_session FROM envelopes WHERE session = ? AND from_code IS NOT NULL AND seq IN (${some.map(() => "?").join(",")})`, att.session, ...some).toArray(),
    );
    this.has(ws, rows.map((r) => ({ id: r.id, from: r.from_code, session: r.from_session })));
  }

  /** No confirmation of a message: ask the helper; one that does not answer is "lost" (a computer that sleeps, a stopped process). */
  protected override onUnconfirmed(ws: WebSocket, a: Attachment): void {
    this.ctx.waitUntil(
      (async () => {
        if (await this.probe(ws, PROBE_TIMEOUT_MS)) return;
        await this.markLost(ws, (ws.deserializeAttachment() as Attachment | null) ?? a);
      })().catch((e) => console.warn("probe failed", (e as Error).message)),
    );
  }

  protected override onTaken(ws: WebSocket, env: Envelope, fromSession: string | null): void {
    if (env.kind === "peer") this.has(ws, [{ id: env.id, from: env.from, session: fromSession }]);
  }

  /** This session has these messages now. Kept in its connection (Cloudflare keeps that while this object sleeps), for one hour. */
  private has(ws: WebSocket, list: Array<{ id: string; from: string; session: string | null }>): void {
    const a = ws.deserializeAttachment() as Attachment | null;
    const others = list.filter((x) => x.from !== this.keys()?.code);
    if (!others.length || a?.state !== "ok") return;
    const now = Date.now();
    const got = [...(a.got ?? []).filter((x) => x.at > now - RECENT_MS), ...others.map((x) => ({ ...x, at: now }))].slice(-MAX_GOT);
    ws.serializeAttachment({ ...a, got, check: a.check ?? { at: now + WIP_BACKOFF_MIN[0]! * 60_000, step: 0 } });
    this.scheduleAlarm().catch((e) => console.error("alarm", e));
  }

  protected override async onFrame(ws: WebSocket, att: Attachment, f: Record<string, unknown>): Promise<void> {
    if (f.t === "status" && typeof f.status === "string" && STATUSES.has(f.status)) {
      const since = typeof f.since === "number" && Math.abs(Date.now() - f.since) < 3600_000 ? f.since : Date.now();
      const a = (ws.deserializeAttachment() as Attachment | null) ?? att;
      // The turn is over: nobody has to look if this session is still there.
      const over = f.status === "idle" && a.check !== undefined;
      ws.serializeAttachment({ ...a, status: f.status, status_since: since, ...(over ? { check: undefined } : {}) });
      if (over) await this.scheduleAlarm();
      return;
    }
    if (f.t === "bye") {
      ws.serializeAttachment({ ...((ws.deserializeAttachment() as Attachment | null) ?? att), bye: true });
      return;
    }
  }

  /** Shared with the sender: they see if it is open. Every other session: not. (No list from an older peerlink: as before.) */
  protected override hiddenFrom(from: string, session: string | null): boolean {
    if (super.hiddenFrom(from, session) || this.invisible()) return true;
    return this.sharesOf(session!.split("~")[0]!)?.includes(from) === false;
  }

  /** Invisible: senders learn nothing about this mailbox's sessions (no closed, lost or back). */
  private invisible(): boolean {
    return this.getMeta("share_status") === "off";
  }

  // ---------------------------------------------------------------- who may see a session

  /** The codes a session is shared with now, or null: its helper never said (an older peerlink). */
  private sharesOf(session: string): string[] | null {
    const r = this.sql.exec<{ codes: string }>("SELECT codes FROM shares WHERE session = ?", session).toArray()[0];
    return r ? (JSON.parse(r.codes) as string[]) : null;
  }

  /**
   * The owner's helper says it at login and after each share or unshare: the whole list for one session, also an empty one.
   * `names`: for each code the session's name (and the row), sealed for that one person. Each person whose entry changed
   * is told through the server, with no notice between the two helpers: the entry goes to that person's mailbox, which
   * gives it to an open helper at once and to a closed one at its next login.
   */
  private async setShares(args: Record<string, unknown>, att: Attachment | null): Promise<{ ok: true; chat?: { unknown: string[]; full: string[]; taken: string[] } }> {
    if (typeof args.session !== "string" || !isSessionName(args.session)) throw new RelayError(400, "bad_request", "session must be a session name");
    const codes = args.codes;
    if (!Array.isArray(codes) || codes.length > this.limits.maxContacts || !codes.every((c) => isCode(c))) throw new RelayError(400, "bad_request", `codes must be a list of at most ${this.limits.maxContacts} codes`);
    const now = [...new Set(codes as string[])].sort();
    const list = JSON.stringify(now);
    const old = this.sql.exec<{ codes: string; names: string | null }>("SELECT codes, names FROM shares WHERE session = ?", args.session).toArray()[0];
    const had = old ? (JSON.parse(old.codes) as string[]) : [];
    const hadNames = (old?.names ? JSON.parse(old.names) : {}) as Record<string, string>;
    const given = args.names && typeof args.names === "object" ? (args.names as Record<string, unknown>) : {};
    const names: Record<string, string> = {};
    for (const c of now) {
      const n = given[c];
      if (typeof n === "string" && n.length <= MAX_SEALED_NAME && SEALED.test(n)) names[c] = n;
      // (A helper that says no names, an older one, changes none.)
      else if (args.names === undefined && hadNames[c] !== undefined) names[c] = hadNames[c]!;
    }
    const all = JSON.stringify(names);
    // The chat apps of this session come in the same request (chat-apps.ts). A helper from before says none, and changes none.
    const chat = args.apps === undefined ? undefined : await this.chatShares(args.session, args.apps);
    if (chat && att) this.hasChatFile(att.instance);
    // The same list again (every login says it): nothing is written, and nobody is told.
    if (old?.codes === list && (old.names ?? "{}") === all) return { ok: true, ...(chat ? { chat } : {}) };
    if (att) this.spend("ops", 1, this.limits.opsPerDay);
    this.sql.exec("INSERT INTO shares (session, codes, at, names) VALUES (?, ?, ?, ?) ON CONFLICT(session) DO UPDATE SET codes = excluded.codes, at = excluded.at, names = excluded.names", args.session, list, Date.now(), all);
    this.sql.exec("DELETE FROM shares WHERE session IN (SELECT session FROM shares ORDER BY at DESC LIMIT -1 OFFSET ?)", MAX_SHARE_LISTS);
    // Who must hear it: a person who is new on the list or whose sealed name changed, and one who left a list that named them.
    const me = this.requireKeys();
    const tell: Array<[string, string | null]> = [
      ...now.filter((c) => names[c] !== undefined && names[c] !== hadNames[c]).map((c): [string, string] => [c, names[c]!]),
      ...had.filter((c) => !now.includes(c) && hadNames[c] !== undefined).map((c): [string, null] => [c, null]),
    ];
    await Promise.all(
      tell.filter(([c]) => c !== me.code).map(([c, name]) => again(async () => this.env.MAILBOX.getByName(c).sharedChanged(me.code, args.session as string, name)).catch((e) => console.warn("share entry not passed on", (e as Error).message))),
    );
    return { ok: true, ...(chat ? { chat } : {}) };
  }

  /** This helper says chat apps with its lists: it can take the sign-in of one (chat-apps.ts takerOf). */
  private hasChatFile(instance: string): void {
    for (const x of this.sockets()) if (x.a.instance === instance && x.a.chat !== 1) x.ws.serializeAttachment({ ...x.a, chat: 1 });
  }

  /** RPC from the mailbox of a person who shares a session with this one (or stops): keep the entry, and tell the open helpers. */
  async sharedChanged(from: string, session: string, name: string | null): Promise<void> {
    this.req();
    if (!this.keys() || !isCode(from) || !isSessionName(session)) return;
    // Somebody this person blocked, or who is no contact: nothing, and no word about it.
    if (this.contactState(from) !== "allowed") return;
    if (name !== null && (name.length > MAX_SEALED_NAME || !SEALED.test(name))) return;
    this.keepShared(from, session, name);
  }

  private keepShared(from: string, session: string, name: string | null): void {
    const had = this.sql.exec<{ name: string }>("SELECT name FROM shared_to_me WHERE code = ? AND session = ?", from, session).toArray()[0];
    if ((had?.name ?? null) === name) return;
    if (name === null) this.sql.exec("DELETE FROM shared_to_me WHERE code = ? AND session = ?", from, session);
    else {
      this.sql.exec("INSERT INTO shared_to_me (code, session, name, at) VALUES (?, ?, ?, ?) ON CONFLICT(code, session) DO UPDATE SET name = excluded.name, at = excluded.at", from, session, name, Date.now());
      // One person can fill only its own part: the oldest entries of that person go.
      this.sql.exec("DELETE FROM shared_to_me WHERE code = ? AND session IN (SELECT session FROM shared_to_me WHERE code = ? ORDER BY at DESC LIMIT -1 OFFSET ?)", from, from, MAX_SHARED_OF_ONE);
    }
    const frame = JSON.stringify({ t: "shared", rev: this.nextSharedRev(), code: from, session, name });
    for (const s of this.sockets()) {
      try {
        s.ws.send(frame);
      } catch {
        /* closed under us: its next login sees the new number */
      }
    }
  }

  /** The list changed: a helper that knows an older number asks for the whole list (the number is in the login's answer). */
  private nextSharedRev(): number {
    const rev = Number(this.getMeta("shared_rev") ?? 0) + 1;
    this.setMeta("shared_rev", String(rev));
    return rev;
  }

  /** RPC from the mailbox of a person who just allowed this one: what this person shares with them now. */
  async sharesFor(requester: string): Promise<Array<{ session: string; name: string }>> {
    this.req();
    if (!this.keys() || !isCode(requester) || this.contactState(requester) !== "allowed") return [];
    const out: Array<{ session: string; name: string }> = [];
    for (const r of this.sql.exec<{ session: string; codes: string; names: string | null }>("SELECT session, codes, names FROM shares")) {
      const name = ((r.names ? JSON.parse(r.names) : {}) as Record<string, string>)[requester];
      if (name !== undefined && (JSON.parse(r.codes) as string[]).includes(requester)) out.push({ session: r.session, name });
    }
    return out;
  }

  /** This person allowed `code` now: the sessions that `code` shared before that moment come in. */
  protected override async onAllowed(code: string): Promise<void> {
    const list = await again(async () => this.env.MAILBOX.getByName(code).sharesFor(this.requireKeys().code)).catch(() => []);
    for (const x of list.slice(0, MAX_SHARED_OF_ONE)) if (isSessionName(x.session) && typeof x.name === "string" && x.name.length <= MAX_SEALED_NAME && SEALED.test(x.name)) this.keepShared(code, x.session, x.name);
  }

  /** This person blocked `code`, or removed it: nothing of it stays in the list. */
  protected override onContactGone(code: string): void {
    if (!this.sql.exec("SELECT 1 FROM shared_to_me WHERE code = ? LIMIT 1", code).toArray().length) return;
    this.sql.exec("DELETE FROM shared_to_me WHERE code = ?", code);
    this.nextSharedRev();
  }

  /** This person leaves peerlink: everybody who had a session of theirs in their list loses it. */
  protected override async onLeaving(): Promise<void> {
    const me = this.requireKeys();
    const told = new Set<string>();
    for (const r of this.sql.exec<{ session: string; names: string | null }>("SELECT session, names FROM shares").toArray())
      for (const c of Object.keys((r.names ? JSON.parse(r.names) : {}) as Record<string, string>)) {
        if (told.size >= 500) return;
        told.add(`${c} ${r.session}`);
        await this.env.MAILBOX.getByName(c).sharedChanged(me.code, r.session, null).catch(() => {});
      }
  }

  // ---------------------------------------------------------------- sessions come and go

  protected override async onSessionClosed(att: Attachment, _code: number, stillLive: boolean): Promise<void> {
    if (stillLive) return;
    const state = att.bye ? "closed" : "lost";
    this.sql.exec("UPDATE sessions SET state = ?, since = ?, last_seen = ? WHERE name = ?", state, Date.now(), Date.now(), att.session);
    // Recently delivered messages count too: the relay cannot see whether they were done (that is
    // in the encrypted receipts); the sender's helper keeps quiet about the ones that were.
    await this.tellSenders(att.session, state, (att.got ?? []).filter((x) => x.at > Date.now() - RECENT_MS));
  }

  /**
   * Notify only senders with queued or possibly unfinished messages to this session, with their
   * message ids. The sender's helper knows from the encrypted receipts which ones were done; only
   * an unfinished one starts a turn on the sender's side.
   */
  private async tellSenders(session: string, state: "closed" | "lost", got: NonNullable<Attachment["got"]>): Promise<void> {
    if (this.invisible()) return;
    const shares = this.sharesOf(session);
    const rows = [
      ...got.map((x) => ({ id: x.id, from_code: x.from, from_session: x.session })),
      ...this.sql.exec<{ id: string; from_code: string; from_session: string | null }>("SELECT id, from_code, from_session FROM envelopes WHERE session = ? AND from_code IS NOT NULL ORDER BY seq", session),
    ]
      // Not shared with that person any more: they do not learn when the session closes.
      .filter((r) => r.from_code === this.keys()?.code || shares === null || shares.includes(r.from_code));
    if (!rows.length) return;
    const groups = new Map<string, { from_code: string; from_session: string | null; ids: string[] }>();
    for (const r of rows) {
      const k = `${r.from_code}|${r.from_session ?? ""}`;
      const g = groups.get(k) ?? { from_code: r.from_code, from_session: r.from_session, ids: [] };
      g.ids.push(r.id);
      groups.set(k, g);
    }
    for (const g of groups.values()) {
      // (Nothing waits at this server: these are the messages that the session got and did not finish, as far as the server saw.)
      const text = state === "closed" ? `Session ${session} was closed.` : `Session ${session} appears offline.`;
      await this.notifySender(g.from_code, g.from_session, state === "closed" ? "peer_closed" : "peer_lost", text, { session, pending: g.ids.length, ids: g.ids.slice(-50).join(",") });
    }
  }

  /** Close a dead socket as "lost" (the close handler tells the senders). */
  private async markLost(ws: WebSocket, att: Attachment): Promise<void> {
    try {
      ws.close(CLOSE.LOST, "no answer to probe");
    } catch {
      /* already closed */
    }
    await this.sessionGone(ws, att, CLOSE.LOST);
  }

  /** Session notices told per sender and session in the last 10 minutes. */
  private noticeCount = new Map<string, { since: number; n: number }>();

  /** Put a notice in the sender's own mailbox (same relay), for the sender's session. */
  private async notifySender(fromCode: string, fromSession: string | null, event: string, text: string, data: Record<string, string | number>): Promise<void> {
    // A recipient that reconnects again and again must not flood its senders with
    // lost/closed notices: at most 3 per sender and session in 10 minutes.
    if (event === "peer_lost" || event === "peer_closed") {
      const k = `${fromCode}|${fromSession ?? ""}|${String(data.session ?? "")}`;
      const now = Date.now();
      const c = this.noticeCount.get(k);
      const cur = c && now - c.since < 10 * 60_000 ? c : { since: now, n: 0 };
      if (cur.n >= 3) return;
      cur.n += 1;
      this.noticeCount.set(k, cur);
      if (this.noticeCount.size > 1000) this.noticeCount.clear();
    }
    const me = this.requireKeys();
    const payload = { ...data, code: me.code };
    try {
      if (fromCode === me.code) await this.senderNotice(event, text, payload, fromSession, true);
      else await this.env.MAILBOX.getByName(fromCode).senderNotice(event, text, payload, fromSession);
    } catch (e) {
      // The sender may be on another relay: its timeline then shows only what the receipts told it.
      console.warn("sender notice failed", (e as Error).message);
    }
  }

  /** RPC from a recipient's Mailbox on this relay. */
  async senderNotice(event: string, text: string, data: Record<string, string | number>, session: string | null, own = false): Promise<void> {
    if (!own) this.req();
    if (!isCode(data.code)) return;
    const to = session && isSessionName(session) ? session : null;
    // "That session closed" and "it appears offline" are true in this moment only: for the sending session if it is open,
    // and kept nowhere. (What the closed session did not read comes from its own helper, as a receipt.)
    // (Every notice for a sender is true only in this moment: nothing keeps it.)
    await this.tell(event, text, data, to);
  }

  // ---------------------------------------------------------------- deadlines

  protected override nextExtraDeadline(): number | null {
    const times: number[] = [];
    const ack = this.sql.exec<{ t: number | null }>("SELECT MIN(pushed_at) AS t FROM envelopes WHERE pushed_at IS NOT NULL").one().t;
    if (ack !== null) times.push(ack + ACK_CHECK_MS);
    for (const s of this.sockets()) if (s.a.check) times.push(s.a.check.at);
    return times.length ? Math.min(...times) : null;
  }

  protected override purgeExpired(): void {
    super.purgeExpired();
    // A session that the relay forgot (30 days without a login): its share list goes too. The helper says it again at a login.
    this.sql.exec("DELETE FROM shares WHERE at < ? AND session NOT IN (SELECT name FROM sessions)", Date.now() - 30 * 24 * 3600_000);
  }

  /** An undelivered peer envelope expires: its sender learns it. */
  protected override onExpire(cutoff: number): void {
    const rows = this.sql
      .exec<{ id: string; session: string | null; from_code: string | null; from_session: string | null }>(
        "SELECT id, session, from_code, from_session FROM envelopes WHERE ts < ? AND from_code IS NOT NULL",
        cutoff,
      )
      .toArray();
    for (const r of rows) {
      void this.notifySender(r.from_code!, r.from_session, "message_expired", `A message to session ${r.session ?? "(any)"} expired undelivered after 7 days.`, {
        session: r.session ?? "",
        msg_id: r.id,
      });
    }
  }

  protected override async onAlarm(): Promise<void> {
    const now = Date.now();
    const live = this.sockets();

    // 1. Pushed 10 s ago and not acked: is that helper still there?
    const late = this.sql
      .exec<{ seq: number; session: string | null; instance: string | null; from_code: string | null }>(
        "SELECT seq, session, instance, from_code FROM envelopes WHERE pushed_at IS NOT NULL AND pushed_at <= ?",
        now - ACK_CHECK_MS + 200,
      )
      .toArray();
    const groups = new Map<WebSocket, { att: Attachment; seqs: number[] }>();
    for (const r of late) {
      const sock = live.find((s) => s.a.session === r.session && (r.instance === null || s.a.instance === r.instance)) ?? live.find((s) => s.a.session === r.session);
      if (!sock) {
        this.sql.exec("UPDATE envelopes SET pushed_at = NULL WHERE seq = ?", r.seq);
        continue;
      }
      const g = groups.get(sock.ws) ?? { att: sock.a, seqs: [] };
      g.seqs.push(r.seq);
      groups.set(sock.ws, g);
    }
    await Promise.all(
      [...groups].map(async ([ws, g]) => {
        const alive = await this.probe(ws, PROBE_TIMEOUT_MS);
        for (const some of parts(g.seqs)) this.sql.exec(`UPDATE envelopes SET pushed_at = NULL WHERE seq IN (${some.map(() => "?").join(",")})`, ...some);
        // (More of a long waiting list, also when this helper never confirms a part of it.)
        const a = ws.deserializeAttachment() as Attachment | null;
        if (alive && a?.state === "ok" && a.pushed !== undefined) this.pushPending(ws, a);
        if (alive) return;
        // Queued messages stay queued.
        await this.markLost(ws, (ws.deserializeAttachment() as Attachment | null) ?? g.att);
      }),
    );

    // 2. Work in progress: backoff probes.
    for (const { ws, a } of this.sockets()) {
      if (!a.check || a.check.at > now + 200) continue;
      const still = (a.got ?? []).some((x) => x.at > now - RECENT_MS);
      // Nothing came lately, or the session does nothing: no work to watch.
      if (!still || a.status === "idle") {
        ws.serializeAttachment({ ...a, check: undefined });
        continue;
      }
      if (!(await this.probe(ws, PROBE_TIMEOUT_MS))) {
        await this.markLost(ws, (ws.deserializeAttachment() as Attachment | null) ?? a);
        continue;
      }
      const step = Math.min(a.check.step + 1, WIP_BACKOFF_MIN.length - 1);
      const b = ws.deserializeAttachment() as Attachment | null;
      if (b?.state === "ok" && b.check) ws.serializeAttachment({ ...b, check: { at: Date.now() + WIP_BACKOFF_MIN[step]! * 60_000, step } });
    }
  }

  // ---------------------------------------------------------------- ops

  protected override async moreOp(op: string, args: Record<string, unknown>, att: Attachment | null): Promise<unknown> {
    const me = this.requireKeys();
    switch (op) {
      case "get_status": {
        if (!isCode(args.code)) throw new RelayError(400, "bad_request", "code must be a code");
        const session = typeof args.session === "string" && isSessionName(args.session) ? args.session : null;
        if (args.code === me.code) return this.statusFor(me.code, session);
        return this.other(args.code).statusFor(me.code, session);
      }
      case "set_shares":
        return this.setShares(args, att);
      case "shared_list":
        return {
          rev: Number(this.getMeta("shared_rev") ?? 0),
          list: this.sql.exec<{ code: string; session: string; name: string }>("SELECT code, session, name FROM shared_to_me ORDER BY at").toArray(),
        };
      case "set_status_sharing": {
        // "invisible" (= "off"): nobody sees status, sessions or last-seen times; sending and receiving still work.
        const mode = args.mode === "off" || args.mode === "invisible" ? "off" : args.mode === "contacts" ? "contacts" : null;
        if (!mode) throw new RelayError(400, "bad_request", 'mode must be "contacts" or "invisible"');
        if ((this.getMeta("share_status") ?? "contacts") !== mode) this.setMeta("share_status", mode);
        return { share_status: mode === "off" ? "invisible" : "contacts" };
      }
      default:
        throw new RelayError(400, "bad_request", `unknown op ${op}`);
    }
  }

  private statusAsks = new Map<string, { minute: number; n: number }>();

  /**
   * Live status: probe the requested sessions now (3 s). Another person gets an answer only about a session
   * that is shared with them at this moment: to be a contact, to know its id, or to have got a message from it is
   * not enough. Every other question has the same answer, "unknown" (also with sharing "off"). A session that
   * does not answer in time is shown as "lost" but stays connected: a contact's question must not close
   * a busy session. (The delivery check closes a dead one.)
   */
  async statusFor(requester: string, session: string | null): Promise<{ sessions: StatusEntry[] }> {
    this.req();
    const me = this.requireKeys();
    const allowed = requester === me.code || this.contactState(requester) === "allowed";
    const share = this.getMeta("share_status") ?? "contacts";
    const shared = requester === me.code || (session !== null && (this.sharesOf(session)?.includes(requester) ?? false));
    if (!allowed || !shared || (share === "off" && requester !== me.code)) {
      return { sessions: [{ session: session ?? "*", target: session ?? "*", status: "unknown", since: null }] };
    }
    if (requester !== me.code) {
      const minute = Math.floor(Date.now() / 60_000);
      const asks = this.statusAsks.get(requester);
      const n = asks?.minute === minute ? asks.n + 1 : 1;
      if (this.statusAsks.size > 1000) this.statusAsks.clear();
      this.statusAsks.set(requester, { minute, n });
      if (n > STATUS_PER_MINUTE) throw new RelayError(429, "rate_limited", `you can ask for this person's status at most ${STATUS_PER_MINUTE} times a minute`);
    }
    const live = this.sockets().filter((s) => session === null || s.a.session === session);
    const byName = new Map<string, number>();
    for (const s of this.sockets()) byName.set(s.a.session, (byName.get(s.a.session) ?? 0) + 1);
    const probed = await Promise.all(live.map(async (s) => ({ s, ok: await this.probe(s.ws, STATUS_PROBE_MS) })));
    const out: StatusEntry[] = [];
    for (const { s, ok } of probed) {
      const target = (byName.get(s.a.session) ?? 0) > 1 ? `${s.a.session}~${s.a.instance}` : s.a.session;
      if (ok) {
        // Read the attachment again: a status frame may have arrived during the probe.
        const a = (s.ws.deserializeAttachment() as Attachment | null) ?? s.a;
        out.push({ session: s.a.session, target, status: (a.status as StatusEntry["status"]) ?? "idle", since: a.status_since ?? a.at });
      } else {
        out.push({ session: s.a.session, target, status: "lost", since: Date.now() });
      }
    }
    const liveNames = new Set(out.map((o) => o.session));
    const rows = this.sql
      .exec<{ name: string; state: string | null; since: number | null }>("SELECT name, state, since FROM sessions ORDER BY last_seen DESC LIMIT 20")
      .toArray()
      .filter((r) => !liveNames.has(r.name) && (session === null || r.name === session));
    for (const r of rows) {
      const st = r.state === "closed" || r.state === "lost" ? r.state : "lost";
      out.push({ session: r.name, target: r.name, status: st, since: r.since });
    }
    if (session !== null && out.length === 0) out.push({ session, target: session, status: "unknown", since: null });
    return { sessions: out };
  }


}
