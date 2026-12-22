// Envelope format. The relay reads only these outer fields.
import { fromB64, utf8 } from "./encoding.ts";
import { ULID_RE, isSessionTarget } from "./ids.ts";
import { isCode } from "./keys.ts";

export const PROTOCOL_VERSION = 1;

/** "mcp": a message from a chat app to one session, sealed by the chat Worker (packages/chat).
 * "receipt": a delivery receipt from the recipient's helper to the sender's helper, end-to-end encrypted like "peer". */
export type Kind = "peer" | "hook" | "system" | "receipt" | "mcp";

export interface Envelope {
  v: 1;
  id: string;
  kind: Kind;
  /** Sender code, "hook:<name>", "mcp:<app>" or "relay". */
  from: string;
  /** Recipient code. */
  to: string;
  /** Target session name, or null for "any single online session". */
  session: string | null;
  /** Automatic-reply counter for loop protection. */
  hop: number;
  /** Unix ms. */
  ts: number;
  /** base64, 24 bytes. Only for kinds "peer" and "receipt" (crypto_box). */
  nonce?: string;
  /** base64 ciphertext. */
  ciphertext: string;
}

export class ProtocolError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const MCP_FROM_RE = /^mcp:[A-Za-z0-9_-]{16,64}$/;
const HOOK_FROM_RE = /^hook:[a-z0-9][a-z0-9_-]{0,39}$/;

export function envelopeBytes(env: Envelope): number {
  return utf8(JSON.stringify(env)).length;
}

/** Validate shape and types. Throws ProtocolError. */
export function validateEnvelope(x: unknown): Envelope {
  const bad = (m: string): never => {
    throw new ProtocolError("bad_envelope", m);
  };
  if (!x || typeof x !== "object" || Array.isArray(x)) bad("envelope must be an object");
  const e = x as Record<string, unknown>;
  const allowed = new Set(["v", "id", "kind", "from", "to", "session", "hop", "ts", "nonce", "ciphertext"]);
  for (const k of Object.keys(e)) if (!allowed.has(k)) bad(`unknown field ${k}`);
  if (e.v !== 1) bad("v must be 1");
  if (typeof e.id !== "string" || !ULID_RE.test(e.id)) bad("id must be a ULID");
  if (e.kind !== "peer" && e.kind !== "hook" && e.kind !== "system" && e.kind !== "receipt" && e.kind !== "mcp") bad("bad kind");
  if (e.kind === "mcp" && !MCP_FROM_RE.test(e.from as string)) bad("mcp from must be mcp:<app>");
  if (typeof e.from !== "string") bad("from must be a string");
  if ((e.kind === "peer" || e.kind === "receipt") && !isCode(e.from)) bad("peer from must be a code");
  if (e.kind === "hook" && !HOOK_FROM_RE.test(e.from as string)) bad("hook from must be hook:<name>");
  if (e.kind === "system" && !(e.from === "relay" || isCode(e.from))) bad("system from must be relay or a code");
  if (!isCode(e.to)) bad("to must be a code");
  if (!(e.session === null || isSessionTarget(e.session))) bad("bad session");
  if (typeof e.hop !== "number" || !Number.isInteger(e.hop) || e.hop < 0 || e.hop > 1000) bad("bad hop");
  if (typeof e.ts !== "number" || !Number.isFinite(e.ts)) bad("bad ts");
  if (e.kind === "peer" || e.kind === "receipt") {
    if (typeof e.nonce !== "string") bad("peer envelope needs a nonce");
    let n: Uint8Array;
    try {
      n = fromB64(e.nonce as string);
    } catch {
      return bad("nonce must be base64");
    }
    if (n.length !== 24) bad("nonce must be 24 bytes");
  } else if (e.nonce !== undefined) bad("nonce only for peer");
  if (typeof e.ciphertext !== "string" || e.ciphertext.length === 0) bad("ciphertext must be a string");
  try {
    fromB64(e.ciphertext as string);
  } catch {
    bad("ciphertext must be base64");
  }
  return e as unknown as Envelope;
}

// ---- Plaintext bodies (inside ciphertext) ----

/**
 * Fields bound inside every peer ciphertext. The recipient rejects an envelope
 * whose outer fields differ from these, so the relay cannot re-route, re-date,
 * replay under a new id, or change the hop counter.
 */
