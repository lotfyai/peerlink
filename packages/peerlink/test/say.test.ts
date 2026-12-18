// The one form of every answer (say.ts).
import { afterEach, describe, expect, it } from "vitest";
import { and, answer, closedNow, count, done, failed, grouped, list, off, on, report, step, width } from "../src/say.ts";

const withText = (s: string) => s.split("\n").filter((l) => l.trim());

describe("the form of an answer", () => {
  afterEach(() => void delete process.env.PEERLINK_PLAIN);

  it("the result, then groups with a blank line between them, then one next step; empty facts are left out", () => {
    expect(answer(done("sara can write to this session"), { next: step("stop it", "peerlink unshare sara") })).toBe("✓ sara can write to this session\n\n  To stop it: peerlink unshare sara");
    expect(answer("shop", { facts: [["Write to", ["sara/payments", "ali/api"]], ["Yours", []], ["Chat", null], ["Last", "read"]] })).toBe("shop\n\n  Write to:   sara/payments, ali/api\n  Last:       read");
    expect(answer("Done")).toBe("Done");
    expect(answer("A", { notes: ["One.", null, false], next: "To x: y" })).toBe("A\n\n  One.\n  To x: y");
  });

  it("groups: a title, then names one step further in, with one column for the state in all groups", () => {
    const t = answer("3 sessions", { groups: [{ title: "Shared with you", rows: [["سارة/web", on("online")], ["sara/payments", off("closed")], ["🚀/x", off("closed")]] }, { title: "None", rows: [] }, { title: "Yours", rows: [["docs"]] }] });
    expect(t).toContain("\n\n  Yours:\n    docs");
    expect(t).not.toContain("None");
    const at = t.split("\n").filter((l) => /[●○]/.test(l)).map((l) => width(l.slice(0, l.search(/[●○]/))));
    expect([at.length, new Set(at).size]).toEqual([3, 1]);
  });

  it("a list has at most 3 names, and fewer when the line is full", () => {
    expect([list([]), list(["a"]), list(["a", "b", "c", "d", "e"])]).toEqual(["", "a", "a, b, c, +2"]);
    expect([and(["Sara"]), and(["Sara", "Ali"]), and(["a", "b", "c", "d", "e"])]).toEqual(["Sara", "Sara and Ali", "a, b, c and 2 more"]);
    const line = answer("x", { facts: [["Write to", Array.from({ length: 5 }, (_, i) => `person-with-a-name/${i}-session-with-a-long-name`)]] }).split("\n").at(-1)!;
    expect(width(line)).toBeLessThanOrEqual(80);
    expect(line).toContain("+4");
    expect([count(1, "message"), count(2, "message")]).toEqual(["1 message", "2 messages"]);
  });

  it("a report has at most 8 lines: the least important facts go, and the last line says how to see them", () => {
    const rows = Array.from({ length: 12 }, (_, i) => [`fact ${i}`, "x"] as const);
    const r = withText(report("head", rows, null, "All of it: peerlink status all"));
    expect([r.length, r.at(-1), r[1]]).toEqual([8, "  All of it: peerlink status all", "  fact 0:   x"]);
    // A step that the person needs is more important than "all of it".
    expect(withText(report("head", rows, "To answer: x", "more")).at(-1)).toBe("  To answer: x");
    expect(withText(report("head", rows.slice(0, 7), null, "more"))).toHaveLength(8);
    expect(withText(report("head", rows, null, "more", { all: true }))).toHaveLength(13);
  });

  it("a closed session: not sent, and nothing waits", () => {
    expect(closedNow("sara/payments")).toBe("✗ Not sent: sara/payments is closed\n\n  Send it again when it is online.");
  });

  it("equal things are one line with a count; plain mode has words and no signs", () => {
    expect(grouped(["a", "b", "a"], (x) => x)).toEqual([{ first: "a", n: 2 }, { first: "b", n: 1 }]);
    expect([on("online"), off("closed"), done("Sent"), failed("Not sent")]).toEqual(["● online", "○ closed", "✓ Sent", "✗ Not sent"]);
    process.env.PEERLINK_PLAIN = "1";
    expect([on("online"), off("closed"), done("Sent"), failed("Not sent")]).toEqual(["online", "closed", "Sent", "Not sent"]);
  });
});
