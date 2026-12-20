// The pages of the sign-in (plain HTML) and of the links for one file.
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE =
  "body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#fff;color:#111}main{max-width:26rem;margin:12vh auto;padding:0 1.25rem}h1{font-size:1.35rem;line-height:1.3;margin:1.5rem 0 .5rem}" +
  ".m{font-weight:700;font-family:ui-monospace,monospace}.m i{color:#1d7cf2;font-style:normal}" +
  "button{font:inherit;font-weight:600;padding:.6rem 1.2rem;border:0;border-radius:.5rem;background:#1d7cf2;color:#fff;cursor:pointer}small,.s{color:#555}code{font-family:ui-monospace,monospace;background:#f2f4f7;padding:.1rem .35rem;border-radius:.3rem}" +
  "label{display:block;font-weight:600;margin:1rem 0 .35rem}input{font:inherit;font-family:ui-monospace,monospace;font-size:1.1rem;letter-spacing:.06em;width:100%;box-sizing:border-box;padding:.55rem .7rem;border:1px solid #c9ced6;border-radius:.5rem;margin:0 0 .9rem;background:#fff;color:#111}.e{color:#b42318;font-weight:600}" +
  "@media(prefers-color-scheme:dark){body{background:#111;color:#eee}small,.s{color:#aaa}code{background:#222}input{background:#1b1f24;color:#eee;border-color:#3a414b}.e{color:#ff8a80}}";

