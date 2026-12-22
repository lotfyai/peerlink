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
import { BAR_SIGN_COLOR, barModel, barParts, barText } from "../../../plugin/hooks/colors.mjs";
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

  it("a marker file of a version that still had tasks: the full guard decides; a task agent of that time is refused; other calls pass", async () => {
    const home = path.join(tmp, "gt", ".peerlink");
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    await fs.writeFile(path.join(home, "run", `task-424243-AB12CD34EF.json`), JSON.stringify({ msg_id: "AB12CD34EF", at: Date.now() }));
    const env = { PEERLINK_HOME: home, CLAUDE_PID: "424243" };
    const call = (extra: Record<string, unknown>) => JSON.stringify({ session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" }, cwd: tmp, ...extra });
    for (const agent_type of ["peerlink:peer-task", "peerlink:task-watch"]) {
      const blocked = await sh(path.join(HOOKS, "guard.sh"), [], env, call({ agent_id: "a1b2c3d4", agent_type }), 10_000);
      expect(JSON.parse(blocked.out).hookSpecificOutput, agent_type).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("peerlink has no tasks any more, so this agent cannot go on") });
    }
    // Another subagent, or the main thread: the normal guard (no peer turn here): allowed.
    expect((await sh(path.join(HOOKS, "guard.sh"), [], env, call({ agent_id: "a1b2c3d4", agent_type: "general-purpose" }), 10_000)).out).toBe("");
    expect((await sh(path.join(HOOKS, "guard.sh"), [], env, call({}), 10_000)).out).toBe("");
  });

  it("wait_task of a helper of that time (it runs until its session starts again): the call runs, and the rest of the turn is guarded", async () => {
    const home = path.join(tmp, "gw", ".peerlink");
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    const env = { PEERLINK_HOME: home, CLAUDE_PID: "424244" };
    // A helper of this Claude Code process that is there (the test's own process) and knows of no message now.
    await fs.writeFile(path.join(home, "run", "h-1.json"), JSON.stringify({ pid: process.pid, ancestors: [424244], sock: path.join(home, "run", "gone.sock"), started_at: 1 }));
    const wait =JSON.stringify({ session_id: "s1", tool_name: "mcp__plugin_peerlink_peerlink__wait_task", tool_input: { id: "#AB12CD34" }, cwd: tmp });
    expect(await sh(path.join(HOOKS, "guard.sh"), [], env, wait, 10_000)).toMatchObject({ code: 0, out: "" });
    expect(JSON.parse(readFileSync(path.join(home, "run", "taint-424244.json"), "utf8"))).toMatchObject({ tainted: true, from: "a task result", exposed: true });
    const after = await sh(path.join(HOOKS, "guard.sh"), [], env, JSON.stringify({ session_id: "s1", tool_name: "Bash", tool_input: { command: "npm test" }, cwd: tmp }), 10_000);
    expect(JSON.parse(after.out).hookSpecificOutput.permissionDecision).toBe("deny");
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

describe.skipIf(process.platform === "win32")("the monitor ends with its Claude Code", () => {
  it("Claude Code is gone with no end (a crash, kill -9): the monitor's tail ends by itself within 10 seconds; nothing is left with parent 1", async () => {
    const home = path.join(tmp, "m2", ".peerlink");
    // A stand-in Claude Code: it runs the monitor in a shell of its own, as Claude Code does.
    const agent = spawn(process.execPath, ["-e", `const c = require("node:child_process").spawn("/bin/sh", ["-c", "sh ${path.join(HOOKS, "monitor.sh")}"], { stdio: ["ignore", "pipe", "ignore"] }); setInterval(() => {}, 1000);`], { env: { PATH: process.env.PATH ?? "", HOME: os.homedir(), PEERLINK_HOME: home, CLAUDE_CODE_SESSION_ID: "sess-2" }, stdio: "ignore", detached: true });
    const pidFile = path.join(home, "run", "monitor-sess-2.pid");
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
    const tail = Number(readFileSync(pidFile, "utf8"));
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      await new Promise((r) => setTimeout(r, 500));
      expect(alive(tail)).toBe(true);
      process.kill(agent.pid!, "SIGKILL");
      for (let i = 0; i < 300 && alive(tail); i++) await new Promise((r) => setTimeout(r, 50));
      expect(alive(tail)).toBe(false);
    } finally {
      try {
        process.kill(-agent.pid!, "SIGKILL");
      } catch {
        /* all of it ended */
      }
    }
  }, 25_000);
});

describe("inside the mark", () => {
  it("online is a green dot with no word; every other state has its own sign and its word", () => {
    const m = (state: string | null, shared: string[]) => ((x) => `${x.sign} ${x.who}`)(barParts(barModel({ ep: { id: "e1", shares: shared }, contacts: shared.map((name) => ({ name, code: name })), live: state ? { state } : null })));
    // (A turn that runs is no state of the bar: the agent shows that it works. No helper: peerlink does not run here.)
    expect([m("online", ["sara"]), m("online", []), m(null, ["sara"]), m("working", ["sara"])]).toEqual(["● sara", "● not shared", "– off", "● sara"]);
    expect([m("lost", ["sara"]), m("failed", ["sara"]), m("closed", [])]).toEqual(["○ reconnecting", "✗ not connected", "– off"]);
    expect(new Set(["online", "lost", "failed", null].map((s) => m(s, [])[0])).size).toBe(4);
    // A new window before its first connection: "connecting", green; "reconnecting" (amber) only after it was online (d268af40).
    expect(m("connecting", ["sara"])).toBe("○ connecting");
    expect([BAR_SIGN_COLOR.connecting, BAR_SIGN_COLOR.lost]).toEqual(["online", "lost"]);
    // Many people: two names, then how many more; in a narrow window, a number.
    expect(m("online", ["a", "b", "c", "d", "e"])).toBe("● a, b +3");
    expect(barText(barParts(barModel({ ep: { id: "e1", shares: ["a", "b", "c"] }, contacts: ["a", "b", "c"].map((name) => ({ name, code: name })), live: { state: "online" } }), 10))).toBe("peer>● 3 people<link");
  });
});

describe("the status line is a small script", () => {
  it("runs with Node's own modules only and prints peerlink's mark after the person's own line", async () => {
    const src = readFileSync(path.join(HOOKS, "status-line.mjs"), "utf8");
    expect([...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1])).toEqual(["node:child_process", "node:crypto", "node:fs", "node:os", "node:path", "./colors.mjs"]);
    const home = path.join(tmp, "sl", ".peerlink");
    const proj = path.join(tmp, "sl-proj");
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    await fs.mkdir(proj, { recursive: true });
    await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ v: 1, contacts: [{ name: "Ali", code: "pl-AAAA-AAAA" }] }));
    const shares = (codes: string[]) => fs.writeFile(path.join(home, "endpoints.json"), JSON.stringify({ v: 1, byDir: { [proj]: { id: "e1", shares: codes } } }));
    const helper = (pid: number | null, state = "online") => (pid === null ? fs.rm(path.join(home, "run", "state-e1.json"), { force: true }) : fs.writeFile(path.join(home, "run", "state-e1.json"), JSON.stringify({ state, pid, at: Date.now() })));
    const cfg = path.join(tmp, "sl-claude");
    await fs.mkdir(cfg, { recursive: true });
    await fs.writeFile(path.join(cfg, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "echo my-own-line" } }));
    const run = (env: Record<string, string | undefined>) =>
      new Promise<string>((resolve) => {
        const all = { ...process.env, PEERLINK_HOME: home, CLAUDE_CONFIG_DIR: path.join(tmp, "none"), TERM: "xterm-256color", ...env } as Record<string, string>;
        for (const k of ["NO_COLOR", "COLUMNS"]) if (env[k] === undefined) delete all[k];
        const c = spawn(process.execPath, [path.join(HOOKS, "status-line.mjs")], { env: all });
        let o = "";
        c.stdout.on("data", (d) => (o += d));
        c.on("close", () => resolve(o.trim()));
        c.stdin.end(JSON.stringify({ workspace: { project_dir: proj } }));
      });
    await shares(["pl-AAAA-AAAA"]);
    await helper(process.pid);
    expect(await run({ NO_COLOR: "1", CLAUDE_CONFIG_DIR: cfg })).toBe("my-own-line · peer>● Ali<link");
    // Not shared: two dim words (no color here).
    await shares([]);
    expect(await run({ NO_COLOR: "1" })).toBe("peer>● not shared<link");
    // With colors. Online: the dot of the mark is green (#3CCB7F on a dark background), and needs no word.
    await shares(["pl-AAAA-AAAA"]);
    expect(await run({})).toBe("peer>\x1b[38;2;60;203;127m●\x1b[39m Ali<link");
    // No helper yet, and a helper that is gone: peerlink does not run in this conversation. One sign and one word, gray and dim.
    await helper(null);
    expect(await run({})).toBe("peer>\x1b[38;2;154;160;168m–\x1b[39m \x1b[2moff\x1b[22m<link");
    await helper(999999);
    expect(await run({ NO_COLOR: "1" })).toBe("peer>– off<link");
    // A narrow window: first no good thing, then the names become a number. The sign and "<link" always stay.
    await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ v: 1, contacts: ["Ali", "Sara", "Omar"].map((name, i) => ({ name, code: `pl-AAAA-AAA${"ABC"[i]}` })) }));
    await shares(["pl-AAAA-AAAA", "pl-AAAA-AAAB", "pl-AAAA-AAAC"]);
    await helper(process.pid);
    await fs.writeFile(path.join(home, "state.json"), JSON.stringify({ outgoing: [{ id: "1", from: "e1", name: "Ali", own: true, sent_at: Date.now(), timeline: [{ state: "replied", at: Date.now() }] }] }));
    const at = (columns: string) => run({ NO_COLOR: "1", COLUMNS: columns });
    expect([await at("100"), await at("30"), await at("20")]).toEqual(["peer>● Sara, Ali +1 · answered<link", "peer>● Sara, Ali +1<link", "peer>● 3 people<link"]);
    // No name stands two times, in any state: the person of the thing stands last in the list.
    const codes: Record<string, string> = { Ali: "pl-AAAA-AAAA", Sara: "pl-AAAA-AAAB", Omar: "pl-AAAA-AAAC" };
    const bar = async (people: string[], name: string, state: string, more: { notice?: string; asks?: string } = {}) => {
      const t = Date.now() - 5 * 60_000;
      await shares(people.map((x) => codes[x]!));
      await fs.writeFile(path.join(home, "run", "state-e1.json"), JSON.stringify({ state: "online", pid: process.pid, at: Date.now(), ...(more.notice ? { notice: { text: more.notice, at: Date.now(), who: "Ali", short: "accepted" } } : {}) }));
      await fs.writeFile(path.join(home, "state.json"), JSON.stringify({ outgoing: [{ id: "1", from: "e1", name, own: true, sent_at: t, timeline: [{ state, at: t }] }], requests_in: more.asks ? [{ from: codes[more.asks], name: more.asks, state: "pending" }] : [] }));
      return (await at("200")).replace("peer>● ", "").replace("<link", "");
    };
    expect([await bar(["Ali"], "Ali", "done"), await bar(["Ali"], "Ali", "replied"), await bar(["Ali"], "Ali", "waiting_open"), await bar(["Ali"], "Ali", "refused"), await bar(["Ali"], "Sara", "done")]).toEqual(["Ali · read", "Ali · answered", "Ali · waits", "Ali · not delivered", "Ali · Sara read"]);
    expect([await bar(["Ali", "Sara"], "Ali", "done"), await bar(["Ali", "Sara", "Omar"], "Ali", "done"), await bar(["Ali", "Sara"], "Ali", "done", { notice: "Ali accepted your invite" })]).toEqual(["Sara, Ali · read", "Sara, Ali +1 · read", "Sara, Ali · accepted"]);
    for (const people of [[], ["Ali"], ["Ali", "Sara"], ["Ali", "Sara", "Omar"]])
      for (const state of ["sent", "delivered", "queued", "started", "done", "replied", "waiting_open", "refused"])
        for (const more of [{}, { notice: "Ali accepted your invite" }, { asks: "Ali" }]) {
          const b = await bar(people, "Ali", state, more);
          for (const n of Object.keys(codes)) expect(b.split(new RegExp(n, "i")).length - 1, b).toBeLessThanOrEqual(1);
          // No time and no command, in any of them.
          expect(b, b).not.toMatch(/\d+m\b|\bago\b|peerlink /);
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
    // The news of the accept is on its way to Ali: until it is here, "message sara" answers "sara is not a contact yet".
    const known = async (): Promise<boolean> => (await fs.readFile(path.join(a, "contacts.json"), "utf8").catch(() => "")).includes('"Sara"');
    for (let i = 0; i < 200 && !(await known()); i++) await new Promise((r2) => setTimeout(r2, 50));
    const r = await ali.call("command", { args: "message sara: hello" });
    if (r.data.status === "needs_confirmation") {
      await ali.userSays();
      await ali.call("confirm_send", { confirm_id: r.data.confirm_id });
    } else expect(r.data.status, JSON.stringify(r.data)).toBe("delivered");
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
      // The ids of the last 30 days stay, however many (an envelope lives 7 days: INV-S6; nothing-stored keeps 30); older ones go.
      await updateState((s) => {
        const ss = sessionState(s, "x");
        for (let i = 0; i < 2100; i++) ss.seen[`id${i}`] = Date.now() - 2100 + i;
        ss.seen.old = Date.now() - 31 * 24 * 3600_000;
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
