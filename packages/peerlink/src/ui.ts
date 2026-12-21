// Terminal screens for setup, doctor and uninstall. Rules (see the peerlink-terminal-ux skill):
// two-space margin, one blank line between groups, a step counter "[n/N]", a spinner with a live
// label for anything slow, "✓" / "✗" lines, color only for status and the one next command.
// When stdout or stdin is not a terminal (scripts, tests, CI), nothing here prints: the caller
// prints its single plain line instead.
import readline from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { markOf, pieces } from "../../../plugin-anywhere/hooks/paint.mjs";
import { azure } from "./style.ts";
import type { LeaveReason } from "@peerlink/protocol";

export const interactive = (): boolean =>
  Boolean(process.stdout.isTTY && process.stdin.isTTY) && process.env.TERM !== "dumb" && process.env.PEERLINK_PLAIN !== "1";

const color = (): boolean => interactive() && !process.env.NO_COLOR;
const paint = (code: string, s: string): string => (color() ? `\x1b[${code}m${s}\x1b[0m` : s);
export const green = (s: string): string => paint("32", s);
export const red = (s: string): string => paint("31", s);
export const yellow = (s: string): string => paint("33", s);
export const dim = (s: string): string => paint("2", s);
export const bold = (s: string): string => paint("1", s);
/** The one thing to type next. */
export const cmd = (s: string): string => (color() ? azure(s) : s);

const out = (s = ""): void => {
  process.stdout.write(`${s}\n`);
};

/** peerlink's mark: two prompts face each other, the dot (Azure, the only colored part) between them. */
export const mark = (): string => `${bold("peer>")}${color() ? azure("●") : "●"}${bold("<link")}`;

const INK: Record<string, string> = { success: "32", error: "31", warning: "33", suggestion: "34", inactive: "2" };
const draw = (parts: ReturnType<typeof pieces>): string =>
  parts.map(([t, s]) => (!s ? t : s.bold ? bold(t) : s.dimColor ? dim(t) : typeof s.color === "string" ? (INK[s.color] ? paint(INK[s.color]!, t) : cmd(t)) : t)).join("");

/**
 * An answer in the terminal, as Claude Code shows it: peerlink's mark beside the result, with weight and color. With no
 * color (NO_COLOR, a script, PEERLINK_PLAIN) it is the plain text of the same form.
 */
export function paintAnswer(say: string, { withMark = true } = {}): string {
  if (!color()) return say;
  const [head = "", ...more] = say.split("\n");
  if (!withMark) return [draw(pieces(head, true)), ...more.map((l) => draw(pieces(l)))].join("\n");
  const m = markOf(head);
  return [`${bold("peer>")}${m.color === "#1D7CF2" ? azure(m.sign) : paint(INK[m.color]!, m.sign)}${bold("<link")}   ${draw(pieces(m.line, true))}`, ...more.map((l) => draw(pieces(l)))].join("\n");
}

export function header(): void {
  out();
  out(`  ${mark()}  ${dim("·")}  Your agent has friends now.`);
}

export function stepTitle(n: number, total: number, title: string): void {
  out();
  out(`  ${dim(`[${n}/${total}]`)} ${bold(title)}`);
}

export function line(s = ""): void {
  out(s ? `  ${s}` : "");
}

const columns = (): number => process.stdout.columns || 80;

/** Words of a sentence in lines of at most `max` characters, less in a narrow terminal (screens stay within 80 columns). */
export function wrap(s: string, max = 76): string[] {
  const width = Math.min(max, Math.max(20, columns() - 4));
  const lines: string[] = [];
  let cur = "";
  // A command is never cut after its first word: "peerlink" and the word after it stay on one line, so the person reads
  // it whole, and a terminal shows it with the short name "peer" where setup made one (root.mjs sees "peerlink <word>").
  // (Only the word peerlink of a command: at the start or after a space, and a command word after it. The end of a path,
  // ".../bin/peerlink (an npm install)", wraps as words do.)
  for (const w of s.replace(/(?<=^|\s)peerlink (?=[a-z])/g, "peerlink\u0001").split(/\s+/).filter(Boolean)) {
    if (cur && cur.length + 1 + w.length > width) {
      lines.push(cur);
      cur = w;
    } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) lines.push(cur);
  return lines.map((l) => l.replace(/\u0001/g, " "));
}

