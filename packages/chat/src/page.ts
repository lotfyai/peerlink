// The pages of the sign-in (plain HTML) and of the links for one file. One look for all of them: the tokens of the website
// (peerlink-cli.com, site/i/index.html), system fonts only (the pages load nothing from anywhere), light and dark.
import { claudeLink, type ChatRow } from "@peerlink/protocol";

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";
const STYLE =
  ":root{--bg:#F6F6F3;--card:#FFFFFF;--sunk:#EDEDE8;--line:#E1E1DB;--line-strong:#CFCFC7;--field:#8A9099;--ink:#111418;--body:#3A3F47;--muted:#5B616B;--action:#1565D8;--action-hover:#0F4FA8;--on-action:#FFFFFF;--focus:#1565D8;--ok:#0F7F3D;--ok-bg:#E7F4EC;--warn:#B45309;--warn-bg:#FCF1E4;--bad:#B42318;--bad-bg:#FCEBEA;--t-bg:#111418;--t-text:#E8EAED;color-scheme:light dark}" +
  "@media (prefers-color-scheme:dark){:root{--bg:#0E1114;--card:#151A1F;--sunk:#101418;--line:#262C33;--line-strong:#353C45;--field:#6B727C;--ink:#F3F3F0;--body:#C9CDD3;--muted:#9AA0A8;--action:#5AA2F7;--action-hover:#86BBFA;--on-action:#0B0D10;--focus:#86BBFA;--ok:#3CCB7F;--ok-bg:#10261A;--warn:#F5A524;--warn-bg:#2A1F0B;--bad:#FF8A80;--bad-bg:#2C1515;--t-bg:#0A0C0F;--t-text:#E8EAED}}" +
  "*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--body);font:16px/1.6 ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;-webkit-font-smoothing:antialiased}" +
  "main{max-width:30rem;margin:0 auto;padding:40px 20px 32px}" +
  ".lockup{display:inline-flex;align-items:center;gap:1px;color:var(--ink);font-weight:700;font-size:20px;letter-spacing:-.03em;min-height:44px;text-decoration:none}" +
  ".card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px;margin-top:16px}" +
  "@media (max-width:480px){main{padding:24px 16px 24px}.card{padding:22px 18px}}" +
  `.label{font:500 12px/1.4 ${MONO};letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin:0 0 10px}` +
  "h1{color:var(--ink);font-size:24px;line-height:1.25;letter-spacing:-.02em;margin:0 0 12px;font-weight:700}" +
  "p{margin:0 0 14px}strong{color:var(--ink);font-weight:600}a{color:var(--action);text-underline-offset:3px}" +
  `code{font:500 .9em ${MONO};color:var(--ink);background:var(--sunk);border:1px solid var(--line);border-radius:6px;padding:.05em .35em;overflow-wrap:anywhere}code.nw{white-space:nowrap}` +
  `.cmd{display:block;margin:8px 0 0;font:500 15px/1.5 ${MONO};background:var(--t-bg);color:var(--t-text);border:0;border-radius:10px;padding:10px 14px;white-space:pre-wrap;overflow-wrap:anywhere;-webkit-user-select:all;user-select:all}` +
  ".app{display:flex;gap:10px;align-items:flex-start;padding:12px 14px;border:1px solid var(--line);border-radius:10px;background:var(--sunk);margin:0 0 22px;font-size:15px;line-height:1.5}.app p{margin:0}" +
  ".app svg{flex:none;margin-top:2px;color:var(--ok)}.app.unknown{border-color:var(--warn);background:var(--warn-bg)}.app.unknown svg{color:var(--warn)}" +
  ".steps{list-style:none;margin:0;padding:0;counter-reset:s}.steps>li{position:relative;padding-left:38px;margin:0 0 22px}.steps>li:last-child{margin-bottom:0}" +
  ".ways>li{padding-left:0}.steps.ways>li::before{content:none}" + // (one of two ways, not a first and a second step)
  ".steps>li::before{counter-increment:s;content:counter(s);position:absolute;left:0;top:0;width:26px;height:26px;border-radius:50%;background:var(--ink);color:var(--card);font:700 13px/26px ui-sans-serif,system-ui,sans-serif;text-align:center}" +
  ".step{color:var(--ink);font-weight:600;margin:0 0 4px}" +
  "label{display:block;color:var(--ink);font-weight:600;margin:0 0 8px}" +
  `input.code{display:block;width:100%;height:56px;border:1.5px solid var(--field);border-radius:10px;background:var(--card);color:var(--ink);font:600 22px/1 ${MONO};letter-spacing:.1em;text-align:center;padding:0 12px}` +
  "input.code::placeholder{color:var(--muted);opacity:1}input.code:focus{outline:3px solid var(--focus);outline-offset:2px;border-color:var(--focus)}input[aria-invalid=true]{border-color:var(--bad)}" +
  ".hint{font-size:14px;color:var(--muted);margin:8px 0 16px}" +
  "button,.btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;min-height:48px;border:0;border-radius:10px;background:var(--action);color:var(--on-action);font:600 16px/1.2 ui-sans-serif,system-ui,sans-serif;cursor:pointer;text-decoration:none;padding:0 16px}" +
  "button:hover,.btn:hover{background:var(--action-hover);color:var(--on-action)}:focus-visible{outline:3px solid var(--focus);outline-offset:3px}" +
  ".err{display:flex;gap:10px;align-items:flex-start;border:1px solid var(--bad);background:var(--bad-bg);color:var(--ink);border-radius:10px;padding:12px 14px;margin:0 0 22px;font-size:15px;line-height:1.5}.err p{margin:0}.err svg{flex:none;margin-top:2px;color:var(--bad)}" +
  ".badge{width:44px;height:44px;border-radius:50%;display:grid;place-items:center;margin:0 0 16px}.badge.ok{background:var(--ok-bg);color:var(--ok)}.badge.warn{background:var(--warn-bg);color:var(--warn)}.badge.info{background:var(--sunk);color:var(--ink)}" +
  ".facts{border-top:1px solid var(--line);margin-top:24px;padding-top:18px}.fact{display:flex;gap:10px;font-size:14px;color:var(--muted);line-height:1.55;margin:0 0 10px}.fact:last-child{margin:0}.fact svg{flex:none;margin-top:3px}" +
  ".next{margin:20px 0 22px;padding:14px 16px;border-radius:10px;background:var(--sunk);border:1px solid var(--line)}.next p{margin:0;color:var(--ink);font-weight:600}" +
  "footer{display:flex;flex-wrap:wrap;gap:6px 18px;justify-content:center;margin:20px 0 0;font-size:13px}footer a{color:var(--muted)}[hidden]{display:none}";