export interface BoundFields {
  /** = envelope id */
  id: string;
  /** = envelope from */
  from: string;
  /** = envelope to */
  to: string;
  /** = envelope session (null = any session) */
  to_session: string | null;
  /** = envelope ts */
  created_at: number;
  /** = envelope hop */
  hop: number;
  /** Origin of the recipient's relay, e.g. https://relay.example.com */
  relay_origin: string;
}

/** A message from another person's session. Encrypted with crypto_box. */
export interface PeerMsgPlain extends BoundFields {
  t: "msg";
  text: string;
  /** Sender's self-chosen display name. Not trusted. */
  name?: string;
  /** Sender session (its random endpoint id), so replies go back to it. */
  from_session?: string;
  /** The name the sender gave that session ("payments"); only inside the encryption, never seen by the relay. */
  from_session_name?: string;
  reply_to?: string;
  thread?: string;
  /** Files that come with this message (store and forward; the key is only here). */
  files?: FileManifest[];
  /** The one file is the message itself: a text over 64 KB sent as a .txt file (no file questions). */
  long_text?: boolean;
  /**
   * Read only, never sent: peerlink 0.3.0-rc.18 and earlier marked a message as a task with this field. Tasks are gone.
   * A message that still has it is a normal message, and its sender gets one line that says so.
   */
  task?: boolean;
  /** Read only, never sent: an earlier peerlink marked the result of a task with the id of that task. A normal message now. */
  result_for?: string;
}

/**
 * One file sent with a message. The sender signs it (fileSignMessage) and binds it to sender,
 * recipient, recipient session and message id; the receiver rejects it on any mismatch.
 */
export interface FileManifest {
  /** The relay's file id (download handle). */
  id: string;
  /** Safe base name (no path), at most 120 characters. */
  name: string;
  /** Plaintext bytes. */
  size: number;
  /** Detected type, for example "image/png" or "text/markdown". */
  type: string;
  /** Hex SHA-256 of the plaintext and of the ciphertext the relay stores. */
  sha256: string;
  csha256: string;
  csize: number;
  /** base64 key of this file only (32 bytes). */
  key: string;
  /** ms epoch: the relay deletes the file after this. */
  expires: number;
  /** base64 Ed25519 signature by the sender over fileSignMessage(). */
  sig: string;
  /**
   * "live": the file is not at the server. The sender's helper keeps it, and the receiver's helper fetches it in pieces
   * through the two open connections (0.3.0). Not signed: it travels inside the sealed message, and changes only the way.
   */
  via?: "live";
}

/** A file between two sessions passes the server in pieces of this size (each one a frame of base64 in JSON). */
export const FILE_PIECE_BYTES = 2 * 1024 * 1024;

/** The exact bytes a sender signs for one file. */
export function fileSignMessage(f: Omit<FileManifest, "sig" | "key">, b: { from: string; to: string; to_session: string; msg_id: string }): Uint8Array {
  const fields = [b.from, b.to, b.to_session, b.msg_id, f.id, f.name, f.size, f.type, f.sha256, f.csize, f.csha256, f.expires];
  return new TextEncoder().encode(`peerlink-file-v1\n${JSON.stringify(fields)}`);
}

/** Key rotation notice, signed with the OLD signing key. Encrypted with crypto_box to the old keys. */
export interface KeyChangePlain extends BoundFields {
  t: "key_change";
  sign_pk: string;
  box_pk: string;
  /** Time used in rotateMessage(). */
  ts: number;
  /** base64 Ed25519 signature by the old key over rotateMessage(). */
  sig: string;
}

/**
 * What happened to a message on the recipient's side. Encrypted with crypto_box to the sender, so
 * the relay sees only that a receipt exists. No message text, tool names or file names.
 *  - delivered: the recipient's helper got and decrypted the message;
 *  - queued: it waits because that session is in another turn;
 *  - started: the session began the turn that holds the message;
 *  - done: that turn ended (not: the work is done);
 *  - waiting_approval: that turn waits for the recipient's permission answer;
 *  - dropped: the session will not read it (`why` says the reason). Older helpers ignore this receipt.
 */
export type ReceiptState = "delivered" | "queued" | "started" | "done" | "waiting_approval" | "not_shared" | "waiting_open" | "dropped";
export const RECEIPT_STATES: readonly ReceiptState[] = ["delivered", "queued", "started", "done", "waiting_approval", "not_shared", "waiting_open", "dropped"];

