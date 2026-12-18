// Claude Code in a terminal draws the form of say.ts with weight and color: the same words, nothing lost.
import { describe, expect, it } from "vitest";
import { markOf, pieces } from "../../../plugin-anywhere/hooks/paint.mjs";
import { answer, done, off, on, sessionHead, step } from "../src/say.ts";

const styled = (line: string, first = false) => pieces(line, first).filter(([, s]) => s).map(([t, s]) => `${t.trim()}:${Object.keys(s!)[0] === "color" ? s!.color : Object.keys(s!)[0]}`);

describe("an answer in Claude Code", () => {
  it("the first line: the result is strong, its sign has the color", () => {
    expect(styled(done("sara can write to this session"), true)).toEqual(["✓:success", "sara can write to this session:bold"]);
    expect(styled("✗ Not sent", true)[0]).toBe("✗:error");
    expect(styled("○ Sent to ali/api, not delivered yet", true)[0]).toBe("○:warning");
    expect(styled(sessionHead("shop", true, ["sara"]), true)).toEqual(["shop:bold", "●:success", "shared with:dimColor"]);
  });

  it("the dot of the mark is the state of the session: online needs no word, every other state keeps it", () => {
    expect(markOf(sessionHead("shop", true, ["sara"]))).toEqual({ sign: "●", color: "success", line: "shop   shared with sara" });
    expect(markOf(sessionHead("shop", false, []))).toEqual({ sign: "○", color: "error", line: "shop   not connected   shared with nobody" });
    expect(markOf(done("Sent"))).toEqual({ sign: "●", color: "#1D7CF2", line: "✓ Sent" });
  });

  it("labels and titles are quiet, names are strong, the step is blue", () => {
    const [, , write, , title, row, , next] = answer("x", { facts: [["You can write to", ["sara/payments", "ali/api"]]], groups: [{ title: "Yours", rows: [["web", on("online")]] }], next: step("stop it", "peerlink unshare sara") }).split("\n");
    expect(styled(write!)).toEqual(["You can write to:dimColor", "sara/payments:bold", "ali/api:bold"]);
    expect(styled(title!)).toEqual(["Yours:dimColor"]);
    expect(styled(row!)).toEqual(["web:bold", "●:success"]);
    expect(styled(next!)).toEqual(["To stop it::dimColor", "peerlink unshare sara:#1D7CF2"]);
    expect(styled("  Not read yet:   ali/api, 2 h ago: that session is closed")).toEqual(["Not read yet:dimColor", "ali/api:bold"]);
  });

  it("a session called peerlink is a name, not something to type; a sentence stays a sentence", () => {
    expect(styled("    peerlink   Claude Code")).toEqual(["peerlink:bold"]);
    expect(pieces("  That session is closed, or peerlink is off in it.")).toEqual([["  That session is closed, or peerlink is off in it.", null]]);
    expect(styled("  peerlink accept https://peerlink-cli.com/i/#x")).toEqual(["peerlink accept https://peerlink-cli.com/i/#x:#1D7CF2"]);
    expect(styled("  peer accept https://peerlink-cli.com/i/#x")).toEqual(["peer accept https://peerlink-cli.com/i/#x:#1D7CF2"]);
    expect(styled("  To stop it: /peer unshare sara").at(-1)).toBe("/peer unshare sara:#1D7CF2");
    expect(styled("  To stop it: $peerlink unshare sara").at(-1)).toBe("$peerlink unshare sara:#1D7CF2");
  });

  it("no word is lost: only the colon of a label and the commas between names become space", () => {
    for (const l of ["shop   ● online   shared with nobody", "  Invites:   5 not used yet", "    ali/api   ○ closed", "  1. Type: /quit", `  Problem: ${off("offline")}`, ""]) {
      const words = (s: string) => s.replace(/[:,\s]+/g, " ").trim();
      expect(words(pieces(l).map(([t]) => t).join(""))).toBe(words(l));
    }
  });
});
