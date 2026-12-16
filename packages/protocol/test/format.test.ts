import { describe, expect, it } from "vitest";
import {
  crockford32,
  deriveCode,
  isCode,
  normalizeCode,
  keyFingerprint,
  keyDigits,
  safetyNumber,
  ulid,
  ULID_RE,
  validateEnvelope,
  randomBytes,
  toB64,
  fromB64,
  toB64url,
  fromB64url,
  randomSessionName,
  isSessionName,
  checkBinding,
  type Envelope,
} from "../src/index.ts";

const keys = () => ({ sign: randomBytes(32), box: randomBytes(32) });

describe("codes", () => {
  it("crockford base32", () => {
    expect(crockford32(new Uint8Array([0xff]), 2)).toBe("ZW");
    expect(crockford32(new Uint8Array([0, 0, 0, 0, 0]), 8)).toBe("00000000");
  });

  it("derives pl-XXXX-XXXX deterministically", () => {
    const k = keys();
    const c = deriveCode(k);
    expect(c).toMatch(/^pl-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(deriveCode(k)).toBe(c);
    expect(deriveCode(keys())).not.toBe(c);
    expect(isCode(c)).toBe(true);
  });

  it("normalizes user input", () => {
    expect(normalizeCode("pl-ab1o-ilxz")).toBe("pl-AB10-11XZ");
    expect(normalizeCode("PLAB10 11XZ")).toBe("pl-AB10-11XZ");
    expect(normalizeCode("ab10-11xz")).toBe("pl-AB10-11XZ");
    expect(normalizeCode("pl-123")).toBeNull();
  });
});

describe("fingerprints", () => {
  it("key fingerprint is 128-bit base64url", () => {
    const fp = keyFingerprint(keys());
    expect(fp).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("safety number is symmetric and differs per pair", () => {
    const a = keys();
    const b = keys();
    const c = keys();
    expect(safetyNumber(a, b)).toBe(safetyNumber(b, a));
    expect(safetyNumber(a, b)).not.toBe(safetyNumber(a, c));
    // 60 digits in 12 groups of 5, as in Signal: each person's half (30 digits) comes from their own keys.
    expect(safetyNumber(a, b)).toMatch(/^\d{5}( \d{5}){11}$/);
    expect(keyDigits(a)).toMatch(/^\d{5}( \d{5}){5}$/);
    const halves = [keyDigits(a), keyDigits(b)].sort();
    expect(safetyNumber(a, b)).toBe(`${halves[0]} ${halves[1]}`);
    // A change of one person's keys changes only that person's half.
    const ac = safetyNumber(a, c);
    expect(ac.includes(keyDigits(a))).toBe(true);
    expect(ac.includes(keyDigits(b))).toBe(false);
  });
});

describe("ids and encoding", () => {
  it("ulid is sortable and valid", () => {
    const a = ulid(1000);
    const b = ulid(2000);
    expect(a).toMatch(ULID_RE);
    expect(a < b).toBe(true);
  });

  it("base64 and base64url round trip", () => {
    const b = randomBytes(100);
    expect(fromB64(toB64(b))).toEqual(b);
    expect(fromB64url(toB64url(b))).toEqual(b);
    expect(() => fromB64("not base64!")).toThrow();
  });

  it("session names", () => {
    const n = randomSessionName();
    expect(isSessionName(n)).toBe(true);
    expect(isSessionName("Bad Name")).toBe(false);
    expect(isSessionName("a".repeat(41))).toBe(false);
  });
});

describe("envelope validation", () => {
  const base = (): Envelope => ({
    v: 1,
    id: ulid(),
    kind: "peer",
    from: deriveCode(keys()),
    to: deriveCode(keys()),
    session: null,
    hop: 0,
    ts: Date.now(),
    nonce: toB64(randomBytes(24)),
    ciphertext: toB64(randomBytes(40)),
  });

  it("accepts a valid peer envelope", () => {
    expect(validateEnvelope(base())).toBeTruthy();
  });

  it("rejects bad envelopes", () => {
    const cases: Array<Partial<Record<keyof Envelope | "extra", unknown>>> = [
      { v: 2 },
      { id: "x" },
      { kind: "chat" },
      { from: "bob" },
      { to: "pl-1234" },
      { session: "Has Space" },
      { hop: -1 },
      { hop: 1.5 },
      { nonce: undefined },
      { nonce: toB64(randomBytes(12)) },
      { ciphertext: "" },
      { extra: 1 },
    ];
    for (const c of cases) {
      const e = { ...base(), ...c } as Record<string, unknown>;
      for (const [k, v] of Object.entries(c)) if (v === undefined) delete e[k];
      expect(() => validateEnvelope(e), JSON.stringify(c)).toThrow();
    }
  });

  it("hook envelopes have no nonce and a hook: sender", () => {
    const e = { ...base(), kind: "hook", from: "hook:github-ci" } as Record<string, unknown>;
    delete e.nonce;
    expect(validateEnvelope(e)).toBeTruthy();
  });
});

describe("inner binding", () => {
  const origin = "https://relay.example.com";
  const mk = () => {
    const env = {
      v: 1 as const,
      id: ulid(),
      kind: "peer" as const,
      from: deriveCode(keys()),
      to: deriveCode(keys()),
      session: "api" as string | null,
      hop: 2,
      ts: Date.now(),
      nonce: toB64(randomBytes(24)),
      ciphertext: toB64(randomBytes(40)),
    };
    const inner = { id: env.id, from: env.from, to: env.to, to_session: "api", created_at: env.ts, hop: 2, relay_origin: origin };
    return { env, inner };
  };

  it("accepts matching fields", () => {
    const { env, inner } = mk();
    expect(checkBinding(env, inner, origin)).toBeNull();
  });

  it("rejects any outer field that differs, a foreign relay, and bad times", () => {
    const cases: Array<[string, (e: ReturnType<typeof mk>) => void]> = [
      ["msg_id", (x) => (x.env.id = ulid())],
      ["from", (x) => (x.env.from = deriveCode(keys()))],
      ["to", (x) => (x.env.to = deriveCode(keys()))],
      ["to_session", (x) => (x.env.session = "web")],
      ["to_session", (x) => (x.env.session = null)],
      ["created_at", (x) => (x.env.ts += 1)],
      ["hop", (x) => (x.env.hop = 0)],
      ["relay_origin", (x) => (x.inner.relay_origin = "https://evil.example")],
      ["older than 7 days", (x) => (x.env.ts = x.inner.created_at = Date.now() - 8 * 24 * 3600 * 1000)],
      ["future", (x) => (x.env.ts = x.inner.created_at = Date.now() + 10 * 60 * 1000)],
    ];
    for (const [what, mutate] of cases) {
      const x = mk();
      mutate(x);
      expect(checkBinding(x.env, x.inner, origin), what).toContain(what.split(" ")[0]!);
    }
  });
});
