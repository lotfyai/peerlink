// Peer tasks in Claude Code: each task from another person runs in its own background subagent
// ("peerlink:peer-task"), with its own guard state, like a local subagent. This board keeps the tasks of
// one session: the queue, the free places (2 per session, 3 per computer), the binding of a task to the
// subagent that reads it, its limits (time, tool calls), and a time estimate for tasks that wait.
//
// The guard asks the helper about every tool call of a task subagent (TaskTurn); the helper answers from
// this board. Marker files run/task-<agent pid>-<msg id>.json tell the guard's first (shell) step that a
// task waits or runs, so it starts the full guard; they hold no task text.
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export const TASK_AGENT = "peerlink:peer-task";

export interface TaskLimits {
  perSession: number;
  perComputer: number;
  maxCalls: number;
  maxMs: number;
  perHourPerContact: number;
}

/** Owner-approved defaults (reversible). */
export const TASK_LIMITS: TaskLimits = { perSession: 2, perComputer: 3, maxCalls: 150, maxMs: 20 * 60_000, perHourPerContact: 6 };

export interface PeerTask {
  msgId: string;
  /** Sender's code and display name. */
  code: string;
  name: string;
  /** The sender's session (for receipts and the result). */
  fromSession: string | null;
  /** "auto" (no questions) or "ask"; exact shell commands allowed at "ask". */
  level: "ask" | "auto";
  allow: string[];
  state: "waiting" | "announced" | "running" | "done";
  agentId?: string;
  arrivedAt: number;
  announcedAt?: number;
  startedAt?: number;
  deadline?: number;
  calls: number;
  exposed: boolean;
  wrote: boolean;
  reads: number;
}

const RESULT_TOOL = /__reply$/;

export interface TurnAnswer {
  task: true;
  from: string;
  level: "ask" | "auto";
  allow: string[];
  exposed: boolean;
  deny?: string;
}

const ID = /^[0-9A-Za-z]{6,40}$/;

export class TaskBoard {
  private tasks = new Map<string, PeerTask>();
  /** Lengths of finished tasks (ms), for the estimate. */
  private durations: number[] = [];
  private arrivals: Array<{ code: string; at: number }> = [];

  constructor(
    private readonly opts: {
      runDir: () => string;
      agentPid: () => number | null;
      limits?: Partial<TaskLimits>;
      now?: () => number;
      /** Are tasks (still) on for this contact? The owner can turn them off, or block the contact, while tasks wait or run. */
      allowed?: (code: string) => boolean;
    },
  ) {}

  private allowed(code: string): boolean {
    return this.opts.allowed ? this.opts.allowed(code) : true;
  }

  private get limits(): TaskLimits {
    return { ...TASK_LIMITS, ...(this.opts.limits ?? {}) };
  }
  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  get(msgId: string): PeerTask | undefined {
    return this.tasks.get(msgId);
  }
  byAgent(agentId: string): PeerTask | undefined {
    for (const t of this.tasks.values()) if (t.agentId === agentId) return t;
    return undefined;
  }
  list(): PeerTask[] {
    return [...this.tasks.values()];
  }

  /** Too many tasks from this contact in the last hour (the 7th waits as a plain message). */
  overHourly(code: string): boolean {
    const hour = this.now() - 3_600_000;
    this.arrivals = this.arrivals.filter((a) => a.at > hour);
    return this.arrivals.filter((a) => a.code === code).length >= this.limits.perHourPerContact;
  }

  /**
   * A new task. Returns whether it can start now (then its line is announced) or waits, with its place in
   * line (1 = next) and an estimate in seconds (null: no finished task yet to measure).
   */
  add(t: Omit<PeerTask, "state" | "arrivedAt" | "calls" | "exposed" | "wrote" | "reads">): { startNow: boolean; pos: number; eta_s: number | null } {
    if (!ID.test(t.msgId)) throw new Error("bad task id");
    const task: PeerTask = { ...t, state: "waiting", arrivedAt: this.now(), calls: 0, exposed: false, wrote: false, reads: 0 };
    this.tasks.set(t.msgId, task);
    this.arrivals.push({ code: t.code, at: task.arrivedAt });
    if (this.freePlace()) {
      this.announce(task);
      return { startNow: true, pos: 0, eta_s: 0 };
    }
    const pos = this.waiting().indexOf(task) + 1;
    return { startNow: false, pos, eta_s: this.estimate(pos) };
  }

