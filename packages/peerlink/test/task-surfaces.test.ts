// Where the person sees the tasks they sent (`task sara: run the payment tests`), with no model turn:
// the Claude Code sharing bar (plugin/hooks/status-line.mjs) and OpenCode's sidebar (src/opencode-tui.ts).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tui, { endpointFor, renderSection, rowText, setup, shortAge, taskRows, taskToasts, type TaskRow } from "../src/opencode-tui.ts";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOKS = path.resolve(PKG, "../../plugin/hooks");
const MIN = 60_000;
let tmp: string;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pl-tasks-"));
});
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

/** A task record as the helper writes it into state.json "outgoing". */
function task(id: string, o: { name?: string; from?: string; sent: number; steps: Array<[string, number]>; result?: { at: number; preview: string }; text?: string; extra?: Record<string, unknown> }) {
  return {
    id,
    task: true,
    to: "pl-SSSS-SSSS",
    name: o.name ?? "Sara",
    relay: "wss://relay.example",
    session: "e-sara",
    ...(o.from ? { from: o.from } : {}),
    ...(o.text ? { text: o.text } : {}),
    sent_at: o.sent,
    timeline: o.steps.map(([state, at]) => ({ state, at })),
    ...(o.result ? { result: { msg_id: `${id}-r`, ...o.result } } : {}),
    ...o.extra,
  };
}

function message(id: string, name: string, state: string, at: number) {
  return { id, to: "pl-AAAA-AAAA", name, relay: "wss://relay.example", session: null, from: "e1", own: true, sent_at: at, timeline: [{ state, at }] };
}

