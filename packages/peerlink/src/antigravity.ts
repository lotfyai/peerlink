// Antigravity CLI (agy): what its hooks, the sleeping server and the helper share.
//
// Setup puts one plugin in Antigravity's own folder (~/.gemini/config/plugins/peerlink), so each new agy window has
// peerlink's commands in its "/" list, its hooks, and a small server that sleeps (antigravity-sleep.ts). The first typed
// peerlink command in a window wakes that server: the same process becomes the helper. So does the first prompt in a
// conversation that the person shared before and opened again. Nobody can reach a window before.
//
// How a message gets in: it waits in the helper. The helper sends one fixed line to the window with Antigravity's own
// "agentapi send-message", which starts a turn. The line has no word of another person, because Antigravity gives it to
// the model as a system message. Then peerlink's hook, which runs before the model, turns the guard on, shows the message
// to the person, and gives it to the model as another person's text (antigravity-hook.ts).
import { agentPpid, windowPid } from "./parent.ts";
import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { processInfo } from "../../../plugin/hooks/lib.mjs";
import { homeFile } from "./fsutil.ts";

/**
 * agy as the program of a command line: "agy -c", "/usr/local/bin/agy", "\"C:/Program Files/agy/agy.exe\" -c". Never as an
 * argument ("node test.mjs /bin/agy"), and not the folder ".gemini/antigravity-cli/".
 */
export const AGY_PROCESS = /^\s*(?:"(?:[^"]*[\\/])?agy(?:\.exe)?"|(?:\S*[\\/])?agy(?:\.exe)?)(?=\s|$)/i;

/** Does this command line run agy with no window that a person types in (agy -p, agy acp, the web window of agy --hub)? */
export function agyWithoutScreen(args: string): boolean {
  const at = AGY_PROCESS.exec(args);
  const words = (at ? args.slice(at.index + at[0].length) : args).trim().split(/\s+/).filter(Boolean);
  if (words[0] && !words[0].startsWith("-")) return true; // a subcommand: acp, remote-control, mcp, plugin
  // `ps` joins the words, so a prompt such as "use the -p flag" looks like options: only a flag in an option's place counts.
  for (let i = 0; i < words.length && (words[i]!.startsWith("-") || words[i - 1]?.startsWith("-")); i++)
    if (/^--?(?:p|print|prompt|hub|remote-agent)(?:=|$)/.test(words[i]!)) return true;
  return false;
}

/** The agy process above this one (a hook, or the server that agy started), with its command line. */
export function agyAbove(from = agentPpid(), info: (pid: number) => { ppid: number; args: string } = processInfo): { pid: number; args: string } | null {
  if (process.env.VITEST && info === processInfo) {
    const pid = Number(process.env.PEERLINK_TEST_AGENT_PID);
    return pid > 1 ? { pid, args: process.env.PEERLINK_TEST_AGY_ARGS ?? "agy" } : null;
  }
  try {
    for (let i = 0, pid = from; i < 6 && pid > 1; i++) {
      const p = info(pid);
      if (AGY_PROCESS.test(p.args)) return { pid, args: p.args };
      pid = p.ppid;
    }
  } catch {
    /* it ended, or nothing lists the processes */
  }
  return null;
}

// ------------------------------------------------------------------ the conversation file

interface Step {
  step_index?: unknown;
  source?: unknown;
  type?: unknown;
  status?: unknown;
  content?: unknown;
}

/** The last steps of a conversation (transcript.jsonl), oldest first; null when it cannot be read. */
export function lastSteps(file: unknown, max = 40): Step[] | null {
  if (typeof file !== "string" || !path.isAbsolute(file)) return null;
  try {
    const out: Step[] = [];
    const lines = readFileSync(file, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0 && out.length < max; i--) if (lines[i]!.trim()) out.unshift(JSON.parse(lines[i]!) as Step);
    return out;
  } catch {
    return null;
  }
}

