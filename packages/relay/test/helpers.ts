import { exports } from "cloudflare:workers";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import {
  HDR_CODE,
  HDR_SIG,
  HDR_TIME,
  boxEasy,
  leadingZeroBits,
  powInput,
  deriveCode,
  randomBytes,
  registerMessage,
  requestMessage,
  toB64,
  toHex,
  ulid,
  utf8,
  wsAuthMessage,
  type Envelope,
} from "@peerlink/protocol";
import { sha256 } from "@noble/hashes/sha2.js";

export const ORIGIN = "http://relay.test";
export const HOST = "relay.test";
let instCounter = 0;
export function newInstance(): string {
  return `t${String(++instCounter).padStart(5, "0")}`.slice(0, 6).replace(/[^a-z0-9]/g, "x");
}

export interface Client {
  code: string;
  signSk: Uint8Array;
  signPk: Uint8Array;
  boxSk: Uint8Array;
  boxPk: Uint8Array;
}

export function newClient(fixed?: { signSk: Uint8Array; boxSk: Uint8Array }): Client {
  const signSk = fixed?.signSk ?? randomBytes(32);
  const signPk = ed25519.getPublicKey(signSk);
  const boxSk = fixed?.boxSk ?? randomBytes(32);
  const boxPk = x25519.getPublicKey(boxSk);
  return { code: deriveCode({ sign: signPk, box: boxPk }), signSk, signPk, boxSk, boxPk };
}

export function sig(c: Client, msg: Uint8Array): string {
  return toB64(ed25519.sign(msg, c.signSk));
}

export async function call(path: string, init?: RequestInit): Promise<Response> {
  // Cloudflare always sets cf-connecting-ip. A test that does not choose one gets its own random
  // address, so unrelated tests never share one network's rate limit.
  const headers = new Headers(init?.headers);
  if (!headers.has("cf-connecting-ip")) headers.set("cf-connecting-ip", randomIp());
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }));
}

