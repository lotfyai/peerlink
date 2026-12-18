// A peerlink command in a coding agent's shell: the agent's own shell tool, or a line that a person starts with "!".
// The helper of that session runs it there, with the same rules as the peerlink tool: it knows the session, the turn,
// and what the person typed. The shell itself proves nothing, so a question still needs the person's yes.
import { agentPpid } from "./parent.ts";
import { TEST_BUILD } from "./test-build.ts";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { codexFit, pidSpace, processInfo } from "../../../plugin/hooks/lib.mjs";
import { CODEX_ON_WINDOWS, WINDOWS } from "../../../plugin/hooks/windows.mjs";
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
  return { ok: false, say: `peerlink did not answer this shell. It is not sure that anything was done.\nIn the chat box, type: ${/^(?:message|reply|task|send|file)\b/i.test(words) ? "peerlink status" : here}` };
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
