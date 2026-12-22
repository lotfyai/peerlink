// Talk to a relay: plain HTTP for registration, keys and signed requests,
// and one outbound WebSocket for push delivery. The WebSocket is the only
// delivery path: the relay pushes envelopes down it. Nothing polls.
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { SETUP_LINE } from "./version.ts";

/** Find a nonce so that SHA-256("<challenge>:<nonce>") starts with `bits` zero bits (about 1 s at 21 bits). */
export function solvePow(challenge: string, bits: number): string {
  if (!bits) return "";
  for (let n = 0; ; n++) {
    const h = createHash("sha256").update(`${challenge}:${n}`).digest();
    let z = 0;
    for (const x of h) {
      if (x === 0) {
        z += 8;
        continue;
      }
      z += Math.clz32(x) - 24;
      break;
    }
    if (z >= bits) return String(n);
  }
}
import WebSocket from "ws";
import {
  CLIENT_PROTOCOL,
  CLOSE,
  HDR_CODE,
  HDR_PASS,
  HDR_SIG,
  HDR_TIME,
  originOf,
  registerMessage,
  requestMessage,
  toB64,
  usernameOf,
  wsAuthMessage,
  type Envelope,
} from "@peerlink/protocol";
import { sign } from "@peerlink/protocol/sodium";
import type { Identity } from "./identity.ts";
import { keepPass, passOf } from "./pass.ts";
import { relayText } from "./safety.ts";
import { TEST_BUILD } from "./test-build.ts";

/** About 1 s at 20 bits on a laptop; every extra bit doubles the time. */
export const MAX_POW_BITS = 24;

export class RelayCallError extends Error {
  public code: string;
  constructor(
    public status: number,
    code: string,
    message: string,
  ) {
    // The relay chooses the code and the message: both are cleaned before anything shows them.
    super(relayText(message));
    this.code = /^[a-z_]{1,40}$/.test(code) ? code : "error";
  }
}

const UA = "peerlink/0.1";

/**
 * Tests only (inside the test runner): the answers of these requests are lost on the way, one time each and in this order
 * ("create_hook,list_hooks"): the server did the work, and this helper hears "did not answer in time".
 */
const LOSE_ANSWERS = TEST_BUILD ? (process.env.PEERLINK_TEST_LOSE_ANSWERS ?? "").split(",").filter(Boolean) : [];
/** This code was deleted at the server (peerlink uninstall, here or on another computer with the same identity). */
export const ACCOUNT_DELETED =
  `this peerlink account was deleted (peerlink uninstall, on this computer or on another one with the same identity). A deleted account never comes back, also not from a backup. To use peerlink again with a new code, run in a terminal: peerlink uninstall --yes --local, then: ${SETUP_LINE}`;
/** A server that takes a request but never answers must not hang a command. */
const httpMs = (): number => (TEST_BUILD && Number(process.env.PEERLINK_TEST_HTTP_MS)) || 30_000;

/** A server that does not know a request is older than this peerlink: say who can fix it. */
const serverText = (host: string, message: string): string =>
  /^unknown op |^no such route$/.test(message) ? `the peerlink server (${host}) is older than this peerlink and does not know this request. The person who runs that server must update it.` : message;

/** An answer that is not from a peerlink relay (a limit page, a proxy, a login page), or a server error, in plain words. */
export function httpProblem(host: string, status: number): string {
  if (status === 429)
    return `the peerlink server (${host}) got too many requests from this network, or it reached its limit for today. Wait a minute and try again; a daily limit ends at midnight UTC.`;
  if (status >= 500) return `the peerlink server (${host}) has a problem right now (HTTP ${status}). Try again in a few minutes.`;
  return `a proxy, a firewall or a login page of this network answered instead of the peerlink server (${host}, HTTP ${status}). peerlink needs direct HTTPS and WebSocket access to it.`;
}

