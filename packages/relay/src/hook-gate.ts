// Who sends a request to a webhook address, and what this copy of the Worker already learned about that sender. The server
// cannot tell a real event from a false one (the signature is checked on the person's computer), so it learns from the
// helper's answer: a sender of a false event is paused at that one address, and a real event never pays for it.
//
// A SOURCE is the network of the sender: an IPv4 address, or an IPv6 /64 (and after several of them, their /48). Inside the
// networks that a service publishes for its webhooks (hook-ranges.ts), the source is that service, with the id of its
// webhook where the service sends one (GitHub: X-GitHub-Hook-ID, GitLab: X-Gitlab-Webhook-UUID). So somebody who points
// their own GitHub webhook at your address is another source than your own GitHub webhook.
//
// Everything here is in the memory of one Worker copy (an isolate); the mailbox keeps the same facts for all copies. A request
// that this copy can refuse alone costs no Durable Object. Pure, unit tested (test/hook-gate.test.ts).
import { HOOK_RANGES } from "./hook-ranges.ts";
import { limitAnswer, outsideAnswer, type HookAnswer } from "./hooks.ts";
import { networksOf } from "./util.ts";

export type RangeKind = keyof typeof HOOK_RANGES;
export const RANGE_KINDS = Object.keys(HOOK_RANGES) as RangeKind[];
/**
 * The services whose webhooks come only from their published networks: on a day with false events, nobody else is heard. Not
 * Sentry: a Sentry on a company's own server sends from the company's network, and the server cannot tell which one it is.
 * (Its list only names the sender: see withBodyId.)
 */
export const STRICT_KINDS: readonly string[] = RANGE_KINDS.filter((k) => k !== "sentry");

// ---------------------------------------------------------------- networks

function v4(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((x) => x > 255)) return null;
  return ((p[0]! << 24) >>> 0) + (p[1]! << 16) + (p[2]! << 8) + p[3]!;
}