describe("the sharing bar shows the newest task (Claude Code)", () => {
  let home: string;
  let proj: string;
  /** `runState`: the helper's own word about the session; null: no helper runs. */
  const bar = async (outgoing: unknown[], runState: Record<string, unknown> | null = { state: "online", pid: process.pid, at: Date.now() }): Promise<string> => {
    await fs.writeFile(path.join(home, "state.json"), JSON.stringify({ v: 1, relays: {}, sessions: {}, invites: {}, outgoing }));
    if (runState) await fs.writeFile(path.join(home, "run", "state-e1.json"), JSON.stringify(runState));
    else await fs.rm(path.join(home, "run", "state-e1.json"), { force: true });
    return new Promise<string>((resolve) => {
      const c = spawn(process.execPath, [path.join(HOOKS, "status-line.mjs")], { env: { ...process.env, PEERLINK_HOME: home, CLAUDE_CONFIG_DIR: path.join(tmp, "no-claude"), NO_COLOR: "1" } });
      let o = "";
      c.stdout.on("data", (d) => (o += d));
      c.on("close", () => resolve(o.trim()));
      c.stdin.end(JSON.stringify({ workspace: { project_dir: proj } }));
    });
  };
  beforeAll(async () => {
    home = path.join(tmp, "bar", ".peerlink");
    proj = path.join(tmp, "bar-proj");
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    await fs.mkdir(proj, { recursive: true });
    await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ v: 1, contacts: [{ name: "Sara", code: "pl-SSSS-SSSS" }] }));
    await fs.writeFile(path.join(home, "endpoints.json"), JSON.stringify({ v: 1, byDir: { [proj]: { id: "e1", shares: [] } } }));
  });

  it("an open task: the person and two words, with no time ('Sara task started')", async () => {
    const now = Date.now();
    expect(await bar([task("t1", { from: "e1", sent: now - 5 * MIN, steps: [["sent", now - 5 * MIN], ["delivered", now - 4 * MIN], ["started", now - 2 * MIN]] })])).toBe("peer>● not shared · task started<link");
    // (40 signs is the room: "Sara task started" would make 42, so the name goes; "Sara task waits" has room.)
    expect(await bar([task("t1", { from: "e1", sent: now - 3 * MIN, steps: [["sent", now - 3 * MIN], ["waiting_open", now - 3 * MIN]] })])).toBe("peer>● not shared · Sara task waits<link");
    // No helper runs for this session: the bar says only that.
    expect(await bar([task("t1", { from: "e1", sent: now - 5 * MIN, steps: [["started", now - 2 * MIN]] })], null)).toBe("peer>– off<link");
  });

  it("a result in the last 10 minutes: 'Sara task done'", async () => {
    const now = Date.now();
    const done = task("t1", { from: "e1", sent: now - 9 * MIN, steps: [["sent", now - 9 * MIN], ["started", now - 8 * MIN], ["done", now - 2 * MIN], ["replied", now - MIN]], result: { at: now - MIN, preview: "all 42 tests pass" } });
    expect(await bar([done])).toBe("peer>● not shared · Sara task done<link");
    // After 10 minutes the bar forgets it.
    const old = task("t1", { from: "e1", sent: now - 30 * MIN, steps: [["sent", now - 30 * MIN], ["replied", now - 12 * MIN]], result: { at: now - 12 * MIN, preview: "ok" } });
    expect(await bar([old])).toBe("peer>● not shared<link");
  });

  it("only this session's tasks (or records with no sending session); a finished task for 10 minutes, an open or a failed one for an hour", async () => {
    const now = Date.now();
    expect(await bar([task("t1", { from: "e2", sent: now - MIN, steps: [["started", now - MIN]] })])).toBe("peer>● not shared<link");
    expect(await bar([task("t1", { sent: now - MIN, steps: [["queued", now - MIN]] })])).toBe("peer>● not shared · Sara task sent<link");
    // What went wrong stays an hour at most.
    expect(await bar([task("t1", { from: "e1", sent: now - 20 * MIN, steps: [["refused", now - 20 * MIN]] })])).toBe("peer>● not shared · task failed<link");
    expect(await bar([task("t1", { from: "e1", sent: now - 70 * MIN, steps: [["refused", now - 70 * MIN]] })])).toBe("peer>● not shared<link");
    expect(await bar([task("t1", { from: "e1", sent: now - 50 * MIN, steps: [["started", now - 50 * MIN]] })])).toBe("peer>● not shared · task started<link");
    expect(await bar([task("t1", { from: "e1", sent: now - 70 * MIN, steps: [["started", now - 70 * MIN]] })])).toBe("peer>● not shared<link");
  });

  it("one thing only, the newest: a task, the last message, or a notice", async () => {
    const now = Date.now();
    const t = task("t1", { from: "e1", sent: now - 6 * MIN, steps: [["sent", now - 6 * MIN], ["started", now - 5 * MIN]] });
    // A newer message wins over the task; the message keeps its own word ("read" for started).
    expect(await bar([t, message("m1", "Ali", "started", now - MIN)])).toBe("peer>● not shared · Ali read<link");
    // A newer task wins over an older message, also when the task is not the last record.
    const t2 = task("t2", { from: "e1", sent: now - 4 * MIN, steps: [["sent", now - 4 * MIN], ["started", now - MIN]] });
    expect(await bar([t2, message("m1", "Ali", "delivered", now - 3 * MIN)])).toBe("peer>● not shared · task started<link");
    // Of two tasks, the one that changed last.
    expect(await bar([t2, t])).toBe("peer>● not shared · task started<link");
    // A notice newer than the task wins (its short form); an older one gives way.
    const live = { state: "online", pid: process.pid, at: now };
    expect(await bar([t], { ...live, notice: { text: "Ali accepted your invite", at: now - 2 * MIN, who: "Ali", short: "accepted" } })).toBe("peer>● not shared · Ali accepted<link");
    expect(await bar([t2], { ...live, notice: { text: "Ali accepted your invite", at: now - 2 * MIN, who: "Ali", short: "accepted" } })).toBe("peer>● not shared · task started<link");
  });
});

