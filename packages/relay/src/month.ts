// The soft stop: the relay stays inside what its Cloudflare plan includes, and slows down in a fixed order before that ends.
// All amounts and steps are here.
//
//   BUDGET       "paid-included" (Workers Paid, by the month), "free" (Workers Free, by the UTC day) or "off"
//   BILLING_DAY  the day on which the paid month starts (Cloudflare dashboard > Billing), 1 to 31
//   EXTRA_USD    dollars above the paid plan that the relay may use before it slows down; 0: none
//
// The sum is an estimate: the objects report a sample of what they do (STATS_EVERY). A spending limit in the Cloudflare
// dashboard is the hard end behind it; there everything stops, so this one must come first.
import type { Env } from "./util.ts";

export type Metric = "worker_requests" | "object_requests" | "gb_seconds" | "rows_written";

/** Included, and the price in dollars of one more (Cloudflare's price pages, 2026-12-17). */
const PAID: Record<Metric, { has: number; usd: number }> = {
  worker_requests: { has: 10_000_000, usd: 0.3 / 1e6 },
  object_requests: { has: 1_000_000, usd: 0.15 / 1e6 },
  gb_seconds: { has: 400_000, usd: 12.5 / 1e6 },
  rows_written: { has: 50_000_000, usd: 1 / 1e6 },
};
const FREE: Record<Metric, { has: number; usd: number }> = {
  worker_requests: { has: 100_000, usd: 0 },
  object_requests: { has: 100_000, usd: 0 },
  gb_seconds: { has: 13_000, usd: 0 },
  rows_written: { has: 100_000, usd: 0 },
};

/**
 * What ends at which percent: strangers and sign-ups first, messages between contacts last.
 *   50  the operator hears it
 *   70  + no messages from strangers, few new people from one network, and a tenth of the requests without a pass
 *   85  + no new people and nobody who signed up in the last 3 days, no new files, one person has a quarter of the daily amounts,
 *         and a fiftieth of the requests without a pass. So the last part is for people who were here already.
 *   95  + no webhook events and no messages of chat apps
 *   98  + no new messages and no new connections. (The sum is a sample: the last 2% are its margin.)
 * The same steps count for one UTC day, which can use at most DAY_PART of the month: an attack, or a fault in peerlink, stops the
 * service for the rest of a day and never for the rest of a month. A normal day is a thirtieth.
 */
export const DAY_PART = 1 / 5;
/** Webhooks and chat apps together can use at most this part of a day: their senders are no people, and have no network of their own. */
export const OUTSIDE_PART = 0.3;
export const STEPS = [50, 70, 85, 95, 98] as const;
export type Step = 0 | (typeof STEPS)[number];
export const STRANGERS: Step = 70;
export const NEW_PEOPLE: Step = 85;
export const FILES: Step = 85;
export const LESS_FOR_ONE: Step = 85;
/** Requests with no pass of a registered code, for one network: an attacker mostly has none. */
export const unknownShare = (step: Step): number => (step >= NEW_PEOPLE ? 50 : step >= STRANGERS ? 10 : 1);
export const OUTSIDE: Step = 95;
export const ALL: Step = 98;

export interface Level {
  step: Step;
  /** Percent of the amount, of the metric that is full first. */
  percent: number;
  metric: Metric | "dollars";
  /** Dollars above the plan until now. */
  usd: number;
  /** When the amounts start again (ms). */
  until: number;
  per: "month" | "day";
  /** Webhooks and chat apps used up their part of today. */
  outside: boolean;
  /** This answer is good until then (ms). */
  fresh: number;
}

type Vars = Pick<Env, "BUDGET" | "BILLING_DAY" | "EXTRA_USD" | "PLAN">;

export const modeOf = (env: Vars): "paid-included" | "free" | "off" =>
  env.BUDGET === "off" || env.BUDGET === "free" || env.BUDGET === "paid-included" ? env.BUDGET : env.PLAN === "paid" ? "paid-included" : "free";

const DAY = 86_400_000;

/** The period of `now`: the UTC day, or the month from BILLING_DAY on (in a month without this day: from its last day on). */
export function periodOf(env: Vars, now = Date.now()): { start: number; end: number } {
  if (modeOf(env) !== "paid-included") {
    const start = Math.floor(now / DAY) * DAY;
    return { start, end: start + DAY };
  }
  const n = Math.floor(Number(env.BILLING_DAY ?? "1"));
  const day = n >= 1 && n <= 31 ? n : 1;
  const d = new Date(now);
  const first = (add: number): number => {
    const [y, m] = [d.getUTCFullYear(), d.getUTCMonth() + add];
    return Date.UTC(y, m, Math.min(day, new Date(Date.UTC(y, m + 1, 0)).getUTCDate()));
  };
  return now >= first(0) ? { start: first(0), end: first(1) } : { start: first(-1), end: first(0) };
}

