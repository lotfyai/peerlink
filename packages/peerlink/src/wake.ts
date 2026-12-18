// A closed session opens by itself (WAKE): the ONLY file of peerlink that starts an agent program with a prompt.
//
// The rule that test/invariants.test.ts guards: peerlink starts an agent only here, only for a sender with a strong row
// (service-core.ts checks it before it calls this file), and the prompt is ONE fixed line of peerlink. Never text of
// another person: the message itself comes into the turn through peerlink's hook, as in a window.
//
// What each program does in a run with no window was tried with the real programs (2026-12-18, a stand-in model):
//   Claude Code 2.1.352   hooks, guard and peerlink's tools load. A step that a window would ask for is refused by Claude
//                         Code itself (--permission-prompts none), and its last line names the step.
//   Codex 0.178.0         hooks, guard and tools load. While Codex's own background program has the conversation, a second
//                         program is refused ("already has an active writer"): then the run goes through that program
//                         (--remote). A step that would ask is refused by Codex; no line names it.
//   OpenCode 2.5.1        the guard and the tools load (peerlink's launcher). A step that would ask is refused, and a line
//                         names it. But a window that opens the same conversation during a run does the run's unfinished
//                         prompt a second time, and a plain `opencode` window (no peerlink) cannot be held back: NO wake.
//   Antigravity CLI       peerlink's helper does not start in print mode, and peerlink's own tools are refused there. So
//                         the guard would be off: NO wake. Its senders hear "closed".
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { processesSoon } from "../../../plugin/hooks/windows.mjs";
import type { WakeAgent } from "./wake-store.ts";

/** The one prompt of a run. The same line that an open Antigravity window gets when something waits (antigravity.ts). */
export const WAKE_PROMPT = "peerlink: something waits for this session. peerlink's next message here says what it is.";

/** Can a closed session of this agent open by itself? `why`: one plain sentence for the person. */
export const CAN_WAKE: Record<WakeAgent, { ok: boolean; why?: string }> = {
  "claude-code": { ok: true },
  codex: { ok: true },
  // (Coordinator decision W-04: only if "the run ends first" holds for EVERY window. A plain `opencode` window has no peerlink
  // at all (OpenCode's own shared background server), so nothing can hold it back, and a real run showed that OpenCode
  // then does the run's unfinished prompt a second time.)
  opencode: { ok: false, why: "OpenCode would do the work of a run a second time when a plain opencode window opens that conversation, and peerlink cannot hold such a window back, so a closed OpenCode session stays closed." },
  antigravity: { ok: false, why: "Antigravity CLI does not load peerlink's guard in a run with no window, so a closed Antigravity session stays closed." },
};

export const canWake = (agent: string | null | undefined): agent is WakeAgent => Boolean(agent && (CAN_WAKE as Record<string, { ok: boolean } | undefined>)[agent]?.ok);

/**
 * Switches that give an agent more than the person's own setting of that conversation, or that turn peerlink's hooks off.
 * peerlink never passes one of them.
 */
export const STRONGER_SWITCH =
  /^(?:--ask-for-approval|-a|-s|--permission-mode|--allowedTools|--allowed-tools|--disallowedTools|--dangerously-skip-permissions|--allow-dangerously-skip-permissions|--bare|--sandbox|--full-auto|--dangerously-bypass-approvals-and-sandbox|--dangerously-bypass-hook-trust|--trust|--ignore-rules|--ignore-user-config|-c|--config|--auto|--mode|--settings|--agent|--model|-m|--fork-session|--fork)(?:=|$)/;

export interface WakeCommand {
  file: string;
  args: string[];
}

export interface CommandFacts {
  /** The agent's program (a full path where the helper knew one). */
  bin: string;
  /** Codex: its own background program has this conversation open now (a helper of it lives). */
  codexHasIt?: boolean;
  /**
   * Codex: the person trusted this folder in Codex's own settings (projects."<folder>".trust_level = "trusted"). Codex's
   * plain `exec` refuses a folder that is no git repository even then, unless it is told to skip that check; a window does
   * not ask. So the run skips it only where the person's own setting trusts the folder (codexTrusts).
   */
  codexTrusted?: boolean;
  /** OpenCode: peerlink's own launcher (it adds peerlink's plugin for that run only), as program and first arguments. */
  launcher?: string[];
}

