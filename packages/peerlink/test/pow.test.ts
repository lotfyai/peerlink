// The registration proof of work takes about 1 second on a laptop at the default difficulty.
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "@peerlink/protocol";
import { solvePow } from "../src/relay-client.ts";

describe("proof of work", () => {
  it(`solves ${DEFAULT_LIMITS.powBits} bits in about a second (median of 5)`, () => {
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      solvePow(`challenge-${Math.random()}`, DEFAULT_LIMITS.powBits);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    console.log(`[pow] ${DEFAULT_LIMITS.powBits} bits: median ${times[2]!.toFixed(0)} ms, all ${times.map((t) => t.toFixed(0)).join(", ")} ms`);
    expect(times[2]!).toBeGreaterThan(50);
    expect(times[2]!).toBeLessThan(5000);
  }, 60_000);
});
