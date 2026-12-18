// Requests per network and day, counted before any mailbox opens. Each isolate counts in memory and tells the Directory a
// sum now and then (about 50 times before a limit is reached), so a normal request costs nothing extra. One address goes to
// one Cloudflare location with few isolates: a flood meets its limit there, a little late at worst.
import { CLOSE, type Limits } from "@peerlink/protocol";
import { closeReason, learn, levelNow, modeOf, stepNow, unknownShare, type Level } from "./month.ts";
import { nets as networks, stats } from "./shards.ts";
import { countHash, ipHash, netFactor, utcDay, type Env } from "./util.ts";

interface Count {
  /** Requests in this isolate today. */
  n: number;
  /** Of them, told to the Directory. */
  sent: number;
  /** The Directory's sum of all isolates at the last answer. */
  known: number;
  over: boolean;
}

let day = "";
let counts = new Map<string, Count>();
/** Networks in memory: a flood from very many of them must not fill it. */
const MAX_NETWORKS = 30_000;

/**
 * Count one request. "all" or "unknown": this network reached that limit today. `nets`: networksOf(ip). `passed`: it came
 * with the pass of a registered code.
 */
export function countRequest(env: Env, ctx: ExecutionContext, ip: string, nets: string[], passed: boolean, limits: Limits): "all" | "unknown" | null {
  const today = utcDay();
  if (day !== today) [day, counts] = [today, new Map()];
  if (counts.size > MAX_NETWORKS) counts = new Map([...counts].filter(([, c]) => c.over));
  const kinds: Array<["all" | "unknown", number]> = [];
  if (limits.networkRequestsPerDay > 0) kinds.push(["all", limits.networkRequestsPerDay]);
  if (!passed) kinds.push(["unknown", Math.ceil(limits.unknownRequestsPerDay / unknownShare(stepNow()))]);
  let over: "all" | "unknown" | null = null;
  const tell: Array<{ kind: string; i: number; c: Count; n: number }> = [];
  for (const [kind, limit] of kinds)
    nets.forEach((net, i) => {
      const max = limit * netFactor(i);
      const c = counts.get(`${kind}|${net}`) ?? { n: 0, sent: 0, known: 0, over: false };
      counts.set(`${kind}|${net}`, c);
      c.n += 1;
      if (c.known + c.n - c.sent > max) c.over = true;
      if (c.over) over ??= kind;
      else if (c.n - c.sent >= Math.max(1, Math.ceil(max / 50))) {
        tell.push({ kind, i, c, n: c.n - c.sent });
        c.sent = c.n;
      }
    });
  if (tell.length)
    ctx.waitUntil(
      (async () => {
        const net = await ipHash(env, ip);
        const hashes = net.split(",");
        const sums = await networks(env, net).addRequests(tell.map((t) => ({ k: `req-${t.kind}:${hashes[t.i]}`, n: t.n })));
        tell.forEach((t, j) => (t.c.known = Math.max(t.c.known, sums[j] ?? 0)));
      })().catch(() => {}),
    );
  return over;
}

/**
 * The same for one code, one webhook URL or one chat address: how often it reached its object today, from all networks. Before
 * any object, so what is over the limit costs a Worker request only. true: the limit is reached.
 */
export function countKey(env: Env, ctx: ExecutionContext, kind: "code" | "hook" | "chat" | "chat-look" | "chat-account", key: string, limit: number): boolean {
  const today = utcDay();
  if (day !== today) [day, counts] = [today, new Map()];
  const k = `${kind}|${key}`;
  const c = counts.get(k) ?? { n: 0, sent: 0, known: 0, over: false };
  counts.set(k, c);
  c.n += 1;
  if (c.known + c.n - c.sent > limit) c.over = true;
  if (!c.over && c.n - c.sent >= Math.max(1, Math.ceil(limit / 50))) {
    const n = c.n - c.sent;
    c.sent = c.n;
    ctx.waitUntil(
      (async () => {
        const hash = await countHash(env, kind, key);
        const [sum] = await networks(env, hash).addRequests([{ k: `${kind}:${hash}`, n }]);
        c.known = Math.max(c.known, sum ?? 0);
      })().catch(() => {}),
    );
  }
  return c.over;
}

/**
 * One kind of request of one network (networksOf(ip): its /64, /56 and /48, with 1, 2 and 4 times the number) in this UTC
 * day, for the chat Worker (S5 of the sixth review): counted here in memory, and told to the counters in the keyed form of
 * the network (ipHash) about 50 times before the number, as countRequest does. true: this network is over the number.
 */