/** The command of a run with no window, in the same conversation. It throws for an agent that cannot be woken. */
export function wakeCommand(agent: WakeAgent, conv: string, f: CommandFacts): WakeCommand {
  if (!canWake(agent)) throw new Error((CAN_WAKE as Record<string, { why?: string } | undefined>)[agent]?.why ?? "this agent cannot be woken");
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(conv)) throw new Error("not a conversation id");
  let c: WakeCommand;
  switch (agent) {
    case "claude-code":
      // "none": nobody answers a permission question, so what a window would ask is refused; the conversation's own
      // permission mode and the person's rules decide everything else. (--verbose: stream-json needs it in print mode.)
      c = { file: f.bin, args: ["-p", "--resume", conv, WAKE_PROMPT, "--output-format", "stream-json", "--verbose", "--permission-prompts", "none"] };
      break;
    case "codex":
      // (The session's own folder, roots and sandbox are used again. exec asks nobody: a request for approval is refused.)
      c = { file: f.bin, args: ["exec", "resume", conv, WAKE_PROMPT, "--json", ...(f.codexHasIt ? ["--remote", "unix://"] : f.codexTrusted ? ["--skip-git-repo-check"] : [])] };
      break;
    case "opencode": {
      const [file, ...first] = f.launcher?.length ? f.launcher : [f.bin, "--standalone"];
      c = { file: file!, args: [...first, "run", "--session", conv, "--format", "json", WAKE_PROMPT] };
      break;
    }
    default:
      throw new Error("this agent cannot be woken");
  }
  const bad = c.args.find((a) => STRONGER_SWITCH.test(a));
  if (bad) throw new Error(`peerlink never starts an agent with ${bad}`);
  return c;
}

/** What peerlink reads from a run's own output: that it lives, and a step that needed the person's yes. */
export interface RunSigns {
  /** The last time the run wrote something. */
  lastOutput: number;
  /** Steps that the agent refused because a window would have asked (the agent's own words for the step, cleaned). */
  steps: string[];
  /** A step was refused, and the agent did not name it. */
  unnamed: boolean;
  /** The agent's own last line said that the turn ended. */
  ended: boolean;
  rest: { out: string; err: string };
  /** The end of what the run wrote, in this process's memory only: to choose the fixed words when it did not start. */
  tail: string;
}

export const newSigns = (now = Date.now()): RunSigns => ({ lastOutput: now, steps: [], unnamed: false, ended: false, rest: { out: "", err: "" }, tail: "" });

