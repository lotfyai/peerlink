// The link between the plugin hooks and the helper of the SAME session.
//
// Claude Code starts the helper (directly, or through npx/sh), so the Claude
// Code process is one of the helper's ancestors. Hook commands get CLAUDE_PID
// from Claude Code. The helper writes a small registry file with its ancestor
// chain and the path of its local socket; a hook finds the entry whose
// ancestors contain its CLAUDE_PID, connects, sends one line, and exits.
// The MCP server's own CLAUDE_PID variable is NOT used: it is inherited from
// whatever started Claude Code and can name another process.
import { agentPpid, keepId, keeperOwns, kept, windowPid } from "./parent.ts";
import { pidSpace, withoutScreen } from "../../../plugin/hooks/lib.mjs";
import { CODEX_ON_WINDOWS, WINDOWS, parentsIn, processesSoon } from "../../../plugin/hooks/windows.mjs";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, promises as fs, readdirSync, readFileSync, unlinkSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { clearAwake, codexOwnWindow, markAwake } from "./codex-sleeper.ts";
import { ensureHome, peerlinkHome, withLock, writeFileAtomic, readJson } from "./fsutil.ts";

const run = promisify(execFile);
/** The peerlink copy that this helper runs from (dist/cli.js is in it). */
const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface HookSignal {
  event: "SessionStart" | "UserPromptSubmit" | "Stop" | "Notification" | "SessionEnd" | string;
  session_id?: string;
  /** OpenCode's plugin ("Conversation"): made in this window after it opened. */
  fresh?: boolean;
  /** RunCommand, HookGaveUp: the hook's own mark of one request (it stopped waiting for its answer: session-app.ts slowAnswer). */
  rid?: string;
  /** RunCommand: the exact words the user typed (the hook fast path). */
  args?: string;
  /** Scheduled: the prompts (SHA-256) that the agent scheduled for later just now. */
  hashes?: string[];
  /** RunCommand, UserPromptSubmit: the whole prompt (SHA-256): a prompt that an agent scheduled is not the person's typed line. */
  prompt_hash?: string;
  /** RunCommand: the words are in this private file in peerlink's run folder (a big paste); read once, then deleted. */
  args_file?: string;
  /** RunCommand: the whole prompt was only the 8 digits of a mail code, and this conversation waits for one (org.ts). */
  bare_code?: boolean;
  /** RunCommand: the user typed "peerlink" before the command (then line breaks in a message are the message's). */
  prefixed?: boolean;
  /** The helper read the saved marks of scheduled prompts for this signal (session-app.ts onHookSignal). */
  marks_read?: boolean;
  /** RunCommand from the person's own terminal (cli.ts): only "inbox", "yes" and "no" for a message that waits. */
  terminal?: boolean;
  /** SubagentTurn / SubagentStart / SubagentStop: the subagent (Claude Code's agent_id and agent_type). */
  agent_id?: string;
  agent_type?: string | null;
  /** UserPromptSubmit: background agents whose results are in this prompt (Claude Code's task-notifications). */
  agent_ids?: string[];
  /** msg_id attributes of peerlink channel tags found in the prompt. */
  msg_ids?: string[];
  /** The prompt had text besides channel tags: the user typed it. */
  user_typed?: boolean;
  /** UserPromptSubmit: the prompt is peerlink's own fixed line of a run with no window (wake.ts WAKE_PROMPT). */
  wake?: boolean;
  /** The typed words of a short prompt ("" for a long one): only a clear yes answers an open question (answer.ts). */
  said?: string;
  /** The conversation's title, as the agent shows it (Claude Code's session_title). */
  title?: string;
  /** The hooks of this agent send "last": a question that is not in it was not shown to the person. */
  tells_last?: boolean;
  /** Stop (or the next prompt): the agent's last answer. */
  last?: string;
  /** Antigravity CLI: its data folder (the hooks know it from the conversation's path). */
  data_dir?: string;
  notification_type?: string;
  reason?: string;
  source?: string;
  /** Codex: the turn that the hook runs in (its hook inputs name it): a new id is a new turn (session-app.ts endProven). */
  turn_id?: string;
  /** OpenCode's plugin, a typed prompt: no turn of the session ran (the program's own events). */
  idle?: boolean;
  /** Antigravity's prompt hook: agy holds typed messages until a turn ends, so this typed prompt starts a new turn. */
  turn_over?: boolean;
  /** Stop that the hook sends after the person's Esc (the agent's own mark in its record). */
  interrupted?: boolean;
  /** Notification from peerlink's module in Claude Code: it read the session's own state (idle). */
  checked?: boolean;
  /** The module's PromptIdle and checked idle: when it saw the session idle (ms, this computer's clock). MF3. */
  at?: number;
  /** UserPromptSubmit of a subagent (Codex's spawned agent, OpenCode's child session): never the person's (MF2). */
  subagent?: boolean;
  /** A typed prompt: the guard file that the hook found (a helper that started again adopts it). */
  guard?: { tainted?: unknown; from?: unknown };
  /** msg_ids is exact (possibly empty): do not fall back to "every pushed message". */
  exact?: boolean;
  /** "Pull" (Antigravity CLI): the hook event to apply after the pull. */
  then?: string;
  /** UserPromptSubmit / Turn: the hook found a peer or webhook message in this turn. */
  tainted?: boolean;
  /** UserPromptSubmit: the prompt carries lines from peerlink's monitor. */
  monitor?: boolean;
  /** Who that message came from. */
  from?: string;
  /** A prompt that says yes: what the person's last "!" command printed (Claude Code). */
  screen?: string;
  /** Who the messages of this turn came from (contact codes, hook names): an answer goes out only to them. */
  sources?: Array<{ kind: string; code?: string; name?: string }>;
  /** The guarded turn handles only this webhook's events (null: a peer message or several hooks). */
  hook?: string | null;
  /** GuardAsked: SHA-256 (hex) of outgoing text that the user saw in the guard's question. */
  hash?: string;
}

