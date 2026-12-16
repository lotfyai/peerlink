// The link between the plugin hooks and the helper of the SAME session.
//
// Claude Code starts the helper (directly, or through npx/sh), so the Claude
// Code process is one of the helper's ancestors. Hook commands get CLAUDE_PID
// from Claude Code. The helper writes a small registry file with its ancestor
// chain and the path of its local socket; a hook finds the entry whose
// ancestors contain its CLAUDE_PID, connects, sends one line, and exits.
// The MCP server's own CLAUDE_PID variable is NOT used: it is inherited from
// whatever started Claude Code and can name another process.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, promises as fs, readFileSync, unlinkSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ensureHome, peerlinkHome, writeFileAtomic } from "./fsutil.ts";

const run = promisify(execFile);

export interface HookSignal {
  event: "SessionStart" | "UserPromptSubmit" | "Stop" | "Notification" | "SessionEnd" | string;
  session_id?: string;
  /** RunCommand: the exact words the user typed (the hook fast path). */
  args?: string;
  /** msg_id attributes of peerlink channel tags found in the prompt. */
  msg_ids?: string[];
  /** The prompt had text besides channel tags: the user typed it. */
  user_typed?: boolean;
  notification_type?: string;
  reason?: string;
  source?: string;
  /** msg_ids is exact (possibly empty): do not fall back to "every pushed message". */
  exact?: boolean;
  /** "Pull" (hooks of tier 2 agents): the hook event to apply after the pull. */
  then?: string;
  /** UserPromptSubmit / Turn: the hook found a peer or webhook message in this turn. */
  tainted?: boolean;
  /** UserPromptSubmit: the prompt carries lines from peerlink's monitor. */
  monitor?: boolean;
  /** Who that message came from. */
  from?: string;
  /** Who the messages of this turn came from (contact codes, hook names), for the approval level. */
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
  ancestors: number[];
  sock: string;
  session: string;
  instance: string;
  claude_session_id: string | null;
  /** Working folder: an agent's plugin that serves many folders (OpenCode) picks its helper by it. */
  cwd: string;
  started_at: number;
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
export async function processAncestors(pid = process.pid): Promise<number[]> {
  if (process.platform === "win32") return [process.ppid];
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
    let p = parent.get(pid) ?? process.ppid;
    while (p && p > 1 && out.length < 16 && !out.includes(p)) {
      out.push(p);
      p = parent.get(p) ?? 0;
    }
    return out;
  } catch {
    return [process.ppid];
  }
}

export function runDir(): string {
  return path.join(peerlinkHome(), "run");
}

export function socketPath(pid = process.pid): string {
  if (process.platform === "win32") return `\\\\.\\pipe\\peerlink-${createHash("sha256").update(peerlinkHome()).digest("hex").slice(0, 8)}-${pid}`;
  const p = path.join(runDir(), `h-${pid}.sock`);
  // Unix socket paths are limited to about 104 bytes: then a private folder (0700) in the temp folder.
  return p.length < 100 ? p : path.join(privateSockDir(), `h-${pid}.sock`);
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
  /** A plugin that stays connected and receives events (OpenCode). One at a time; a new one replaces the old. */
  private attached: net.Socket | null = null;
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
  tellTaint(from: string, hook: string | null): void {
    const c = this.attached;
    if (c && !c.destroyed) c.write(`${JSON.stringify({ type: "taint", from, hook })}\n`);
  }

  /** Give one event to the attached plugin. Not attached, or no answer in 5 s: ok=false. */
  inject(text: string, meta: Record<string, string>): Promise<InjectResult> {
    const c = this.attached;
    if (!c || c.destroyed) return Promise.resolve({ ok: false, reason: "no plugin attached" });
    const id = String(this.nextId++);
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, reason: "plugin did not answer" });
      }, 5000);
      this.pending.set(id, (r) => {
        clearTimeout(t);
        resolve(r);
      });
      c.write(`${JSON.stringify({ type: "inject", id, text, meta })}\n`);
    });
  }

  private handle(c: net.Socket): void {
    let buf = "";
    let first = true;
    let persistent = false;
    c.setTimeout(2000, () => {
      if (!persistent) c.destroy();
    });
    c.on("data", (d) => {
      buf += d.toString();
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
        let r: unknown;
        try {
          r = this.onSignal(msg as unknown as HookSignal);
        } catch {
          /* ignore */
        }
        if (!persistent) {
          void Promise.resolve(r)
            .catch(() => undefined)
            .then((v) => c.end(v === undefined ? "ok\n" : `${JSON.stringify(v)}\n`));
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

  async start(info: { session: string; instance: string }): Promise<Registry> {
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
    this.reg = {
      pid: process.pid,
      ancestors: await processAncestors(),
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
    this.file = path.join(runDir(), `h-${process.pid}.json`);
    await writeFileAtomic(this.file, JSON.stringify(this.reg));
    const cleanup = () => {
      try {
        unlinkSync(this.file);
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
    return this.reg;
  }

  /** Record a push (the hooks use it for the "turn starts within 5 s after a push" rule). */
  async notePush(kind: string, from: string): Promise<void> {
    if (!this.file) return;
    this.reg = { ...this.reg, last_push_at: Date.now(), last_push_kind: kind, last_push_from: from };
    await writeFileAtomic(this.file, JSON.stringify(this.reg)).catch(() => {});
  }

  private async cleanStale(): Promise<void> {
    for (const f of await fs.readdir(runDir()).catch(() => [] as string[])) {
      const m = /^h-(\d+)\.json$/.exec(f) ?? /^taint-(\d+)\.json$/.exec(f);
      if (!m) continue;
      const pid = Number(m[1]);
      if (!alive(pid)) {
        await fs.unlink(path.join(runDir(), f)).catch(() => {});
        if (f.startsWith("h-")) await fs.unlink(path.join(runDir(), `h-${pid}.sock`)).catch(() => {});
      }
    }
  }

  close(): void {
    this.attached?.destroy();
    this.server?.close();
  }
}
