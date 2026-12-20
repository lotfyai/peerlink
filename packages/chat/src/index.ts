// peerlink's door for chat apps: a remote MCP server. A person connects a chat app ONE time, with one address, and then
// shares coding sessions with it ("peerlink share with claude chat"). The chat app names the session in each call.
//
//   POST /mcp                     MCP at the shared address (the directory listings): its sign-in asks for the code
//   POST /code                    the one-time code for an address that "peerlink mcp start" made (code.ts)
//   POST /m/<address id>          MCP, only with a token of the sign-in (mcp.ts, tools.ts)
//   POST /m/<address id>/end      deletes the sign-in records of an address that its owner stopped (signin.ts)
//   /.well-known/..., /oauth/...  the sign-in protocol (signin.ts, workers-oauth-provider)
//   /authorize                    the page with the button "Connect"
//   /f/<link>                     one file for a session, or from it (files.ts)
//   /s/<...>                      an address of the version before: one page that says so
//
// Texts are here in memory for the time of one request: a question is sealed to the owner's key at once, and an answer
// opens only with the key inside the app's token. Nothing readable is stored or logged. The relay gets only the hash of
// an address and of a link.
import { ADDR, addrUrl, hashOf, sharedUrl, type Env, type Props } from "./door.ts";
import { makeCode } from "./code.ts";
import { LINK, fileRoute } from "./files.ts";
import { handleMcp } from "./mcp.ts";
import { addressPage, endPage, oldAddressPage, sharedPage } from "./page.ts";
import { authorize, challenge, endAddress, endGrant, isKnown, protocolRoutes, resourceMetadata, server } from "./signin.ts";

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const tooMany = (): Response => json({ error: "rate_limited" }, 429, { "retry-after": "60" });

async function limited(env: Env, key: string): Promise<boolean> {
  return env.RL ? !(await env.RL.limit({ key })).success : false;
}

/**
 * The number of one day for one network (S5 of the sixth review): what cost a storage call for nothing (a made-up address,
 * link, grant or token) and each registration of a chat app. The relay counts it (by the network's keyed form, as for its
 * own requests); this copy of the Worker remembers a network that is over, and refuses it before the next storage call.
 */
type NetKind = "miss" | "token" | "register";
const over = new Map<string, string>();
const today = (): string => new Date().toISOString().slice(0, 10);
const isOver = (kind: NetKind, ip: string): boolean => over.get(`${kind}|${ip}`) === today();
async function count(env: Env, kind: NetKind, ip: string): Promise<boolean> {
  const now = await env.RELAY.net(kind, ip).catch(() => false);
  if (now) {
    if (over.size > 20_000) over.clear();
    over.set(`${kind}|${ip}`, today());
  }
  return now;
}
/** What found nothing: the answers of a route for a made-up address, link, grant or token. */
const missed = (r: Response): boolean => r.status === 400 || r.status === 401 || r.status === 403 || r.status === 404 || r.status === 410;

