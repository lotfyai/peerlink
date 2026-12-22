// The end time of a waiting chat address (mcp.ts clock): it waits up to 24 hours, so the time alone can be the wrong day.
import { describe, expect, it } from "vitest";
import { CHAT_START_MS } from "@peerlink/protocol";
import { clock } from "../src/mcp.ts";

describe("until when an address waits", () => {
  const at = (day: number, h: number, m: number) => new Date(2026, 11, day, h, m).getTime();
  it("today: the time; the next day: with that word", () => {
    expect(clock(at(22, 14, 5), at(22, 9, 0))).toBe("14:05");
    expect(clock(at(23, 8, 59), at(22, 9, 0))).toBe("tomorrow 08:59");
    expect(clock(at(22, 9, 0) + CHAT_START_MS, at(22, 9, 0))).toBe("tomorrow 09:00");
    // The next day has come: the word goes.
    expect(clock(at(23, 8, 59), at(23, 0, 1))).toBe("08:59");
  });
});
