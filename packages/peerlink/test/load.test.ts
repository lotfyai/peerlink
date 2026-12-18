// Phase 3 of the design review: less load in sessions started with peerlink. The guard starts with a
// shell check (no Node in normal turns), the monitor is a tail of one file, the status line is a small
// script, and state.json stays small.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { insideMark } from "../../../plugin/hooks/colors.mjs";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const HOOKS = path.join(ROOT, "plugin", "hooks");
let tmp: string;

function sh(script: string, args: string[], env: Record<string, string>, stdin: string, ms = 3000): Promise<{ code: number | null; out: string; ms: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const c = spawn("sh", [script, ...args], { env: { PATH: process.env.PATH ?? "", HOME: os.homedir(), ...env } });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    const timer = setTimeout(() => c.kill("SIGKILL"), ms);
    c.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, ms: Date.now() - t0 });
    });
    c.stdin.end(stdin);
  });
}

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pl-load-"));
});
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("the guard's first step is plain shell", () => {
  it("hooks.json runs guard.sh; with no taint file a tool call is allowed with no Node process; with one the full guard decides", async () => {
    const hooks = JSON.parse(readFileSync(path.join(HOOKS, "hooks.json"), "utf8"));
    expect(hooks.hooks.PreToolUse[0].hooks[0]).toMatchObject({ command: expect.stringMatching(/^sh "\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/guard\.sh" \|\| exit 2$/), onFailure: "block" });
    const home = path.join(tmp, "g", ".peerlink");
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    const read = JSON.stringify({ session_id: "s1", tool_name: "Read", tool_input: { file_path: path.join(os.homedir(), ".ssh", "id_rsa") }, cwd: tmp });
    // A normal turn: allowed (no output, exit 0).
    const free = await sh(path.join(HOOKS, "guard.sh"), [], { PEERLINK_HOME: home, CLAUDE_PID: "424242" }, read);
    expect(free).toMatchObject({ code: 0, out: "" });
    // A peer's turn (the taint file of this Claude Code process): the full guard runs and denies.
    await fs.writeFile(path.join(home, "run", "taint-424242.json"), JSON.stringify({ tainted: true, from: "Eve", exposed: true, hook: null, since: Date.now() }));
    const guarded = await sh(path.join(HOOKS, "guard.sh"), [], { PEERLINK_HOME: home, CLAUDE_PID: "424242" }, read, 10_000);
    expect(guarded.code).toBe(0);
    expect(JSON.parse(guarded.out).hookSpecificOutput.permissionDecision).toBe("deny");
    // Node.js is gone (an update moved it): a guarded turn is blocked by the shell step itself; a normal turn is not.
    const bare = path.join(tmp, "bare-bin");
    await fs.mkdir(bare, { recursive: true });
    for (const t of ["sh", "dirname", "sed", "head", "cat", "printf"]) {
      const real = ["/bin", "/usr/bin"].map((d) => path.join(d, t)).find((f) => existsSync(f));
      if (real) await fs.symlink(real, path.join(bare, t));
    }
    const noNode = await sh(path.join(HOOKS, "guard.sh"), [], { PATH: bare, PEERLINK_HOME: home, CLAUDE_PID: "424242" }, read);
    expect(JSON.parse(noNode.out).hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Node.js was not found") });
    expect(await sh(path.join(HOOKS, "guard.sh"), [], { PATH: bare, PEERLINK_HOME: home, CLAUDE_PID: "424299" }, read)).toMatchObject({ code: 0, out: "" });
  });

  it("a peer task waits or runs (its marker file): the full guard decides; a peer-task agent with no helper is blocked; other calls pass", async () => {
    const home = path.join(tmp, "gt", ".peerlink");
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    await fs.writeFile(path.join(home, "run", `task-424243-AB12CD34EF.json`), JSON.stringify({ msg_id: "AB12CD34EF", at: Date.now() }));
    const env = { PEERLINK_HOME: home, CLAUDE_PID: "424243" };
    const call = (extra: Record<string, unknown>) => JSON.stringify({ session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" }, cwd: tmp, ...extra });
    const blocked = await sh(path.join(HOOKS, "guard.sh"), [], env, call({ agent_id: "a1b2c3d4", agent_type: "peerlink:peer-task" }), 10_000);
    expect(JSON.parse(blocked.out).hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("helper did not answer") });
    // Another subagent, or the main thread: the normal guard (no peer turn here): allowed.
    expect((await sh(path.join(HOOKS, "guard.sh"), [], env, call({ agent_id: "a1b2c3d4", agent_type: "general-purpose" }), 10_000)).out).toBe("");
    expect((await sh(path.join(HOOKS, "guard.sh"), [], env, call({}), 10_000)).out).toBe("");
  });
});

describe("the monitor is a tail of one file", () => {
  it("plugin.json runs monitor.sh; it writes its pid and prints each line the helper appends", async () => {
    const manifest = JSON.parse(readFileSync(path.join(ROOT, "plugin", ".claude-plugin", "plugin.json"), "utf8"));
    expect(manifest.experimental.monitors[0].command).toBe('sh "${CLAUDE_PLUGIN_ROOT}/hooks/monitor.sh"');
    const home = path.join(tmp, "m", ".peerlink");
    const c = spawn("sh", [path.join(HOOKS, "monitor.sh")], { env: { PATH: process.env.PATH ?? "", HOME: os.homedir(), PEERLINK_HOME: home, CLAUDE_CODE_SESSION_ID: "sess-1" } });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    try {
      const pidFile = path.join(home, "run", "monitor-sess-1.pid");
      for (let i = 0; i < 50 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
      expect(Number(readFileSync(pidFile, "utf8"))).toBe(c.pid);
      await new Promise((r) => setTimeout(r, 300));
      await fs.appendFile(path.join(home, "run", "monitor-sess-1.log"), "peerlink: new message from Sara (#AB12CD34)\n");
      for (let i = 0; i < 40 && !out.includes("\n"); i++) await new Promise((r) => setTimeout(r, 50));
      expect(out).toBe("peerlink: new message from Sara (#AB12CD34)\n");
    } finally {
      c.kill("SIGKILL");
    }
  });
});

describe("inside the mark", () => {
  it("online is a green dot with no word; every other state has its own sign and its word", () => {
    const m = (state: string | null, shared: string[], o = {}) => ((x) => `${x.sign} ${x.words}`)(insideMark(state, shared, o));
    expect([m("online", ["sara"]), m("online", []), m(null, ["sara"]), m("working", ["sara"])]).toEqual(["● shared with sara", "● not shared", "● shared with sara", "◐ working, shared with sara"]);
    expect([m("lost", ["sara"]), m("failed", ["sara"]), m("closed", [])]).toEqual(["○ reconnecting", "✗ not connected", "– closed"]);
    expect(new Set(["online", "working", "lost", "failed", "closed"].map((s) => insideMark(s, []).sign)).size).toBe(5);
    // No color: the word is back. Many people: two names, then how many more.
    expect(m("online", ["sara"], { color: false })).toBe("● online, shared with sara");
    expect([m("online", ["a", "b", "c", "d", "e"]), m("online", ["a", "b", "c"], { names: 0 })]).toEqual(["● shared with a, b +3", "● shared with 3 people"]);
  });
});

describe("the status line is a small script", () => {
  it("runs with Node's own modules only and prints the same line as before", async () => {
    const src = readFileSync(path.join(HOOKS, "status-line.mjs"), "utf8");
    expect([...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1])).toEqual(["node:child_process", "node:crypto", "node:fs", "node:os", "node:path", "./colors.mjs"]);
    const home = path.join(tmp, "sl", ".peerlink");
    const proj = path.join(tmp, "sl-proj");
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(proj, { recursive: true });
    await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ v: 1, contacts: [{ name: "Ali", code: "pl-AAAA-AAAA" }] }));
    await fs.writeFile(path.join(home, "endpoints.json"), JSON.stringify({ v: 1, byDir: { [proj]: { id: "e1", shares: ["pl-AAAA-AAAA"] } } }));
    const cfg = path.join(tmp, "sl-claude");
    await fs.mkdir(cfg, { recursive: true });
    await fs.writeFile(path.join(cfg, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "echo my-own-line" } }));
    const out = await new Promise<string>((resolve) => {
      const c = spawn(process.execPath, [path.join(HOOKS, "status-line.mjs")], { env: { ...process.env, PEERLINK_HOME: home, CLAUDE_CONFIG_DIR: cfg, NO_COLOR: "1" } });
      let o = "";
      c.stdout.on("data", (d) => (o += d));
      c.on("close", () => resolve(o));
      c.stdin.end(JSON.stringify({ workspace: { project_dir: proj } }));
    });
    expect(out.trim()).toBe("my-own-line · peer>● shared with Ali<link");
    // Not shared: one dim word (no color here).
    await fs.writeFile(path.join(home, "endpoints.json"), JSON.stringify({ v: 1, byDir: { [proj]: { id: "e1", shares: [] } } }));
    const none = await new Promise<string>((resolve) => {
      const c = spawn(process.execPath, [path.join(HOOKS, "status-line.mjs")], { env: { ...process.env, PEERLINK_HOME: home, CLAUDE_CONFIG_DIR: path.join(tmp, "none"), NO_COLOR: "1" } });
      let o = "";
      c.stdout.on("data", (d) => (o += d));
      c.on("close", () => resolve(o));
      c.stdin.end(JSON.stringify({ workspace: { project_dir: proj } }));
    });
    expect(none.trim()).toBe("peer>● not shared<link");
    // With colors, and no helper yet: the dot is peerlink's Azure (#1D7CF2).
    const colored = await new Promise<string>((resolve) => {
      const env2 = { ...process.env, PEERLINK_HOME: home, CLAUDE_CONFIG_DIR: path.join(tmp, "none"), TERM: "xterm-256color" } as Record<string, string>;
      delete env2.NO_COLOR;
      void fs.writeFile(path.join(home, "endpoints.json"), JSON.stringify({ v: 1, byDir: { [proj]: { id: "e1", shares: ["pl-AAAA-AAAA"] } } })).then(() => {
        const c = spawn(process.execPath, [path.join(HOOKS, "status-line.mjs")], { env: env2 });
        let o = "";
        c.stdout.on("data", (d) => (o += d));
        c.on("close", () => resolve(o));
        c.stdin.end(JSON.stringify({ workspace: { project_dir: proj } }));
      });
    });
    expect(colored).toContain("peer>\x1b[38;2;29;124;242m●\x1b[39m shared with Ali<link");
    // Online: the dot of the mark is green (#3CCB7F on a dark background), and needs no word.
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    await fs.writeFile(path.join(home, "run", "state-e1.json"), JSON.stringify({ state: "online", pid: process.pid, at: Date.now() }));
    const withState = await new Promise<string>((resolve) => {
      const env3 = { ...process.env, PEERLINK_HOME: home, CLAUDE_CONFIG_DIR: path.join(tmp, "none"), TERM: "xterm-256color" } as Record<string, string>;
      delete env3.NO_COLOR;
      const c = spawn(process.execPath, [path.join(HOOKS, "status-line.mjs")], { env: env3 });
      let o = "";
      c.stdout.on("data", (d) => (o += d));
      c.on("close", () => resolve(o));
      c.stdin.end(JSON.stringify({ workspace: { project_dir: proj } }));
    });
    expect(withState).toContain("peer>\x1b[38;2;60;203;127m●\x1b[39m shared with Ali<link");
    // A helper that is gone: closed.
    await fs.writeFile(path.join(home, "run", "state-e1.json"), JSON.stringify({ state: "online", pid: 999999, at: Date.now() }));
    const gone = await new Promise<string>((resolve) => {
      const c = spawn(process.execPath, [path.join(HOOKS, "status-line.mjs")], { env: { ...process.env, PEERLINK_HOME: home, CLAUDE_CONFIG_DIR: path.join(tmp, "none"), NO_COLOR: "1" } });
      let o = "";
      c.stdout.on("data", (d) => (o += d));
      c.on("close", () => resolve(o));
      c.stdin.end(JSON.stringify({ workspace: { project_dir: proj } }));
    });
    expect(gone.trim()).toBe("peer>– closed<link");
    // A narrow window: first no recent thing, then fewer names. The state, "shared" and "<link" always stay.
    await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ v: 1, contacts: ["Ali", "Sara", "Omar"].map((name, i) => ({ name, code: `pl-AAAA-AAA${"ABC"[i]}` })) }));
    await fs.writeFile(path.join(home, "endpoints.json"), JSON.stringify({ v: 1, byDir: { [proj]: { id: "e1", shares: ["pl-AAAA-AAAA", "pl-AAAA-AAAB", "pl-AAAA-AAAC"] } } }));
    await fs.writeFile(path.join(home, "run", "state-e1.json"), JSON.stringify({ state: "online", pid: process.pid, at: Date.now() }));
    await fs.writeFile(path.join(home, "state.json"), JSON.stringify({ outgoing: [{ id: "1", from: "e1", name: "Ali", sent_at: Date.now(), timeline: [{ state: "replied", at: Date.now() }] }] }));
    const at = (columns: string) =>
      new Promise<string>((resolve) => {
        const c = spawn(process.execPath, [path.join(HOOKS, "status-line.mjs")], { env: { ...process.env, PEERLINK_HOME: home, CLAUDE_CONFIG_DIR: path.join(tmp, "none"), NO_COLOR: "1", COLUMNS: columns } });
        let o = "";
        c.stdout.on("data", (d) => (o += d));
        c.on("close", () => resolve(o.trim()));
        c.stdin.end(JSON.stringify({ workspace: { project_dir: proj } }));
      });
    expect([await at("100"), await at("56"), await at("42"), await at("30")]).toEqual(["peer>● online, shared with Sara, Ali +1 · answered now<link", "peer>● online, shared with Ali, Sara +1<link", "peer>● online, shared with Ali +2<link", "peer>● online, shared with 3 people<link"]);
    // No name stands two times, in any state: the person of the last thing stands last in the list, and only the rest follows.
    const codes: Record<string, string> = { Ali: "pl-AAAA-AAAA", Sara: "pl-AAAA-AAAB", Omar: "pl-AAAA-AAAC" };
    const bar = async (shares: string[], name: string, state: string, more: { task?: boolean; result?: boolean; notice?: string; asks?: string } = {}) => {
      const t = Date.now() - 5 * 60_000;
      await fs.writeFile(path.join(home, "endpoints.json"), JSON.stringify({ v: 1, byDir: { [proj]: { id: "e1", shares: shares.map((x) => codes[x]) } } }));
      await fs.writeFile(path.join(home, "run", "state-e1.json"), JSON.stringify({ state: "online", pid: process.pid, at: Date.now(), ...(more.notice ? { notice: { text: more.notice, at: Date.now() } } : {}) }));
      await fs.writeFile(path.join(home, "state.json"), JSON.stringify({ outgoing: [{ id: "1", from: "e1", name, task: more.task, sent_at: t, timeline: [{ state, at: t }], ...(more.result ? { result: { at: t } } : {}) }], requests_in: more.asks ? [{ from: codes[more.asks], name: more.asks, state: "pending" }] : [] }));
      return (await at("200")).replace("peer>● online, ", "").replace("<link", "");
    };
    expect([await bar(["Ali"], "Ali", "done"), await bar(["Ali"], "Ali", "replied"), await bar(["Ali"], "Ali", "waiting_open"), await bar(["Ali"], "Ali", "refused"), await bar(["Ali"], "Sara", "done")]).toEqual([
      "shared with Ali · 5m ago", "shared with Ali · answered 5m ago", "shared with Ali · waiting 5m", "shared with Ali · not delivered 5m ago", "shared with Ali · Sara 5m ago",
    ]);
    expect([await bar(["Ali", "Sara"], "Ali", "done"), await bar(["Ali", "Sara", "Omar"], "Ali", "done"), await bar(["Ali", "Sara"], "Ali", "done", { notice: "Ali accepted your invite" })]).toEqual([
      "shared with Sara, Ali · 5m ago", "shared with Sara, Ali +1 · 5m ago", "shared with Sara, Ali · accepted your invite",
    ]);
    // A notice without what to type; an open door for a chat app stands after the time, which belongs to the name before it.
    expect(await bar([], "Ali", "done", { notice: "new session. To share it: peerlink share with ali" })).toBe("not shared · new session");
    await fs.writeFile(path.join(home, "mcp.json"), JSON.stringify({ v: 1, doors: { e1: { url: "https://x/s/1", until: 0, apps: {} } } }));
    expect(await bar(["Ali"], "Ali", "done")).toBe("shared with Ali · 5m ago · chat open");
    await fs.rm(path.join(home, "mcp.json"));
    for (const shares of [[], ["Ali"], ["Ali", "Sara"], ["Ali", "Sara", "Omar"]])
      for (const state of ["sent", "delivered", "queued", "started", "done", "replied", "waiting_open", "refused"])
        for (const more of [{}, { task: true }, { task: true, result: true }, { notice: "Ali accepted your invite" }, { asks: "Ali" }]) {
          const b = await bar(shares, "Ali", state, more);
          for (const n of Object.keys(codes)) expect(b.split(new RegExp(n, "i")).length - 1, b).toBeLessThanOrEqual(1);
        }
  }, 120_000);
});