/** Small line icons (one style, 18 px, the colour of their text). */
const ICON = {
  check: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
  checkBig: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
  warn: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/></svg>',
  warnBig: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/></svg>',
  info: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>',
  share: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/></svg>',
  open: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>',
  lock: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  clock: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  upload: '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M17 8l-5-5-5 5M12 3v12"/></svg>',
};

const LOCKUP =
  '<a class="lockup" href="https://peerlink-cli.com" aria-label="peerlink">peer<svg width="34" height="25" viewBox="10 30 100 60" aria-hidden="true"><path d="M22 38 L44 60 L22 82" fill="none" stroke="currentColor" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/><path d="M98 38 L76 60 L98 82" fill="none" stroke="currentColor" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/><circle cx="60" cy="60" r="7" fill="#1D7CF2"/></svg>link</a>';
const FOOTER =
  '<footer><a href="https://peerlink-cli.com">peerlink-cli.com</a><a href="https://peerlink-cli.com/privacy">Privacy</a><a href="https://peerlink-cli.com/terms">Terms</a><a href="https://github.com/lotfyai/peerlink/blob/main/docs/GUIDE.md#chat-apps-peer-mcp">Help</a></footer>';

/** One page: the logo, one card with `body`, and the footer. `extraStyle`: more rules for this page. */
const shell = (title: string, body: string, opts: { head?: string; extraStyle?: string; tail?: string } = {}): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="color-scheme" content="light dark">${opts.head ?? ""}<title>${esc(title)}</title><style>${STYLE}${opts.extraStyle ?? ""}</style></head><body><main>${LOCKUP}<div class="card">${body}</div>${FOOTER}</main>${opts.tail ?? ""}</body></html>`;

/** `next`: the page goes on to this address (after `wait` seconds). `script`: a small one, with its own nonce. */
function page(title: string, body: string, headers: Headers, status = 200, next?: string, script?: string, wait = 1): Response {
  const nonce = script ? crypto.randomUUID() : "";
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("content-security-policy", `default-src 'none'; style-src 'unsafe-inline'; ${script ? `script-src 'nonce-${nonce}'; ` : ""}form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
  return new Response(
    shell(title, body, { head: next ? `<meta http-equiv="refresh" content="${wait};url=${esc(next)}">` : "", tail: script ? `<script nonce="${nonce}">${script}</script>` : "" }),
    { status, headers },
  );
}