/** A web page may not speak to the MCP address through its visitor's browser: only ours and those of the known chat apps. */
function foreignOrigin(req: Request, env: Env): boolean {
  const o = req.headers.get("origin");
  if (o === null) return false;
  try {
    return o !== new URL(env.ISSUER).origin && !(new URL(o).protocol === "https:" && isKnown(new URL(o).hostname));
  } catch {
    return true;
  }
}

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const p = url.pathname;
  const ip = req.headers.get("cf-connecting-ip") ?? "unknown";

  const end = /^\/m\/([^/]+)\/end$/.exec(p)?.[1];
  if (end !== undefined) {
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    // (No token: it has the limit of the page. Each call asks the Directory and lists the store: it counts as a miss.)
    if (isOver("miss", ip) || (await limited(env, `page:${ip}`)) || (await count(env, "miss", ip))) return tooMany();
    return endAddress(env, end);
  }

  const addr = /^\/m\/([^/]+)\/?$/.exec(p)?.[1];
  if (addr !== undefined) {
    if (!ADDR.test(addr) || p.endsWith("/")) return json({ error: "not_found" }, 404);
    if (req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html")) return addressPage(addrUrl(env, addr));
    if (foreignOrigin(req, env)) return json({ error: "forbidden_origin" }, 403);
    // (By address, not by network: all people of one chat company come from the same few networks.)
    if (await limited(env, `addr:${addr}`)) return tooMany();
    // No token: 401, and the relay is not called. A made-up token costs one read of the store.
    const token = /^Bearer (\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!token) return challenge(env, addr, false);
    // A token of the sign-in names the hash of its address first: any other one opens nothing, and costs no read of the store.
    if (token.split(":")[0] !== hashOf(addr)) return challenge(env, addr, true);
    // A network whose tokens did not hold too often today: refused before the store is read.
    if (isOver("token", ip)) return tooMany();
    const t = await server(env, addr).validateToken<Props>(addrUrl(env, addr), token, env);
    // A token is good for its own address only.
    if (!t || t.props.addr !== addr) {
      await count(env, "token", ip);
      return challenge(env, addr, true);
    }
    return handleMcp(req, env, t.props, () => ctx.waitUntil(endGrant(env, t.props).catch(() => {})), Number(env.WAIT_MS) || undefined);
  }

  // The shared address: the same MCP, with a token whose sign-in named the person's own address (code.ts).
  if (p === "/mcp") {
    if (req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html")) return sharedPage(sharedUrl(env));
    if (foreignOrigin(req, env)) return json({ error: "forbidden_origin" }, 403);
    const token = /^Bearer (\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!token) return challenge(env, null, false);
    // A token names the hash of its address first: the limit of one address, before the store is read.
    const user = token.split(":")[0] ?? "";
    if (!/^[0-9a-f]{64}$/.test(user)) return challenge(env, null, true);
    if (await limited(env, `addr:${user}`)) return tooMany();
    if (isOver("token", ip)) return tooMany();
    const t = await server(env, null).validateToken<Props>(sharedUrl(env), token, env);
    if (!t || hashOf(t.props.addr) !== user) {
      await count(env, "token", ip);
      return challenge(env, null, true);
    }
    return handleMcp(req, env, t.props, () => ctx.waitUntil(endGrant(env, t.props).catch(() => {})), Number(env.WAIT_MS) || undefined);
  }
  if (p === "/code") return (isOver("miss", ip) || (await limited(env, `page:${ip}`))) ? tooMany() : counted(env, ip, await makeCode(req, env));
  if (p === "/.well-known/oauth-protected-resource/mcp") return req.method === "GET" ? resourceMetadata(env, null) : new Response(null, { status: 404 });

  // One address for each session was the version before. Its tokens open nothing.
  if (/^\/s\/[^/]+\/?$/.test(p)) return req.method === "GET" || req.method === "HEAD" ? oldAddressPage() : json({ error: "gone", message: "This address is from an older peerlink. In a coding session, type: peerlink mcp start" }, 410);

  const meta = /^\/\.well-known\/oauth-protected-resource\/m\/([^/]+)$/.exec(p)?.[1];
  if (meta !== undefined) return ADDR.test(meta) && req.method === "GET" ? resourceMetadata(env, meta) : new Response(null, { status: 404 });

  const link = LINK.exec(p);
  if (link) return (isOver("miss", ip) || (await limited(env, `file:${ip}`))) ? tooMany() : counted(env, ip, await fileRoute(req, env, link[1]!, link[2]));

  if (p === "/authorize") return (isOver("miss", ip) || (await limited(env, `page:${ip}`))) ? tooMany() : counted(env, ip, await authorize(req, env));
  // The sign-in's own routes that write (a registration, a token): the same number for one network as the page. A
  // registration writes a record that is kept 90 days: each one counts in the number of one day, before it is written.
  if (p.startsWith("/oauth/")) {
    if (isOver("miss", ip) || (await limited(env, `oauth:${ip}`))) return tooMany();
    if (p === "/oauth/register" && req.method === "POST" && (isOver("register", ip) || (await count(env, "register", ip)))) return tooMany();
    return counted(env, ip, await protocolRoutes(req, env, ctx));
  }
  if (p.startsWith("/.well-known/oauth-authorization-server")) return protocolRoutes(req, env, ctx);
  if (p === "/" && req.method === "GET") return endPage("peerlink for chat apps", "This server connects a chat app to your coding sessions. In a coding session with peerlink, type: peerlink mcp", 200);
  return json({ error: "not_found" }, 404);
}

/** A route that found nothing counts as a miss of its network (after the answer is known, so a real request is never counted). */
async function counted(env: Env, ip: string, r: Response): Promise<Response> {
  if (missed(r)) await count(env, "miss", ip);
  return r;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(req, env, ctx);
    } catch (e) {
      console.error(`request failed: ${e instanceof Error ? e.name : "error"}`);
      return new Response(JSON.stringify({ error: "server_error" }), { status: 500, headers: { "content-type": "application/json" } });
    }
  },
} satisfies ExportedHandler<Env>;
