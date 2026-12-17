// Peer tasks end to end with real helpers and a real local relay. Claude Code (Sara, monitor mode): a task
// runs in its own peer-task subagent: the main thread gets a line with no text, cannot read the task, and
// the subagent binds on its first read_held (as the guard asks the helper: TaskTurn), reads it once, sends
// one result at the sender's level, and ends (SubagentStop). Codex: the main thread does the task itself,
// and its turn carries the task's rules.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, promises as fs, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";

let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];
const READ = "mcp__plugin_peerlink_peerlink__read_held";

async function person(label: string, display: string, agent: string, extra: Record<string, string> = {}): Promise<{ p: Peer; home: string }> {
  const home = await newHome(label);
  homes.push(home);
  initIdentity(home, relay.url, display);
  const dir = path.join(`${home}-projects`, "app");
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(home, "", { PEERLINK_AGENT: agent, PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, ...extra });
  peers.push(p);
  return { p, home };
}
const cmd = (p: Peer, args: string) => p.call("command", { args });
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v).slice(0, 400)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
type Outgoing = { id: string; task?: boolean; timeline?: Array<{ state: string; pos?: number }>; result?: { preview: string } };
const outgoing = async (home: string): Promise<Outgoing[]> => (JSON.parse(await fs.readFile(path.join(home, "state.json"), "utf8")) as { outgoing?: Outgoing[] }).outgoing ?? [];
const states = async (home: string, id: string) => ((await outgoing(home)).find((o) => o.id === id)?.timeline ?? []).map((t) => t.state);

beforeAll(async () => {
  relay = await startRelay();
}, 60_000);

afterAll(async () => {
  for (const p of peers) await p.close();
  await relay?.dispose();
  for (const h of homes) {
    await fs.rm(h, { recursive: true, force: true });
    await fs.rm(`${h}-projects`, { recursive: true, force: true });
  }
});