/** A step for the sender: one line, no control signs, no backtick, short. */
export function cleanStep(x: unknown): string {
  return String(x ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩`]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function addStep(s: RunSigns, step: string): void {
  const c = cleanStep(step);
  if (!c) s.unnamed = true;
  else if (!s.steps.includes(c) && s.steps.length < 5) s.steps.push(c);
}

/** Read a piece of the run's output (any piece counts as progress). */
export function readOutput(agent: WakeAgent, stream: "out" | "err", chunk: string, s: RunSigns, now = Date.now()): void {
  if (!chunk) return;
  s.lastOutput = now;
  s.tail = (s.tail + chunk).slice(-4000);
  const text = s.rest[stream] + chunk;
  const lines = text.split("\n");
  s.rest[stream] = (lines.pop() ?? "").slice(-200_000);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (agent === "claude-code" && stream === "out") {
      // The last line of a run: {"type":"result", ..., "permission_denials":[{"tool_name","tool_input"}]}.
      if (!line.startsWith("{") || !line.includes('"type":"result"')) continue;
      try {
        const r = JSON.parse(line) as { type?: string; permission_denials?: Array<{ tool_name?: unknown; tool_input?: Record<string, unknown> }> };
        if (r.type !== "result") continue;
        s.ended = true;
        for (const d of Array.isArray(r.permission_denials) ? r.permission_denials : []) {
          const i = d.tool_input ?? {};
          addStep(s, typeof i.command === "string" ? i.command : typeof i.file_path === "string" ? `${String(d.tool_name ?? "change")} ${i.file_path}` : String(d.tool_name ?? ""));
        }
      } catch {
        /* not a whole line of JSON: no sign */
      }
    } else if (agent === "opencode" && stream === "err") {
      // "! permission requested: shell (curl https://example.com); auto-rejecting"
      const m = /permission requested: ([A-Za-z0-9_.-]{1,60})(?: \((.*)\))?; auto-rejecting/.exec(line.replace(/\u001b\[[0-9;]*m/g, ""));
      if (m) addStep(s, m[2] || m[1]!);
    } else if (agent === "codex" && stream === "out") {
      // Codex names no step. Only its own event that a request was refused counts, never a guess from a failed command.
      if (line.includes('"turn.completed"') || line.includes('"turn.failed"')) s.ended = true;
      if (/"type":"(?:[a-z_.]*approval[a-z_.]*)"/.test(line) && /reject|denied|declined/i.test(line)) s.unnamed = true;
    }
  }
}

/** Why a run did not start or ended with an error, in fixed words (never the agent's own error text: it can name paths). */
export function failWords(agent: WakeAgent, code: number | null, err: string, spawnError?: NodeJS.ErrnoException | null): string {
  const name = { "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode", antigravity: "Antigravity CLI" }[agent];
  if (spawnError) return spawnError.code === "ENOENT" ? `${name} is not on that computer any more` : `${name} did not start`;
  const e = err.slice(-4000);
  // (Codex's plain run in a folder that is no git repository and that the person did not trust in Codex: a fixed code word;
  // the sender's side says it with the owner's name, wake-helper.ts wakeDropWords.)
  if (agent === "codex" && /Not inside a trusted directory|--skip-git-repo-check/i.test(e)) return CODEX_UNTRUSTED;
  if (/No conversation found|no rollout found|session .{0,80}not found|thread .{0,80}not found|conversation .{0,80}not found|NotFoundError/i.test(e)) return "the conversation is gone";
  if (/already has an active writer|open in another/i.test(e)) return `${name} has this conversation open in another program`;
  if (/not logged in|\/login|log ?in again|invalid api key|authentication|unauthorized|\b401\b|credit balance|usage limit|rate limit/i.test(e)) return `${name} is not logged in, or its plan has no room now`;
  if (code === 127) return `${name} is not on that computer any more`;
  return `${name} ended with an error`;
}

export interface RunHandle {
  pid: number | null;
  /** End the run now, with every program that it started. */
  kill(): void;
}

/**
 * Start the run. The program gets no input (nobody can answer), its own process group (so `kill` ends all of it), and never
 * a shell with the prompt in it. `loginShell`: start it through the person's login shell (macOS and Linux), so that it has
 * the same PATH and settings as a terminal; the command and the prompt are arguments of that shell, never its text.
 */
export function startRun(
  c: WakeCommand,
  o: { cwd: string; env: NodeJS.ProcessEnv; loginShell?: string | null; onOut: (stream: "out" | "err", chunk: string) => void; onExit: (code: number | null, error: NodeJS.ErrnoException | null) => void },
): RunHandle {
  if (c.args.filter((a) => a === WAKE_PROMPT).length !== 1) throw new Error("a run has exactly one prompt: peerlink's fixed line");
  const win = process.platform === "win32";
  const viaShell = !win && o.loginShell ? o.loginShell : null;
  let child: ChildProcess;
  try {
    child = viaShell
      ? spawn(viaShell, ["-l", "-c", 'exec "$0" "$@"', c.file, ...c.args], { cwd: o.cwd, env: o.env, stdio: ["ignore", "pipe", "pipe"], detached: true })
      : spawn(c.file, c.args, { cwd: o.cwd, env: o.env, stdio: ["ignore", "pipe", "pipe"], detached: !win, windowsHide: true });
  } catch (e) {
    queueMicrotask(() => o.onExit(null, e as NodeJS.ErrnoException));
    return { pid: null, kill: () => {} };
  }
  let over = false;
  const end = (code: number | null, error: NodeJS.ErrnoException | null): void => {
    if (over) return;
    over = true;
    o.onExit(code, error);
  };
  child.stdout?.setEncoding("utf8").on("data", (d: string) => o.onOut("out", d));
  child.stderr?.setEncoding("utf8").on("data", (d: string) => o.onOut("err", d));
  child.on("error", (e) => end(null, e as NodeJS.ErrnoException));
  child.on("close", (code) => end(code, null));
  const pid = child.pid ?? null;
  return {
    pid,
    kill: () => {
      if (!pid || over) return;
      try {
        if (win) spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
        else process.kill(-pid, "SIGTERM");
      } catch {
        /* gone */
      }
      // A program that does not end by itself.
      setTimeout(() => {
        if (over) return;
        try {
          if (!win) process.kill(-pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          /* gone */
        }
      }, 5000).unref();
    },
  };
}

/**
 * The processes below `root` now: the agent of a run and everything that it started. A command of the agent that still runs
 * (a long build or test) is one of them, so a quiet run that waits for its own command is not "stuck" (service-core.ts).
 */
export async function processesBelow(root: number): Promise<Set<number>> {
  const table = new Map<number, number>();
  if (process.platform === "win32") {
    for (const [pid, p] of (await processesSoon()) as Map<number, { ppid: number }>) table.set(pid, p.ppid);
  } else {
    const out = await new Promise<string>((resolve, reject) => execFile("ps", ["-A", "-o", "pid=,ppid="], { timeout: 4000, maxBuffer: 8 << 20 }, (e, o) => (e ? reject(e) : resolve(o))));
    for (const l of out.split("\n")) {
      const [pid, ppid] = l.trim().split(/\s+/).map(Number);
      if (Number.isInteger(pid) && Number.isInteger(ppid)) table.set(pid!, ppid!);
    }
  }
  const kids = new Map<number, number[]>();
  for (const [pid, ppid] of table) kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
  const below = new Set<number>();
  for (const todo = [root]; todo.length && below.size < 2000; ) for (const k of kids.get(todo.pop()!) ?? []) if (!below.has(k)) below.add(k), todo.push(k);
  return below;
}

/** The fixed word for "Codex refused a folder that is no git repository and that the person did not trust". */
export const CODEX_UNTRUSTED = "codex-untrusted-folder";

/** Is this folder in a git repository (a `.git` here or in a parent folder)? Codex's plain run needs one, or the skip. */
export function insideGitRepo(dir: string): boolean {
  let d = path.resolve(dir);
  for (let i = 0; i < 64; i++) {
    if (existsSync(path.join(d, ".git"))) return true;
    const up = path.dirname(d);
    if (up === d) return false;
    d = up;
  }
  return false;
}

/**
 * Codex's plain run (`codex exec resume`, with no window) gets `--skip-git-repo-check` only for a folder that is no git
 * repository AND that the person's own Codex settings mark as trusted, exactly that folder (its path or its real path; a
 * trusted parent folder does not count). It repeats a trust that the person gave in Codex itself, and it changes neither
 * the sandbox nor the approval mode (no such switch ever goes with it: STRONGER_SWITCH).
 */
export const codexSkipsGitCheck = (codexHome: string, dir: string): boolean => !insideGitRepo(dir) && codexTrusts(codexHome, dir);

/**
 * Codex: does the person's own Codex settings file trust this folder? (`[projects."<folder>"]` with `trust_level =
 * "trusted"`, as Codex writes it when the person trusts a folder in its window.) Read only; any doubt is "no".
 */
export function codexTrusts(codexHome: string, dir: string): boolean {
  let toml = "";
  try {
    toml = readFileSync(path.join(codexHome, "config.toml"), "utf8");
  } catch {
    return false;
  }
  const want = new Set([path.resolve(dir)]);
  try {
    want.add(realpathSync(dir));
  } catch {
    /* gone: the run will say so */
  }
  let inside = false;
  for (const raw of toml.split("\n")) {
    const line = raw.trim();
    const head = /^\[projects\.(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\]$/.exec(line);
    if (head) {
      const key = head[1] !== undefined ? (JSON.parse(`"${head[1]}"`) as string) : head[2]!;
      inside = want.has(path.resolve(key));
      continue;
    }
    if (line.startsWith("[")) inside = false;
    else if (inside && /^trust_level\s*=\s*"trusted"\s*$/.test(line)) return true;
  }
  return false;
}
