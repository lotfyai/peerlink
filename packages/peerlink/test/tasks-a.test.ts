// Peer tasks, part A: the sender side ("task <name>: <text>", the outgoing record, the result), the
// receiver's opt-in per contact ("tasks on <name>", off by default), the allowed commands in
// approval.json, the "tasks" list, and the forms of the fast path, the prompt filter and the runner.
// The real helpers, a real local relay, and the hook fast path (RunCommand), as Claude Code runs it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";
import { anywhereForm } from "../src/anywhere.ts";
import { notePlace, tasksOffLine } from "../src/app.ts";
import type { OutgoingRecord } from "../src/store.ts";
import { TASK_COMMANDS_MAX, cleanTaskCommand, emptyApproval, readApproval, taskCommands, tasksOn } from "../../../plugin/hooks/approval.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CODE_A = "pl-AAAA-AAAA";
const CODE_B = "pl-BBBB-BBBB";

async function tmp(label: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `pl-tasks-${label}-`));
}

describe("approval.json: tasks per contact, strictly checked", () => {
  it("off by default, for every contact", () => {
    expect(emptyApproval().tasks).toEqual({ contacts: {} });
    expect(tasksOn(CODE_A, emptyApproval())).toBe(false);
    expect(taskCommands(CODE_A, emptyApproval())).toEqual([]);
  });

  it("drops a bad code, a non-object entry, commands with line breaks, wildcards or variables, and too long ones; trims and removes doubles", async () => {
    const dir = await tmp("read");
    const long = `echo ${"x".repeat(300)}`;
    await fs.writeFile(
      path.join(dir, "approval.json"),
      JSON.stringify({
        v: 1,
        level: "ask",
        tasks: {
          contacts: {
            [CODE_A]: { on: true, allow: ["  npm test  ", "npm test", "npm run lint\nrm -rf ~", "ls *", "echo $HOME", "echo `id`", "a\u2028b", long, "", 42, "git status"] },
            [CODE_B]: { on: "yes", allow: "npm test" },
            "pl-aaaa-aaaa": { on: true, allow: ["npm test"] },
            sara: { on: true, allow: ["npm test"] },
            "pl-CCCC-CCCC": "on",
          },
        },
      }),
    );
    const a = readApproval(dir);
    expect(a.tasks.contacts[CODE_A]).toEqual({ on: true, allow: ["npm test", "git status"] });
    // "on" must be exactly true; a list that is not an array is no list.
    expect(a.tasks.contacts[CODE_B]).toEqual({ on: false, allow: [] });
    expect(Object.keys(a.tasks.contacts).sort()).toEqual([CODE_A, CODE_B]);
    expect(taskCommands(CODE_A, a)).toEqual(["npm test", "git status"]);
    expect(taskCommands(CODE_B, a)).toEqual([]);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("at most 50 commands per contact; a contact whose tasks are off gets none of them", async () => {
    const dir = await tmp("max");
    const many = Array.from({ length: 70 }, (_, i) => `npm run job-${i}`);
    await fs.writeFile(path.join(dir, "approval.json"), JSON.stringify({ v: 1, tasks: { contacts: { [CODE_A]: { on: true, allow: many }, [CODE_B]: { on: false, allow: many } } } }));
    const a = readApproval(dir);
    expect(TASK_COMMANDS_MAX).toBe(50);
    expect(a.tasks.contacts[CODE_A]!.allow).toEqual(many.slice(0, 50));
    expect(taskCommands(CODE_A, a)).toHaveLength(50);
    expect(taskCommands(CODE_B, a)).toEqual([]);
    // A file without tasks (older peerlink) still reads, with tasks off.
    await fs.writeFile(path.join(dir, "approval.json"), JSON.stringify({ v: 1, level: "auto", contacts: {}, hooks: {}, ci: { contacts: {}, hooks: {} } }));
    expect(readApproval(dir).tasks).toEqual({ contacts: {} });
    await fs.writeFile(path.join(dir, "approval.json"), JSON.stringify({ v: 1, tasks: { contacts: [CODE_A] } }));
    expect(readApproval(dir).tasks).toEqual({ contacts: {} });
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("cleanTaskCommand: one exact line of 1 to 300 characters", () => {
    expect(cleanTaskCommand("  npm test ")).toBe("npm test");
    expect(cleanTaskCommand(`x${"y".repeat(299)}`)).toHaveLength(300);
    // Spaces and line breaks at the ends are trimmed; inside, a line break is refused.
    expect(cleanTaskCommand("npm test\n")).toBe("npm test");
    for (const bad of ["", "   ", "a".repeat(301), "npm\ntest", "npm\rtest", "a\u0085b", "rm -rf *", "cat [ab]", "echo {a,b}", "echo $X", "echo `id`", "a?", null, 7])
      expect(cleanTaskCommand(bad), String(bad)).toBeNull();
  });
});

describe("the forms: fast path regex, prompt filter and runner", () => {
  const signal = readFileSync(path.join(ROOT, "plugin", "hooks", "signal.mjs"), "utf8");
  const literal = (name: string): RegExp => {
    const m = new RegExp(`^\\s*const ${name} = /(.+)/([a-z]*);$`, "m").exec(signal);
    if (!m) throw new Error(`no ${name} in signal.mjs`);
    return new RegExp(m[1]!, m[2]);
  };

  it("signal.mjs FAST takes the exact task forms and nothing looser", () => {
    const FAST = literal("FAST");
    for (const ok of [
      "task sara: run the tests",
      "task sara/payments: run the tests",
      "task sara: line one\nline two",
      "tasks",
      "Tasks",
      "tasks on sara",
      "tasks off sara",
      "allow sara to run: npm test",
      "disallow sara to run: npm run lint -- --fix",
      `allow sara to run: x${"y".repeat(299)}`,
      // The forms that were there before still match.
      "message sara: hi",
      "allow sara",
    ])
      expect(FAST.test(ok), ok).toBe(true);
    for (const no of ["task sara", "task: run it", "tasks on", "tasks on sara now", "tasks please", "allow sara to run:", "allow sara to run: ", `allow sara to run: x${"y".repeat(300)}`, "allow sara to run: a\nb", "disallow sara"])
      expect(FAST.test(no), no).toBe(false);
  });

  it("signal.mjs: the word peerlink before task, tasks and disallow is the typed form too", () => {
    const prefixed = literal("prefixed");
    for (const ok of ["peerlink task sara: hi", "peerlink tasks", "peerlink tasks on sara", "peerlink disallow sara to run: npm test", "peerlink allow sara to run: npm test"]) expect(prefixed.test(ok), ok).toBe(true);
    expect(prefixed.test("peerlink taskmaster")).toBe(false);
    // A pasted task never goes on to the model, like a pasted message.
    expect(signal).toContain("/^(?:(?:message|reply|task)\\b|\\d{1,2}\\s*:)/i.test(fastArgs)");
  });

  it("anywhereForm: peerlink task <name>: <text>, line breaks allowed after the word peerlink", () => {
    expect(anywhereForm("peerlink task sara: run the tests")).toEqual({ kind: "task", words: "task sara: run the tests" });
    expect(anywhereForm("peerlink task sara/payments: a\nb")).toEqual({ kind: "task", words: "task sara/payments: a\nb" });
    const pasted = anywhereForm(`peerlink task sara: \n\n<pasted_content id="1">\na\nb\n</pasted_content id="1">\n`);
    expect(pasted).toEqual({ kind: "task", words: "task sara:\n\na\nb" });
    for (const hint of ["peerlink task sara", "peerlink task sara:"]) expect(anywhereForm(hint)?.kind, hint).toBe("hint");
    for (const load of ["peerlink tasks", "peerlink tasks on sara"]) expect(anywhereForm(load)?.kind, load).toBe("load");
    for (const no of ["task sara: hi", "peerlink task sara: <b>hi</b>"]) expect(anywhereForm(no), no).toBeNull();
  });

  it("filter.sh: peerlink task starts the runner (line breaks inside); the runner also answers tasks on", async () => {
    const home = await tmp("filter");
    const app = path.join(home, "app");
    await fs.mkdir(path.join(app, "dist"), { recursive: true });
    await fs.writeFile(path.join(app, "dist", "cli.js"), `process.stdin.resume(); process.stdin.on("end", () => process.stdout.write("RAN"));\n`);
    await fs.writeFile(path.join(home, "anywhere.env"), `PEERLINK_NODE='${process.execPath}'\nPEERLINK_APP='${app}'\n`);
    const env: Record<string, string | undefined> = { ...process.env, PEERLINK_HOME: home };
    for (const k of ["PEERLINK_LAUNCHER", "CODEX_TOOL_CALL_ID", "CLAUDE_PID"]) delete env[k];
    const sh = (prompt: string) =>
      spawnSync("sh", [path.join(ROOT, "plugin-anywhere", "hooks", "filter.sh")], {
        input: JSON.stringify({ session_id: "s-1", hook_event_name: "UserPromptSubmit", prompt }),
        env,
        encoding: "utf8",
        timeout: 20_000,
      }).stdout;
    expect(sh("peerlink task sara: run the tests")).toBe("RAN");
    expect(sh("Peerlink Task sara: a\nb")).toBe("RAN");
    expect(sh("peerlink tasks on sara")).toBe("RAN");
    expect(sh("peerlink tasks on sara\nand more")).toBe("");
    await fs.rm(home, { recursive: true, force: true });
  });
});

describe("receipts: the place in the queue", () => {
  const rec = (): OutgoingRecord => ({
    id: "01AAAAAAAAAAAAAAAAAAAAAAAA",
    to: CODE_A,
    name: "Sara",
    relay: "http://127.0.0.1:1",
    session: null,
    sent_at: 1000,
    task: true,
    timeline: [
      { state: "sent", at: 1000 },
      { state: "delivered", at: 1100 },
      { state: "queued", at: 1200 },
    ],
  });

  it("kept on the newest timeline item when it is the receipt's state; old numbers are dropped", () => {
    const o = rec();
    notePlace(o, "queued", { pos: 2, eta_s: 299.6 });
    expect(o.timeline!.at(-1)).toEqual({ state: "queued", at: 1200, pos: 2, eta_s: 300 });
    // A newer receipt with only the place: the old wait is no longer known.
    notePlace(o, "queued", { pos: 1 });
    expect(o.timeline!.at(-1)).toEqual({ state: "queued", at: 1200, pos: 1 });
    // Not numbers, or out of range: nothing changes.
    notePlace(o, "queued", { pos: -1, eta_s: "soon" });
    notePlace(o, "queued", { pos: 1.5, eta_s: 9e9 });
    expect(o.timeline!.at(-1)).toEqual({ state: "queued", at: 1200, pos: 1 });
    // A later state is known already: a late "queued" receipt's numbers are old news.
    o.timeline!.push({ state: "started", at: 1300 });
    notePlace(o, "queued", { pos: 5, eta_s: 60 });
    expect(o.timeline!.at(-1)).toEqual({ state: "started", at: 1300 });
    expect(o.timeline![2]).toEqual({ state: "queued", at: 1200, pos: 1 });
  });
});

describe("tasks between two people, through the relay", () => {
  let relay: LocalRelay;
  const homes: string[] = [];
  const peers: Peer[] = [];
  let ali: Peer, payments: Peer;
  let aliHome: string, saraHome: string, aliCode: string;

  async function session(label: string, display: string, project: string): Promise<{ p: Peer; home: string; code: string }> {
    const home = await newHome(label);
    homes.push(home);
    const code = initIdentity(home, relay.url, display);
    const dir = path.join(`${home}-projects`, project);
    await fs.mkdir(dir, { recursive: true });
    const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
    peers.push(p);
    return { p, home, code };
  }
  const cmd = (p: Peer, args: string) => p.call("command", { args });
  /** The hook fast path between turns. */
  async function fast(p: Peer, args: string, prefixed = false): Promise<{ handled: boolean; say?: string }> {
    await p.signal({ event: "Stop" });
    return (await p.signal({ event: "RunCommand", args, prefixed })) as { handled: boolean; say?: string };
  }
  const state = async (home: string) => JSON.parse(await fs.readFile(path.join(home, "state.json"), "utf8")) as { outgoing?: OutgoingRecord[]; sessions: Record<string, { inbox: Record<string, { task?: boolean; task_off?: boolean }> }> };
  const approval = async (home: string) => JSON.parse(await fs.readFile(path.join(home, "approval.json"), "utf8").catch(() => "{}")) as { tasks?: { contacts: Record<string, { on: boolean; allow: string[] }> } };
  const wrap = (t: string, id = "8590") => `\n\n<pasted_content id="${id}">\n${t}\n</pasted_content id="${id}">\n`;
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${String(i + 1).padStart(4, "0")}: the payment tests are green, and the build finished in ${i % 60} seconds.`).join("\n");
  /** The outgoing record is written right after the send returns: wait for it. */
  async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (ok(v)) return v;
      if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v).slice(0, 300)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const record = (home: string, id: string) => until(() => state(home).then((s) => (s.outgoing ?? []).find((o) => o.id === id)), (o) => o !== undefined) as Promise<OutgoingRecord>;
  /** Ages in the lists: a slow machine may pass the first minute. */
  const AGE = String.raw`(?:just now|\d+ min ago)`;
  /** The "check the build" task (sent when tasks were on). */
  let buildTask = "";

  beforeAll(async () => {
    relay = await startRelay();
    const a = await session("task-ali", "Ali", "ali-app");
    const s = await session("task-sara", "Sara", "payments");
    ali = a.p;
    aliHome = a.home;
    aliCode = a.code;
    payments = s.p;
    saraHome = s.home;
    const inv = await cmd(ali, "invite sara");
    expect((await cmd(payments, `accept ${String(inv.data.link)}`)).isError).toBe(false);
    await shareBoth(ali, "sara", payments, "ali");
    for (let i = 0; i < 100 && !String((await cmd(ali, "status")).data.say).includes("sara/payments"); i++) await new Promise((r) => setTimeout(r, 100));
    // The first message to Sara waits for a yes: done here, so each test sees only its own question.
    const first = await fast(ali, "message sara/payments: hello");
    if (first.say?.includes("Send it?")) await fast(ali, "yes");
    await payments.waitEvent((e) => e.content === "hello");
    await payments.signal({ event: "Stop" }); // a hook reached Sara's helper: it may read messages
  }, 120_000);

  afterAll(async () => {
    for (const p of peers) await p.close();
    await relay?.dispose();
    for (const h of homes) {
      await fs.rm(h, { recursive: true, force: true });
      await fs.rm(`${h}-projects`, { recursive: true, force: true });
    }
  });

  it("task <name>: <text> sends with the task flag and a task record; tasks are off, so it arrives as a message with one line first", async () => {
    const r = await fast(ali, "task sara/payments: run the payment tests");
    expect(r.handled, r.say).toBe(true);
    expect(r.say).toMatch(/^Task sent\. Sara's session got it\. To see its state and result, type: peerlink tasks$/);
    const e = await payments.waitEvent((x) => x.content.includes("run the payment tests"));
    expect(e.content).toBe(`${tasksOffLine({ name: "Ali" })}\nrun the payment tests`);
    expect(e.content.split("\n")[0]).toBe("Ali sent a task. Tasks are off for Ali, so it came as a message. To let Ali send tasks, type: peerlink tasks on ali");
    expect(e.meta.task).toBeUndefined();
    expect(e.meta.kind).toBe("peer");
    const sent = await record(aliHome, e.meta.msg_id!);
    expect(sent.task).toBe(true);
    expect(sent.result).toBeUndefined();
    const got = (await state(saraHome)).sessions;
    const entry = Object.values(got).map((x) => x.inbox[e.meta.msg_id!]).find(Boolean)!;
    expect(entry).toMatchObject({ task: true, task_off: true });
    // A plain message is no task.
    expect((await fast(ali, "message sara/payments: just chat")).say).toMatch(/^Sent\./);
    const chat = await payments.waitEvent((x) => x.content === "just chat");
    expect((await record(aliHome, chat.meta.msg_id!)).task).toBeUndefined();
  }, 30_000);

  it("the model path: the command tool takes the same form; tasks go to contacts only", async () => {
    const r = await cmd(ali, "task sara/payments: check the logs");
    expect(r.data.status, r.text).toBe("delivered");
    expect(r.data.task).toBe(true);
    await payments.waitEvent((x) => x.content.endsWith("check the logs"));
    expect((await cmd(ali, "task nobody: hi")).text).toContain("is not a contact yet");
    expect((await fast(ali, "task nobody: hi")).handled).toBe(false); // not exact: the model handles it
  }, 30_000);

  it("tasks on/off and allow/disallow need the user's own turn: refused in a turn that a message started", async () => {
    payments.userTurns = false;
    try {
      await payments.peerTurn("Ali");
      for (const args of ["tasks on ali", "tasks off ali", "allow ali to run: npm test", "disallow ali to run: npm test"]) {
        const r = await cmd(payments, args);
        expect(r.text, args).toContain("works only in a turn the user started");
      }
      expect((await approval(saraHome)).tasks?.contacts[aliCode]).toBeUndefined();
    } finally {
      await payments.signal({ event: "Stop" });
      payments.userTurns = true;
    }
  }, 30_000);

  it("tasks on <name> and allow <name> to run: write approval.json (typed, with no model)", async () => {
    const on = await fast(payments, "tasks on ali");
    expect(on.handled, on.say).toBe(true);
    expect(on.say).toContain("Tasks are on for Ali.");
    expect(on.say).toContain("To allow one exact command, type: peerlink allow ali to run: <command>");
    expect((await approval(saraHome)).tasks!.contacts[aliCode]).toEqual({ on: true, allow: [] });
    const allow = await fast(payments, "allow ali to run: npm test");
    expect(allow.handled, allow.say).toBe(true);
    expect(allow.say).toContain("npm test");
    expect((await approval(saraHome)).tasks!.contacts[aliCode]).toEqual({ on: true, allow: ["npm test"] });
    // Spaces stay as typed (the guard compares exact commands).
    expect((await cmd(payments, "allow ali to run: npm  run lint")).isError).toBe(false);
    expect((await approval(saraHome)).tasks!.contacts[aliCode]!.allow).toEqual(["npm test", "npm  run lint"]);
    // A wildcard or a variable is refused, and nothing changes.
    const bad = await fast(payments, "allow ali to run: rm -rf $HOME");
    expect(bad.handled).toBe(true);
    expect(bad.say).toContain("cannot be an allowed command");
    expect((await approval(saraHome)).tasks!.contacts[aliCode]!.allow).toEqual(["npm test", "npm  run lint"]);
    // Only an exact contact: "allow bob to run" is not a peerlink form then.
    expect((await fast(payments, "allow bob to run: npm test")).handled).toBe(false);
  }, 30_000);

  it("tasks on: a task carries task=\"true\" in its meta, with no first line", async () => {
    const r = await fast(ali, "task sara/payments: check the build");
    expect(r.say).toMatch(/^Task sent\./);
    const e = await payments.waitEvent((x) => x.content === "check the build");
    expect(e.meta.task).toBe("true");
    buildTask = e.meta.msg_id!;
    const entry = Object.values((await state(saraHome)).sessions).map((x) => x.inbox[e.meta.msg_id!]).find(Boolean)!;
    expect(entry.task).toBe(true);
    expect(entry.task_off).toBeUndefined();
    expect((await record(aliHome, buildTask)).task).toBe(true);
  }, 30_000);

  it("a reply to a task is its result: the sender's record keeps the first one and says replied", async () => {
    expect(buildTask).not.toBe("");
    const back = await cmd(payments, "reply ali: build is green");
    expect(back.data.status, back.text).toBe("delivered");
    const e = await ali.waitEvent((x) => x.content === "build is green");
    expect(e.meta.reply_to).toBe(buildTask);
    const rec = await record(aliHome, buildTask);
    expect(rec.result).toMatchObject({ msg_id: e.meta.msg_id, preview: "build is green" });
    expect(rec.timeline!.map((x) => x.state)).toContain("replied");
    // Sara's own record of the reply says which task it answers.
    expect((await record(saraHome, e.meta.msg_id!)).result_for).toBe(buildTask);
    // A second result for the same task arrives as a normal message; the record keeps the first one.
    await cmd(payments, "reply ali: and lint is green too");
    await ali.waitEvent((x) => x.content === "and lint is green too");
    expect((await record(aliHome, buildTask)).result!.msg_id).toBe(e.meta.msg_id);
  }, 30_000);

  it("tasks: one short list of the tasks sent (state, age, result) and the tasks got (from whom, state)", async () => {
    const mine = await fast(ali, "tasks");
    expect(mine.handled).toBe(true);
    const say = mine.say!;
    expect(say.split("\n")[0]).toBe("Tasks you sent from this session:");
    // Three tasks went from this session; the newest first. Its state may be "replied" or a later receipt.
    const rows = say.split("\n").filter((l) => l.startsWith("  To "));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatch(new RegExp(`^ {2}To sara/payments, ${AGE}\\. .+\\. Result: yes, ${AGE}\\.$`));
    for (const r of rows.slice(1)) expect(r).toMatch(new RegExp(`^ {2}To sara/payments, ${AGE}\\. .+\\. Result: not yet\\.$`));
    expect(say).not.toContain("Tasks you got");
    // The same list again (a read-only list is never "already done").
    const again = await fast(ali, "tasks");
    expect(again.say!.split("\n")[0]).toBe("Tasks you sent from this session:");
    const theirs = (await fast(payments, "tasks")).say!;
    expect(theirs.split("\n")[0]).toBe("Tasks you got in this session:");
    expect(theirs).toMatch(new RegExp(`^ {2}From Ali, ${AGE}\\. Result sent\\.$`, "m"));
    expect(theirs).toMatch(new RegExp(`^ {2}From Ali, ${AGE}\\. It came as a message \\(tasks were off for Ali\\)\\. No result sent yet\\.$`, "m"));
    expect(theirs.split("\n").filter((l) => l.startsWith("  From "))).toHaveLength(3);
    // status names a task as a task.
    expect(String((await cmd(ali, "status")).data.say)).toMatch(/Task to sara\/payments/);
  }, 30_000);

  it("a task over 64 KB: one file, after one question that says it goes as a task", async () => {
    const r = await fast(ali, `task sara/payments: ${wrap(lines(1028))}`);
    expect(r.handled).toBe(true);
    expect(r.say).toMatch(/^This text is 80 KB, 1,028 lines, more than one message can carry \(64 KB\)\. Send it to Sara as one file, long-message-[a-z0-9]{6}\.txt, as a task\?/);
    await fast(ali, "no");
  }, 30_000);

  it("disallow <name> to run: and tasks off <name> write approval.json back", async () => {
    const d = await fast(payments, "disallow ali to run: npm test");
    expect(d.handled, d.say).toBe(true);
    expect((await approval(saraHome)).tasks!.contacts[aliCode]).toEqual({ on: true, allow: ["npm  run lint"] });
    await cmd(payments, "disallow ali to run: npm  run lint");
    const off = await fast(payments, "tasks off ali");
    expect(off.say).toBe("Tasks are off for Ali: Ali's tasks come as normal messages. To turn them on again, type: peerlink tasks on ali");
    // Off, and no commands: nothing is kept for Ali.
    expect((await approval(saraHome)).tasks!.contacts[aliCode]).toBeUndefined();
    // Tasks from Ali come as messages again.
    await fast(ali, "task sara/payments: one more");
    const e = await payments.waitEvent((x) => x.content.endsWith("one more"));
    expect(e.content.startsWith("Ali sent a task. Tasks are off for Ali")).toBe(true);
    expect(e.meta.task).toBeUndefined();
  }, 30_000);
});
