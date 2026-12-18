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

/** A message that a chat app sent to one session ("peerlink mcp"). Sealed to the owner by the chat Worker. */
export interface McpPlain {
  t: "mcp";
  id: string;
  /** The app the owner let in (its id is public to the relay; its key is not). */
  app: string;
  text: string;
  at: number;
  /** HMAC-SHA256 (hex) of mcpProofText() with the app's key: the relay has only the key's hash, so it can make no message. */
  proof: string;
  /** A file comes with it: the id of the file at the relay (outside-file.ts). */
  file?: string;
}

/** What the proof of a chat app's message covers. (Ids have no line breaks: no message without a file looks like one with a file.) */
export const mcpProofText = (id: string, text: string, file?: string): string => (file ? `file\n${file}\n${id}\n${text}` : `${id}\n${text}`);
