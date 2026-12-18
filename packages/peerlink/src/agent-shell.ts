// A peerlink command in a coding agent's shell: the agent's own shell tool, or a line that a person starts with "!".
// The helper of that session runs it there, with the same rules as the peerlink tool: it knows the session, the turn,
// and what the person typed. The shell itself proves nothing, so a question still needs the person's yes.
import { agentPpid } from "./parent.ts";
import { TEST_BUILD } from "./test-build.ts";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, promises as fs, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { codexFit, pidSpace, processInfo } from "../../../plugin/hooks/lib.mjs";
import { CODEX_ON_WINDOWS, WINDOWS, processes } from "../../../plugin/hooks/windows.mjs";
import { AGY_PROCESS } from "./antigravity.ts";
import { askHelper, runDir, type Registry } from "./bridge.ts";

export type ShellAgent = "claude" | "codex" | "opencode" | "antigravity";

const SHELL = /^-?(?:\S*\/)?(?:(?:ba|z|da|k|fi|pw|power)?(?:sh|shell)|cmd)(\s|$)/i;
const AGENTS: Array<[ShellAgent, RegExp]> = [
  ["claude", /(^|\/)claude(\s|$)|\/claude\/versions\/|[\/@]claude-code[\/@]|@anthropic-ai\//],
  ["codex", /(^|\/)codex(\.js)?(\s|$)/],
  ["opencode", /(^|\/)opencode(\s|$)|opencode-ai\//],
  ["antigravity", AGY_PROCESS],
];

/** The agent whose shell runs this process (the nearest one above it); null: a person's own terminal, or a script. */
export function agentAbove(info: (pid: number) => { ppid: number; args: string } = processInfo, from = agentPpid()): { agent: ShellAgent; pid: number } | null {
  if (TEST_BUILD && info === processInfo) {
    // The tests can run inside an agent themselves: there only what a test says counts.
    const t = /^(claude|codex|opencode|antigravity):(\d+)$/.exec(process.env.PEERLINK_TEST_SHELL ?? "");
    return t ? { agent: t[1] as ShellAgent, pid: Number(t[2]) } : null;
  }
  try {
    for (let i = 0, at = from; i < 16 && at > 1; i++) {
      const p = info(at);
      const hit = SHELL.test(p.args) ? undefined : AGENTS.find(([, re]) => re.test(p.args));
      if (hit) return { agent: hit[0], pid: WINDOWS && hit[0] === "codex" ? CODEX_ON_WINDOWS : at };
      at = p.ppid;
    }
  } catch {
    /* the process is gone, or nothing lists the processes */
  }
  return null;
}

/** One process: its parent, its terminal ("" none; macOS and Linux), when it started (any clock of this computer), its command line. */
export interface Proc {
  ppid: number;
  tty: string;
  start: number;
  args: string;
}

/** Programs that take the orphans of others: an orphan's terminal is held by nothing that tells who made it. */
const REAPER = /^(?:\S*\/)?(?:launchd|init|systemd|tini|dumb-init|s6-svscan|runit|wininit|services|smss|svchost)(?:\s|$)/i;
/** Windows: programs that run inside a console window (a shell, a script program), never the one that holds the window. */
const WIN_CLIENT = /^(?:\S*\/)?(?:cmd|powershell|pwsh|bash|sh|zsh|fish|dash|ksh|nu|wsl|node|nodejs|bun|deno|python[\d.]*|py|perl|ruby|php|winpty(?:-agent)?|script|expect|unbuffer|conhost|openconsole|peerlink|peer)(?:\s|$)/i;

/**
 * Whose terminal is this? "person": no coding agent is above this process, and the program that holds the terminal (the
 * first process above with another terminal: a terminal app, tmux or screen, sshd, or a program that made a
 * pseudo-terminal; on Windows the first process above that is not a shell or a script program) started before every
 * coding agent that runs now. An agent cannot have started a program that is older than the agent itself.
 * "agent": an agent is above (its shell, also when the agent made the terminal). "made": the holder started after an
 * agent did, so a program of that agent can have made it (python's pty, script, a new tmux server, a terminal app that
 * an agent opened). "unknown": a parent is gone, or nothing holds the terminal: fail closed.
 * What this cannot see: keys or a new window that a program gives to a terminal program that ran before the agent (tmux
 * send-keys, tmux new-window, AppleScript into Terminal): docs/SECURITY.md.
 */
export function terminalHolder(procs: ReadonlyMap<number, Proc>, me: number, windows = WINDOWS): { is: "person" } | { is: "agent" | "unknown"; agent?: ShellAgent } | { is: "made"; agent: ShellAgent } {
  const self = procs.get(me);
  if (!self) return { is: "unknown" };
  const agentOf = (p: Proc): ShellAgent | undefined => (SHELL.test(p.args) ? undefined : AGENTS.find(([, re]) => re.test(p.args))?.[0]);
  let holder: Proc | null = null;
  for (let i = 0, at = self.ppid; i < 64; i++) {
    const p = at > 0 ? procs.get(at) : undefined;
    // A parent that is gone before anything holds the terminal: an orphan of a program that ended. (Above the holder a
    // gone parent is normal on Windows: explorer's parent ends at the sign-in.)
    if (!p) {
      if (!holder) return { is: "unknown" };
      break;
    }
    const a = agentOf(p);
    if (a) return { is: "agent", agent: a };
    if (!holder && (windows ? !WIN_CLIENT.test(p.args) : p.tty !== self.tty)) holder = p;
    if (at <= 1) break;
    at = p.ppid;
  }
  // The first process of the system, or one that takes the orphans of others (systemd --user): it holds no terminal.
  // There the program that made this terminal has ended, and nothing tells who it was.
  if (!holder || holder === procs.get(1) || REAPER.test(holder.args)) return { is: "unknown" };
  // An agent that started before the holder (the nearest one) could have made it.
  let maker: { agent: ShellAgent; start: number } | null = null;
  for (const p of procs.values()) {
    const a = agentOf(p);
    if (a && p.start <= holder.start && (!maker || p.start > maker.start)) maker = { agent: a, start: p.start };
  }
  return maker ? { is: "made", agent: maker.agent } : { is: "person" };
}

/** "[[dd-]hh:]mm:ss" of ps: seconds. */
const seconds = (etime: string): number => {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  return m ? Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]) : NaN;
};