export class RelayHttp {
  readonly host: string;
  /** Scheme + host; part of every signed message. */
  readonly origin: string;
  constructor(
    readonly base: string,
    private id: Identity,
  ) {
    this.host = new URL(base).host;
    this.origin = originOf(base);
  }

  /** Tells the server that this code is registered (nothing for a server that gave no pass). */
  private pass(): Record<string, string> {
    const p = passOf(this.origin, this.id.code);
    return p ? { [HDR_PASS]: p, [HDR_CODE]: this.id.code } : {};
  }

  /** One HTTP request with a time limit; no answer and no connection are errors that name the cause. */
  private async http(path: string, init: RequestInit = {}): Promise<Response> {
    try {
      // (A server never sends us on to another address: a redirect could lead to http or to a private network. INV-S7)
      return await fetch(`${this.base}${path}`, { ...init, redirect: "error", signal: AbortSignal.timeout(httpMs()) });
    } catch (e) {
      throw this.noAnswer(e);
    }
  }

  private noAnswer(e: unknown): RelayCallError {
    return (e as Error)?.name === "TimeoutError"
      ? new RelayCallError(0, "timeout", `the peerlink server (${this.host}) did not answer in time (timed out). Try again in a moment.`)
      : new RelayCallError(0, "offline", `the peerlink server (${this.host}) cannot be reached. Check the internet connection, then try again (fetch failed).`);
  }

