// Terminal screens for setup, doctor and uninstall. Rules (see the peerlink-terminal-ux skill):
// two-space margin, one blank line between groups, a step counter "[n/N]", a spinner with a live
// label for anything slow, "✓" / "✗" lines, color only for status and the one next command.
// When stdout or stdin is not a terminal (scripts, tests, CI), nothing here prints: the caller
// prints its single plain line instead.
import readline from "node:readline";
import { azure } from "./style.ts";

export const interactive = (): boolean =>
  Boolean(process.stdout.isTTY && process.stdin.isTTY) && process.env.TERM !== "dumb" && process.env.PEERLINK_PLAIN !== "1";

const color = (): boolean => interactive() && !process.env.NO_COLOR;
const paint = (code: string, s: string): string => (color() ? `\x1b[${code}m${s}\x1b[0m` : s);
export const green = (s: string): string => paint("32", s);
export const red = (s: string): string => paint("31", s);
export const dim = (s: string): string => paint("2", s);
export const bold = (s: string): string => paint("1", s);
/** The one thing to type next. */
export const cmd = (s: string): string => (color() ? azure(s) : s);

const out = (s = ""): void => {
  process.stdout.write(`${s}\n`);
};

/** peerlink's mark: two prompts face each other, the dot (Azure, the only colored part) between them. */
export const mark = (): string => `${bold("peer>")}${color() ? azure("●") : "●"}${bold("<link")}`;

export function header(): void {
  out();
  out(`  ${mark()}  ${dim("·")}  Sessions that talk. And listen.`);
}

export function stepTitle(n: number, total: number, title: string): void {
  out();
  out(`  ${dim(`[${n}/${total}]`)} ${bold(title)}`);
}

export function line(s = ""): void {
  out(s ? `  ${s}` : "");
}

/** Words of a sentence in lines of at most `width` characters (screens stay within 80 columns). */
export function wrap(s: string, width = 76): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const w of s.split(/\s+/).filter(Boolean)) {
    if (cur && cur.length + 1 + w.length > width) {
      lines.push(cur);
      cur = w;
    } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) lines.push(cur);
  return lines;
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
    const t = secs >= 3 ? `${text} ${dim(`${secs}s`)}` : text;
    const spin = opts.logo ? `${logoFrame(i++)}  ` : `${paint("36", FRAMES[i++ % FRAMES.length]!)} `;
    process.stdout.write(`\r\x1b[2K  ${spin}${t}`);
  };
  draw();
  const timer = setInterval(draw, opts.logo ? 110 : 80);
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

export interface Choice {
  id: string;
  label: string;
  /** One plain line about what works. */
  hint: string;
  checked: boolean;
  /** Shown but cannot be chosen (not installed, not supported yet). */
  disabled?: boolean;
}

/**
 * Arrow keys move; enter chooses the item under the cursor (or, after space was used, the items
 * that are on); space turns more items on. Returns the chosen ids (at least one).
 */
export async function multiSelect(choices: Choice[]): Promise<string[]> {
  const items = choices.map((c) => ({ ...c }));
  let cur = Math.max(0, items.findIndex((c) => !c.disabled));
  const width = Math.max(...items.map((c) => c.label.length));
  const render = (first: boolean) => {
    if (!first) process.stdout.write(`\x1b[${items.length + 2}A`);
    for (const [i, c] of items.entries()) {
      const pointer = i === cur ? cmd("›") : " ";
      const box = c.disabled ? dim("○") : c.checked ? green("●") : "○";
      const name = c.disabled ? dim(c.label.padEnd(width)) : c.label.padEnd(width);
      process.stdout.write(`\r\x1b[2K  ${pointer} ${box} ${name}   ${dim(c.hint)}\n`);
    }
    process.stdout.write(`\r\x1b[2K\n\r\x1b[2K  ${dim("↑/↓ move · enter choose · space to choose more than one")}\n`);
  };
  render(true);
  readline.emitKeypressEvents(process.stdin);
  const raw = process.stdin.isRaw;
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((resolve) => {
    const onKey = (_s: string, key: { name?: string; ctrl?: boolean }) => {
      if (key.ctrl && key.name === "c") {
        process.stdin.setRawMode(raw);
        process.stdout.write("\n");
        process.exit(130);
      }
      const move = (d: number) => {
        let n = cur;
        for (let k = 0; k < items.length; k++) {
          n = (n + d + items.length) % items.length;
          if (!items[n]!.disabled) break;
        }
        cur = n;
      };
      if (key.name === "up" || key.name === "k") move(-1);
      else if (key.name === "down" || key.name === "j") move(1);
      else if (key.name === "space" && !items[cur]!.disabled) items[cur]!.checked = !items[cur]!.checked;
      else if (key.name === "return" || key.name === "enter") {
        let chosen = items.filter((c) => c.checked && !c.disabled).map((c) => c.id);
        // Nothing turned on with space: enter chooses the item under the cursor.
        if (!chosen.length && !items[cur]!.disabled) chosen = [items[cur]!.id];
        if (!chosen.length) return;
        process.stdin.off("keypress", onKey);
        process.stdin.setRawMode(raw);
        process.stdin.pause();
        // Replace the list with the answer.
        process.stdout.write(`\x1b[${items.length + 2}A`);
        for (let k = 0; k < items.length + 2; k++) process.stdout.write("\r\x1b[2K\n");
        process.stdout.write(`\x1b[${items.length + 2}A`);
        process.stdout.write(`\r\x1b[2K  ${green("✓")} Connect: ${items.filter((c) => chosen.includes(c.id)).map((c) => c.label).join(", ")}\n`);
        resolve(chosen);
        return;
      }
      render(false);
    };
    process.stdin.on("keypress", onKey);
  });
}

/** A yes/no question; the default is the safe answer. */
export async function confirm(question: string, defaultYes = false): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = (await new Promise<string>((r) => rl.question(`  ${question} ${dim(defaultYes ? "(Y/n)" : "(y/N)")} `, r))).trim().toLowerCase();
  rl.close();
  return a === "" ? defaultYes : a === "y" || a === "yes";
}
