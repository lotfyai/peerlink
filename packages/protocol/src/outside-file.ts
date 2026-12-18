// A file from outside peerlink (a chat app, a webhook) for one session, and a file of a session for a chat app's person.
// The browser page of packages/chat makes and opens the same two forms with WebCrypto: keep both in step.
//
//   sealed, for a session:  1 | ephemeral X25519 key (32) | AES-256-GCM( name + bytes )
//                           key = HKDF-SHA256( X25519, salt: ephemeral key + owner's key, info: LABEL + the file's id )
//   locked, for a browser:  2 | AES-256-GCM( name + bytes ), with a fresh key that stands after "#" in the link
//
// Each key is used one time, so the nonce is zero. Inside: the length of the name (2 bytes), the name, the file.
import { x25519 } from "@noble/curves/ed25519.js";
import { concat, fromUtf8, randomBytes, utf8 } from "./encoding.ts";

const LABEL = "peerlink outside file v1\n";
const MAX_NAME_BYTES = 1000;
/** What sealing adds to a file at most (name included). */
export const OUTSIDE_FILE_EXTRA = 1 + 32 + 16 + 2 + MAX_NAME_BYTES;

export interface OutsideFile {
  /** As the sender wrote it: not checked. */
  name: string;
  bytes: Uint8Array;
}

/** The kinds that peerlink takes, by the end of the name. (The helper checks the content too: packages/peerlink/src/files.ts.) */
export const FILE_KINDS = "md txt json csv yaml yml toml log xml html css js ts jsx tsx py go rs java kt swift rb php c h cpp cs sh sql png jpg jpeg webp gif pdf".split(" ");
export const FILE_KINDS_TEXT = "peerlink takes PNG, JPEG, WebP and GIF pictures, PDFs, and text and code files";

/** The last part of a name from outside, or null when its kind is not taken. */
export function outsideFileName(raw: string): string | null {
  const name = raw.split(/[\\/]/).pop()!.normalize("NFC").replace(/\p{C}/gu, "").trim().slice(-200);
  return FILE_KINDS.includes(/\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toLowerCase() ?? "") ? name : null;
}

type Raw = Uint8Array<ArrayBuffer>;
const gcm = { name: "AES-GCM", iv: new Uint8Array(12) };

function pack(f: OutsideFile): Uint8Array {
  let name = utf8(f.name);
  if (name.length > MAX_NAME_BYTES) name = utf8([...f.name].slice(-200).join("")); // the end has the file's kind
  return concat(new Uint8Array([name.length >> 8, name.length & 255]), name, f.bytes);
}

function unpack(b: Uint8Array): OutsideFile | null {
  const n = (b[0]! << 8) | b[1]!;
  if (b.length < 2 + n || n > MAX_NAME_BYTES) return null;
  try {
    return { name: fromUtf8(b.subarray(2, 2 + n)), bytes: b.slice(2 + n) };
  } catch {
    return null;
  }
}

async function sharedKey(secret: Uint8Array, eph: Uint8Array, owner: Uint8Array, id: string, use: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const k = await crypto.subtle.importKey("raw", secret as Raw, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: concat(eph, owner) as Raw, info: utf8(LABEL + id) as Raw }, k, { name: "AES-GCM", length: 256 }, false, [use]);
}

/** Only the owner of `boxPk` opens it, and only as the file with this id. */
export async function sealOutsideFile(f: OutsideFile, boxPk: Uint8Array, id: string): Promise<Uint8Array> {
  const sk = randomBytes(32);
  const eph = x25519.getPublicKey(sk);
  const key = await sharedKey(x25519.getSharedSecret(sk, boxPk), eph, boxPk, id, "encrypt");
  return concat(new Uint8Array([1]), eph, new Uint8Array(await crypto.subtle.encrypt(gcm, key, pack(f) as Raw)));
}

export async function openOutsideFile(sealed: Uint8Array, boxPk: Uint8Array, boxSk: Uint8Array, id: string): Promise<OutsideFile | null> {
  if (sealed.length < 51 || sealed[0] !== 1) return null;
  try {
    const eph = sealed.slice(1, 33);
    const key = await sharedKey(x25519.getSharedSecret(boxSk, eph), eph, boxPk, id, "decrypt");
    return unpack(new Uint8Array(await crypto.subtle.decrypt(gcm, key, sealed.slice(33) as Raw)));
  } catch {
    return null;
  }
}

