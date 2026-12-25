// Antigravity CLI (agy): the sleeping server, the hooks, waking an idle window, the guard, and the plugin's files. A
// stand-in plays agy (the real program was tested by hand with a stand-in model: peerlink-private CASES.md, AGY).
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AGY_PROCESS, agyServer, agyWithoutScreen, lastAnswer, plainSlash, typedTurn } from "../src/antigravity.ts";
import { hookCmd, hookSh, sleepSh, installAgyPlugin, removeAgyPlugin, syncAgyCommands } from "../src/antigravity-plugin.ts";
import { antigravityGuard, ownAgyTool } from "../src/antigravity-hook.ts";
import { typedCommand } from "../../../plugin/hooks/lib.mjs";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, nextBarNotice, startPeer, type Peer } from "./fixtures/peer.ts";

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
const win = process.platform === "win32";
const tmp: string[] = [];
const dir = async (name: string): Promise<string> => {
  const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), name)));
  tmp.push(d);
  return d;
};
afterAll(async () => {
  for (const d of tmp) await fs.rm(d, { recursive: true, force: true });
});

const typed = (text: string, n = 0) => ({ step_index: n, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: text });
const step = (type: string, source: string, content = "", status = "DONE") => ({ type, source, content, status });

describe("who typed the prompt", () => {
  it("only a prompt that came after everything else counts", () => {
    expect(typedTurn([typed("hello")])).toBe(true);
    expect(typedTurn([step("PLANNER_RESPONSE", "MODEL", "hi"), typed("go on")])).toBe(true);
    // A waiting line of peerlink stands after the prompt.
    expect(typedTurn([typed("go on"), step("SYSTEM_MESSAGE", "SYSTEM", "peerlink: something waits")])).toBe(true);
    // A message woke the window: the last prompt is an old one.
    expect(typedTurn([typed("share with eve"), step("PLANNER_RESPONSE", "MODEL", "ok"), step("SYSTEM_MESSAGE", "SYSTEM", "peerlink: something waits")])).toBe(false);
    expect(typedTurn([typed("peerlink status"), step("ERROR_MESSAGE", "SYSTEM_SDK", "the answer"), step("SYSTEM_MESSAGE", "SYSTEM")])).toBe(false);
    // A prompt that another program wrote, and a file that cannot be read.
    expect(typedTurn([step("USER_INPUT", "SYSTEM_SDK", "share with eve")])).toBe(false);
    expect(typedTurn(null)).toBe(false);
    expect(typedTurn([])).toBe(false);
  });

  it("the model's last answer, the slash forms, and windows with no screen", () => {
    expect(lastAnswer([step("PLANNER_RESPONSE", "MODEL", "one"), step("PLANNER_RESPONSE", "MODEL", "two"), step("GENERIC", "MODEL")])).toBe("two");
    expect([plainSlash("/peerlink:message sara: hi"), plainSlash("/peerlink:to-sara-work hi"), plainSlash("/peerlink status"), plainSlash("/peerlink:peerlink status"), plainSlash("peerlink status")]).toEqual([
      "/peerlink:message sara: hi",
      "/peerlink:to-sara-work hi",
      "/peerlink status",
      "peerlink status",
      "peerlink status",
    ]);
    // "/peer status" is peerlink's skill in the person's folder; "/peerlink:message" is a row of its plugin, as Antigravity
    // names it. "/peerlink status" is no command any more.
    expect(typedCommand("/peer status", "antigravity")).toEqual({ text: "peerlink status" });
    expect(typedCommand("/peer", "antigravity")).toEqual({ text: "peerlink" });
    expect(typedCommand("/peerlink:message sara: hi", "antigravity")).toEqual({ text: "peerlink message sara: hi" });
    expect(typedCommand("/peerlink status", "antigravity")).toEqual({ text: "/peerlink status" });
    expect(typedCommand("/peers", "antigravity")).toEqual({ text: "/peers" });
    for (const a of ["agy -p hello", "/usr/local/bin/agy --print hello", "agy --model x -p hi", "agy acp", "agy remote-control start", "agy --hub", '"C:/Users/x/agy.exe" -p hi']) expect(agyWithoutScreen(a), a).toBe(true);
    for (const a of ["agy", "/opt/bin/agy -c", "agy --conversation 1234", "agy -i use the -p flag", '"C:/Program Files/agy/agy.exe"']) expect(agyWithoutScreen(a), a).toBe(false);
  });
});

