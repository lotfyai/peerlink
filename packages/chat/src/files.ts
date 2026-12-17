// Files between the person of a chat app and the session. A connector that was added by its address gets no files from
// Claude (claude.com/docs/connectors/building/files), so a link of this Worker carries the file. ChatGPT gives one itself.
//
//   GET  /f/<link>          the page: choose a file, or save one
//   PUT  /f/<link>          the file, sealed in the browser (header x-peerlink-sealed: 1)
//   PUT  /f/<link>/<name>   the plain file, from a program: "curl -T photo.jpg <link>/". It is sealed here at once
//   POST /f/<link>/get      the locked file of a session; the page opens it with the key after "#"
//   POST /f/<link>/done     the page has it: the copy at the server goes
//
// Nothing is stored or logged here, and no file is ever shown as a page of this address.
import { OUTSIDE_FILE_EXTRA, fromB64, randomBytes, sealOutsideFile, toB64url, ulid, type McpPlain } from "@peerlink/protocol";
import { authOf, proofOf, sealFor, type Env, type LinkInfo, type Props } from "./door.ts";
import { endPage, savePage, sendPage } from "./page.ts";

export const LINK = /^\/f\/([A-Za-z0-9_-]{22})(?:\/([^/]*))?$/;
/** What peerlink takes (packages/peerlink/src/files.ts checks the content; here only the name, for a quick answer). */
export const KINDS = "md txt json csv yaml yml toml log xml html css js ts jsx tsx py go rs java kt swift rb php c h cpp cs sh sql png jpg jpeg webp gif pdf".split(" ");

