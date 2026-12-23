// The background service of peerlink (WAKE): ONE small process for the whole computer.
//
// For each session that a helper handed over (wake-store.ts) it holds one connection, at the session's second address
// (its "wake id": only senders with a strong row know it). A message that comes there stays in this process's memory
// only. The service checks that the sender has a strong row that was handed over, starts the agent with no window in the
// same conversation (wake.ts), and the helper of that run takes the message from here. Nothing of a message is written
// to a file by this process, and the service never makes a grant by itself.
//
// Limits, for the computer's memory and for nothing else: one run at a time for a session, at most 2 runs at one time on
// the computer (an agent program is some hundred MB). There is no limit on the number of starts.
// A run ends when it made no progress for 15 minutes; a run that makes progress has one far limit, 6 hours.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, promises as fs, readdirSync, readFileSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { checkBinding, fromB64, fromUtf8, originOf, randomInstanceId, toB64, ulid, utf8, type DropReason, type Envelope, type PeerMsgPlain, type ReceiptPlain, type ReceiptState } from "@peerlink/protocol";
import { boxBeforeNm, boxDecryptAfterNm, boxEncryptAfterNm } from "@peerlink/protocol/sodium";
import { isGrantRow } from "./access.ts";
import { testNumber, homeFile, pidAlive } from "./fsutil.ts";
import type { Identity } from "./identity.ts";
import { loadState, sessionState, type Contact } from "./store.ts";
import { CAN_WAKE, canWake, codexSkipsGitCheck, failWords, newSigns, readOutput, startRun, wakeCommand, type RunHandle, type RunSigns, type WakeCommand } from "./wake.ts";
import { addRunLine, clearMark, clearServiceInfo, isHeld, loadWake, markEnded, newServiceSocket, runDir, sameProof, serviceProof, soonHeld, takeEnded, writeMark, writeServiceInfo, type HeldGrant, type RunEnd, type WakeFile, type WakeRecord } from "./wake-store.ts";

/** The connection of one wake id, as the service needs it (relay-client.ts gives the real one). */
export interface WakeConn {
  on(event: "envelope", fn: (seq: number, env: Envelope) => void): unknown;
  /** Every other frame of the server (a chat app's question: `{ t: "chat", ... }`). */
  on(event: "frame", fn: (f: Record<string, unknown>) => void): unknown;
  on(event: "state", fn: (state: string) => void): unknown;
  sendFrame(f: Record<string, unknown>): boolean;
  start(): void;
  ack(seqs: number[]): void;
  request(op: string, args: Record<string, unknown>, ms?: number): Promise<unknown>;
  stop(code?: number, reason?: string): Promise<void>;
  readonly state: string;
}

/**
 * The memory goal of the background service, in MB (resident), with the most sessions that it holds. Measured on
 * 2026-12-18 (macOS, Node.js 22): Node.js alone 38 MB; the service 71 MB with 4 sessions connected. The helper of a window
 * is 105 MB right after its start and 155 MB when it has worked: Node.js 38, the MCP library 31, the connection library with
 * Node.js's own network modules 25, libsodium 14, the rest is peerlink's own program (3.3 MB of text) and its checks. The
 * service has no MCP server and no command line (0.8 MB of text).
 * test/wake-memory.test.ts fails above this number.
 */
export const SERVICE_MEMORY_GOAL_MB = 90;

export const LIMITS = {
  /** A run that wrote nothing and called no tool for this long is ended. */
  noProgressMs: testNumber("PEERLINK_WAKE_QUIET_MS", 15 * 60_000),
  /** The far limit of a run that makes progress. */
  farMs: testNumber("PEERLINK_WAKE_FAR_MS", 6 * 3_600_000),
  /** Runs at one time on this computer: an agent program is some hundred MB, and a laptop has 8 or 16 GB. */
  atOnce: 2,
  /** Sessions that the service holds at one time (the server allows 50 connections for one account). */
  held: 4,
  /** Messages that wait for one session. More: the sender hears "full". */
  waiting: 20,
  /** The loop limits of a window, counted here too: messages of one contact for one session. */
  perHour: testNumber("PEERLINK_BUDGET_HOUR", 20),
  perDay: testNumber("PEERLINK_BUDGET_DAY", 100),
  /** A run whose helper never asked for the message: peerlink did not load in it. */
  takeMs: testNumber("PEERLINK_WAKE_TAKE_MS", 120_000),
  /** How often a run's limits are looked at. */
  tickMs: 5000,
  /** An ended program is gone after 5 s at the latest (wake.ts kill). One that nobody can end does not hold the session longer. */
  goneMs: 6000,
};

export interface Deps {
  identity: Identity;
  contacts(): Promise<Contact[]>;
  connect(wakeId: string): WakeConn;
  /** Send an envelope to a contact at another server than this account's own. */
  post(relay: string, env: Envelope): Promise<void>;
  startRun: typeof startRun;
  /**
   * A chat app's message to a closed session (DESIGN-phone-wake.md): the ONE check of chat-desk.ts (checkChatMessage: the
   * account's keys, the app in chat.json, this computer's list and tag, the proof, 10 minutes), with `grant` for the
   * record's strong row. Throws the reason. Without it, no chat app opens a closed session.
   */
  checkChat?: (session: string, env: Envelope, grant: (app: { id: string; key: string }, at: number) => boolean) => Promise<{ app: { id: string; name: string }; at: number }>;
  /** The mark of a chat app's key as the rows code writes it in a grant (chat-share.ts chatKeyMark). */
  chatKeyMark?: (app: { id: string; key: string }) => string;
  /** The processes below a run's agent now (wake.ts processesBelow). Without it, only output and hooks count as progress. */
  below?: (pid: number) => Promise<Set<number>>;
  log(msg: string): void;
  now(): number;
  version: string;
  limits?: Partial<typeof LIMITS>;
}