function v6(ip: string): bigint | null {
  let s = ip.toLowerCase().replace(/%.*$/, "");
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (dotted) {
    const n = v4(dotted[1]!);
    if (n === null) return null;
    s = `${s.slice(0, dotted.index)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 2 && fill < 1)) return null;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...tail];
  if (groups.length !== 8) return null;
  let out = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out = (out << 16n) | BigInt(parseInt(g, 16));
  }
  return out;
}

type Net = { v6: false; net: number; bits: number } | { v6: true; net: bigint; bits: number };

export function parseRange(text: string): Net | null {
  const [addr = "", len] = text.split("/");
  const a4 = v4(addr);
  if (a4 !== null) {
    const bits = len === undefined ? 32 : Number(len);
    return Number.isInteger(bits) && bits >= 0 && bits <= 32 ? { v6: false, net: a4, bits } : null;
  }
  const a6 = v6(addr);
  const bits = len === undefined ? 128 : Number(len);
  return a6 !== null && Number.isInteger(bits) && bits >= 0 && bits <= 128 ? { v6: true, net: a6, bits } : null;
}

/** Is this address inside this network? (An IPv4 address written as IPv6, ::ffff:a.b.c.d, is the IPv4 address.) */
export function inRange(ip: string, r: Net): boolean {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (!r.v6) {
    const a = v4(mapped ? mapped[1]! : ip);
    return a !== null && (r.bits === 0 || ((a ^ r.net) >>> (32 - r.bits)) === 0);
  }
  if (mapped) return false;
  const a = v6(ip);
  return a !== null && (r.bits === 0 || ((a ^ r.net) >> BigInt(128 - r.bits)) === 0n);
}

const PARSED: Array<[RangeKind, Net[]]> = RANGE_KINDS.map((k) => [k, HOOK_RANGES[k].ranges.map(parseRange).filter((x): x is Net => x !== null)]);

/** The services whose published webhook networks hold this address. */
export function servicesOf(ip: string): RangeKind[] {
  return PARSED.filter(([, nets]) => nets.some((r) => inRange(ip, r))).map(([k]) => k);
}

export interface Source {
  /** This sender, at any address: "net:<network>" or "svc:<service>:<its webhook id>". */
  key: string;
  /** IPv6: the /48 around it, which is paused when several of its /64 networks sent false events. */
  wide: string | null;
  /** The services whose published networks hold the sender. */
  svcs: RangeKind[];
  /**
   * A service's own network, and nothing names the sender's webhook (Stripe; a GitHub or GitLab request with no id): the
   * owner's real events come from the same source as a stranger's. Such a source is never paused, and only its real events
   * count against its numbers (S3 of the sixth pass).
   */
  shared: boolean;
}

/** The id that a service puts on each delivery of one webhook. Only inside the service's own networks does it mean that. */
const SENDER_ID: Partial<Record<RangeKind, string>> = { github: "x-github-hook-id", gitlab: "x-gitlab-webhook-uuid" };

export function sourceOf(ip: string, headers: { get(name: string): string | null }): Source {
  const svcs = servicesOf(ip);
  const svc = svcs[0];
  if (svc) {
    const id = SENDER_ID[svc] ? (headers.get(SENDER_ID[svc]!) ?? "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 64) : "";
    return { key: `svc:${svc}:${id}`, wide: null, svcs, shared: id === "" };
  }
  const nets = networksOf(ip);
  return { key: `net:${nets[0]}`, wide: nets.length > 1 ? `wide:${nets.at(-1)}` : null, svcs, shared: false };
}

/** Where a service's body names the sender's webhook: Linear's `webhookId`, Sentry's `installation.uuid`. */
const BODY_ID: Partial<Record<RangeKind, (b: { webhookId?: unknown; installation?: { uuid?: unknown } | null }) => unknown>> = { linear: (b) => b.webhookId, sentry: (b) => b.installation?.uuid };

/**
 * Linear and Sentry name the sender's webhook in the body. Only inside the service's own networks does it mean that (there the
 * body is the service's), as GitHub's header does: then a stranger's own webhook there is another source than the owner's.
 */
export function withBodyId(src: Source, body: Uint8Array): Source {
  const svc = src.svcs[0];
  const idOf = svc && BODY_ID[svc];
  if (!src.shared || !idOf || !body.length || body.length > 2_000_000) return src;
  try {
    const id = String(idOf(JSON.parse(new TextDecoder().decode(body)) as Parameters<typeof idOf>[0]) ?? "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);
    return id ? { ...src, key: `svc:${svc}:${id}`, shared: false } : src;
  } catch {
    return src;
  }
}

// ---------------------------------------------------------------- what one Worker copy learned

/** How long a source is refused at one address after its n-th false event there: 1 minute (`first`), doubled each time, at most 1 hour. */
export const pauseMs = (n: number, first = 60_000): number => Math.min(3_600_000, first * 2 ** Math.max(0, n - 1));
/** IPv6: after false events from this many /64 networks of one /48, the whole /48 is paused at that address. */
export const WIDE_AFTER = 4;
/** A session that is closed: after this many requests of one source in one minute, this copy answers for the mailbox for a minute. */
export const CLOSED_AFTER = 10;

/** What the helper (or the mailbox) said about one request. */
export type Verdict = "real" | "false" | "duplicate" | "none" | "closed" | "refused";

/** What the mailbox tells the Worker with its answer. */
export interface Learned {
  /** The kind of the webhook (SIGNING_KINDS). */
  kind: string;
  /** Until then, only the networks that the service publishes may send to this webhook (0: any network). */
  strict: number;
  verdict: Verdict;
  /** This source is refused at this address until then. */
  pause?: number;
  /** IPv6: its /48 is refused at this address until then. */
  widePause?: number;
  /** Every webhook of this person is over a limit of the day until then. */
  full?: number;
}

interface Seen {
  /** Refused at this address until then (the mailbox decides it: it keeps the number of false events for all Worker copies). */
  until: number;
  at: number;
  /** Requests of this minute that heard "closed"; this copy answers for the mailbox until `closedUntil`. */
  minute: number;
  closed: number;
  closedUntil: number;
  answer?: HookAnswer;
}

const MAX = 20_000;
const HOOK_KEEP_MS = 3_600_000;

export class HookGate {
  private hooks = new Map<string, { code: string; kind: string; strict: number; seen: number }>();
  private srcs = new Map<string, Seen>();
  private full = new Map<string, number>();
  private told = new Map<string, { n: number; first: boolean }>();

  /** The owner's code of a webhook address, when this copy knows the address. */
  codeOf(hash: string, now = Date.now()): string | null {
    const h = this.hooks.get(hash);
    return h && now - h.seen < HOOK_KEEP_MS ? h.code : null;
  }

  /** The kind of a webhook address, when this copy knows the address. */
  kindOf(hash: string, now = Date.now()): string | null {
    const h = this.hooks.get(hash);
    return h && now - h.seen < HOOK_KEEP_MS ? h.kind : null;
  }

  /** A refusal that this copy can give alone, or null: then the request goes on to the mailbox. */
  before(hash: string, src: Source, now = Date.now()): { why: "outside" | "paused" | "closed" | "full"; answer: HookAnswer } | null {
    let h = this.hooks.get(hash);
    if (h && now - h.seen >= HOOK_KEEP_MS) {
      this.hooks.delete(hash);
      h = undefined;
    }
    const kind = h?.kind ?? "hmac-sha256";
    const full = h ? (this.full.get(h.code) ?? 0) : 0;
    if (full > now) return { why: "full", answer: limitAnswer(kind, (full - now) / 1000, FULL) };
    if (h && h.strict > now && STRICT_KINDS.includes(h.kind) && !(src.svcs as string[]).includes(h.kind)) return { why: "outside", answer: outsideAnswer(h.kind) };
    const until = Math.max(this.srcs.get(`${hash}|${src.key}`)?.until ?? 0, src.wide ? (this.srcs.get(`${hash}|${src.wide}`)?.until ?? 0) : 0);
    if (until > now) return { why: "paused", answer: limitAnswer(kind, (until - now) / 1000, paused(until)) };
    const s = this.srcs.get(`${hash}|${src.key}`);
    if (s?.answer && s.closedUntil > now) return { why: "closed", answer: s.answer };
    return null;
  }

  /** What the mailbox answered for one request of this source. */
  after(hash: string, code: string, src: Source, learned: Learned, answer: HookAnswer, now = Date.now()): void {
    if (this.hooks.size > MAX / 4) this.hooks.clear();
    this.hooks.set(hash, { code, kind: learned.kind, strict: learned.strict, seen: now });
    if (learned.full) this.full.set(code, learned.full);
    const s = this.seen(`${hash}|${src.key}`, now);
    if (learned.pause && learned.pause > s.until) [s.until, s.at] = [learned.pause, now];
    if (learned.widePause && src.wide) {
      const w = this.seen(`${hash}|${src.wide}`, now);
      if (learned.widePause > w.until) [w.until, w.at] = [learned.widePause, now];
    }
    if (learned.verdict === "closed") {
      const minute = Math.floor(now / 60_000);
      if (s.minute !== minute) [s.minute, s.closed] = [minute, 0];
      if (++s.closed >= CLOSED_AFTER) [s.closedUntil, s.answer] = [now + 60_000, answer];
    } else if (learned.verdict === "real") [s.closedUntil, s.answer] = [0, undefined];
  }

  /** One more request that this copy refused alone. Returns how many to tell the mailbox now (the first one, then each 25th). */
  tally(hash: string): number {
    const t = this.told.get(hash) ?? { n: 0, first: true };
    if (this.told.size > MAX / 4) this.told.clear();
    this.told.set(hash, t);
    t.n += 1;
    if (!t.first && t.n < 25) return 0;
    const n = t.n;
    [t.n, t.first] = [0, false];
    return n;
  }

  private seen(key: string, now: number): Seen {
    let s = this.srcs.get(key);
    if (s) return s;
    if (this.srcs.size >= MAX) {
      for (const [k, x] of this.srcs) if (x.until < now && x.closedUntil < now && now - x.at > 86_400_000) this.srcs.delete(k);
      if (this.srcs.size >= MAX) this.srcs.clear();
    }
    s = { until: 0, at: now, minute: 0, closed: 0, closedUntil: 0 };
    this.srcs.set(key, s);
    return s;
  }
}

const FULL = "the webhooks of this person got too many events today. They work again at 00:00 UTC. Nothing was delivered.";
export const paused = (until: number): string =>
  `this network sent events with a wrong signature to this webhook, so it is paused here until ${new Date(until).toISOString().slice(0, 19)}Z. Nothing was delivered.`;
