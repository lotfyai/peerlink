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
  | { t: "error"; error: string; message: string };

export type ClientFrame =
  | { t: "auth"; sig: string; last_seq: number }
  | { t: "ack"; seqs: number[] }
  | { t: "req"; rid: string; op: string; args: Record<string, unknown> };

/** WebSocket close codes used by the relay (4000-4999 are application codes). */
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
}
