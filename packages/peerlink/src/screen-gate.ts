// The rule of every screen that a person reads (the owner's rule: "summarize and make text short"):
//
//   line 1      the result or the question: at most 60 signs after peerlink's mark (✓ ✗ ○)
//   one line    at most ONE more line of text, at most 76 signs, only when the person needs it to act or to be safe
//   one step    at most one next step: the exact line to type
//
// Rows of a list (facts, groups, numbered rows) are not counted. A screen that truly needs more is one of the KINDS
// below, named in its answer(...) call; there is no other exception.
//
// In a published build this file does nothing. In the tests' build every answer and every text at a boundary (a
// command's output, a tool's result, a hook's line) is checked, and a text that breaks the rule is written to the file
// in PEERLINK_SHAPE_LOG; the tests' teardown fails on it (test/fixtures/global-setup.ts).
import { TEST_BUILD } from "./test-build.ts";
import { HEAD_MAX, LINE_MAX, broken, isRow, logBroken, shapeOf } from "../../../plugin/hooks/screen-rule.mjs";

export { HEAD_MAX, LINE_MAX, broken, shapeOf };

/** The kinds of screen that may be longer, and why. The gate test (test/screen-gate.test.ts) lists them in one array. */
export const LONG_SCREENS = {
  report: "status, doctor, a session's or a webhook's details: facts that the person asked to see",
  help: "the list of commands",
  steps: "setup, uninstall and the questions in a terminal: one line for each step or question (each answer between them is checked by itself)",
  model: "a refusal of a tool call that tells the agent what to do (forModel, and the guard's refusals that start with \"peerlink guard:\"): the agent says it to the person in its own words",
} as const;
export type ScreenKind = keyof typeof LONG_SCREENS;

const ON = (): string | undefined => (TEST_BUILD ? process.env.PEERLINK_SHAPE_LOG || undefined : undefined);
/** Texts that answer() made and checked: a boundary does not check them again. */
const checked = new Set<string>();
/** Sentences of texts for the agent only (forModel): a text that holds one is not a screen. */
const forAgent = new Set<string>();

/** A text for the agent only, never shown as a screen (LONG_SCREENS.model). Returns it unchanged. */
export function forModel(text: string): string {
  if (ON()) for (const s of text.split(/(?<=[.!?])\s+|\n/)) if (s.trim().length > 30) forAgent.add(s.trim());
  return text;
}
/** Does this text hold a sentence for the agent only (forModel)? Only in the tests' build; another process takes the mark. */
export const holdsForModel = (text: string): boolean => Boolean(ON()) && [...forAgent].some((s) => text.includes(s));
const plain = (t: string): string => t.replace(/(?:\/peer|\$peerlink) /g, "peerlink ").trim();

function write(origin: string, kind: ScreenKind | undefined, text: string, why: string[]): void {
  if (ON()) logBroken(origin, kind, text, why);
}

/** answer() (say.ts): its parts are known exactly. */
export function checkParts(text: string, kind: ScreenKind | undefined, head: string, notes: readonly string[], next: string | null | undefined): void {
  if (!ON()) return;
  checked.add(plain(text));
  if (kind) return;
  const [first = "", ...more] = head.split("\n").filter((l) => l.trim());
  const all = [...more, ...notes.flatMap((n) => n.split("\n"))].filter((l) => l.trim() && !isRow(l));
  write("answer", kind, text, broken({ head: first, notes: all.filter((l) => !/^To [^:]{1,60}: \S/.test(l.trim())), steps: [...all.filter((l) => /^To [^:]{1,60}: \S/.test(l.trim())), ...(next ? [next] : [])] }));
}

/**
 * A text at a boundary (a command's output in a terminal, a tool's result, a hook's line). Returns it unchanged. `kind`:
 * one of LONG_SCREENS. A text that answer() made was checked there.
 */
export function screen<T>(text: T, where: string, kind?: ScreenKind): T {
  // (A JSON text is data for the agent, not a screen.)
  if (typeof text !== "string" || !ON() || kind || /^\s*[[{]/.test(text)) return text;
  const p = plain(text);
  if (/^peerlink guard: /.test(text) || [...forAgent].some((s) => text.includes(s))) return text;
  if (checked.has(p) || [...checked].some((c) => c.length > 20 && p.startsWith(c) && !p.slice(c.length).trim())) return text;
  // (Screens of several sessions, one under the other: each one starts at the left edge after an empty line.)
  for (const one of text.split(/\n\n(?=\S)/)) if (!checked.has(plain(one))) write(`raw:${where}`, kind, one, broken(shapeOf(one)));
  return text;
}

/**
 * The whole output of one peerlink command in a terminal: checked as one screen when the process ends. `kindOf`: the
 * kind of this command's screen (help, status, setup), known only after the command ran.
 */
export function watchOutput(where: string, kindOf: () => ScreenKind | undefined): void {
  if (!ON()) return;
  let out = "";
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown, ...more: unknown[]) => {
    if (typeof chunk === "string") out += chunk;
    return (write as (...a: unknown[]) => boolean)(chunk, ...more);
  }) as typeof process.stdout.write;
  process.on("exit", () => {
    // (A spinner writes its line again after a "\r", and a list of the terminal draws itself again over its old lines
    // (ui.ts: "up n lines, clear down"): only what stays on the screen counts.)
    let t = out;
    for (let m = /\x1b\[(\d+)A\r?\x1b\[J/.exec(t); m; m = /\x1b\[(\d+)A\r?\x1b\[J/.exec(t)) {
      const lines = t.slice(0, m.index).split("\n");
      const kept = lines.slice(0, Math.max(0, lines.length - 1 - Number(m[1])));
      t = `${kept.length ? `${kept.join("\n")}\n` : ""}${t.slice(m.index + m[0].length)}`;
    }
    const shownNow = t.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n").map((l) => l.split("\r").pop() ?? "").join("\n").trim();
    if (shownNow) screen(shownNow, where, kindOf());
  });
}

let kindNow: ScreenKind | undefined;
/** This process shows a screen of this kind (setup's steps, the help). */
export const screenKind = (k?: ScreenKind): ScreenKind | undefined => (k ? (kindNow = k) : kindNow);