interface Waiting {
  seq: number | null;
  env: Envelope;
  code: string;
  who: string;
  fromSession: string | null;
  at: number;
  /**
   * The helper of a run confirmed that it holds it ("Took"). Until then every Take gives it again: an answer that came too
   * late, or not at all, loses nothing.
   */
  taken?: true;
  /** How often a run ended before its helper confirmed it: it goes to a new run, at most two times. */
  tries?: number;
  /** The connection that its receipts go out on (the session's own, also in the moment when the session is dropped). */
  via: WakeConn;
  /** A chat app's message: the app, and when this service checked it (the run's desk counts its 10 minutes from then). */
  chat?: { app: string; checkedAt: number };
}

/** A chat app's message and its answers, in this process's memory only (never a file): until read, at most 24 hours. */
interface ChatMsg {
  endpoint: string;
  app: string;
  /** chat-desk.ts ChatMessageState. */
  state: string;
  /** Locked for the app by the run's desk (lockChatAnswer): this process cannot open them. */
  answers: string[];
  created: number;
  /** When the oldest answer that nobody read came. */
  at: number;
  read: boolean;
}

const CHAT_KEEP_MS = 24 * 3_600_000;
const CHAT_MAX = 300;
const CHAT_ANSWERS_MAX = 50;
const CHAT_ANSWER_CHARS = 200_000;

interface Run {
  id: string;
  rec: WakeRecord;
  since: number;
  handle: RunHandle | null;
  signs: RunSigns;
  /** The messages that this run was started for. */
  batch: Waiting[];
  lastProgress: number;
  ended?: RunEnd;
  /** The agent program is gone (its own end, or the end of `leave`): nothing of this run works any more. */
  gone?: true;
  /** The run's helper asked for the messages. */
  took: boolean;
  /** Its agent used peerlink's reply tool. */
  replied?: true;
  timer: NodeJS.Timeout;
  failed?: string;
  /** The processes below the agent when its helper took the message (its MCP servers and such): not a running command. */
  standing?: Set<number>;
  /** A look at the processes is under way. */
  looking?: true;
}

interface Held {
  rec: WakeRecord;
  conn: WakeConn;
  waiting: Waiting[];
  run: Run | null;
  /** A run that this service ended, while its agent program still ends: no window and no next run starts before it is gone. */
  leaving?: Run;
  /** The last chat_hold list that the server took on this connection. */
  holdSaid?: string;
}

/** The mark of a sender's keys, as access.ts makes it. */
export const keyMark = (c: { sign_pk: string; box_pk: string }): string => createHash("sha256").update(`${c.sign_pk}|${c.box_pk}`).digest("hex").slice(0, 16);

/** Is this grant good for this contact and this message? The same checks as access.ts grantOf, with no helper. */
export function grantHolds(g: HeldGrant | undefined, c: Contact, createdAt: number): boolean {
  if (!g || !isGrantRow(g.row)) return false;
  if (c.blocked || c.key_mismatch || c.key_confirm || c.verified === "unverified") return false;
  if (g.key !== keyMark(c)) return false;
  // A message from before the row was chosen asks first, so it cannot open a closed session (access.ts accessOfMessage).
  return createdAt > g.since;
}

/** Codex: its own background program has this conversation open (a helper of it lives and names the thread). */
export function codexHasConversation(conv: string): boolean {
  let names: string[] = [];
  try {
    names = readdirSync(runDir()).filter((f) => /^h-\d+\.json$/.test(f));
  } catch {
    return false;
  }
  for (const f of names) {
    try {
      const r = JSON.parse(readFileSync(path.join(runDir(), f), "utf8")) as { pid?: number; helper?: number; thread?: string };
      if (r.thread === conv && pidAlive(Number(r.helper ?? r.pid))) return true;
    } catch {
      /* half written */
    }
  }
  return false;
}

/** Did a helper of this session take this message id already (state.json, the list of seen ids)? Only read here. */
async function seenHere(endpoint: string, id: string): Promise<boolean> {
  try {
    return Boolean(sessionState(await loadState(), endpoint).seen[id]);
  } catch {
    return false;
  }
}

export class WakeService {
  private held = new Map<string, Held>();
  private server: net.Server | null = null;
  private budgets = new Map<string, number[]>();
  private readonly lim: typeof LIMITS;
  private stopping = false;
  private fileStamp = "";
  private watch: NodeJS.Timeout | null = null;
  private shared = new Map<string, { box_pk: string; key: Uint8Array }>();
  readonly startedAt: number;
  /** Sessions that could not be held: more than the limit. Their names, for the status. */
  private over: string[] = [];
  /** Held sessions that gave their connection back to a window (W-09), until then. */
  private yielded = new Map<string, number>();
  /** Chat apps' messages and answers of held sessions, by message id (memory only). */
  private chat = new Map<string, ChatMsg>();
  private chatWaiters = new Map<string, Set<() => void>>();
  onStopped: () => void = () => {};

  constructor(private d: Deps) {
    this.lim = { ...LIMITS, ...(d.limits ?? {}) };
    this.startedAt = d.now();
  }

  // ------------------------------------------------------------------ start and stop

  /** This start's secret (wake-store.ts ServiceInfo.key) and the folder made for the socket, if any. */
  private key = randomBytes(32).toString("hex");
  private sockDir: string | null = null;