  private async parse(res: Response): Promise<Record<string, unknown>> {
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      throw this.noAnswer(e);
    }
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(text) as Record<string, unknown>;
      if (!j || typeof j !== "object") throw new Error("not an object");
    } catch {
      throw new RelayCallError(res.status, "http_error", httpProblem(this.host, res.status));
    }
    if (/request time too far|^the clock of this computer/.test(String(j.message ?? "")))
      throw new RelayCallError(res.status, "wrong_clock", "The clock of this computer is wrong, so the peerlink server refused the request. Set the date and time to automatic, then try again.");
    if (!res.ok || j.ok === false) throw new RelayCallError(res.status, String(j.error ?? "http_error"), serverText(this.host, String(j.message ?? `HTTP ${res.status} from ${this.host}`)));
    return j;
  }

  async getKeys(code: string): Promise<{ code: string; sign_pk: string; box_pk: string } | null> {
    const res = await this.http(`/keys/${code}`, { headers: { "user-agent": UA, ...this.pass() } });
    // (410: the person deleted their account; see hasLeft.)
    if (res.status === 404 || res.status === 410) return null;
    const j = await this.parse(res);
    return { code: String(j.code), sign_pk: String(j.sign_pk), box_pk: String(j.box_pk) };
  }

  /** Did the person of this code delete their account (peerlink uninstall)? (F-14; false when the server does not say.) */
  async hasLeft(code: string): Promise<boolean> {
    const res = await this.http(`/keys/${code}`, { headers: { "user-agent": UA, ...this.pass() } });
    await res.body?.cancel().catch(() => {});
    return res.status === 410;
  }

  /**
   * Register (idempotent). `contacts`: the people saved on this computer. A server that did not know this
   * code (a reset, or an account deleted elsewhere) has no contacts either, and would keep their messages
   * back as contact requests: it learns them again.
   */
  async register(contacts: Array<{ code: string; blocked?: boolean }> = []): Promise<{ created: boolean }> {
    const r = await this.signUp().catch((e: unknown) => {
      // The challenge is over (the work took too long, or many people signed up from this network), or the server knows this
      // code no more and wants the work of a new one: one new try.
      if (e instanceof RelayCallError && /unknown or expired challenge|proof of work/i.test(e.message)) return this.signUp(false);
      throw e;
    });
    if (r.created) for (const c of contacts) await this.op(c.blocked ? "block" : "allow", { code: c.code }).catch(() => {});
    return r;
  }

  /** Challenge, signature, done. */
  private async signUp(withPass = true): Promise<{ created: boolean }> {
    const r1 = await this.parse(
      await this.http("/register", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": UA, ...(withPass ? this.pass() : {}) },
        body: JSON.stringify(this.id.publicKeysB64),
      }),
    );
    if (r1.code !== this.id.code) {
      // After a key rotation the code no longer derives from the current keys; the relay already knows us.
      const known = await this.getKeys(this.id.code);
      if (known && known.sign_pk === this.id.publicKeysB64.sign_pk) return { created: false };
      throw new RelayCallError(409, "conflict", `the peerlink server (${this.host}) does not know this code with its present keys. A code works only on the servers that knew it before its keys were changed`);
    }
    const challenge = String(r1.challenge);
    // A relay sets the difficulty: refuse an amount of work that would hang this machine.
    const bits = Number(r1.pow ?? 0);
    if (!Number.isInteger(bits) || bits < 0 || bits > MAX_POW_BITS) throw new RelayCallError(400, "bad_pow", `the relay asks for too much proof of work (${String(r1.pow)} bits; the maximum is ${MAX_POW_BITS})`);
    const nonce = solvePow(challenge, bits);
    const sig = toB64(sign(registerMessage(this.origin, this.id.code, challenge), this.id.signSk));
    const r2 = await this.parse(
      await this.http("/register/verify", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": UA },
        // (A test of peerlink itself says so, in the test build only: the server counts it apart from people.)
        body: JSON.stringify({ code: this.id.code, challenge, sig, nonce, ...(TEST_BUILD && process.env.PEERLINK_TEST_ACCOUNT === "1" ? { test: true } : {}) }),
      }),
    );
    await keepPass(this.origin, this.id.code, r2.pass);
    return { created: Boolean(r2.created) };
  }

  /** Signed request: Ed25519 over method, host, path, time and body hash. */
  async signed(method: "GET" | "POST", path: string, body?: unknown): Promise<Record<string, unknown>> {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const ts = Date.now();
    const hash = createHash("sha256").update(raw).digest("hex");
    const sig = toB64(sign(requestMessage(method, this.origin, path, ts, hash), this.id.signSk));
    const res = await this.http(path, {
      method,
      headers: { "content-type": "application/json", "user-agent": UA, ...this.pass(), [HDR_CODE]: this.id.code, [HDR_TIME]: String(ts), [HDR_SIG]: sig },
      ...(method === "POST" ? { body: raw } : {}),
    });
    return this.parse(res);
  }

  async op(op: string, args: Record<string, unknown>): Promise<unknown> {
    return (await this.signed("POST", "/op", { op, args })).data;
  }

  async get(path: string): Promise<Record<string, unknown>> {
    return this.parse(await this.http(path, { headers: { accept: "application/json", "user-agent": UA } }));
  }

  async postSigned(path: string, body: unknown): Promise<Record<string, unknown>> {
    return this.signed("POST", path, body);
  }
}

/**
 * How long to wait before the next connection. About 1 s, 2 s, 4 s ... 30 s, and each wait is a random time from half of it to
 * one and a half: when the server restarts, all sessions of all people lose their connection at the same moment, and they must
 * not come back at the same moment, again and again.
 */
export const reconnectWait = (ms: number, random = Math.random()): number => Math.round(ms * (0.5 + random));

/** The day in a server's "again on 2026-12-25" (its month, or on a Free plan its day, is used up), as a time. */
export function limitEnd(text: string, now = Date.now()): number | null {
  const t = Date.parse(/again on (\d{4}-\d\d-\d\d)/.exec(text)?.[1] ?? "");
  // (A server cannot send a helper away for longer than a month.)
  return Number.isFinite(t) && t > now && t - now <= 32 * 86_400_000 ? t : null;
}
/** "It works again at 00:00 UTC (in 5 hours)." The end of a limit of the day: the relay's days are UTC days. */
export function untilUtcMidnight(now = Date.now()): string {
  const h = Math.max(1, Math.ceil((86_400_000 - (now % 86_400_000)) / 3_600_000));
  return `It works again at 00:00 UTC (in ${h} ${h === 1 ? "hour" : "hours"}).`;
}

