import { beforeAll, describe, expect, it } from "vitest";
import {
  sodiumReady,
  genBoxKeyPair,
  genSignKeyPair,
  boxEncrypt,
  boxDecrypt,
  seal,
  sealOpen,
  sign,
  verify,
} from "../src/sodium.ts";
import { sealBox, openSealBox, boxEasy, boxOpenEasy, _setX25519Backend, x25519Backend } from "../src/seal.ts";
import { ab, utf8, fromUtf8, randomBytes } from "../src/encoding.ts";

beforeAll(async () => {
  await sodiumReady();
});

const msg = utf8("hello from session A — مرحبا");

describe("crypto_box (peer messages)", () => {
  it("round trips", () => {
    const a = genBoxKeyPair();
    const b = genBoxKeyPair();
    const { nonce, ciphertext } = boxEncrypt(msg, b.pk, a.sk);
    expect(nonce.length).toBe(24);
    const out = boxDecrypt(ciphertext, nonce, a.pk, b.sk);
    expect(out && fromUtf8(out)).toBe(fromUtf8(msg));
  });

  it("uses a new random nonce every time", () => {
    const a = genBoxKeyPair();
    const b = genBoxKeyPair();
    const x = boxEncrypt(msg, b.pk, a.sk);
    const y = boxEncrypt(msg, b.pk, a.sk);
    expect(Buffer.from(x.nonce).equals(Buffer.from(y.nonce))).toBe(false);
    expect(Buffer.from(x.ciphertext).equals(Buffer.from(y.ciphertext))).toBe(false);
  });

  it("fails on a tampered ciphertext", () => {
    const a = genBoxKeyPair();
    const b = genBoxKeyPair();
    const { nonce, ciphertext } = boxEncrypt(msg, b.pk, a.sk);
    for (const i of [0, 5, ciphertext.length - 1]) {
      const t = ciphertext.slice();
      t[i]! ^= 0x01;
      expect(boxDecrypt(t, nonce, a.pk, b.sk)).toBeNull();
    }
  });

  it("fails on a tampered nonce", () => {
    const a = genBoxKeyPair();
    const b = genBoxKeyPair();
    const { nonce, ciphertext } = boxEncrypt(msg, b.pk, a.sk);
    const n = nonce.slice();
    n[0]! ^= 0x80;
    expect(boxDecrypt(ciphertext, n, a.pk, b.sk)).toBeNull();
  });

  it("fails with the wrong recipient key", () => {
    const a = genBoxKeyPair();
    const b = genBoxKeyPair();
    const c = genBoxKeyPair();
    const { nonce, ciphertext } = boxEncrypt(msg, b.pk, a.sk);
    expect(boxDecrypt(ciphertext, nonce, a.pk, c.sk)).toBeNull();
  });

  it("fails with the wrong sender key (sender is authenticated)", () => {
    const a = genBoxKeyPair();
    const b = genBoxKeyPair();
    const mallory = genBoxKeyPair();
    const { nonce, ciphertext } = boxEncrypt(msg, b.pk, mallory.sk);
    expect(boxDecrypt(ciphertext, nonce, a.pk, b.sk)).toBeNull();
  });

  it("pure-JS crypto_box is compatible with libsodium in both directions", () => {
    const a = genBoxKeyPair();
    const b = genBoxKeyPair();
    const nonce = randomBytes(24);
    const js = boxEasy(msg, nonce, b.pk, a.sk);
    expect(fromUtf8(boxDecrypt(js, nonce, a.pk, b.sk)!)).toBe(fromUtf8(msg));
    const native = boxEncrypt(msg, b.pk, a.sk);
    expect(fromUtf8(boxOpenEasy(native.ciphertext, native.nonce, a.pk, b.sk))).toBe(fromUtf8(msg));
  });
});

describe("sealed boxes (webhook and system events)", () => {
  it("libsodium round trip", () => {
    const b = genBoxKeyPair();
    const out = sealOpen(seal(msg, b.pk), b.pk, b.sk);
    expect(out && fromUtf8(out)).toBe(fromUtf8(msg));
  });

  it("libsodium seal fails with the wrong key or tampering", () => {
    const b = genBoxKeyPair();
    const c = genBoxKeyPair();
    const s = seal(msg, b.pk);
    expect(sealOpen(s, c.pk, c.sk)).toBeNull();
    const t = s.slice();
    t[40]! ^= 1;
    expect(sealOpen(t, b.pk, b.sk)).toBeNull();
  });

  for (const backend of ["webcrypto", "noble"] as const) {
    it(`relay seal (${backend} X25519) opens with libsodium`, async () => {
      _setX25519Backend(backend);
      const b = genBoxKeyPair();
      const s = await sealBox(msg, b.pk);
      expect(x25519Backend()).toBe(backend);
      expect(s.length).toBe(msg.length + 48);
      const out = sealOpen(s, b.pk, b.sk);
      expect(out && fromUtf8(out)).toBe(fromUtf8(msg));
      _setX25519Backend("auto");
    });
  }

  it("libsodium seal opens with the pure-JS opener", () => {
    const b = genBoxKeyPair();
    expect(fromUtf8(openSealBox(seal(msg, b.pk), b.pk, b.sk))).toBe(fromUtf8(msg));
  });

  it("pure-JS opener rejects tampering", async () => {
    const b = genBoxKeyPair();
    const s = await sealBox(msg, b.pk);
    s[s.length - 1]! ^= 1;
    expect(() => openSealBox(s, b.pk, b.sk)).toThrow();
  });
});

describe("Ed25519 signatures", () => {
  it("verifies and rejects tampering or wrong key", () => {
    const k = genSignKeyPair();
    const other = genSignKeyPair();
    const sig = sign(msg, k.sk);
    expect(verify(sig, msg, k.pk)).toBe(true);
    expect(verify(sig, utf8("other"), k.pk)).toBe(false);
    expect(verify(sig, msg, other.pk)).toBe(false);
    const bad = sig.slice();
    bad[0]! ^= 1;
    expect(verify(bad, msg, k.pk)).toBe(false);
  });

  it("libsodium signatures verify with WebCrypto Ed25519 (what the relay uses)", async () => {
    const k = genSignKeyPair();
    const sig = sign(msg, k.sk);
    const key = await crypto.subtle.importKey("raw", ab(k.pk), { name: "Ed25519" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "Ed25519" }, key, ab(sig), ab(msg))).toBe(true);
  });
});