describe("OpenCode's sidebar: the rows of 'peerlink tasks'", () => {
  const now = 1_800_000_000_000;

  it("this person's tasks, newest first, at most 8; a dot color (one of the five status words) and a word", () => {
    const outgoing = [
      message("m0", "Ali", "delivered", now - MIN),
      ...Array.from({ length: 10 }, (_, i) => task(`t${i}`, { sent: now - (20 - i) * MIN, steps: [["sent", now - (20 - i) * MIN], ["delivered", now - (19 - i) * MIN]] })),
    ];
    const rows = taskRows({ outgoing }, now);
    expect(rows).toHaveLength(8);
    expect(rows.map((r) => r.id)).toEqual(["t9", "t8", "t7", "t6", "t5", "t4", "t3", "t2"]);
    expect(rows[0]).toEqual({ id: "t9", status: "online", word: "delivered", name: "Sara", text: "", age: "10m" });
  });

  it("one row: '● started · Sara · run the payment tests · 2m'", () => {
    const t = task("t1", { text: "run the payment tests", sent: now - 5 * MIN, steps: [["sent", now - 5 * MIN], ["delivered", now - 4 * MIN], ["started", now - 2 * MIN]] });
    const [r] = taskRows({ outgoing: [t] }, now);
    expect(r).toEqual({ id: "t1", status: "working", word: "started", name: "Sara", text: "run the payment tests", age: "2m" });
    expect(rowText(r!)).toBe("started · Sara · run the payment tests · 2m");
    // A "title" field is read too; with neither, the row has no text part.
    expect(taskRows({ outgoing: [{ ...t, text: undefined, title: "deploy the docs" }] }, now)[0]!.text).toBe("deploy the docs");
    expect(rowText(taskRows({ outgoing: [{ ...t, text: undefined }] }, now)[0]!)).toBe("started · Sara · 2m");
  });

  it("each state gets its status color and its word", () => {
    const one = (state: string, extra: Record<string, unknown> = {}) => {
      const t = task("x", { sent: now - MIN, steps: [["sent", now - MIN]] });
      const r = taskRows({ outgoing: [{ ...t, timeline: [...t.timeline, { state, at: now, ...extra }] }] }, now)[0]!;
      return `${r.status} ${r.word}`;
    };
    expect(one("delivered")).toBe("online delivered");
    expect(one("queued", { pos: 2, eta_s: 90 })).toBe("online queued #2");
    expect(one("queued")).toBe("online queued");
    expect(one("started")).toBe("working started");
    expect(one("waiting_approval")).toBe("working waiting for approval");
    expect(one("done")).toBe("closed done");
    expect(one("replied")).toBe("closed replied");
    expect(one("waiting_open")).toBe("lost waiting");
    expect(one("lost")).toBe("lost lost");
    expect(one("closed")).toBe("lost closed");
    expect(one("refused")).toBe("failed refused");
    expect(one("failed")).toBe("failed failed");
    expect(one("expired")).toBe("failed expired");
  });

  it("only the session's own tasks, plus records with no sending session; old tasks go", () => {
    const outgoing = [
      task("mine", { from: "e1", sent: now - 3 * MIN, steps: [["started", now - 3 * MIN]] }),
      task("other", { from: "e2", sent: now - 2 * MIN, steps: [["started", now - 2 * MIN]] }),
      task("unknown", { sent: now - MIN, steps: [["started", now - MIN]] }),
      { ...task("fromSession", { sent: now - 4 * MIN, steps: [["started", now - 4 * MIN]] }), from_session: "e1" },
      // Over for more than a day: gone. Open for 3 days: still there (it can still arrive). Open for 8 days: gone.
      task("oldDone", { from: "e1", sent: now - 30 * 3_600_000, steps: [["done", now - 25 * 3_600_000]] }),
      task("oldOpen", { from: "e1", sent: now - 72 * 3_600_000, steps: [["waiting_open", now - 72 * 3_600_000]] }),
      task("ancient", { from: "e1", sent: now - 8 * 24 * 3_600_000, steps: [["lost", now - 8 * 24 * 3_600_000]] }),
    ];
    expect(taskRows({ outgoing }, now, "e1").map((r) => r.id)).toEqual(["unknown", "mine", "fromSession", "oldOpen"]);
    expect(taskRows({ outgoing }, now).map((r) => r.id)).toEqual(["unknown", "other", "mine", "fromSession", "oldOpen"]);
    expect(taskRows({ outgoing }, now, "e1").find((r) => r.id === "oldOpen")?.age).toBe("3d");
  });

  it("never fails on odd data, and cleans names and text", () => {
    expect(taskRows(null, now)).toEqual([]);
    expect(taskRows({ outgoing: "x" }, now)).toEqual([]);
    expect(taskRows({ outgoing: [null, 1, { task: true }, { task: true, sent_at: "x", timeline: [{ state: 3 }] }] }, now)).toEqual([]);
    const t = task("t1", { name: "Sa\u001b[31mra‮", text: `line one\nline two ${"x".repeat(200)}`, sent: now, steps: [["sent", now]] });
    const r = taskRows({ outgoing: [t] }, now)[0]!;
    expect(r.name).toBe("Sa [31mra");
    expect(r.text.startsWith("line one line two x")).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(80);
    expect(r.age).toBe("now");
    expect([shortAge(59_000), shortAge(MIN), shortAge(59 * MIN), shortAge(60 * MIN), shortAge(47 * 3_600_000)]).toEqual(["now", "1m", "59m", "1h", "1d"]);
  });

  it("toasts: a result ('Sara replied to your task'), and a task that will not run", () => {
    const outgoing = [
      task("t1", { from: "e1", sent: now - 9 * MIN, steps: [["sent", now - 9 * MIN], ["replied", now - MIN]], result: { at: now - MIN, preview: "all 42 tests pass" } }),
      { ...task("t2", { from: "e1", sent: now - 2 * MIN, steps: [["sent", now - 2 * MIN]] }), timeline: [{ state: "sent", at: now - 2 * MIN }, { state: "refused", at: now - MIN, note: "that session is not shared with you" }] },
      task("t3", { sent: now - 8 * 24 * 3_600_000, steps: [["expired", now - MIN]], text: "update the docs" }),
      task("t4", { from: "e1", sent: now - MIN, steps: [["started", now - MIN]] }),
    ];
    expect(taskToasts({ outgoing })).toEqual([
      { key: "t1:result", owner: "e1", at: now - MIN, title: "Sara replied to your task", message: "all 42 tests pass", variant: "success" },
      { key: "t2:refused", owner: "e1", at: now - MIN, title: "Sara refused your task", message: "that session is not shared with you", variant: "error" },
      { key: "t3:expired", owner: null, at: now - MIN, title: "Your task to Sara expired undelivered", message: "update the docs", variant: "warning" },
    ]);
  });

  it("the session of a folder: OpenCode's own endpoint there (<dir>#opencode) first", () => {
    const dir = path.join(tmp, "oc-proj");
    expect(endpointFor({ byDir: { [dir]: { id: "eclaude" }, [`${dir}#opencode`]: { id: "eopencode" } } }, dir)).toBe("eopencode");
    expect(endpointFor({ byDir: { [dir]: { id: "eclaude" } } }, dir)).toBe("eclaude");
    expect(endpointFor({ byDir: {} }, dir)).toBeNull();
    expect(endpointFor(null, dir)).toBeNull();
    expect(endpointFor({ byDir: { [dir]: { id: "e" } } }, null)).toBeNull();
  });
});

