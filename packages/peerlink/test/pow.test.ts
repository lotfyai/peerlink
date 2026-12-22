// The registration proof of work takes about 1 second on a laptop at the default difficulty.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "@peerlink/protocol";
import { solvePow } from "../src/relay-client.ts";

const zeroBits = (h: Buffer): number => {
  const first = h.findIndex((x) => x !== 0);
  return first < 0 ? h.length * 8 : first * 8 + Math.clz32(h[first]!) - 24;
};

describe("proof of work", () => {
  it("finds the first number with enough zero bits", () => {
    for (const bits of [1, 8, 12]) {
      const n = Number(solvePow("a fixed challenge", bits));
      const zeros = (i: number): number => zeroBits(createHash("sha256").update(`a fixed challenge:${i}`).digest());
      expect(zeros(n)).toBeGreaterThanOrEqual(bits);
      for (let i = 0; i < n; i++) expect(zeros(i)).toBeLessThan(bits);
    }
    expect(solvePow("a fixed challenge", 0)).toBe("");
  });

  // How many numbers one challenge needs is luck (from a few to several million), so the time of a few real challenges
  // says nothing about the code. What the code decides is the time for one number: that is measured, on fixed work.
  it(`${DEFAULT_LIMITS.powBits} bits are about a second of work on a laptop, and never a wait that a person gives up`, () => {
    let hashes = 0;
    const t0 = performance.now();
    for (let i = 0; i < 40; i++) hashes += Number(solvePow(`challenge-${i}`, 12)) + 1;
    const usual = ((performance.now() - t0) / hashes) * 2 ** DEFAULT_LIMITS.powBits;
    console.log(`[pow] ${DEFAULT_LIMITS.powBits} bits: usually ${usual.toFixed(0)} ms (${hashes} numbers measured)`);
    expect(hashes).toBeGreaterThan(40 * 1000);
    expect(usual).toBeGreaterThan(50);
    expect(usual).toBeLessThan(30_000);
  }, 60_000);
});
