// Requests per network and day, counted before any mailbox opens. Each isolate counts in memory and tells the Directory a
// sum now and then (about 50 times before a limit is reached), so a normal request costs nothing extra. One address goes to
// one Cloudflare location with few isolates: a flood meets its limit there, a little late at worst.
import type { Limits } from "@peerlink/protocol";
import { nets as networks } from "./shards.ts";
import { ipHash, netFactor, utcDay, type Env } from "./util.ts";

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
  if (!passed) kinds.push(["unknown", limits.unknownRequestsPerDay]);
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