describe("peer tasks, Claude Code receiver (one background subagent per task)", () => {
  it("line with no text; main thread cannot read it; the peer-task subagent binds, reads once, replies at the sender's level; receipts; queue", async () => {
    const ali = await person("tf-ali", "Ali", "claude-code");
    const sara = await person("tf-sara", "Sara", "claude-code", { PEERLINK_DELIVERY: "monitor" });
    // Claude Code tells Sara's helper its process id (SessionStart): task markers are named by it.
    await sara.p.signal({ event: "SessionStart", session_id: "sara-session", claude_pid: process.pid });
    const inv = await cmd(ali.p, "invite sara");
    expect((await cmd(sara.p, `accept ${String(inv.data.link)}`)).isError).toBe(false);
    await shareBoth(ali.p, "sara", sara.p, "ali");
    await until(() => cmd(ali.p, "status").then((r) => String(r.data.say)), (s) => /sara\//i.test(s));
    // Sara lets Ali send tasks (her own turn).
    await sara.p.signal({ event: "UserPromptSubmit", user_typed: true });
    expect(String((await cmd(sara.p, "tasks on ali")).data.say)).toMatch(/Ali/);
    await sara.p.signal({ event: "Stop" });
    // Ali sends a task (the first message to Sara asks once).
    await ali.p.signal({ event: "UserPromptSubmit", user_typed: true });
    let r = await cmd(ali.p, "task sara: run the payment tests");
    if (r.data.status === "needs_confirmation") {
      await new Promise((res) => setTimeout(res, 5)); // the yes is typed after the question
      await ali.p.signal({ event: "UserPromptSubmit", user_typed: true });
      r = await cmd(ali.p, "yes");
    }
    const id = String(r.data.msg_id);
    expect(id, r.text).toMatch(/^[0-9A-Z]{26}$/);
    const ref = id.slice(-8);
    // Sara's helper: a marker for the guard (no text), and the task waits for its subagent.
    const marker = path.join(sara.home, "run", `task-${process.pid}-${id}.json`);
    await until(async () => existsSync(marker), Boolean);
    expect(await fs.readFile(marker, "utf8")).not.toContain("payment");
    await until(() => states(ali.home, id), (s) => s.includes("delivered"));
    // The main thread cannot read a task: it must hand it to a peer-task subagent.
    const main = await sara.p.call("read_held", { id: `#${ref}` });
    expect(main.isError).toBe(true);
    expect(main.text).toContain('start it with the Agent tool (subagent_type "peerlink:peer-task"');
    // Another kind of subagent cannot take it; the peer-task subagent binds with read_held of the id.
    expect(await sara.p.signal({ event: "TaskTurn", agent_id: "agentOther1", agent_type: "general-purpose", tool: READ, tool_input: { id: `#${ref}` } })).toEqual({ task: false });
    const bound = await sara.p.signal({ event: "TaskTurn", agent_id: "agentTask01", agent_type: "peerlink:peer-task", tool: READ, tool_input: { id: `#${ref}` } });
    expect(bound).toMatchObject({ task: true, from: "Ali", level: "ask", allow: [] });
    await until(() => states(ali.home, id), (s) => s.includes("started"));
    // The subagent reads its task once; the main thread's turn stays clean.
    const read = await sara.p.call("read_held", { id: `#${ref}` });
    expect(read.isError, read.text).toBe(false);
    expect(read.text).toContain("run the payment tests");
    expect((await sara.p.signal({ event: "TurnState" })) as { tainted: boolean }).toMatchObject({ tainted: false });
    // Once: a second read gets nothing of it.
    expect((await sara.p.call("read_held", { id: `#${ref}` })).text).not.toContain("payment");
    // The result: at "ask" it waits for Sara's yes (the task's level, not the main thread's).
    const res = await sara.p.call("reply", { msg_id: id, text: "all 42 payment tests are green" });
    expect(res.data.status).toBe("needs_confirmation");
    await sara.p.signal({ event: "SubagentStop", agent_id: "agentTask01", agent_type: "peerlink:peer-task" });
    expect(existsSync(marker)).toBe(false);
    // Ali sees that the result waits for Sara's OK, not that the task is over.
    await until(() => states(ali.home, id), (s) => s.at(-1) === "waiting_approval");
    // Sara sees the subagent's end (its result guards the main turn), then types yes.
    const tn = (await sara.p.signal({ event: "UserPromptSubmit", agent_ids: ["agentTask01"], user_typed: false })) as { tainted: boolean; from: string };
    expect(tn).toMatchObject({ tainted: true, from: "Ali" });
    await sara.p.signal({ event: "Stop" });
    await new Promise((res) => setTimeout(res, 5));
    await sara.p.signal({ event: "UserPromptSubmit", user_typed: true });
    expect(String((await cmd(sara.p, "yes")).data.say)).toMatch(/^Sent\./);
    const o = await until(async () => (await outgoing(ali.home)).find((x) => x.id === id), (x) => Boolean(x?.result));
    expect(o?.result?.preview).toBe("all 42 payment tests are green");
    expect(o?.timeline?.map((t) => t.state)).toContain("replied");
    // The sender's task-watch subagent (wait_task): the result, and done.
    const w = await ali.p.call("wait_task", { id: `#${ref}` });
    expect(w.data).toMatchObject({ state: "replied", done: true, result: "all 42 payment tests are green" });
    expect(String(w.data.say)).toBe("Sara's result: all 42 payment tests are green");
  }, 90_000);

  it("a busy computer: the third task waits, and its sender sees its place in line", async () => {
    const ali = await person("tq-ali", "Ali", "claude-code");
    const sara = await person("tq-sara", "Sara", "claude-code", { PEERLINK_DELIVERY: "monitor" });
    await sara.p.signal({ event: "SessionStart", session_id: "sara-q", claude_pid: process.pid });
    const inv = await cmd(ali.p, "invite sara");
    await cmd(sara.p, `accept ${String(inv.data.link)}`);
    await shareBoth(ali.p, "sara", sara.p, "ali");
    await until(() => cmd(ali.p, "status").then((r) => String(r.data.say)), (s) => /sara\//i.test(s));
    await sara.p.signal({ event: "UserPromptSubmit", user_typed: true });
    await cmd(sara.p, "tasks on ali");
    await sara.p.signal({ event: "Stop" });
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      await ali.p.signal({ event: "UserPromptSubmit", user_typed: true });
      let r = await cmd(ali.p, `task sara: job ${n}`);
      if (r.data.status === "needs_confirmation") {
        await new Promise((res) => setTimeout(res, 5));
        await ali.p.signal({ event: "UserPromptSubmit", user_typed: true });
        r = await cmd(ali.p, "yes");
      }
      ids.push(String(r.data.msg_id));
    }
    const o = await until(async () => (await outgoing(ali.home)).find((x) => x.id === ids[2]), (x) => Boolean(x?.timeline?.some((t) => t.state === "queued")));
    expect(o?.timeline?.find((t) => t.state === "queued")?.pos).toBe(1);
    expect(readdirSync(path.join(sara.home, "run")).filter((f) => f.startsWith(`task-${process.pid}-`))).toHaveLength(2);
  }, 90_000);
});

describe("the sender in Claude Code: the task goes out on the fast path, and the model starts the task-watch row", () => {
  it("the hook shows the answer (systemMessage) and gives the model one step: the task-watch agent with the id", async () => {
    const { spawn } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
    const ali = await person("tw-ali", "Ali", "claude-code");
    const sara = await person("tw-sara", "Sara", "claude-code", { PEERLINK_DELIVERY: "monitor" });
    const inv = await cmd(ali.p, "invite sara");
    await cmd(sara.p, `accept ${String(inv.data.link)}`);
    await shareBoth(ali.p, "sara", sara.p, "ali");
    await until(() => cmd(ali.p, "status").then((r) => String(r.data.say)), (s) => /sara\//i.test(s));
    // The first message to Sara asks once; after that a task goes at once.
    await ali.p.signal({ event: "UserPromptSubmit", user_typed: true });
    const first = await cmd(ali.p, "message sara: hello");
    if (first.data.status === "needs_confirmation") {
      await new Promise((res) => setTimeout(res, 5));
      await ali.p.signal({ event: "UserPromptSubmit", user_typed: true });
      await cmd(ali.p, "yes");
    }
    await ali.p.signal({ event: "Stop" });
    const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "UserPromptSubmit"], {
      env: { ...process.env, PEERLINK_HOME: ali.home, CLAUDE_PID: String(process.pid), PEERLINK_TEST_CLAUDE_ARGS: "" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.end(JSON.stringify({ session_id: "ali-s", hook_event_name: "UserPromptSubmit", prompt: "task sara: run the payment tests" }));
    await new Promise((r) => child.on("exit", r));
    const o = JSON.parse(out) as { decision?: string; systemMessage: string; hookSpecificOutput: { additionalContext: string } };
    expect(o.decision).toBeUndefined();
    expect(o.systemMessage).toMatch(/^Task sent\. Sara.s session got it\./);
    expect(o.hookSpecificOutput.additionalContext).toMatch(/peerlink already sent this task \(#[0-9A-Z]{8}\); never send it again\. Call the Agent tool once: subagent_type "peerlink:task-watch"/);
  }, 90_000);
});

describe("Claude Code cannot run a task in the background yet: it arrives as a normal message", () => {
  it("no SessionStart yet (no process id for the task markers): a message with one line saying why, never a task line", async () => {
    const ali = await person("tn-ali", "Ali", "claude-code");
    const sara = await person("tn-sara", "Sara", "claude-code", { PEERLINK_DELIVERY: "monitor" });
    const inv = await cmd(ali.p, "invite sara");
    await cmd(sara.p, `accept ${String(inv.data.link)}`);
    await shareBoth(ali.p, "sara", sara.p, "ali");
    await until(() => cmd(ali.p, "status").then((r) => String(r.data.say)), (s) => /sara\//i.test(s));
    await sara.p.signal({ event: "UserPromptSubmit", user_typed: true });
    await cmd(sara.p, "tasks on ali");
    await sara.p.signal({ event: "Stop" });
    await ali.p.signal({ event: "UserPromptSubmit", user_typed: true });
    let r = await cmd(ali.p, "task sara: check the logs");
    if (r.data.status === "needs_confirmation") {
      await new Promise((res) => setTimeout(res, 5));
      await ali.p.signal({ event: "UserPromptSubmit", user_typed: true });
      r = await cmd(ali.p, "yes");
    }
    // A hook reached the helper (so it may read messages), but no SessionStart: no process id for task markers.
    await sara.p.signal({ event: "Stop" });
    const read = await until(() => sara.p.call("read_held", {}), (x) => String(x.text).includes("check the logs"));
    expect(read.text).toContain("This session could not run Ali's task in the background yet, so it came as a message.");
    expect(read.text).not.toContain("This is your task");
    expect(readdirSync(path.join(sara.home, "run")).filter((f) => f.startsWith("task-"))).toEqual([]);
  }, 90_000);
});

describe("peer tasks, Codex receiver (the main thread does the task)", () => {
  it("a task line with no text; read_held gives it to the main thread with its rules (task, allowed commands)", async () => {
    const ali = await person("tc-ali", "Ali", "claude-code");
    // A fake codex that takes each line (codex queue).
    const bin = await fs.mkdtemp(path.join(os.tmpdir(), "pl-fake-codex-"));
    const log = path.join(bin, "log");
    await fs.writeFile(path.join(bin, "codex"), `#!/bin/sh\necho "$@" >> '${log}'\n`, { mode: 0o755 });
    const cx = await person("tc-cx", "Codex Sara", "codex", { PEERLINK_CODEX_BIN: path.join(bin, "codex"), PEERLINK_DELIVERY: "" });
    await cx.p.signal({ event: "SessionStart", session_id: "thread-cx" });
    const inv = await cmd(ali.p, "invite sara");
    await cmd(cx.p, `accept ${String(inv.data.link)}`);
    await shareBoth(ali.p, "sara", cx.p, "ali");
    await until(() => cmd(ali.p, "status").then((r) => String(r.data.say)), (s) => /Codex Sara|sara\//i.test(s));
    await cx.p.signal({ event: "UserPromptSubmit", user_typed: true });
    await cmd(cx.p, "tasks on ali");
    await cmd(cx.p, "allow ali to run: npm test");
    await cx.p.signal({ event: "Stop" });
    await ali.p.signal({ event: "UserPromptSubmit", user_typed: true });
    let r = await cmd(ali.p, "task sara: run npm test");
    if (r.data.status === "needs_confirmation") {
      await new Promise((res) => setTimeout(res, 5)); // the yes is typed after the question
      await ali.p.signal({ event: "UserPromptSubmit", user_typed: true });
      r = await cmd(ali.p, "yes");
    }
    const id = String(r.data.msg_id);
    expect(id, r.text).toMatch(/^[0-9A-Z]{26}$/);
    // Codex gets the line through `codex queue` (fake here): the line has no task text.
    const line = await until(async () => fs.readFile(log, "utf8").catch(() => ""), (t) => t.includes("task from Ali"));
    expect(line).not.toContain("run npm test");
    // Codex starts its turn a moment after the line: the task must still be there.
    await new Promise((res) => setTimeout(res, 400));
    const read = await cx.p.call("read_held", { id: `#${id.slice(-8)}` });
    expect(read.isError, read.text).toBe(false);
    expect(read.text).toContain("run npm test");
    const turn = (await cx.p.signal({ event: "TurnState" })) as { tainted: boolean; task: boolean; allow: string[] };
    expect(turn).toMatchObject({ tainted: true, task: true, allow: ["npm test"] });
  }, 90_000);
});