export interface Who {
  /** Where the app's sign-in goes back to: the one thing that the sign-in checked. */
  host: string;
  loopback: boolean;
  known: boolean;
  /** Its name as a sender in peerlink ("claude chat"): from the host. */
  sender: string;
}

/** The app's name on a page: from its host, never from what the app says about itself. */
const SHOWN: Record<string, string> = { "claude chat": "Claude", "chatgpt chat": "ChatGPT", "gemini chat": "Gemini", "grok chat": "Grok", "mistral chat": "Mistral" };
export const shownName = (w: Who): string => (w.loopback ? "an app on this computer" : (SHOWN[w.sender] ?? w.host));

/** Which app asks: only the host that the sign-in checked. A host that peerlink does not know, or an app on this computer, is a warning. */
const from = (w: Who): string =>
  w.loopback
    ? `<div class="app unknown">${ICON.warn}<p><strong>This connects an app on this computer.</strong> Continue only if you just started it yourself.</p></div>`
    : `<div class="app${w.known ? "" : " unknown"}">${w.known ? ICON.check : ICON.warn}<p>The app is at <strong>${esc(w.host)}</strong>.${w.known ? "" : " peerlink does not know this app. Continue only if you trust it."}</p></div>`;

/**
 * The pages are often read by another person than the one whose sessions these are (the owner gives them a link or a code):
 * so no page says "your session". `owner`: the username of the account, or null (then "the owner").
 */
const ownerOf = (owner: string | null): string => (owner ? esc(owner) : "the owner");
const Owner = (owner: string | null): string => (owner ? esc(owner) : "The owner");
type First = { session: string; row: ChatRow; more?: number } | null;

/** What the app gets by this sign-in: no session, or what the owner chose for it at the start or while the address waited. */
const gets = (first: First, owner: string | null, done = false): string => `${getsOne(first, owner, done)}${first?.more ? ` It also reaches ${first.more} more ${first.more === 1 ? "session" : "sessions"}, each with the permission that ${ownerOf(owner)} chose.` : ""}`;
const getsOne = (first: First, owner: string | null, done: boolean): string =>
  !first
    ? `It reaches no coding session ${done ? "yet" : "now"}. ${Owner(owner)} shares each session with it.`
    : first.row === "me"
      ? `It counts as ${ownerOf(owner)} in "${esc(first.session)}".`
      : first.row === "always"
        ? `It is always allowed in "${esc(first.session)}".`
        : first.row === "read"
          ? `It can read "${esc(first.session)}", and it changes nothing there.`
          : `It can write to "${esc(first.session)}". ${Owner(owner)} is asked first.`;

const SEES = "Not end-to-end encrypted: the peerlink server sees its messages for a moment, and the company of the chat app keeps them as part of your chat.";
/** The facts under a sign-in: what the app reaches (when the page does not say it above), and who can read its messages. */
const facts = (reach?: string): string => `<div class="facts">${reach ? `<p class="fact">${ICON.share}<span>${reach}</span></p>` : ""}<p class="fact">${ICON.open}<span>${SEES}</span></p></div>`;

const ONCE = 'let sent=false;document.forms[0].onsubmit=e=>{if(sent)e.preventDefault();sent=true};addEventListener("pageshow",()=>{sent=false})';

/** Nothing happens before the person presses the button. (Pressed two times, it counts one time.) */
export const askPage = (w: Who, account: string | null, first: First, handle: string, headers: Headers): Response =>
  page(
    `Connect ${shownName(w)}`,
    `<h1>Connect ${esc(shownName(w))} to peerlink${account ? ` of ${esc(account)}` : ""}?</h1>${from(w)}<p>${gets(first, account)}</p><form method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(handle)}"><button name="do" value="connect">Connect ${esc(shownName(w))}</button></form>${facts()}`,
    headers,
    200,
    undefined,
    ONCE,
  );