/** What an attached adapter plugin (OpenCode) answers to one "inject" line. */
export interface InjectResult {
  ok: boolean;
  reason?: string;
}

export interface Registry {
  pid: number;
  /** Behind a keeper: `pid` is the keeper's, and a helper that ended comes back with a new socket (the hooks wait for it). */
  kept?: true;
  /** Behind a keeper: the helper's own process at this moment. */
  helper?: number;
  ancestors: number[];
  /** The coding agent's process, once its SessionStart hook named it (agents started inside another agent's session share ancestors). */
  agent_pid?: number;
  /** Whose process ids these are: a container that shares ~/.peerlink has its own. */
  space?: string;
  sock: string;
  session: string;
  instance: string;
  claude_session_id: string | null;
  /** Codex: the conversation this helper serves, once it is known (all Codex windows share one process). */
  thread?: string;
  /** Working folder: an agent's plugin that serves many folders (OpenCode) picks its helper by it. */
  cwd: string;
  started_at: number;
  /** Behind a keeper: the keeper's mark (keeper-sh.ts). The hooks take this helper only when run/k-<pid>.id has the same. */
  keeper?: string;
  /** Windows: the peerlink copy that this helper runs from. */
  app?: string;
  /** Codex on Windows: a person sees its window (not codex exec). */
  screen?: boolean;
  /** Codex: started by the entry in the user's own settings (codex-sleeper.ts). Only the hooks there use it. */
  own?: true;
  /** The helper of a run with no window (wake.ts): only the hooks of that run use it, never a window's. */
  wake_run?: string;
  last_push_at: number | null;
  last_push_kind: string | null;
  last_push_from: string | null;
}

/** Linux without `ps` (slim containers): the parent from /proc/<pid>/stat. */
export function procParent(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // "pid (comm) state ppid ...": comm can hold spaces and parentheses.
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    return Number.isInteger(ppid) ? ppid : null;
  } catch {
    return null;
  }
}

export function procAncestors(pid: number): number[] {
  const out: number[] = [];
  let p = procParent(pid);
  while (p && p > 1 && out.length < 16 && !out.includes(p)) {
    out.push(p);
    p = procParent(p);
  }
  return out;
}