/** One sentence for the person, always ours. */
export const limitSentence = (end: number): string =>
  `The peerlink server reached its limit. It works again on ${new Date(end).toLocaleString("en-GB", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" })}. Your own sessions on this computer still reach each other.`;

/**
 * How long a helper waits after the server said no (in ms, before the random part). The `n`-th no in a row: a helper that
 * nobody looks at must not ask every 30 seconds for ever, because each try costs the server more than a message.
 */
export const REFUSED_WAIT = {
  /** The login is wrong: two fast tries (a new sign-up follows the first), then 30 s, 1 min, 2 min ... 30 min. */
  login: (n: number): number => (n <= 2 ? 1000 * n : Math.min(30_000 * 2 ** (n - 3), 30 * 60_000)),
  /** Too many open sessions: 30 s, 1 min ... 5 min. */
  sessions: (n: number): number => Math.min(30_000 * 2 ** (n - 1), 5 * 60_000),
  /** The day of this code is used up. */
  day: 20 * 60_000,
  /** The month of the server is used up. (Its operator can give it more room at any time.) */
  month: 2 * 3600_000,
  /** A normal HTTP answer in place of a connection (429, 5xx). */
  http: 60_000,
};
/** A connection that held for this long was good: the next short break starts with a short wait again. */
const STEADY_MS = 60_000;

export type ConnState = "connecting" | "online" | "offline" | "stopped";

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export interface RelayConnectionEvents {
  /** `live`: the relay waits for the confirmation and then tells the sender that it arrived. */
  /** `request`: a message of somebody who is no contact (a contact request): the helper keeps it, the server does not. */
  envelope: [seq: number, env: Envelope, live?: boolean, request?: boolean];
  /** `shared_rev`: the number of the server's list "what other people share with me" (absent: a server before 0.3.0, which has none). */
  ready: [info: { online: string[]; requests: number; share_status: "contacts" | "invisible" | null; username: string | null | undefined; shared_rev?: number }];
  state: [state: ConnState, detail?: string];
  frame: [frame: Record<string, unknown>];
  /** The server refused this login: this account has the most connections (WAKE: the background service gives one back). */
  full: [];
}

/**
 * Persistent WebSocket to the home relay with challenge/response auth,
 * keepalive pings (answered by the relay without waking it), and reconnect.
 */
export class RelayConnection extends EventEmitter<RelayConnectionEvents> {
  state: ConnState = "offline";
  lastError: string | null = null;
  /** This computer's clock minus the relay's, in ms (from the relay's login challenge). */
  clockOffMs = 0;
  private ws: WebSocket | null = null;
  private rid = 0;
  private pending = new Map<string, Pending>();
  private backoff = 1000;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastPong = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** Logins in a row that the relay refused, and one new sign-up at a time. */
  private refused = 0;
  /** The same for "too many sessions open". */
  private taken = 0;
  private steadyTimer: NodeJS.Timeout | null = null;
  private signingUp = false;
  /** Signing up again cannot work (keys changed, and the relay lost the account). */
  private accountLost: string | null = null;