/**
 * Did the person type the prompt of this turn? Antigravity's hooks name only the LAST prompt ("lastUserInput"), also in a
 * turn that a message or a finished background command started. The conversation says what started this one: a prompt that
 * came after the last thing that the model, a tool or a hook wrote. Not sure: no.
 */
export function typedTurn(steps: Step[] | null): boolean {
  for (const s of [...(steps ?? [])].reverse()) {
    if (s.type === "USER_INPUT") return s.source === "USER_EXPLICIT";
    // (A waiting line of peerlink can stand after the prompt. Nothing else may.)
    if (s.type !== "SYSTEM_MESSAGE") return false;
  }
  return false;
}

/** Did the person stop the turn with Esc? (No hook tells it: the last step of the conversation is "canceled".) */
export const stoppedTurn = (dataDir: string, conversation: string): boolean =>
  (lastSteps(path.join(dataDir, "brain", conversation, ".system_generated", "logs", "transcript.jsonl"), 1) ?? [])[0]?.status === "CANCELED";

/** The model's last answer in this conversation. */
export function lastAnswer(steps: Step[] | null): string {
  const s = [...(steps ?? [])].reverse().find((x) => x.type === "PLANNER_RESPONSE" && typeof x.content === "string" && x.content !== "");
  return typeof s?.content === "string" ? s.content.slice(0, 100_000) : "";
}

/** ~/.gemini/antigravity-cli, from the path of a conversation in it; null: another Antigravity program (the app, an editor). */
export function cliDataDir(transcript: unknown): string | null {
  if (typeof transcript !== "string") return null;
  const m = /^(.*[\\/]antigravity-cli)[\\/]brain[\\/]/.exec(transcript);
  return m && path.isAbsolute(m[1]!) ? m[1]! : null;
}

// ------------------------------------------------------------------ waking the window

/** The line that starts a turn. Never a word of another person: the model reads it as a system message. */
export const WAKE_LINE = "peerlink: something waits for this session. peerlink's next message here says what it is.";

/** The local server of this agy process (agy writes the file itself, for this user only). */
export function agyServer(dataDir: string, pid: number): { address: string; token: string } | null {
  const dir = path.join(dataDir, "daemon");
  try {
    for (const f of readdirSync(dir)) {
      if (!/^cli_\d+\.json$/.test(f)) continue;
      try {
        const d = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as { pid?: unknown; httpPort?: unknown; csrfToken?: unknown };
        if (d.pid === pid && Number.isInteger(d.httpPort) && Number(d.httpPort) > 0 && typeof d.csrfToken === "string") return { address: `127.0.0.1:${Number(d.httpPort)}`, token: d.csrfToken };
      } catch {
        /* being written */
      }
    }
  } catch {
    /* no such folder */
  }
  return null;
}

// ------------------------------------------------------------------ names and files

/** Antigravity's folder for plugins and skills. (PEERLINK_AGY_CONFIG: tests.) */
export const agyConfigDir = (): string => process.env.PEERLINK_AGY_CONFIG || path.join(os.homedir(), ".gemini", "config");

/** The file of one window whose helper is awake: hook.sh starts Node.js only when it, or a guarded turn, is there. */
export const awakeFile = (agyPid: number): string => path.join(homeFile("run"), `agy-${agyPid}`);
/** The file of a sleeping server: {pid, agy, app}, on Windows also its pipe. */
export const sleepFile = (pid: number): string => path.join(homeFile("run"), `agysleep-${pid}.json`);

/** The sleeping server of this agy window, or null. `sock`: only on Windows; the shell loop takes a signal. */
export function sleeperOf(agyPid: number): { pid: number; sock: string | null } | null {
  try {
    for (const f of readdirSync(homeFile("run"))) {
      if (!/^agysleep-\d+\.json$/.test(f)) continue;
      try {
        const s = JSON.parse(readFileSync(path.join(homeFile("run"), f), "utf8")) as { pid?: unknown; agy?: unknown; sock?: unknown };
        if (s.agy !== agyPid || !Number.isInteger(s.pid)) continue;
        process.kill(s.pid as number, 0);
        return { pid: s.pid as number, sock: typeof s.sock === "string" ? s.sock : null };
      } catch {
        /* gone */
      }
    }
  } catch {
    /* no run folder yet */
  }
  return null;
}

