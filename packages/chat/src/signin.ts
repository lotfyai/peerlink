// The sign-in (OAuth 2.1) of a chat app to ONE session. The protocol is Cloudflare's workers-oauth-provider. What is ours:
// there is no account and no password here. The person who may say yes sits in the coding session: the page shows a
// number, and the owner picks that number there. Then the owner's helper makes a key for this app alone.
import { AuthorizationError, CimdFetchError, OAuthAuthorizationServer, type AuthRequest } from "@cloudflare/workers-oauth-provider";
import { fromB64url, toB64url, utf8, fromUtf8 } from "@peerlink/protocol";
import { DOOR, doorOf, doorUrl, openGrant, pageKeys, type Env, type Props } from "./door.ts";
import { askPage, endPage, numberPage, type Who } from "./page.ts";

export const SCOPE = "session";
const SCOPES = [SCOPE, "offline_access"];
const DAY_S = 24 * 3600;

/** Where the sign-ins of the known chat apps go back to. (Anybody can have an account there: a known app is no known person.) */
const KNOWN = ["claude.ai", "claude.com", "chatgpt.com", "chat.openai.com", "gemini.google.com", "grok.com", "chat.mistral.ai"];
export const isKnown = (host: string): boolean => KNOWN.some((k) => host === k || host.endsWith(`.${k}`));

/** The sign-in server for one session's address: its tokens are good for this address only. */
export function server(env: Env, door: string): OAuthAuthorizationServer<Env> {
  return new OAuthAuthorizationServer<Env>({
    issuer: env.ISSUER,
    resources: [doorUrl(env, door)],
    scopesSupported: SCOPES,
    clientIdMetadataDocumentEnabled: true,
    clientRegistrationEndpoint: "/oauth/register",
    accessTokenTTL: 3600,
    // An app that does not come for 90 days must ask again (the relay forgets it then too).
    refreshTokenTTL: 90 * DAY_S,
    refreshTokenIdleTTL: 90 * DAY_S,
    clientRegistrationTTL: 90 * DAY_S,
    // Never a token, a code or an address in a log.
    onError: ({ code, status }) => console.warn(`sign-in: ${status} ${code}`),
  });
}

/** Metadata and registration are the same for every address. */
const ANY_DOOR = "A".repeat(22);

/** Which address a token request is for: its "resource", or the code or refresh token (both begin with the address id). */
async function doorOfForm(req: Request, env: Env): Promise<string> {
  const f = new URLSearchParams(await req.clone().text());
  const named = doorOf(env, f.get("resource"));
  if (named) return named;
  const id = (f.get("code") ?? f.get("refresh_token") ?? f.get("token") ?? "").split(":")[0]!;
  return DOOR.test(id) ? id : ANY_DOOR;
}

export async function protocolRoutes(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const door = req.method === "POST" && new URL(req.url).pathname === "/oauth/token" ? await doorOfForm(req, env) : ANY_DOOR;
  return server(env, door).fetch(req, env, ctx);
}

/** RFC 9728: where the sign-in for this address is. It does not say whether the address is open. */
export const resourceMetadata = (env: Env, door: string): Response =>
  new Response(JSON.stringify({ resource: doorUrl(env, door), authorization_servers: [env.ISSUER], scopes_supported: [SCOPE], bearer_methods_supported: ["header"], resource_name: "peerlink: one coding session" }), {
    headers: { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "max-age=3600" },
  });

export const challenge = (env: Env, door: string, bad: boolean): Response =>
  new Response(JSON.stringify({ error: bad ? "invalid_token" : "unauthorized" }), {
    status: 401,
    headers: { "content-type": "application/json", "cache-control": "no-store", "www-authenticate": `Bearer resource_metadata="${env.ISSUER}/.well-known/oauth-protected-resource/s/${door}", scope="${SCOPE}"${bad ? ', error="invalid_token"' : ""}` },
  });

// ---------------------------------------------------------------- the pages

