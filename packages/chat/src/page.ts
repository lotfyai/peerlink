// The pages of the sign-in. Plain HTML, no script: the waiting page loads itself again.
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE =
  "body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#fff;color:#111}main{max-width:26rem;margin:12vh auto;padding:0 1.25rem}h1{font-size:1.35rem;line-height:1.3;margin:1.5rem 0 .5rem}" +
  ".m{font-weight:700;font-family:ui-monospace,monospace}.m i{color:#1d7cf2;font-style:normal}.n{font:700 4rem/1.1 ui-monospace,monospace;letter-spacing:.06em;color:#1d7cf2;margin:1.25rem 0}" +
  "button{font:inherit;font-weight:600;padding:.6rem 1.2rem;border:0;border-radius:.5rem;background:#1d7cf2;color:#fff;cursor:pointer}small,.s{color:#555}code{font-family:ui-monospace,monospace;background:#f2f4f7;padding:.1rem .35rem;border-radius:.3rem}" +
  "@media(prefers-color-scheme:dark){body{background:#111;color:#eee}small,.s{color:#aaa}code{background:#222}}";

function page(title: string, body: string, headers: Headers, status = 200, reload?: string): Response {
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">${reload ? `<meta http-equiv="refresh" content="2;url=${esc(reload)}">` : ""}<title>${esc(title)}</title><style>${STYLE}</style></head><body><main><div class="m">peer&gt;<i>●</i>&lt;link</div>${body}</main></body></html>`,
    { status, headers },
  );
}

export interface Who {
  name: string;
  host: string;
  loopback: boolean;
  known: boolean;
}

const from = (w: Who): string =>
  w.loopback
    ? `<p><strong>This connects an app on this computer.</strong> Continue only if you just started it yourself.</p>`
    : `<p class="s">The app is at <strong>${esc(w.host)}</strong>.${w.known ? "" : " peerlink does not know this app. Continue only if you trust it."}</p>`;

/** Step 1: nothing happens in the session before the person presses the button. */
export const askPage = (w: Who, handle: string, headers: Headers): Response =>
  page(
    `Connect ${w.name}`,
    `<h1>Connect ${esc(w.name)} to your coding session?</h1>${from(w)}<p>It can write to this one session and read the answers. The peerlink server sees these messages for a moment, and the company of the chat app keeps them as part of your chat.</p><form method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(handle)}"><button name="do" value="connect">Connect</button></form>`,
    headers,
  );

/** Step 2: the number that the owner picks in the session. */
export const numberPage = (w: Who, number: number, next: string, headers: Headers): Response =>
  page(`${number} - choose this number in your session`, `<h1>Choose this number in your coding session</h1><div class="n">${number}</div>${from(w)}<p>The session asks which number you see. This page goes on by itself.</p><small>It waits for 5 minutes.</small>`, headers, 200, next);

export const endPage = (title: string, text: string, status: number, headers = new Headers()): Response => page(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`, headers, status);

/** Somebody opens the address in a browser. */
export const addressPage = (url: string): Response =>
  page(
    "The MCP address of a coding session",
    `<h1>This address is for a chat app</h1><p>It connects Claude, ChatGPT or another chat app to one coding session.</p><p>In Claude: Settings, Connectors, Add custom connector.<br>In ChatGPT: Plugins, Add custom MCP server.</p><p>Paste this address there:</p><p><code>${esc(url)}</code></p>`,
    new Headers(),
  );
