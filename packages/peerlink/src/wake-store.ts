// A closed session opens by itself (WAKE): what the helper, the terminal and the background service share on this computer.
//
//   wake.json            which sessions the service holds, and the switch "off" (0600; no message text, ever)
//   wake-history.json    one line for each run: who, when, how long, how it ended (no message text)
//   run/service.json     the service process that runs now, and its socket
//   run/wake-<conversation>.json   the mark of a run that works now (two writers on one conversation)
//
// A record is written by the helper that holds a strong row, at a normal close of its window ("hand-over"). The service
// never makes a grant by itself: it only keeps what a helper handed over. A helper that was killed hands nothing over, so
// its rows end (access.ts, Grant.by).
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs, readFileSync, readdirSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { GrantRow } from "./access.ts";
import { homeFile, peerlinkHome, pidAlive, readJson, updateJson, writeFileAtomic } from "./fsutil.ts";

/** The agents that peerlink knows. Which of them can be woken: wake.ts, CAN_WAKE. */
export type WakeAgent = "claude-code" | "codex" | "opencode" | "antigravity";

/** A row that the owner gave, as access.ts has it ("Read only", "Always allow", "It's me"). In this file "strong" means these three. */
export type WakeRow = GrantRow;

/** A grant that a helper handed over: the row, since when, and the sender's keys then (access.ts, keyMark). */
export interface HeldGrant {
  row: WakeRow;
  since: number;
  key: string;
}

export interface WakeRecord {
  /** The session (endpoints.ts). */
  endpoint: string;
  /** Its name, for the status line of this computer only. */
  name: string;
  /** The agent's own id of the conversation, and the folder that it works in. */
  conv: string;
  dir: string;
  agent: WakeAgent;
  /**
   * The second address of this session at the server ("wake id"): only senders with a strong row know it, and they learn
   * it end to end. Never in a text for a person or a model, never in a log. A new one when a strong row is taken away.
   */
  wake: string;
  /**
   * The strong rows of people in this session, written by the helper that holds them (never by the service). While the
   * window is open that helper keeps this list the same as its own rows.
   */
  grants: Record<string, HeldGrant>;
  /** The helper that holds these grants now: its window is open. */
  holder?: number;
  /**
   * The window's keeper process (parent.ts windowPid): a helper that the same keeper starts again takes the grants over
   * (a keeper restart does not end a strong row). A helper behind another keeper (a new window, a reload) does not.
   */
  keeper?: number;
  /**
   * The keeper's start time and its mark (attacker audit S2: a new keeper can get the process id of a killed one). A
   * helper takes the grants over only from the keeper with the same id, start time and mark.
   */
  keeper_started?: string;
  keeper_id?: string;
  /**
   * The agent's own process (from its SessionStart hook). Its end hook names it: only that word says that THIS window ended
   * in the normal way (Claude Code ends peerlink's helper before its end hook runs).
   */
  agent_pid?: number;
  /**
   * The window ended in the normal way, and when: the helper said so itself, or the agent's own end hook did (Claude Code
   * ends its helper in the same moment, so the helper cannot). Without it a helper that is gone took its rows with it.
   */
  held?: number;
  /** The agent's program and the folders of its settings (paths only, never a key or a token). */
  bin?: string;
  env?: Record<string, string>;
  /** Codex: the launcher, the app folder (for OpenCode's start through peerlink). */
  app?: string;
}

export interface WakeFile {
  v: 1;
  /** The person turned the background work off: nothing is installed, no session is held. */
  off?: true;
  sessions: Record<string, WakeRecord>;
}

const empty = (): WakeFile => ({ v: 1, sessions: {} });
const FILE = "wake";

export async function loadWake(): Promise<WakeFile> {
  const f = await readJson<WakeFile>(homeFile(`${FILE}.json`));
  return f && f.v === 1 && f.sessions && typeof f.sessions === "object" ? f : empty();
}

export const updateWake = (fn: (f: WakeFile) => WakeFile | void): Promise<WakeFile> =>
  updateJson<WakeFile>(FILE, empty, (f) => fn(f && f.v === 1 && f.sessions ? f : Object.assign(f, empty())));

