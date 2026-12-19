import { DEFAULT_LIMITS, ab, equalBytes, fromB64, toHex, utf8, type Limits } from "@peerlink/protocol";

export interface Env {
  MAILBOX: DurableObjectNamespace<import("./presence.ts").Mailbox>;
  DIRECTORY: DurableObjectNamespace<import("./directory.ts").Directory>;
  /** Which version of the Worker runs (Cloudflare fills it): its id, the deploy's tag (the commit) and the time of the upload. */
  CF_VERSION_METADATA?: { id?: string; tag?: string; timestamp?: string };
  OPERATOR_CODE?: string;
  /** The address of the chat Worker (packages/chat). Empty: this relay has no MCP for chat apps. */
  CHAT_URL?: string;
  LIMITS?: string;
  /** "off" turns off the Durable Object usage counters for /stats. */
  STATS?: string;
  /** The Durable Objects report 1 of this many things they count, with this weight. Default: 500 on the paid plan, 20 on the free one. */
  STATS_EVERY?: string;
  /** "on": each webhook, invite, MCP address and username is also written in the object "global", where a relay from before shards.ts finds it. */
  DIRECTORY_MIRROR?: string;
  /** Another word than before: every object of the Directory takes its rows from "global" again (after a way back, docs/CAPACITY.md). */
  DIRECTORY_EPOCH?: string;
  /** The soft stop (month.ts): "paid-included", "free" (also when it is missing) or "off". */
  BUDGET?: string;
  /** The day on which the paid month starts. Default: 1. */
  BILLING_DAY?: string;
  /** Dollars above the paid plan that the relay may use before it slows down. Default: 0. */
  EXTRA_USD?: string;
  /** From before BUDGET: "paid" or "free". */
  PLAN?: string;
  RL_IP?: RateLimit;
  /** The same per IPv6 /56 and /48 (optional). */
  RL_IP56?: RateLimit;
  RL_IP48?: RateLimit;
  RL_CODE?: RateLimit;
  /** Per network, for requests with the pass of a registered code (optional: without it they count as all others). */
  RL_KNOWN?: RateLimit;
  /** Worker secret (wrangler secret put IP_HASH_KEY): key of the daily IP hash used for new-code limits. */
  IP_HASH_KEY?: string;
  /** Cloudflare Email Sending (wrangler.jsonc, send_email). Absent: Resend, or no mail. */
  EMAIL?: SendEmail;
  /** Worker secret: the second mail company (resend.com). */
  RESEND_API_KEY?: string;
  /** Worker secret, 32 characters or more: key of the hashes of mail addresses. It must never change or get lost. */
  EMAIL_KEY?: string;
  /** The sender of peerlink's mails, for example login@peerlink-cli.com. */
  MAIL_FROM?: string;
}

let parsedLimits: { raw: string; limits: Limits } | null = null;

/** The limits with the operator's LIMITS overrides. A wrong value keeps its default, and the log says so (once per isolate). */
export function limitsFromEnv(env: { LIMITS?: string }): Limits {
  if (!env.LIMITS) return DEFAULT_LIMITS;
  if (parsedLimits?.raw === env.LIMITS) return parsedLimits.limits;
  const limits: Limits = { ...DEFAULT_LIMITS };
  let given: unknown = null;
  try {
    given = JSON.parse(env.LIMITS);
  } catch {
    /* reported below */
  }
  if (!given || typeof given !== "object" || Array.isArray(given)) {
    console.error("LIMITS is not a JSON object: the relay uses the default limits");
  } else {
    for (const [k, v] of Object.entries(given)) {
      if (Object.hasOwn(DEFAULT_LIMITS, k) && typeof v === "number" && Number.isFinite(v) && v >= 0) limits[k as keyof Limits] = v;
      else console.error(`LIMITS: "${k.slice(0, 40)}" is not a known limit with a number of 0 or more: it is ignored`);
    }
  }
  parsedLimits = { raw: env.LIMITS, limits };
  return limits;
}