/** Ancestor process ids, nearest first (macOS and Linux via ps, Linux via /proc without ps; Windows: parent only). */
export async function processAncestors(pid = windowPid()): Promise<number[]> {
  if (WINDOWS) {
    const up = await processesSoon().then((all) => parentsIn(all, pid), () => [] as number[]);
    return up.length ? up : [agentPpid()];
  }
  if (process.platform === "linux" && existsSync("/proc/self/stat")) {
    const viaProc = procAncestors(pid);
    if (viaProc.length) return viaProc;
  }
  try {
    const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid="], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 });
    const parent = new Map<number, number>();
    for (const line of stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (m) parent.set(Number(m[1]), Number(m[2]));
    }
    const out: number[] = [];
    let p = parent.get(pid) ?? agentPpid();
    while (p && p > 1 && out.length < 16 && !out.includes(p)) {
      out.push(p);
      p = parent.get(p) ?? 0;
    }
    return out;
  } catch {
    return [agentPpid()];
  }
}

/**
 * Windows: a named pipe. Its name is in this user's private folder only (run/h-<pid>.json), and it is new in every helper:
 * nobody can make a pipe with that name first. Windows lets other users of the computer read from it, not write to it, and
 * the helper says nothing to who did not ask.
 */
const newPipe = (): string => `\\\\.\\pipe\\peerlink-${randomBytes(16).toString("hex")}`;

export function runDir(): string {
  return path.join(peerlinkHome(), "run");
}

export function socketPath(pid = process.pid): string {
  if (WINDOWS) return newPipe();
  const p = path.join(runDir(), `h-${pid}.sock`);
  // Unix socket paths are limited to about 104 bytes (not characters): then a private folder (0700) in the temp folder.
  return Buffer.byteLength(p) < 100 ? p : path.join(privateSockDir(), `h-${pid}.sock`);
}

