// The owner's rule "short screens" (src/screen-gate.ts): line 1 at most 60 signs, at most ONE more line of text (76
// signs), at most one next step; rows of a list are not counted. Every answer and every text at a boundary that the
// tests produce is checked in the tests' build, and the teardown (test/fixtures/global-setup.ts) fails on a broken one.
// This file holds the exceptions in one place, and checks the rule itself.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NEXT_SCREEN } from "../../../plugin/hooks/screen-rule.mjs";
import { LONG_SCREENS, broken, shapeOf } from "../src/screen-gate.ts";
import { answer, done, failed, step, waits } from "../src/say.ts";
import { SHAPE_LOG } from "./fixtures/shape-log.ts";

const PKG = path.resolve(import.meta.dirname, "..");

describe("the rule of a screen", () => {
  it("the only kinds of screen that may be longer, each with its reason", () => {
    // A new kind is a decision of the owner: it is added here, with its reason in screen-gate.ts.
    expect(Object.keys(LONG_SCREENS)).toEqual(["report", "help", "steps", "model"]);
    for (const why of Object.values(LONG_SCREENS)) expect(why.length).toBeGreaterThan(10);
  });

  it("the gate is on in every test run", () => {
    expect(process.env.PEERLINK_SHAPE_LOG).toBe(SHAPE_LOG);
  });

  it("the owner's screenshot breaks the rule; its short form keeps it", () => {
    const before = answer(waits("Look in your mail for a code"), {
      kind: "report", // (only so that this example is not written to the gate's log)
      notes: ["It comes when this address can be used. The sender is login@peerlink-cli.com.", "It works for 15 minutes. No mail after a minute? Look in spam too.", "Meanwhile a line of only 8 digits, in any session, is taken as the code."],
      next: "To use the code: peerlink <the 8 digits>",
    });
    expect(broken(shapeOf(before))).toEqual(["3 lines of text under line 1 (at most 1)", "a line has 77 signs (at most 76)"]);
    const after = answer(done("A mail with a code is on its way to s···@gmail.com"), { notes: ["The code works for 15 minutes."], next: "To use the code: peerlink <the 8 digits>" });
    expect(broken(shapeOf(after))).toEqual([]);
  });

  it("rows of a list do not count; a second step does; line 1 counts after the sign", () => {
    const list = answer("Share \"shop\" with whom?", { groups: [{ title: "Contacts", rows: [["sara", "contact"], ["ali", "contact"], ["omar", null]] }], facts: [["URL", "https://peerlink-cli.com/h/abc"]], next: step("stop it", "peerlink unshare sara") });
    expect(broken(shapeOf(list))).toEqual([]);
    expect(broken(shapeOf(`${failed("x".repeat(60))}`))).toEqual([]);
    expect(broken(shapeOf(`${failed("x".repeat(61))}`))).toEqual(["line 1 has 61 signs (at most 60)"]);
    expect(broken(shapeOf("✓ Done\n\n  To stop it: peerlink unshare sara\n  To see it: peerlink status"))).toEqual(["2 next steps (at most 1)"]);
  });

  it("a link or a secret alone at the left edge is a row of its screen, never the start of a new one", () => {
    const link = `https://peerlink-cli.com/i/#${"a".repeat(60)}`;
    for (const copy of [`peer accept ${link}`, link, "ab".repeat(32)]) {
      const screen = `Send this line to one person\n\n${copy}\n\n  It works one time, for 24 hours.`;
      expect(screen.split(NEXT_SCREEN), copy).toHaveLength(1);
      expect(broken(shapeOf(screen)), copy).toEqual([]);
    }
    // Two notices in one text are still two screens.
    expect("✓ Sent to sara\n\npeerlink: Ali is a contact now\n\n✗ Not sent".split(NEXT_SCREEN)).toHaveLength(3);
  });

  it("every text of a row in the completion list is at most 45 signs (plugin-anywhere/hooks/complete.mjs)", () => {
    const src = readFileSync(path.join(PKG, "../../plugin-anywhere/hooks/complete.mjs"), "utf8");
    const abouts = [...src.matchAll(/\[\s*"[^"\n]*",\s*"([^"\n]+)"/g), ...src.matchAll(/\babout: "([^"\n]+)"/g)].map((m) => m[1]!);
    expect(abouts.length).toBeGreaterThan(30);
    expect(abouts.filter((a) => [...a].length > 45)).toEqual([]);
  });
});