export function countNets(env: Env, ctx: ExecutionContext, kind: "chat-miss" | "chat-token" | "chat-register", ip: string, nets: string[], limit: number): boolean {
  const today = utcDay();
  if (day !== today) [day, counts] = [today, new Map()];
  if (counts.size > MAX_NETWORKS) counts = new Map([...counts].filter(([, c]) => c.over));
  let over = false;
  const tell: Array<{ i: number; c: Count; n: number }> = [];
  nets.forEach((net, i) => {
    const max = limit * netFactor(i);
    const c = counts.get(`${kind}|${net}`) ?? { n: 0, sent: 0, known: 0, over: false };
    counts.set(`${kind}|${net}`, c);
    c.n += 1;
    if (c.known + c.n - c.sent > max) c.over = true;
    if (c.over) over = true;
    else if (c.n - c.sent >= Math.max(1, Math.ceil(max / 50))) {
      tell.push({ i, c, n: c.n - c.sent });
      c.sent = c.n;
    }
  });
  if (tell.length)
    ctx.waitUntil(
      (async () => {
        const net = await ipHash(env, ip);
        const hashes = net.split(",");
        const sums = await networks(env, net).addRequests(tell.map((t) => ({ k: `${kind}:${hashes[t.i]}`, n: t.n })));
        tell.forEach((t, j) => (t.c.known = Math.max(t.c.known, sums[j] ?? 0)));
      })().catch(() => {}),
    );
  return over;
}

// ---------------------------------------------------------------- the Worker's own counts, and where the month is

/**
 * A sample, as in the mailboxes: 1 of `every` goes to the counters, with that weight. (A sum in memory would be lost with the
 * isolate, or cost one call for each request of a quiet one.) The answer says where the month is.
 */
export function countWorker(env: Env, ctx: ExecutionContext, kind: "worker_requests" | "rejected_early" | "rate_limited" | "busy" | "outside"): void {
  if (env.STATS === "off") return;
  const every = Math.max(1, Number(env.STATS_EVERY) || (modeOf(env) === "free" ? 20 : 500)) / (kind === "busy" ? 50 : 1);
  if (Math.random() * every >= 1) return;
  ctx.waitUntil(
    Promise.resolve(stats(env).addCounters(utcDay(), { [kind]: every, do_requests: 1 }))
      .then(learn)
      .catch(() => {}),
  );
}

/** One answer for all isolates of a Cloudflare location (the Cache API does nothing on a *.workers.dev address). */
export const LEVEL_URL = "https://month.peerlink.invalid/level";
let asking: Promise<void> | null = null;

/**
 * Where the month is. From memory; an old answer is used once more while a new one is asked. It fails open: when the counters do
 * not answer, everything goes on.
 */
export async function levelFor(env: Env, ctx: ExecutionContext): Promise<Level> {
  if (modeOf(env) === "off") return { ...levelNow(), step: 0 };
  const old = levelNow();
  if (Date.now() < old.fresh) return old;
  asking ??= ask(env).finally(() => (asking = null));
  if (old.fresh && Date.now() < old.until) ctx.waitUntil(asking);
  else await asking;
  return Date.now() < levelNow().until ? levelNow() : { ...levelNow(), step: 0 };
}

async function ask(env: Env): Promise<void> {
  const cache = (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  try {
    const hit = (await (await cache?.match(LEVEL_URL))?.json()) as Level | undefined;
    if (hit && Date.now() < hit.fresh) return learn(hit);
  } catch {
    /* ask the counters */
  }
  try {
    const l = (await stats(env).level()) as Level;
    learn(l);
    await cache?.put(LEVEL_URL, Response.json(l, { headers: { "cache-control": `max-age=${Math.max(1, Math.floor((l.fresh - Date.now()) / 1000))}` } }));
  } catch {
    // (Not for each request again: once a minute.)
    learn({ ...levelNow(), step: stepNow(), until: Math.max(levelNow().until, Date.now() + 60_000), fresh: Date.now() + 60_000 });
  }
}

/** A connection that the Worker answers alone, so it costs no object: the helper gets the reason as the close of a WebSocket. */
export function refuseSocket(reason = closeReason()): Response {
  const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
  server.accept();
  server.close(CLOSE.RATE_LIMITED, reason);
  return new Response(null, { status: 101, webSocket: client });
}
