// Talk to a relay: plain HTTP for registration, keys and signed requests,
// and one outbound WebSocket for push delivery. The WebSocket is the only
// delivery path: the relay pushes envelopes down it. Nothing polls.
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";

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
  CLOSE,
  HDR_CODE,
  HDR_SIG,
  HDR_TIME,
  originOf,
  registerMessage,
  requestMessage,
  toB64,
  wsAuthMessage,
  type Envelope,
} from "@peerlink/protocol";
import { sign } from "@peerlink/protocol/sodium";
import type { Identity } from "./identity.ts";
import { relayText } from "./safety.ts";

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
/** A server that takes a request but never answers must not hang a command. */
const httpMs = (): number => (process.env.VITEST && Number(process.env.PEERLINK_TEST_HTTP_MS)) || 30_000;

/** A server that does not know a request is older than this peerlink: say who can fix it. */
const serverText = (host: string, message: string): string =>
  /^unknown op |^no such route$/.test(message) ? `the peerlink server (${host}) is older than this peerlink and does not know this request. The person who runs that server must update it.` : message;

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

  private async call(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(httpMs()) });
    } catch (e) {
      if ((e as Error).name === "TimeoutError") throw new Error(`fetch failed: the peerlink server (${this.host}) did not answer (timed out)`);
      throw e;
    }
  }

  private async parse(res: Response): Promise<Record<string, unknown>> {
    let j: Record<string, unknown> = {};
    try {
      j = (await res.json()) as Record<string, unknown>;
    } catch {
      /* not json */
    }
    if (/request time too far|^the clock of this computer/.test(String(j.message ?? "")))
      throw new RelayCallError(res.status, "wrong_clock", "The clock of this computer is wrong, so the peerlink server refused the request. Set the date and time to automatic, then try again.");
    if (!res.ok || j.ok === false) throw new RelayCallError(res.status, String(j.error ?? "http_error"), serverText(this.host, String(j.message ?? `HTTP ${res.status} from ${this.host}`)));
    return j;
  }

  async getKeys(code: string): Promise<{ code: string; sign_pk: string; box_pk: string } | null> {
    const res = await this.call(`${this.base}/keys/${code}`, { headers: { "user-agent": UA } });
    if (res.status === 404) return null;
    const j = await this.parse(res);
    return { code: String(j.code), sign_pk: String(j.sign_pk), box_pk: String(j.box_pk) };
  }

  /**
   * Register (idempotent). `contacts`: the people saved on this computer. A server that did not know this
   * code (a reset, or an account deleted elsewhere) has no contacts either, and would keep their messages
   * back as contact requests: it learns them again.
   */
  async register(contacts: Array<{ code: string; blocked?: boolean }> = []): Promise<{ created: boolean }> {
    const r = await this.signUp().catch((e: unknown) => {
      // The server forgot the challenge (it restarted, or the work took too long): one new try.
      if (e instanceof RelayCallError && /unknown or expired challenge/i.test(e.message)) return this.signUp();
      throw e;
    });
    if (r.created) for (const c of contacts) await this.op(c.blocked ? "block" : "allow", { code: c.code }).catch(() => {});
    return r;
  }

  /** Challenge, signature, done. */
  private async signUp(): Promise<{ created: boolean }> {
    const r1 = await this.parse(
      await this.call(`${this.base}/register`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": UA },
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
      await this.call(`${this.base}/register/verify`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": UA },
        body: JSON.stringify({ code: this.id.code, challenge, sig, nonce }),
      }),
    );
    return { created: Boolean(r2.created) };
  }

  /** Signed request: Ed25519 over method, host, path, time and body hash. */
  async signed(method: "GET" | "POST", path: string, body?: unknown): Promise<Record<string, unknown>> {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const ts = Date.now();
    const hash = createHash("sha256").update(raw).digest("hex");
    const sig = toB64(sign(requestMessage(method, this.origin, path, ts, hash), this.id.signSk));
    const res = await this.call(`${this.base}${path}`, {
      method,
      headers: { "content-type": "application/json", "user-agent": UA, [HDR_CODE]: this.id.code, [HDR_TIME]: String(ts), [HDR_SIG]: sig },
      ...(method === "POST" ? { body: raw } : {}),
    });
    return this.parse(res);
  }

  async op(op: string, args: Record<string, unknown>): Promise<unknown> {
    return (await this.signed("POST", "/op", { op, args })).data;
  }

  async get(path: string): Promise<Record<string, unknown>> {
    return this.parse(await this.call(`${this.base}${path}`, { headers: { accept: "application/json", "user-agent": UA } }));
  }

  async postSigned(path: string, body: unknown): Promise<Record<string, unknown>> {
    return this.signed("POST", path, body);
  }
}

