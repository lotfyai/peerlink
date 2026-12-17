// The relay with a meter, for the load test only (load/run.ts). It counts each call to a Durable Object and each row
// written, and it can give every shared object a small speed ("OBJECT_RPS"): a Mac cannot reach Cloudflare's limit of about
// 1,000 requests a second for one object, so the test makes the limit smaller instead, and shows what happens at it.
import relay, { ChatDoor, Directory as RealDirectory, Mailbox as RealMailbox } from "../src/index.ts";
import type { Env } from "../src/util.ts";

type LoadEnv = Env & { OBJECT_RPS?: string };
type AnyFn = (...a: unknown[]) => unknown;

const calls = new Map<string, number>();
const rows = new Map<string, number>();
const add = (m: Map<string, number>, k: string, n = 1) => m.set(k, (m.get(k) ?? 0) + n);
let waitedMs = 0;
let refused = 0;
let warming = false;

/** When each shared object is free again (OBJECT_RPS). */
const free = new Map<string, number>();
async function turn(name: string, rps: number): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, free.get(name) ?? 0);
  if (at - now > 5000) {
    refused += 1;
    throw Object.assign(new Error("Durable Object is overloaded. Too many requests queued."), { overloaded: true });
  }
  free.set(name, at + 1000 / rps);
  if (at > now) {
    waitedMs += at - now;
    await new Promise((r) => setTimeout(r, at - now));
  }
}

function metered<T extends object>(ns: T, kind: string, rps: number): T {
  return new Proxy(ns, {
    get(t, p) {
      const v = Reflect.get(t, p) as unknown;
      if (p !== "getByName") return typeof v === "function" ? (v as AnyFn).bind(t) : v;
      return (name: string) => {
        const stub = (v as AnyFn).call(t, name) as object;
        return new Proxy(stub, {
          get(s, m) {
            const f = Reflect.get(s, m) as unknown;
            if (typeof f !== "function") return f;
            // (An RPC method is a stub itself: it must be called as a method, never with "apply".)
            const run = (a: unknown[]) => (s as Record<string, AnyFn>)[String(m)]!(...a);
            return (...a: unknown[]) => {
              add(calls, `${kind}${kind === "DIRECTORY" ? ` ${name}` : ""} ${String(m)}`);
              if (!rps || warming) return run(a);
              return turn(name, rps).then(() => run(a));
            };
          },
        });
      };
    },
  });
}

const meteredEnv = (env: LoadEnv): Env => ({ ...env, MAILBOX: metered(env.MAILBOX, "MAILBOX", 0), DIRECTORY: metered(env.DIRECTORY, "DIRECTORY", Number(env.OBJECT_RPS ?? 0)) });

function countRows(sql: SqlStorage, kind: string): SqlStorage {
  return new Proxy(sql, {
    get(t, p) {
      const v = Reflect.get(t, p) as unknown;
      if (p !== "exec") return typeof v === "function" ? (v as AnyFn).bind(t) : v;
      return (q: string, ...a: unknown[]) => {
        const c = (v as AnyFn).call(t, q, ...a) as { rowsWritten: number };
        if (c.rowsWritten) add(rows, kind, c.rowsWritten);
        return c;
      };
    },
  });
}

export class Mailbox extends RealMailbox {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, meteredEnv(env));
    this.sql = countRows(this.sql, "mailboxes");
  }
}
export class Directory extends RealDirectory {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, meteredEnv(env));
    const self = this as unknown as { sql: SqlStorage };
    self.sql = countRows(self.sql, "directory");
  }
}
export { ChatDoor };

export default {
  async fetch(req: Request, env: LoadEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/__load/warm") {
      // A relay that is in use: every object of the Directory took its rows already (one time for each, src/directory.ts).
      warming = true;
      const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
      const c32 = "0123456789abcdefghjkmnpqrstvwxyz";
      await Promise.all(hex.map((x) => env.DIRECTORY.getByName(`k-${x}`).getHook("none")));
      await Promise.all(hex.map((x) => env.DIRECTORY.getByName(`n-${x}`).nameOwner("none")));
      for (const a of c32) await Promise.all([...c32].map((b) => env.DIRECTORY.getByName(`c-${a}${b}`).getUsername("none")));
      warming = false;
      return new Response("warm");
    }
    if (url.pathname === "/__load") {
      const out = { calls: Object.fromEntries([...calls].sort((a, b) => b[1] - a[1])), rows: Object.fromEntries(rows), waitedMs: Math.round(waitedMs), refused };
      if (url.searchParams.has("reset")) {
        for (const m of [calls, rows]) m.clear();
        [waitedMs, refused] = [0, 0];
      }
      return Response.json(out);
    }
    // Every simulated person has an own network. (Only here: the real relay never believes a client about it.)
    const ip = req.headers.get("x-load-ip") ?? url.searchParams.get("loadip");
    if (ip) {
      url.searchParams.delete("loadip");
      const headers = new Headers(req.headers);
      headers.set("cf-connecting-ip", ip);
      req = new Request(url, new Request(req, { headers }));
    }
    return relay.fetch(req as Request<unknown, IncomingRequestCfProperties>, meteredEnv(env), ctx);
  },
} satisfies ExportedHandler<LoadEnv>;
