// The window that a session belongs to: the coding agent's own process. A helper can end and start again in the
// same window (/reload-plugins), so the helper never counts; the agent's process does.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pidSpace, processInfo, withoutScreen } from "../../../plugin/hooks/lib.mjs";
import { WINDOWS, processes } from "../../../plugin/hooks/windows.mjs";
import { AGY_PROCESS, agyWithoutScreen } from "./antigravity.ts";
import { pidAlive } from "./fsutil.ts";

/** The window that has a session now (saved in endpoints.json). */
export interface Holder {
  pid: number;
  /** When that process started: a process id is used again, after a restart of the computer too. */
  started: string;
  /** Whose process ids these are: a container that shares ~/.peerlink has its own. */
  space: string;
  /** Only a typed command took it: peerlink is not loaded in that window yet, so a window that loads it may have it. */
  soft?: true;
}

export interface AgentWindow extends Holder {
  /** A person sees this window (not claude -p). */
  screen: boolean;
}

/** When a process started, as one text; null: no such process. */
export function startedAt(pid: number): string | null {
  try {
    // (A window that closed needs no question to Windows; the answer for one that runs stays good for a minute.)
    if (WINDOWS) return pidAlive(pid) ? (processes(60_000, pid).get(pid)?.started ?? null) : null;
    if (process.platform === "linux") {
      const s = readFileSync(`/proc/${pid}/stat`, "utf8");
      return s.slice(s.lastIndexOf(")") + 2).split(" ")[19] ?? null;
    }
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim() || null;
  } catch {
    return null;
  }
}

export const sameWindow = (a: Holder | undefined, b: Holder): boolean => a !== undefined && a.pid === b.pid && a.started === b.started && a.space === b.space;

/** Is the window that has this session still open? */
export function windowOpen(h: Holder | undefined): boolean {
  if (h === undefined || h.space !== pidSpace()) return false;
  const started = startedAt(h.pid);
  // (Windows gave no answer: a process with that number runs, so its window counts as open and keeps its session.)
  return started === h.started || (WINDOWS && started === null && pidAlive(h.pid));
}

/** One agent's window with this process id. */
export function windowOf(pid: number, screen = true): AgentWindow {
  return { pid, started: startedAt(pid) ?? "", space: pidSpace(), screen };
}

const AGENTS: Record<string, { proc: RegExp; noScreen: (args: string) => boolean }> = {
  "claude-code": { proc: /(^|\/)claude(\s|$)|\/claude\/versions\/|claude-code|@anthropic-ai\//, noScreen: (a) => withoutScreen(a, "claude") },
  opencode: { proc: /(^|\/)opencode(\s|$)/, // (A window's own server runs as "opencode serve".)
    noScreen: (a) => /opencode\s+run\b/.test(a) },
  antigravity: { proc: AGY_PROCESS, noScreen: agyWithoutScreen },
  gemini: { proc: /(^|\/)gemini(\.js)?(\s|$)|gemini-cli/, noScreen: (a) => /\s(?:-p|--prompt)(?:[\s=]|$)/.test(a) },
};

/**
 * The window that started this helper, or null when it cannot be told (session-name.ts: then the helper stands for it).
 * Codex: all its windows run in one background process, and that process does not say when a window closes.
 */
export function thisWindow(agent = process.env.PEERLINK_AGENT?.trim().toLowerCase()): AgentWindow | null {
  const kind = AGENTS[agent === "claude" ? "claude-code" : (agent ?? "")];
  if (!kind) return null;
  if (process.env.VITEST) {
    const pid = Number(process.env.PEERLINK_TEST_AGENT_PID);
    return pid > 1 ? windowOf(pid, !kind.noScreen(process.env.PEERLINK_TEST_CLAUDE_ARGS ?? "")) : null;
  }
  let pid = process.ppid;
  for (let i = 0; i < 6 && pid > 1; i++) {
    try {
      const p = processInfo(pid);
      if (kind.proc.test(p.args)) return windowOf(pid, !kind.noScreen(p.args));
      pid = p.ppid;
    } catch {
      return null;
    }
  }
  return null;
}
