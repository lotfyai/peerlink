// Codes, fingerprints and safety numbers.
import { hmac } from "@noble/hashes/hmac.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { concat, crockford32, normalizeCrockford, toB64url, toHex, utf8, fromB64, CROCKFORD } from "./encoding.ts";

export const CODE_PREFIX = "pl";
const CODE_RE = new RegExp(`^${CODE_PREFIX}-[${CROCKFORD}]{4}-[${CROCKFORD}]{4}$`);

export interface PublicKeys {
  /** Ed25519 public key, 32 bytes. */
  sign: Uint8Array;
  /** X25519 public key, 32 bytes. */
  box: Uint8Array;
}

export interface PublicKeysB64 {
  sign_pk: string;
  box_pk: string;
}

export function keysFromB64(k: PublicKeysB64): PublicKeys {
  const sign = fromB64(k.sign_pk);
  const box = fromB64(k.box_pk);
  if (sign.length !== 32 || box.length !== 32) throw new Error("public keys must be 32 bytes");
  return { sign, box };
}

/**
 * Public code: pl-XXXX-XXXX, the Crockford base32 of the first 40 bits of
 * SHA-256(signPk || boxPk). The code is fixed at registration. After a key
 * rotation the relay keeps the code and replaces the keys.
 */
export function deriveCode(keys: PublicKeys): string {
  const h = sha256(concat(keys.sign, keys.box));
  const c = crockford32(h.subarray(0, 5), 8);
  return `${CODE_PREFIX}-${c.slice(0, 4)}-${c.slice(4)}`;
}

export function isCode(s: unknown): s is string {
  return typeof s === "string" && CODE_RE.test(s);
}

/** Accept "pl-abcd-efgh", "PLABCDEFGH", "abcdefgh" and Crockford look-alikes. */
export function normalizeCode(input: string): string | null {
  let s = input.trim();
  const re = new RegExp(`^${CODE_PREFIX}-?`, "i");
  s = s.replace(re, "").replace(/[\s-]/g, "");
  if (s.length !== 8) return null;
  s = normalizeCrockford(s);
  const code = `${CODE_PREFIX}-${s.slice(0, 4)}-${s.slice(4)}`;
  return isCode(code) ? code : null;
}

/**
 * Key fingerprint for invite links: 128 bits, base64url (22 chars).
 * Long enough that a relay cannot find other keys with the same value.
 */
/**
 * The check value of an invite (0.3.0): a hash of a person's code and key fingerprint, keyed with the link's secret. It is
 * all that the server keeps of an invite's words: the server cannot make one for other keys (it never has the secret), and
 * it can read nothing in it. (Before 0.3.0 the server kept the inviter's words sealed with the same secret.)
 */
export function inviteCheck(linkKey: Uint8Array, code: string, fingerprint: string): string {
  return toHex(hmac(sha256, linkKey, utf8(`peerlink-invite-check-v1\n${code}\n${fingerprint}`)));
}

/**
 * The time of an accept, keyed with the link's secret by the accepter (`at`: its own clock, ms): the server cannot move it, so
 * the inviter judges the link's end by it, not by the server's clock (sixth pass S9).
 */
export function inviteAtCheck(linkKey: Uint8Array, code: string, fingerprint: string, at: number): string {
  return toHex(hmac(sha256, linkKey, utf8(`peerlink-invite-at-v1\n${code}\n${fingerprint}\n${at}`)));
}

export function keyFingerprint(keys: PublicKeys): string {
  const h = sha256(concat(utf8("peerlink-fp-v1\n"), keys.sign, keys.box));
  return toB64url(h.subarray(0, 16));
}

/** Groups of 5 digits from 5-byte chunks (each chunk as a number mod 100000, as in Signal). */
function digitGroups(h: Uint8Array, groups: number): string[] {
  const out: string[] = [];
  for (let g = 0; g < groups; g++) {
    let n = 0;
    for (let i = 0; i < 5; i++) n = n * 256 + h[g * 5 + i]!;
    out.push(String(n % 100000).padStart(5, "0"));
  }
  return out;
}

/** Signal's iteration count for safety numbers: it makes a search for look-alike keys slower. */
const SAFETY_ITERATIONS = 5200;
const halfCache = new Map<string, string>();

/**
 * One person's half of a safety number: 30 digits (6 groups of 5) from that person's own keys only,
 * SHA-512 iterated 5200 times over the keys, as in Signal.
 */
export function keyDigits(keys: PublicKeys): string {
  const key = concat(keys.sign, keys.box);
  const id = toB64url(key);
  const hit = halfCache.get(id);
  if (hit) return hit;
  let h: Uint8Array = concat(utf8("peerlink-safety-v2\n"), key);
  for (let i = 0; i < SAFETY_ITERATIONS; i++) h = sha512(concat(h, key));
  const v = digitGroups(h, 6).join(" ");
  if (halfCache.size > 1000) halfCache.clear();
  halfCache.set(id, v);
  return v;
}

/**
 * Safety number for a pair of parties: 60 digits in 12 groups of 5. Each half (30 digits) comes from
 * one person's keys; the lower half comes first, so both people see the same number. Users compare it
 * out of band (phone, in person) to detect a key swap.
 */
export function safetyNumber(a: PublicKeys, b: PublicKeys): string {
  const [first, second] = [keyDigits(a), keyDigits(b)].sort();
  return `${first} ${second}`;
}