/**
 * Can somebody reach this conversation, because the person opened its session before (a share, a chat link, a webhook)?
 * Then its window wakes at the first prompt. Each other conversation stays asleep.
 */
export function openedBefore(conversation: string): boolean {
  const read = (f: string): Record<string, unknown> => {
    try {
      return (JSON.parse(readFileSync(homeFile(f), "utf8")) as Record<string, unknown> | null) ?? {};
    } catch {
      return {};
    }
  };
  const all = Object.entries((read("endpoints.json").byDir ?? {}) as Record<string, { id?: string; shares?: unknown[]; convs?: unknown[] }>);
  const e = all.find(([key, x]) => key.includes("#antigravity") && Array.isArray(x.convs) && x.convs.includes(conversation))?.[1];
  if (!e?.id) return false;
  if (e.shares?.length || Object.hasOwn((read("mcp.json").doors ?? {}) as object, e.id)) return true;
  return Object.values((read("hooks.json").hooks ?? {}) as Record<string, { session?: unknown }>).some((h) => h?.session === e.id);
}

/** "/peerlink:message sara: hi", "/peerlink message sara: hi": one spelling for lib.mjs typedCommand. */
export const plainSlash = (text: string): string => text.trim().replace(/^\/peerlink:(?:peerlink(?=[\s:]|$))?/i, (m) => (/:peerlink$/i.test(m) ? "/peerlink" : "/peerlink-"));

/** What a sleeping server hands to the helper that it becomes. */
export interface AgyWake {
  /** What agy said already: its "initialize" line. */
  hello: string;
  agyPid: number;
  conversation: string | null;
  dataDir: string | null;
  /** The person opened a conversation again that somebody can reach; no command woke it. */
  again: boolean;
}
/** What the hook says to a sleeping server. */
export interface WakeCall {
  cwd: string;
  conversation: string | null;
  data_dir: string | null;
  again?: boolean;
}
/** The shell loop (macOS, Linux) sets it for the helper that it becomes. */
export const AGY_SLEPT = "PEERLINK_AGY_SLEPT";
/** The files between the hook, the loop and the helper: w-: the hook's call; i-: agy's hello. (bridge.ts deletes old ones.) */
export const callFile = (pid: number): string => path.join(homeFile("run"), `w-${pid}`);
const helloFile = (pid: number): string => path.join(homeFile("run"), `i-${pid}`);

let woken: AgyWake | null | undefined;
/** Windows: the sleeping Node.js process becomes the helper itself (antigravity-sleep.ts, another bundle: so a global). */
const KEY = Symbol.for("peerlink.agy.wake");
export const giveWake = (w: AgyWake): void => void ((globalThis as Record<symbol, unknown>)[KEY] = w);

/** How this helper woke; null: it never slept in an agy window. Also goes to the folder of the window, the first time. */
export function agyWake(): AgyWake | null {
  if (woken !== undefined) return woken;
  woken = ((globalThis as Record<symbol, unknown>)[KEY] as AgyWake | undefined) ?? null;
  if (woken || process.env[AGY_SLEPT] !== "1") return woken;
  const take = (f: string): string => {
    const t = readFileSync(f, "utf8");
    unlinkSync(f);
    return t;
  };
  try {
    const hello = take(helloFile(windowPid())).trim();
    const c = JSON.parse(take(callFile(windowPid()))) as WakeCall;
    const agy = agyAbove();
    if (!agy || !hello) return woken;
    process.chdir(c.cwd);
    woken = { hello, agyPid: agy.pid, conversation: c.conversation, dataDir: c.data_dir, again: c.again === true };
  } catch {
    /* not complete: an ordinary start */
  }
  return woken;
}

export const fileThere = (f: string): boolean => existsSync(f);
