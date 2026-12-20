// The relay behind this Worker (packages/relay/src/chat-entry.ts), and the keys between the two. This Worker gives the
// relay only the HASH of an address and of a link for a file, never the plain value, and a session's name only as a tag
// and as a locked name (packages/protocol/src/chat.ts).
import { CHAT_ADDR_RE, chatConnectProof, chatHash, chatKeyHash, chatNameTag, chatSameHolds, fromB64, openChatAnswer, openChatName, randomBytes, sealBox, toB64, toB64url, utf8, type ChatGot } from "@peerlink/protocol";

export interface AppAuth {
  app: string;
  keyHash: string;
}

/**
 * The relay's word for a session (relay chat-apps.ts SessionWord): waiting = its agent waits at a permission question;
 * offline = its computer is not reachable; opens / opening / works / done = the window is closed and the background
 * service holds the session for this chat app.
 */
export type SessionState = "open" | "busy" | "waiting" | "closed" | "offline" | "opens" | "opening" | "works" | "done";

/** What the relay says about an address before the sign-in. */
export interface AddrInfo {
  /** One app can sign in now. */
  takes: boolean;
  /** An app signed in with this address: nothing opens it again. */
  used: boolean;
  /** The session that made the address is not open. */
  closed: boolean;
  /** The person's username, or null. */
  account: string | null;
  /** For "mcp start <row>": that session's name and the row, locked with a key from the plain address. */
  first: string;
}

export interface SharedSession {
  /** The name, locked with the app's key. */
  label: string;
  state: SessionState;
}

export interface SendAnswer {
  status: "sent" | "closed" | "offline" | "unconfirmed" | "not_shared" | "no_file";
  session: SessionState;
  sessions?: SharedSession[];
  account: string | null;
  /** For a message with a file: until when its link works, and how big the file can be. */
  until?: number;
  maxBytes?: number;
}

export interface ReadAnswer {
  got?: ChatGot;
  /** The session is not open now: what it had for this message is not there any more. */
  gone?: "closed" | "offline";
  label: string;
  session: SessionState;
  account: string | null;
  /** A call with no id, and nothing was unread: `got` is the newest message of this app, read before. */
  again?: true;
  /** A call with no id: nothing could be read (`label` is ""). */
  none?: true;
  /** A call with no id: every shared session with its state. */
  sessions?: SharedSession[];
}

/** What the relay says about a link. */
export interface LinkInfo {
  /** "in": a file for the session. "out": a file of the session for the person of the chat. */
  dir: "in" | "out";
  id: string;
  state: "open" | "used";
  until: number;
  maxBytes: number;
  boxPk: string;
  /** The session's name, locked with a key from the plain link. */
  name: string;
}

/** Every first value is a hash (of an address, or of a link). */
export interface Relay {
  exists(hash: string): Promise<boolean>;
  look(hash: string): Promise<AddrInfo | null>;
  ownerPk(hash: string): Promise<string>;
  letIn(hash: string, a: { keyHash: string; host: string; known: boolean; box: string }): Promise<{ app: string }>;
  boxPk(hash: string, a: AppAuth): Promise<string>;
  sessions(hash: string, a: AppAuth): Promise<{ account: string | null; sessions: SharedSession[] }>;
  send(hash: string, a: AppAuth, m: { id: string; tag: string; ciphertext: string }): Promise<SendAnswer>;
  read(hash: string, a: AppAuth, msg: { id: string; tag: string } | null, waitMs: number): Promise<ReadAnswer | null>;
  // Links for one file.
  fileOpen(hash: string, a: AppAuth, m: { id: string; tag: string; link: string; ciphertext: string }): Promise<SendAnswer>;
  fileInfo(link: string): Promise<LinkInfo | null>;
  filePut(link: string, sealed: Uint8Array): Promise<{ ok: true }>;
  fileTake(link: string): Promise<Uint8Array>;
  fileTaken(link: string): Promise<void>;
  /**
   * One request of this network that cost a storage call for nothing ("miss", "token"), or one registration ("register"):
   * counted by the relay for this day. true: the network is over its number (relay chat-entry.ts net).
   */
  net(kind: "miss" | "token" | "register", ip: string): Promise<boolean>;
}

export interface Env {
  OAUTH_KV: KVNamespace;
  RELAY: Relay;
  RL?: RateLimit;
  ISSUER: string;
  /** Tests only: how long a call waits for an answer, in milliseconds (the real time is 45 seconds). */
  WAIT_MS?: string;
  /** The sign-in code of the review account (review.ts), a Worker secret. Not set: there is no review account. */
  REVIEW_CODE?: string;
}