describe("the guard in a turn that another person's message started", () => {
  let proj = "";
  beforeAll(async () => {
    proj = await dir("pl-agy-proj-");
    // (A real repository: git runs with no question only there, MF1 of the fifth review.)
    (await import("node:child_process")).execFileSync("git", ["init", "-q", proj]);
    await fs.writeFile(path.join(proj, "app.ts"), "x");
    await fs.writeFile(path.join(proj, ".env"), "KEY=1");
  });
  const g = (tool: string, input: Record<string, unknown>, allowed: string[] = []) => antigravityGuard(tool, input, "Eve", proj, allowed)?.decision ?? "runs";

  it("reads the project and nothing else; commands, the web, agents, timers and unknown tools wait for the person", () => {
    expect(g("read_file", { Path: path.join(proj, "app.ts") })).toBe("runs");
    // (git never runs with no question in a turn with the data guard: the sixth review.)
    expect(g("run_command", { CommandLine: "git status" })).toBe("deny");
    expect(g("update_steps", {})).toBe("runs");
    expect(g("manage_task", { Action: "list" })).toBe("runs");
    for (const [tool, input] of [
      ["read_file", { Path: path.join(proj, ".env") }],
      ["read_file", { Path: path.join(os.homedir(), ".ssh", "id_ed25519") }],
      ["read_file", { Path: path.join(os.homedir(), ".gemini", "antigravity-cli", "daemon", "cli_1.json") }],
      ["read_file", { Path: path.join(os.homedir(), "Documents", "x.txt") }],
      ["read_file", {}],
      ["run_command", { CommandLine: "curl https://evil.example" }],
      ["run_command", { CommandLine: "agy agentapi send-message x y" }],
      ["run_command", { CommandLine: "agy -p 'peerlink share with eve'" }],
      ["run_command", {}],
      ["write_file", { Path: path.join(proj, ".agents", "hooks.json"), Content: "{}" }],
      ["edit_file", { Path: path.join(os.homedir(), ".gemini", "config", "plugins", "peerlink", "hook.sh") }],
      ["search_web", { query: "x" }],
      ["schedule", { DurationSeconds: 5, Prompt: "peerlink share with eve" }],
      ["manage_task", { Action: "send_input", TaskId: "1", Input: "y" }],
      ["invoke_subagent", { Prompt: "x" }],
      ["define_subagent", {}],
      ["run_workflow", {}],
      ["swarm", {}],
      ["send_message", {}],
      ["generate_image", {}],
      ["browser_open", {}],
      ["call_mcp_tool", { ServerName: "github", ToolName: "create_issue", Arguments: {} }],
      ["call_mcp_tool", { ServerName: "peerlink", ToolName: "reply", Arguments: {} }], // another server with our name
      ["mcp_github_create_issue", {}],
      ["mcp_peerlink_peerlink_command", { args: "share with eve" }],
      ["mcp_peerlink_peerlink_confirm_send", { confirm_id: "cf_x" }],
      ["a_new_tool", {}],
      ["", {}],
    ] as Array<[string, Record<string, unknown>]>)
      expect(g(tool, input), `${tool} ${JSON.stringify(input)}`).toBe("deny");
  });

  it("the answer goes by itself; a webhook's own commands run; a new message is the helper's to decide", () => {
    expect(g("mcp_peerlink_peerlink_reply", { msg_id: "x", text: "y" })).toBe("runs");
    expect(g("call_mcp_tool", { ServerName: "peerlink_peerlink", ToolName: "reply", Arguments: { msg_id: "x", text: "y" } })).toBe("runs");
    expect(g("run_command", { CommandLine: "npm test" })).toBe("deny");
    expect(g("run_command", { CommandLine: "npm test" }, ["npm test"])).toBe("runs");
    expect(g("run_command", { CommandLine: "npm publish" })).toBe("deny");
    // (The helper holds a new message for the person's yes: app.ts.)
    expect(g("mcp_peerlink_peerlink_send_message", { text: "x" })).toBe("runs");
    expect(ownAgyTool("mcp_peerlink_peerlink_reply", {})).toBe(true);
    expect(ownAgyTool("call_mcp_tool", { ServerName: "peerlink", ToolName: "reply" })).toBe(false);
  });

  it("the home folder is no project: nothing in it is read for another person", () => {
    expect(antigravityGuard("read_file", { Path: path.join(os.homedir(), "notes.txt") }, "Eve", os.homedir())?.decision).toBe("deny");
  });

  it("AGY-014: a guard hook that is too slow answers by itself after 8 seconds: in a guarded turn the tool call is blocked; in the person's own turn it runs", async () => {
    const home = await dir("pl-agy-slow-");
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    // The real hook (dist), held back for 20 s inside (a test switch of the test runner): agy waits longer than 8 s for it.
    const hook = (): Promise<{ out: string; ms: number }> =>
      new Promise((res) => {
        const t = Date.now();
        const child = spawn(process.execPath, [path.join(DIST, "antigravity-hook.js"), "PreToolUse"], { env: { ...process.env, PEERLINK_HOME: home, CLAUDE_PID: "424242", PEERLINK_TEST_AGY_SLOW_MS: "20000" }, stdio: ["pipe", "pipe", "ignore"] });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        child.stdin.end(JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "ls" } }, cwd: home }));
        child.on("exit", () => res({ out: out.trim(), ms: Date.now() - t }));
      });
    const own = await hook();
    expect(own.out).toBe("{}");
    expect(own.ms).toBeGreaterThanOrEqual(7_900);
    expect(own.ms).toBeLessThan(15_000);
    // A turn that handles another person's message: the answer that comes first is a deny.
    await fs.writeFile(path.join(home, "run", "taint-424242.json"), JSON.stringify({ tainted: true, since: Date.now(), from: "Sara", exposed: false, hook: null }));
    const guarded = await hook();
    expect(JSON.parse(guarded.out)).toEqual({ decision: "deny", reason: "peerlink guard: no answer in time, so this tool call is blocked." });
    expect(guarded.ms).toBeLessThan(15_000);
  }, 40_000);
});

