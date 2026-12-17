// The sign-in (OAuth 2.1) of a chat app to ONE session. The protocol is Cloudflare's workers-oauth-provider. What is ours:
// there is no account and no password here. The address is the secret (128 random bits), and the owner opened it a moment
// ago: each "peerlink mcp start" lets one new app in, for 10 minutes. The session shows at once who came in.
import { AuthorizationError, CimdFetchError, OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider";
import { DOOR, doorOf, doorUrl, newApp, sessionLabel, type DoorInfo, type Env, type Props } from "./door.ts";
import { askPage, connectedPage, endPage, type Who } from "./page.ts";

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

const NOT_OPEN = endPage.bind(null, "This address is not open", "The owner of the coding session closed it, or the address is not complete. In the coding session, type: peerlink mcp start");

/** Why this address lets no new app in now, as a page; null: it does. */
function shut(d: DoorInfo | null): Response | null {
  if (!d) return NOT_OPEN(404);
  if (d.old) return endPage("peerlink on the computer is too old", "The person with the coding session updates it: in a terminal, run: npx -y peerlink-cli setup. Then type in the session: peerlink mcp start", 409);
  if (d.closed) return endPage("The coding session is closed", "Open it on your computer and type there: peerlink mcp start. Then start again in the chat app.", 409);
  if (!d.takes) return endPage("This session takes no new app now", "Each start lets one app in, for 10 minutes. In the coding session, type: peerlink mcp start. Then start again in the chat app, with the same address.", 403);
  return null;
}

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

async function ask(req: Request, env: Env, url: URL): Promise<Response> {
  const door = doorOf(env, url.searchParams.get("resource"));
  if (!door) return endPage("This address is not complete", "The chat app did not name a session. Copy the whole address again from your coding session (peerlink mcp).", 400);
  const oauth = server(env, door).getOAuthApi(env);
  const request = await oauth.parseAuthRequest(req);
  const d = await oauth.describeConsent(request);
  const info = await env.RELAY.look(door);
  const no = shut(info);
  if (no) return no;
  const consent = await oauth.beginConsent(request);
  return askPage(whoIs(d), await sessionLabel(door, info!.label), consent.handle, consent.headers);
}

const whoIs = (d: { clientName: string; redirectHost: string; redirectIsLoopback: boolean }): Who => ({ name: appName(d.clientName), host: d.redirectHost, loopback: d.redirectIsLoopback, known: isKnown(d.redirectHost) });

/** "Connect" was pressed: the app is in, and the session shows it. */
async function start(req: Request, env: Env): Promise<Response> {
  const form = await req.clone().formData();
  const handle = String(form.get("handle") ?? "");
  const any = server(env, ANY_DOOR).getOAuthApi(env);
  const ok = await any.approveConsent(req, handle, { scope: SCOPES });
  const door = doorOf(env, ok.request.resource ?? null);
  if (!door) return endPage("This address is not complete", "Start again in the chat app.", 400);
  const oauth = server(env, door).getOAuthApi(env);
  const who = whoIs(await oauth.describeConsent(ok.request));
  const info = await env.RELAY.look(door);
  const no = shut(info);
  if (no) return no;
  let a: Awaited<ReturnType<typeof newApp>>;
  try {
    a = await newApp(await env.RELAY.ownerPk(door));
    await env.RELAY.letIn(door, { app: a.app, keyHash: a.keyHash, name: who.name, host: who.loopback ? "an app on a computer" : who.host, known: who.known, box: a.box });
  } catch (e) {
    const m = e instanceof Error ? e.message : "";
    // Another app was faster, or the session closed in this moment.
    const now = /door_shut|session_closed|old_helper|not_found/.test(m) ? (shut(await env.RELAY.look(door)) ?? endPage("This did not work", "Start again in the chat app.", 409)) : null;
    if (now) return now;
    if (m.includes("rate_limited")) return endPage("Too many apps", "10 apps are connected to this session, or it got too many messages today. In the coding session, type: peerlink mcp", 429);
    throw e;
  }
  const label = await sessionLabel(door, info!.label);
  const props: Props = { door, app: a.app, key: a.key, label };
  // Two people can connect the same chat app ("Sara's Claude" and mine): one never ends the other.
  const { redirectTo } = await oauth.completeAuthorization({ request: ok.request, userId: door, metadata: { app: a.app }, scope: ok.request.scope, props, revokeExistingGrants: false });
  // (A page that goes on by itself: a form that redirects to another site is stopped by its own "form-action 'self'".)
  return connectedPage(who, label, redirectTo, ok.headers);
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