  private waiting(): PeerTask[] {
    return this.list()
      .filter((t) => t.state === "waiting")
      .sort((a, b) => a.arrivedAt - b.arrivedAt);
  }
  private active(): PeerTask[] {
    return this.list().filter((t) => t.state === "announced" || t.state === "running");
  }

  /** A free place: fewer than 2 tasks of this session and fewer than 3 on this computer run or wait for their subagent. */
  private freePlace(): boolean {
    if (this.active().length >= this.limits.perSession) return false;
    return this.computerActive() < this.limits.perComputer;
  }

  /** Tasks of all sessions on this computer (marker files of live agent processes). */
  private computerActive(): number {
    let n = 0;
    try {
      for (const f of readdirSync(this.opts.runDir())) {
        const m = /^task-(\d+)-[0-9A-Za-z]+\.json$/.exec(f);
        if (!m) continue;
        try {
          process.kill(Number(m[1]), 0);
          n++;
        } catch {
          // A marker of an agent process that is gone: clean it up.
          try {
            unlinkSync(path.join(this.opts.runDir(), f));
          } catch {
            /* gone */
          }
        }
      }
    } catch {
      /* no run folder yet */
    }
    return n;
  }

  /** Seconds until the task at this place starts: the median task length, times its place (rounded). */
  private estimate(pos: number): number | null {
    if (!this.durations.length) return null;
    const s = [...this.durations].sort((a, b) => a - b);
    const median = s[Math.floor(s.length / 2)]!;
    return Math.round((median * pos) / 1000);
  }

  private markerFile(t: PeerTask): string | null {
    const pid = this.opts.agentPid();
    return pid ? path.join(this.opts.runDir(), `task-${pid}-${t.msgId}.json`) : null;
  }

  private announce(t: PeerTask): void {
    t.state = "announced";
    t.announcedAt = this.now();
    const f = this.markerFile(t);
    if (!f) return;
    try {
      mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
      // Only the id and a time: the task text never lands in a file the guard reads.
      writeFileSync(f, JSON.stringify({ msg_id: t.msgId, at: this.now() }), { mode: 0o600 });
    } catch {
      /* the guard then decides as for any subagent */
    }
  }