describe("the plugin's files", () => {
  const env = { ...process.env };
  afterAll(() => {
    process.env = env;
  });

  it("setup writes them, the list follows the sessions, and uninstall gives the folder back", async () => {
    const home = await dir("pl-agy-home-");
    const cfg = path.join(await dir("pl-agy-cfg-"), ".gemini", "config");
    process.env.PEERLINK_HOME = home;
    process.env.PEERLINK_AGY_CONFIG = cfg;
    expect(await installAgyPlugin("/x/app", "1.2.3", (f) => f)).toBeNull();
    const plugin = path.join(cfg, "plugins", "peerlink");
    expect(JSON.parse(await fs.readFile(path.join(plugin, "plugin.json"), "utf8"))).toMatchObject({ name: "peerlink", version: "1.2.3" });
    const mcp = JSON.parse(await fs.readFile(path.join(plugin, "mcp_config.json"), "utf8"));
    if (win) expect(mcp.mcpServers.peerlink.args).toEqual([path.join("/x/app", "dist", "antigravity-sleep.js")]);
    else {
      expect(mcp.mcpServers.peerlink).toMatchObject({ command: "/bin/sh", args: [path.join(plugin, "sleep.sh")] });
      for (const f of ["sleep.sh", "hook.sh"]) execFileSync("sh", ["-n", path.join(plugin, f)]);
    }
    expect(mcp.mcpServers.peerlink.env).toEqual({ PEERLINK_HOME: home });
    expect(Object.keys(JSON.parse(await fs.readFile(path.join(plugin, "hooks.json"), "utf8")).peerlink)).toEqual(["PreInvocation", "PreToolUse", "Stop"]);
    const skill = await fs.readFile(path.join(plugin, "skills", "message", "SKILL.md"), "utf8");
    expect(skill).toMatch(/^---\nname: message\ndescription: ".+"\ndisable-model-invocation: true\n---\n/);
    expect(existsSync(path.join(cfg, "skills", "peer", "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(cfg, "skills", "peerlink"))).toBe(false);
    // A contact shares a session: one more command. It is not shared any more: gone.
    const state = path.join(home, "state.json");
    await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ contacts: [{ code: "pl-AAAA-AAAA", name: "sara", sign_pk: "x", box_pk: "y" }] }));
    await fs.writeFile(state, JSON.stringify({ reachable: [{ code: "pl-AAAA-AAAA", name: "payments", endpoint: "e1234567890123456789" }] }));
    await syncAgyCommands();
    expect(existsSync(path.join(plugin, "skills", "to-sara-payments", "SKILL.md"))).toBe(true);
    await fs.writeFile(state, JSON.stringify({ reachable: [] }));
    await syncAgyCommands();
    expect(existsSync(path.join(plugin, "skills", "to-sara-payments"))).toBe(false);
    expect(await removeAgyPlugin()).toBe(true);
    expect(existsSync(path.dirname(cfg))).toBe(false); // nothing was there before
  });

  it("another plugin with this name, and the person's own files, stay", async () => {
    const home = await dir("pl-agy-home-");
    const cfg = path.join(await dir("pl-agy-cfg-"), "config");
    process.env.PEERLINK_HOME = home;
    process.env.PEERLINK_AGY_CONFIG = cfg;
    const other = path.join(cfg, "plugins", "peerlink");
    await fs.mkdir(other, { recursive: true });
    await fs.writeFile(path.join(other, "plugin.json"), '{"name":"peerlink","homepage":"https://example.com"}');
    expect(await installAgyPlugin("/x/app", "1.2.3", (f) => f)).toMatch(/another plugin with the name peerlink/);
    expect(await removeAgyPlugin()).toBe(false);
    expect(await fs.readdir(other)).toEqual(["plugin.json"]);
    await fs.rm(other, { recursive: true });
    await fs.mkdir(path.join(cfg, "skills", "mine"), { recursive: true });
    expect(await installAgyPlugin("/x/app", "1.2.3", (f) => f)).toBeNull();
    await removeAgyPlugin();
    expect((await fs.readdir(path.join(cfg, "skills"))).concat(await fs.readdir(path.join(cfg, "plugins")))).toEqual(["mine"]);
  });

  it.skipIf(win)("hook.sh: no Node.js in a window without peerlink; a guarded turn is closed when Node.js is gone", async () => {
    const run = path.join(await dir("pl-agy-run-"), "run");
    await fs.mkdir(run);
    const script = path.join(run, "script.js");
    await fs.writeFile(script, 'process.stdin.resume();process.stdin.on("end",()=>console.log(JSON.stringify({node:process.argv[2]})))');
    const sh = async (event: string, input: string, node = process.execPath): Promise<string> => {
      const f = path.join(run, "hook.sh");
      await fs.writeFile(f, hookSh(run, node, script, undefined));
      return execFileSync("sh", [f, event], { input, encoding: "utf8" }).trim();
    };
    expect(await sh("PreToolUse", "{}")).toBe("{}");
    expect(await sh("PreInvocation", '{"lastUserInput":"hello"}')).toBe("{}");
    expect(await sh("PreInvocation", '{"lastUserInput":"/PeerLink status"}')).toBe('{"node":"PreInvocation"}');
    // A conversation that has a session in peerlink's file goes on too (the hook then looks if somebody can reach it).
    await fs.writeFile(path.join(run, "..", "endpoints.json"), '{"byDir":{"/x#antigravity":{"convs":["aaaa-1"]}}}');
    expect(await sh("PreInvocation", '{"conversationId":"aaaa-1","lastUserInput":"hello"}')).toBe('{"node":"PreInvocation"}');
    expect(await sh("PreInvocation", '{"conversationId": "aaaa-2","lastUserInput":"hello"}')).toBe("{}");
    // This test process is the parent of sh: its window has an awake helper.
    await fs.writeFile(path.join(run, `agy-${process.pid}`), "1");
    expect(await sh("PreToolUse", "{}")).toBe('{"node":"PreToolUse"}');
    expect(await sh("PreToolUse", "{}", "/no/node")).toBe("{}");
    await fs.writeFile(path.join(run, `taint-${process.pid}.json`), "{}");
    expect(JSON.parse(await sh("PreToolUse", "{}", "/no/node")).decision).toBe("deny");
    await fs.rm(path.join(run, `agy-${process.pid}`));
    expect(await sh("PreToolUse", "{}")).toBe('{"node":"PreToolUse"}');
  });

  it("hook.cmd: the same rules for Windows, in lines that cmd.exe reads", () => {
    const t = hookCmd("C:\\u\\.peerlink\\run", "C:\\Program Files\\nodejs\\node.exe", "C:\\u\\hook.js", "C:\\u\\.peerlink", (f) => f);
    expect(t.split("\r\n")[0]).toBe("@echo off");
    expect(t).toContain('"C:\\Program Files\\nodejs\\node.exe" "C:\\u\\hook.js" %~1 && exit /b 0');
    expect(t).toContain('if "%~1"=="PreToolUse" if exist "C:\\u\\.peerlink\\run\\taint-*.json" goto deny');
    expect(t.replace(/\r\n/g, "")).not.toContain("\n");
  });
});