/**
 * The sign-in at the shared address (the directory listings of Claude and ChatGPT): the person types the one-time code of
 * "peerlink mcp start", or pastes the whole address. `wrong`: the last try found no open address.
 */
export const codePage = (w: Who, handle: string, headers: Headers, wrong = false): Response =>
  page(
    `Connect ${shownName(w)}`,
    `<h1>Connect ${esc(shownName(w))} to peerlink</h1>${from(w)}${wrong ? `<div class="err" role="alert">${ICON.warn}<p>This code or address opens nothing. A code works one time, for 24 hours. Ask for a new one.</p></div>` : ""}<form method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(handle)}"><label for="code">Code or address</label><input class="code" id="code" name="code" required maxlength="200" autocomplete="one-time-code" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="XXXX-XXXX" aria-describedby="code-hint"${wrong ? ' aria-invalid="true"' : ""} autofocus><p class="hint" id="code-hint">The code, or the whole address, from the person whose coding sessions you want to reach. For your own sessions, type <code class="nw">/peer mcp start</code> in one of them.</p><button name="do" value="connect">Connect ${esc(shownName(w))}</button></form>${facts("It reaches no coding session at first. The owner of the sessions shares each one with it.")}`,
    headers,
    wrong ? 400 : 200,
    undefined,
    ONCE,
  );

/** The app is in. The page goes back to the app by itself after a few seconds: the next step stays readable until then. */
export const connectedPage = (w: Who, first: First, next: string, headers: Headers, o: { review?: true; account?: string | null; called?: string | null } = {}): Response => {
  const [app, name, owner] = [esc(shownName(w)), esc(o.called ?? w.sender), o.account ?? null];
  const said = o.review
    ? `<p>This is the peerlink review account. Its three sample sessions are shared with ${app} already. They change no files.</p>`
    : `<p>${gets(first, owner, true)}</p><p>${Owner(owner)} sees it with the name <strong>${name}</strong>.</p>`;
  const step = first || o.review ? "" : `<div class="next"><p>Next, ${ownerOf(owner)} types this in the coding session that it may reach:</p><code class="cmd">/peer share ${name}</code></div>`;
  return page(
    `${shownName(w)} is connected`,
    `<div class="badge ok">${ICON.checkBig}</div><h1>${app} is connected</h1>${said}${step}<a class="btn" href="${esc(next)}">Back to ${app}</a><p class="hint" style="text-align:center;margin-bottom:0">${app} opens again by itself in a moment.</p>`,
    headers,
    200,
    next,
    undefined,
    3,
  );
};

/** A command in a sentence ("type: peerlink mcp start") as code. */
const withCode = (text: string): string => esc(text).replace(/\b(peerlink (?:mcp start|mcp|share|unshare))\b/g, "<code class=\"nw\">$1</code>");

/** A page that ends here: a refusal (warning) or a plain fact (info). */
export const endPage = (title: string, text: string, status: number, headers = new Headers()): Response =>
  page(title, `<div class="badge ${status >= 400 ? "warn" : "info"}">${status >= 400 ? ICON.warnBig : ICON.info}</div><h1>${esc(title)}</h1><p style="margin:0">${withCode(text)}</p>`, headers, status);

/** Somebody opens the shared address in a browser. */
export const sharedPage = (url: string): Response =>
  page(
    "peerlink for chat apps",
    `<p class="label">peerlink for chat apps</p><h1>This address is for a chat app</h1><p>It connects Claude, ChatGPT or another chat app to coding sessions: your own, or those of a person who gave you a code.</p><ol class="steps"><li><p class="step">Add peerlink to your chat app</p><p class="hint" style="margin-top:0">From its connectors, or as a custom connector with this address:</p><code class="cmd">${esc(url)}</code></li><li><p class="step">At the sign-in, type the code</p><p class="hint" style="margin:0">The one that you got. For your own sessions, type <code class="nw">/peer mcp start</code> in one of them.</p></li></ol>`,
    new Headers(),
  );

/**
 * Somebody opens the address in a browser: often a person to whom the owner sent it ("peerlink mcp start mostafa" gives this
 * link). It says how that person's chat app connects, and it asks the server nothing.
 */
