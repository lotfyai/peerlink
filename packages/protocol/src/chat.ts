// A chat app (Claude, ChatGPT and others) as a sender: what the chat Worker (packages/chat), the relay and the person's
// helper must make in exactly the same way. A person connects a chat app one time ("peerlink mcp start"); after that the
// person shares a session with it, in that session, and the chat app names the session in each message.
//
// The relay never reads a session's name and never gets a plain address. For each session that a chat app can reach, the
// helper gives the relay two values, both made with the app's key (the helper has it in its key file, the chat Worker has
// it inside the app's token, the relay has only its hash):
//   the name tag     HMAC of the name: the chat Worker makes the same tag from the name in a call, the relay compares
//   the locked name  the name, encrypted: the relay gives it back in the list, the chat Worker opens it
import { xsalsa20poly1305 } from "@noble/ciphers/salsa.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concat, fromB64, fromUtf8, randomBytes, toB64, toHex, utf8 } from "./encoding.ts";
import { ULID_RE } from "./ids.ts";

/** The id in an address of a chat app ("/m/<id>") and in a link for one file ("/f/<id>"): 128 random bits. */
export const CHAT_ADDR_RE = /^[A-Za-z0-9_-]{22}$/;
/** The random id of one connected chat app. As a sender its code is "mcp:<id>". */
export const CHAT_APP_RE = /^[A-Za-z0-9_-]{16,64}$/;
export const CHAT_TAG_RE = /^[0-9a-f]{64}$/;

/**
 * The four tools of the chat Worker. Their names are fixed, and they have "peerlink" in them: the guard of every agent
 * refuses a tool with one of these names, of any MCP server, in a turn that outside text started.
 */
export const CHAT_TOOLS = ["peerlink_list_sessions", "peerlink_ask_session", "peerlink_send_file", "peerlink_get_answer"] as const;

/**
 * How long the address (and the one-time code) of one "peerlink mcp start" lets a chat app in, one time: 24 hours (owner's
 * decision, 2026-12-22; 10 minutes before). One number for the relay, the chat Worker and the person's helper.
 */
export const CHAT_START_MS = 24 * 3_600_000;
/** A chat app's message that is older than this by the helper's own clock is refused. */
export const CHAT_MESSAGE_MAX_AGE_MS = 10 * 60_000;
/** The same text from the same chat app for the same session in this time is the same message. */
export const CHAT_REPEAT_MS = 10 * 60_000;

const TASHKEEL = /[ً-ٰٟـ]/g;

/**
 * The one rule for "the same name": the compatibility form of Unicode, Arabic letters in one form, no accents, no
 * case, no invisible signs, other signs as one space. Two names are the same name when this value is equal. No part of
 * a name and no "nearest" name ever matches.
 */
export function equalName(s: string): string {
  const n = s
    .normalize("NFKC")
    .replace(TASHKEEL, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    // Invisible characters (joiners, direction marks, emoji style) are no part of a name.
    .replace(/[\p{Cf}︀-️⃣]/gu, "")
    // The vowel signs of Hindi, Thai and others stay: without them two different names are the same.
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
  // Only emoji or signs: the text itself, or all such names would be one name.
  return /[\p{L}\p{N}]/u.test(n) ? n : s.normalize("NFKC").trim();
}

/** The hash of an address id or of a link id: all that the relay ever gets of it. */
export const chatHash = (id: string): string => toHex(sha256(utf8(id)));

/**
 * The version of what a helper and the relay say about chat apps (mcp_open, mcp_list). 4: the box of a sign-in carries
 * the chat Worker's proof (chatConnectProof). A helper of an older version hears "update peerlink" and opens nothing.
 */
export const CHAT_PROTOCOL = 4;

/** Two values in time that does not depend on where they differ. */
const sameText = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};

/**
 * What the chat Worker seals for the owner's computer when a chat app signed in with an address: the app's key, the host
 * that the sign-in checked, and the PROOF that the chat Worker made it (M5 of the sixth review). The proof is an HMAC with a
 * key from the plain address id: only the person's computer (it made the address) and the chat Worker (the chat app's
 * requests come to it with the address) have that id. The relay gets only chatHash(id) and lockChatFirst (other labels), so
 * it can make no sign-in: not its own key as a chat app, and not a real box for another address.
 */
