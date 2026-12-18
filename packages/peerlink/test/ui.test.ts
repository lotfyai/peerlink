// Terminal screens stay within 80 columns: long sentences wrap between words.
import { describe, expect, it } from "vitest";
import { wrap, logoFrame, typeHidden } from "../src/ui.ts";

describe("wrap", () => {
  it("never cuts a command after its first word: \"peerlink\" and the word after it stay on one line", () => {
    // (The uninstall question on a Linux runner: a short temporary folder put the line's end between "peerlink" and "org",
    // so the terminal could not show the short name, and the person read the command cut in two.)
    for (let pad = 0; pad < 40; pad++) {
      const s = `${"x".repeat(pad)} This account stays in the list of your org. To take it off, type with another account of the same mail address: peerlink org leave nour`;
      const lines = wrap(s, 76);
      expect(lines.join(" ")).toBe(s.trim());
      for (const l of lines) expect(l.length).toBeLessThanOrEqual(76);
      expect(lines.some((l) => /(?:^| )peerlink org(?: |$)/.test(l)), String(pad)).toBe(true);
      expect(lines.some((l) => /(?:^| )peerlink$/.test(l)), String(pad)).toBe(false);
    }
  });

  it("keeps every word, in order, in lines of at most the width", () => {
    const s = "Then type /peer invite to connect with a person, or /peer accept <link> if you got an invite link now.";
    const lines = wrap(s);
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(76);
    expect(lines.join(" ")).toBe(s);
  });

  it("a narrow terminal gets shorter lines", () => {
    const had = process.stdout.columns;
    process.stdout.columns = 40;
    try {
      for (const l of wrap("Then type peerlink invite sara to invite someone, or peerlink accept if you got a link.")) expect(l.length).toBeLessThanOrEqual(36);
    } finally {
      process.stdout.columns = had;
    }
  });

  it("never breaks a long word (a link or a command stays whole)", () => {
    const link = `https://peerlink-cli.com/i/${"a".repeat(90)}`;
    expect(wrap(`Open ${link} now`)).toEqual(["Open", link, "now"]);
  });
});

describe("a hidden passphrase", () => {
  it("backspace takes one whole character (a letter with an accent, an emoji); Ctrl+U clears; Enter and Ctrl+C end", () => {
    expect(typeHidden("", "abc")).toEqual({ text: "abc" });
    expect(typeHidden("abc", "\u007f")).toEqual({ text: "ab" });
    expect(typeHidden("ab", "👩\u200d💻\u007f")).toEqual({ text: "ab" });
    expect(typeHidden("e\u0301", "\u007f")).toEqual({ text: "" });
    expect(typeHidden("", "\u007f")).toEqual({ text: "" });
    expect(typeHidden("abc", "\u0015x")).toEqual({ text: "x" });
    expect(typeHidden("ab", "c\rd")).toEqual({ text: "abc", end: "enter" });
    expect(typeHidden("ab", "\u0003")).toEqual({ text: "ab", end: "stop" });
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