/** A folder only this OS user can open, for sockets whose normal path is too long. */
export function privateSockDir(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return path.join(os.tmpdir(), `peerlink-${uid}-${createHash("sha256").update(peerlinkHome()).digest("hex").slice(0, 8)}`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class HookBridge {
  private server: net.Server | null = null;
  private reg!: Registry;
  private file = "";
  /** The registry file, written only while this window's keeper is still the one that started this helper. */
  private async writeReg(): Promise<void> {
    if (keeperOwns()) await writeFileAtomic(this.file, JSON.stringify(this.reg));
  }
  /** A plugin that stays connected and receives events (OpenCode). One at a time; a new one replaces the old. */
  private attached: net.Socket | null = null;
  /** The attached plugin could not take the last event: another one may take its place. */
  private injectFailed = false;
  private pending = new Map<string, (r: InjectResult) => void>();
  private nextId = 1;

  constructor(
    /** A return value other than undefined is sent back as one JSON line (request/response hooks). */
    private onSignal: (s: HookSignal) => unknown,
    private onAttach: (info: { agent: string }) => void = () => {},
  ) {}

  get isAttached(): boolean {
    return this.attached !== null && !this.attached.destroyed;
  }

  /** Tell the attached plugin (OpenCode) that the helper guarded the current turn (read_held, read <file>). */
  tellTaint(from: string, hook: string | null, access: "wait" | "read" | "allowed" | "yes" | "me" | null = null): void {
    const c = this.attached;
    if (c && !c.destroyed) c.write(`${JSON.stringify({ type: "taint", from, hook, ...(access ? { access } : {}) })}\n`);
  }

  /** Give one event to the attached plugin. Not attached, or no answer in 5 s: ok=false. */
  inject(text: string, meta: Record<string, string>): Promise<InjectResult> {
    const c = this.attached;
    if (!c || c.destroyed) return Promise.resolve({ ok: false, reason: "no plugin attached" });
    const id = String(this.nextId++);
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        this.injectFailed = true;
        resolve({ ok: false, reason: "plugin did not answer" });
      }, 5000);
      this.pending.set(id, (r) => {
        clearTimeout(t);
        this.injectFailed = !r.ok;
        resolve(r);
      });
      c.write(`${JSON.stringify({ type: "inject", id, text, meta })}\n`);
    });
  }

  private handle(c: net.Socket): void {
    let buf = "";
    let first = true;
    let persistent = false;
    // A letter outside ASCII can be cut in two between two pieces: the decoder keeps the first half.
    c.setEncoding("utf8");
    c.setTimeout(2000, () => {
      if (!persistent) c.destroy();
    });
    c.on("data", (d) => {
      buf += d;
      if (buf.length > 1024 * 1024) return c.destroy();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue; // ignore bad input
        }
        if (first && msg.event === "AdapterAttach") {
          first = false;
          persistent = true;
          c.setTimeout(0);
          // OpenCode can load the plugin twice in one folder: the first one keeps the link while it works, and
          // the second one tries again later (taking the place over would make them take turns for ever).
          if (msg.agent === "opencode" && this.isAttached && this.attached !== c && !this.injectFailed) {
            c.end();
            return;
          }
          this.injectFailed = false;
          if (this.attached && this.attached !== c) this.attached.destroy();
          this.attached = c;
          c.write("ok\n");
          this.onAttach({ agent: String(msg.agent ?? "unknown") });
          continue;
        }
        if (persistent && msg.event === "InjectResult") {
          const done = this.pending.get(String(msg.id));
          this.pending.delete(String(msg.id));
          done?.({ ok: msg.ok === true, ...(typeof msg.reason === "string" ? { reason: msg.reason } : {}) });
          continue;
        }
        first = false;
        // The whole request is here: the answer may take long (an upload, a slow network). The hook has its own limit.
        c.setTimeout(0);
        let r: unknown;
        try {
          r = this.onSignal(msg as unknown as HookSignal);
        } catch {
          /* ignore */
        }
        if (!persistent) {
          void Promise.resolve(r)
            .catch(() => undefined)
            .then((v) => {
              // The hook stopped waiting: what it should have shown goes back (a function never enters the JSON).
              if (c.destroyed) (v as { undelivered?: () => void } | undefined)?.undelivered?.();
              else c.end(v === undefined ? "ok\n" : `${JSON.stringify(v)}\n`);
            });
          return;
        }
      }
    });
    c.on("close", () => {
      if (this.attached === c) {
        this.attached = null;
        for (const [, done] of this.pending) done({ ok: false, reason: "plugin went away" });
        this.pending.clear();
      }
    });
    c.on("error", () => {});
  }

  async start(info: { session: string; instance: string; thread?: string | null }): Promise<Registry> {
    await ensureHome();
    await fs.mkdir(runDir(), { recursive: true, mode: 0o700 });
    await this.cleanStale();
    const sock = socketPath();
    if (process.platform !== "win32" && path.dirname(sock) !== runDir()) {
      // The temp folder is shared: the socket's folder must be ours and closed to others.
      const dir = path.dirname(sock);
      await fs.mkdir(dir, { mode: 0o700 }).catch(() => {});
      const st = await fs.lstat(dir);
      if (!st.isDirectory() || st.isSymbolicLink() || (typeof process.getuid === "function" && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0)
        throw new Error(`${dir} is not a private folder of this user; peerlink will not put its socket there`);
    }
    await fs.unlink(sock).catch(() => {});
    this.server = net.createServer((c) => this.handle(c));
    // The socket is created with no access for others (umask), then set to 0600.
    const oldMask = process.platform === "win32" ? null : process.umask(0o077);
    try {
      await new Promise<void>((resolve, reject) => {
        this.server!.once("error", reject);
        this.server!.listen(sock, () => resolve());
      });
    } finally {
      if (oldMask !== null) process.umask(oldMask);
    }
    if (process.platform !== "win32") await fs.chmod(sock, 0o600).catch(() => {});
    this.server.unref();
    // The helper before this one was killed, so its socket is still there.
    if (kept() && !WINDOWS)
      for (const f of await fs.readdir(runDir()).catch(() => [] as string[])) {
        const old = Number(/^h-(\d+)\.sock$/.exec(f)?.[1]);
        if (old && old !== process.pid && !alive(old)) await fs.rm(path.join(runDir(), f), { force: true }).catch(() => {});
      }
    const codex = process.env.PEERLINK_AGENT?.trim().toLowerCase() === "codex";
    // Windows: the parent at once, the others when Windows has answered (up to three seconds the first time).
    const all = WINDOWS && codex ? [agentPpid(), CODEX_ON_WINDOWS] : WINDOWS ? [agentPpid()] : await processAncestors();
    this.reg = {
      pid: windowPid(),
      ...(kept() ? { kept: true as const, helper: process.pid } : {}),
      ancestors: all,
      ...(WINDOWS ? { app: APP } : {}),
      ...(codex && codexOwnWindow() ? { own: true as const } : {}),
      ...(process.env.PEERLINK_WAKE_RUN ? { wake_run: process.env.PEERLINK_WAKE_RUN } : {}),
      space: pidSpace(),
      sock,
      session: info.session,
      instance: info.instance,
      claude_session_id: process.env.CLAUDE_CODE_SESSION_ID ?? null,
      cwd: process.cwd(),
      started_at: Date.now(),
      last_push_at: null,
      last_push_kind: null,
      last_push_from: null,
    };
    // (The keeper's mark: the hooks ignore this file when the window's keeper is another one, with the same number.)
    if (keepId()) this.reg.keeper = keepId()!;
    this.file = path.join(runDir(), `h-${windowPid()}.json`);
    // A helper that ends in the middle of a write of this file leaves the half-written copy: taken away at its end.
    process.once("exit", () => this.removeOwnTemps());
    if (info.thread) this.reg.thread = info.thread;
    markAwake(info.thread ?? null);
    await this.writeReg();
    const cleanup = () => {
      clearAwake(this.reg.thread ?? null);
      try {
        // (Only while the window is this helper's keeper's: a new keeper with the same number has its own file.)
        if (keeperOwns()) unlinkSync(this.file);
      } catch {
        /* gone */
      }
      try {
        if (process.platform !== "win32") unlinkSync(sock);
      } catch {
        /* gone */
      }
    };
    process.once("exit", cleanup);
    if (WINDOWS) void this.lookUp(codex).catch(() => {});
    return this.reg;
  }

  /** Windows: all parents, and for Codex whether a person sees this window (not codex exec). */
  private async lookUp(codex: boolean): Promise<void> {
    const table = await processesSoon();
    const up = parentsIn(table, windowPid());
    if (!up.length) return;
    this.reg.ancestors = codex ? [...up, CODEX_ON_WINDOWS] : up;
    const agent = codex ? up.map((p) => table.get(p)!.args).find((a) => /(^|\/)codex(\.js)?(\s|$)/.test(a)) : undefined;
    if (agent) this.reg.screen = !withoutScreen(agent, "codex");
    await this.writeReg();
  }

  /** This window has another conversation now, and so another session. */
  async setSession(session: string): Promise<void> {
    if (!this.file || this.reg.session === session) return;
    this.reg = { ...this.reg, session };
    await this.writeReg().catch(() => {});
  }

  /** The agent process named itself (its SessionStart hook): the hooks of another agent around it leave this helper alone. */
  async setAgentPid(pid: number): Promise<void> {
    if (!this.file || this.reg.agent_pid === pid || !this.reg.ancestors.includes(pid)) return;
    this.reg = { ...this.reg, agent_pid: pid };
    await this.writeReg().catch(() => {});
  }

  /** Codex: the conversation this helper serves. */
  async setThread(thread: string | null): Promise<void> {
    if (!this.file || (this.reg.thread ?? null) === thread) return;
    if (codexOwnWindow()) return;
    this.reg = { ...this.reg };
    if (thread === null) delete this.reg.thread;
    else this.reg.thread = thread;
    await this.writeReg().catch(() => {});
  }

  /** Record a push (the hooks use it for the "turn starts within 5 s after a push" rule). */
  async notePush(kind: string, from: string): Promise<void> {
    if (!this.file) return;
    this.reg = { ...this.reg, last_push_at: Date.now(), last_push_kind: kind, last_push_from: from };
    await this.writeReg().catch(() => {});
  }

  private async cleanStale(): Promise<void> {
    // A container shares this folder: its process ids look dead here, so the guard files stay.
    let foreign = false;
    for (const f of (await fs.readdir(runDir()).catch(() => [] as string[])).filter((x) => /^h-\d+\.json$/.test(x))) {
      const r = await readJson<{ space?: unknown }>(path.join(runDir(), f)).catch(() => null);
      foreign ||= r?.space !== undefined && r.space !== pidSpace();
    }
    for (const f of await fs.readdir(runDir()).catch(() => [] as string[])) {
      // A monitor that ended: its file holds the text of short messages.
      const mon = /^monitor-([A-Za-z0-9_-]+)\.pid$/.exec(f);
      if (mon) {
        const pid = Number(await fs.readFile(path.join(runDir(), f), "utf8").catch(() => ""));
        if (!Number.isInteger(pid) || pid < 2 || alive(pid)) continue;
        for (const x of [f, `monitor-${mon[1]}.log`]) await fs.unlink(path.join(runDir(), x)).catch(() => {});
        continue;
      }
      // Codex: a sleeping helper that was killed, and the mark of an awake one (no guarded turn of it is open).
      const left = /^[ziw]-(\d+)$/.exec(f)?.[1] ?? (/^t-/.test(f) && !foreign ? await fs.readFile(path.join(runDir(), f), "utf8").catch(() => "") : "");
      if (Number(left) > 1 && !foreign && !alive(Number(left))) await fs.unlink(path.join(runDir(), f)).catch(() => {});
      // Antigravity CLI: the marks of a window and of its sleeping server that were killed.
      const agy = /^agy(?:sleep)?-(\d+)(?:\.json|\.sock)?$/.exec(f);
      if (agy && !foreign && !alive(Number(agy[1]))) await fs.unlink(path.join(runDir(), f)).catch(() => {});
      const m = /^h-(\d+)\.json$/.exec(f) ?? /^taint-(\d+)(?:-[A-Za-z0-9_-]+)?\.json$/.exec(f) ?? /^sub-(\d+)-[A-Za-z0-9_-]+\.json$/.exec(f);
      if (!m) continue;
      const pid = Number(m[1]);
      if (f.startsWith("h-")) {
        const r = await readJson<{ space?: unknown }>(path.join(runDir(), f)).catch(() => null);
        if (r?.space !== undefined && r.space !== pidSpace()) continue;
      }
      else if (foreign) continue;
      // Codex on Windows has one number for all its windows, and it always runs: a guard file of yesterday is nobody's.
      const old = pid === CODEX_ON_WINDOWS && Date.now() - (await fs.stat(path.join(runDir(), f)).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs > 24 * 3_600_000;
      if (old || !alive(pid)) {
        await fs.unlink(path.join(runDir(), f)).catch(() => {});
        if (f.startsWith("h-")) await fs.unlink(path.join(runDir(), `h-${pid}.sock`)).catch(() => {});
      }
    }
  }

  close(): void {
    this.attached?.destroy();
    this.server?.close();
  }

  /** The copies that this process was writing when it ended (fsutil.ts, writeFileAtomic: "<file>.<process>.<random>.tmp"). */
  private removeOwnTemps(): void {
    if (!this.file) return;
    const mine = `${path.basename(this.file)}.${process.pid}.`;
    try {
      for (const f of readdirSync(path.dirname(this.file))) if (f.startsWith(mine) && f.endsWith(".tmp")) unlinkSync(path.join(path.dirname(this.file), f));
    } catch {
      /* the folder is gone */
    }
  }
}

// ---------------------------------------------------------------- links between my own sessions
//
// Two sessions of the same person that are linked (an own invite link accepted in the other session)
// talk on this computer, never through the relay: the sending helper finds the other session's helper
// in the registry files and writes one line to its socket. When that session is not open, the line
// waits in a file for it (run/queue-<endpoint id>.jsonl) and its helper takes it at start.
// This part has no other imports on purpose: a hook can bundle this file.

/** One message (or the "linked" notice) from another helper of this person. Checked by the receiver. */
export interface LocalMessage {
  event: "LocalMessage";
  /** A ULID: the message id (msg_id for replies and receipts). */
  id: string;
  /** The sending session (endpoint id). */
  from_session: string;
  text?: string;
  reply_to?: string;
  thread?: string;
  hop: number;
  /** The sender's turn handled a message from this contact or hook (its name): the text may come from them. */
  relayed_from?: string;
  /** Not a message: the other session accepted this session's invite link. */
  linked?: true;
  /** Set when the message went into the waiting file. */
  queued_at?: number;
}

/** At most this many messages wait for one closed session (each up to 64 KB). */
export const LOCAL_QUEUE_MAX = 100;

/** The waiting file of one session. The id is checked first: it becomes a file name. */
export function localQueueFile(endpoint: string): string {
  if (!/^[a-z0-9]{1,40}$/.test(endpoint)) throw new Error("not a session id");
  return path.join(runDir(), `queue-${endpoint}.jsonl`);
}

/** The newest live helper (not this process) that serves `session`, or null when that session is not open. */
export async function findHelperFor(session: string, fits: (r: Registry) => boolean = () => true): Promise<Registry | null> {
  let best: Registry | null = null;
  for (const f of await fs.readdir(runDir()).catch(() => [] as string[])) {
    const m = /^h-(\d+)\.json$/.exec(f);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === windowPid() || !alive(pid)) continue;
    let r: Registry;
    try {
      r = JSON.parse(await fs.readFile(path.join(runDir(), f), "utf8")) as Registry;
    } catch {
      continue;
    }
    if (r?.session !== session || (r.space !== undefined && r.space !== pidSpace()) || r.pid !== pid || typeof r.sock !== "string") continue;
    if (!fits(r)) continue;
    if (!best || (r.started_at ?? 0) > (best.started_at ?? 0)) best = r;
  }
  return best;
}

