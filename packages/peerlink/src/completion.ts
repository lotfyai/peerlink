// What the Tab key can add after "peerlink" in a terminal. The rules are in complete.mjs (Claude Code uses the same
// ones); here its rows become words for zsh, bash and fish. It only reads three files on this computer: no keys, no
// network. The scripts that call it are in completion-install.ts.
import { readFileSync, writeSync } from "node:fs";
import { complete, namesFrom, type Names, type Row } from "../../../plugin-anywhere/hooks/complete.mjs";
import { fullHomePath, homeFile } from "./fsutil.ts";

/** A missing or damaged file gives no names; it never stops the Tab key. */
function json(name: string): unknown {
  try {
    return JSON.parse(readFileSync(homeFile(name), "utf8"));
  } catch {
    return null;
  }
}

export const loadNames = (): Names => namesFrom({ contacts: json("contacts.json"), state: json("state.json"), endpoints: json("endpoints.json") });

/** "o\'brien", as it is typed in a shell, is o'brien. */
const unquote = (s: string): string => s.replace(/\\(.)/gs, "$1");
/** The signs that a shell reads in its own way. Spaces stay: peerlink joins its words again. */
const quote = (s: string): string => s.replace(/[!"#$&'()*;<=>?[\\\]^`{|}~]/g, "\\$&");

/**
 * The candidates for the current shell word (the part of `typed` after its last space), each with a short
 * description. `typed`: the command line before the cursor. A name can have several words, so a candidate can
 * hold spaces ("sara ali: "), and after "sara a" it is only the rest of the name ("ali: ").
 */
export function candidates(typed: string, names: Names = loadNames()): Row[] {
  // "~/bin/peerlink status" and "sudo peerlink status" count from the word peerlink on.
  // (The second name of the program, "peer", is the same command.)
  const line = typed.normalize("NFC").replace(/^(?:.*?[\s/])??peer(?:link)?(?=\s)/is, "peerlink");
  let last = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (/\s/.test(line[i]!)) last = i + 1;
  }
  const before = unquote(line);
  const word = before.length - unquote(line.slice(last)).length;
  const found = complete(before, names, { terminal: true });
  if (!found) return [];
  const { start, rows } = found;
  // Words of the name that are typed already.
  const done = start < word ? before.slice(start, word).split(" ").length - 1 : 0;
  return rows
    .map((r) => ({ text: before.slice(word, Math.max(word, start)) + r.text.split(" ").slice(done).join(" "), about: r.about.replace(/\p{Cc}/gu, " ") }))
    // One candidate is one line: a name with a line break or another control character cannot be one.
    .filter((r) => r.text && !/\p{Cc}/u.test(r.text))
    .map((r) => ({ text: quote(r.text), about: r.about }));
}

/** Print the candidates, one on each line: the word, a tab, the description. On any error: nothing. */
export function answerTab(typed: string): void {
  try {
    fullHomePath();
    const out = candidates(typed).map((r) => `${r.text}\t${r.about}\n`).join("");
    if (out) writeSync(1, out);
  } catch {
    /* the Tab key never shows an error */
  }
}