export interface Step {
  /** The step worked: "✓ text". */
  done(text?: string): void;
  /** Remove the spinner line and write nothing (the caller prints the result). */
  clear(): void;
  /** The step failed: "✗ text" (the reason; the fix comes on the next line from the caller). */
  fail(text?: string): void;
  /** Change the live label. */
  label(text: string): void;
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Where the dot is in the logo loader: it goes from one prompt to the other and back. */
const LOGO_GAP = 5;
const LOGO_PATH = [0, 1, 2, 3, 4, 3, 2, 1];

/** The logo loader frame n: "peer>  ●  <link", the Azure dot passing between the two prompts. */
export function logoFrame(n: number): string {
  const at = LOGO_PATH[n % LOGO_PATH.length]!;
  const dot = color() ? azure("●") : "●";
  return `${bold("peer>")}${" ".repeat(at)}${dot}${" ".repeat(LOGO_GAP - 1 - at)}${bold("<link")}`;
}

/**
 * A step with a spinner and a live label. Off a terminal it does nothing. `logo`: the loader is
 * peerlink's mark with the dot passing between the prompts (the one long wait of setup).
 */
export function step(label: string, opts: { logo?: boolean } = {}): Step {
  if (!interactive()) return { done() {}, fail() {}, label() {}, clear() {} };
  let text = label;
  let i = 0;
  const started = Date.now();
  const draw = () => {
    const secs = Math.floor((Date.now() - started) / 1000);
    // One line only: a label that wraps could not be drawn over.
    const room = Math.max(10, columns() - (opts.logo ? 23 : 12));
    const short = text.length > room ? `${text.slice(0, room - 1)}…` : text;
    const t = secs >= 3 ? `${short} ${dim(`${secs}s`)}` : short;
    if (process.env.PEERLINK_MOTION === "0") i = 0;
    const spin = opts.logo ? `${logoFrame(i++)}  ` : `${paint("36", FRAMES[i++ % FRAMES.length]!)} `;
    process.stdout.write(`\r\x1b[2K  ${spin}${t}`);
  };
  draw();
  // PEERLINK_MOTION=0: the line stands still (it is drawn again once a second, for the time).
  const timer = setInterval(draw, process.env.PEERLINK_MOTION === "0" ? 1000 : opts.logo ? 110 : 80);
  const end = (mark: string, t?: string) => {
    clearInterval(timer);
    const [first = "", ...more] = wrap(t ?? text, 74);
    process.stdout.write(`\r\x1b[2K  ${mark} ${first}\n${more.map((l) => `    ${l}\n`).join("")}`);
  };
  return {
    clear: () => {
      clearInterval(timer);
      process.stdout.write("\r\x1b[2K");
    },
    done: (t) => end(green("✓"), t),
    fail: (t) => end(red("✗"), t),
    label: (t) => {
      text = t;
    },
  };
}

/**
 * What typed keys do to a hidden text: characters are added, backspace takes one whole character away (also
 * an emoji or a letter with an accent), Ctrl+U clears it, Enter ends it, Ctrl+C stops.
 */
export function typeHidden(text: string, keys: string): { text: string; end?: "enter" | "stop" } {
  let t = text;
  for (const ch of keys) {
    if (ch === "\r" || ch === "\n") return { text: t, end: "enter" };
    if (ch === "\u0003") return { text: t, end: "stop" };
    if (ch === "\u0015") t = "";
    else if (ch === "\u007f" || ch === "\b") t = [...new Intl.Segmenter().segment(t)].slice(0, -1).map((x) => x.segment).join("");
    else t += ch;
  }
  return { text: t };
}

/** Ask for a text that the screen does not show (a passphrase). Needs a terminal. */
export async function askHidden(question: string): Promise<string> {
  process.stdout.write(question);
  const decoder = new StringDecoder("utf8");
  return new Promise((resolve) => {
    let text = "";
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const on = (d: Buffer) => {
      const r = typeHidden(text, decoder.write(d));
      text = r.text;
      if (!r.end) return;
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.off("data", on);
      process.stdout.write("\n");
      if (r.end === "stop") process.exit(130);
      resolve(text);
    };
    process.stdin.on("data", on);
  });
}

/** The marked row of a list and the digits typed so far. `end`: Enter took the row, or the person stopped. */
export interface MenuState {
  i: number;
  digits: string;
  end?: "take" | "stop";
}

/**
 * What keys do to a list in a terminal: Up and Down move (round at the ends), a typed number marks its row, Enter takes
 * the marked row, q, Esc and Ctrl+C stop. Any other key does nothing.
 */
export function menuKeys(state: MenuState, keys: string, rows: number): MenuState {
  let { i, digits } = state;
  for (let k = 0; k < keys.length; k++) {
    const rest = keys.slice(k);
    const arrow = /^\x1b[[O]([AB])/.exec(rest);
    if (arrow) {
      i = (i + (arrow[1] === "A" ? -1 : 1) + rows) % rows;
      digits = "";
      k += arrow[0].length - 1;
      continue;
    }
    const other = /^\x1b\[[0-9;]*[ -/]*[@-~]/.exec(rest);
    if (other) {
      k += other[0].length - 1;
      continue;
    }
    const ch = keys[k]!;
    if (ch === "\r" || ch === "\n") return { i, digits: "", end: "take" };
    if (ch === "\x1b" || ch === "\u0003" || ch === "q" || ch === "Q") return { i, digits: "", end: "stop" };
    if (/\d/.test(ch)) {
      // ("1" then "2" is row 12 where the list has 12 rows; else row 2.)
      const both = Number(digits + ch);
      const n = digits && both >= 1 && both <= rows ? both : Number(ch);
      if (n >= 1 && n <= rows) (i = n - 1), (digits = digits && both === n ? "" : ch);
      continue;
    }
  }
  return { i, digits };
}

/** A list's own words: rows with no numbers (a yes/no question), its hint line, letters that take a row at once. */
export interface MenuOptions {
  numbers?: boolean;
  hint?: string;
  letters?: Record<string, number>;
}

/** The lines of a list in a terminal: the marked row in bold with "❯", long rows wrap under their own words. */
export function menuLines(labels: string[], i: number, o: MenuOptions = {}): string[] {
  const wide = String(labels.length).length;
  const lines = labels.flatMap((label, k) => {
    const head = `  ${k === i ? "❯" : " "} ${o.numbers === false ? "" : `${String(k + 1).padStart(wide)}  `}`;
    const [first = "", ...more] = wrap(label, 76 - head.length);
    return [`${head}${k === i ? bold(first) : first}`, ...more.map((x) => `${" ".repeat(head.length)}${k === i ? bold(x) : x}`)];
  });
  return [...lines, "", `  ${dim(o.hint ?? "Choose a row with the arrow keys, or type its number. q or Esc: stop")}`];
}

/**
 * A list of rows in a terminal: the person chooses with the arrow keys and Enter, or types the number. Returns the index
 * of the row, or null when the person stopped (q, Esc, Ctrl+C, or the input ended).
 */
export async function chooseRow(labels: string[], io: TerminalIo = { input: process.stdin, output: process.stdout }, o: MenuOptions = {}): Promise<number | null> {
  if (!labels.length) return null;
  let state: MenuState = { i: 0, digits: "" };
  let drawn = 0;
  const show = (): void => {
    const lines = menuLines(labels, state.i, o);
    io.output.write(`${drawn ? `\x1b[${drawn}A\r\x1b[J` : ""}${lines.join("\n")}\n`);
    drawn = lines.length;
  };
  const decoder = new StringDecoder("utf8");
  return new Promise((resolve) => {
    const raw = typeof io.input.setRawMode === "function";
    const done = (v: number | null): void => {
      io.input.off("data", on);
      io.input.off("end", ended);
      if (raw) io.input.setRawMode!(false);
      io.input.pause();
      resolve(v);
    };
    const on = (d: Buffer | string): void => {
      let keys = typeof d === "string" ? d : decoder.write(d);
      // (A letter of the list, "y" or "n": that row at once.)
      const letter = o.letters && keys.length === 1 && Object.hasOwn(o.letters, keys.toLowerCase()) ? o.letters[keys.toLowerCase()]! : null;
      if (letter !== null) {
        state = { i: letter, digits: "" };
        show();
        return done(letter);
      }
      if (o.numbers === false) keys = keys.replace(/\d/g, "");
      const next = menuKeys(state, keys, labels.length);
      const moved = next.i !== state.i;
      state = next;
      if (moved || next.end === "take") show();
      if (next.end) done(next.end === "take" ? next.i : null);
    };
    const ended = (): void => done(null);
    show();
    if (raw) io.input.setRawMode!(true);
    io.input.on("data", on);
    io.input.on("end", ended);
    io.input.resume();
  });
}

/** Where a list of a terminal reads its keys and draws its rows (a test gives a fake terminal). */
export type TerminalIo = { input: NodeJS.ReadableStream & { setRawMode?: (on: boolean) => unknown }; output: { write: (s: string) => unknown } };

/** The hint under the two rows of a yes/no question in a terminal. */
export const YES_NO_HINT = "Choose a row with the arrow keys and Enter, or type y or n.";

/**
 * A yes/no question in a real terminal: two rows for the arrow keys. The first row is the one that changes nothing, and
 * it is marked (the list owns the keyboard: Enter by habit changes nothing). y and n answer at once; q, Esc, Ctrl+C and
 * the end of the input are no. `question`: a line above the rows (null: the screen shows it already). Where no list can
 * be drawn (a pipe, TERM=dumb, PEERLINK_PLAIN=1, no raw mode) `plain` asks as before, word for word.
 */
export async function chooseYes(question: string | null, rows: readonly [no: string, yes: string], plain: () => Promise<boolean>, io?: TerminalIo): Promise<boolean> {
  // (No raw mode, as a terminal that a program fakes over a pipe: the keys come as lines, so the typed question.)
  if (!io && (!interactive() || typeof process.stdin.setRawMode !== "function")) return plain();
  const out = io?.output ?? process.stdout;
  if (question) out.write(`  ${bold(question)}\n\n`);
  const i = await chooseRow([rows[0], rows[1]], io, { numbers: false, hint: YES_NO_HINT, letters: { n: 0, y: 1 } });
  out.write("\n");
  return i === 1;
}

/** The rows of "Why do you remove peerlink?": Skip first (Enter by habit answers nothing), then one row for each word. */
export const LEAVE_ROWS: ReadonlyArray<readonly [string, LeaveReason | null]> = [
  ["Skip", null],
  ["It did not work for me", "not_working"],
  ["I only wanted to try it", "only_trying"],
  ["I do not need it now", "not_needed"],
  ["It was hard to set up or use", "too_hard"],
  ["I worry about privacy or security", "privacy"],
];

/**
 * One optional question when the account goes: rows only, no text. Only in a real terminal (where no list can be drawn,
 * nothing is asked). null: skipped (Skip, q, Esc, Ctrl+C).
 */
export async function askWhyLeave(io?: TerminalIo): Promise<LeaveReason | null> {
  if (!io && (!interactive() || typeof process.stdin.setRawMode !== "function")) return null;
  const out = io?.output ?? process.stdout;
  out.write(`  ${bold("Why do you remove peerlink?")}\n  ${dim("One choice, or Skip. The server counts only how many chose each row, never who.")}\n\n`);
  const i = await chooseRow(LEAVE_ROWS.map((r) => r[0]), io, { hint: "Choose a row with the arrow keys and Enter, or type its number. q or Esc: skip" });
  out.write("\n");
  return i === null ? null : (LEAVE_ROWS[i]?.[1] ?? null);
}

/** A yes/no question; the default is the safe answer. */
export async function confirm(question: string, defaultYes = false): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = (await new Promise<string>((r) => rl.question(`  ${question} ${dim(defaultYes ? "(Y/n)" : "(y/N)")} `, r))).trim().toLowerCase();
  rl.close();
  return a === "" ? defaultYes : /^(y|yes|نعم|اه|أيوه|ايوه)$/.test(a);
}

/** One line of text. Enter alone takes `fallback`. null: Ctrl+C, or the input ended. */
export async function askLine(question: string, fallback = ""): Promise<string | null> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    let answered = false;
    rl.on("SIGINT", () => rl.close());
    rl.on("close", () => {
      if (answered) return;
      process.stdout.write("\n");
      resolve(null);
    });
    rl.question(`  ${question}${fallback ? ` ${dim(`(Enter: ${fallback})`)}` : ""} `, (a) => {
      answered = true;
      rl.close();
      resolve(a.trim() || fallback);
    });
  });
}