describe("OpenCode's sidebar: drawing and loading", () => {
  /** A stand-in for OpenTUI's Solid renderer: plain objects, no reactivity. */
  type Node = { tag: string; props: Record<string, unknown>; children: Node[]; text?: string };
  const ui = {
    createElement: (tag: string): Node => ({ tag, props: {}, children: [] }),
    createTextNode: (text: string): Node => ({ tag: "#text", props: {}, children: [], text }),
    insertNode: (parent: Node, node: Node) => void parent.children.push(node),
    insert: (parent: Node, accessor: unknown) => {
      const v = typeof accessor === "function" ? (accessor as () => unknown)() : accessor;
      for (const n of [v].flat()) if (n) parent.children.push(n as Node);
    },
    setProp: (node: Node, name: string, value: unknown) => {
      node.props[name] = value;
      return value;
    },
    effect: (fn: () => void) => fn(),
  };
  const solid = {
    createSignal: <T,>(v: T): [() => T, (x: T) => void] => [() => v, (x: T) => void (v = x)],
    createMemo: <T,>(fn: (prev: T) => T, v: T) => {
      const val = fn(v);
      return () => val;
    },
  };
  const colors = { base: () => "#EEEEEE", muted: () => "#888888", status: (s: TaskRow["status"]) => ({ online: "#3CCB7F", working: "#5AA2F7", closed: "#9AA0A8", lost: "#F5A524", failed: "#F0605A" })[s] };
  const texts = (n: Node): string => (n.text ?? "") + n.children.map(texts).join("");

  it("a title and one row per task; every text sits inside a text element; the dot carries the status color", () => {
    const rows: TaskRow[] = [{ id: "t1", status: "working", word: "started", name: "Sara", text: "run the payment tests", age: "2m" }];
    const box = (renderSection(ui, solid, () => rows, colors) as () => Node)();
    expect(box.tag).toBe("box");
    const [head, row] = box.children;
    expect(head).toMatchObject({ tag: "text", props: { fg: "#EEEEEE" } });
    expect(head!.children[0]).toMatchObject({ tag: "b" });
    expect(texts(head!)).toBe("peerlink tasks");
    expect(row).toMatchObject({ tag: "box", props: { flexDirection: "row", gap: 1 } });
    const [dot, words, age] = row!.children;
    expect(dot).toMatchObject({ tag: "text", props: { fg: "#5AA2F7" } });
    expect(texts(dot!)).toBe("●");
    expect(words).toMatchObject({ tag: "text", props: { truncate: true, fg: "#EEEEEE" } });
    expect(texts(words!)).toBe("started · Sara · run the payment tests");
    expect(age).toMatchObject({ tag: "text", props: { fg: "#888888" } });
    expect(texts(age!)).toBe("· 2m");
    // Bare text nodes only inside text elements (OpenCode: "rendered bare text; wrap it in <text>").
    const bare = (n: Node, inText: boolean): boolean => (n.tag === "#text" ? !inText : n.children.some((c) => bare(c, inText || n.tag === "text")));
    expect(bare(box, false)).toBe(false);
  });

  it("no task: no section", () => {
    expect((renderSection(ui, solid, () => [], colors) as () => unknown)()).toBeNull();
  });

  it("the module OpenCode loads: default export { id, setup }; outside OpenCode, setup draws nothing and does not throw", async () => {
    expect(tui.id).toBe("peerlink");
    expect(typeof tui.setup).toBe("function");
    let slots = 0;
    const stop = await setup({ ui: { slot: () => (slots++, () => {}), toast: { show: () => {} } } });
    expect(typeof stop).toBe("function");
    expect(slots).toBe(0);
    stop();
  });

  it("the build: package.json exports ./tui next to ./server; tsup builds it and keeps OpenCode's modules external", () => {
    const pkg = JSON.parse(readFileSync(path.join(PKG, "package.json"), "utf8"));
    expect(pkg.exports["./server"]).toBe("./dist/opencode-plugin.js");
    expect(pkg.exports["./tui"]).toBe("./dist/opencode-tui.js");
    const cfg = readFileSync(path.join(PKG, "tsup.config.ts"), "utf8");
    expect(cfg).toContain('"opencode-tui": "src/opencode-tui.ts"');
    const noExternal = new RegExp(/noExternal: \[\/(.*)\/\]/.exec(cfg)![1]!);
    // Bundled: everything else. Not bundled: OpenCode's own Solid and OpenTUI.
    expect(["ws", "zod", "../../../plugin/hooks/colors.mjs", "solid-js-x"].every((m) => noExternal.test(m))).toBe(true);
    expect(["@opentui/solid", "solid-js", "solid-js/store", "@napi-rs/keyring"].some((m) => noExternal.test(m))).toBe(false);
    expect(cfg).toMatch(/external: \[[^\]]*\/\^@opentui\\\/\/, \/\^solid-js\(\\\/\|\$\)\//);
    // The module imports them only inside setup (tests and other programs load it without OpenCode).
    const src = readFileSync(path.join(PKG, "src", "opencode-tui.ts"), "utf8");
    expect(src).not.toMatch(/^import .* from "(@opentui\/solid|solid-js)";$/m);
  });
});