export const addressPage = (url: string): Response =>
  page(
    "Connect your chat app to peerlink",
    `<p class="label">peerlink for chat apps</p><h1>Connect your chat app</h1><p>With this link, your Claude or ChatGPT can write to coding sessions of the person who sent it to you. That person chooses which sessions.</p><ol class="steps ways"><li><p class="step">In Claude</p><a class="btn" href="${esc(claudeLink(url, ""))}">Add to Claude</a><p class="hint" style="margin-bottom:0">Then press Add, and Connect.</p></li><li><p class="step">Or in ChatGPT</p><p class="hint" style="margin-top:0">Plugins, +, Add custom MCP server. Paste this address:</p><code class="cmd">${esc(url)}</code></li></ol><div class="facts"><p class="fact">${ICON.clock}<span>It lets in one chat app, one time, for 24 hours. Do not pass it on.</span></p></div>`,
    new Headers(),
  );

/** An address of the version before ("/s/..."): one address for each session. */
export const oldAddressPage = (): Response => endPage("This address is from an older peerlink", "In a coding session, type: peerlink mcp start", 410);

// ---------------------------------------------------------------- one file (files.ts)

const FILE_STYLE =
  ".d{display:flex;flex-direction:column;align-items:center;gap:6px;border:2px dashed var(--field);border-radius:12px;background:var(--sunk);padding:28px 16px;text-align:center;cursor:pointer;margin:18px 0 0;color:var(--muted);font-size:14px;transition:border-color .15s,background .15s}" +
  ".d:hover,.d.on,.d:focus-within{border-color:var(--action);background:var(--card)}.d input{position:absolute;width:1px;height:1px;opacity:0}.d svg{color:var(--action)}" +
  ".d b{display:inline-flex;align-items:center;min-height:40px;padding:0 16px;margin-top:4px;border-radius:8px;background:var(--action);color:var(--on-action);font-size:15px}" +
  "#s{min-height:0;margin:14px 0 0;font-weight:600;color:var(--ink)}#s:empty{display:none}#s.busy{color:var(--muted)}" +
  "#s.ok{display:flex;gap:10px;padding:12px 14px;border-radius:10px;background:var(--ok-bg);border:1px solid var(--ok)}#s.bad{padding:12px 14px;border-radius:10px;background:var(--bad-bg);border:1px solid var(--bad)}";

/** The two checked forms of packages/protocol/src/outside-file.ts (3 and 4: with the SHA-256 of the file inside), with the browser's own cryptography. */
const FORMS = `
const te=new TextEncoder(),td=new TextDecoder(),S=crypto.subtle,G={name:"AES-GCM",iv:new Uint8Array(12)};
const b64=s=>Uint8Array.from(atob(s.replace(/-/g,"+").replace(/_/g,"/")),c=>c.charCodeAt(0));
const join=(...p)=>{const o=new Uint8Array(p.reduce((n,x)=>n+x.length,0));let i=0;for(const x of p){o.set(x,i);i+=x.length}return o};
async function seal(name,bytes,pk,id){
  const owner=b64(pk),pub=await S.importKey("raw",owner,{name:"X25519"},false,[]);
  const e=await S.generateKey({name:"X25519"},true,["deriveBits"]);
  const eph=new Uint8Array(await S.exportKey("raw",e.publicKey));
  const bits=await S.deriveBits({name:"X25519",public:pub},e.privateKey,256);
  const h=await S.importKey("raw",bits,"HKDF",false,["deriveKey"]);
  const key=await S.deriveKey({name:"HKDF",hash:"SHA-256",salt:join(eph,owner),info:te.encode("peerlink outside file v1\\n"+id)},h,{name:"AES-GCM",length:256},false,["encrypt"]);
  let n=te.encode(name);if(n.length>1000)n=te.encode([...name].slice(-200).join(""));
  const sum=new Uint8Array(await S.digest("SHA-256",bytes));
  return join(new Uint8Array([3]),eph,new Uint8Array(await S.encrypt(G,key,join(new Uint8Array([n.length>>8,n.length&255]),n,sum,bytes))));
}
async function unlock(locked,key){
  if(locked[0]!==4)throw new Error("form");
  const p=new Uint8Array(await S.decrypt(G,await S.importKey("raw",b64(key),"AES-GCM",false,["decrypt"]),locked.slice(1)));
  const n=p[0]<<8|p[1],sum=p.slice(2+n,2+n+32),bytes=p.slice(2+n+32);
  const now=new Uint8Array(await S.digest("SHA-256",bytes));
  if(sum.length!==32||now.some((x,i)=>x!==sum[i]))throw new Error("changed");
  return{name:td.decode(p.slice(2,2+n)),bytes};
}`;
/** For the tests: the same text that the pages run. */
export const PAGE_FORMS = FORMS;