/**
 * Why a message was dropped: it could not be opened or checked there, too many unread ones waited, or the window of that
 * session closed before its agent read it ("closed": nothing of it is kept on that computer). ("time_limit": read only,
 * never sent. An earlier peerlink sent it for a task that ran too long.)
 * From the background service of a closed session (WAKE): "closed" (the sender has no strong row there, so nothing opens),
 * "not_opened" (the agent could not start: `note` says why), "no_progress" and "far_limit" (the run was ended),
 * "stopped" (the person there ended the run).
 */
export type DropReason = "unreadable" | "full" | "time_limit" | "closed" | "not_opened" | "no_progress" | "far_limit" | "stopped";

export interface ReceiptPlain extends BoundFields {
  t: "receipt";
  /** The message this receipt is about (its id, a ULID). */
  for: string;
  state: ReceiptState;
  /** When it happened on the recipient's machine (Unix ms). */
  at: number;
  /** The message's place in the recipient's queue (1 = next). Optional; older helpers ignore it. */
  pos?: number;
  /** About how many seconds until the recipient's session starts it. Optional. */
  eta_s?: number;
  /** Only with state "dropped". */
  why?: DropReason;
  /**
   * WAKE, from the background service of a closed session, in fixed words of that peerlink or the agent's own name of a
   * step (with "waiting_approval": the step that needs the person's yes). At most 160 characters; shown as data, cleaned.
   */
  note?: string;
  /** This receipt is from the background service of a closed session, not from a window's helper. */
  wake?: true;
  /**
   * The message asks the owner first: "waits" for their yes (with state "queued"), they said "yes" (with "started") or
   * "no" (with "dropped"), or the session "ended" before they answered (with "dropped"). Older helpers ignore it.
   */
  ask?: "waits" | "yes" | "no" | "ended";
}

/**
 * Session access between two contacts, never shown to a session (encrypted; the relay sees an ordinary
 * envelope with no session): share / unshare one of the sender's sessions, ask for access, answer.
 */
export interface ControlPlain extends BoundFields {
  t: "control";
  /** share_ask: "tell me again which sessions you share with me" (a share that was told while no helper of mine was open). It changes nothing at the receiver. */
  op: "share" | "unshare" | "access_request" | "access_answer" | "linked" | "share_ask";
  /** share, unshare, access_answer (allowed): the sender's endpoint id. linked (between two sessions
   * of one person): the session that made the invite link. */
  endpoint?: string;
  /** share, access_answer (allowed): that session's name. */
  name?: string;
  /** access_answer: allowed or denied. */
  allowed?: boolean;
  /**
   * share, only to a sender with a strong row: the second address of that session (a session name). A message that the
   * session's own address refuses as "closed" goes there, and the owner's background service opens the session for it.
   * A share notice without it takes it away. Never shown to a person or a model.
   */
  wake?: string;
  /** share: the row that the owner chose for me there ("read": read only, "always": always allow, "me": it is the owner themselves). None: the owner is asked first. */
  access?: "read" | "always" | "me";
}

export type PeerPlain = PeerMsgPlain | KeyChangePlain | ControlPlain;

export const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
export const MAX_FUTURE_MS = 5 * 60 * 1000;

/** Check that the inner (authenticated) fields match the outer envelope. Returns an error or null. */
export function checkBinding(env: Envelope, inner: BoundFields, expectedOrigin: string, now = Date.now()): string | null {
  if (inner.id !== env.id) return "msg_id differs";
  if (inner.from !== env.from) return "from differs";
  if (inner.to !== env.to) return "to differs";
  if ((inner.to_session ?? null) !== env.session) return "to_session differs";
  if (inner.created_at !== env.ts) return "created_at differs";
  if (inner.hop !== env.hop) return "hop differs";
  if (inner.relay_origin !== expectedOrigin) return "relay_origin differs";
  if (now - inner.created_at > MAX_AGE_MS) return "older than 7 days";
  if (inner.created_at - now > MAX_FUTURE_MS) return "more than 5 minutes in the future";
  return null;
}

/** A notice from the relay, sealed to the owner. */
export interface SystemPlain {
  t: "system";
  id: string;
  to: string;
  ts: number;
  event: string;
  text: string;
  data?: Record<string, string | number | boolean | null>;
}
