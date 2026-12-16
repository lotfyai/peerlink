// Terminal screens stay within 80 columns: long sentences wrap between words.
import { describe, expect, it } from "vitest";
import { wrap, logoFrame } from "../src/ui.ts";

describe("wrap", () => {
  it("keeps every word, in order, in lines of at most the width", () => {
    const s = "Then type /peerlink sara to invite someone, or /peerlink accept <link> if you got an invite link.";
    const lines = wrap(s);
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(76);
    expect(lines.join(" ")).toBe(s);
  });

  it("never breaks a long word (a link or a command stays whole)", () => {
    const link = `https://peerlink-cli.com/i/${"a".repeat(90)}`;
    expect(wrap(`Open ${link} now`)).toEqual(["Open", link, "now"]);
  });
});

describe("the logo loader", () => {
  it("the dot passes between the two prompts and comes back (off a terminal: no color)", () => {
    const frames = Array.from({ length: 9 }, (_, n) => logoFrame(n));
    expect(frames.slice(0, 5)).toEqual(["peer>●    <link", "peer> ●   <link", "peer>  ●  <link", "peer>   ● <link", "peer>    ●<link"]);
    expect(frames.slice(5, 9)).toEqual(["peer>   ● <link", "peer>  ●  <link", "peer> ●   <link", "peer>●    <link"]);
    for (const f of frames) expect(f).toHaveLength("peer>     <link".length);
  });
});
