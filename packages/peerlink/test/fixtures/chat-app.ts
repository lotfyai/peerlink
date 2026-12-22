// A chat app as Claude works: sign-in (registration, PKCE), the page in a browser, then MCP calls. Over HTTP.
import { createHash, randomBytes } from "node:crypto";

export const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
export const CHATGPT = "https://chatgpt.com/connector/oauth/abc";
const form = (o: Record<string, string>): RequestInit => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o) });

export class ChatApp {
  private token = "";
  private clientId = "";
  private cookies = new Map<string, string>();
  private verifier = randomBytes(32).toString("base64url");
  /** `redirect`: where the app's sign-in goes back to. The name of the app in peerlink comes from this host, never from `name`. */
  constructor(
    readonly url: string,
    readonly redirect = CLAUDE,
    readonly name = "Claude",
  ) {}

  private async browse(to: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const r = await fetch(new URL(to, this.url), { redirect: "manual", ...init, headers });
    for (const c of r.headers.getSetCookie()) {
      const m = /^([^=]+)=([^;]*)/.exec(c)!;
      this.cookies.set(m[1]!, m[2]!);
    }
    return r;
  }

  /** The page after "Connect" was pressed. */
  page = "";

  /** Up to the page with the button. `status`: 200, or why not. */
  async begin(): Promise<{ handle: string; status: number; html: string }> {
    const un = await fetch(this.url, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    const meta = (await (await fetch(/resource_metadata="([^"]+)"/.exec(un.headers.get("www-authenticate") ?? "")![1]!)).json()) as { resource: string; authorization_servers: string[]; scopes_supported: string[] };
    const as = (await (await fetch(`${meta.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json()) as Record<string, string>;
    const reg = await fetch(as.registration_endpoint!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: this.name, redirect_uris: [this.redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) });
    this.clientId = ((await reg.json()) as { client_id: string }).client_id;
    const u = new URL(as.authorization_endpoint!);
    for (const [k, v] of Object.entries({ response_type: "code", client_id: this.clientId, redirect_uri: this.redirect, state: "s1", code_challenge: createHash("sha256").update(this.verifier).digest("base64url"), code_challenge_method: "S256", scope: meta.scopes_supported.join(" "), resource: meta.resource })) u.searchParams.set(k, v);
    const r = await this.browse(u.href);
    const html = await r.text();
    return { handle: /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? "", status: r.status, html };
  }

  /** The person presses "Connect": the app has its tokens. false: it was refused. */
  async connect(page?: { handle: string }): Promise<boolean> {
    const { handle } = page ?? (await this.begin());
    if (!handle) return false;
    const html = (this.page = await (await this.browse("/authorize", form({ handle, do: "connect" }))).text());
    const next = (/http-equiv="refresh" content="\d;url=([^"]+)"/.exec(html)?.[1] ?? "").replace(/&#(\d+);/g, (_m, c: string) => String.fromCharCode(Number(c)));
    const code = next && new URL(next).searchParams.get("code");
    if (!code) return false;
    const t = await fetch(new URL("/oauth/token", this.url), form({ client_id: this.clientId, resource: this.url, grant_type: "authorization_code", code, code_verifier: this.verifier, redirect_uri: this.redirect }));
    this.token = ((await t.json()) as { access_token?: string }).access_token ?? "";
    return this.token !== "";
  }

  async tool(name: string, args: Record<string, unknown> = {}): Promise<{ status: number; state?: string; session?: string; account?: string; answer?: string; message_id?: string; link?: string; tell_user?: string; sessions?: Array<{ session: string; state: string }>; isError?: boolean; text: string; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> }> {
    const r = await fetch(this.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${this.token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const b = (await r.json().catch(() => ({}))) as { result?: { structuredContent?: object; content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean } };
    return { status: r.status, ...(b.result?.structuredContent ?? {}), ...(b.result?.isError ? { isError: true } : {}), text: b.result?.content?.[0]?.text ?? "", content: b.result?.content ?? [] };
  }
}

/** The four tools, with the session's name in each call that sends. */
export const askSession = (app: ChatApp, session: string, message: string) => app.tool("peerlink_ask_session", { session, message });
export const listSessions = (app: ChatApp) => app.tool("peerlink_list_sessions");
export const getAnswer = (app: ChatApp, message_id?: string) => app.tool("peerlink_get_answer", message_id ? { message_id } : {});