/** A new second address: the form of a session name (endpoints.ts), random, with no meaning. */
export const newWakeId = (): string => {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "e";
  for (const b of randomBytes(19)) out += abc[b % abc.length];
  return out;
};
export const isWakeId = (x: unknown): x is string => typeof x === "string" && /^e[a-z0-9]{19}$/.test(x);

/** The variables of the agent's own folders: paths that the run needs to find the same settings as the window. */
export const RUN_ENV = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "GEMINI_CLI_HOME", "PEERLINK_HOME", "PEERLINK_BIN_DIR"] as const;

/**
 * Is this record one that the service holds now? The window ended in the normal way, its helper is gone (or handed the
 * session over itself), and there is a grant, a conversation and a folder.
 */
export const isHeld = (r: WakeRecord | undefined | null): r is WakeRecord =>
  Boolean(r && typeof r.held === "number" && !(typeof r.holder === "number" && pidAlive(r.holder)) && isWakeId(r.wake) && typeof r.conv === "string" && r.conv && typeof r.dir === "string" && r.dir && r.grants && Object.keys(r.grants).length > 0);

/** A record whose window ended in the normal way while its helper still lives for a moment: held as soon as it is gone. */
export const soonHeld = (r: WakeRecord | undefined | null): boolean => Boolean(r && typeof r.held === "number" && typeof r.holder === "number" && pidAlive(r.holder) && Object.keys(r.grants ?? {}).length > 0);

/**
 * The agent said that a session ended in the normal way (its end hook, or peerlink's launcher after the agent's own exit):
 * the records of that conversation, or of that agent in that folder, whose helper holds grants are marked. Returns how many.
 * `agentPid`: the agent's process that the end hook ran under. A record that knows its window's agent process is marked only
 * by a word of that process (Claude Code 2.1.352 runs its SessionEnd hook 2 seconds after it ended peerlink's helper, so
 * the word cannot name the helper).
 */
export async function markEnded(by: { conv?: string; dir?: string; agent?: string; agentPid?: number }): Promise<number> {
  let n = 0;
  const same = (a: string, b: string): boolean => path.resolve(a) === path.resolve(b);
  await updateWake((f) => {
    for (const r of Object.values(f.sessions)) {
      const hit = by.conv ? r.conv === by.conv : Boolean(by.dir && by.agent && r.agent === by.agent && same(r.dir, by.dir));
      if (!hit || typeof r.holder !== "number" || !Object.keys(r.grants ?? {}).length || r.held) continue;
      if (typeof r.agent_pid === "number" && r.agent_pid !== by.agentPid) continue;
      r.held = Date.now();
      n++;
    }
  });
  return n;
}

/**
 * The word of an agent's end hook, as a small file (plugin/hooks/lib.mjs noteEnded writes it, also when no service runs in
 * that moment): each one marks its conversation's record, and is removed. Called by the service and by a helper that starts.
 */
export async function takeEnded(): Promise<number> {
  let names: string[] = [];
  try {
    names = readdirSync(runDir()).filter((f) => /^wake-ended-[0-9a-f]{24}\.json$/.test(f));
  } catch {
    return 0;
  }
  let n = 0;
  for (const f of names) {
    const file = path.join(runDir(), f);
    try {
      const e = JSON.parse(readFileSync(file, "utf8")) as { conv?: unknown; at?: unknown; agent_pid?: unknown };
      // (Not older than a day: a word about a window that closed long ago says nothing about the helper of today.)
      if (typeof e.conv === "string" && typeof e.at === "number" && Date.now() - e.at < 86_400_000) n += await markEnded({ conv: e.conv, ...(Number.isInteger(e.agent_pid) ? { agentPid: e.agent_pid as number } : {}) });
    } catch {
      /* half written, or not ours */
    }
    rmSync(file, { force: true });
  }
  return n;
}

// ------------------------------------------------------------------ the service process and its socket

export interface ServiceInfo {
  pid: number;
  sock: string;
  started_at: number;
  version: string;
  /**
   * A secret of this start of the service (hex), in this user's own folder only (run/service.json, 0600). A caller proves
   * itself to the service with it, and the service proves itself to the caller: another user of the computer who listens on
   * a socket or a pipe in the service's place cannot answer (security pass 6, S4).
   */
  key: string;
}

export function runDir(): string {
  return path.join(peerlinkHome(), "run");
}
const infoPath = (): string => path.join(runDir(), "service.json");

