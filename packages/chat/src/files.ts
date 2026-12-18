// Files between the person of a chat app and ONE session. A connector that was added by its address gets no files from
// Claude (claude.com/docs/connectors/building/files), so a link of this Worker carries the file. ChatGPT gives one itself.
// A link belongs to the session that the chat app named, from the moment it is made, and never moves to another one: the
// page says the session's name in its title, and never asks which session.
//
//   GET  /f/<link>          the page: choose a file for "shop", or save one from it
//   PUT  /f/<link>          the file, sealed in the browser for the session's computer (header x-peerlink-sealed: 1)
//   PUT  /f/<link>/<name>   the plain file, from a program: "curl -T photo.jpg <link>/". It is sealed here at once
//   POST /f/<link>/get      the locked file of a session; the page opens it with the key after "#"
//   POST /f/<link>/done     the page has it: the link ends
//
// Nothing is stored, here or at the relay: the file goes through the session's open connection, with the SHA-256 of the
// original bytes inside the sealed form, and the receiver checks it. No file is ever shown as a page of this address.
// The relay gets only the hash of a link.
import { CHECKED_FILE_EXTRA, FILE_KINDS, FILE_KINDS_TEXT, fromB64, openForPage, outsideFileName, sealCheckedFile } from "@peerlink/protocol";
import { cleanFolder, hashOf, type Env, type LinkInfo } from "./door.ts";
import { endPage, savePage, sendPage } from "./page.ts";
import { limitText } from "./mcp.ts";

export const LINK = /^\/f\/([A-Za-z0-9_-]{22})(?:\/([^/]*))?$/;

const say = (text: string, status = 200): Response => new Response(`${text}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
const DEAD = "This link does not work any more. Ask in the chat for a new one.";
const mb = (n: number): string => `${Math.round(n / 1_000_000)} MB`;

/** Why a link refused, in words for a person. Null: a problem of the server. */
export function linkRefusal(e: unknown): { text: string; status: number } | null {
  const m = /(?:^|: )(link_used|link_busy|not_found|unknown_code|file_too_big|files_limit|file_refused|rate_limited|files_off|server_limit): ([^]*)/.exec(e instanceof Error ? e.message : String(e));
  switch (m?.[1]) {
    case "link_used":
    case "not_found":
    case "unknown_code":
      return { text: DEAD, status: 410 };
    case "link_busy":
      return { text: "The coding session did not confirm the file. Try again.", status: 409 };
    case "file_refused":
      return { text: /complete/.test(m[2] ?? "") ? "The file did not arrive complete. Try again." : "The coding session did not take this file.", status: 422 };
    case "file_too_big":
      return { text: "The file is too big.", status: 413 };
    case "files_limit":
      return { text: "Too many files came to this person today. Try again tomorrow.", status: 429 };
    case "rate_limited":
      return { text: "Too many requests for now. Try again later.", status: 429 };
    case "server_limit":
      return { text: limitText(e), status: 503 };
    case "files_off":
      return { text: "This peerlink server takes no files.", status: 501 };
    default:
      return null;
  }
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
    name = outsideFileName(given) ?? "";
    if (!name) return say(`${FILE_KINDS_TEXT}. Nothing was sent.`, 415);
  }
  const body = await readUpTo(req, info.maxBytes + (sealed ? CHECKED_FILE_EXTRA : 0));
  if (!body) return say(`A file can be at most ${mb(info.maxBytes)}. Nothing was sent.`, 413);
  if (!body.length || (sealed && (body[0] !== 3 || body.length < 83))) return say("The file is empty. Nothing was sent.", 400);
  // (A plain file from a program: this Worker has the original bytes, so it makes the SHA-256 that the session's computer checks.)
  await env.RELAY.filePut(hashOf(link), sealed ? body : await sealCheckedFile({ name, bytes: body }, fromB64(info.boxPk), info.id));
  return say("Sent. The coding session has the file now.");
}

export async function fileRoute(req: Request, env: Env, link: string, rest: string | undefined): Promise<Response> {
  const page = req.method === "GET" || req.method === "HEAD";
  try {
    // (The relay gets the hash of the link. A link whose session is closed is gone: it ends with its session.)
    const info = await env.RELAY.fileInfo(hashOf(link));
    if (!info) return page ? endPage("This link does not work any more", "A link for a file works one time, for a short time, and while its coding session is open. Ask in the chat for a new one.", 410) : say(DEAD, 410);
    if (page) {
      if (rest) return Response.redirect(`${env.ISSUER}/f/${link}`, 302);
      if (info.state === "used") return endPage("This link was used already", "The file is with the coding session. For another file, ask in the chat for a new link.", 410);
      // The session's name was locked with a key from the plain link: the relay, which has only the hash, can make none. A name that does not open: no name.
      const session = cleanFolder(openForPage(link, info.name) ?? "", 110) || null;
      return info.dir === "in" ? sendPage({ id: info.id, pk: info.boxPk, max: info.maxBytes, kinds: FILE_KINDS }, session) : savePage(session);
    }
    if (req.method === "PUT") return await put(req, env, link, info, rest);
    if (req.method === "POST" && info.dir === "out" && rest === "get")
      return new Response((await env.RELAY.fileTake(hashOf(link))) as Uint8Array<ArrayBuffer>, { headers: { "content-type": "application/octet-stream", "content-disposition": "attachment", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
    if (req.method === "POST" && info.dir === "out" && rest === "done") {
      await env.RELAY.fileTaken(hashOf(link));
      return say("ok");
    }
    return say("not found", 404);
  } catch (e) {
    const no = linkRefusal(e);
    if (!no) throw e;
    return say(no.text, no.status);
  }
}

// ---------------------------------------------------------------- for the tool peerlink_send_file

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
