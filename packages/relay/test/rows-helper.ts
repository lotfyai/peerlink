// What an action costs: every row that a mailbox writes (with its index rows, as Cloudflare bills them), every alarm, and
// every billed request. Used by rows.test.ts.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { Mailbox } from "../src/presence.ts";

export interface Cost {
  rows: number;
  requests: number;
  frames: number;
  /** Which statement wrote how many rows. */
  by: Record<string, number>;
}
type Inner = { count: (kind: string, n: number) => void; sql: SqlStorage; cost?: Cost };

/** From now on, everything that this mailbox does is counted. */
export const meter = (code: string): Promise<void> =>
  runInDurableObject(env.MAILBOX.getByName(code), (m: Mailbox) => {
    const i = m as unknown as Inner;
    i.cost = { rows: 0, requests: 0, frames: 0, by: {} };
    if (Object.hasOwn(i, "count")) return;
    let last = "";
    i.count = (kind, n) => {
      const c = i.cost!;
      if (kind === "rows_written") {
        c.rows += n;
        c.by[last || "alarm"] = (c.by[last || "alarm"] ?? 0) + n;
      } else if (kind === "do_requests") c.requests += 1;
      else if (kind === "ws_messages") c.frames += 1;
    };
    const real = i.sql;
    i.sql = new Proxy(real, {
      get: (t, p) => {
        const v = Reflect.get(t, p) as unknown;
        if (p !== "exec") return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        return (q: string, ...a: unknown[]) => {
          last = q.replace(/\s+/g, " ").slice(0, 90);
          try {
            return (v as (...x: unknown[]) => unknown).call(t, q, ...a);
          } finally {
            last = "";
          }
        };
      },
    });
  });
export const cost = (code: string): Promise<Cost> => runInDurableObject(env.MAILBOX.getByName(code), (m: Mailbox) => structuredClone((m as unknown as Inner).cost!));