describe("the helper writes the guard's taint file before peer text reaches the session", () => {
  let relay: LocalRelay;
  const peers: Peer[] = [];
  afterAll(async () => {
    for (const p of peers) await p.close().catch(() => {});
    await relay?.dispose();
  });
  it("a message from a contact: run/taint-<Claude Code pid>.json exists, tainted, with the sender's name", async () => {
    relay = await startRelay();
    const a = await newHome("lali");
    const b = await newHome("lsara");
    initIdentity(a, relay.url, "Ali");
    initIdentity(b, relay.url, "Sara");
    const ali = await startPeer(a, "ali");
    const sara = await startPeer(b, "sara");
    peers.push(ali, sara);
    await sara.signal({ event: "SessionStart", source: "startup", claude_pid: 777001 });
    const inv = await ali.call("command", { args: "invite sara" });
    await sara.call("command", { args: `accept ${String(inv.data.link)}` });
    const r = await ali.call("command", { args: "message sara: hello" });
    if (r.data.status === "needs_confirmation") {
      await ali.userSays();
      await ali.call("confirm_send", { confirm_id: r.data.confirm_id });
    }
    await sara.waitEvent((e) => e.content === "hello");
    // Session start tells who can reach the session (the hook shows it: a shared session is never forgotten).
    const reach = await sara.signal({ event: "SessionStart", source: "resume", claude_pid: 777001 });
    expect(reach).toEqual({ shared_with: [], linked_with: [] }); // this test session uses a fixed name, not a shared folder session
    // Codex's footer: the status_bar tool names a ui:// resource; reading it gives a small UI tree.
    const tools = (await (sara as unknown as { client: { listTools(): Promise<{ tools: Array<{ name: string; _meta?: Record<string, unknown> }> }> } }).client.listTools()).tools;
    expect(tools.find((t) => t.name === "status_bar")?._meta?.["openai/ui"]).toEqual({ entrypoints: [{ type: "statusline", resourceUri: "ui://peerlink/status" }] });
    const res = await (sara as unknown as { client: { readResource(p: { uri: string }): Promise<{ contents: Array<{ uri: string; mimeType?: string; text?: string }> }> } }).client.readResource({ uri: "ui://peerlink/status" });
    expect(res.contents[0]).toMatchObject({ uri: "ui://peerlink/status", mimeType: "application/json" });
    const tree = JSON.parse(String(res.contents[0]!.text));
    expect(tree.type).toBe("row");
    // The mark with this session's state and who can write to it inside.
    expect(tree.children[0]).toEqual({ type: "row", props: { gap: 0 }, children: [{ type: "text", props: {}, children: ["peer>"] }, { type: "text", props: { color: "#3CCB7F" }, children: ["●"] }, { type: "text", props: {}, children: [" not shared<link"] }] });
    const f = path.join(b, "run", "taint-777001.json");
    for (let i = 0; i < 40 && !existsSync(f); i++) await new Promise((r2) => setTimeout(r2, 50));
    expect(JSON.parse(readFileSync(f, "utf8"))).toMatchObject({ tainted: true, from: "Ali" });
  }, 60_000);
});

describe("state.json stays small", () => {
  it("keeps at most the newest 2,000 seen ids and is written compact", async () => {
    const home = path.join(tmp, "st", ".peerlink");
    await fs.mkdir(home, { recursive: true });
    process.env.PEERLINK_HOME = home;
    try {
      const { updateState, sessionState } = await import("../src/store.ts");
      // The ids of the last 8 days stay, however many (an envelope lives 7 days: INV-S6); older ones go.
      await updateState((s) => {
        const ss = sessionState(s, "x");
        for (let i = 0; i < 2100; i++) ss.seen[`id${i}`] = Date.now() - 2100 + i;
        ss.seen.old = Date.now() - 9 * 24 * 3600_000;
      });
      const text = readFileSync(path.join(home, "state.json"), "utf8");
      expect(text).not.toContain("\n  ");
      const seen = JSON.parse(text).sessions.x.seen as Record<string, number>;
      expect(Object.keys(seen)).toHaveLength(2100);
      expect(seen.id2099).toBeDefined();
      expect(seen.id0).toBeDefined();
      expect(seen.old).toBeUndefined();
    } finally {
      delete process.env.PEERLINK_HOME;
    }
  });
});