/** Every process of this computer that this user can see (pid -> Proc). Throws when nothing lists them. */
export function snapshot(): Map<number, Proc> {
  const out = new Map<number, Proc>();
  if (WINDOWS) {
    for (const [pid, p] of processes(3000) as Map<number, { ppid: number; started: string; args: string }>) out.set(pid, { ppid: p.ppid, tty: "", start: p.started ? Number(BigInt(p.started) / 10_000n) : Infinity, args: p.args });
    return out;
  }
  if (process.platform === "linux" && existsSync("/proc/self/stat")) {
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const s = readFileSync(`/proc/${d}/stat`, "utf8");
        const f = s.slice(s.lastIndexOf(")") + 2).split(" ");
        // (Fields after the name: state, ppid, pgrp, session, tty_nr, ..., starttime as the 20th; ticks since the start.)
        out.set(Number(d), { ppid: Number(f[1]), tty: f[4] === "0" ? "" : f[4]!, start: Number(f[19]), args: readFileSync(`/proc/${d}/cmdline`, "utf8").replace(/\0+$/, "").replace(/\0/g, " ") });
      } catch {
        /* it ended */
      }
    }
    return out;
  }
  const now = Date.now();
  for (const line of execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,tty=,etime=,args="], { encoding: "utf8", timeout: 3000, maxBuffer: 16 << 20 }).split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m) out.set(Number(m[1]), { ppid: Number(m[2]), tty: m[3] === "??" || m[3] === "?" ? "" : m[3]!, start: now - seconds(m[4]!) * 1000, args: m[5]!.trim() });
  }
  return out;
}

/**
 * A command that needs a person, run with no agent around it: is this the person's own terminal? A terminal on both
 * streams, and a holder that no agent can have made (terminalHolder). Fail closed when the processes cannot be read.
 */