const SEND = `
const C=JSON.parse(document.getElementById("c").textContent),$=i=>document.getElementById(i),d=$("d"),s=$("s");let busy=false;
const tell=(t,k="bad")=>{s.textContent=t;s.className=k};
async function go(f){
  if(!f||busy)return;
  const kind=(/\\.([a-z0-9]+)$/i.exec(f.name)||["",""])[1].toLowerCase();
  if(!C.kinds.includes(kind))return tell("peerlink takes pictures (PNG, JPEG, WebP, GIF), PDFs, and text and code files. Choose another file.");
  if(f.size>C.max)return tell("This file is too big. The most is "+Math.round(C.max/1e6)+" MB.");
  if(!f.size)return tell("This file is empty. Choose another file.");
  busy=true;tell("Encrypting "+f.name+" …","busy");
  try{
    const bytes=new Uint8Array(await f.arrayBuffer());let body=null;
    try{body=await seal(f.name,bytes,C.pk,C.id)}catch{}
    tell("Sending "+f.name+" …","busy");
    const r=await fetch(location.pathname+(body?"":"/"+encodeURIComponent(f.name)),{method:"PUT",headers:body?{"x-peerlink-sealed":"1"}:{},body:body||bytes});
    const t=(await r.text()).trim();
    if(!r.ok){busy=false;return tell(t||"It did not work. Try again.")}
    d.hidden=true;$("p").hidden=true;
    tell("✓ "+f.name+" is sent. Go back to the chat and write: done"+(body?"":" (This browser cannot encrypt: the peerlink server saw the file for a moment. It stored nothing.)"),"ok");
  }catch{busy=false;tell("The connection broke. Choose the file again.")}
}
$("f").onchange=e=>go(e.target.files[0]);
for(const n of["dragenter","dragover"])addEventListener(n,e=>{e.preventDefault();d.classList.add("on")});
for(const n of["dragleave","drop"])addEventListener(n,e=>{e.preventDefault();d.classList.remove("on")});
addEventListener("drop",e=>go(e.dataTransfer.files[0]));
addEventListener("paste",e=>go(e.clipboardData.files[0]));`;


function filePage(title: string, body: string, script: string, data?: object): Response {
  const nonce = crypto.randomUUID();
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
  });
  // ("<" can not end the data block.)
  const c = data ? `<script type="application/json" id="c">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>` : "";
  return new Response(shell(title, `${body}<noscript><p>This page needs JavaScript.</p></noscript>`, { extraStyle: FILE_STYLE, tail: `${c}<script nonce="${nonce}">${FORMS}${script}</script>` }), { headers });
}

export const sendPage = (c: { id: string; pk: string; max: number; kinds: string[] }, session: string | null): Response =>
  filePage(
    session ? `Send a file to "${session}"` : "Send a file to your coding session",
    `<h1>${esc(session ? `Send a file to "${session}"` : "Send a file to your coding session")}</h1><p>Only use this page when your own chat gave you the link. The file goes to this one coding session.</p><label class="d" id="d"><input type="file" id="f" accept="${c.kinds.map((k) => `.${k}`).join(",")}">${ICON.upload}<b>Choose a file</b><span>or drop it here</span></label><p id="s" role="status" aria-live="polite"></p><div id="p" class="facts"><p class="fact">${ICON.lock}<span>Your browser encrypts the file for the computer of the session. The peerlink server cannot read it, and stores nothing of it.</span></p><p class="fact">${ICON.clock}<span>Pictures, PDFs, text and code, at most ${Math.round(c.max / 1_000_000)} MB. The link works one time, for 30 minutes.</span></p></div>`,
    SEND,
    c,
  );

