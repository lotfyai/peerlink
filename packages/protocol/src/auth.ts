// Exact byte strings that clients sign. Each one starts with a fixed context
// string and names the relay origin (scheme + host), so a signature made for
// one purpose or one relay is useless anywhere else.
import { utf8 } from "./encoding.ts";

export const AUTH_CONTEXT = "peerlink-auth-v1";

/** "https://relay.example.com" from any URL. */
export function originOf(url: string | URL): string {
  const u = typeof url === "string" ? new URL(url) : url;
  return `${u.protocol}//${u.host}`;
}

export function registerMessage(origin: string, code: string, challenge: string): Uint8Array {
  return utf8(`peerlink-register-v1\n${origin}\n${code}\n${challenge}`);
}

/** WebSocket login: context, relay origin, code, session target, single-use nonce. */
export function wsAuthMessage(origin: string, code: string, session: string, nonce: string): Uint8Array {
  return utf8(`${AUTH_CONTEXT}\n${origin}\n${code}\n${session}\n${nonce}`);
}

/** Signed HTTP request: method, origin, path (with query), time, SHA-256 hex of body. */
export function requestMessage(method: string, origin: string, path: string, ts: number, bodySha256Hex: string): Uint8Array {
  return utf8(`peerlink-request-v1\n${method.toUpperCase()}\n${origin}\n${path}\n${ts}\n${bodySha256Hex}`);
}

/** Key rotation: signed by the OLD key (and by the new key as proof of possession). */
export function rotateMessage(code: string, newSignPk: string, newBoxPk: string, ts: number): Uint8Array {
  return utf8(`peerlink-rotate-v1\n${code}\n${newSignPk}\n${newBoxPk}\n${ts}`);
}

export const HDR_CODE = "x-peerlink-code";
export const HDR_TIME = "x-peerlink-time";
export const HDR_SIG = "x-peerlink-signature";
/** The relay's pass for a registered code (see docs/PROTOCOL.md, "Pass"). */
export const HDR_PASS = "x-peerlink-pass";

/** Max clock difference for signed HTTP requests. */
export const REQUEST_MAX_SKEW_MS = 5 * 60 * 1000;
/** Challenges (registration and WebSocket login) are single-use and expire after 60 s. */
export const CHALLENGE_TTL_MS = 60 * 1000;

/** Proof of work for new registrations: SHA-256("<challenge>:<nonce>") must start with `bits` zero bits. */
export function leadingZeroBits(hash: Uint8Array): number {
  let n = 0;
  for (const x of hash) {
    if (x === 0) {
      n += 8;
      continue;
    }
    n += Math.clz32(x) - 24;
    break;
  }
  return n;
}

export function powInput(challenge: string, nonce: string): Uint8Array {
  return utf8(`${challenge}:${nonce}`);
}
