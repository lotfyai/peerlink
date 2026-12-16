// Portable libsodium-compatible sealed box (crypto_box_seal) and crypto_box.
//
// Used inside the Cloudflare Worker, where libsodium's WASM build cannot be
// compiled at run time. X25519 uses WebCrypto when the runtime supports it
// (native code, fast) and falls back to @noble/curves. XSalsa20-Poly1305,
// HSalsa20 and BLAKE2b come from the audited @noble libraries.
//
// Wire format is identical to libsodium:
//   sealed = ephemeral_pk (32) || crypto_box_easy(msg, nonce, recipient_pk, ephemeral_sk)
//   nonce  = BLAKE2b-192(ephemeral_pk || recipient_pk)
import { x25519 } from "@noble/curves/ed25519.js";
import { hsalsa, xsalsa20poly1305 } from "@noble/ciphers/salsa.js";
import { u32 } from "@noble/ciphers/utils.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { ab, concat, randomBytes } from "./encoding.ts";

const SIGMA = new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]); // "expand 32-byte k"

export const SEAL_OVERHEAD = 32 + 16;

/** crypto_box_beforenm: HSalsa20(shared, 0^16). */
export function boxBeforeNm(shared: Uint8Array): Uint8Array {
  if (shared.length !== 32) throw new Error("shared secret must be 32 bytes");
  const out = new Uint32Array(8);
  hsalsa(SIGMA, u32(shared.slice()), new Uint32Array(4), out);
  return new Uint8Array(out.buffer).slice();
}

let webcryptoX25519: boolean | undefined;

async function hasWebCryptoX25519(): Promise<boolean> {
  if (webcryptoX25519 !== undefined) return webcryptoX25519;
  try {
    await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
    webcryptoX25519 = true;
  } catch {
    webcryptoX25519 = false;
  }
  return webcryptoX25519;
}

/** Force the pure-JS X25519 path (for tests and measurements). */
export function _setX25519Backend(b: "webcrypto" | "noble" | "auto"): void {
  webcryptoX25519 = b === "auto" ? undefined : b === "webcrypto";
}

export function x25519Backend(): string {
  return webcryptoX25519 === undefined ? "auto" : webcryptoX25519 ? "webcrypto" : "noble";
}

/** Ephemeral X25519 key pair + shared secret with `peerPk`. */
async function ephemeralShared(peerPk: Uint8Array): Promise<{ pk: Uint8Array; shared: Uint8Array }> {
  if (await hasWebCryptoX25519()) {
    const kp = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
    const pk = new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer);
    const peer = await crypto.subtle.importKey("raw", ab(peerPk), { name: "X25519" }, false, []);
    // Typings for X25519 deriveBits differ between DOM and Workers libs.
    const deriveBits = crypto.subtle.deriveBits.bind(crypto.subtle) as unknown as (a: { name: string; public: CryptoKey }, k: CryptoKey, len: number) => Promise<ArrayBuffer>;
    const bits = await deriveBits({ name: "X25519", public: peer }, kp.privateKey, 256);
    return { pk, shared: new Uint8Array(bits) };
  }
  const sk = randomBytes(32);
  const pk = x25519.getPublicKey(sk);
  const shared = x25519.getSharedSecret(sk, peerPk);
  return { pk, shared };
}

function sealNonce(epk: Uint8Array, recipientPk: Uint8Array): Uint8Array {
  return blake2b(concat(epk, recipientPk), { dkLen: 24 });
}

/** libsodium crypto_box_seal. */
export async function sealBox(message: Uint8Array, recipientPk: Uint8Array): Promise<Uint8Array> {
  if (recipientPk.length !== 32) throw new Error("recipient key must be 32 bytes");
  const { pk: epk, shared } = await ephemeralShared(recipientPk);
  const k = boxBeforeNm(shared);
  const ct = xsalsa20poly1305(k, sealNonce(epk, recipientPk)).encrypt(message);
  return concat(epk, ct);
}

/** libsodium crypto_box_seal_open (pure JS). Throws on failure. */
export function openSealBox(sealed: Uint8Array, recipientPk: Uint8Array, recipientSk: Uint8Array): Uint8Array {
  if (sealed.length < SEAL_OVERHEAD) throw new Error("sealed box too short");
  const epk = sealed.subarray(0, 32);
  const shared = x25519.getSharedSecret(recipientSk, epk);
  const k = boxBeforeNm(shared);
  return xsalsa20poly1305(k, sealNonce(epk, recipientPk)).decrypt(sealed.subarray(32));
}

/** libsodium crypto_box_easy (pure JS). */
export function boxEasy(message: Uint8Array, nonce: Uint8Array, theirPk: Uint8Array, mySk: Uint8Array): Uint8Array {
  const k = boxBeforeNm(x25519.getSharedSecret(mySk, theirPk));
  return xsalsa20poly1305(k, nonce).encrypt(message);
}

/** libsodium crypto_box_open_easy (pure JS). Throws on failure. */
export function boxOpenEasy(ct: Uint8Array, nonce: Uint8Array, theirPk: Uint8Array, mySk: Uint8Array): Uint8Array {
  const k = boxBeforeNm(x25519.getSharedSecret(mySk, theirPk));
  return xsalsa20poly1305(k, nonce).decrypt(ct);
}