/** Error with an HTTP status and a stable machine code. Crosses RPC as a plain message. */
export class RelayError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
  }
}

/** The words of Cloudflare when an object has too much work, moved or restarted. Nothing of it is a fault of the request. */
const BUSY = /overloaded|Network connection lost|because its code was updated|storage operation exceeded timeout|storage caused object to be reset|Cannot resolve Durable Object|internal error; reference/i;
export const isBusy = (e: unknown): boolean => {
  const x = e as { overloaded?: boolean; retryable?: boolean } | null;
  return !(e instanceof RelayError) && (x?.overloaded === true || x?.retryable === true || BUSY.test(e instanceof Error ? e.message : String(e)));
};

export function parseRelayError(e: unknown): { status: number; code: string; message: string } {
  const msg = e instanceof Error ? e.message : String(e);
  // RPC turns thrown errors into plain Errors that keep the message.
  const m = /^(\w+): (.*)$/s.exec(msg);
  const STATUS: Record<string, number> = {
    bad_request: 400,
    bad_envelope: 400,
    unauthorized: 401,
    forbidden: 403,
    not_found: 404,
    unknown_code: 404,
    conflict: 409,
    gone: 410,
    deleted: 410,
    too_large: 413,
    rate_limited: 429,
    // Files
    file_too_big: 413,
    files_limit: 429,
    link_used: 410,
    link_busy: 409,
    old_helper: 409,
    session_full: 429,
    bucket_full: 507,
    files_off: 501,
    not_ready: 409,
    incomplete: 409,
    size_mismatch: 409,
    length_required: 411,
    bad_range: 416,
    not_configured: 503,
    busy: 503,
    server_limit: 503,
    // Chat apps (chat-apps.ts)
    mcp_off: 501,
    door_used: 403,
    door_shut: 403,
    session_closed: 409,
    file_refused: 422,
    // Usernames
    name_unavailable: 409,
    name_final: 409,
    usernames_off: 501,
    // Email
    email_off: 501,
    need_username: 409,
    bad_address: 400,
    no_mail_there: 400,
    public_mailbox: 400,
    work_needed: 400,
    same_email: 409,
    old_needed: 409,
    old_wrong: 409,
    email_taken: 409,
    code_wait: 429,
    code_wrong: 409,
    code_dead: 409,
    code_old: 409,
    no_code: 404,
    mail_limit: 429,
    mail_budget: 429,
    mail_down: 502,
    // Orgs
    org_public: 400,
    org_school: 400,
    org_domain_limit: 429,
    org_same: 409,
    org_other: 409,
    org_full: 409,
    org_full_new: 409,
    org_wait: 429,
    org_address_full: 409,
    org_paused: 409,
    org_not_yours: 403,
    org_list_limit: 429,
    org_none: 409,
    dns_down: 502,
  };
  if (m && STATUS[m[1]!]) return { status: STATUS[m[1]!]!, code: m[1]!, message: m[2]! };
  if (isBusy(e)) return { status: 503, code: "busy", message: "the peerlink server is busy at this moment. Try again in a few seconds" };
  return { status: 500, code: "internal", message: "internal error" };
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export function errorResponse(e: unknown): Response {
  const { status, code, message } = parseRelayError(e);
  if (status === 500 || (status === 503 && code !== "busy" && code !== "server_limit")) console.error("relay error", e instanceof Error ? e.stack : e);
  return json({ ok: false, error: code, message }, status, code === "busy" ? { "retry-after": String(2 + Math.floor(Math.random() * 8)) } : {});
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? utf8(data) : data;
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", ab(bytes))));
}

export async function hmacSha256(key: string, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", ab(utf8(key)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, ab(data)));
}

/** Constant-time compare; uses the Workers extension when present. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: BufferSource, b: BufferSource) => boolean };
  if (typeof subtle.timingSafeEqual === "function") return subtle.timingSafeEqual(ab(a), ab(b));
  return equalBytes(a, b);
}

const keyCache = new Map<string, CryptoKey>();

export async function verifyEd25519(signPkB64: string, sigB64: string, message: Uint8Array): Promise<boolean> {
  let sig: Uint8Array;
  try {
    sig = fromB64(sigB64);
  } catch {
    return false;
  }
  if (sig.length !== 64) return false;
  let key = keyCache.get(signPkB64);
  if (!key) {
    key = await crypto.subtle.importKey("raw", ab(fromB64(signPkB64)), { name: "Ed25519" }, false, ["verify"]);
    if (keyCache.size > 1000) keyCache.clear();
    keyCache.set(signPkB64, key);
  }
  return crypto.subtle.verify({ name: "Ed25519" }, key, ab(sig), ab(message));
}

export function utcDay(ts = Date.now()): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * The body, at most `max` bytes. A body with no Content-Length (chunked) is read piece by piece, and the reading stops at the
 * first byte over `max`: a big body is never read whole only to be refused.
 */
export async function readBodyLimited(req: Request, max: number): Promise<Uint8Array> {
  const len = Number(req.headers.get("content-length") ?? "0");
  const tooLarge = () => new RelayError(413, "too_large", `body over ${max} bytes`);
  if (len > max) throw tooLarge();
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    got += value.byteLength;
    if (got > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    parts.push(value);
  }
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(got);
  let at = 0;
  for (const part of parts) (out.set(part, at), (at += part.byteLength));
  return out;
}

/**
 * The networks a request comes from, for limits per network, the smallest first: an IPv4 address, or the /64, the /56
 * and the /48 of an IPv6 address. One home or office can change addresses freely inside its /64, and a customer or a free
 * tunnel can have a whole /56 or /48. Each one has its own count: the limit, 2 times and 4 times the limit.
 */
export function networksOf(ip: string): string[] {
  if (!ip.includes(":")) return [ip];
  const v4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (v4) return [v4[1]!];
  const [head = "", tail = ""] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = (ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h).slice(0, 4).map((x) => (x || "0").replace(/^0+(?=.)/, ""));
  const fourth = parseInt(full[3] ?? "0", 16) || 0;
  return [`${full.join(":")}::/64`, `${[...full.slice(0, 3), (fourth & 0xff00).toString(16)].join(":")}::/56`, `${full.slice(0, 3).join(":")}::/48`];
}

/** The smallest network of an address: one IPv4 address or an IPv6 /64. */
export const networkOf = (ip: string): string => networksOf(ip)[0]!;

/** The limit of the n-th network of networksOf (or of ipHash): 1, 2 and 4 times. */
export const netFactor = (n: number): number => 2 ** n;

/** The operator's secret: key of the daily network hash, of the sign-up challenges and of the passes. */
function secretKey(env: Pick<Env, "IP_HASH_KEY">): string {
  if (!env.IP_HASH_KEY || env.IP_HASH_KEY.length < 16)
    throw new RelayError(503, "not_configured", "this relay has no IP_HASH_KEY secret; the operator must run: wrangler secret put IP_HASH_KEY");
  return env.IP_HASH_KEY;
}

/**
 * The networks of an address as daily hashes, joined with a comma (IPv4: one, IPv6: three). HMAC with a Worker secret, so
 * a stored value cannot be reversed by hashing every IPv4 address, and the day is part of the input, so hashes of
 * different days cannot be linked. Without the secret the relay refuses new registrations instead of using a weak hash.
 */
export async function ipHash(env: Pick<Env, "IP_HASH_KEY">, ip: string, now = new Date()): Promise<string> {
  const key = secretKey(env);
  const day = now.toISOString().slice(0, 10);
  return (await Promise.all(networksOf(ip).map(async (n) => toHex(await hmacSha256(key, utf8(`ip:${day}:${n}`))).slice(0, 32)))).join(",");
}

// ---------------------------------------------------------------- what the Worker can check with no Durable Object

const b64url = (b: Uint8Array): string => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const tag = async (env: Pick<Env, "IP_HASH_KEY">, text: string): Promise<string> => b64url((await hmacSha256(secretKey(env), utf8(text))).slice(0, 18));
const sameText = (a: string, b: string): boolean => timingSafeEqual(utf8(a), utf8(b));

/**
 * A pass says "this relay registered this code". The helper gets it at the sign-up and at each login and sends it with each
 * request. It opens nothing (a login and a request still need the signature): it only tells a registered code from a made-up
 * one before a mailbox opens.
 */
export async function passFor(env: Pick<Env, "IP_HASH_KEY">, code: string, created: number): Promise<string> {
  const day = Math.floor(created / DAY).toString(36).padStart(4, "0");
  return (await tag(env, `pass-v2\n${code}\n${day}`)) + day;
}
const DAY = 86_400_000;
/** A code of the last days. Near a limit of the month (month.ts) it stops before people who were here already. */
export const isYoung = (created: number, now = Date.now()): boolean => now - Math.floor(created / DAY) * DAY < 4 * DAY;

/** "old" and "young": a pass of this code, and since when the code exists. (The passes from before, v1, have no day: they are old.) */
export async function readPass(env: Pick<Env, "IP_HASH_KEY">, code: string | null, pass: string | null): Promise<"old" | "young" | null> {
  if (!code || !pass || pass.length > 64) return null;
  try {
    if (pass.length === 24) return sameText(await tag(env, `pass-v1\n${code}`), pass) ? "old" : null;
    const created = parseInt(pass.slice(24), 36) * DAY;
    return sameText(await passFor(env, code, created), pass) ? (isYoung(created) ? "young" : "old") : null;
  } catch {
    return null;
  }
}
export const goodPass = async (env: Pick<Env, "IP_HASH_KEY">, code: string | null, pass: string | null): Promise<boolean> => (await readPass(env, code, pass)) !== null;

/** The name of a count: no code and no address, and another one each day. */
export const countHash = async (env: Pick<Env, "IP_HASH_KEY">, kind: string, key: string): Promise<string> => toHex(await hmacSha256(secretKey(env), utf8(`count:${utcDay()}:${kind}:${key}`))).slice(0, 32);

/** A sign-up challenge that the Worker can check alone: what it was made for, the work it asks, and its time, with the relay's tag. */
export interface Challenge {
  code: string;
  sign_pk: string;
  box_pk: string;
  pow: number;
  exp: number;
}

export async function makeChallenge(env: Pick<Env, "IP_HASH_KEY">, c: Challenge): Promise<string> {
  const body = b64url(utf8(JSON.stringify([c.code, c.sign_pk, c.box_pk, c.pow, c.exp, b64url(crypto.getRandomValues(new Uint8Array(16)))])));
  return `${body}.${await tag(env, `challenge-v1\n${body}`)}`;
}

export async function readChallenge(env: Pick<Env, "IP_HASH_KEY">, text: string): Promise<Challenge | null> {
  const [body = "", mac = "", more] = text.split(".");
  if (more !== undefined || !body || !sameText(await tag(env, `challenge-v1\n${body}`), mac)) return null;
  const [code, sign_pk, box_pk, pow, exp] = JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/"))) as [string, string, string, number, number];
  return exp < Date.now() ? null : { code, sign_pk, box_pk, pow, exp };
}

/** The next 00:00 UTC, when every daily count starts again. */
export const nextUtcDay = (now = Date.now()): number => (Math.floor(now / 86_400_000) + 1) * 86_400_000;

/**
 * The line that sets up or updates peerlink, in the answers to an older helper. npm does not have 0.3 yet (its account
 * waits for a hold to end) and its newest is 0.2.6, so the line names the release's own file on the website.
 */
export const SETUP_LINE = "npx -y https://peerlink-cli.com/dl/peerlink-cli-0.3.2.tgz setup";
