// The rule of every screen that a person reads (the owner's rule: "summarize and make text short"). One copy for the
// program (packages/peerlink/src/screen-gate.ts) and for the hooks here:
//
//   line 1      the result or the question: at most 60 signs after peerlink's mark (✓ ✗ ○)
//   one line    at most ONE more line of text, at most 76 signs, only when the person needs it to act or to be safe
//   one step    at most one next step: the exact line to type
//
// Rows of a list (facts, groups, numbered rows) are not counted. Outside the tests this file only measures.
import { appendFileSync } from "node:fs";

export const HEAD_MAX = 60;
export const LINE_MAX = 76;

const SIGN = /^(?:[✓✗○●] )/u;
const cols = (s) => [...s].length;

/** Something to copy that stands alone at the left edge, because it does not fit behind its label (root.mjs linksApart). */
const TO_COPY = "(?:(?:(?:\\/|\\$)?peer(?:link)? accept )?https?:\\/\\/\\S+|\\S{40,})(?=\\n|$)";
const COPY_LINE = new RegExp(`^${TO_COPY}`);
/** Where a new screen starts in a text with several. */
export const NEXT_SCREEN = new RegExp(`\\n+(?=peerlink: )|\\n\\n(?=\\S)(?!${TO_COPY})`);

/**
 * A row of a list: a fact ("  label:   value"), a group's title ("  Title:", or a line that ends with ":" and opens the
 * rows under it), a name in a group (4 spaces), a numbered row ("  1  ..." or "1. ..."), a line of data to copy (a link,
 * alone or after two words: "  peer accept https://..."), or a line of a message that the screen quotes ("  │ ...", "> ...").
 */
export const isRow = (l) =>
  /^ {4,}\S/.test(l) || /^\s*(?:❯\s*)?\d{1,3}(?:\s{2}|\. )\S/.test(l) || /^ {0,2}[^ :][^:]{0,40}:(?: {3,}\S.*)?$/.test(l) || /^ {0,2}\S.*:$/.test(l) || /^\s+(?:\S+ ){0,2}https?:\/\/\S+$/.test(l) || COPY_LINE.test(l) || /^\s*(?:│|> )/.test(l);
/**
 * A next step: what it does, then the exact line to type ("To stop it: peerlink unshare sara", "Type its number: peerlink
 * 2"), or the line alone.
 */
export const isStep = (l) => {
  const t = l.trim();
  return /(?:: |\btype |\b[Rr]un )(?:\/peer\b|\$peerlink\b|peerlink [a-z<#\d]|npx )/.test(t) || /^To [^:]{1,60}: \S/.test(t) || (/^(?:\/peer|\$peerlink|peerlink|npx -y) \S/.test(t) && !/[.!?]$/.test(t));
};

/** "Sara shared "payments" with you. To write: peerlink message ...": one line that holds the result and its step. */
const HEAD_AND_STEP = /^(.*?[.!?)"])\s+((?:To|After|Then|Or|Type)\b[^:]{0,60}: .*)$/;

/** What breaks the rule, or [] (one reason for each broken part). */
export function broken(s) {
  const why = [];
  const head = s.head.replace(SIGN, "").replace(/^peerlink: /, "");
  if (cols(head) > HEAD_MAX) why.push(`line 1 has ${cols(head)} signs (at most ${HEAD_MAX})`);
  if (s.notes.length > 1) why.push(`${s.notes.length} lines of text under line 1 (at most 1)`);
  for (const n of s.notes) if (cols(n.trim()) > LINE_MAX) why.push(`a line has ${cols(n.trim())} signs (at most ${LINE_MAX})`);
  // (The step's own length is not counted: it is the exact line to type, with the person's own words in it.)
  if (s.steps.length > 1) why.push(`${s.steps.length} next steps (at most 1)`);
  return why;
}

/** The shape of a finished text: line 1, then the lines that are not rows. */
export function shapeOf(text) {
  const lines = text.replace(/\x1b\[[0-9;]*m/g, "").split("\n").filter((l) => l.trim());
  const [first = "", ...rest] = lines;
  const split = HEAD_AND_STEP.exec(first);
  const head = split ? split[1] : first;
  const kept = [...(split ? [split[2]] : []), ...rest.filter((l) => !isRow(l))];
  return { head, notes: kept.filter((l) => !isStep(l)), steps: kept.filter(isStep) };
}

const seen = new Set();
/** The tests' log of broken screens (only inside the tests: their runner's variable and the log's file). */
export const shapeLog = () => (process.env.VITEST && process.env.PEERLINK_SHAPE_LOG) || null;

/** Write a broken screen to the tests' log. */
export function logBroken(origin, kind, text, why) {
  const file = shapeLog();
  if (!file || !why.length || seen.has(origin + text)) return;
  seen.add(origin + text);
  const at = (new Error().stack ?? "").split("\n").slice(3).filter((l) => !/screen-gate|screen-rule|node:internal|node_modules/.test(l)).slice(0, 4).map((l) => l.trim());
  try {
    appendFileSync(file, `${JSON.stringify({ origin, kind: kind ?? null, why, text, at })}\n`);
  } catch {
    /* the gate never breaks the product */
  }
}

/** A text that a hook shows the person: checked inside the tests, returned unchanged. */
export function screenLine(text, where) {
  // (Several notices in one text: each one that starts with "peerlink: " is a screen of its own. A link at the left edge is not.)
  if (typeof text === "string" && shapeLog()) for (const one of text.split(NEXT_SCREEN)) logBroken(`hook:${where}`, null, one, broken(shapeOf(one)));
  return text;
}