/**
 * Where the service listens, new for each start (security pass 6, S4): a pipe on Windows whose name has a random part that
 * only this user's run/service.json holds; on macOS and Linux a socket in the run folder, or, when that path is too long
 * for a socket, in a NEW folder in the temp folder (made by mkdtemp: 0700, this user's), never a name that another user can
 * guess and take first. Each folder is checked: this user's, not a link, closed to others.
 */
export async function newServiceSocket(platform: NodeJS.Platform = process.platform): Promise<string> {
  if (platform === "win32") return `\\\\.\\pipe\\peerlink-service-${randomBytes(16).toString("hex")}`;
  await fs.mkdir(runDir(), { recursive: true, mode: 0o700 });
  await privateFolder(runDir(), true);
  const p = path.join(runDir(), "service.sock");
  if (Buffer.byteLength(p) < 100) return p;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "peerlink-svc-"));
  await privateFolder(dir, false);
  return path.join(dir, "service.sock");
}

/** This user's folder, not a link, closed to others; `repair`: a folder of this user that others can enter is closed first. */
export async function privateFolder(dir: string, repair: boolean): Promise<void> {
  if (process.platform === "win32") return;
  let st = await fs.lstat(dir);
  const mine = typeof process.getuid !== "function" || st.uid === process.getuid();
  if (repair && mine && st.isDirectory() && !st.isSymbolicLink() && (st.mode & 0o077) !== 0) {
    await fs.chmod(dir, 0o700);
    st = await fs.lstat(dir);
  }
  if (!st.isDirectory() || st.isSymbolicLink() || !mine || (st.mode & 0o077) !== 0) throw new Error(`${dir} is not a private folder of this user, so peerlink's background service does not listen there`);
}

/** The proof of one side for one question (`n`): HMAC-SHA256 with the key of this start of the service. */
export const serviceProof = (key: string, side: "client" | "service", n: string): string => createHmac("sha256", Buffer.from(key, "hex")).update(`${side}\n${n}`).digest("hex");
export const sameProof = (a: unknown, b: string): boolean => typeof a === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The service that runs now, or null. */
export function serviceInfo(): ServiceInfo | null {
  try {
    const i = JSON.parse(readFileSync(infoPath(), "utf8")) as ServiceInfo;
    return i && Number.isInteger(i.pid) && typeof i.sock === "string" && typeof i.key === "string" && /^[0-9a-f]{64}$/.test(i.key) && pidAlive(i.pid) ? i : null;
  } catch {
    return null;
  }
}

export async function writeServiceInfo(i: ServiceInfo): Promise<void> {
  await fs.mkdir(runDir(), { recursive: true, mode: 0o700 });
  await writeFileAtomic(infoPath(), JSON.stringify(i), { mode: 0o600 });
}

export function clearServiceInfo(pid = process.pid): void {
  try {
    const i = JSON.parse(readFileSync(infoPath(), "utf8")) as ServiceInfo;
    if (i.pid === pid) rmSync(infoPath(), { force: true });
  } catch {
    /* gone */
  }
}

/** One question to the service, one answer. null: no service, or no answer in `ms`. */
export function askService(msg: Record<string, unknown>, ms = 3000): Promise<Record<string, unknown> | null> {
  const info = serviceInfo();
  if (!info) return Promise.resolve(null);
  return new Promise((resolve) => {
    let buf = "";
    let done = false;
    const c = net.connect(info.sock);
    c.setEncoding("utf8");
    // (A question carries this caller's proof; an answer counts only with the service's proof for the same question.)
    const n = randomBytes(16).toString("hex");
    const finish = (v: Record<string, unknown> | null): void => {
      if (done) return;
      done = true;
      clearTimeout(t);
      c.destroy();
      resolve(v);
    };
    const t = setTimeout(() => finish(null), ms);
    c.on("connect", () => c.write(`${JSON.stringify({ ...msg, n, mac: serviceProof(info.key, "client", n) })}\n`));
    c.on("data", (d: string) => {
      buf += d;
      if (buf.length > 4 * 1024 * 1024) return finish(null);
      const i = buf.indexOf("\n");
      if (i < 0) return;
      try {
        const v = JSON.parse(buf.slice(0, i)) as unknown;
        if (!v || typeof v !== "object" || !sameProof((v as Record<string, unknown>).proof, serviceProof(info.key, "service", n))) return finish(null);
        const { proof: _p, ...answer } = v as Record<string, unknown>;
        finish(answer);
      } catch {
        finish(null);
      }
    });
    c.on("error", () => finish(null));
    c.on("close", () => finish(null));
  });
}