/** The four billed sums out of the relay's counters. An incoming WebSocket message is 1/20 of a request. */
export function usedOf(c: Record<string, number>): Record<Metric, number> {
  const requests = c.do_requests ?? 0; // (alarms too)
  return {
    worker_requests: c.worker_requests ?? 0,
    object_requests: requests + (c.ws_messages ?? 0) / 20,
    // 128 MB for the time of each event: measured for messages of a connection, 100 ms for each request.
    gb_seconds: ((c.do_ms ?? 0) / 1000 + requests * 0.1) * 0.128,
    rows_written: c.rows_written ?? 0,
  };
}

/** Object requests of one day. */
const dayHas = (mode: string, extra: number): number => (mode === "free" ? FREE.object_requests.has : (PAID.object_requests.has + extra / PAID.object_requests.usd) * DAY_PART);
const stepOf = (percent: number): Step => STEPS.filter((s) => percent >= s).pop() ?? 0;

/** `today`: the counters of this UTC day alone (they are in `counters` too). */
export function levelOf(env: Vars, counters: Record<string, number>, now = Date.now(), today: Record<string, number> = {}): Level {
  const mode = modeOf(env);
  const { end } = periodOf(env, now);
  const plan = mode === "free" ? FREE : PAID;
  const extra = mode === "paid-included" ? Math.max(0, Number(env.EXTRA_USD) || 0) : 0;
  const used = usedOf(counters);
  let [percent, metric, usd]: [number, Level["metric"], number] = [0, "object_requests", 0];
  for (const m of Object.keys(plan) as Metric[]) {
    // A flood of refused requests is paid too, but stopping messages would not lower it: an attacker could end the month of
    // everybody. The operator hears about such a day (directory.ts). On the Free plan the day ends with it in any case.
    if (m === "worker_requests" && mode === "paid-included") continue;
    const { has, usd: price } = plan[m];
    usd += Math.max(0, used[m] - has) * price;
    const p = (100 * used[m]) / (has + (price ? extra / price : 0));
    if (p > percent) [percent, metric] = [p, m];
  }
  // Two amounts that are both over the plan share the extra dollars.
  if (extra && (100 * usd) / extra > percent) [percent, metric] = [(100 * usd) / extra, "dollars"];
  let [until, per]: [number, Level["per"]] = [end, mode === "paid-included" ? "month" : "day"];
  if (mode === "paid-included") {
    const d = usedOf(today);
    for (const m of ["object_requests", "gb_seconds", "rows_written"] as const) {
      const p = (100 * d[m]) / ((plan[m].has + extra / plan[m].usd) * DAY_PART);
      // Only when the day is further than the month. (When both are full, the month is the longer one.)
      if (stepOf(p) > stepOf(percent)) [percent, metric, until, per] = [p, m, Math.min(end, (Math.floor(now / DAY) + 1) * DAY), "day"];
    }
  }
  const step = mode === "off" ? 0 : stepOf(percent);
  // Near a step the answer gets old fast. (Isolates with much work also hear it with each report of their counts.)
  const ttl = percent < 40 ? 6 * 3600_000 : percent < 70 ? 3600_000 : 600_000;
  return { step, percent: Math.round(percent * 10) / 10, metric, usd: Math.round(usd * 100) / 100, until, per, outside: mode !== "off" && (today.outside ?? 0) > OUTSIDE_PART * dayHas(mode, extra), fresh: Math.min(now + ttl, until) };
}

export const NONE: Level = { step: 0, percent: 0, metric: "object_requests", usd: 0, until: 0, per: "month", outside: false, fresh: 0 };

// ---------------------------------------------------------------- what this isolate knows

let known: Level = NONE;
export const learn = (l: Level | null | undefined): void => {
  if (l && typeof l.step === "number") known = l;
};
/** The step of now. After the end of the period an old answer says nothing. */
export const stepNow = (now = Date.now()): Step => (now < known.until ? known.step : 0);
export const levelNow = (): Level => known;

/** Do webhooks and chat apps stop now? The level whose day the answer names, or null. */
export function outsideStops(l: Level, now = Date.now()): Level | null {
  if (l.step >= OUTSIDE) return l;
  return l.outside && now < l.until ? { ...l, per: "day", until: (Math.floor(now / DAY) + 1) * DAY } : null;
}

/** For a person: one sentence, the same words for every part of peerlink. The helper finds the day in it. */
export const dayOf = (l: Level): string => new Date(l.until).toISOString().slice(0, 10);
export const sentence = (what: string, l: Level = known): string =>
  `this peerlink server reached its limit for this ${l.per}, so it takes no ${what}. It works again on ${dayOf(l)} at 00:00 UTC`;
/**
 * The close of a connection (at most 123 bytes). The word "today" makes a helper since 0.3.0-rc.10 wait 10 minutes and not 30
 * seconds before it asks again: many of them would use up the Worker's requests.
 */
export const closeReason = (l: Level = known): string => `server limit of this ${l.per} reached; no connections today; again on ${dayOf(l)}`;