/** Every live helper on this computer (not this process): one for each open session. */
export async function allHelpers(): Promise<Registry[]> {
  const out: Registry[] = [];
  for (const f of await fs.readdir(runDir()).catch(() => [] as string[])) {
    const m = /^h-(\d+)\.json$/.exec(f);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid || !alive(pid)) continue;
    try {
      const r = JSON.parse(await fs.readFile(path.join(runDir(), f), "utf8")) as Registry;
      if ((r.space === undefined || r.space === pidSpace()) && r.pid === pid && typeof r.sock === "string") out.push(r);
    } catch {
      /* a helper that starts or ends now */
    }
  }
  return out;
}

/** The other live helpers of `session` that fit. */
export async function helpersFor(session: string, fits: (r: Registry) => boolean): Promise<Registry[]> {
  const out: Registry[] = [];
  await findHelperFor(session, (r) => {
    if (fits(r)) out.push(r);
    return false;
  });
  return out;
}

/** Write one JSON line to a helper's socket and read its one-line answer. null: no answer in `ms`, or no connection. */
export function askHelper(sock: string, msg: unknown, ms = 5000): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    let buf = "";
    let done = false;
    const c = net.connect(sock);
    c.setEncoding("utf8");
    const finish = (v: Record<string, unknown> | null) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      c.destroy();
      resolve(v);
    };
    const t = setTimeout(() => finish(null), ms);
    c.on("connect", () => c.write(`${JSON.stringify(msg)}\n`));
    c.on("data", (d) => {
      buf += d;
      if (buf.length > 64 * 1024) return finish(null);
      const i = buf.indexOf("\n");
      if (i < 0) return;
      try {
        const v = JSON.parse(buf.slice(0, i)) as unknown;
        finish(v && typeof v === "object" ? (v as Record<string, unknown>) : null);
      } catch {
        finish(null);
      }
    });
    c.on("error", () => finish(null));
    c.on("close", () => finish(null));
  });
}

