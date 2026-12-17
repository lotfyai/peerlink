// peerlink's door for chat apps: one remote MCP server address for each coding session ("peerlink mcp start").
//
//   POST /s/<address id>          MCP, only with a token of the sign-in (mcp.ts, tools.ts)
//   /.well-known/..., /oauth/...  the sign-in protocol (signin.ts, workers-oauth-provider)
//   /f/<link>                     one file for the session, or from it (files.ts)
//   /authorize                    the page with the number that the owner picks in the session
//
// Texts are here in memory for the time of one request: a question is sealed to the owner's key at once, and an answer
// opens only with the key inside the app's token. Nothing readable is stored or logged.
import { DOOR, doorUrl, type Env, type Props } from "./door.ts";
import { LINK, fileRoute } from "./files.ts";
import { handleMcp } from "./mcp.ts";
import { addressPage, endPage } from "./page.ts";
import { authorize, challenge, endGrant, isKnown, protocolRoutes, resourceMetadata, server } from "./signin.ts";

const tooMany = (): Response => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "content-type": "application/json", "retry-after": "60" } });

async function limited(env: Env, key: string): Promise<boolean> {
  return env.RL ? !(await env.RL.limit({ key })).success : false;
}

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

  const door = /^\/s\/([^/]+)\/?$/.exec(p)?.[1];
  if (door !== undefined) {
    if (!DOOR.test(door) || p.endsWith("/")) return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
    if (req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html")) return addressPage(doorUrl(env, door));
    if (foreignOrigin(req, env)) return new Response(JSON.stringify({ error: "forbidden_origin" }), { status: 403, headers: { "content-type": "application/json" } });
    // (By address, not by network: all people of one chat company come from the same few networks.)
    if (await limited(env, `door:${door}`)) return tooMany();
    const token = /^Bearer (\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!token) return challenge(env, door, false);
    const t = await server(env, door).validateToken<Props>(doorUrl(env, door), token, env);
    if (!t || t.props.door !== door) return challenge(env, door, true);
    return handleMcp(req, env, t.props, () => ctx.waitUntil(endGrant(env, t.props).catch(() => {})));
  }

  const meta = /^\/\.well-known\/oauth-protected-resource\/s\/([^/]+)$/.exec(p)?.[1];
  if (meta !== undefined) return DOOR.test(meta) && req.method === "GET" ? resourceMetadata(env, meta) : new Response(null, { status: 404 });

  const link = LINK.exec(p);
  if (link) return (await limited(env, `file:${ip}`)) ? tooMany() : fileRoute(req, env, link[1]!, link[2]);

  if (p === "/authorize" || p === "/authorize/wait") return (await limited(env, `page:${ip}`)) ? tooMany() : authorize(req, env);
  if (p.startsWith("/.well-known/oauth-authorization-server") || p.startsWith("/oauth/")) return protocolRoutes(req, env, ctx);
  if (p === "/" && req.method === "GET") return endPage("peerlink for chat apps", "This server connects a chat app to one coding session. In a coding session with peerlink, type: peerlink mcp", 200);
  return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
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