export interface ChatConnected {
  /** 32 bytes, base64. */
  key: string;
  host: string;
  local: boolean;
  /** chatConnectProof (hex). */
  proof: string;
}
const connectKey = (addr: string): Uint8Array => sha256(utf8(`peerlink chat connect\n${addr}`));
const connectText = (b: { key: string; host: string; local: boolean }): string => `v1\n${b.key}\n${b.host}\n${b.local ? 1 : 0}`;
export const chatConnectProof = (addr: string, b: { key: string; host: string; local: boolean }): string => toHex(hmac(sha256, connectKey(addr), utf8(connectText(b))));
/** The box of a sign-in, opened: the values when the proof holds for this address, else null. */
export function checkChatConnected(addr: string, v: unknown): ChatConnected | null {
  const b = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  if (!CHAT_ADDR_RE.test(addr) || typeof b.key !== "string" || typeof b.host !== "string" || typeof b.proof !== "string" || !/^[0-9a-f]{64}$/.test(b.proof)) return null;
  const local = b.local === true;
  return sameText(b.proof, chatConnectProof(addr, { key: b.key, host: b.host, local })) ? { key: b.key, host: b.host, local, proof: b.proof } : null;
}
/** The hash of an app's key: all that the relay has of it. */
export const chatKeyHash = (key: Uint8Array): string => toHex(sha256(key));

/**
 * The name tag of a session for one chat app. Two apps have two different tags for one name. `folder`: only when two
 * sessions of one chat app have the same name: then the tag holds the folder too, and the name alone matches none of them.
 */
export const chatNameTag = (key: Uint8Array, name: string, folder?: string): string =>
  toHex(hmac(sha256, key, utf8(`peerlink session tag\n${equalName(name)}${folder ? `\n${equalName(folder)}` : ""}`)));

/**
 * The folder of a session as a chat app sees it: the last two parts of its path ("client-a/api"), so that the person can
 * tell two sessions with one name apart. Only letters, digits, spaces and `. _ -` in each part; at most 60 characters.
 */
export function chatFolder(dir: string): string {
  const parts = dir.split(/[\\/]+/).filter(Boolean).slice(-2).map((p) => p.normalize("NFC").replace(/[^\p{L}\p{M}\p{N} ._-]/gu, " ").replace(/\s+/g, " ").trim()).filter(Boolean);
  return parts.join("/").slice(-60);
}

const boxKey = (use: string, secret: Uint8Array): Uint8Array => sha256(concat(utf8(`peerlink chat ${use}\n`), secret));

function lock(key: Uint8Array, text: string): string {
  const nonce = randomBytes(24);
  return toB64(concat(nonce, xsalsa20poly1305(key, nonce).encrypt(utf8(text))));
}
function open(key: Uint8Array, box: string): string | null {
  try {
    const b = fromB64(box);
    return b.length < 40 ? null : fromUtf8(xsalsa20poly1305(key, b.subarray(0, 24)).decrypt(b.subarray(24)));
  } catch {
    return null;
  }
}

/**
 * A session's name and folder (chatFolder), locked with the app's key. (Not the key of the answers: a locked name never
 * opens as an answer.) `two`: another session of this chat app has the same name, so its tag holds the folder.
 */
export const lockChatName = (key: Uint8Array, name: string, folder = "", two = false): string => lock(boxKey("session name", key), `${name}\n${folder}${two ? "\n2" : ""}`);
export function openChatName(key: Uint8Array, box: string): { name: string; folder: string; two: boolean } | null {
  const t = open(boxKey("session name", key), box);
  if (t === null) return null;
  const [name = "", folder = "", two = ""] = t.split("\n");
  return { name: name.slice(0, 40), folder: folder.slice(0, 60), two: two === "2" };
}

/**
 * A few words for a page that has no token (the sign-in page, the page of a link for one file), locked with a key from the
 * plain address or link. The relay gets only the hash of that id, so it can make and read none of them.
 */
export const lockForPage = (id: string, text: string): string => lock(boxKey("page", utf8(id)), text);
export const openForPage = (id: string, box: string): string | null => open(boxKey("page", utf8(id)), box)?.slice(0, 200) ?? null;

/**
 * One answer of a session for one chat app: only that app's token opens it. Locked with it (S10 of the sixth review): the id
 * of the message that it answers and the session's name tag for this app, so a relay that gives the answer of one message
 * (or of one session) for another one is caught by the chat Worker (tools.ts), and an old answer is no answer to a new message.
 */