export async function lockFile(f: OutsideFile, key: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key as Raw, "AES-GCM", false, ["encrypt"]);
  return concat(new Uint8Array([2]), new Uint8Array(await crypto.subtle.encrypt(gcm, k, pack(f) as Raw)));
}

export async function unlockFile(locked: Uint8Array, key: Uint8Array): Promise<OutsideFile | null> {
  if (locked.length < 19 || locked[0] !== 2) return null;
  try {
    const k = await crypto.subtle.importKey("raw", key as Raw, "AES-GCM", false, ["decrypt"]);
    return unpack(new Uint8Array(await crypto.subtle.decrypt(gcm, k, locked.slice(1) as Raw)));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- the same two forms, with a check of every byte
//
//   3 | ephemeral key (32) | AES-256-GCM( name + SHA-256 of the file + bytes )     sealed, for a session
//   4 | AES-256-GCM( name + SHA-256 of the file + bytes )                          locked, for a browser
//
// The one who has the original file makes the hash (the person's browser, or the session's helper), and the receiver
// checks it before the file is saved. So a file arrives byte for byte, or it does not arrive.

/** What these forms add to a file at most. */
export const CHECKED_FILE_EXTRA = OUTSIDE_FILE_EXTRA + 32;

export interface HashedFile extends OutsideFile {
  /** SHA-256 of `bytes`, in hex: made by the sender, and checked here. */
  sha256: string;
}

const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const digest = async (b: Uint8Array): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest("SHA-256", b as Raw));

async function packChecked(f: OutsideFile): Promise<Uint8Array> {
  const p = pack({ name: f.name, bytes: new Uint8Array() });
  return concat(p, await digest(f.bytes), f.bytes);
}

/** null: it does not open. "changed": it opens, and the bytes are not the bytes that the sender had. */
async function unpackChecked(b: Uint8Array): Promise<HashedFile | "changed" | null> {
  const n = (b[0]! << 8) | b[1]!;
  if (b.length < 2 + n + 32 || n > MAX_NAME_BYTES) return null;
  let name: string;
  try {
    name = fromUtf8(b.subarray(2, 2 + n));
  } catch {
    return null;
  }
  const said = hex(b.subarray(2 + n, 2 + n + 32));
  const bytes = b.slice(2 + n + 32);
  return hex(await digest(bytes)) === said ? { name, bytes, sha256: said } : "changed";
}

export async function sealCheckedFile(f: OutsideFile, boxPk: Uint8Array, id: string): Promise<Uint8Array> {
  const sk = randomBytes(32);
  const eph = x25519.getPublicKey(sk);
  const key = await sharedKey(x25519.getSharedSecret(sk, boxPk), eph, boxPk, id, "encrypt");
  return concat(new Uint8Array([3]), eph, new Uint8Array(await crypto.subtle.encrypt(gcm, key, (await packChecked(f)) as Raw)));
}

export async function openCheckedFile(sealed: Uint8Array, boxPk: Uint8Array, boxSk: Uint8Array, id: string): Promise<HashedFile | "changed" | null> {
  if (sealed.length < 51 + 32 || sealed[0] !== 3) return null;
  try {
    const eph = sealed.slice(1, 33);
    const key = await sharedKey(x25519.getSharedSecret(boxSk, eph), eph, boxPk, id, "decrypt");
    return await unpackChecked(new Uint8Array(await crypto.subtle.decrypt(gcm, key, sealed.slice(33) as Raw)));
  } catch {
    return null;
  }
}

export async function lockCheckedFile(f: OutsideFile, key: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key as Raw, "AES-GCM", false, ["encrypt"]);
  return concat(new Uint8Array([4]), new Uint8Array(await crypto.subtle.encrypt(gcm, k, (await packChecked(f)) as Raw)));
}

export async function unlockCheckedFile(locked: Uint8Array, key: Uint8Array): Promise<HashedFile | "changed" | null> {
  if (locked.length < 19 + 32 || locked[0] !== 4) return null;
  try {
    const k = await crypto.subtle.importKey("raw", key as Raw, "AES-GCM", false, ["decrypt"]);
    return await unpackChecked(new Uint8Array(await crypto.subtle.decrypt(gcm, k, locked.slice(1) as Raw)));
  } catch {
    return null;
  }
}
