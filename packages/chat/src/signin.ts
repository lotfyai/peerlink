// The sign-in (OAuth 2.1) of ONE chat app to one address. The protocol is Cloudflare's workers-oauth-provider. What is ours:
// there is no account and no password here. The address is the secret (128 random bits), the person made it a moment ago
// ("peerlink mcp start"), and it takes ONE sign-in, for ever: after that a copy of the address opens nothing. The app
// reaches no session by the sign-in: the person shares each session with it, in that session.
import { AuthorizationError, CimdFetchError, OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider";
import { chatAppName, knownChatHost, openChatFirst, openCalledName, type ChatFirst } from "@peerlink/protocol";
import { ADDR, addrOf, addrUrl, hashOf, newApp, sharedUrl, type AddrInfo, type Env, type Props } from "./door.ts";
import { addrOfTyped } from "./code.ts";
import { REVIEW_ADDR, isReviewCode } from "./review.ts";
import { askPage, codePage, connectedPage, endPage, type Who } from "./page.ts";

export const SCOPE = "session";
const SCOPES = [SCOPE, "offline_access"];
const DAY_S = 24 * 3600;

export const isKnown = knownChatHost;

/**
 * The sign-in server for one address: its tokens are good for this address only. `null`: the shared address (door.ts
 * sharedUrl), whose tokens are good there only, each for the address of its sign-in.
 */
export function server(env: Env, addr: string | null): OAuthAuthorizationServer<Env> {
  return new OAuthAuthorizationServer<Env>({
    issuer: env.ISSUER,
    resources: [addr === null ? sharedUrl(env) : addrUrl(env, addr)],
    scopesSupported: SCOPES,
    clientIdMetadataDocumentEnabled: true,
    clientRegistrationEndpoint: "/oauth/register",
    accessTokenTTL: 3600,
    // An app that does not come for 90 days must connect again, with a new address (the relay forgets it then too).
    refreshTokenTTL: 90 * DAY_S,
    refreshTokenIdleTTL: 90 * DAY_S,
    clientRegistrationTTL: 90 * DAY_S,
    // Never a token, a code or an address in a log.
    onError: ({ code, status }) => console.warn(`sign-in: ${status} ${code}`),
  });
}

/** Metadata and registration are the same for every address. */
const ANY_ADDR = "A".repeat(22);

/**
 * Which address a token request is for: its "resource". A request that names none: the grant of its code or refresh token
 * says it (the sign-in records are kept under the HASH of the address, so the code itself does not hold the address).
 */
async function addrOfForm(req: Request, env: Env): Promise<string | null> {
  const f = new URLSearchParams(await req.clone().text());
  if (f.get("resource") === sharedUrl(env)) return null;
  const named = addrOf(env, f.get("resource"));
  if (named) return named;
  const [user, grant] = (f.get("code") ?? f.get("refresh_token") ?? f.get("token") ?? "").split(":");
  if (!user || !grant || !/^[0-9a-f]{64}$/.test(user) || !/^[A-Za-z0-9_-]{1,64}$/.test(grant)) return ANY_ADDR;
  const g = (await env.OAUTH_KV.get(`grant:${user}:${grant}`, { type: "json" }).catch(() => null)) as { resource?: unknown } | null;
  if (g?.resource === sharedUrl(env)) return null;
  return addrOf(env, typeof g?.resource === "string" ? g.resource : null) ?? ANY_ADDR;
}

export async function protocolRoutes(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const addr = req.method === "POST" && new URL(req.url).pathname === "/oauth/token" ? await addrOfForm(req, env) : ANY_ADDR;
  return server(env, addr).fetch(req, env, ctx);
}

/** RFC 9728: where the sign-in for this address (null: the shared one) is. It does not say whether the address is open. */
export const resourceMetadata = (env: Env, addr: string | null): Response =>
  new Response(JSON.stringify({ resource: addr === null ? sharedUrl(env) : addrUrl(env, addr), authorization_servers: [env.ISSUER], scopes_supported: [SCOPE], bearer_methods_supported: ["header"], resource_name: "peerlink: coding sessions" }), {
    headers: { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "max-age=3600" },
  });

export const challenge = (env: Env, addr: string | null, bad: boolean): Response =>
  new Response(JSON.stringify({ error: bad ? "invalid_token" : "unauthorized" }), {
    status: 401,
    headers: { "content-type": "application/json", "cache-control": "no-store", "www-authenticate": `Bearer resource_metadata="${env.ISSUER}/.well-known/oauth-protected-resource/${addr === null ? "mcp" : `m/${addr}`}", scope="${SCOPE}"${bad ? ', error="invalid_token"' : ""}` },
  });

// ---------------------------------------------------------------- the pages

const NOT_OPEN = (): Response => endPage("This address is not open", "It works for 24 hours, or it is not complete. Ask for a new one. For your own coding sessions, type in one of them: peerlink mcp start", 404);
/** One text for every case of an address that an app signed in with: a minute later, a year later, the same app, another one. */
const USED = (): Response => endPage("This address was used already", "An address lets one chat app in, one time. Ask for a new one. For your own coding sessions, type in one of them: peerlink mcp. It shows who is connected.", 403);
const CLOSED = (): Response => endPage("No coding session is open", "The computer that made this code must have one coding session open. Ask its owner to open one, then connect again in the chat app: the code still works.", 409);
const TOO_OFTEN = (): Response => endPage("This address was opened too often today", "Ask for a new one. For your own coding sessions, type in one of them: peerlink mcp start", 429);

/** Why this address lets no app in now, as a page; null: it does. */
function shut(d: AddrInfo | null): Response | null {
  if (!d) return NOT_OPEN();
  if (d.used) return USED();
  if (!d.takes) return NOT_OPEN();
  if (d.closed) return CLOSED();
  return null;
}

const refused = (e: unknown): string | null => /(?:^|: )(rate_limited|door_used|door_shut|session_closed|not_found|unknown_code|mcp_off): /.exec(e instanceof Error ? e.message : String(e))?.[1] ?? null;

export async function authorize(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  try {
    if (req.method === "GET") return await ask(req, env, url);
    if (req.method === "POST") return await start(req, env);
    return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  } catch (e) {
    // The library says where a problem may go: back to the app, or only on this page.
    if (e instanceof AuthorizationError) return e.redirectTo ? new Response(null, { status: 302, headers: { location: e.redirectTo } }) : endPage("This did not work", "The page is too old, or it was opened in another browser. Start again in the chat app.", 400);
    if (e instanceof CimdFetchError) return endPage("This app could not be checked", "The chat app did not say who it is. Start again in the chat app.", 400);
    throw e;
  }
}

/** Looks at an address. A page: nobody can sign in. */
async function look(env: Env, addr: string): Promise<AddrInfo | Response> {
  let info: AddrInfo | null;
  try {
    info = await env.RELAY.look(hashOf(addr));
  } catch (e) {
    if (refused(e) === "rate_limited") return TOO_OFTEN();
    if (refused(e)) return NOT_OPEN();
    throw e;
  }
  return shut(info) ?? info!;
}

async function ask(req: Request, env: Env, url: URL): Promise<Response> {
  // The shared address: the person names their address at the next step, with the code or the address itself.
  if (url.searchParams.get("resource") === sharedUrl(env)) {
    const oauth = server(env, null).getOAuthApi(env);
    const request = await oauth.parseAuthRequest(req);
    const who = whoIs(await oauth.describeConsent(request));
    const consent = await oauth.beginConsent(request);
    return codePage(who, consent.handle, consent.headers);
  }
  const addr = addrOf(env, url.searchParams.get("resource"));
  if (!addr) return endPage("This address is not complete", "Copy the whole address again.", 400);
  const oauth = server(env, addr).getOAuthApi(env);
  const request = await oauth.parseAuthRequest(req);
  const d = await oauth.describeConsent(request);
  const info = await look(env, addr);
  if (info instanceof Response) return info;
  const consent = await oauth.beginConsent(request);
  return askPage(whoIs(d), info.account, openChatFirst(addr, info.first), consent.handle, consent.headers);
}

/** Who asks: only what the sign-in checked (where the app's sign-in goes back to), never the name that the app says. */
const whoIs = (d: { redirectHost: string; redirectIsLoopback: boolean }): Who => ({ host: d.redirectHost, loopback: d.redirectIsLoopback, known: isKnown(d.redirectHost), sender: chatAppName(d.redirectHost, d.redirectIsLoopback) });

/** "Connect" was pressed: the app is in, and the session that made the address shows it. */
async function start(req: Request, env: Env): Promise<Response> {
  const form = await req.clone().formData();
  const handle = String(form.get("handle") ?? "");
  const any = server(env, ANY_ADDR).getOAuthApi(env);
  const ok = await any.approveConsent(req, handle, { scope: SCOPES });
  const shared = ok.request.resource === sharedUrl(env);
  let addr = shared ? null : addrOf(env, ok.request.resource ?? null);
  let use = async (): Promise<void> => {};
  if (shared) {
    const said = String(form.get("code") ?? "").slice(0, 200);
    // The review account (review.ts): only the sample sessions of this Worker. No relay, no person's account.
    if (isReviewCode(env, said)) {
      const oauth = server(env, null).getOAuthApi(env);
      const who = whoIs(await oauth.describeConsent(ok.request));
      const props: Props = { addr: REVIEW_ADDR, app: "review", key: "", pk: "", review: true };
      const { redirectTo } = await oauth.completeAuthorization({ request: ok.request, userId: hashOf(REVIEW_ADDR), metadata: { app: "review" }, scope: ok.request.scope, props, revokeExistingGrants: false });
      return connectedPage(who, null, redirectTo, ok.headers, { review: true });
    }
    // The code or the address that the person typed. Nothing: the page again, with a new handle (the old one is used).
    const typed = await addrOfTyped(env, said);
    if (!typed) {
      const oauth = server(env, null).getOAuthApi(env);
      const again = await oauth.beginConsent(ok.request);
      const headers = new Headers(again.headers);
      for (const c of ok.headers.getSetCookie()) headers.append("set-cookie", c);
      return codePage(whoIs(await oauth.describeConsent(ok.request)), again.handle, headers, true);
    }
    addr = typed.addr;
    use = typed.use;
  }
  if (!addr) return endPage("This address is not complete", "Start again in the chat app.", 400);
  const oauth = server(env, shared ? null : addr).getOAuthApi(env);
  const who = whoIs(await oauth.describeConsent(ok.request));
  const info = await look(env, addr);
  if (info instanceof Response) return info;
  const first: ChatFirst | null = openChatFirst(addr, info.first);
  // (The name that the person typed at the start, "mcp start mostafa": the page after the sign-in says it.)
  const called = openCalledName(addr, info.first);
  const hash = hashOf(addr);
  let app: string;
  let key: string;
  let pk: string;
  try {
    pk = await env.RELAY.ownerPk(hash);
    const a = await newApp(pk, { host: who.loopback ? "" : who.host, local: who.loopback }, addr);
    key = a.key;
    app = (await env.RELAY.letIn(hash, { keyHash: a.keyHash, host: who.loopback ? "an app on a computer" : who.host, known: who.known, box: a.box })).app;
  } catch (e) {
    // Another app was faster, the 24 hours ended, or the session closed in this moment.
    switch (refused(e)) {
      case "door_used":
        return USED();
      case "session_closed":
        return CLOSED();
      case "door_shut":
      case "not_found":
      case "unknown_code":
      case "mcp_off":
        return NOT_OPEN();
      case "rate_limited":
        return /chat apps for one account/.test((e as Error).message) ? endPage("Too many chat apps", "10 chat apps are connected, the most for one account. The owner disconnects one in a coding session: peerlink mcp", 429) : TOO_OFTEN();
      default:
        throw e;
    }
  }
  const props: Props = { addr, app, key, pk };
  // (A code is used once: the app is in now.)
  await use().catch(() => {});
  // The sign-in records are kept under the hash of the address.
  const { redirectTo } = await oauth.completeAuthorization({ request: ok.request, userId: hash, metadata: { app }, scope: ok.request.scope, props, revokeExistingGrants: false });
  // (A page that goes on by itself: a form that redirects to another site is stopped by its own "form-action 'self'".)
  return connectedPage(who, first, redirectTo, ok.headers, { account: info.account, called });
}

async function revoke(env: Env, addr: string, only?: string): Promise<number> {
  const oauth = server(env, addr).getOAuthApi(env);
  const user = hashOf(addr);
  let n = 0;
  let cursor: string | undefined;
  do {
    const l = await oauth.listUserGrants(user, cursor ? { cursor } : {});
    for (const g of l.items)
      if (only === undefined || (g.metadata as { app?: string } | null)?.app === only) {
        await oauth.revokeGrant(g.id, user);
        n += 1;
      }
    cursor = l.cursor;
  } while (cursor);
  return n;
}

/** The owner disconnected this app (the relay said so at a call): its sign-in records here go too. */
export const endGrant = (env: Env, p: Props): Promise<number> => revoke(env, p.addr, p.app);

/**
 * "POST /m/<address id>/end": the person's helper calls it after "peerlink mcp stop" and at uninstall. It deletes the sign-in
 * records (grants and tokens) of an address that the relay does not know any more. For an address that still exists it does
 * nothing, so it needs no token: nobody can disconnect another person's chat app with it.
 */
export async function endAddress(env: Env, addr: string): Promise<Response> {
  if (!ADDR.test(addr)) return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
  const known = await env.RELAY.exists(hashOf(addr));
  const deleted = known ? 0 : await revoke(env, addr);
  return new Response(JSON.stringify({ ok: true, deleted }), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