export function personTerminal(): { is: "person" | "none" | "unknown" } | { is: "made"; agent: string } {
  const tty = (process.stdin.isTTY && process.stdout.isTTY) || (TEST_BUILD && process.env.PEERLINK_TEST_TTY === "1");
  if (!tty) return { is: "none" };
  if (TEST_BUILD) {
    // The tests run inside an agent themselves: there only what a test says counts.
    const t = process.env.PEERLINK_TEST_TERMINAL ?? "";
    return t === "made" ? { is: "made", agent: NAMES.claude } : t === "unknown" ? { is: "unknown" } : { is: "person" };
  }
  try {
    const r = terminalHolder(snapshot(), process.pid);
    // ("agent": agentAbove did not see it within its 16 steps; the shell of an agent is never the person.)
    return r.is === "person" ? r : r.is === "made" ? { is: "made", agent: NAMES[r.agent] } : { is: "unknown" };
  } catch {
    return { is: "unknown" };
  }
}

/**
 * Windows: a program between this shell and the agent can be gone already (Git Bash starts programs in steps), and then
 * the parents do not reach the agent. Claude Code names its session to its shells, and the helper knows that name.
 */
async function namedSession(): Promise<{ agent: ShellAgent; pid: number } | null> {
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  if (!WINDOWS || process.env.CLAUDECODE !== "1" || !id) return null;
  for (const f of await fs.readdir(runDir()).catch(() => [] as string[])) {
    if (!/^h-\d+\.json$/.test(f)) continue;
    const r = await fs.readFile(path.join(runDir(), f), "utf8").then((t) => JSON.parse(t) as Registry, () => null);
    if (r?.claude_session_id === id && r.agent_pid && runs(r.agent_pid)) return { agent: "claude", pid: r.agent_pid };
  }
  return null;
}

const runs = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The helper of the session that this shell belongs to. "several": two Codex windows fit, and peerlink never guesses. */
export async function helperAbove(a: { agent: ShellAgent; pid: number }, cwd = process.cwd()): Promise<Registry | "several" | null> {
  const mine: Registry[] = [];
  for (const f of await fs.readdir(runDir()).catch(() => [] as string[])) {
    if (!/^h-\d+\.json$/.test(f)) continue;
    const r = await fs.readFile(path.join(runDir(), f), "utf8").then((t) => JSON.parse(t) as Registry, () => null);
    if (!r || !Array.isArray(r.ancestors) || !r.ancestors.includes(a.pid) || (r.space !== undefined && r.space !== pidSpace()) || !runs(r.pid)) continue;
    // An agent that was started inside this one has a helper with both among its parents.
    if (r.agent_pid !== undefined && r.agent_pid !== a.pid) continue;
    mine.push(r);
  }
  if (!mine.length) return null;
  if (a.agent !== "codex") {
    const near = Math.min(...mine.map((r) => r.ancestors.indexOf(a.pid)));
    return mine.filter((r) => r.ancestors.indexOf(a.pid) === near).sort((x, y) => (y.started_at ?? 0) - (x.started_at ?? 0))[0]!;
  }
  // All Codex windows share one process: the conversation and the folder tell them apart.
  const thread = /^[A-Za-z0-9_-]{1,100}$/.test(process.env.CODEX_THREAD_ID ?? "") ? process.env.CODEX_THREAD_ID! : null;
  const fit = (r: Registry): number => (thread ? codexFit(r, thread, cwd) : codexFit({ cwd: r.cwd }, null, cwd));
  const best = Math.max(...mine.map(fit));
  const hits = best > 0 ? mine.filter((r) => fit(r) === best) : [];
  if (!hits.length) return null;
  return new Set(hits.map((r) => r.session)).size > 1 || (best < 3 && hits.length > 1) ? "several" : hits[0]!;
}

const NAMES: Record<ShellAgent, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", antigravity: "Antigravity CLI" };

/**
 * Run `words` (after the word peerlink) in the session around this shell. null: no agent is around it, or a command that
 * only reads runs as in any terminal (`reads`). ok: it was done, or asks the person.
 */