/** A name from another company's page, for a line in the owner's session: letters, digits, spaces and . _ - only. */
export const appName = (s: string): string => s.normalize("NFC").replace(/[^\p{L}\p{M}\p{N} ._-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 40) || "An app";

interface Waiting {
  door: string;
  pair: string;
  number: number;
  sk: string;
  who: Who;
}
/** What the waiting page needs stays in this browser only: with it, the key for the app can be opened. */
const cookieOf = (state: string): string => `__Host-peerlink-${state.replace(/[^A-Za-z0-9]/g, "").slice(0, 16)}`;
const keep = (state: string, w: Waiting): string => `${cookieOf(state)}=${toB64url(utf8(JSON.stringify(w)))}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`;
const forget = (state: string): string => `${cookieOf(state)}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

function waiting(req: Request, state: string): Waiting | null {
  const name = `${cookieOf(state)}=`;
  const v = (req.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(name))?.slice(name.length);
  if (!v) return null;
  try {
    const w = JSON.parse(fromUtf8(fromB64url(v))) as Waiting;
    return DOOR.test(w.door) && typeof w.pair === "string" && Number.isInteger(w.number) ? w : null;
  } catch {
    return null;
  }
}

const NOT_OPEN = endPage.bind(null, "This address is not open", "The owner of the coding session closed it, or the address is not complete. In the coding session, type: peerlink mcp start");

/** Back to the chat app with "no". */
function refusedUrl(r: AuthRequest): string {
  const u = new URL(r.redirectUri);
  u.searchParams.set("error", "access_denied");
  if (r.state) u.searchParams.set("state", r.state);
  if (r.issuer) u.searchParams.set("iss", r.issuer);
  return u.toString();
}

export async function authorize(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  try {
    if (url.pathname === "/authorize/wait") return await wait(req, env, url);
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

async function ask(req: Request, env: Env, url: URL): Promise<Response> {
  const door = doorOf(env, url.searchParams.get("resource"));
  if (!door) return endPage("This address is not complete", "The chat app did not name a session. Copy the whole address again from your coding session (peerlink mcp).", 400);
  const oauth = server(env, door).getOAuthApi(env);
  const request = await oauth.parseAuthRequest(req);
  const d = await oauth.describeConsent(request);
  if (!(await env.RELAY.exists(door))) return NOT_OPEN(404);
  const who: Who = { name: appName(d.clientName), host: d.redirectHost, loopback: d.redirectIsLoopback, known: isKnown(d.redirectHost) };
  const consent = await oauth.beginConsent(request);
  return askPage(who, consent.handle, consent.headers);
}

/** "Connect" was pressed: the session gets the question, the page the number. */
async function start(req: Request, env: Env): Promise<Response> {
  const form = await req.clone().formData();
  const handle = String(form.get("handle") ?? "");
  const any = server(env, ANY_DOOR).getOAuthApi(env);
  const ok = await any.approveConsent(req, handle, { scope: SCOPES });
  const door = doorOf(env, ok.request.resource ?? null);
  if (!door) return endPage("This address is not complete", "Start again in the chat app.", 400);
  const oauth = server(env, door).getOAuthApi(env);
  const d = await oauth.describeConsent(ok.request);
  const who: Who = { name: appName(d.clientName), host: d.redirectHost, loopback: d.redirectIsLoopback, known: isKnown(d.redirectHost) };
  const keys = pageKeys();
  let p: { pair: string; number: number };
  try {
    p = await env.RELAY.pairStart(door, { name: who.name, host: who.loopback ? "an app on a computer" : who.host, known: who.known, pagePk: keys.pk });
  } catch (e) {
    const m = e instanceof Error ? e.message : "";
    if (m.includes("session_closed")) return endPage("The coding session is closed", "Open it on your computer, then start again in the chat app.", 409);
    if (m.includes("pairs_closed")) return endPage("This session takes no new app now", "Several questions were refused or not answered. In the coding session, type: peerlink mcp start", 403);
    if (m.includes("rate_limited")) return endPage("Too many apps", "Other apps wait for an answer, or 10 apps are connected already. In the coding session, type: peerlink mcp", 429);
    if (m.includes("not_found")) return NOT_OPEN(404);
    throw e;
  }
  const up = await oauth.beginUpstream(ok.request, { headers: ok.headers });
  up.headers.append("set-cookie", keep(up.state, { door, pair: p.pair, number: p.number, sk: keys.sk, who }));
  return numberPage(who, p.number, `/authorize/wait?state=${encodeURIComponent(up.state)}`, up.headers);
}

async function wait(req: Request, env: Env, url: URL): Promise<Response> {
  const state = url.searchParams.get("state") ?? "";
  const w = waiting(req, state);
  if (!w) return endPage("This did not work", "The page is too old, or it was opened in another browser. Start again in the chat app.", 400);
  const p = await env.RELAY.pairState(w.door, w.pair).catch((e: unknown) => {
    if (e instanceof Error && e.message.includes("not_found")) return { state: "no" as const, app: undefined, box: undefined };
    throw e;
  });
  if (p.state === "open") return numberPage(w.who, w.number, `/authorize/wait?state=${encodeURIComponent(state)}`, new Headers());
  const oauth = server(env, w.door).getOAuthApi(env);
  const { request, headers } = await oauth.finishUpstream(req);
  headers.append("set-cookie", forget(state));
  const grant = p.state === "yes" && p.app && p.box ? openGrant(p.box, w.sk) : null;
  if (!grant || !p.app) {
    const r = endPage("Not connected", "Another number was chosen in the session, or nobody answered in 5 minutes. Nothing was connected. Start again in the chat app.", 403, headers);
    r.headers.set("refresh", `8;url=${refusedUrl(request)}`);
    return r;
  }
  const props: Props = { door: w.door, app: p.app, key: grant.key, label: grant.label };
  // Two people can connect the same chat app ("Sara's Claude" and mine): one never ends the other.
  const { redirectTo } = await oauth.completeAuthorization({ request, userId: w.door, metadata: { app: p.app }, scope: request.scope, props, revokeExistingGrants: false });
  headers.set("location", redirectTo);
  return new Response(null, { status: 302, headers });
}

/** The owner ended this app or the whole address: its tokens here go too. */
export async function endGrant(env: Env, p: Props): Promise<void> {
  const oauth = server(env, p.door).getOAuthApi(env);
  let cursor: string | undefined;
  do {
    const l = await oauth.listUserGrants(p.door, cursor ? { cursor } : {});
    for (const g of l.items) if ((g.metadata as { app?: string } | null)?.app === p.app) await oauth.revokeGrant(g.id, p.door);
    cursor = l.cursor;
  } while (cursor);
}