/** Put a message in the waiting file of a closed session (0600). false: that file is full. */
export async function addToLocalQueue(endpoint: string, msg: LocalMessage): Promise<boolean> {
  const file = localQueueFile(endpoint);
  await fs.mkdir(runDir(), { recursive: true, mode: 0o700 });
  return withLock(`queue-${endpoint}`, async () => {
    const cur = await fs.readFile(file, "utf8").catch(() => "");
    if (cur.split("\n").filter((l) => l.trim()).length >= LOCAL_QUEUE_MAX) return false;
    await fs.appendFile(file, `${JSON.stringify(msg)}\n`, { mode: 0o600 });
    await fs.chmod(file, 0o600).catch(() => {});
    return true;
  });
}

/** Everything that waits for this session, one entry for each line (null: a line that is not JSON). It stays until dropLocalQueue. */
export async function readLocalQueue(endpoint: string): Promise<unknown[]> {
  const file = localQueueFile(endpoint);
  // Nothing waits (the usual case): no lock file at all.
  if (!existsSync(file)) return [];
  const text = await withLock(`queue-${endpoint}`, () => fs.readFile(file, "utf8").catch(() => ""));
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l) as unknown;
      } catch {
        return null;
      }
    });
}

/** The first `n` lines are handled: they go, and lines that came meanwhile stay. */
export async function dropLocalQueue(endpoint: string, n: number): Promise<void> {
  const file = localQueueFile(endpoint);
  await withLock(`queue-${endpoint}`, async () => {
    const rest = (await fs.readFile(file, "utf8").catch(() => "")).split("\n").filter((l) => l.trim()).slice(n);
    if (rest.length) await writeFileAtomic(file, `${rest.join("\n")}\n`);
    else await fs.unlink(file).catch(() => {});
  });
}
