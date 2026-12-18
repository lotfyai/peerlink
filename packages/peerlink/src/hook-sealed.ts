// An event that peerlink itself sends to a webhook (`peerlink hook send`, and peerlink's step for GitHub Actions) is sealed
// on the sender's computer for the public key of the person who owns the webhook. The server passes sealed bytes on and
// can read nothing of them: no text, no file, no file name. Only that person's helper opens them.
//
//   request body = sealed box ( 4 bytes: the length of the head | the head, as JSON | the bytes of the file, if there is one )
//   content type = application/vnd.peerlink.sealed
//
// A sealed box says nothing about its sender (anybody can make one for a public key). So the head carries a proof:
//   "hmac":   HMAC-SHA256 with the webhook's signing secret, over signedText()
//   "github": the identity token of the GitHub Actions run, whose audience names the hash of signedText()
// signedText() covers the id of the event, its time, its text and the file's name, size and SHA-256 (over the file's
// original bytes), so nothing of it can be changed or put beside another proof. This file has no secrets and needs no
// peerlink account: the sender runs it too.
import { createHash, createHmac } from "node:crypto";
import { concat, fromUtf8, openSealBox, sealBox, utf8 } from "@peerlink/protocol";

export const SEALED_TYPE = "application/vnd.peerlink.sealed";
/** The head of a sealed event is small: the text of an event is at most this long (bytes). */
export const SEALED_TEXT_MAX = 256 * 1024;

export interface SealedHead {
  v: 1;
  /** A random id of this event: the same event again (a second try of the sender) has the same id, and arrives one time. */
  id: string;
  /** Unix time in seconds, of this try. */
  ts: number;
  /** The event: JSON or plain text, as the sender wrote it. */
  text: string;
  /** A file comes with it: its name, its length, and the SHA-256 of its bytes as they are on the sender's disk. */
  file?: { name: string; size: number; sha256: string };
  proof: { kind: "hmac"; mac: string } | { kind: "github"; token: string };
}

export const sha256Hex = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");

/** Exactly what a proof covers. (No field can hold a line break but the text, and of the text only its hash is here.) */
export function signedText(h: Pick<SealedHead, "id" | "ts" | "text" | "file">): string {
  const file = h.file ? `${h.file.sha256}\n${h.file.size}\n${sha256Hex(utf8(h.file.name))}` : "-";
  return `peerlink hook v1\n${h.id}\n${h.ts}\n${sha256Hex(utf8(h.text))}\n${file}`;
}

export const macOf = (secret: string, h: Pick<SealedHead, "id" | "ts" | "text" | "file">): string => createHmac("sha256", secret).update(signedText(h)).digest("hex");

/** The audience that a GitHub Actions token must have for this event at this webhook address. */
export const audienceOf = (url: string, h: Pick<SealedHead, "id" | "ts" | "text" | "file">): string => `${url}?sha256=${sha256Hex(utf8(signedText(h)))}`;

/** The request body: only the owner of `boxPk` can open it. */
export async function sealEvent(head: SealedHead, file: Uint8Array | null, boxPk: Uint8Array): Promise<Uint8Array> {
  const json = utf8(JSON.stringify(head));
  const len = new Uint8Array([json.length >>> 24, (json.length >>> 16) & 255, (json.length >>> 8) & 255, json.length & 255]);
  return sealBox(concat(len, json, file ?? new Uint8Array()), boxPk);
}

const ID = /^[A-Za-z0-9_-]{16,64}$/;

/** What is inside an opened box, with every field checked for its form. null: not a sealed event of this version. */
export function readOpened(plain: Uint8Array): { head: SealedHead; file: Uint8Array | null } | null {
  if (plain.length < 4) return null;
  const len = ((plain[0]! << 24) | (plain[1]! << 16) | (plain[2]! << 8) | plain[3]!) >>> 0;
  if (len > SEALED_TEXT_MAX + 16 * 1024 || plain.length < 4 + len) return null;
  let h: SealedHead;
  try {
    h = JSON.parse(fromUtf8(plain.subarray(4, 4 + len))) as SealedHead;
  } catch {
    return null;
  }
  if (!h || typeof h !== "object" || h.v !== 1 || typeof h.id !== "string" || !ID.test(h.id) || !Number.isInteger(h.ts) || typeof h.text !== "string" || utf8(h.text).length > SEALED_TEXT_MAX) return null;
  const p = h.proof as { kind?: unknown; mac?: unknown; token?: unknown } | undefined;
  if (!p || !((p.kind === "hmac" && typeof p.mac === "string" && /^[0-9a-f]{64}$/.test(p.mac)) || (p.kind === "github" && typeof p.token === "string" && p.token.length <= 8000))) return null;
  const rest = plain.subarray(4 + len);
  if (h.file === undefined) return rest.length ? null : { head: h, file: null };
  const f = h.file as { name?: unknown; size?: unknown; sha256?: unknown };
  if (!f || typeof f.name !== "string" || !f.name || f.name.length > 500 || !Number.isInteger(f.size) || typeof f.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256)) return null;
  return { head: h, file: rest };
}

/** Open a request body with one key pair. null: not sealed for this key, or changed on the way. */
export async function openEvent(body: Uint8Array, boxPk: Uint8Array, boxSk: Uint8Array): Promise<{ head: SealedHead; file: Uint8Array | null } | null> {
  try {
    return readOpened(await openSealBox(body, boxPk, boxSk));
  } catch {
    return null;
  }
}
