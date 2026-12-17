// The task board: places (2 per session, 3 per computer), the queue with a time estimate, binding a task
// to the peer-task subagent that reads it first, limits, and the marker files the guard looks for.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, promises as fs, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TASK_AGENT, TaskBoard } from "../src/tasks.ts";

let dir: string;
let now = 1_000_000;
const board = (limits = {}) => new TaskBoard({ runDir: () => dir, agentPid: () => process.pid, limits, now: () => now });
const task = (id: string, code = "pl-AAAA-AAAA") => ({ msgId: id, code, name: "Ali", fromSession: "s1", level: "ask" as const, allow: ["npm test"] });
const READ = "mcp__plugin_peerlink_peerlink__read_held";

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "pl-board-"));
  now = 1_000_000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("TaskBoard", () => {
  it("two run per session; the third waits with its place; a marker file (no text) per running task", () => {
    const b = board();
    expect(b.add(task("TASK000001"))).toEqual({ startNow: true, pos: 0, eta_s: 0 });
    expect(b.add(task("TASK000002"))).toEqual({ startNow: true, pos: 0, eta_s: 0 });
    expect(b.add(task("TASK000003"))).toEqual({ startNow: false, pos: 1, eta_s: null });
    const markers = readdirSync(dir).sort();
    expect(markers).toEqual([`task-${process.pid}-TASK000001.json`, `task-${process.pid}-TASK000002.json`]);
    expect(JSON.parse(readFileSync(path.join(dir, markers[0]!), "utf8"))).toEqual({ msg_id: "TASK000001", at: now });
  });

  it("only a peer-task agent binds a task, and only with read_held of an announced task's id; then its calls are counted", () => {
    const b = board();
    b.add(task("TASK000001"));
    expect(b.turn("agent1", "general-purpose", READ, { id: "#TASK000001" })).toEqual({ task: false });
    expect(b.turn("agent1", TASK_AGENT, "Bash", { command: "ls" })).toMatchObject({ task: false, reason: expect.stringContaining("first step must be read_held") });
    expect(b.turn("agent1", TASK_AGENT, READ, { id: "#NOPE000001" })).toMatchObject({ task: false });
    expect(b.turn("agent1", TASK_AGENT, READ, { id: "#TASK000001" })).toEqual({ task: true, from: "Ali", level: "ask", allow: ["npm test"], exposed: false });
    expect(b.get("TASK000001")?.state).toBe("running");
    // Another peer-task agent cannot take the same task.
    expect(b.turn("agent2", TASK_AGENT, READ, { id: "#TASK000001" })).toMatchObject({ task: false });
    // read_held gives the text once, to its own subagent.
    expect(b.mayRead("TASK000001")).toBe(true);
    expect(b.mayRead("TASK000001")).toBe(false);
  });

  it("limits: after a file edit the allowed commands stop; too many calls or too long: denied (the result can still go)", () => {
    const b = board({ maxCalls: 3, maxMs: 60_000 });
    b.add(task("TASK000001"));
    b.turn("a1", TASK_AGENT, READ, { id: "TASK000001" });
    b.used("a1", true, true);
    expect(b.turn("a1", TASK_AGENT, "Bash", {})).toMatchObject({ task: true, allow: [], exposed: true });
    b.turn("a1", TASK_AGENT, "Read", {});
    expect(b.turn("a1", TASK_AGENT, "Read", {})).toMatchObject({ deny: expect.stringContaining("used its 3 tool calls") });
    expect(b.turn("a1", TASK_AGENT, "mcp__plugin_peerlink_peerlink__reply", {})).not.toHaveProperty("deny");
    now += 61_000;
    expect(b.turn("a1", TASK_AGENT, "mcp__plugin_peerlink_peerlink__reply", {})).toMatchObject({ deny: expect.stringContaining("longer than 1 minutes") });
  });

  it("finish: the marker goes, the next waiting task starts, and later waits get a time estimate", () => {
    const b = board({ perSession: 1 });
    b.add(task("TASK000001"));
    expect(b.add(task("TASK000002"))).toMatchObject({ startNow: false, pos: 1 });
    b.turn("a1", TASK_AGENT, READ, { id: "TASK000001" });
    now += 120_000;
    const r = b.finish("a1");
    expect(r.task?.msgId).toBe("TASK000001");
    expect(r.next.map((t) => t.msgId)).toEqual(["TASK000002"]);
    expect(existsSync(path.join(dir, `task-${process.pid}-TASK000001.json`))).toBe(false);
    expect(b.add(task("TASK000003"))).toEqual({ startNow: false, pos: 1, eta_s: 120 });
  });

  it("3 per computer: markers of other live sessions count; markers of dead processes are cleaned up", () => {
    writeFileSync(path.join(dir, `task-${process.pid}-OTHER00001.json`), "{}");
    writeFileSync(path.join(dir, `task-${process.ppid}-OTHER00002.json`), "{}");
    writeFileSync(path.join(dir, "task-999999-DEAD000001.json"), "{}");
    const b = board();
    expect(b.add(task("TASK000001")).startNow).toBe(true);
    expect(b.add(task("TASK000002")).startNow).toBe(false);
    expect(existsSync(path.join(dir, "task-999999-DEAD000001.json"))).toBe(false);
  });

  it("a subagent that never comes or never ends: the task closes by its deadline and the next one starts", () => {
    const b = board({ perSession: 1 });
    b.add(task("TASK000001"));
    b.add(task("TASK000002"));
    now += 11 * 60_000;
    const r = b.expire();
    expect(r.closed.map((t) => t.msgId)).toEqual(["TASK000001"]);
    expect(r.next.map((t) => t.msgId)).toEqual(["TASK000002"]);
  });

  it("a waiting task starts when a place comes free in another session of this computer; its 10 minutes count from its line", () => {
    const other = path.join(dir, `task-${process.pid}-OTHER00001.json`);
    writeFileSync(other, "{}");
    const b = board({ perComputer: 1 });
    expect(b.add(task("TASK000001")).startNow).toBe(false);
    now += 11 * 60_000;
    expect(b.expire()).toEqual({ closed: [], next: [] });
    rmSync(other);
    expect(b.expire().next.map((t) => t.msgId)).toEqual(["TASK000001"]);
    expect(b.expire().closed).toEqual([]); // not closed at once, although it arrived 11 minutes ago
  });

  it("tasks turned off: a waiting task closes, one that runs can only send its result, and a new one does not bind", () => {
    let on = true;
    const b = new TaskBoard({ runDir: () => dir, agentPid: () => process.pid, limits: { perSession: 2 }, now: () => now, allowed: () => on });
    b.add(task("TASK000001"));
    b.add(task("TASK000002"));
    b.add(task("TASK000003"));
    b.turn("a1", TASK_AGENT, READ, { id: "TASK000001" });
    on = false;
    expect(b.turn("a1", TASK_AGENT, "Bash", { command: "ls" })).toMatchObject({ task: true, deny: expect.stringContaining("turned tasks off for Ali") });
    expect(b.turn("a1", TASK_AGENT, "mcp__plugin_peerlink_peerlink__reply", {})).not.toHaveProperty("deny");
    expect(b.turn("a2", TASK_AGENT, READ, { id: "TASK000002" })).toMatchObject({ task: false, reason: expect.stringContaining("are off now") });
    expect(b.expire().closed.map((t) => t.msgId)).toEqual(["TASK000002", "TASK000003"]);
    expect(b.get("TASK000001")?.state).toBe("running");
  });

  it("dropStale: markers that an earlier helper of this agent left go; its own and other processes' stay", () => {
    writeFileSync(path.join(dir, `task-${process.pid}-STALE00001.json`), "{}");
    writeFileSync(path.join(dir, `task-${process.ppid}-OTHER00002.json`), "{}");
    const b = board();
    b.add(task("TASK000001"));
    b.dropStale();
    expect(readdirSync(dir).sort()).toEqual([`task-${process.pid}-TASK000001.json`, `task-${process.ppid}-OTHER00002.json`].sort());
  });

  it("6 tasks per hour per contact", () => {
    const b = board({ perSession: 10, perComputer: 10 });
    for (let i = 1; i <= 6; i++) b.add(task(`TASK00000${i}`));
    expect(b.overHourly("pl-AAAA-AAAA")).toBe(true);
    expect(b.overHourly("pl-BBBB-BBBB")).toBe(false);
    now += 3_600_001;
    expect(b.overHourly("pl-AAAA-AAAA")).toBe(false);
  });
});
void fs;