export async function runInSession(words: string, reads: boolean): Promise<{ say: string; ok: boolean } | null> {
  const a = agentAbove() ?? (await namedSession());
  if (!a) return null;
  const here = `peerlink ${words.split("\n")[0]!.slice(0, 120)}`;
  const h = await helperAbove(a);
  if (h === "several") return { ok: false, say: `Nothing was done: more than one Codex window is open in this folder, and peerlink cannot see which one ran this.\nIn the chat box of the window that you mean, type: ${here}` };
  if (!h) {
    if (reads) return null;
    if (a.agent === "opencode") return { ok: false, say: `Nothing was done: peerlink is not on in this ${NAMES[a.agent]} session.\nIn a terminal, in this project folder, run: peerlink ${a.agent}` };
    // Asleep: only a line that the person types in the chat box wakes it.
    if (a.agent === "antigravity") return { ok: false, say: `Nothing was done: peerlink is not on in this window yet.\nIn the chat box, type: ${here}` };
    const { turnOnHere } = await import("./anywhere.ts");
    return { ok: false, say: `Nothing was done yet. ${await turnOnHere(words, a.agent === "codex")}` };
  }
  let msg: Record<string, unknown> = { event: "ShellCommand", args: words };
  if (Buffer.byteLength(words, "utf8") > 256 * 1024) {
    const name = `in-${randomBytes(16).toString("hex")}.txt`;
    await fs.writeFile(path.join(runDir(), name), words, { mode: 0o600, flag: "wx" });
    msg = { event: "ShellCommand", args_file: name };
  }
  const r = await askHelper(h.sock, msg, 100_000);
  if (typeof r?.say === "string") return { say: r.say, ok: r.ok === true };
  // Codex can keep its shell away from everything outside the project.
  return { ok: false, say: `peerlink did not answer this shell. It is not sure that anything was done.\nIn the chat box, type: ${/^(?:message|reply|send|file)\b/i.test(words) ? "peerlink status" : here}` };
}

/**
 * "peerlink inbox", "peerlink yes" and "peerlink no" in the person's own terminal: the messages that wait for a yes in
 * the open sessions of this computer. The text of such a message lives in its session's helper; here it is printed for
 * the person, outside every agent. (For an agent that has no place which only the person reads, this is the way.)
 */
export async function waitingInTerminal(words: string): Promise<{ say: string; ok: boolean }> {
  const { allHelpers } = await import("./bridge.ts");
  const ask = async (sock: string, args: string) => (await askHelper(sock, { event: "RunCommand", args, terminal: true }, 20_000)) ?? {};
  const helpers = await allHelpers();
  const NONE = "No message waits for your yes";
  // (Each helper says with `found` whether it had something for these words: no text is compared.)
  if (/^inbox$/i.test(words)) {
    const screens = (await Promise.all(helpers.map((h) => ask(h.sock, "inbox")))).filter((r) => r.found === true && typeof r.say === "string").map((r) => String(r.say));
    return { ok: true, say: screens.length ? screens.join("\n\n") : NONE };
  }
  // A yes or no is for one message. With its id it finds its session; without one, only one session may have a message on the screen.
  const states = await Promise.all(helpers.map(async (h) => ({ h, r: await ask(h.sock, "waiting?") })));
  const waiting = states.filter((x) => Number(x.r.waiting) > 0);
  if (!waiting.length) return { ok: true, say: NONE };
  if (/#/.test(words)) {
    for (const x of waiting) {
      const r = await ask(x.h.sock, words);
      if (r.found === true && typeof r.say === "string") return { ok: true, say: r.say };
    }
    return { ok: false, say: "✗ Not answered\n\n  No message that waits has this id.\n  To see what waits: peerlink inbox" };
  }
  const shown = waiting.filter((x) => typeof x.r.shown === "string");
  if (shown.length > 1) return { ok: false, say: `✗ Not answered\n\n  ${shown.length} sessions show a message that waits for your yes.\n  Type the id of the one you mean: peerlink ${words.toLowerCase()} #${String(shown[0]!.r.shown)}` };
  const r = await ask((shown[0] ?? waiting[0]!).h.sock, words);
  return { ok: true, say: typeof r.say === "string" && r.found === true ? r.say : NONE };
}
