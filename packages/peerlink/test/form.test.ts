// The form of say.ts over every answer that peerlink writes as sentences (clearLines), and over the source: what a person
// reads starts with the result, has space between its parts, at most one thing to type as the last line, and fits 80 columns.
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clearLines } from "../../../plugin/hooks/lib.mjs";
import { helpText } from "../src/help.ts";
import { width } from "../src/say.ts";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
/** What stands for a value in a text of the source. */
const filled = (s: string) => s.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, "sara").replace(/\\n/g, "\n").replace(/\\"/g, '"');
/** Every answer that is written as sentences: say: "...", say: `...`, new UserError("..."). */
const texts = readdirSync(SRC)
  .filter((f) => /^(?:app|command|mcp|webhook-command|email|usernames|session-app|anywhere|agent-shell|tasks|pick)\.ts$/.test(f))
  .flatMap((f) => [...readFileSync(path.join(SRC, f), "utf8").matchAll(/(?:\bsay: |new UserError\(|problem: )(?:`((?:[^`\\]|\\.)*)`|"((?:[^"\\]|\\.)*)")/g)].map((m) => ({ f, t: filled(m[1] ?? m[2] ?? "") })))
  // Texts for the agent and not for the person; and a message with its own text in it.
  .filter(({ t }) => t.length > 12 && !/^sarasara|^sara\n|ask the user|Ask the user|contact_id|msg_id|user_words|\buser\b|https?:|> /.test(t));

describe("every answer that is written as sentences", () => {
  it("has the one form: first the result, then space, and what to type stands last", () => {
    expect(texts.length).toBeGreaterThan(120);
    for (const { f, t } of texts) {
      const lines = clearLines(t).split("\n");
      const where = `${f}: ${t}`;
      for (const l of lines) expect(width(l), `${where}\n${l}`).toBeLessThanOrEqual(/ \S{40,}$|: peerlink /.test(l) ? 110 : 80);
      expect(lines[0], where).toMatch(/\S/);
      // The result is one line, then space.
      if (lines.length > 1) expect(lines[1], where).toBe("");
      // It did not happen: that is the first thing to read, with its sign.
      if (/^Nothing was (?:sent|changed|opened|done|read|saved)\b|, so nothing was (?:sent|changed|opened|done)\.$/.test(t.split("\n")[0]!.split(/(?<=\.) /)[0]!)) expect(lines[0], where).toMatch(/^✗ /);
    }
  });

  it("what the agent must do is not for the person who typed the command; the agent still reads it", () => {
    const t = "Nothing was sent: the text looks like it contains a secret (AWS access key). Take it out, then send the text again. Ask the user before you send another version.";
    expect(clearLines(t)).toBe("✗ Not sent\n\n  The text looks like it contains a secret (AWS access key). Take it out, then\n  send the text again.");
    expect(clearLines(t, Infinity)).toContain("Ask the user before you send another version.");
  });

  it("the help fits 80 columns, also the groups and the last step", () => {
    for (const t of [helpText(null, false), helpText("payments", true)]) for (const l of t.split("\n")) expect(width(l), l).toBeLessThanOrEqual(80);
  });

  it("no text has the old words: brackets around a state, \"type:\" before one of peerlink's commands after \"To\"", () => {
    for (const { f, t } of texts) {
      expect(t, f).not.toMatch(/\((?:online|closed|working|idle)\)/);
      expect(t, f).not.toMatch(/\bTo [^.:]{2,80}, type: peerlink\b/);
    }
  });
});
