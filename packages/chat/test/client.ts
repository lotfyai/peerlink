// A chat app as Claude and ChatGPT work: discovery from a 401, registration, PKCE, the pages in a browser, tokens, MCP.
import { env as testEnv } from "cloudflare:test";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { toB64url, randomBytes, utf8 } from "@peerlink/protocol";
import worker from "../src/index.ts";
import type { Env, Relay } from "../src/door.ts";

export const ISSUER = "https://chat.test";
export const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

export class ChatApp {
  token = "";
  refresh = "";
  clientId = "";
  cookies = new Map<string, string>();
  /** The rate limit binding of the Worker (a test brings its own). */
  rl?: RateLimit;
  /** How long a call waits for an answer here (the real time is 45 seconds). */
  waitMs = 400;
  /** More of the Worker's settings (a test sets REVIEW_CODE). */
  more: Partial<Env> = {};
  constructor(
    readonly url: string,
    private relay: Relay,
    readonly name = "Claude",
    readonly redirect = REDIRECT,
  ) {}

  env(): Env {
    return { OAUTH_KV: (testEnv as unknown as { OAUTH_KV: KVNamespace }).OAUTH_KV, RELAY: this.relay, ISSUER, WAIT_MS: String(this.waitMs), ...(this.rl ? { RL: this.rl } : {}), ...this.more };
  }

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const ctx = createExecutionContext();
    const req = new Request(path.startsWith("http") ? path : `${ISSUER}${path}`, { redirect: "manual", ...init });
    const r = await worker.fetch(req as Request<unknown, IncomingRequestCfProperties>, this.env(), ctx);
    await waitOnExecutionContext(ctx);
    return r;
  }

  /** A browser: keeps and sends cookies. */
  async browse(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const r = await this.fetch(path, { ...init, headers });
    for (const c of r.headers.getSetCookie()) {
      const m = /^([^=]+)=([^;]*)/.exec(c)!;
      if (/max-age=0/i.test(c) || !m[2]) this.cookies.delete(m[1]!);
      else this.cookies.set(m[1]!, m[2]!);
    }
    return r;
  }

  verifier = toB64url(randomBytes(32));
  state = toB64url(randomBytes(12));

  /** Up to the first page. */
  async begin(extra: Record<string, string> = {}): Promise<Response> {
    const un = await this.fetch(this.url, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    const metaUrl = /resource_metadata="([^"]+)"/.exec(un.headers.get("www-authenticate") ?? "")![1]!;
    const meta = (await (await this.fetch(metaUrl)).json()) as { resource: string; authorization_servers: string[]; scopes_supported: string[] };
    const as = (await (await this.fetch(`${meta.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json()) as Record<string, string>;
    const reg = await this.fetch(as.registration_endpoint!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: this.name, redirect_uris: [this.redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) });
    this.clientId = ((await reg.json()) as { client_id: string }).client_id;
    const u = new URL(as.authorization_endpoint!);
    const c = toB64url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(this.verifier) as Uint8Array<ArrayBuffer>)));
    for (const [k, v] of Object.entries({ response_type: "code", client_id: this.clientId, redirect_uri: this.redirect, state: this.state, code_challenge: c, code_challenge_method: "S256", scope: meta.scopes_supported.join(" "), resource: meta.resource, ...extra })) u.searchParams.set(k, v);
    return this.browse(u.toString());
  }

  /** Press "Connect": the page that goes back to the chat app. */
  async press(first: Response, code?: string): Promise<{ next: string; html: string; status: number; page: Response }> {
    const html1 = await first.text();
    const handle = /name="handle" value="([^"]+)"/.exec(html1)?.[1];
    if (!handle) return { next: "", html: html1, status: first.status, page: new Response(html1, { status: first.status }) };
    const r = await this.browse("/authorize", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ handle, do: "connect", ...(code === undefined ? {} : { code }) }) });
    const html = await r.text();
    const next = (/http-equiv="refresh" content="\d;url=([^"]+)"/.exec(html)?.[1] ?? "").replace(/&#(\d+);/g, (_m, c: string) => String.fromCharCode(Number(c)));
    return { next, html, status: r.status, page: new Response(html, { status: r.status }) };
  }

  /** Back in the chat app, with the code: it gets its tokens. */
  async finish(next: string): Promise<void> {
    const u = new URL(next || "https://nowhere.test/");
    if (!next.startsWith(this.redirect) || u.searchParams.get("state") !== this.state) throw new Error(`no code: ${next}`);
    await this.exchange({ grant_type: "authorization_code", code: u.searchParams.get("code")!, code_verifier: this.verifier, redirect_uri: this.redirect });
  }

  async exchange(form: Record<string, string>): Promise<Response> {
    const r = await this.fetch("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: this.clientId, resource: this.url, ...form }) });
    const t = (await r.clone().json()) as { access_token?: string; refresh_token?: string };
    if (t.access_token) this.token = t.access_token;
    if (t.refresh_token) this.refresh = t.refresh_token;
    return r;
  }

  private n = 0;
  async rpc(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<{ status: number; result?: any; error?: { code: number; message: string; data?: any } }> {
    const r = await this.fetch(this.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${this.token}`, ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++this.n, method, params }) });
    const text = await r.text();
    return { status: r.status, ...(text ? JSON.parse(text) : {}) };
  }

  async tool(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const r = await this.rpc("tools/call", { name, arguments: args });
    if (!r.result) throw new Error(JSON.stringify(r));
    return r.result;
  }
}