  constructor(
    readonly base: string,
    private id: Identity,
    readonly session: string,
    readonly instance: string,
    private meta: { machine: string; folder: string },
    private lastSeq: () => number,
    /** pingMs: ping interval (30 s). deadMs: max wait for the pong (10 s). loginMs: max time from connecting to logged in (20 s). */
    private opts: { pingMs?: number; deadMs?: number; loginMs?: number; onAuthFailed?: () => Promise<void> } = {},
  ) {
    super();
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  private setState(s: ConnState, detail?: string): void {
    this.state = s;
    if (detail) this.lastError = detail;
    if (s === "online") this.lastError = null;
    this.emit("state", s, detail);
  }

  /** The relay does not know this account, or refused its login: sign up again (one attempt at a time). */
  private async signUpAgain(): Promise<void> {
    if (this.signingUp || !this.opts.onAuthFailed) return;
    this.signingUp = true;
    try {
      await this.opts.onAuthFailed();
      this.accountLost = null;
    } catch (e) {
      // (F-13) A deleted account never comes back, also not from a backup: stop, and say how to start with a new code.
      if (e instanceof RelayCallError && e.code === "deleted") {
        this.stopped = true;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.setState("stopped", ACCOUNT_DELETED);
        return;
      }
      if (e instanceof RelayCallError && e.code === "conflict")
        this.lastError = this.accountLost =
          `the peerlink server lost this account, and an account with changed keys cannot sign up again. To start new, run in a terminal: peerlink uninstall, then ${SETUP_LINE}. Then invite your contacts again.`;
    } finally {
      this.signingUp = false;
    }
  }

  private connect(): void {
    if (this.stopped) return;
    const url = new URL(this.base);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = "/ws";
    url.search = `?${new URLSearchParams({ code: this.id.code, session: this.session, instance: this.instance, machine: this.meta.machine, folder: this.meta.folder, p: String(CLIENT_PROTOCOL) })}`;
    this.setState("connecting");
    const origin = originOf(this.base);
    const pass = passOf(origin, this.id.code);
    const ws = new WebSocket(url.toString(), { headers: { "user-agent": UA, ...(pass ? { [HDR_PASS]: pass } : {}) }, handshakeTimeout: 15000 });
    this.ws = ws;
    const host = new URL(this.base).host;
    // A socket that never got through the login: keep the "error" text (the cause), not "dropped".
    let loggedIn = false;
    let unknownCode = false;
    /** The server answered with a normal HTTP status. */
    let httpStatus = 0;
    let failure: string | null = null;
    // A network that opens the socket and then passes nothing on: without this, the session would wait for ever.
    const login = setTimeout(() => {
      failure = `the peerlink server (${host}) did not finish the login. A proxy or a firewall on this network may block WebSocket connections; peerlink keeps trying.`;
      ws.terminate();
    }, this.opts.loginMs ?? 20_000);
    login.unref();

    ws.on("pong", () => {
      this.lastPong = Date.now();
    });

    ws.on("message", (data) => {
      const text = data.toString();
      let f: Record<string, unknown>;
      try {
        f = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      if (f.t === "probe") {
        // On-demand liveness check from the relay: answer at once.
        ws.send(JSON.stringify({ t: "probe_ok", n: f.n }));
        return;
      }
      if (f.t === "challenge") {
        if (typeof f.ts === "number" && Number.isFinite(f.ts)) this.clockOffMs = Date.now() - f.ts;
        const sig = toB64(sign(wsAuthMessage(origin, this.id.code, `${this.session}~${this.instance}`, String(f.nonce)), this.id.signSk));
        ws.send(JSON.stringify({ t: "auth", sig, last_seq: this.lastSeq() }));
      } else if (f.t === "ready") {
        loggedIn = true;
        clearTimeout(login);
        this.refused = 0;
        this.taken = 0;
        // (Not at once: a connection that drops after each login would come back every second.)
        this.steadyTimer = setTimeout(() => (this.backoff = 1000), STEADY_MS);
        this.steadyTimer.unref();
        this.lastPong = Date.now();
        this.onlineAt = Date.now();
        this.setState("online");
        void keepPass(origin, this.id.code, f.pass);
        this.startPing();
        this.emit("ready", {
          online: (f.online as string[]) ?? [],
          requests: Number(f.requests ?? 0),
          share_status: f.share_status === "invisible" || f.share_status === "contacts" ? f.share_status : null,
          username: "username" in f ? usernameOf(f.username) : undefined,
          ...(typeof f.shared_rev === "number" ? { shared_rev: f.shared_rev } : {}),
        });
      } else if (f.t === "env") {
        this.emit("envelope", Number(f.seq), f.env as Envelope, f.live === 1, f.request === 1);
      } else if (f.t === "res") {
        const p = this.pending.get(String(f.rid));
        if (!p) return;
        this.pending.delete(String(f.rid));
        clearTimeout(p.timer);
        if (f.ok) p.resolve(f.data);
        else p.reject(new RelayCallError(0, String(f.error), serverText(new URL(this.base).host, String(f.message))));
      } else {
        this.emit("frame", f);
      }
    });

    ws.on("close", (code, reasonBuf) => {
      const reason = reasonBuf.toString();
      clearTimeout(login);
      if (this.steadyTimer) clearTimeout(this.steadyTimer);
      this.stopPing();
      if (this.ws === ws) this.ws = null;
      for (const [rid, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new RelayCallError(0, "disconnected", "the connection to the peerlink server dropped; peerlink reconnects by itself. Try again in a moment."));
        this.pending.delete(rid);
      }
      if (this.stopped) return this.setState("stopped");
      let delay = this.backoff;
      if (code === CLOSE.SESSION_TAKEN) {
        delay = REFUSED_WAIT.sessions(++this.taken);
        // The only SESSION_TAKEN today: this identity already has the most open sessions the relay allows.
        const max = /\((\d+)\)/.exec(reason)?.[1] ?? "10";
        // (WAKE, W-09: a helper asks peerlink's background service to give a held session's connection back.)
        this.emit("full");
        this.setState("offline", `you already have ${max} peerlink sessions open, the most for one person. Close a peerlink session you do not use; this one tries again by itself.`);
      } else if (code === CLOSE.RATE_LIMITED && limitEnd(reason)) {
        const end = limitEnd(reason)!;
        // Not all at the first second of the new month.
        delay = Math.min(REFUSED_WAIT.month, end - Date.now() + 10 * 60_000);
        this.setState("offline", limitSentence(end));
      } else if (code === CLOSE.RATE_LIMITED && /today/.test(reason)) {
        // The day of this code is used up: asking again every 30 seconds changes nothing.
        delay = REFUSED_WAIT.day;
        this.setState("offline", `the peerlink server (${host}) says: ${relayText(reason)}. This session tries again by itself, about every 20 minutes.`);
      } else if (code === CLOSE.DELETED) {
        this.stopped = true;
        this.setState("stopped", ACCOUNT_DELETED);
        return;
      } else if (unknownCode || (code === CLOSE.AUTH_FAILED && !/timeout|waiting/i.test(reason))) {
        // ("login timeout" and "too many logins waiting" are slow logins, not refused ones.)
        delay = REFUSED_WAIT.login(++this.refused);
        this.setState(
          "offline",
          this.accountLost ??
            (this.refused > 2
              ? `the peerlink server (${host}) refuses this computer's login, also after a new sign-up. If this is your own server, use the address (host name) that the server itself sees.`
              : unknownCode
                ? "the peerlink server does not know this computer, so peerlink is signing up again."
                : "the peerlink server did not accept this device's login, so peerlink is signing up again."),
        );
        void this.signUpAgain();
      } else {
        if (httpStatus >= 400) delay = Math.max(delay, REFUSED_WAIT.http);
        this.setState(
          "offline",
          !loggedIn && failure ? failure : code === 1001 || code === 1012 ? "the peerlink server restarts (an update); peerlink connects again by itself." : `the connection to the peerlink server dropped (${code}${reason ? ` ${reason}` : ""}); peerlink reconnects by itself.`,
        );
      }
      this.backoff = Math.min(this.backoff * 2, 30_000);
      this.reconnectTimer = setTimeout(() => this.connect(), reconnectWait(delay));
    });

    ws.on("error", (err) => {
      // The server (or something before it) answered the WebSocket request with a normal HTTP status.
      const status = Number(/Unexpected server response: (\d{3})/.exec(err.message)?.[1] ?? 0);
      httpStatus = status;
      if (status === 404) unknownCode = true; // a relay's only 404 here: "register first"
      if (failure) return; // the login time ran out: that is the cause, not the closed socket
      failure = this.lastError = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|fetch failed/i.test(err.message)
        ? `the peerlink server cannot be reached (${host}). Check the internet connection; peerlink keeps trying.`
        : status
          ? `${httpProblem(host, status)} peerlink keeps trying.`
          : `the connection to the peerlink server failed (${err.message}); peerlink keeps trying.`;
    });
  }

  /**
   * Keepalive with WebSocket protocol ping frames. The Cloudflare runtime answers
   * them without waking the Durable Object, and they are not billed. If no pong
   * comes back within 10 s, the connection is dead: drop it and reconnect.
   */
  private startPing(): void {
    this.stopPing();
    const pingMs = this.opts.pingMs ?? 30_000;
    const pongTimeoutMs = this.opts.deadMs ?? 10_000;
    this.pingTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const sentAt = Date.now();
      ws.ping();
      const check = setTimeout(() => {
        if (this.ws === ws && this.lastPong < sentAt) ws.terminate();
      }, pongTimeoutMs);
      check.unref();
    }, pingMs);
    this.pingTimer.unref();
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  /** When this connection came online last (a send soon after a reconnect: the other side may be on its way back too). */
  onlineAt = 0;

  async waitOnline(timeoutMs = 10_000): Promise<void> {
    if (this.state === "online") return;
    // Closed for good (the command or session ends): waiting cannot help.
    if (this.stopped) throw new RelayCallError(0, "offline", this.lastError ?? "peerlink is closing this connection.");
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => {
        this.off("state", on);
        reject(new RelayCallError(0, "offline", this.lastError ?? "it is still connecting to the peerlink server. Try again in a few seconds."));
      }, timeoutMs);
      const on = (s: ConnState) => {
        if (s === "online") {
          clearTimeout(t);
          this.off("state", on);
          resolve();
        }
      };
      this.on("state", on);
    });
  }

  async request(op: string, args: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<unknown> {
    await this.waitOnline(Math.min(timeoutMs, 10_000));
    const rid = String(++this.rid);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(rid);
        reject(new RelayCallError(0, "timeout", "the peerlink server did not answer in time. Try again in a moment."));
      }, timeoutMs);
      const lost = LOSE_ANSWERS[0] === op ? (LOSE_ANSWERS.shift(), () => reject(new RelayCallError(0, "timeout", "the peerlink server did not answer in time. Try again in a moment."))) : null;
      this.pending.set(rid, lost ? { resolve: lost, reject: lost, timer } : { resolve, reject, timer });
      this.ws!.send(JSON.stringify({ t: "req", rid, op, args }));
    });
  }

  ack(seqs: number[], receipts: Array<Record<string, unknown>> = []): void {
    if (this.ws?.readyState === WebSocket.OPEN && seqs.length) this.ws.send(JSON.stringify({ t: "ack", seqs, ...(receipts.length ? { receipts } : {}) }));
  }

  /** Send a raw frame if connected. Returns false when offline. */
  sendFrame(frame: Record<string, unknown>): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN || this.state !== "online") return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  /** Close cleanly. Resolves when the close frame is sent or after 1 s. */
  async stop(code = 1000, reason = "bye"): Promise<void> {
    this.stopped = true;
    this.stopPing();
    if (this.steadyTimer) clearTimeout(this.steadyTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const ws = this.ws;
    if (!ws) return this.setState("stopped");
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 1000);
      ws.once("close", () => {
        clearTimeout(t);
        resolve();
      });
      try {
        ws.close(code, reason);
      } catch {
        resolve();
      }
    });
    this.setState("stopped");
  }

  /** Simulate a dead network (tests): drop the socket without a close frame. */
  _kill(): void {
    this.ws?.terminate();
  }
}
