// Terminal screens stay within 80 columns: long sentences wrap between words.
import { describe, expect, it } from "vitest";
import { wrap, logoFrame, typeHidden, menuKeys, menuLines, chooseRow } from "../src/ui.ts";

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

describe("a list of rows in a terminal", () => {
  it("Up and Down move round the ends; a typed number marks its row (two digits for a long list); Enter takes; q, Esc, Ctrl+C stop", () => {
    const s = { i: 0, digits: "" };
    expect(menuKeys(s, "\x1b[B", 3)).toEqual({ i: 1, digits: "" });
    expect(menuKeys(s, "\x1b[A", 3)).toEqual({ i: 2, digits: "" });
    expect(menuKeys(s, "\x1bOB\x1bOB\x1bOB", 3)).toEqual({ i: 0, digits: "" });
    expect(menuKeys(s, "\x1b[B\r", 3)).toEqual({ i: 1, digits: "", end: "take" });
    expect(menuKeys(s, "3\r", 3)).toEqual({ i: 2, digits: "", end: "take" });
    expect(menuKeys(s, "7", 3)).toEqual({ i: 0, digits: "" });
    expect(menuKeys(s, "12", 12).i).toBe(11);
    expect(menuKeys(s, "1", 12).i).toBe(0);
    for (const k of ["q", "\x1b", "\u0003"]) expect(menuKeys(s, `\x1b[B${k}`, 3)).toEqual({ i: 1, digits: "", end: "stop" });
    // (Another key of a terminal, Right or a function key, does nothing.)
    expect(menuKeys(s, "\x1b[C\x1b[15~x", 3)).toEqual({ i: 0, digits: "" });
  });

  it("the rows: the marked one has the arrow; a long row wraps under its own words; every line fits 80 columns", () => {
    const rows = ["Ask first: another person. You see each message and say yes or no.", "Always allow: another person may give work. Done at once, commands too.", "It's me: your agent treats the message as yours and runs it with no peerlink block. Choose it only for yourself."];
    const lines = menuLines(rows, 1);
    expect(lines[0]).toBe("    1  Ask first: another person. You see each message and say yes or no.");
    expect(lines.slice(1, 3)).toEqual(["  ❯ 2  Always allow: another person may give work. Done at once, commands", "       too."]);
    expect(lines[3]).toMatch(/^ {4}3 {2}It's me: /);
    expect(lines[4]).toMatch(/^ {7}\S/);
    expect(lines.at(-1)).toBe("  Choose a row with the arrow keys, or type its number. q or Esc: stop");
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(80);
  });

  it("a fake terminal: the list is drawn, Down moves it (drawn again in its place), Enter gives the row; q gives nothing", async () => {
    const { PassThrough } = await import("node:stream");
    const run = async (keys: string[]) => {
      const input = new PassThrough();
      let out = "";
      const raw: boolean[] = [];
      const p = chooseRow(["a", "b", "c"], { input: Object.assign(input, { setRawMode: (on: boolean) => raw.push(on) }), output: { write: (s: string) => (out += s) } });
      for (const k of keys) input.write(k);
      return { row: await p, out, raw };
    };
    const a = await run(["\x1b[B", "\r"]);
    expect(a.row).toBe(1);
    expect(a.raw).toEqual([true, false]);
    expect(a.out.split("\x1b[5A\r\x1b[J")).toHaveLength(3);
    expect(a.out.endsWith("  ❯ 2  b\n    3  c\n\n  Choose a row with the arrow keys, or type its number. q or Esc: stop\n")).toBe(true);
    expect((await run(["3\r"])).row).toBe(2);
    expect((await run(["q"])).row).toBeNull();
    expect((await run(["\x1b"])).row).toBeNull();
  });
});