const say = (text: string, status = 200): Response => new Response(`${text}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
const DEAD = "This link does not work any more. Ask in the chat for a new one.";
const mb = (n: number): string => `${Math.round(n / 1_000_000)} MB`;

/** Why a link refused, in words for a person. Null: a problem of the server. */
export function linkRefusal(e: unknown): { text: string; status: number } | null {
  const m = /(?:^|: )(link_used|link_busy|not_found|unknown_code|file_too_big|files_limit|session_full|bucket_full|files_off): ([^]*)/.exec(e instanceof Error ? e.message : String(e));
  switch (m?.[1]) {
    case "link_used":
    case "not_found":
    case "unknown_code":
      return { text: DEAD, status: 410 };
    case "link_busy":
      return { text: "Another upload with this link is running.", status: 409 };
    case "file_too_big":
      return { text: "The file is too big.", status: 413 };
    case "files_limit":
      return { text: "Too many files came to this session today. Try again tomorrow.", status: 429 };
    case "session_full":
    case "bucket_full":
      return { text: "There is no room for more files now. Try again later.", status: 429 };
    case "files_off":
      return { text: "This peerlink server takes no files.", status: 501 };
    default:
      return null;
  }
}

/** The last part of a name, with a kind that peerlink takes; else why not. */
export function goodName(raw: string): { name: string } | { no: string } {
  const name = raw.split(/[\\/]/).pop()!.normalize("NFC").replace(/\p{C}/gu, "").trim().slice(-200);
  const kind = /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toLowerCase() ?? "";
  return KINDS.includes(kind) ? { name } : { no: "peerlink takes PNG, JPEG, WebP and GIF pictures, PDFs, and text and code files. Nothing was sent." };
}

/** A body of at most `max` bytes, or null when it is longer. */
export async function readUpTo(r: Request | Response, max: number): Promise<Uint8Array | null> {
  if (Number(r.headers.get("content-length") ?? 0) > max) return null;
  const parts: Uint8Array[] = [];
  let n = 0;
  if (r.body)
    for (const reader = r.body.getReader(); ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      parts.push(value);
    }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function put(req: Request, env: Env, link: string, info: LinkInfo, rawName: string | undefined): Promise<Response> {
  const sealed = req.headers.get("x-peerlink-sealed") === "1";
  if (info.dir !== "in" || info.state === "used") return say(DEAD, 410);
  let name = "";
  if (!sealed) {
    let given: string;
    try {
      given = decodeURIComponent(rawName ?? "");
    } catch {
      given = "";
    }
    if (!given) return say("Put the name of the file at the end of the address, for example: curl -T photo.jpg <link>/", 400);
    const ok = goodName(given);
    if ("no" in ok) return say(ok.no, 415);
    name = ok.name;
  }
  const body = await readUpTo(req, info.maxBytes + (sealed ? OUTSIDE_FILE_EXTRA : 0));
  if (!body) return say(`A file can be at most ${mb(info.maxBytes)}. Nothing was sent.`, 413);
  if (!body.length || (sealed && (body[0] !== 1 || body.length < 51))) return say("The file is empty. Nothing was sent.", 400);
  await env.RELAY.filePut(link, sealed ? body : await sealOutsideFile({ name, bytes: body }, fromB64(info.boxPk), info.id));
  return say("Sent. The coding session has the file now.");
}

export async function fileRoute(req: Request, env: Env, link: string, rest: string | undefined): Promise<Response> {
  const page = req.method === "GET" || req.method === "HEAD";
  try {
    const info = await env.RELAY.fileInfo(link);
    if (!info) return page ? endPage("This link does not work any more", "A link for a file works one time and for a short time. Ask in the chat for a new one.", 410) : say(DEAD, 410);
    if (page) {
      if (rest) return Response.redirect(`${env.ISSUER}/f/${link}`, 302);
      if (info.state === "used") return endPage("This link was used already", "The file is with the coding session. For another file, ask in the chat for a new link.", 410);
      return info.dir === "in" ? sendPage({ id: info.id, pk: info.boxPk, max: info.maxBytes, kinds: KINDS }) : savePage();
    }
    if (req.method === "PUT") return await put(req, env, link, info, rest);
    if (req.method === "POST" && info.dir === "out" && rest === "get")
      return new Response((await env.RELAY.fileTake(link)) as Uint8Array<ArrayBuffer>, { headers: { "content-type": "application/octet-stream", "content-disposition": "attachment", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
    if (req.method === "POST" && info.dir === "out" && rest === "done") {
      await env.RELAY.fileTaken(link);
      return say("ok");
    }
    return say("not found", 404);
  } catch (e) {
    const no = linkRefusal(e);
    if (!no) throw e;
    return say(no.text, no.status);
  }
}

// ---------------------------------------------------------------- for the tool send_file

export interface OpenLink {
  msg: string;
  link: string;
  url: string;
  info: { id: string; maxBytes: number };
  boxPk: string;
}

/** The message goes to the relay now, and to the session with the file. */
export async function openLink(env: Env, p: Props, text: string): Promise<OpenLink> {
  const auth = await authOf(p);
  const boxPk = await env.RELAY.boxPk(p.door, auth);
  const [msg, file, link] = [ulid(), ulid(), toB64url(randomBytes(16))];
  const plain: McpPlain = { t: "mcp", id: msg, app: p.app, text, at: Date.now(), proof: await proofOf(p, msg, text, file), file };
  const r = await env.RELAY.fileOpen(p.door, auth, { id: msg, file, link, ciphertext: await sealFor(boxPk, JSON.stringify(plain)) });
  return { msg, link, url: `${env.ISSUER}/f/${link}`, info: { id: file, maxBytes: r.maxBytes }, boxPk };
}

/** ChatGPT gives an address of its own file store. This Worker asks no other server. */
const STORES = ["oaiusercontent.com", "openai.com", "chatgpt.com"];

export async function fetchFromChat(url: string, max: number): Promise<{ bytes: Uint8Array; type: string } | { no: string }> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { no: "The file's address is not valid. Nothing was sent." };
  }
  if (u.protocol !== "https:" || u.port || u.username || !STORES.some((s) => u.hostname === s || u.hostname.endsWith(`.${s}`))) return { no: "The file's address is not one of the chat app. Nothing was sent." };
  const r = await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!r || r.status !== 200) {
    await r?.body?.cancel().catch(() => {});
    return { no: "The chat app did not give the file. Nothing was sent. Try again." };
  }
  const bytes = await readUpTo(r, max);
  return bytes ? { bytes, type: r.headers.get("content-type") ?? "" } : { no: `A file can be at most ${mb(max)}. Nothing was sent.` };
}