  /**
   * The guard asks about one tool call of a subagent. The first call of a peer-task subagent must be
   * read_held with the id of an announced task: that binds the task to it. Every later call of that
   * subagent is counted against the task's limits. null: this subagent runs no task.
   */
  turn(agentId: string, agentType: string | null, tool: string, toolInput: Record<string, unknown>): TurnAnswer | { task: false; reason?: string } {
    let t = this.byAgent(agentId);
    if (!t) {
      if (agentType !== TASK_AGENT) return { task: false };
      const id = typeof toolInput.id === "string" ? toolInput.id.trim().replace(/^#/, "") : "";
      const own = /^mcp__(?:plugin_peerlink_peerlink|peerlink)__read_held$/.test(tool);
      // The line shows the last 8 characters of the id ("#AB12CD34"): find the task by its end too.
      const cand = own && ID.test(id) ? (this.tasks.get(id) ?? this.list().find((x) => id.length >= 6 && x.msgId.endsWith(id))) : undefined;
      if (!cand || cand.state !== "announced")
        return { task: false, reason: "peerlink guard: this peer-task agent has no task yet. Its first step must be read_held with the id from a \"peerlink: task from\" line." };
      if (!this.allowed(cand.code)) return { task: false, reason: `peerlink guard: tasks from ${cand.name} are off now, so this task does not start. End, and say so in one line.` };
      t = cand;
      t.agentId = agentId;
      t.state = "running";
      t.startedAt = this.now();
      t.deadline = t.startedAt + this.limits.maxMs;
    }
    if (t.state !== "running") return { task: false, reason: "peerlink guard: this task has ended." };
    t.calls++;
    const base: TurnAnswer = { task: true, from: t.name, level: t.level, allow: t.wrote ? [] : t.allow, exposed: t.exposed };
    if (!this.allowed(t.code) && !RESULT_TOOL.test(tool))
      return { ...base, deny: `peerlink guard: the user turned tasks off for ${t.name}, so this task stops here. Send one short result with reply (what is done, what is not), and end.` };
    if (this.now() > (t.deadline ?? Infinity)) return { ...base, deny: `peerlink guard: ${t.name}'s task ran longer than ${Math.round(this.limits.maxMs / 60_000)} minutes, so its tool calls are blocked. Send the result now with reply.` };
    if (t.calls > this.limits.maxCalls && !RESULT_TOOL.test(tool))
      return { ...base, deny: `peerlink guard: ${t.name}'s task used its ${this.limits.maxCalls} tool calls, so more are blocked. Send the result now with reply.` };
    return base;
  }

  /** The guard allowed a call that read data or ran a command (exposed), or wrote a file (wrote). */
  used(agentId: string, exposed: boolean, wrote: boolean): void {
    const t = this.byAgent(agentId);
    if (!t) return;
    if (exposed) t.exposed = true;
    // After a file edit the allowed commands stop (an edit can change what a command runs), as for webhooks.
    if (wrote) t.wrote = true;
  }

  /** read_held for a task: only its own subagent, once. */
  mayRead(msgId: string): boolean {
    const t = this.tasks.get(msgId);
    if (!t || t.state !== "running" || t.reads > 0) return false;
    t.reads++;
    return true;
  }

  /** The subagent ended: the task is done; the next waiting tasks that fit are announced and returned. */
  finish(agentId: string): { task: PeerTask | null; next: PeerTask[] } {
    const t = this.byAgent(agentId);
    if (!t) return { task: null, next: [] };
    return { task: this.close(t), next: this.startWaiting() };
  }

  /**
   * On a timer: a task whose subagent never ended is closed by its deadline; one whose subagent never came is
   * closed after 10 minutes (from its line); waiting tasks whose contact's tasks are off now are closed too.
   * Then the next ones start (also when a place came free in another session of this computer).
   */
  expire(): { closed: PeerTask[]; next: PeerTask[] } {
    const now = this.now();
    const closed: PeerTask[] = [];
    for (const t of this.list()) {
      const late = (t.state === "running" && now > (t.deadline ?? Infinity) + 60_000) || (t.state === "announced" && now - (t.announcedAt ?? t.arrivedAt) > 10 * 60_000);
      const off = (t.state === "waiting" || t.state === "announced") && !this.allowed(t.code);
      if (late || off) closed.push(this.close(t));
    }
    return { closed, next: this.startWaiting() };
  }

  /** Marker files of this agent process that no task of this board has (an earlier helper left them): they would hold places. */
  dropStale(): void {
    const pid = this.opts.agentPid();
    if (!pid) return;
    try {
      for (const f of readdirSync(this.opts.runDir())) {
        const m = /^task-(\d+)-([0-9A-Za-z]+)\.json$/.exec(f);
        if (!m || Number(m[1]) !== pid || this.tasks.has(m[2]!)) continue;
        try {
          unlinkSync(path.join(this.opts.runDir(), f));
        } catch {
          /* gone */
        }
      }
    } catch {
      /* no run folder yet */
    }
  }

  private close(t: PeerTask): PeerTask {
    if (t.startedAt) this.durations = [...this.durations, this.now() - t.startedAt].slice(-20);
    t.state = "done";
    const f = this.markerFile(t);
    if (f) {
      try {
        unlinkSync(f);
      } catch {
        /* gone */
      }
    }
    // Keep a done task for a while (its result and the main thread's guard need it).
    setTimeout(() => this.tasks.delete(t.msgId), 60 * 60_000).unref?.();
    return t;
  }

  private startWaiting(): PeerTask[] {
    const out: PeerTask[] = [];
    for (const t of this.waiting()) {
      if (!this.freePlace()) break;
      this.announce(t);
      out.push(t);
    }
    return out;
  }

  /** Places in line now (for "queued" receipts after a change). */
  positions(): Array<{ task: PeerTask; pos: number; eta_s: number | null }> {
    return this.waiting().map((task, i) => ({ task, pos: i + 1, eta_s: this.estimate(i + 1) }));
  }

  /** Remove every marker of this session (the helper stops). */
  clear(): void {
    for (const t of this.list()) {
      const f = this.markerFile(t);
      if (f)
        try {
          unlinkSync(f);
        } catch {
          /* gone */
        }
    }
  }
}

/** Is this marker file's agent process alive? (for tests and doctor) */
export function liveMarkers(runDir: string): string[] {
  try {
    return readdirSync(runDir).filter((f) => {
      const m = /^task-(\d+)-[0-9A-Za-z]+\.json$/.exec(f);
      if (!m) return false;
      try {
        process.kill(Number(m[1]), 0);
        return JSON.parse(readFileSync(path.join(runDir, f), "utf8")) !== null;
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}
