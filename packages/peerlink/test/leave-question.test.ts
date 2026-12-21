// The one optional question of "peerlink uninstall" (ui.ts askWhyLeave): rows only, no text field, Skip first.
import { describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import { LEAVE_REASONS } from "@peerlink/protocol";

const run = async (keys: string[]) => {
  const { askWhyLeave } = await import("../src/ui.ts");
  const input = new PassThrough();
  let out = "";
  const p = askWhyLeave({ input: Object.assign(input, { setRawMode: () => {} }), output: { write: (s: string) => (out += s) } });
  for (const k of keys) input.write(k);
  return { reason: await p, out: out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "") };
};

describe("why do you remove peerlink", () => {
  it("rows only: Skip first and marked, one row for each word of the server, and a hint", async () => {
    const a = await run(["\r"]);
    expect(a.reason).toBeNull();
    expect(a.out.split("\n").slice(0, 11)).toEqual([
      "  Why do you remove peerlink?",
      "  One choice, or Skip. The server counts only how many chose each row, never who.",
      "",
      "  ❯ 1  Skip",
      "    2  It did not work for me",
      "    3  I only wanted to try it",
      "    4  I do not need it now",
      "    5  It was hard to set up or use",
      "    6  I worry about privacy or security",
      "",
      "  Choose a row with the arrow keys and Enter, or type its number. q or Esc: skip",
    ]);
    const { LEAVE_ROWS } = await import("../src/ui.ts");
    expect(LEAVE_ROWS.map((r) => r[1]).filter(Boolean)).toEqual([...LEAVE_REASONS]);
  });

  it("Down and Enter, a number, q and Esc", async () => {
    expect((await run(["\x1b[B", "\r"])).reason).toBe("not_working");
    expect((await run(["6", "\r"])).reason).toBe("privacy");
    expect((await run(["\x1b[B", "q"])).reason).toBeNull();
    expect((await run(["\x1b[B", "\x1b"])).reason).toBeNull();
  });
});
