// The relay behind this Worker (packages/relay/src/chat-entry.ts), and the keys between the two.
import { fromB64, fromUtf8, mcpProofText, randomBytes, sealBox, toB64, toB64url, toHex, utf8 } from "@peerlink/protocol";
import { xsalsa20poly1305 } from "@noble/ciphers/salsa.js";

export interface AppAuth {
  app: string;
  keyHash: string;
}

export type SessionState = "open" | "busy" | "waiting" | "closed";

export interface ReadResult {
  id: string;
  state: "upload" | "sent" | "working" | "waiting" | "done" | "expired";
  answers: string[];
  session: SessionState;
  /** A file of this message waits for its session until then; after that it is deleted. */
  file_until?: number;
}

export interface Relay {
  look(id: string): Promise<DoorInfo | null>;
  ownerPk(id: string): Promise<string>;
  letIn(id: string, a: { app: string; keyHash: string; name: string; host: string; known: boolean; box: string }): Promise<void>;
  boxPk(id: string, a: AppAuth): Promise<string>;
  send(id: string, a: AppAuth, m: { id: string; dedupe: string; ciphertext: string }): Promise<{ id: string; repeated: boolean }>;
  read(id: string, a: AppAuth, msg: string | null): Promise<ReadResult | null>;
  state(id: string, a: AppAuth): Promise<SessionState>;
  // Links for one file (packages/relay/src/file-links.ts).
  fileOpen(id: string, a: AppAuth, m: { id: string; file: string; link: string; ciphertext: string }): Promise<{ until: number; maxBytes: number; closed?: boolean }>;
  fileInfo(link: string): Promise<LinkInfo | null>;
  filePut(link: string, sealed: Uint8Array): Promise<{ closed: boolean }>;
  fileTake(link: string): Promise<Uint8Array>;
  fileTaken(link: string): Promise<void>;
}

/** What the relay says about an address before the sign-in. */
export interface DoorInfo {
  /** One new app can connect now. */
  takes: boolean;
  closed: boolean;
  /** The helper is too old for this way to connect. */
  old: boolean;
  /** The name of the session, locked (sessionLabel). */
  label: string;
}

/** What the relay says about a link. */
export interface LinkInfo {
  /** "in": a file for the session. "out": a file of the session for the person of the chat. */
  dir: "in" | "out";
  id: string;
  state: "open" | "busy" | "used";
  until: number;
  maxBytes: number;
  boxPk: string;
}

export interface Env {
  OAUTH_KV: KVNamespace;
  RELAY: Relay;
  RL?: RateLimit;
  ISSUER: string;
}

/** What belongs to one connected app. It exists only inside the app's token, encrypted with it. */
export interface Props {
  door: string;
  app: string;
  /** 32 bytes, base64: opens the answers for this app. The relay has its hash. */
  key: string;
  /** The owner's name for the session. */
  label: string;
}

/** The address id of a session's MCP: 22 characters. */
export const DOOR = /^[A-Za-z0-9_-]{22}$/;
export const doorUrl = (env: Env, id: string): string => `${env.ISSUER}/s/${id}`;

/** The address id inside one of our addresses, or null. */
export function doorOf(env: Env, url: string | null): string | null {
  const start = `${env.ISSUER}/s/`;
  const id = url?.startsWith(start) ? url.slice(start.length).split("?")[0]! : "";
  return DOOR.test(id) ? id : null;
}

const hash = async (data: Uint8Array): Promise<string> => toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>)));

export const authOf = async (p: Props): Promise<AppAuth> => ({ app: p.app, keyHash: await hash(fromB64(p.key)) });

async function hmac(p: Props, text: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", fromB64(p.key) as Uint8Array<ArrayBuffer>, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", k, utf8(text) as Uint8Array<ArrayBuffer>)));
}

/** The same text from the same app, as a value that tells the relay nothing about the text. */
export const fingerprint = (p: Props, text: string): Promise<string> => hmac(p, `same\n${text}`);

/** This app wrote this message (McpPlain.proof): the owner's helper checks it. */
export const proofOf = (p: Props, id: string, text: string, file?: string): Promise<string> => hmac(p, mcpProofText(id, text, file));

/** A new app's id and key. The owner's helper gets the key sealed; the app has it only inside its token. */
export async function newApp(ownerPk: string): Promise<{ app: string; key: string; keyHash: string; box: string }> {
  const key = randomBytes(32);
  return { app: toB64url(randomBytes(16)), key: toB64(key), keyHash: await hash(key), box: await sealFor(ownerPk, JSON.stringify({ key: toB64(key) })) };
}

/** The session's name: locked by the helper with a key from the address, so the relay stores no name. */
export async function sessionLabel(door: string, box: string): Promise<string> {
  try {
    const k = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(`peerlink session name\n${door}`) as Uint8Array<ArrayBuffer>));
    const b = fromB64(box);
    return fromUtf8(xsalsa20poly1305(k, b.subarray(0, 24)).decrypt(b.subarray(24))).slice(0, 40);
  } catch {
    return "";
  }
}

export async function sealFor(boxPk: string, text: string): Promise<string> {
  return toB64(await sealBox(utf8(text), fromB64(boxPk)));
}

/** One answer: nonce (24 bytes) and libsodium's secretbox. Null: not for this key. */
export function openAnswer(p: Props, box: string): string | null {
  try {
    const b = fromB64(box);
    return fromUtf8(xsalsa20poly1305(fromB64(p.key), b.subarray(0, 24)).decrypt(b.subarray(24)));
  } catch {
    return null;
  }
}