export interface ChatAbout {
  /** The id of the message that the answer belongs to (ULID). */
  id: string;
  /** The session's name tag for this app (chatNameTag) when the answer was written. */
  tag: string;
}
export const lockChatAnswer = (key: Uint8Array, text: string, about: ChatAbout): string => lock(key, `peerlink answer v2\n${about.id}\n${about.tag}\n${text}`);
export function openChatAnswer(key: Uint8Array, box: string): (ChatAbout & { text: string }) | null {
  const m = /^peerlink answer v2\n([0-9A-HJKMNP-TV-Z]{26})\n([0-9a-f]{64})\n([\s\S]*)$/.exec(open(key, box) ?? "");
  return m ? { id: m[1]!, tag: m[2]!, text: m[3]! } : null;
}
/**
 * The helper's word that the chat app's message `asked` is a repeat of `first` (the same text in CHAT_REPEAT_MS): the answers
 * of `first` are its answers. An HMAC with the app's key, so the relay cannot say it for two messages that are not one.
 */
export const chatSameProof = (key: Uint8Array, asked: string, first: string): string => toHex(hmac(sha256, key, utf8(`peerlink chat same\n${asked}\n${first}`)));
export const chatSameHolds = (key: Uint8Array, asked: string, first: string, proof: unknown): boolean => typeof proof === "string" && sameText(proof, chatSameProof(key, asked, first));

/** A message that a chat app sent to one session. Sealed to the owner by the chat Worker. */
export interface ChatPlain {
  t: "mcp";
  id: string;
  /** The app that the owner let in (its id is public to the relay; its key is not). */
  app: string;
  text: string;
  /** When the chat Worker made it. The helper refuses a message that is older than 10 minutes by its own clock. */
  at: number;
  /** The name tag of the session that the chat app named. The helper checks it against its own. */
  tag: string;
  /** HMAC-SHA256 (hex) of chatProofText() with the app's key: the relay has only the key's hash, so it can make no message. */
  proof: string;
  /** A file comes with it, through a link for one file: the file's id, the hash of the link, and the session's name for the page. */
  file?: string;
  link?: string;
  link_until?: number;
  /** lockForPage(the plain link, the session's name). */
  link_name?: string;
}

/**
 * What the proof of a chat app's message covers: the session's tag and the time too, so a relay that gives a message for
 * one session to another one, or gives it later, is refused by the computer. (No value has a line break but the text,
 * which comes last.)
 */
export const chatProofText = (m: { id: string; text: string; tag: string; at: number; file?: string | undefined }): string => `v2\n${m.tag}\n${m.at}\n${m.file ?? "-"}\n${m.id}\n${m.text}`;
export const chatProof = (key: Uint8Array, m: Parameters<typeof chatProofText>[0]): string => toHex(hmac(sha256, key, utf8(chatProofText(m))));

/**
 * The id that a chat app gets for its message: the message's id, and the first 16 characters of the session's tag. The
 * server keeps no row for a message, so it finds the session by this part among the sessions that the app can reach.
 */
export const chatMessageId = (id: string, tag: string): string => `${id}.${tag.slice(0, 16)}`;
export function splitChatMessageId(s: unknown): { id: string; tag: string } | null {
  const m = typeof s === "string" ? /^([0-9A-HJKMNP-TV-Z]{26})\.([0-9a-f]{16})$/.exec(s) : null;
  return m && ULID_RE.test(m[1]!) ? { id: m[1]!, tag: m[2]! } : null;
}

/** Where the sign-ins of the known chat apps go back to. (Anybody can have an account there: a known app is no known person.) */
const KNOWN_HOSTS: Array<[host: string, name: string]> = [
  ["claude.ai", "claude"],
  ["claude.com", "claude"],
  ["chatgpt.com", "chatgpt"],
  ["chat.openai.com", "chatgpt"],
  ["gemini.google.com", "gemini"],
  ["grok.com", "grok"],
  ["chat.mistral.ai", "mistral"],
];
export const knownChatHost = (host: string): boolean => KNOWN_HOSTS.some(([k]) => host === k || host.endsWith(`.${k}`));

/**
 * The name of a chat app as a sender. It comes from the callback host that the sign-in checked, never from the name that
 * the app says, and it always ends with "chat": "claude" alone is the person's own Claude Code session. An app that
 * peerlink does not know has its host as the name, so it can never have one of the known names.
 */