  async start(): Promise<void> {
    const sock = await newServiceSocket();
    if (process.platform !== "win32" && path.dirname(sock) !== runDir()) this.sockDir = path.dirname(sock);
    if (process.platform !== "win32") await fs.rm(sock, { force: true }).catch(() => {});
    this.server = net.createServer((c) => this.onSocket(c));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(sock, () => resolve());
    });
    if (process.platform !== "win32") await fs.chmod(sock, 0o600).catch(() => {});
    await writeServiceInfo({ pid: process.pid, sock, started_at: this.startedAt, version: this.d.version, key: this.key });
    await this.sync();
    // A helper or a terminal that could not reach the socket still changed the file: looked at every 2 seconds (one stat).
    this.watch = setInterval(() => void this.syncIfChanged().catch((e) => this.d.log(`sync: ${(e as Error).message}`)), 2000);
  }

  /** End every run (their senders hear it), every connection, and the socket. */
  async stop(why: RunEnd = "service_stopped"): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.watch) clearInterval(this.watch);
    for (const h of this.held.values()) {
      if (h.run) this.endRun(h, why);
      if (h.leaving) this.left(h, h.leaving);
      for (const w of h.waiting) void this.receipt(w, "dropped", { why: "closed" });
      h.waiting = [];
    }
    // The receipts go out through these connections: a moment for them.
    await new Promise((r) => setTimeout(r, 300));
    await Promise.all([...this.held.values()].map((h) => h.conn.stop(1000, "bye").catch(() => {})));
    this.held.clear();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    if (this.sockDir) await fs.rm(this.sockDir, { recursive: true, force: true }).catch(() => {});
    clearServiceInfo();
    this.onStopped();
  }

  private endedWaits(): boolean {
    try {
      return readdirSync(runDir()).some((f) => f.startsWith("wake-ended-"));
    } catch {
      return false;
    }
  }

  private stamp(): string {
    try {
      const s = statSync(homeFile("wake.json"));
      return `${s.mtimeMs}:${s.size}`;
    } catch {
      return "none";
    }
  }

  /** A window ended in the normal way and its helper still lives for a moment: looked at again until it is gone. */
  private soon = false;

  private async syncIfChanged(): Promise<void> {
    if (this.stopping || (!this.soon && this.stamp() === this.fileStamp && !this.endedWaits())) return;
    await this.sync();
  }

  /** Read wake.json again: hold what a helper handed over, drop what is no longer there. */
  async sync(): Promise<void> {
    if (this.stopping) return;
    let f: WakeFile;
    try {
      // (The word of an agent's end hook that came while no service ran.)
      await takeEnded();
      this.fileStamp = this.stamp();
      f = await loadWake();
    } catch (e) {
      this.d.log(`wake.json cannot be read: ${(e as Error).message}`);
      return;
    }
    if (f.off) {
      // The person turned the background work off: this process has nothing to do.
      void this.stop();
      return;
    }
    this.soon = Object.values(f.sessions).some((r) => soonHeld(r));
    const want = Object.values(f.sessions)
      .filter((r) => isHeld(r) && canWake(r.agent))
      .sort((a, b) => (b.held ?? 0) - (a.held ?? 0));
    // (A session that gave its connection back to a window waits 10 minutes, then the service tries again.)
    const now = this.d.now();
    for (const [id, until] of this.yielded) if (until <= now) this.yielded.delete(id);
    const free = want.filter((r) => !this.yielded.has(r.endpoint));
    this.over = [...free.slice(this.lim.held), ...want.filter((r) => this.yielded.has(r.endpoint))].map((r) => r.name);
    const keep = new Map(free.slice(0, this.lim.held).map((r) => [r.endpoint, r]));
    for (const [id, h] of this.held) {
      const r = keep.get(id);
      // Gone (unshare, block, remove, a new conversation, the window is open again), or it has another address now.
      if (!r || r.wake !== h.rec.wake || r.conv !== h.rec.conv) {
        this.drop(h, r ? "moved" : "gone");
        this.held.delete(id);
      } else {
        h.rec = r;
        this.sayHold(h);
      }
    }
    for (const [id, r] of keep) {
      if (this.held.has(id)) continue;
      const conn = this.d.connect(r.wake);
      const h: Held = { rec: r, conn, waiting: [], run: null };
      conn.on("envelope", (seq, env) => void this.onEnvelope(h, seq, env).catch((e) => this.d.log(`a message could not be handled: ${(e as Error).message}`)));
      conn.on("frame", (f) => void this.onFrame(h, f).catch((e) => this.d.log(`a chat app's question: ${(e as Error).message}`)));
      // (After each login the server knows nothing of the last one: the list goes again.)
      conn.on("state", (s) => void (s === "online" && (delete h.holdSaid, this.sayHold(h))));
      conn.start();
      this.held.set(id, h);
      this.sayHold(h);
    }
  }

  private drop(h: Held, why: "gone" | "moved"): void {
    // A run for a session that was taken away ends now: unshare, block and remove work at once, as in a window.
    if (h.run) this.endRun(h, "stopped");
    // (The chat apps hear "closed" from now on; the answers of this session are not given any more.)
    h.conn.sendFrame({ t: "chat_hold", sessions: [] });
    for (const [id, m] of this.chat) if (m.endpoint === h.rec.endpoint) this.chat.delete(id);
    for (const w of h.waiting) void this.receipt(w, "dropped", { why: "closed" });
    h.waiting = [];
    void new Promise((r) => setTimeout(r, why === "gone" ? 300 : 0)).then(() => h.conn.stop(1000, "bye").catch(() => {}));
  }

  // ------------------------------------------------------------------ a message arrives

  private sharedKey(c: Contact, sk: Uint8Array): Uint8Array {
    const mine = sk === this.d.identity.boxSk;
    const hit = this.shared.get(c.code);
    if (mine && hit && hit.box_pk === c.box_pk) return hit.key;
    const key = boxBeforeNm(fromB64(c.box_pk), sk);
    if (mine) this.shared.set(c.code, { box_pk: c.box_pk, key });
    return key;
  }

  /** Open a message with this account's keys. null: not from a contact, not readable, or not what its cover says. */
  private async open(env: Envelope): Promise<{ c: Contact; plain: PeerMsgPlain } | null> {
    const id = this.d.identity;
    if (env.kind !== "peer" || env.from === id.code || typeof env.nonce !== "string") return null;
    const c = (await this.d.contacts()).find((x) => x.code === env.from);
    if (!c || c.blocked) return null;
    const ct = fromB64(env.ciphertext);
    const nonce = fromB64(env.nonce);
    let pt: Uint8Array | null = null;
    for (const kp of id.boxKeyPairs) pt ??= boxDecryptAfterNm(ct, nonce, this.sharedKey(c, kp.sk));
    if (!pt) return null;
    let plain: PeerMsgPlain;
    try {
      plain = JSON.parse(fromUtf8(pt)) as PeerMsgPlain;
    } catch {
      return null;
    }
    if (!id.relay || checkBinding(env, plain, originOf(id.relay), this.d.now()) !== null) return null;
    if (plain.t !== "msg" || plain.to !== id.code) return null;
    return { c, plain };
  }

  private overBudget(key: string): boolean {
    const now = this.d.now();
    const times = (this.budgets.get(key) ?? []).filter((t) => t > now - 24 * 3_600_000);
    const hour = times.filter((t) => t > now - 3_600_000).length;
    if (hour >= this.lim.perHour || times.length >= this.lim.perDay) {
      this.budgets.set(key, times);
      return true;
    }
    times.push(now);
    this.budgets.set(key, times);
    return false;
  }

  /**
   * A message at a session's second address, or one that the helper of a run passed on (`later`). The answer says whether the
   * service took it.
   */
  async onEnvelope(h: Held, seq: number | null, env: Envelope, later = false): Promise<boolean> {
    if (env?.kind === "mcp") return this.onChat(h, seq, env);
    // Everything else that the server sends to every connection of the account (notices, receipts for other sessions) is
    // not this process's: it is not confirmed, so the server keeps it for the person's own sessions.
    if (this.stopping || env?.kind !== "peer" || (env.session !== h.rec.wake && !(later && env.session === h.rec.endpoint))) return false;
    if (h.waiting.some((w) => w.env.id === env.id) || h.run?.batch.some((w) => w.env.id === env.id)) {
      if (seq !== null) h.conn.ack([seq]);
      return true;
    }
    // One message id is taken one time on this computer: a window of the session that took it already (its helper's list of
    // seen ids, state.json; nothing of a message, only its id) means it is not taken again here, so a retry of the sender
    // (the same id, after "not known") never gives a second run. (A run's helper writes the id there when it takes it.)
    if (await seenHere(h.rec.endpoint, env.id)) {
      if (seq !== null) h.conn.ack([seq]);
      return true;
    }
    const o = await this.open(env);
    if (!o) {
      // Not readable here, or not from a contact: confirmed (so the server keeps nothing), and said to nobody.
      if (seq !== null && !later) h.conn.ack([seq]);
      return false;
    }
    const w: Waiting = { seq, env, code: o.c.code, who: o.c.name, fromSession: typeof o.plain.from_session === "string" ? o.plain.from_session : null, at: this.d.now(), via: h.conn };
    if (!grantHolds(h.rec.grants[o.c.code], o.c, o.plain.created_at)) {
      // A message of the run's own session from a sender with no strong row: the helper handles it, as in a window.
      if (later) return false;
      if (seq !== null) h.conn.ack([seq]);
      void this.receipt(w, "dropped", { why: "closed" });
      return false;
    }
    if (seq !== null) h.conn.ack([seq]);
    if (h.waiting.length >= this.lim.waiting || this.overBudget(`${o.c.code}|${h.rec.endpoint}`)) {
      void this.receipt(w, "dropped", { why: "full" });
      return true;
    }
    h.waiting.push(w);
    // It waits behind a run, or behind the two runs that the computer does at one time: the sender hears "waiting".
    if (h.run || this.running() >= this.lim.atOnce) void this.receipt(w, "queued", { pos: h.waiting.length });
    this.next();
    return true;
  }

  // ------------------------------------------------------------------ chat apps (DESIGN-phone-wake.md)

  /** The chat apps that have a strong row in this held session, and its word for them; the server keeps it in memory. */
  private sayHold(h: Held): void {
    const apps = Object.keys(h.rec.grants).filter((c) => c.startsWith("mcp:")).map((c) => c.slice(4));
    const answersWait = [...this.chat.values()].some((m) => m.endpoint === h.rec.endpoint && m.answers.length > 0 && !m.read);
    const word = h.run ? (h.run.took ? "works" : "opening") : answersWait ? "done" : "opens";
    const said = JSON.stringify(apps.length ? [{ session: h.rec.endpoint, apps, word }] : []);
    if (said === (h.holdSaid ?? "[]") || h.conn.state !== "online") return;
    if (h.conn.sendFrame({ t: "chat_hold", sessions: JSON.parse(said) as unknown[] })) h.holdSaid = said;
  }

  /** Has this chat app a strong row of the record, chosen before its message? */
  private chatGrant(h: Held, app: { id: string; key: string }, at: number): boolean {
    const g = h.rec.grants[`mcp:${app.id}`];
    return Boolean(g && isGrantRow(g.row) && at > g.since && (!this.d.chatKeyMark || g.key === this.d.chatKeyMark(app)));
  }

  /** A chat app's message, routed here by the server for an app that this connection named (chat_hold). */
  private async onChat(h: Held, seq: number | null, env: Envelope): Promise<boolean> {
    const done = (v: boolean): boolean => {
      // (Confirmed in every case: nothing waits at the server.)
      if (seq !== null) h.conn.ack([seq]);
      return v;
    };
    if (this.stopping || env.session !== h.rec.endpoint || typeof env.from !== "string" || !env.from.startsWith("mcp:")) return done(false);
    if (this.chat.has(env.id)) return done(true);
    let ok: { app: { id: string; name: string }; at: number } | null = null;
    try {
      if (!this.d.checkChat) throw new Error("this peerlink cannot check a chat app's message");
      ok = await this.d.checkChat(h.rec.endpoint, env, (app, at) => this.chatGrant(h, app, at));
    } catch (e) {
      this.d.log(`a chat app's message was refused: ${(e as Error).message}`);
    }
    if (!ok) return done(false);
    const now = this.d.now();
    this.tidyChat();
    this.chat.set(env.id, { endpoint: h.rec.endpoint, app: ok.app.id, state: "sent", answers: [], created: now, at: 0, read: false });
    if (h.waiting.length >= this.lim.waiting) {
      this.chatState(env.id, "full");
      return done(true);
    }
    h.waiting.push({ seq, env, code: `mcp:${ok.app.id}`, who: ok.app.name, fromSession: null, at: now, via: h.conn, chat: { app: ok.app.id, checkedAt: now } });
    done(true);
    this.next();
    this.sayHold(h);
    return true;
  }

  private chatState(id: string, state: string): void {
    const m = this.chat.get(id);
    if (!m || m.state === "done" || m.state === "full") return;
    m.state = state;
    this.chatNewsFor(id);
  }

  private chatNewsFor(id: string): void {
    for (const f of this.chatWaiters.get(id) ?? []) f();
    this.chatWaiters.delete(id);
  }

  /** Wait until this message has news, at most `ms`. */
  private chatNews(id: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const set = this.chatWaiters.get(id) ?? new Set<() => void>();
      const t = setTimeout(() => (set.delete(go), resolve()), ms);
      const go = (): void => (clearTimeout(t), resolve());
      set.add(go);
      this.chatWaiters.set(id, set);
    });
  }

  /** At most 24 hours and 300 messages: the oldest read ones go first. */
  private tidyChat(): void {
    const now = this.d.now();
    for (const [id, m] of this.chat) if (now - m.created > CHAT_KEEP_MS) this.chat.delete(id);
    const over = this.chat.size - CHAT_MAX;
    if (over > 0) for (const [id] of [...this.chat].sort((a, b) => Number(b[1].read) - Number(a[1].read) || a[1].created - b[1].created).slice(0, over)) this.chat.delete(id);
  }

  /** The run's helper copied an answer (or a new state) of a chat app's message: kept here, so the app gets it after the run. */
  private chatCopy(h: Held, m: Record<string, unknown>): boolean {
    const id = typeof m.id === "string" ? m.id : "";
    const app = typeof m.app === "string" ? m.app : "";
    if (!id || !app || !Object.hasOwn(h.rec.grants, `mcp:${app}`)) return false;
    this.tidyChat();
    const now = this.d.now();
    // (A message that the session writes first, or that the run got from the window before: it is new here.)
    const c = this.chat.get(id) ?? { endpoint: h.rec.endpoint, app, state: "done", answers: [], created: now, at: 0, read: false };
    if (c.endpoint !== h.rec.endpoint || c.app !== app) return false;
    const answers = Array.isArray(m.answers) ? m.answers.filter((a): a is string => typeof a === "string" && a.length <= CHAT_ANSWER_CHARS).slice(0, CHAT_ANSWERS_MAX) : null;
    if (answers && answers.length > c.answers.length) {
      if (c.read || !c.at) c.at = now;
      c.answers = answers;
      c.read = false;
    }
    if (typeof m.state === "string" && /^(?:sent|working|waiting|held|done|full)$/.test(m.state)) c.state = m.state;
    this.chat.set(id, c);
    this.chatNewsFor(id);
    this.sayHold(h);
    return true;
  }

  /** A chat app asks, through the server, on this held session's connection (HANDOFF-chat.md 13.2). */
  private async onFrame(h: Held, f: Record<string, unknown>): Promise<void> {
    if (f.t !== "chat" || typeof f.n !== "string") return;
    const ok = (data: Record<string, unknown>): void => void h.conn.sendFrame({ t: "chat_ok", n: f.n, ...data });
    const app = typeof f.app === "string" ? f.app : "";
    const mine = (m: ChatMsg | undefined): m is ChatMsg => Boolean(m && m.endpoint === h.rec.endpoint && m.app === app && Object.hasOwn(h.rec.grants, `mcp:${app}`));
    this.tidyChat();
    switch (f.do) {
      case "get": {
        const id = typeof f.id === "string" ? f.id : "";
        if (!mine(this.chat.get(id))) return ok({ found: false });
        const wait = Math.max(0, Math.min(Number(f.wait) || 0, 60_000));
        const m0 = this.chat.get(id)!;
        if (wait > 0 && !m0.answers.length && (m0.state === "sent" || m0.state === "working" || m0.state === "waiting")) await this.chatNews(id, wait);
        const m = this.chat.get(id);
        if (!mine(m)) return ok({ found: false });
        if (m.answers.length) m.read = true;
        ok({ found: true, id, state: m.state, answers: m.answers });
        this.sayHold(h);
        return;
      }
      case "peek": {
        const all = [...this.chat].filter(([, m]) => mine(m) && m.answers.length > 0);
        const next = all.filter(([, m]) => !m.read).sort((a, b) => a[1].at - b[1].at)[0];
        if (next) return ok({ id: next[0], at: next[1].at });
        const last = all.sort((a, b) => b[1].at - a[1].at)[0];
        return ok(last ? { last: { id: last[0], at: last[1].at } } : {});
      }
      case "has":
        return ok({ found: mine(this.chat.get(typeof f.id === "string" ? f.id : "")) });
      default:
        // (No file goes to or comes from a closed session.)
        return ok({ found: false });
    }
  }

  private running(): number {
    let n = 0;
    for (const h of this.held.values()) if (h.run) n++;
    return n;
  }

  // ------------------------------------------------------------------ a run

  /** Start what can start now: the session that waits longest first. */
  private next(): void {
    if (this.stopping) return;
    const ready = [...this.held.values()].filter((h) => !h.run && !h.leaving && h.waiting.length).sort((a, b) => a.waiting[0]!.at - b.waiting[0]!.at);
    for (const h of ready) {
      if (this.running() >= this.lim.atOnce) return;
      this.begin(h);
    }
  }

  private begin(h: Held): void {
    const rec = h.rec;
    const batch = h.waiting.splice(0, 10);
    const now = this.d.now();
    const run: Run = { id: randomBytes(12).toString("hex"), rec, since: now, handle: null, signs: newSigns(now), batch, lastProgress: now, took: false, timer: setInterval(() => this.look(h), this.lim.tickMs) };
    run.timer.unref();
    h.run = run;
    let cmd: WakeCommand;
    try {
      const launcher = rec.agent === "opencode" && rec.app ? (process.platform === "win32" ? [process.execPath, path.join(rec.app, "dist", "cli.js"), "opencode"] : rec.env?.PEERLINK_LAUNCHER ? [rec.env.PEERLINK_LAUNCHER, "opencode"] : undefined) : undefined;
      cmd = wakeCommand(rec.agent, rec.conv, { bin: rec.bin ?? { "claude-code": "claude", codex: "codex", opencode: "opencode", antigravity: "agy" }[rec.agent], codexHasIt: rec.agent === "codex" && codexHasConversation(rec.conv), codexTrusted: rec.agent === "codex" && codexSkipsGitCheck(rec.env?.CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), rec.dir), ...(launcher ? { launcher } : {}) });
      if (!existsSync(rec.dir)) throw new Error("the folder of the session is gone");
    } catch (e) {
      run.failed = /folder/.test((e as Error).message) ? "the folder of the session is gone" : (CAN_WAKE[rec.agent]?.why ?? "this agent cannot open a closed session");
      this.endRun(h, "not_started");
      return;
    }
    this.sayHold(h);
    const mark = { run: run.id, service: process.pid, endpoint: rec.endpoint, conv: rec.conv, dir: rec.dir, agent: rec.agent, for: batch[0]!.who, since: now };
    // (A mark that is written after the run's program is gone, is removed again.)
    const marked = (): void => void (run.gone && clearMark(rec.conv));
    const written = writeMark({ ...mark, agent_pid: null }).then(marked, () => {});
    // The helper of the run finds its run by this variable, or (Codex's own background program) by asking with its session.
    const { PEERLINK_LAUNCHER: _l, ...own } = rec.env ?? {};
    // (PEERLINK_WAKE_CONV: the helper knows its conversation from its first moment, also in an agent that says it late.)
    const env = { ...process.env, ...own, PEERLINK_WAKE_RUN: run.id, PEERLINK_WAKE_CONV: rec.conv };
    run.handle = this.d.startRun(cmd, {
      cwd: rec.dir,
      env,
      loginShell: process.env.PEERLINK_SERVICE_SHELL === "1" ? process.env.SHELL || "/bin/sh" : null,
      onOut: (stream, chunk) => {
        readOutput(rec.agent, stream, chunk, run.signs, this.d.now());
        run.lastProgress = this.d.now();
      },
      onExit: (code, error) => {
        if (run.ended) return this.left(h, run);
        run.gone = true;
        const noTurn = Boolean(error) || (code !== 0 && !run.took);
        if (noTurn) run.failed = failWords(rec.agent, code, run.signs.tail, error);
        this.endRun(h, noTurn ? "not_started" : run.signs.steps.length || run.signs.unnamed ? "needs_yes" : "done");
      },
    });
    // (One after the other: on a slow disk the mark with no process could else be the one that stays.)
    const pid = run.handle.pid;
    if (pid) void written.then(() => (run.ended ? undefined : writeMark({ ...mark, agent_pid: pid }).then(marked)), () => {}).catch(() => {});
  }

  /** Every few seconds: is a run over its limits? */
  private look(h: Held): void {
    const run = h.run;
    if (!run || run.ended) return;
    const now = this.d.now();
    if (now - run.since > this.lim.farMs) return this.endRun(h, "far_limit");
    if (now - Math.max(run.lastProgress, run.signs.lastOutput) > this.lim.noProgressMs) {
      // Quiet. But a command of the agent that still runs (a 25-minute build) is progress: only the far limit ends that.
      if (run.looking) return;
      run.looking = true;
      void this.commandRuns(run).then((busy) => {
        delete run.looking;
        if (run.ended) return;
        if (busy) run.lastProgress = this.d.now();
        else this.endRun(h, "no_progress");
      });
      return;
    }
    // The agent runs, and no helper of peerlink asked for the message: peerlink is not loaded in that run.
    if (!run.took && now - run.since > this.lim.takeMs) {
      run.failed = "peerlink did not load in that run";
      this.endRun(h, "not_started");
    }
  }

  /** Does a command of the run's agent run now? A process below the agent that was not there when its helper took the message. */
  private async commandRuns(run: Run): Promise<boolean> {
    const pid = run.handle?.pid;
    if (!pid || !this.d.below || !run.standing) return false;
    const now = await this.d.below(pid).catch(() => null);
    return Boolean(now && [...now].some((p) => !run.standing!.has(p)));
  }

  /** The end of a run: the program ends, the senders hear how it ended, one line goes to the history, the next run starts. */
  private endRun(h: Held, end: RunEnd): void {
    const run = h.run;
    if (!run || run.ended) return;
    run.ended = end;
    clearInterval(run.timer);
    h.run = null;
    // "Stop work", a limit: the agent program gets the signal now and needs a moment to end (wake.ts: 5 s at most, then it is
    // ended hard). Its mark stays until then. A window of the same conversation that starts in that moment would find the
    // session in the hands of a living program, and get a new session that is shared with nobody.
    if (run.handle && !run.gone && !this.stopping) {
      h.leaving = run;
      setTimeout(() => this.left(h, run), this.lim.goneMs).unref();
      run.handle.kill();
    } else {
      run.gone = true;
      run.handle?.kill();
      clearMark(run.rec.conv);
    }
    const now = this.d.now();
    // A run that ended in the normal way and whose helper never took the message: nothing read it.
    if ((end === "done" || end === "needs_yes") && !run.took) {
      end = run.ended = "not_started";
      run.failed ??= "peerlink did not load in that run";
    }
    // The run's helper asked for its messages and never confirmed some of them (it died in between, or the answer of the
    // service came too late): they go back to the front of the queue for a new run, at most two times, and nothing is
    // said to their senders yet. (A run that the person stopped, or that a limit ended, ends them as before.)
    const again = run.took && (end === "done" || end === "needs_yes" || end === "not_started") ? run.batch.filter((w) => !w.taken && (w.tries ?? 0) < 2) : [];
    if (again.length) {
      for (const w of again) w.tries = (w.tries ?? 0) + 1;
      h.waiting.unshift(...again);
      run.batch = run.batch.filter((w) => !again.includes(w));
    }
    for (const w of run.batch) {
      // A chat app's message: no receipt (the app asks). Read by the run: "done" (its answers, if any, were copied here).
      if (w.chat) {
        if (run.took) this.chatState(w.env.id, "done");
        else this.chat.delete(w.env.id);
        continue;
      }
      if (end === "not_started") void this.receipt(w, "dropped", { why: "not_opened", note: run.failed ?? "the agent did not start" });
      else if (end === "no_progress") void this.receipt(w, "dropped", { why: "no_progress" });
      else if (end === "far_limit") void this.receipt(w, "dropped", { why: "far_limit" });
      else if (end === "stopped" || end === "service_stopped") void this.receipt(w, "dropped", { why: "stopped" });
      else if (end === "needs_yes") void this.receipt(w, "waiting_approval", run.signs.steps.length ? { note: run.signs.steps[0]! } : {});
    }
    void addRunLine({ who: run.batch[0]?.who ?? "?", session: run.rec.name, at: run.since, ms: now - run.since, end: end === "done" && run.replied ? "replied" : end }).catch((e) => this.d.log(`history: ${(e as Error).message}`));
    // The conversation is gone: nobody can open this session again. It is "closed" for everybody from now on.
    if (end === "not_started" && /conversation is gone|folder of the session is gone/.test(run.failed ?? "")) {
      for (const w of h.waiting) void this.receipt(w, "dropped", { why: "not_opened", note: run.failed! });
      h.waiting = [];
      this.held.delete(run.rec.endpoint);
      void new Promise((r) => setTimeout(r, 300)).then(() => h.conn.stop(1000, "bye").catch(() => {}));
    }
    if (!this.stopping) setTimeout(() => this.next(), 200).unref();
    this.sayHold(h);
  }

  /** The agent program of a run that this service ended is gone: windows and the next run can start. */
  private left(h: Held, run: Run): void {
    if (run.gone) return;
    run.gone = true;
    if (h.leaving === run) delete h.leaving;
    clearMark(run.rec.conv);
    this.next();
  }

  // ------------------------------------------------------------------ receipts (end to end, as a helper writes them)

  private async receipt(w: Waiting, state: ReceiptState, more: { why?: DropReason; note?: string; pos?: number } = {}): Promise<void> {
    try {
      const id = this.d.identity;
      const c = (await this.d.contacts()).find((x) => x.code === w.code);
      if (!c || !id.relay) return;
      const rid = ulid();
      const at = this.d.now();
      const plain: ReceiptPlain = {
        t: "receipt",
        id: rid,
        from: id.code,
        to: c.code,
        to_session: w.fromSession,
        created_at: at,
        hop: 0,
        relay_origin: originOf(c.relay),
        for: w.env.id,
        state,
        at,
        wake: true,
        ...(more.why ? { why: more.why } : {}),
        ...(more.note ? { note: more.note.slice(0, 160) } : {}),
        ...(typeof more.pos === "number" ? { pos: more.pos } : {}),
      };
      const { nonce, ciphertext } = boxEncryptAfterNm(utf8(JSON.stringify(plain)), this.sharedKey(c, id.boxSk));
      const env: Envelope = { v: 1, id: rid, kind: "receipt", from: id.code, to: c.code, session: w.fromSession, hop: 0, ts: at, nonce: toB64(nonce), ciphertext: toB64(ciphertext) };
      const conn = w.via.state === "online" ? w.via : ([...this.held.values()].find((h) => h.conn.state === "online")?.conn ?? w.via);
      if (originOf(c.relay) === originOf(id.relay) && conn) await conn.request("send", { env }, 8000);
      else await this.d.post(c.relay, env);
    } catch (e) {
      this.d.log(`a receipt was not sent: ${(e as Error).message}`);
    }
  }

  // ------------------------------------------------------------------ the local socket

  private onSocket(c: net.Socket): void {
    let buf = "";
    c.setEncoding("utf8");
    const t = setTimeout(() => c.destroy(), 5000);
    c.on("error", () => {});
    c.on("data", (d: string) => {
      buf += d;
      if (buf.length > 2 * 1024 * 1024) return void c.destroy();
      const i = buf.indexOf("\n");
      if (i < 0) return;
      clearTimeout(t);
      let msg: Record<string, unknown> = {};
      try {
        msg = JSON.parse(buf.slice(0, i)) as Record<string, unknown>;
      } catch {
        return void c.end("{}\n");
      }
      // Only a caller that read this start's key from this user's own folder (S4).
      const n = typeof msg.n === "string" && /^[0-9a-f]{32}$/.test(msg.n) ? msg.n : null;
      if (!n || !sameProof(msg.mac, serviceProof(this.key, "client", n))) {
        this.d.log("a caller without the key was refused");
        return void c.end("{}\n");
      }
      const { n: _n, mac: _m, ...question } = msg;
      void this.handle(question)
        .catch((e) => ({ error: (e as Error).message }))
        .then((r) => c.end(`${JSON.stringify({ ...(r ?? {}), proof: serviceProof(this.key, "service", n) })}\n`));
    });
  }

  /** One question of a helper or of the terminal. */
  async handle(m: Record<string, unknown>): Promise<Record<string, unknown>> {
    const endpoint = typeof m.endpoint === "string" ? m.endpoint : "";
    const h = this.held.get(endpoint);
    switch (m.event) {
      case "Ping":
        return { ok: true, pid: process.pid };
      case "Sync":
        await this.sync();
        return { ok: true, held: this.held.has(endpoint) };
      case "Ended": {
        // The agent's own word that a session ended in the normal way (its end hook, peerlink's launcher). The grants are
        // the helper's: this only marks that its window closed, and the session is held when that helper is gone.
        await takeEnded();
        const n = await markEnded({ ...(typeof m.conv === "string" ? { conv: m.conv } : {}), ...(typeof m.dir === "string" ? { dir: m.dir } : {}), ...(typeof m.agent === "string" ? { agent: m.agent } : {}), ...(Number.isInteger(m.agent_pid) ? { agentPid: m.agent_pid as number } : {}) });
        if (n) await this.sync();
        return { ok: true, marked: n };
      }
      case "Take": {
        // The helper of a run (it names the run, or its conversation) takes the messages that the run was started for,
        // and the grants that the window's helper handed over. Nobody else gets either.
        const run = h?.run;
        if (!h || !run || (m.run !== run.id && m.conv !== h.rec.conv)) return { run: null };
        // (`took`: peerlink did load in that run. The messages count as taken only when the helper confirms them: "Took".)
        const first = !run.took;
        run.took = true;
        run.lastProgress = this.d.now();
        // (What runs below the agent now is its standing part: a later process is a command of the work.)
        if (first && run.handle?.pid && this.d.below) void this.d.below(run.handle.pid).then((s) => void (run.standing = s), () => void (run.standing = new Set()));
        // The same messages and the same grants for every Take until the helper confirms: idempotent.
        const give = run.batch.filter((w) => !w.taken);
        if (first) this.sayHold(h);
        // (`checked`: a chat app's message that this service checked, and when. Only this local socket gives it.)
        const checked = Object.fromEntries(give.filter((w) => w.chat).map((w) => [w.env.id, w.chat!.checkedAt]));
        return { run: run.id, for: run.batch[0]?.who ?? "", since: run.since, first, address: h.rec.wake, grants: h.rec.grants, envelopes: give.map((w) => w.env), checked };
      }
      case "Took": {
        // The run's helper holds these messages now (it confirms before it gives them to the turn): no Take gives them again.
        const run = h?.run;
        if (!h || !run || m.run !== run.id || !Array.isArray(m.ids)) return { ok: false };
        const ids = new Set(m.ids.filter((x): x is string => typeof x === "string"));
        for (const w of run.batch) {
          if (!ids.has(w.env.id) || w.taken) continue;
          w.taken = true;
          if (w.chat) this.chatState(w.env.id, "working");
        }
        run.lastProgress = this.d.now();
        return { ok: true, run: run.id };
      }
      case "Later": {
        // A message that came to a run's helper through the session's own address: it waits here for the next run (also
        // when no run works now: then a run starts for it). The service checks it as any message: a sender with no
        // strong row is the helper's (as in a window).
        if (!h || !m.env || typeof m.env !== "object") return { mine: false };
        return { mine: await this.onEnvelope(h, null, m.env as Envelope, true) };
      }
      case "ChatAnswer":
        // The run's helper copies each answer of a chat app at once (its agent can end it any moment).
        return { ok: Boolean(h && this.chatCopy(h, m)) };
      case "Progress":
        if (h?.run) {
          h.run.lastProgress = this.d.now();
          if (m.replied === true) h.run.replied = true;
        }
        return { ok: true };
      case "Running": {
        // A window asks: does a run work in my conversation?
        const run = h?.run ?? [...this.held.values()].find((x) => x.run && x.rec.conv === m.conv)?.run;
        return run ? { run: run.id, for: run.batch[0]?.who ?? "", since: run.since } : { run: null };
      }
      case "StopWork": {
        const hit = h?.run ? h : [...this.held.values()].find((x) => x.run && (x.rec.conv === m.conv || m.all === true));
        if (!hit?.run) return { stopped: false };
        const who = hit.run.batch[0]?.who ?? "";
        const run = hit.run;
        this.endRun(hit, "stopped");
        // "Stopped" is said when it is true: the program is gone. (The hook that asks waits 4 s at most.)
        for (const end = Date.now() + 2500; !run.gone && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25));
        return { stopped: true, for: who };
      }
      case "Yield": {
        // A window could not connect: this account has the most connections that the server allows (50). The held session
        // that waits longest with no run and no message gives its connection back for 10 minutes: a window never fails
        // because of the background work. (Its strong senders read "not reachable" in that time.)
        const h = [...this.held.values()].filter((x) => !x.run && !x.waiting.length).sort((a, b) => (a.rec.held ?? 0) - (b.rec.held ?? 0))[0];
        if (!h) return { yielded: false };
        this.yielded.set(h.rec.endpoint, this.d.now() + 10 * 60_000);
        this.drop(h, "moved");
        this.held.delete(h.rec.endpoint);
        this.over = [...new Set([...this.over, h.rec.name])];
        this.d.log("a held session gave its connection back to a window");
        return { yielded: true, session: h.rec.name };
      }
      case "State":
        return this.state();
      case "Stop":
        setTimeout(() => void this.stop(), 10);
        return { ok: true };
      default:
        return {};
    }
  }

  /** For `peerlink service` and the status: names and numbers only, never an address and never a message. */
  state(): Record<string, unknown> {
    return {
      pid: process.pid,
      started_at: this.startedAt,
      version: this.d.version,
      rss_mb: Math.round(process.memoryUsage.rss() / (1024 * 1024)),
      sessions: [...this.held.values()].map((h) => ({ name: h.rec.name, endpoint: h.rec.endpoint, agent: h.rec.agent, online: h.conn.state === "online", waiting: h.waiting.length, for: Object.keys(h.rec.grants).length })),
      runs: [...this.held.values()].filter((h) => h.run).map((h) => ({ session: h.rec.name, for: h.run!.batch[0]?.who ?? "", since: h.run!.since })),
      chat_answers: [...this.chat.values()].filter((m) => m.answers.length && !m.read).length,
      over: this.over,
    };
  }
}

/** Tests: the limits as numbers. */
export const instanceId = randomInstanceId;