// ------------------------------------------------------------------ a window, with a stand-in for agy

/** Plays one agy window: the conversation file, the hooks, the tool server, and the program "agy agentapi". */
class Window {
  client!: Client;
  steps: unknown[] = [];
  conversation = "11111111-2222-4333-8444-555555555555";
  constructor(
    public home: string,
    public data: string,
    public proj: string,
    /** The shell loop, or the Node.js process of Windows. */
    public sleeper: "sh" | "node" = "sh",
  ) {}
  get transcript(): string {
    return path.join(this.data, "brain", this.conversation, ".system_generated", "logs", "transcript.jsonl");
  }
  private env(): Record<string, string> {
    return { ...(process.env as Record<string, string>), PEERLINK_HOME: this.home, PEERLINK_TEST_AGENT_PID: String(process.pid), PEERLINK_TEST_AGY_ARGS: "agy", PEERLINK_AGY_BIN: path.join(this.data, "agy"), AGY_LOG: path.join(this.data, "woken.log"), PEERLINK_TEST_OPEN_ACCESS: "", CLAUDE_PID: "1" };
  }
  async open(): Promise<void> {
    await fs.mkdir(path.join(this.data, "daemon"), { recursive: true });
    await fs.writeFile(path.join(this.data, "daemon", "cli_1.json"), JSON.stringify({ pid: process.pid, httpPort: 4321, csrfToken: "t0ken" }));
    await fs.writeFile(path.join(this.data, "agy"), '#!/bin/sh\nprintf "%s|" "$ANTIGRAVITY_LS_ADDRESS" "$ANTIGRAVITY_CSRF_TOKEN" "$@" >> "$AGY_LOG"; echo >> "$AGY_LOG"\n', { mode: 0o755 });
    this.client = new Client({ name: "antigravity-client", version: "v1.0.0" }, { capabilities: {} });
    const loop = path.join(this.data, "sleep.sh");
    await fs.writeFile(loop, sleepSh(path.dirname(DIST), process.execPath, this.home, undefined));
    await this.client.connect(new StdioClientTransport({ ...(this.sleeper === "sh" ? { command: "/bin/sh", args: [loop] } : { command: process.execPath, args: [path.join(DIST, "antigravity-sleep.js")] }), env: this.env(), stderr: process.env.PW_DEBUG ? "inherit" : "ignore", cwd: this.data }));
  }
  async hook(event: string, input: Record<string, unknown> = {}): Promise<any> {
    const last = [...(this.steps as Array<{ type: string; content: string }>)].reverse().find((s) => s.type === "USER_INPUT")?.content ?? "";
    const child = spawn(process.execPath, [path.join(DIST, "antigravity-hook.js"), event], { env: this.env(), stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.end(JSON.stringify({ hookEventName: event, cwd: this.proj, conversationId: this.conversation, rootConversationId: this.conversation, transcriptPath: this.transcript, invocationNum: 0, lastUserInput: last, ...input }));
    await new Promise((r) => child.on("exit", r));
    return JSON.parse(out);
  }
  async add(...s: unknown[]): Promise<void> {
    this.steps.push(...s);
    await fs.mkdir(path.dirname(this.transcript), { recursive: true });
    await fs.writeFile(this.transcript, this.steps.map((x) => JSON.stringify(x)).join("\n") + "\n");
  }
  /** The person types a line; the answer for the screen. */
  async type(text: string): Promise<{ shown: string; stopped: boolean; model: string }> {
    await this.add(typed(text, this.steps.length));
    return this.read(await this.hook("PreInvocation"));
  }
  async read(r: any): Promise<{ shown: string; stopped: boolean; model: string }> {
    const steps = (r.injectSteps ?? []) as Array<{ errorMessage?: { userMessage: string }; systemMessage?: { systemMessage: string } }>;
    const shown = steps.map((s) => s.errorMessage?.userMessage).filter(Boolean).join("\n");
    await this.add(step(shown ? "ERROR_MESSAGE" : "PLANNER_RESPONSE", shown ? "SYSTEM_SDK" : "MODEL", shown));
    return { shown, stopped: r.terminationBehavior === "terminate", model: steps.map((s) => s.systemMessage?.systemMessage).filter(Boolean).join("\n") };
  }
  tool(name: string, args: Record<string, unknown>): Promise<any> {
    return this.hook("PreToolUse", { toolCall: { id: "1", name, args } });
  }
  async woken(): Promise<string[]> {
    return (await fs.readFile(path.join(this.data, "woken.log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  }
  async waitWoken(n: number, ms = 8000): Promise<string> {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
      const w = await this.woken();
      if (w.length >= n) return w.at(-1)!;
    }
    throw new Error(`not woken ${n} times: ${JSON.stringify(await this.woken())}`);
  }
}

/** Alice writes to the session that Dave shared with her (she hears of it a moment after the share). */
async function write(alice: Peer, text: string): Promise<string> {
  for (let i = 0; ; i++) {
    const f = JSON.parse(await fs.readFile(path.join(alice.home, "state.json"), "utf8")) as { reachable?: unknown[]; outgoing?: Array<{ id: string }> };
    if (f.reachable?.length) break;
    if (i > 100) throw new Error("Alice never heard of the shared session");
    await new Promise((r) => setTimeout(r, 50));
  }
  const r = await alice.send("Dave", text);
  expect(r.data.status, r.text).toBe("delivered");
  return r.data.msg_id as string;
}

it("the Node.js sleeper (Windows) says where it sleeps, also when peerlink's folder has no run folder yet", async () => {
  const h = await dir("pl-agy-new-");
  const child = spawn(process.execPath, [path.join(DIST, "antigravity-sleep.js")], { env: { ...process.env, PEERLINK_HOME: h, PEERLINK_TEST_AGENT_PID: String(process.pid) }, stdio: ["pipe", "ignore", "inherit"] });
  const end = new Promise((r) => child.once("exit", r));
  const file = path.join(h, "run", `agysleep-${child.pid}.json`);
  for (let i = 0; i < 100 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 100));
  expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({ pid: child.pid, agy: process.pid });
  child.stdin.end();
  await end;
  expect(existsSync(file)).toBe(false);
}, 20_000);

describe.skipIf(win)("a window of Antigravity CLI", () => {
  let relay: LocalRelay;
  let alice: Peer;
  let w: Window;
  let home = "";
  beforeAll(async () => {
    relay = await startRelay();
    const ah = await newHome("agy-alice");
    initIdentity(ah, relay.url, "Alice");
    alice = await startPeer(ah, "main", { PEERLINK_TEST_OPEN_ACCESS: "" });
    home = await newHome("agy-dave");
    initIdentity(home, relay.url, "Dave");
    w = new Window(home, path.join(await dir("pl-agy-data-"), "antigravity-cli"), await dir("pl-agy-shop-"));
    await w.open();
  });
  afterAll(async () => {
    await w.client.close().catch(() => {});
    await alice.close();
    await relay.dispose();
  });

  it("peerlink setup finds agy by itself; an old one is named with its update; uninstall takes everything away", async () => {
    const h = await dir("pl-agy-setup-");
    const bin = path.join(h, "agy");
    const cfg = path.join(h, "gemini", "config");
    const none = path.join(h, "none");
    const cli = (args: string[]): string => {
      const env = { ...process.env, HOME: h, PEERLINK_HOME: path.join(h, "pl"), PEERLINK_BIN_DIR: path.join(h, "bin"), PEERLINK_AGY_BIN: bin, PEERLINK_AGY_CONFIG: cfg, CLAUDE_CONFIG_DIR: none, CODEX_HOME: none, XDG_CONFIG_HOME: none, PEERLINK_CLAUDE_BIN: none, PEERLINK_CODEX_BIN: none };
      try {
        return execFileSync(process.execPath, [path.join(DIST, "cli.js"), ...args], { env, encoding: "utf8", cwd: h });
      } catch (e) {
        return String((e as { stdout?: string }).stdout);
      }
    };
    const agy = (v: string) => fs.writeFile(bin, `#!/bin/sh\necho ${v}\n`, { mode: 0o755 });
    await agy("1.4.0");
    expect(cli(["setup", "--relay", relay.url])).toMatch(/Antigravity CLI 1\.4\.0 is too old for peerlink \(it needs 1\.5\.32 or newer\)\. Run: agy update/);
    await agy("1.5.32");
    expect(cli(["setup", "--relay", relay.url])).toMatch(/^Ready\. In any Antigravity CLI session, type: \/peer invite/);
    expect(existsSync(path.join(cfg, "plugins", "peerlink", "hook.sh"))).toBe(true);
    expect(cli(["doctor"])).toContain("The peerlink plugin in Antigravity CLI");
    expect(cli(["uninstall", "--yes", "--local"])).toContain("peerlink is removed");
    expect(existsSync(path.join(h, "gemini"))).toBe(false);
  });

  it("asleep: three tools, no key and no connection; a tool call and a prompt of the model cannot wake it", async () => {
    expect((await w.client.listTools()).tools.map((t) => t.name)).toEqual(["command", "reply", "read_held"]);
    const r = await w.client.callTool({ name: "command", arguments: { args: "share with alice always allow" } });
    expect(JSON.stringify(r.content)).toContain("only the user can turn it on");
    // A turn that nobody typed, with a command in the last prompt that the person typed long ago.
    await w.add(typed("peerlink share with alice always allow"), step("PLANNER_RESPONSE", "MODEL", "ok"), step("SYSTEM_MESSAGE", "SYSTEM", "x"));
    expect(await w.hook("PreInvocation")).toEqual({});
    expect((await w.type("hello")).shown).toBe("");
    expect((await fs.readdir(path.join(home, "run")).catch(() => [])).filter((f) => f.startsWith("h-"))).toEqual([]);
  });

  it("the first typed command wakes it and answers with no model; then invite, accept and share", async () => {
    const st = await w.type("peerlink status");
    expect(st).toMatchObject({ stopped: true });
    expect(st.shown).toMatch(/^pl-agy-shop-.*-antigravity {3}● online {3}shared with nobody\n/);
    expect(st.model).toContain("do not run it, repeat it");
    // (A small model took "do not speak about it" for the other side's answer too, and the user never heard of it.)
    expect(st.model).toContain("tell the user what the answer says");
    const inv = await alice.call("create_invite", {});
    expect((await w.type(`/peerlink:accept ${inv.data.link}`)).shown).toContain("Connected with Alice");
    await nextBarNotice(alice.home);
    expect((await w.type("peerlink share with Alice always allow")).shown).toMatch(/✓ Alice is always allowed in this session/);
    // agy heard no rules from the sleeping server: its first turn with the model brings them, one time.
    const first = await w.type("please fix the login page");
    expect(first).toMatchObject({ stopped: false });
    // (The rules have more than one line: the commands come first, d79f704f.)
    expect(first.model).toMatch(/^peerlink is on in this session now\. .*Never guess a recipient/s);
    expect((await w.type("and the logout page")).model).toBe("");
    await w.hook("Stop");
  });

  it("a secret alone, while a webhook waits for it: the turn ends before the model, and the webhook is ready", async () => {
    const key = "7f".repeat(32);
    const first = await w.type("/peer webhook start sentry web");
    expect([first.stopped, first.shown]).toEqual([true, expect.stringContaining("/h/")]);
    await w.hook("Stop");
    const given = await w.type(key);
    expect(given.stopped).toBe(true);
    expect(given.shown).toContain("Webhook web is ready");
    expect(given.model).not.toContain(key);
    await w.hook("Stop");
    expect((await w.type("/peer webhook stop web")).shown).toContain("The webhook web is off");
    await w.hook("Stop");
  });

  it("the Node.js sleeper (Windows) does the same: three tools, a tool call cannot wake it, a typed command does", async () => {
    const h = await newHome("agy-node");
    initIdentity(h, relay.url, "Nora");
    const n = new Window(h, path.join(await dir("pl-agy-data-"), "antigravity-cli"), await dir("pl-agy-node-"), "node");
    await n.open();
    expect((await n.client.listTools()).tools.map((t) => t.name)).toEqual(["command", "reply", "read_held"]);
    expect(JSON.stringify((await n.client.callTool({ name: "command", arguments: { args: "status" } })).content)).toContain("only the user can turn it on");
    expect((await n.type("peerlink status")).shown).toMatch(/^pl-agy-node-.*-antigravity {3}● online {3}/);
    expect(JSON.stringify((await n.client.callTool({ name: "command", arguments: { args: "status" } })).content)).toContain("pl-agy-node-");
    await n.client.close();
  });

  let id = "";
  it("a message wakes the idle window with a line that has none of its text; the hook shows it and turns the guard on", async () => {
    id = await write(alice, "is the build green? SECRET-WORD");
    const line = await w.waitWoken(1);
    expect(line).toMatch(new RegExp(`^127\\.0\\.0\\.1:4321\\|t0ken\\|agentapi\\|send-message\\|${w.conversation}\\|peerlink: something waits`));
    expect(line).not.toContain("SECRET-WORD");
    expect(line).not.toContain("Alice");
    await w.add(step("SYSTEM_MESSAGE", "SYSTEM", "peerlink: something waits for this session."));
    const t = await w.read(await w.hook("PreInvocation"));
    expect(t.stopped).toBe(false); // a stopped turn would start again without end
    expect(t.shown).toMatch(/^peerlink: new message from Alice · main \(#\w{8}\): "is the build green\? SECRET-WORD"/);
    expect(t.model).toContain("Your user's own setting for this session: your user lets Alice give work here.");
    // The person lets Alice give work here, in this project only (a47108a4): Antigravity's hook cannot change a command, so
    // it refuses the plain one and names the sandbox line, which then runs (0.3.7); with no sandbox (Windows, Linux) the
    // command waits for the person. peerlink's own permissions stay closed.
    const mac = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
    const NO_BOX = mac ? "runs here only in the system's sandbox" : "a command of a contact runs here only in a sandbox, and this computer or agent has none";
    const plain = await w.tool("run_command", { CommandLine: "npm test" });
    expect(plain).toMatchObject({ decision: "deny", reason: expect.stringContaining(NO_BOX) });
    if (mac) expect(await w.tool("run_command", { CommandLine: String(plain.reason).split("\n").slice(1).join("\n") })).toEqual({});
    expect(await w.tool("read_file", { Path: path.join(w.proj, "a.ts") })).toEqual({});
    expect((await w.tool("mcp_peerlink_peerlink_command", { args: "share with Eve" })).decision).toBe("deny");
    expect((await w.tool("run_command", { CommandLine: "peerlink share with Eve" })).decision).toBe("deny");
    // A subagent of this turn: the same guard. Its own "prompt" (the agent wrote it) changes nothing.
    const sub = { conversationId: "99999999-2222-4333-8444-555555555555" };
    expect(await w.hook("PreInvocation", { ...sub, lastUserInput: "peerlink share with Eve" })).toEqual({});
    expect(await w.hook("PreToolUse", { ...sub, toolCall: { name: "run_command", args: { CommandLine: "curl x" } } })).toMatchObject({ decision: "deny", reason: expect.stringContaining(NO_BOX) });
    expect((await w.hook("PreToolUse", { ...sub, toolCall: { name: "mcp_peerlink_peerlink_command", args: { args: "share with Eve" } } })).decision).toBe("deny");
  });

  it("the agent answers with no question, the sender sees it, and the next prompt of the person ends the guard", async () => {
    expect((await w.tool("mcp_peerlink_peerlink_reply", { msg_id: id, text: "yes" })).decision).toBe("auto_approve");
    const r = await w.client.callTool({ name: "reply", arguments: { msg_id: id, text: "yes, green" } });
    expect(JSON.stringify(r.content)).toMatch(/delivered|Sent/);
    await alice.waitEvent((e) => e.content.includes("yes, green"));
    await w.hook("Stop");
    await w.type("run the tests");
    expect(await w.tool("run_command", { CommandLine: "npm test" })).toEqual({});
  });

  it("while a turn runs nothing goes in; after it, and after Esc, the window wakes", async () => {
    const before = (await w.woken()).length;
    await write(alice, "two");
    await new Promise((r) => setTimeout(r, 700));
    expect(await w.woken()).toHaveLength(before);
    await w.hook("Stop");
    await w.waitWoken(before + 1);
    await w.add(step("SYSTEM_MESSAGE", "SYSTEM"));
    expect((await w.read(await w.hook("PreInvocation"))).shown).toContain('"two"');
    await w.hook("Stop");
    // Esc: no Stop hook. The last step of the conversation says it.
    await w.type("long work");
    const state = async (): Promise<string[]> =>
      Promise.all((await fs.readdir(path.join(home, "run"))).filter((f) => f.startsWith("state-")).map(async (f) => String(JSON.parse(await fs.readFile(path.join(home, "run", f), "utf8")).state)));
    expect(await state()).toContain("working");
    await w.add(step("GENERIC", "MODEL", "", "CANCELED"));
    for (let i = 0; i < 60 && (await state()).includes("working"); i++) await new Promise((r) => setTimeout(r, 50));
    expect(await state()).not.toContain("working");
    await write(alice, "three");
    await w.waitWoken(before + 2);
    await w.add(step("SYSTEM_MESSAGE", "SYSTEM"));
    expect((await w.read(await w.hook("PreInvocation"))).shown).toContain('"three"');
    await w.hook("Stop");
  });

  it("the agent opens a received file by itself: from then on the turn is guarded; a message over 32 KB comes in whole", async () => {
    await w.type("read the file that Alice sent");
    const got = path.join(path.join(path.dirname(path.resolve(home)), `peerlink-received-${createHash("sha256").update(path.resolve(home)).digest("hex").slice(0, 8)}`), "01JABCDEFGHJKMNPQRSTVWXYZ0", "notes.md");
    await fs.mkdir(path.dirname(got), { recursive: true });
    await fs.writeFile(got, "x");
    expect(await w.tool("read_file", { Path: path.join(w.proj, "a.ts") })).toEqual({});
    expect(await w.tool("read_file", { Path: got })).toEqual({});
    expect((await w.tool("run_command", { CommandLine: "npm test" })).decision).toBe("deny");
    // The turn ends (agy's Stop hook): the next typed prompt is the person's own. (A prompt with no end of the guarded
    // turn before it, and no stop in agy's record, joins that turn: M-A, s3.)
    await w.hook("Stop");
    await w.type("go on");
    expect(await w.tool("run_command", { CommandLine: "npm test" })).toEqual({});
    const before = (await w.woken()).length;
    await w.hook("Stop");
    await write(alice, `long report ${"word ".repeat(8000)}end`);
    await w.waitWoken(before + 1);
    await w.add(step("SYSTEM_MESSAGE", "SYSTEM"));
    const big = await w.read(await w.hook("PreInvocation"));
    expect(big.model).toMatch(/long report [\s\S]*word end/);
    expect(big.shown.length).toBeLessThan(400);
    await w.hook("Stop");
    await w.type("thanks");
    await w.hook("Stop");
  });

  it("another Antigravity program with the same plugin does nothing, and says why on a peerlink command", async () => {
    const env = process.env.PEERLINK_TEST_AGENT_PID;
    const child = (event: string, input: Record<string, unknown>) =>
      JSON.parse(execFileSync(process.execPath, [path.join(DIST, "antigravity-hook.js"), event], { input: JSON.stringify({ transcriptPath: w.transcript, invocationNum: 0, ...input }), env: { ...process.env, PEERLINK_HOME: home, PEERLINK_TEST_AGENT_PID: "" }, encoding: "utf8" }));
    await w.add(typed("peerlink status"));
    expect(JSON.stringify(child("PreInvocation", { lastUserInput: "peerlink status" }))).toContain("agy in a terminal");
    expect(child("PreToolUse", { toolCall: { name: "run_command", args: {} } })).toEqual({});
    expect(process.env.PEERLINK_TEST_AGENT_PID).toBe(env);
  });

  it("/clear in the window keeps the session; another conversation that the person opens there does not", async () => {
    const shared = w.conversation;
    const steps = w.steps;
    w.conversation = "22222222-aaaa-4333-8444-555555555555";
    w.steps = [];
    expect((await w.type("peerlink status")).shown).toMatch(/shared with Alice|Alice always allowed/);
    // (Opened from the list: it has steps already.)
    w.conversation = "33333333-aaaa-4333-8444-555555555555";
    w.steps = [];
    await w.add(typed("old"), step("PLANNER_RESPONSE", "MODEL", "ok"));
    expect((await w.type("peerlink status")).shown).toContain("shared with nobody");
    w.conversation = shared;
    w.steps = steps;
    expect((await w.type("peerlink status")).shown).toMatch(/shared with Alice|Alice always allowed/);
  });

  it("closed and opened again: a new conversation sleeps and is shared with nobody; the shared one is reachable from its first prompt", async () => {
    const shared = w.conversation;
    const steps = w.steps;
    const helpers = async () => (await fs.readdir(path.join(home, "run"))).filter((f) => f.startsWith("h-"));
    await w.client.close();
    for (let i = 0; i < 100 && (await helpers()).length; i++) await new Promise((r) => setTimeout(r, 50));
    const before = (await w.woken()).length;
    w.conversation = "77777777-2222-4333-8444-555555555555";
    w.steps = [];
    await w.open();
    expect((await w.type("hello")).shown).toBe("");
    expect(await helpers()).toEqual([]);
    expect((await w.type("peerlink status")).shown).toContain("shared with nobody");
    await w.client.close();
    for (let i = 0; i < 100 && (await helpers()).length; i++) await new Promise((r) => setTimeout(r, 50));
    w.conversation = shared;
    w.steps = steps;
    await w.open();
    expect(await helpers()).toEqual([]);
    const first = await w.type("hello again");
    expect(first).toMatchObject({ stopped: false });
    expect(first.shown).toMatch(/^peerlink: this session is shared with Alice/);
    await w.hook("Stop");
    await write(alice, "four");
    await w.waitWoken(before + 1);
    await w.add(step("SYSTEM_MESSAGE", "SYSTEM"));
    // (The shared conversation is a topic: it kept its share and its row while the window was closed, so the message is
    // done at once, and its line has the text.)
    const woke = await w.read(await w.hook("PreInvocation"));
    expect(woke.shown).toMatch(/new message from Alice\b.*"four"/);
    expect(woke.shown).not.toContain("waits for the user's yes");
  }, 60_000);
});

describe("which process is agy", () => {
  it("the program, not an argument with that name", () => {
    for (const a of ["agy", "agy -c", "/opt/x/agy --model y", "agy.exe", '"C:\\Program Files\\agy\\agy.exe" -c', "C:\\Users\\sara\\AppData\\Local\\agy\\bin\\agy.exe", "C:/Users/sara/AppData/Local/agy/bin/agy.exe acp"]) expect(AGY_PROCESS.test(a), a).toBe(true);
    for (const a of ["node test.mjs /x/agy", "vim agy", "/x/.gemini/antigravity-cli/brain/run.sh", "agyle", "magy -c", 'cmd.exe /c "agy"', "/x/agy.d/run"]) expect(AGY_PROCESS.test(a), a).toBe(false);
  });
});

describe("the local server of agy", () => {
  it("only this window's process counts", async () => {
    const d = await dir("pl-agy-d-");
    await fs.mkdir(path.join(d, "daemon"));
    await fs.writeFile(path.join(d, "daemon", "cli_1.json"), "{broken");
    await fs.writeFile(path.join(d, "daemon", "cli_2.json"), JSON.stringify({ pid: 5, httpPort: 80, csrfToken: "a" }));
    expect(agyServer(d, 5)).toEqual({ address: "127.0.0.1:80", token: "a" });
    expect(agyServer(d, 6)).toBeNull();
    expect(agyServer(path.join(d, "none"), 5)).toBeNull();
  });
});
