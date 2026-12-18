// Codex: is this conversation still in front of the person? After /new, /clear or /resume Codex keeps the last one loaded
// (its server process too), so a message could start a turn there that nobody sees. Codex has no hook for this step. What
// can be seen: the new conversation gets a server process of its own at once (codex-sleeper.ts), and a typed prompt says in
// which conversation the person is.
//
// One Codex process is one window (codex --no-daemon, an editor), or a background process for all windows. Then another
// conversation can be another window's, and the list of windows decides. What stays open counts as "left": a conversation
// that is closed by mistake opens again at its next prompt, and a turn that nobody sees cannot be taken back.
import { agentPpid, windowPid } from "./parent.ts";
import { execFile } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { processInfo } from "../../../plugin/hooks/lib.mjs";
import { CODEX_ON_WINDOWS, WINDOWS, parentsIn, processesSoon } from "../../../plugin/hooks/windows.mjs";
import { askHelper, type Registry } from "./bridge.ts";
import { runFile } from "./codex-sleeper.ts";
import { homeFile, pidAlive } from "./fsutil.ts";
import { TEST_BUILD } from "./test-build.ts";

const run = promisify(execFile);
/** The registry's session of a conversation that is not in front: no own session finds it. */
export const AWAY = "away-";

export interface CodexWindow {
  pid: number;
  /** The folder where it was started; null: not known. */
  cwd: string | null;
}
/** Another conversation of the same Codex process came to the front. */
export interface Other {
  /** Its server process, or the processes that it can be. */
  pids: number[];
  dir: string;
  /** It starts now (a new server process). */
  starts: boolean;
}

/** The Codex command lines that are a window of the background process. */
export const isWindow = (args: string): boolean => {
  const [program = "", ...rest] = args.trim().split(/\s+/);
  return /(^|\/)codex$/i.test(program) && !rest.some((x) => x === "--no-daemon") && !/^(?:app-server|exec|e|queue|mcp|mcp-server|login|logout|debug|completion|sandbox|apply|doctor|update)$/.test(rest.find((x) => !x.startsWith("-")) ?? "");
};

export class Front {
  /** Windows that were open when this helper looked last. */
  private seen = new Set<number>();
  /** Server processes of conversations in other windows. */
  private elsewhere = new Set<number>();

  constructor(private mine: { pid: number; dir: string }) {}

  /** At the start. `others`: the server processes of the conversations that are open beside this one. */
  begin(windows: CodexWindow[] | null, others: number[]): void {
    this.seen = new Set(windows?.map((w) => w.pid));
    // As many windows as conversations: each has its own.
    if (windows && windows.length > 1 && others.length < windows.length) this.elsewhere = new Set(others);
  }

  /** Did the window of this conversation go to the other one? `windows` null: this Codex process is one window. */
  left(other: Other, windows: CodexWindow[] | null): boolean {
    const fresh = windows?.filter((w) => !this.seen.has(w.pid)) ?? [];
    this.seen = new Set(windows?.map((w) => w.pid));
    if (other.pids.includes(this.mine.pid)) return false;
    if (!windows || windows.length < 2) return true;
    const theirs = (): false => {
      for (const p of other.pids) this.elsewhere.add(p);
      return false;
    };
    if (other.pids.length && other.pids.every((p) => this.elsewhere.has(p))) return false;
    // A window that just opened has it.
    if (other.starts && fresh.length) return theirs();
    // Only windows in another folder can have it, and this conversation's folder has a window of its own.
    if (other.dir !== this.mine.dir && windows.some((w) => w.cwd === other.dir) && windows.some((w) => w.cwd === this.mine.dir)) return theirs();
    return true;
  }
}

/** Codex processes that are one window: a command line never changes, and on Windows the question costs a moment each time. */
const single = new Set<number>();
/** The windows of this Codex process; null: it is one window itself. */
export async function codexWindows(codex = agentPpid()): Promise<CodexWindow[] | null> {
  if (TEST_BUILD && process.env.PEERLINK_TEST_CODEX_WINDOWS) return JSON.parse(await fs.readFile(process.env.PEERLINK_TEST_CODEX_WINDOWS, "utf8")) as CodexWindow[] | null;
  if (single.has(codex)) return null;
  let args = "";
  try {
    args = processInfo(codex).args;
  } catch {
    return null;
  }
  // (An editor starts its own "codex app-server", with no address to listen on.)
  if (!/\sapp-server\b.*--listen\b/.test(args)) return single.add(codex), null;
  if (WINDOWS) {
    const all = await processesSoon();
    return [...all].filter(([, p]) => isWindow(p.args)).map(([pid]) => ({ pid, cwd: null }));
  }
  const { stdout } = await run("ps", ["-axww", "-o", "pid=,tty=,args="], { timeout: 3000, maxBuffer: 8 * 1024 * 1024 });
  const pids = stdout.split("\n").flatMap((l) => {
    const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(l);
    return m && !/^[?-]+$/.test(m[2]!) && isWindow(m[3]!) ? [Number(m[1])] : [];
  });
  return Promise.all(pids.map(async (pid) => ({ pid, cwd: await folderOf(pid) })));
}

async function folderOf(pid: number): Promise<string | null> {
  if (process.platform === "linux") return fs.readlink(`/proc/${pid}/cwd`).catch(() => null);
  return run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { timeout: 3000 }).then(
    (r) => /^n(.+)$/m.exec(r.stdout)?.[1] ?? null,
    () => null,
  );
}

