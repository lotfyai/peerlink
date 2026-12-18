// Who started this helper. Behind a keeper (keeper-sh.ts, keeper.ts) the keeper says it, because the helper's own parent is the
// keeper. Read once and taken out of the environment: what this helper starts is not behind the keeper.
import { readFileSync } from "node:fs";

const take = (name: string): string | undefined => {
  const v = process.env[name];
  delete process.env[name];
  return v;
};
const num = (v: string | undefined): number | null => (v !== undefined && Number.isInteger(Number(v)) && Number(v) > 1 ? Number(v) : null);

const agent = num(take("PEERLINK_AGENT_PID"));
const win = num(take("PEERLINK_WINDOW_PID"));
const file = take("PEERLINK_KEEP_FILE") ?? null;
const ends = Number(take("PEERLINK_KEEP_ENDS") ?? 0) || 0;
const mark = take("PEERLINK_KEEP_ID") ?? null;
take("PEERLINK_KEEPER");

/** The agent (or what it used to start us). Use this and never process.ppid. */
export const agentPpid = (): number => agent ?? process.ppid;
/** Is this helper the child of a keeper? */
export const kept = (): boolean => file !== null && win !== null;
/**
 * The number of this window's peerlink for hooks, other windows and files (run/h-<n>.json, run/t-<conversation>). Behind a
 * keeper it is the keeper's: it stays the same while helpers come and go. (Only a socket or a temporary file is the helper's own.)
 */
export const windowPid = (): number => (kept() ? win! : process.pid);
/** The keeper's file for this window (keep.ts), or null. */
export const keepFile = (): string | null => (kept() ? file : null);
/** The mark of this helper's keeper (keeper-sh.ts, "its mark"), or null (no keeper, or one before 0.3.0). */
export const keepId = (): string | null => (kept() ? mark : null);
/**
 * Is the keeper of this window still the one that started this helper? A new keeper can get the same process number when
 * the old one is gone: then its files and its window are not this helper's any more, and it writes nothing there.
 */
export function keeperOwns(): boolean {
  if (!kept() || !mark) return true;
  try {
    return readFileSync(file!.replace(/\.json$/, ".id"), "utf8").trim() === mark;
  } catch {
    return false;
  }
}
/** How often the helper of this window ended without a goodbye, in the last 10 minutes. */
export const keepEnds = (): number => ends;