/** `next`: the page goes on to this address. `script`: a small one, with its own nonce. */
function page(title: string, body: string, headers: Headers, status = 200, next?: string, script?: string): Response {
  const nonce = script ? crypto.randomUUID() : "";
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("content-security-policy", `default-src 'none'; style-src 'unsafe-inline'; ${script ? `script-src 'nonce-${nonce}'; ` : ""}form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">${next ? `<meta http-equiv="refresh" content="1;url=${esc(next)}">` : ""}<title>${esc(title)}</title><style>${STYLE}</style></head><body><main><div class="m">peer&gt;<i>●</i>&lt;link</div>${body}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`,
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

const from = (w: Who): string =>
  w.loopback
    ? `<p><strong>This connects an app on this computer.</strong> Continue only if you just started it yourself.</p>`
    : `<p class="s">The app is at <strong>${esc(w.host)}</strong>.${w.known ? "" : " peerlink does not know this app. Continue only if you trust it."}</p>`;

/** What the app gets by this sign-in: no session, or (for "peerlink mcp start <row>") the one session where the person typed it. */
const gets = (first: { session: string; row: "ask" | "always" | "me" } | null, done = false): string =>
  !first
    ? done
      ? "It reaches no coding session yet. You share each session with it yourself, in that session."
      : "It reaches no coding session now. You share each session with it yourself, in that session."
    : first.row === "me"
      ? `It ${done ? "is" : "will be"} you in "${esc(first.session)}".`
      : first.row === "always"
        ? `It is always allowed in "${esc(first.session)}".`
        : `It can write to "${esc(first.session)}", and you are asked first.`;

const SEES = "Not end-to-end encrypted: the peerlink server sees its messages for a moment, and the company of the chat app keeps them as part of your chat.";

/** Nothing happens before the person presses the button. (Pressed two times, it counts one time.) */
export const askPage = (w: Who, account: string | null, first: { session: string; row: "ask" | "always" | "me" } | null, handle: string, headers: Headers): Response =>
  page(
    `Connect ${shownName(w)}`,
    `<h1>Connect ${esc(shownName(w))} to ${account ? `peerlink of ${esc(account)}` : "your peerlink"}?</h1>${from(w)}<p>${gets(first)}</p><p class="s">${SEES}</p><form method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(handle)}"><button name="do" value="connect">Connect</button></form>`,
    headers,
    200,
    undefined,
    'let sent=false;document.forms[0].onsubmit=e=>{if(sent)e.preventDefault();sent=true};addEventListener("pageshow",()=>{sent=false})',
  );

/**
 * The sign-in at the shared address (the directory listings of Claude and ChatGPT): the person types the one-time code of
 * "peerlink mcp start", or pastes the whole address. `wrong`: the last try found no open address.
 */
export const codePage = (w: Who, handle: string, headers: Headers, wrong = false): Response =>
  page(
    `Connect ${shownName(w)}`,
    `<h1>Connect ${esc(shownName(w))} to your peerlink</h1>${from(w)}<p>In a coding session with peerlink, type <code>/peer mcp start</code>. Type the code that it shows here, or paste the whole address.</p>${wrong ? `<p class="e" role="alert">This code or address opens nothing. It works for 10 minutes, one time. Type <code>/peer mcp start</code> again for a new one.</p>` : ""}<form method="post" action="/authorize"><input type="hidden" name="handle" value="${esc(handle)}"><label for="code">Code or address</label><input id="code" name="code" required maxlength="200" autocomplete="one-time-code" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="XXXX-XXXX"${wrong ? ' aria-invalid="true"' : ""} autofocus><button name="do" value="connect">Connect</button></form><p class="s">It reaches no coding session at first. You share each session with it yourself, in that session.</p><p class="s">${SEES}</p>`,
    headers,
    wrong ? 400 : 200,
    undefined,
    'let sent=false;document.forms[0].onsubmit=e=>{if(sent)e.preventDefault();sent=true};addEventListener("pageshow",()=>{sent=false})',
  );

export const connectedPage = (w: Who, first: { session: string; row: "ask" | "always" | "me" } | null, next: string, headers: Headers): Response =>
  page(`${shownName(w)} is connected`, `<h1>✓ ${esc(shownName(w))} is connected</h1><p>${gets(first, true)}</p><p>The coding session shows it too, with the name <strong>${esc(w.sender)}</strong>.</p><p><a href="${esc(next)}">Back to ${esc(shownName(w))}</a></p>`, headers, 200, next);

export const endPage = (title: string, text: string, status: number, headers = new Headers()): Response => page(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`, headers, status);

/** Somebody opens the shared address in a browser. */
export const sharedPage = (url: string): Response =>
  page(
    "peerlink for chat apps",
    `<h1>This address is for a chat app</h1><p>It connects Claude, ChatGPT or another chat app to your coding sessions. After that you share each session with it.</p><p>Add peerlink from the connectors of your chat app, or add this address as a custom connector:</p><p><code>${esc(url)}</code></p><p>At the sign-in, type the code of <code>/peer mcp start</code> in a coding session with peerlink.</p>`,
    new Headers(),
  );

/** Somebody opens the address in a browser. */
export const addressPage = (url: string): Response =>
  page(
    "The address of peerlink for a chat app",
    `<h1>This address is for a chat app</h1><p>It connects Claude, ChatGPT or another chat app to peerlink, one time. After that you share coding sessions with it.</p><p>In Claude: Settings, Connectors, Add custom connector.<br>In ChatGPT: Plugins, Add custom MCP server.</p><p>Paste this address there:</p><p><code>${esc(url)}</code></p>`,
    new Headers(),
  );

/** An address of the version before ("/s/..."): one address for each session. */
export const oldAddressPage = (): Response => endPage("This address is from an older peerlink", "In a coding session, type: peerlink mcp start", 410);

// ---------------------------------------------------------------- one file (files.ts)

const FILE_STYLE =
  ".d{display:block;border:2px dashed #9aa4b2;border-radius:.75rem;padding:2rem 1rem;text-align:center;cursor:pointer;margin:1.25rem 0}.d.on,.d:focus-within{border-color:#1d7cf2}.d input{position:absolute;width:1px;height:1px;opacity:0}.d b{color:#1d7cf2}#s{min-height:3rem;font-weight:600}[hidden]{display:none}";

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
const tell=t=>{s.textContent=t};
async function go(f){
  if(!f||busy)return;
  const kind=(/\\.([a-z0-9]+)$/i.exec(f.name)||["",""])[1].toLowerCase();
  if(!C.kinds.includes(kind))return tell("peerlink takes pictures (PNG, JPEG, WebP, GIF), PDFs, and text and code files. Choose another file.");
  if(f.size>C.max)return tell("This file is too big. The most is "+Math.round(C.max/1e6)+" MB.");
  if(!f.size)return tell("This file is empty. Choose another file.");
  busy=true;tell("Encrypting "+f.name+" …");
  try{
    const bytes=new Uint8Array(await f.arrayBuffer());let body=null;
    try{body=await seal(f.name,bytes,C.pk,C.id)}catch{}
    tell("Sending "+f.name+" …");
    const r=await fetch(location.pathname+(body?"":"/"+encodeURIComponent(f.name)),{method:"PUT",headers:body?{"x-peerlink-sealed":"1"}:{},body:body||bytes});
    const t=(await r.text()).trim();
    if(!r.ok){busy=false;return tell(t||"It did not work. Try again.")}
    d.hidden=true;$("p").hidden=true;
    tell("✓ "+f.name+" is sent. Go back to the chat and write: done"+(body?"":" (This browser cannot encrypt: the peerlink server saw the file for a moment. It stored nothing.)"));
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
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${STYLE}${FILE_STYLE}</style></head><body><main><div class="m">peer&gt;<i>●</i>&lt;link</div><h1>${esc(title)}</h1>${body}<noscript><p>This page needs JavaScript.</p></noscript></main>${c}<script nonce="${nonce}">${FORMS}${script}</script></body></html>`,
    { headers },
  );
}

export const sendPage = (c: { id: string; pk: string; max: number; kinds: string[] }, session: string | null): Response =>
  filePage(
    session ? `Send a file to "${session}"` : "Send a file to your coding session",
    `<label class="d" id="d"><input type="file" id="f" accept="${c.kinds.map((k) => `.${k}`).join(",")}"><b>Choose a file</b><br>or drop it here</label><p id="s" role="status" aria-live="polite"></p><div id="p"><p class="s">Pictures, PDFs, text and code, at most ${Math.round(c.max / 1_000_000)} MB. Your browser encrypts the file for the computer of the session: the peerlink server cannot read it, and stores nothing of it.</p><p class="s"><strong>Use this page only when your own chat gave you the link.</strong> The file goes to this one session of the person who made the link.</p><small>The link works one time, for 30 minutes.</small></div>`,
    SEND,
    c,
  );