const real = (d: string): Promise<string> => fs.realpath(d).catch(() => path.resolve(d));

/** The other conversations of this Codex process (null: of each one): sleeping ones, and awake ones (with their helper). */
export async function beside(codex: number | null, me = windowPid()): Promise<{ asleep: Array<{ pid: number; codex: number; dir: string; at: number }>; awake: Registry[] }> {
  const asleep: Array<{ pid: number; codex: number; dir: string; at: number }> = [];
  const awake: Registry[] = [];
  for (const f of await fs.readdir(homeFile("run")).catch(() => [] as string[])) {
    const m = /^(?:z-(\d+)|h-(\d+)\.json)$/.exec(f);
    const pid = Number(m?.[1] ?? m?.[2]);
    if (!pid || pid === me || !pidAlive(pid)) continue;
    const text = await fs.readFile(runFile(f), "utf8").catch(() => "");
    if (m![1]) {
      const [up, dir] = text.split("\n");
      if ((codex === null || Number(up) === codex) && dir) asleep.push({ pid, codex: Number(up), dir, at: (await fs.stat(runFile(f)).catch(() => null))?.mtimeMs ?? 0 });
      continue;
    }
    try {
      const r = JSON.parse(text) as Registry;
      if (r.own === true && (codex === null || r.ancestors[0] === codex) && !r.session.startsWith(AWAY)) awake.push(r);
    } catch {
      /* it is written now */
    }
  }
  return { asleep, awake };
}

/** Tell the other awake conversations of this Codex process (null: those in this folder) that this one is in front now; wait until they are closed. */
export async function nowInFront(codex: number | null, dir: string, pids: number[]): Promise<void> {
  const here = await real(dir);
  const { awake } = await beside(codex, pids.length === 1 ? pids[0]! : 0);
  const theirs = codex === null ? (await Promise.all(awake.map(async (r) => ((await real(r.cwd)) === here ? [r] : [])))).flat() : awake;
  await Promise.all(theirs.map((r) => askHelper(r.sock, { event: "OtherInFront", other: { pids, dir: here, starts: false } satisfies Other }, 4000)));
}

/** The prompt hook of a sleeping conversation: its server process is one of those in the same folder. */
export async function sleepingInFront(codex: number, dir: string, list = processesSoon): Promise<void> {
  const here = await real(dir);
  // Windows: this number stands for every Codex. The real one, the parent of this window's server processes, is a parent of
  // this hook too. (Listing the processes takes a moment: only when another conversation is awake.)
  if (codex === CODEX_ON_WINDOWS) {
    const all = await beside(null, 0);
    if (!all.awake.length) return;
    const codexes = new Set([...all.asleep.map((s) => s.codex), ...all.awake.map((r) => r.ancestors[0])]);
    const up = await list().then(
      (t) => parentsIn(t, process.pid).find((p) => codexes.has(p)),
      () => undefined,
    );
    // Windows did not say which window this is: the conversations in this folder close. (Their next prompt opens them.)
    if (!up) return nowInFront(null, here, all.asleep.filter((s) => s.dir === here).map((s) => s.pid));
    codex = up;
  }
  const { asleep } = await beside(codex, 0);
  await nowInFront(codex, here, asleep.filter((s) => s.dir === here).map((s) => s.pid));
}

/** Does this server process still run? (One that ended stays in the process list until Codex collects it, with no command line.) */
function serves(pid: number): boolean {
  try {
    return pidAlive(pid) && /peerlink-hook|codex-sleep|cli\.js/.test(processInfo(pid).args);
  } catch {
    return false;
  }
}

/**
 * Call `found` for each conversation that starts in this Codex process, and `ended` when its server process is gone again.
 * (File events, no timer.)
 */
export function watchStarts(codex: number, found: (o: Other) => void, ended: (pid: number) => void): FSWatcher | null {
  const told = new Set<number>();
  const look = async (name: string): Promise<void> => {
    const pid = Number(/^z-(\d+)$/.exec(name)?.[1]);
    if (!pid) return;
    if (told.has(pid)) {
      // (The file also goes when it wakes: then the process runs on.)
      await new Promise((r) => setTimeout(r, 100));
      return serves(pid) ? undefined : ended(pid);
    }
    const [up, dir] = (await fs.readFile(runFile(name), "utf8").catch(() => "")).split("\n");
    if (Number(up) !== codex || !dir) return;
    told.add(pid);
    // Codex also starts a server for a moment, for /mcp: that is no conversation. (The first time it can take some
    // seconds: then this one is closed, and opens again when that server ends.)
    await new Promise((r) => setTimeout(r, 700));
    if (serves(pid)) found({ pids: [pid], dir, starts: true });
  };
  try {
    const w = watch(homeFile("run"), (_e, name) => void (name && look(String(name)).catch(() => {})));
    w.on("error", () => {});
    w.unref();
    return w;
  } catch {
    return null;
  }
}

/** The model of this conversation started an agent a moment ago (the guard hook of the shim leaves a mark): it has a server of its own. */
export async function startsAgent(thread: string | null): Promise<boolean> {
  const st = thread ? await fs.stat(runFile(`a-${thread}`)).catch(() => null) : null;
  return st !== null && Date.now() - st.mtimeMs < 20_000;
}