/**
 * What belongs to one connected chat app. It exists only inside the app's token, encrypted with it. No session and no name:
 * the person shares sessions later, and the chat app names one in each call.
 */
export interface Props {
  /** The id of the app's address (the relay never gets it: only its hash). */
  addr: string;
  app: string;
  /** 32 bytes, base64: makes the tags of names, opens names and answers. The relay has its hash. */
  key: string;
  /** The owner's public key (base64): a message is sealed to it. New keys of the owner end every connection, so it never changes under a token. */
  pk: string;
  /** The review account (review.ts): sample sessions of this Worker, never the relay. */
  review?: true;
}

export const ADDR = CHAT_ADDR_RE;
export const addrUrl = (env: Env, id: string): string => `${env.ISSUER}/m/${id}`;
/**
 * The one address for every person: the directory listings of Claude and ChatGPT. Its sign-in asks for the one-time code
 * of "peerlink mcp start" (code.ts) or the person's own address, and its token holds that address as /m/<id> does.
 */
export const sharedUrl = (env: Env): string => `${env.ISSUER}/mcp`;

/** The address id inside one of our addresses, or null. */
export function addrOf(env: Env, url: string | null | undefined): string | null {
  const start = `${env.ISSUER}/m/`;
  const id = url?.startsWith(start) ? url.slice(start.length).split("?")[0]! : "";
  return ADDR.test(id) ? id : null;
}

export const hashOf = chatHash;
const keyOf = (p: Props): Uint8Array => fromB64(p.key);
export const authOf = (p: Props): AppAuth => ({ app: p.app, keyHash: chatKeyHash(keyOf(p)) });
/**
 * The tag of a session's name for this app: the relay compares it with the tag that the owner's helper gave. `folder`:
 * only for a session whose name another session of this app has too.
 */
export const tagOf = (p: Props, name: string, folder?: string): string => chatNameTag(keyOf(p), name, folder);
/** A locked name: the session's name, its folder, and whether another shared session has the same name. */
export function nameOf(p: Props, label: string): { name: string; folder: string; two: boolean } | null {
  const n = openChatName(keyOf(p), label);
  const name = cleanName(n?.name ?? "");
  return n && name ? { name, folder: cleanFolder(n.folder), two: n.two } : null;
}
/** One answer, with the message and the session's tag that the helper locked into it: null when it is not for this key. */
export const openAnswer = (p: Props, box: string): ReturnType<typeof openChatAnswer> => openChatAnswer(keyOf(p), box);
/** The helper's proof that the asked message is a repeat of `first` (its answers are those of `first`). */
export const sameHolds = (p: Props, asked: string, first: string, proof: unknown): boolean => chatSameHolds(keyOf(p), asked, first, proof);

/**
 * A new app's key. The owner's helper gets it sealed, with the host that the sign-in checked and this Worker's proof that it
 * made the box: an HMAC with a key from the plain address `addr`, which the relay never gets (protocol chatConnectProof). So a
 * relay cannot make itself a chat app of the owner. The app has the key only inside its token.
 */
export async function newApp(ownerPk: string, from: { host: string; local: boolean }, addr: string): Promise<{ key: string; keyHash: string; box: string }> {
  const key = randomBytes(32);
  const b = { key: toB64(key), host: from.host, local: from.local };
  return { key: b.key, keyHash: chatKeyHash(key), box: await sealFor(ownerPk, JSON.stringify({ ...b, proof: chatConnectProof(addr, b) })) };
}

export async function sealFor(boxPk: string, text: string): Promise<string> {
  return toB64(await sealBox(utf8(text), fromB64(boxPk)));
}

export const newLink = (): string => toB64url(randomBytes(16));

/** A name as data: only what a session's name can have (letters, digits, spaces and . _ -), at most 40 characters. So it holds no quote and no line break. */
export const cleanName = (s: unknown): string => (typeof s === "string" ? s : "").normalize("NFC").replace(/[^\p{L}\p{M}\p{N} ._-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 40);
/** A folder as data (packages/protocol chatFolder): the same signs as a name, and "/" between its two parts. */
export const cleanFolder = (s: unknown, max = 60): string => (typeof s === "string" ? s : "").normalize("NFC").replace(/[^\p{L}\p{M}\p{N} ./_-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
