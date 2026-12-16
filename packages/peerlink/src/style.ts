// Terminal output in the peerlink brand: ink and paper, Azure for one thing per
// screen, and status as a dot plus a word (never color alone). Plain text when
// stdout is not a terminal, or NO_COLOR is set, so scripts and logs stay clean.
const on = (): boolean => Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== "dumb";

function rgb(hex: string, s: string, bold = false): string {
  if (!on()) return s;
  const n = Number.parseInt(hex.slice(1), 16);
  return `\x1b[${bold ? "1;" : ""}38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m${s}\x1b[0m`;
}

/** The one highlighted thing on the screen (Azure). */
export const azure = (s: string): string => rgb("#1D7CF2", s, true);

const STATUS = { ok: "#3CCB7F", fix: "#F0605A" } as const;

/** "● ok" / "● fix" on a terminal; "ok" / "FIX" otherwise (unchanged for scripts). */
export function statusWord(state: keyof typeof STATUS): string {
  if (!on()) return state === "ok" ? "ok  " : "FIX ";
  return `${rgb(STATUS[state], "●")} ${state === "ok" ? "ok " : "fix"}`;
}