export type ConnState = "connecting" | "online" | "offline" | "stopped";

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export interface RelayConnectionEvents {
  envelope: [seq: number, env: Envelope];
  ready: [info: { online: string[]; requests: number; share_status: "contacts" | "invisible" | null }];
  state: [state: ConnState, detail?: string];
  frame: [frame: Record<string, unknown>];
}

/**
 * Persistent WebSocket to the home relay with challenge/response auth,
 * keepalive pings (answered by the relay without waking it), and reconnect.
 */
export class RelayConnection extends EventEmitter<RelayConnectionEvents> {
  state: ConnState = "offline";
  lastError: string | null = null;
  private ws: WebSocket | null = null;
  private rid = 0;
  private pending = new Map<string, Pending>();
  private backoff = 1000;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastPong = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    readonly base: string,
    private id: Identity,
    readonly session: string,
    readonly instance: string,
    private meta: { machine: string; folder: string },
    private lastSeq: () => number,
    /** pingMs: ping interval (30 s). deadMs: max wait for the pong (10 s). */
    private opts: { pingMs?: number; deadMs?: number; onAuthFailed?: () => Promise<void> } = {},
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

  private connect(): void {
    if (this.stopped) return;
    const url = new URL(this.base);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = "/ws";
    url.search = `?${new URLSearchParams({ code: this.id.code, session: this.session, instance: this.instance, machine: this.meta.machine, folder: this.meta.folder })}`;
    this.setState("connecting");
    const ws = new WebSocket(url.toString(), { headers: { "user-agent": UA }, handshakeTimeout: 15000 });
    this.ws = ws;
    const origin = originOf(this.base);
    // A socket that never opened failed to reach the server: keep the "error" text (the cause), not "dropped".
    let opened = false;
    let failure: string | null = null;
    ws.on("open", () => {
      opened = true;
    });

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
        const sig = toB64(sign(wsAuthMessage(origin, this.id.code, `${this.session}~${this.instance}`, String(f.nonce)), this.id.signSk));
        ws.send(JSON.stringify({ t: "auth", sig, last_seq: this.lastSeq() }));
      } else if (f.t === "ready") {
        this.backoff = 1000;
        this.lastPong = Date.now();
        this.setState("online");
        this.startPing();
        this.emit("ready", {
          online: (f.online as string[]) ?? [],
          requests: Number(f.requests ?? 0),
          share_status: f.share_status === "invisible" || f.share_status === "contacts" ? f.share_status : null,
        });
      } else if (f.t === "env") {
        this.emit("envelope", Number(f.seq), f.env as Envelope);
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
      this.stopPing();
      if (this.ws === ws) this.ws = null;
      for (const [rid, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new RelayCallError(0, "disconnected", "connection to relay closed"));
        this.pending.delete(rid);
      }
      if (this.stopped) return this.setState("stopped");
      let delay = this.backoff;
      if (code === CLOSE.SESSION_TAKEN) {
        delay = 30_000;
        // The only SESSION_TAKEN today: this identity already has the most open sessions the relay allows.
        const max = /\((\d+)\)/.exec(reason)?.[1] ?? "10";
        this.setState("offline", `you already have ${max} peerlink sessions open, the most for one person. Close a peerlink session you do not use; this one tries again in 30 seconds.`);
      } else if (code === CLOSE.DELETED) {
        this.stopped = true;
        this.setState("stopped", "this peerlink identity was deleted (peerlink uninstall, on this computer or on another one with the same identity). To use peerlink again, run: npx -y peerlink-cli setup");
        return;
      } else if (code === CLOSE.AUTH_FAILED) {
        this.setState("offline", "the peerlink server did not accept this device's login, so peerlink is signing up again.");
        void this.opts.onAuthFailed?.().catch(() => {});
      } else {
        this.setState(
          "offline",
          !opened && failure ? failure : `the connection to the peerlink server dropped (${code}${reason ? ` ${reason}` : ""}); peerlink reconnects by itself.`,
        );
      }
      // Exponential backoff 1 s, 2 s, 4 s ... 30 s, plus jitter.
      this.backoff = Math.min(this.backoff * 2, 30_000);
      this.reconnectTimer = setTimeout(() => this.connect(), delay + Math.random() * Math.min(delay, 1000));
    });

    ws.on("error", (err) => {
      failure = this.lastError = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|fetch failed/i.test(err.message)
        ? `the peerlink server cannot be reached (${new URL(this.base).host}). Check the internet connection; peerlink keeps trying.`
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
        reject(new RelayCallError(0, "timeout", `relay did not answer ${op}`));
      }, timeoutMs);
      this.pending.set(rid, { resolve, reject, timer });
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