// ------------------------------------------------------------------ the mark of a run (two writers)

export interface RunMark {
  /** The run's id (random), the service's process and the agent's process. */
  run: string;
  service: number;
  agent_pid: number | null;
  endpoint: string;
  conv: string;
  /** The folder that the run works in, and its agent (a window that starts there waits for the run's end). */
  dir?: string;
  agent?: WakeAgent;
  /** The person that the run works for (their name on this computer), and since when. */
  for: string;
  since: number;
}

const markName = (conv: string): string => `wake-${createHash("sha256").update(conv).digest("hex").slice(0, 24)}.json`;
export const markPath = (conv: string): string => path.join(runDir(), markName(conv));

export async function writeMark(m: RunMark): Promise<void> {
  await fs.mkdir(runDir(), { recursive: true, mode: 0o700 });
  await writeFileAtomic(markPath(m.conv), JSON.stringify(m), { mode: 0o600 });
}

export function clearMark(conv: string): void {
  rmSync(markPath(conv), { force: true });
}

/** The run that works in this conversation now, or null. A mark of a service that is gone is no run. */
export function runIn(conv: string | null | undefined): RunMark | null {
  if (!conv) return null;
  try {
    const m = JSON.parse(readFileSync(markPath(conv), "utf8")) as RunMark;
    if (!m || m.conv !== conv || !pidAlive(m.service)) return null;
    return m;
  } catch {
    return null;
  }
}

/** Every run that works now on this computer. */
export function runsNow(): RunMark[] {
  let names: string[] = [];
  try {
    names = readdirSync(runDir()).filter((f) => /^wake-[0-9a-f]{24}\.json$/.test(f));
  } catch {
    return [];
  }
  const out: RunMark[] = [];
  for (const f of names) {
    try {
      const m = JSON.parse(readFileSync(path.join(runDir(), f), "utf8")) as RunMark;
      if (m && pidAlive(m.service)) out.push(m);
      else rmSync(path.join(runDir(), f), { force: true });
    } catch {
      /* half written: the next look */
    }
  }
  return out.sort((a, b) => a.since - b.since);
}

// ------------------------------------------------------------------ the history of runs

/** How a run ended. */
export type RunEnd = "replied" | "done" | "needs_yes" | "no_progress" | "far_limit" | "stopped" | "not_started" | "service_stopped";

export interface RunLine {
  /** The person's name on this computer, the session's name. */
  who: string;
  session: string;
  at: number;
  ms: number;
  end: RunEnd;
}

const HISTORY = "wake-history";
const HISTORY_MAX = 50;

export async function addRunLine(l: RunLine): Promise<void> {
  await updateJson<{ v: 1; runs: RunLine[] }>(HISTORY, () => ({ v: 1, runs: [] }), (h) => {
    h.runs = [...(Array.isArray(h.runs) ? h.runs : []), l].slice(-HISTORY_MAX);
  });
}

export async function runLines(): Promise<RunLine[]> {
  const h = await readJson<{ runs?: RunLine[] }>(homeFile(`${HISTORY}.json`));
  return Array.isArray(h?.runs) ? h.runs : [];
}

const hhmm = (t: number): string => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const spanWords = (ms: number): string => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);
const END_WORDS: Record<RunEnd, string> = {
  replied: "replied",
  done: "done, no reply",
  needs_yes: "a step needed your yes and was not done",
  no_progress: "stopped: no progress for 15 minutes",
  far_limit: "stopped after 6 hours",
  stopped: "you stopped it",
  not_started: "could not start",
  service_stopped: "ended when the background work was turned off",
};

/** One line of the history: "Sara 14:02, 2 min, replied". */
export const runLineText = (l: RunLine): string => `${l.who} ${hhmm(l.at)}, ${spanWords(l.ms)}, ${END_WORDS[l.end] ?? l.end}`;
export const clock = hhmm;
