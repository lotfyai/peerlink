// Node-side crypto with libsodium (libsodium-wrappers).
// Peer messages: crypto_box_easy (X25519 + XSalsa20-Poly1305), random nonce each time.
// Hook and system events: crypto_box_seal_open.
// Authentication: Ed25519 detached signatures.
import sodiumMod from "libsodium-wrappers-sumo";

type Sodium = typeof sodiumMod;
let lib: Sodium | null = null;

export async function sodiumReady(): Promise<Sodium> {
  if (lib) return lib;
  await sodiumMod.ready;
  lib = sodiumMod;
  return lib;
}

function s(): Sodium {
  if (!lib) throw new Error("call sodiumReady() first");
  return lib;
}

export interface KeyPair {
  pk: Uint8Array;
  sk: Uint8Array;
}

export function genSignKeyPair(): KeyPair {
  const kp = s().crypto_sign_keypair();
  return { pk: kp.publicKey, sk: kp.privateKey };
}

export function genBoxKeyPair(): KeyPair {
  const kp = s().crypto_box_keypair();
  return { pk: kp.publicKey, sk: kp.privateKey };
}

export function sign(message: Uint8Array, signSk: Uint8Array): Uint8Array {
  return s().crypto_sign_detached(message, signSk);
}

export function verify(sig: Uint8Array, message: Uint8Array, signPk: Uint8Array): boolean {
  try {
    return s().crypto_sign_verify_detached(sig, message, signPk);
  } catch {
    return false;
  }
}

export function boxEncrypt(message: Uint8Array, recipientBoxPk: Uint8Array, senderBoxSk: Uint8Array): { nonce: Uint8Array; ciphertext: Uint8Array } {
  const nonce = s().randombytes_buf(s().crypto_box_NONCEBYTES);
  const ciphertext = s().crypto_box_easy(message, nonce, recipientBoxPk, senderBoxSk);
  return { nonce, ciphertext };
}

/** Returns null when the ciphertext is forged, tampered or for other keys. */
export function boxDecrypt(ciphertext: Uint8Array, nonce: Uint8Array, senderBoxPk: Uint8Array, recipientBoxSk: Uint8Array): Uint8Array | null {
  try {
    return s().crypto_box_open_easy(ciphertext, nonce, senderBoxPk, recipientBoxSk);
  } catch {
    return null;
  }
}

export function seal(message: Uint8Array, recipientBoxPk: Uint8Array): Uint8Array {
  return s().crypto_box_seal(message, recipientBoxPk);
}

export function sealOpen(sealed: Uint8Array, boxPk: Uint8Array, boxSk: Uint8Array): Uint8Array | null {
  try {
    return s().crypto_box_seal_open(sealed, boxPk, boxSk);
  } catch {
    return null;
  }
}

export function memzero(b: Uint8Array): void {
  s().memzero(b);
}

// ---------------------------------------------------------------- symmetric helpers

/** Derive a 32-byte key from a secret and a context string (BLAKE2b). */
export function deriveKey(secret: Uint8Array, context: string): Uint8Array {
  return s().crypto_generichash(32, secret, s().from_string(`peerlink-kdf-v1:${context}`));
}

/** crypto_secretbox_easy with a random nonce. Output: nonce (24) || ciphertext. */
export function secretSeal(message: Uint8Array, key: Uint8Array): Uint8Array {
  const nonce = s().randombytes_buf(s().crypto_secretbox_NONCEBYTES);
  const ct = s().crypto_secretbox_easy(message, nonce, key);
  const out = new Uint8Array(nonce.length + ct.length);
  out.set(nonce, 0);
  out.set(ct, nonce.length);
  return out;
}

export function secretOpen(sealed: Uint8Array, key: Uint8Array): Uint8Array | null {
  const n = s().crypto_secretbox_NONCEBYTES;
  if (sealed.length < n + s().crypto_secretbox_MACBYTES) return null;
  try {
    return s().crypto_secretbox_open_easy(sealed.subarray(n), sealed.subarray(0, n), key);
  } catch {
    return null;
  }
}

export interface PwhashParams {
  alg: "argon2id13";
  ops: number;
  mem: number;
  salt: Uint8Array;
}

/** Passphrase -> key with crypto_pwhash (Argon2id). 64 MiB memory keeps it usable on small machines. */
/** Upper bounds for KDF parameters read from files (a crafted file must not hang the machine). */
export const PWHASH_MAX = { ops: 20, mem: 1024 * 1024 * 1024 };

