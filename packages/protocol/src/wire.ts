// WebSocket frames between the local helper and its Mailbox.
import type { Envelope } from "./envelope.ts";

/** Keepalive strings. The relay answers with setWebSocketAutoResponse, so they never wake the Durable Object. */
export const PING = "pl-ping";
export const PONG = "pl-pong";

export type ServerFrame =
  | { t: "challenge"; nonce: string; ts: number }
  | { t: "ready"; code: string; session: string; online: string[]; ts: number }
  | { t: "env"; seq: number; env: Envelope }
  | { t: "res"; rid: string; ok: true; data: unknown }
  | { t: "res"; rid: string; ok: false; error: string; message: string }
  | { t: "error"; error: string; message: string }
  | HookFrame
  | HookPartFrame;

export type ClientFrame =
  | { t: "auth"; sig: string; last_seq: number }
  | { t: "ack"; seqs: number[] }
  | { t: "req"; rid: string; op: string; args: Record<string, unknown> }
  | HookAnswerFrame;

// A webhook request on its way to the session of its webhook. The server passes the request on as it came and stores
// nothing of it; the helper checks the signature (it has the signing secret, the server has none) and answers.

/** The bytes of one piece of a request's body (before base64): small enough for every WebSocket in between. */
export const HOOK_PART_BYTES = 512 * 1024;

/** A request came for the webhook `hook`. Its body follows in `parts` pieces. */
export interface HookFrame {
  t: "hook";
  /** A random number of this one request: the answer names it. */
  n: string;
  hook: string;
  /** When the server got it (ms). */
  at: number;
  /** The request's headers, lower case, as they came (headers about the network path are left out). */
  headers: Record<string, string>;
  /** The length of the body. */
  bytes: number;
  parts: number;
  /** The sender says that it is a file: a form (name null), or a body with a name. */
  file?: { name: string | null };
}

export interface HookPartFrame {
  t: "hook_part";
  n: string;
  i: number;
  /** base64 */
  d: string;
}

/**
 * What the helper did with it: `taken` (checked, and the session has it), `duplicate` (it came before), `ignored` (a
 * good event that wakes nobody: GitHub's ping), `challenge` (a service checks the URL and wants this token back),
 * `false` (the signature is not correct, or this computer has no such webhook: the agent never sees it), `refused`
 * (a good sender, and something that the session does not take: a file of a wrong kind), `closed` (this helper lost its
 * agent: the window closed, or the agent loads peerlink again; nothing was delivered, and the server answers as for a
 * closed session). `taken` comes only after the agent has the event, or after it is kept on the person's computer.
 */
export interface HookAnswerFrame {
  t: "hook_ok";
  n: string;
  r: "taken" | "duplicate" | "ignored" | "challenge" | "false" | "refused" | "closed";
  /** One short sentence for the sender's log. */
  message?: string;
  challenge?: string;
}

/** WebSocket close codes used by the relay (4000-4999 are application codes). */
/**
 * The protocol of a helper (the `p` of its login). 3: nothing is stored at the server (0.3.0). A helper with an older one, or
 * none, is refused at the login: nothing it sends could go the way it believes.
 */
export const CLIENT_PROTOCOL = 3;
/**
 * The close reason for such a helper (at most 123 bytes). The word "today" makes a helper of 0.2 and 0.3.0-rc show it as
 * "the peerlink server says: ..." and try again only every 20 minutes (relay-client.ts of those versions).
 */
export const OLD_CLIENT_REASON = "update peerlink today: this peerlink is older than the server. In a terminal run: npx -y peerlink-cli setup";

export const CLOSE = {
  AUTH_FAILED: 4001,
  SESSION_TAKEN: 4009,
  REPLACED: 4010,
  UNKNOWN_CODE: 4004,
  PROTOCOL: 4002,
  LOST: 4008,
  /** Too many frames after login (one code must not use up the relay's daily quota). */
  RATE_LIMITED: 4029,
  /** The owner deleted this identity (`peerlink uninstall`): do not reconnect, do not sign up again. */
  DELETED: 4011,
} as const;

/**
 * What the server did with a message. A message between sessions is passed on to an open session or it is refused; the
 * server keeps none: `closed` (the session said goodbye), `offline` (no connection and no goodbye: the computer sleeps or
 * has no internet), `unconfirmed` (it was passed on, and the session's helper did not confirm it in time: it is not
 * known if it has it; the same message again arrives one time). `queued` is the answer of a server before 0.3.0 for a
 * closed session, and still the answer that must not say if a session is open (`hidden`).
 */
export type SendStatus = "delivered" | "queued" | "needs_session_choice" | "request_sent" | "closed" | "offline" | "unconfirmed";

export interface SendResult {
  status: SendStatus;
  id: string;
  session: string | null;
  sessions?: string[];
  /** The session is not shared with the sender, so the answer does not say if it is open ("queued" in any case). */
  hidden?: true;
  /** `offline`: how long ago the session's connection ended with no goodbye (a short gap: the server restarted, a moment of no network). */
  gone_ms?: number;
}

/**
 * Why a person deletes the account: one of these words, chosen from a list at `peerlink uninstall` (no text field). The
 * server adds one to a total of that word, and keeps nothing else of it. No answer: no word.
 */
export const LEAVE_REASONS = ["not_working", "only_trying", "not_needed", "too_hard", "privacy"] as const;
export type LeaveReason = (typeof LEAVE_REASONS)[number];
