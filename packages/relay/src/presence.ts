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

export class Mailbox extends MailboxBase {

  protected override migrate(): void {
    super.migrate();
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS receipts (
        id TEXT PRIMARY KEY, from_code TEXT NOT NULL, from_session TEXT, session TEXT, state TEXT NOT NULL,
        accepted_at INTEGER, delivered_at INTEGER, started_at INTEGER, done_at INTEGER, failed_at INTEGER,
        sig_delivered TEXT, sig_started TEXT, sig_done TEXT, told TEXT, perm_told INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS shares (session TEXT PRIMARY KEY, codes TEXT NOT NULL, at INTEGER NOT NULL);
    `);
  }


  // ---------------------------------------------------------------- receipts

  /** A peer envelope from another code was stored: receipt "accepted". */
  protected override onStored(env: Envelope, _seq: number, session: string | null, fromSession: string | null): void {
    const me = this.keys();
    if (env.kind !== "peer" || !me || env.from === me.code) return;
    this.sql.exec(
      "INSERT OR IGNORE INTO receipts (id, from_code, from_session, session, state, accepted_at) VALUES (?, ?, ?, ?, 'accepted', ?)",
      env.id,
      env.from,
      fromSession,
      session,
      Date.now(),
    );
  }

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
  protected override onAcked(att: Attachment, seqs: number[], _frame: Record<string, unknown>): void {
    const rows = parts(seqs).flatMap((some) =>
      this.sql.exec<{ id: string }>(`SELECT id FROM envelopes WHERE session = ? AND from_code IS NOT NULL AND seq IN (${some.map(() => "?").join(",")})`, att.session, ...some).toArray(),
    );
    for (const { id } of rows) {
      this.sql.exec(
        "UPDATE receipts SET state = CASE WHEN state IN ('accepted','failed') THEN 'delivered' ELSE state END, delivered_at = COALESCE(delivered_at, ?), failed_at = NULL WHERE id = ?",
        Date.now(),
        id,
      );
    }
    if (rows.length) this.sql.exec("UPDATE sessions SET wip_next = COALESCE(wip_next, ?), wip_step = COALESCE(wip_step, 0) WHERE name = ?", Date.now() + WIP_BACKOFF_MIN[0]! * 60_000, att.session);
  }

  protected override async onFrame(ws: WebSocket, att: Attachment, f: Record<string, unknown>): Promise<void> {
    if (f.t === "status" && typeof f.status === "string" && STATUSES.has(f.status)) {
      const since = typeof f.since === "number" && Math.abs(Date.now() - f.since) < 3600_000 ? f.since : Date.now();
      ws.serializeAttachment({ ...att, status: f.status, status_since: since });
      return;
    }
    if (f.t === "bye") {
      ws.serializeAttachment({ ...att, bye: true });
      return;
    }
  }

  /** Messages delivered to this session in the last hour (the relay cannot know whether they are done). */
  private inProgress(session: string): Array<{ id: string; from_code: string; from_session: string | null }> {
    return this.sql
      .exec<{ id: string; from_code: string; from_session: string | null }>(
        "SELECT id, from_code, from_session FROM receipts WHERE session = ? AND state = 'delivered' AND delivered_at > ?",
        session,
        Date.now() - RECENT_MS,
      )
      .toArray();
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

  /** The owner's helper says it at login and after each share or unshare: the whole list for one session, also an empty one. */
  private setShares(args: Record<string, unknown>, att: Attachment | null): { ok: true } {
    if (typeof args.session !== "string" || !isSessionName(args.session)) throw new RelayError(400, "bad_request", "session must be a session name");
    const codes = args.codes;
    if (!Array.isArray(codes) || codes.length > this.limits.maxContacts || !codes.every((c) => isCode(c))) throw new RelayError(400, "bad_request", `codes must be a list of at most ${this.limits.maxContacts} codes`);
    const list = JSON.stringify([...new Set(codes as string[])].sort());
    // The same list again (every login says it): nothing is written.
    if (this.sql.exec<{ codes: string }>("SELECT codes FROM shares WHERE session = ?", args.session).toArray()[0]?.codes === list) return { ok: true };
    if (att) this.spend("ops", 1, this.limits.opsPerDay);
    this.sql.exec("INSERT INTO shares (session, codes, at) VALUES (?, ?, ?) ON CONFLICT(session) DO UPDATE SET codes = excluded.codes, at = excluded.at", args.session, list, Date.now());
    this.sql.exec("DELETE FROM shares WHERE session IN (SELECT session FROM shares ORDER BY at DESC LIMIT -1 OFFSET ?)", MAX_SHARE_LISTS);
    return { ok: true };
  }

  // ---------------------------------------------------------------- sessions come and go

  protected override async onSessionOnline(_ws: WebSocket, att: Attachment): Promise<void> {
    // Back online: no notice (the sender sees "delivered" in the message's timeline, from the
    // encrypted receipt). Messages told "closed" or "lost" may be told again if it happens again.
    this.sql.exec("UPDATE receipts SET told = NULL WHERE session = ? AND told IS NOT NULL", att.session);
  }

  protected override async onSessionClosed(att: Attachment, _code: number, stillLive: boolean): Promise<void> {
    if (stillLive) return;
    const state = att.bye ? "closed" : "lost";
    this.sql.exec("UPDATE sessions SET state = ?, since = ?, wip_next = NULL, wip_step = NULL WHERE name = ?", state, Date.now(), att.session);
    // Recently delivered messages count too: the relay cannot see whether they were done (that is
    // in the encrypted receipts); the sender's helper keeps quiet about the ones that were.
    await this.tellSenders(att.session, state, true);
  }

  /**
   * Notify only senders with queued or possibly unfinished messages to this session, with their
   * message ids. The sender's helper knows from the encrypted receipts which ones were done; only
   * an unfinished one starts a turn on the sender's side.
   */
  private async tellSenders(session: string, state: "closed" | "lost", withDelivered: boolean): Promise<void> {
    if (this.invisible()) return;
    const pending = `(state IN ('accepted','failed')${withDelivered ? " OR (state = 'delivered' AND delivered_at > ?)" : ""})`;
    const args = withDelivered ? [Date.now() - RECENT_MS] : [];
    const shares = this.sharesOf(session);
    const rows = this.sql
      .exec<{ id: string; from_code: string; from_session: string | null }>(
        `SELECT id, from_code, from_session FROM receipts WHERE session = ? AND ${pending} AND (told IS NULL OR told != ?) ORDER BY accepted_at`,
        session,
        ...args,
        state,
      )
      .toArray()
      // Not shared with that person any more: they do not learn when the session closes.
      .filter((r) => r.from_code === this.keys()?.code || shares === null || shares.includes(r.from_code));
    if (!rows.length) return;
    this.sql.exec(`UPDATE receipts SET told = ? WHERE session = ? AND ${pending}`, state, session, ...args);
    const groups = new Map<string, { from_code: string; from_session: string | null; ids: string[] }>();
    for (const r of rows) {
      const k = `${r.from_code}|${r.from_session ?? ""}`;
      const g = groups.get(k) ?? { from_code: r.from_code, from_session: r.from_session, ids: [] };
      g.ids.push(r.id);
      groups.set(k, g);
    }
    for (const g of groups.values()) {
      const text =
        state === "closed"
          ? `Session ${session} was closed; your messages wait in its mailbox until it opens again.`
          : `Session ${session} appears offline; your messages wait in its mailbox until it comes back.`;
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
      if (fromCode === me.code) await this.notify(event, text, payload, fromSession);
      else await this.env.MAILBOX.getByName(fromCode).senderNotice(event, text, payload, fromSession);
    } catch (e) {
      // The sender may be on another relay: its timeline then shows only what the receipts told it.
      console.warn("sender notice failed", (e as Error).message);
    }
  }

  /** RPC from a recipient's Mailbox on this relay. */
  async senderNotice(event: string, text: string, data: Record<string, string | number>, session: string | null): Promise<void> {
    this.req();
    if (!isCode(data.code)) return;
    await this.notify(event, text, data, session && isSessionName(session) ? session : null);
  }

  // ---------------------------------------------------------------- deadlines

  protected override nextExtraDeadline(): number | null {
    const times: number[] = [];
    const ack = this.sql.exec<{ t: number | null }>("SELECT MIN(pushed_at) AS t FROM envelopes WHERE pushed_at IS NOT NULL").one().t;
    if (ack !== null) times.push(ack + ACK_CHECK_MS);
    const wip = this.sql.exec<{ t: number | null }>("SELECT MIN(wip_next) AS t FROM sessions WHERE wip_next IS NOT NULL").one().t;
    if (wip !== null) times.push(wip);
    return times.length ? Math.min(...times) : null;
  }

  protected override purgeExpired(): void {
    super.purgeExpired();
    // A session that the relay forgot (30 days without a login): its share list goes too. The helper says it again at a login.
    this.sql.exec("DELETE FROM shares WHERE at < ? AND session NOT IN (SELECT name FROM sessions)", Date.now() - 30 * 24 * 3600_000);
    this.sql.exec("DELETE FROM receipts WHERE accepted_at < ?", Date.now() - this.limits.envelopeTtlMs);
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
      this.sql.exec("UPDATE receipts SET state = 'failed', failed_at = ? WHERE id = ?", Date.now(), r.id);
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
        // Queued messages stay queued; their receipts say "failed" until the session comes back.
        const ids = parts(g.seqs).flatMap((some) => this.sql.exec<{ id: string }>(`SELECT id FROM envelopes WHERE seq IN (${some.map(() => "?").join(",")})`, ...some).toArray());
        for (const { id } of ids) this.sql.exec("UPDATE receipts SET state = 'failed', failed_at = ? WHERE id = ? AND state = 'accepted'", now, id);
        await this.markLost(ws, g.att);
      }),
    );

    // 2. Work in progress: backoff probes.
    const due = this.sql.exec<{ name: string; wip_step: number | null }>("SELECT name, wip_step FROM sessions WHERE wip_next IS NOT NULL AND wip_next <= ?", now + 200).toArray();
    for (const d of due) {
      const socks = this.sockets().filter((s) => s.a.session === d.name);
      // Nothing delivered lately, nobody connected, or every instance is idle: no work to watch.
      if (!this.inProgress(d.name).length || !socks.length || socks.every((s) => (s.ws.deserializeAttachment() as Attachment | null)?.status === "idle")) {
        this.sql.exec("UPDATE sessions SET wip_next = NULL, wip_step = NULL WHERE name = ?", d.name);
        continue;
      }
      const results = await Promise.all(socks.map(async (s) => ({ s, ok: await this.probe(s.ws, PROBE_TIMEOUT_MS) })));
      const dead = results.filter((r) => !r.ok);
      for (const r of dead) await this.markLost(r.s.ws, r.s.a);
      if (dead.length < results.length) {
        const step = Math.min((d.wip_step ?? 0) + 1, WIP_BACKOFF_MIN.length - 1);
        this.sql.exec("UPDATE sessions SET wip_step = ?, wip_next = ? WHERE name = ?", step, Date.now() + WIP_BACKOFF_MIN[step]! * 60_000, d.name);
      }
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
        return this.env.MAILBOX.getByName(args.code).statusFor(me.code, session);
      }
      case "set_shares":
        return this.setShares(args, att);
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