export function pwhashKey(passphrase: string, params?: Partial<PwhashParams>): { key: Uint8Array; params: PwhashParams } {
  if (params?.ops !== undefined && (!Number.isInteger(params.ops) || params.ops < 1 || params.ops > PWHASH_MAX.ops)) throw new Error("KDF ops out of range");
  if (params?.mem !== undefined && (!Number.isInteger(params.mem) || params.mem < 8192 || params.mem > PWHASH_MAX.mem)) throw new Error("KDF memory out of range");
  const p: PwhashParams = {
    alg: "argon2id13",
    ops: params?.ops ?? s().crypto_pwhash_OPSLIMIT_MODERATE,
    mem: params?.mem ?? 64 * 1024 * 1024,
    salt: params?.salt ?? s().randombytes_buf(s().crypto_pwhash_SALTBYTES),
  };
  const key = s().crypto_pwhash(32, passphrase, p.salt, p.ops, p.mem, s().crypto_pwhash_ALG_ARGON2ID13);
  return { key, params: p };
}

/** Precomputed crypto_box shared key (crypto_box_beforenm), for fast repeated sends to one contact. */
export function boxBeforeNm(theirBoxPk: Uint8Array, myBoxSk: Uint8Array): Uint8Array {
  return s().crypto_box_beforenm(theirBoxPk, myBoxSk);
}

export function boxEncryptAfterNm(message: Uint8Array, shared: Uint8Array): { nonce: Uint8Array; ciphertext: Uint8Array } {
  const nonce = s().randombytes_buf(s().crypto_box_NONCEBYTES);
  return { nonce, ciphertext: s().crypto_box_easy_afternm(message, nonce, shared) };
}

/**
 * The same with a nonce that the caller gives (24 bytes). Only for a caller that makes the nonce from the message and a
 * secret key, so that the same message gives the same sealed bytes and no nonce is ever used for two messages.
 */
export function boxEncryptAfterNmWith(message: Uint8Array, nonce: Uint8Array, shared: Uint8Array): Uint8Array {
  if (nonce.length !== s().crypto_box_NONCEBYTES) throw new Error("the nonce must be 24 bytes");
  return s().crypto_box_easy_afternm(message, nonce, shared);
}

export function boxDecryptAfterNm(ciphertext: Uint8Array, nonce: Uint8Array, shared: Uint8Array): Uint8Array | null {
  try {
    return s().crypto_box_open_easy_afternm(ciphertext, nonce, shared);
  } catch {
    return null;
  }
}

export function randomBuf(n: number): Uint8Array {
  return s().randombytes_buf(n);
}

/** Files: XChaCha20-Poly1305 secretstream in 64 KiB chunks (header 24 bytes, 17 bytes per chunk). */
export const FILE_CHUNK = 64 * 1024;

/** Ciphertext size of a file of `n` plaintext bytes. */
export function fileCipherSize(n: number): number {
  const chunks = Math.max(1, Math.ceil(n / FILE_CHUNK));
  return 24 + n + chunks * 17;
}

/** Encrypt one file with its own fresh key (32 bytes). The last chunk is tagged FINAL. */
export function fileEncrypt(plain: Uint8Array, key: Uint8Array): Uint8Array {
  const so = s();
  const { state, header } = so.crypto_secretstream_xchacha20poly1305_init_push(key);
  const out = new Uint8Array(fileCipherSize(plain.length));
  out.set(header, 0);
  let o = header.length;
  const chunks = Math.max(1, Math.ceil(plain.length / FILE_CHUNK));
  for (let i = 0; i < chunks; i++) {
    const part = plain.subarray(i * FILE_CHUNK, Math.min((i + 1) * FILE_CHUNK, plain.length));
    const tag = i === chunks - 1 ? so.crypto_secretstream_xchacha20poly1305_TAG_FINAL : so.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE;
    const c = so.crypto_secretstream_xchacha20poly1305_push(state, part, null, tag);
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/** Decrypt a file; null when any byte was changed, a chunk is missing, or the end is cut off. */
export function fileDecrypt(cipher: Uint8Array, key: Uint8Array): Uint8Array | null {
  const so = s();
  if (cipher.length < 24 + 17) return null;
  try {
    const state = so.crypto_secretstream_xchacha20poly1305_init_pull(cipher.subarray(0, 24), key);
    const parts: Uint8Array[] = [];
    let o = 24;
    let final = false;
    while (o < cipher.length) {
      if (final) return null;
      const len = Math.min(FILE_CHUNK + 17, cipher.length - o);
      const r = so.crypto_secretstream_xchacha20poly1305_pull(state, cipher.subarray(o, o + len), null);
      if (!r) return null;
      parts.push(r.message);
      final = r.tag === so.crypto_secretstream_xchacha20poly1305_TAG_FINAL;
      o += len;
    }
    if (!final) return null;
    const n = parts.reduce((a, p) => a + p.length, 0);
    const out = new Uint8Array(n);
    let w = 0;
    for (const p of parts) {
      out.set(p, w);
      w += p.length;
    }
    return out;
  } catch {
    return null;
  }
}