export async function postJson(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return call(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
}

/** Find a nonce for the registration proof of work. */
export function solvePow(challenge: string, bits: number): string {
  if (!bits) return "";
  for (let n = 0; ; n++) if (leadingZeroBits(sha256(powInput(challenge, String(n)))) >= bits) return String(n);
}

export function randomIp(): string {
  const b = randomBytes(3);
  return `10.${b[0]}.${b[1]}.${b[2]}`;
}

export async function register(c: Client, opts: { ip?: string; skipPow?: boolean; pass?: string; test?: boolean } = {}): Promise<Response> {
  const ip = opts.ip ?? randomIp();
  const mine: Record<string, string> = opts.pass ? { "x-peerlink-pass": opts.pass, [HDR_CODE]: c.code } : {};
  const r1 = await postJson("/register", { sign_pk: toB64(c.signPk), box_pk: toB64(c.boxPk) }, { "cf-connecting-ip": ip, ...mine });
  const j1 = (await r1.json()) as { code: string; challenge: string; pow: number };
  if (r1.status !== 200) throw new Error(`register ${r1.status} ${JSON.stringify(j1)}`);
  const nonce = opts.skipPow ? "" : solvePow(j1.challenge, j1.pow);
  const r2 = await postJson("/register/verify", { code: c.code, challenge: j1.challenge, nonce, sig: sig(c, registerMessage(ORIGIN, c.code, j1.challenge)), ...(opts.test ? { test: true } : {}) }, { "cf-connecting-ip": ip });
  if (r2.status !== 200 && !opts.ip && !opts.skipPow) throw new Error(`verify ${r2.status} ${await r2.clone().text()}`);
  return r2;
}

export async function signedGet(c: Client, path: string, ts = Date.now()): Promise<Response> {
  const msg = requestMessage("GET", ORIGIN, path, ts, toHex(sha256(new Uint8Array())));
  return call(path, { headers: { [HDR_CODE]: c.code, [HDR_TIME]: String(ts), [HDR_SIG]: sig(c, msg) } });
}

export async function signedPost(c: Client, path: string, body: unknown, ts = Date.now(), origin = ORIGIN): Promise<Response> {
  const raw = JSON.stringify(body);
  const msg = requestMessage("POST", origin, path, ts, toHex(sha256(utf8(raw))));
  return postJson(path, body, { [HDR_CODE]: c.code, [HDR_TIME]: String(ts), [HDR_SIG]: sig(c, msg) });
}

export type Frame = Record<string, unknown> & { t: string };

export class Conn {
  frames: Frame[] = [];
  closed: { code: number; reason: string } | null = null;
  /** When true, the client ignores probes (simulates a frozen helper). */
  frozen = false;
  /** Confirms each message at once, as the real helper does. */
  auto = false;
  /** Answers each webhook request that the relay passes on with this word ("taken", "false", ...), as the real helper does after its check. */
  hook: string | null = null;
  probesSeen = 0;
  private rid = 0;
  constructor(
    public ws: WebSocket,
    public client: Client,
    public session: string,
    public instance: string,
  ) {
    ws.addEventListener("message", (ev) => {
      const d = typeof ev.data === "string" ? ev.data : "";
      const f = JSON.parse(d) as Frame;
      if (f.t === "probe") {
        this.probesSeen++;
        if (!this.frozen) ws.send(JSON.stringify({ t: "probe_ok", n: f.n }));
        return;
      }
      if (this.hook && (f.t === "hook" || f.t === "hook_part")) {
        if (f.t === "hook") ws.send(JSON.stringify({ t: "hook_ok", n: f.n, r: this.hook }));
        return;
      }
      this.frames.push(f);
      if (f.t === "env" && this.auto) this.ack([f.seq as number]);
    });
    ws.addEventListener("close", (ev) => {
      this.closed = { code: ev.code, reason: ev.reason };
    });
  }

  async next(pred: (f: Frame) => boolean = () => true, timeoutMs = 3000): Promise<Frame> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const i = this.frames.findIndex(pred);
      if (i >= 0) return this.frames.splice(i, 1)[0]!;
      if (this.closed) throw new Error(`socket closed ${this.closed.code} ${this.closed.reason}`);
      if (Date.now() > end) throw new Error(`timeout; frames=${JSON.stringify(this.frames).slice(0, 500)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  async waitClosed(timeoutMs = 3000): Promise<{ code: number; reason: string }> {
    const end = Date.now() + timeoutMs;
    while (!this.closed) {
      if (Date.now() > end) throw new Error("not closed");
      await new Promise((r) => setTimeout(r, 10));
    }
    return this.closed;
  }

  async req(op: string, args: Record<string, unknown> = {}): Promise<Frame> {
    const rid = String(++this.rid);
    this.ws.send(JSON.stringify({ t: "req", rid, op, args }));
    return this.next((f) => f.t === "res" && f.rid === rid, 8000);
  }

  ack(seqs: number[]): void {
    this.ws.send(JSON.stringify({ t: "ack", seqs }));
  }

  close(): void {
    try {
      this.ws.close(1000, "bye");
    } catch {
      /* ignore */
    }
  }
}

export async function connect(
  c: Client,
  session: string,
  opts: { lastSeq?: number; badSig?: boolean; instance?: string; origin?: string; folder?: string; machine?: string; ip?: string; pass?: string; auto?: boolean } = {},
): Promise<Conn> {
  const instance = opts.instance ?? newInstance();
  const q = new URLSearchParams({ code: c.code, session, instance, folder: opts.folder ?? session, machine: opts.machine ?? "test-mac", p: "3" });
  const res = await call(`/ws?${q}`, { headers: { Upgrade: "websocket", ...(opts.ip ? { "cf-connecting-ip": opts.ip } : {}), ...(opts.pass ? { "x-peerlink-pass": opts.pass } : {}) } });
  const ws = res.webSocket;
  if (!ws) throw new Error(`no websocket: ${res.status} ${await res.text()}`);
  ws.accept();
  const conn = new Conn(ws, c, session, instance);
  conn.auto = opts.auto ?? false;
  const ch = await conn.next((f) => f.t === "challenge");
  const msg = wsAuthMessage(opts.origin ?? ORIGIN, c.code, `${session}~${instance}`, ch.nonce as string);
  const s = opts.badSig ? toB64(randomBytes(64)) : sig(c, msg);
  ws.send(JSON.stringify({ t: "auth", sig: s, last_seq: opts.lastSeq ?? 0 }));
  if (!opts.badSig) await conn.next((f) => f.t === "ready", 8000);
  return conn;
}

export function peerEnvelope(from: Client, to: Client, text: string, session: string | null = null, hop = 0): Envelope {
  const nonce = randomBytes(24);
  const id = ulid();
  const ts = Date.now();
  const inner = { t: "msg", id, from: from.code, to: to.code, to_session: session, created_at: ts, hop, relay_origin: ORIGIN, text };
  const ct = boxEasy(utf8(JSON.stringify(inner)), nonce, to.boxPk, from.boxSk);
  return { v: 1, id, kind: "peer", from: from.code, to: to.code, session, hop, ts, nonce: toB64(nonce), ciphertext: toB64(ct) };
}

/** An end-to-end encrypted receipt from `from` about message `forId` that `to` sent. */
export function receiptEnvelope(from: Client, to: Client, forId: string, state: string, session: string | null = null): Envelope {
  const nonce = randomBytes(24);
  const id = ulid();
  const ts = Date.now();
  const inner = { t: "receipt", id, from: from.code, to: to.code, to_session: session, created_at: ts, hop: 0, relay_origin: ORIGIN, for: forId, state, at: ts };
  const ct = boxEasy(utf8(JSON.stringify(inner)), nonce, to.boxPk, from.boxSk);
  return { v: 1, id, kind: "receipt", from: from.code, to: to.code, session, hop: 0, ts, nonce: toB64(nonce), ciphertext: toB64(ct) };
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/** Limits count per clock minute: what must fall into one minute starts early in it. */
export async function earlyInMinute(need = 10_000): Promise<void> {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < need) await new Promise((r) => setTimeout(r, left + 50));
}

/**
 * A row in `envelopes` as a server before 0.3.0 left it: a sealed notice of the server for any session. Nothing writes
 * there from 0.3.0 on (S8 of the sixth pass); rows of before the deploy still go to the first session that logs in, until
 * one acks them, or 7 days. It goes to the open sessions now, as it did then. Returns its id.
 */
export async function serverNotice(c: Client, text = "a notice"): Promise<string> {
  const { env } = await import("cloudflare:workers");
  const { runInDurableObject } = await import("cloudflare:test");
  return runInDurableObject((env as unknown as { MAILBOX: DurableObjectNamespace }).MAILBOX.getByName(c.code), async (m: unknown, s: DurableObjectState) => {
    const box = m as { sealed(e: string, t: string, d: Record<string, string>, session: string | null): Promise<{ id: string }>; sockets(): Array<{ ws: WebSocket }>; scheduleAlarm(): Promise<void> };
    const env = await box.sealed("usage_alert", text, {}, null);
    const body = JSON.stringify(env);
    const seq = s.storage.sql.exec<{ seq: number }>("INSERT INTO envelopes (id, session, instance, from_code, from_session, ts, pushed_at, body) VALUES (?, NULL, NULL, NULL, NULL, ?, NULL, ?) RETURNING seq", env.id, Date.now(), body).one().seq;
    for (const x of box.sockets()) x.ws.send(`{"t":"env","seq":${seq},"env":${body}}`);
    await box.scheduleAlarm();
    return env.id;
  });
}