export function chatAppName(host: string, loopback = false): string {
  if (loopback) return "local app chat";
  const h = host.toLowerCase().replace(/[^a-z0-9.-]/g, "").slice(0, 60);
  const known = KNOWN_HOSTS.find(([k]) => h === k || h.endsWith(`.${k}`));
  return `${known ? known[1] : h || "unknown app"} chat`;
}

/** The row that a session's owner chose for a sender: asked first for each message, read only, always allowed, or "it is me". */
export type ChatRow = "ask" | "read" | "always" | "me";
const CHAT_ROWS: readonly unknown[] = ["ask", "read", "always", "me"];

/** What the helper locks for the sign-in page of an address that was made with a row ("peerlink mcp start it's me"). */
export interface ChatFirst {
  session: string;
  row: ChatRow;
  /** How many more sessions the app gets at its sign-in (the person chose them while the address waited). */
  more?: number;
}
/** `name`: what the person called this connection ("peerlink mcp start mostafa"): the sign-in page says it. */
export const lockChatFirst = (addr: string, f: Partial<ChatFirst> & { name?: string }): string => lockForPage(addr, JSON.stringify(f));
const lockedWords = (addr: string, box: string): (Partial<ChatFirst> & { name?: unknown }) | null => {
  try {
    const f = JSON.parse(openForPage(addr, box) ?? "null") as unknown;
    return f && typeof f === "object" ? (f as Partial<ChatFirst> & { name?: unknown }) : null;
  } catch {
    return null;
  }
};
export function openChatFirst(addr: string, box: string): ChatFirst | null {
  const f = lockedWords(addr, box);
  if (!f || typeof f.session !== "string" || !CHAT_ROWS.includes(f.row)) return null;
  const more = Number.isInteger(f.more) && f.more! > 0 ? Math.min(f.more!, 99) : 0;
  return { session: f.session.slice(0, 40), row: f.row as ChatRow, ...(more ? { more } : {}) };
}
/** The name that the person gave to this connection, or null (then its name comes from the app's host). */
export function openCalledName(addr: string, box: string): string | null {
  const n = lockedWords(addr, box)?.name;
  return typeof n === "string" && n.trim() ? n.trim().slice(0, CHAT_NAME_MAX) : null;
}
/** The longest name of a connection. */
export const CHAT_NAME_MAX = 30;

// ---------------------------------------------------------------- between the relay and the helper
//
// The server keeps no question and no answer: both live in the memory of the session's open helper. The relay asks the
// helper on its open connection, and the helper answers on it:
//
//   relay  -> helper   { t: "chat", n, do: "get" | "peek" | "has" | "link" | "put" | "take" | "end", ... }
//   helper -> relay    { t: "chat_ok", n, ... }
//   both ways          { t: "chat_part", n, i, data }     one piece of a file, base64

/** One piece of a file in a frame, in bytes (base64 makes it a third longer; a frame can have 256 KB at least). */
export const CHAT_PART_BYTES = 150_000;

/** What a session's helper says about one message of a chat app. */
export type ChatMessageState =
  /** It waits for its file. / The link ended and no file came. */
  | "upload"
  | "expired"
  /** The session has it; it works on it; it waits for its owner's yes; it ended. */
  | "sent"
  | "working"
  | "waiting"
  | "done"
  /** An answer was written, and it waits for the owner's yes: the same turn also had a message of another sender. */
  | "held"
  /** 20 messages of this chat app wait in this session already: this one was not taken. */
  | "full";

export interface ChatGot {
  /** The id of the message that the answers belong to (for a repeated text: the first message). */
  id: string;
  state: ChatMessageState;
  /** lockChatAnswer(): only the app's token opens them. */
  answers: string[];
  /** `id` is not the asked id: the asked message is a repeat of this one (chatSameProof, made by the helper). */
  same?: string;
  /** When the oldest answer that nobody read was written. */
  at?: number;
}

/** Claude's own link for this (claude.com/docs/connectors/building/directory-vs-custom): its dialog opens with both fields filled in. The name is the account, never a session. */
export const claudeLink = (url: string, account: string): string => `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${encodeURIComponent(`peerlink${account ? ` ${account}` : ""}`)}&connectorUrl=${encodeURIComponent(url)}`;
