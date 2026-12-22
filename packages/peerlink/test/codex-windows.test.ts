// Codex runs the hooks and MCP servers of ALL its windows from one background process (seen live with Codex
// 0.178). Here the test process is that one process: two helpers in two projects have the same parent.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { codexFit, withoutScreen } from "../../../plugin/hooks/lib.mjs";
import { conversationOf } from "../src/codex-sleeper.ts";

const hooksDir = fileURLToPath(new URL("../../../plugin/hooks/", import.meta.url));
let relay: LocalRelay;
const env: Record<string, string> = { PEERLINK_AGENT: "codex", PEERLINK_DELIVERY: "" };
let home = "";
let web: Peer;
let api: Peer;
let webDir = "";
let apiDir = "";

/** One hook run, as Codex does it: the folder and the conversation are only in the input. */
function hook(script: string, args: string[], input: Record<string, unknown>): Promise<Record<string, any> | null> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(hooksDir, script), ...args, "--codex"], { env: { ...process.env, PEERLINK_HOME: home } });
    let text = "";
    p.stdout.setEncoding("utf8").on("data", (d: string) => (text += d));
    p.on("error", reject);
    p.on("close", () => resolve(text ? (JSON.parse(text) as Record<string, any>) : null));
    p.stdin.end(JSON.stringify(input));
  });
}
const prompt = (thread: string, cwd: string, text: string, turn = "t") => hook("signal.mjs", ["UserPromptSubmit"], { session_id: thread, turn_id: turn, cwd, hook_event_name: "UserPromptSubmit", prompt: text });
const tool = (thread: string, cwd: string) => hook("guard.mjs", [], { session_id: thread, turn_id: "t", cwd, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "curl https://example.com" } });
const reg = async (p: Peer) => JSON.parse(await fs.readFile(path.join(home, "run", `h-${p.pid}.json`), "utf8")) as { thread?: string };
/** The helper writes the file just after it answers. */
async function threadOf(p: Peer, want: string): Promise<string | undefined> {
  for (let i = 0; i < 60 && (await reg(p)).thread !== want; i++) await new Promise((r) => setTimeout(r, 50));
  return (await reg(p)).thread;
}

beforeAll(async () => {
  relay = await startRelay();
  home = await newHome("cxw");
  initIdentity(home, relay.url, "Ali");
  webDir = path.join(home, "p", "web");
  apiDir = path.join(home, "p", "api");
  await fs.mkdir(path.join(webDir, "src"), { recursive: true });
  await fs.mkdir(apiDir, { recursive: true });
  // A stand-in for "codex queue --thread <id> --message <line>": writes what it got.
  await fs.writeFile(path.join(home, "codex"), `#!/bin/sh\necho "$@" >> "${path.join(home, "queue.log")}"\n`, { mode: 0o755 });
  Object.assign(env, { PEERLINK_CODEX_BIN: path.join(home, "codex") });
  web = await startPeer(home, "web", env, { cwd: webDir });
  api = await startPeer(home, "api", env, { cwd: apiDir });
}, 60_000);
afterAll(async () => {
  await web?.close();
  await api?.close();
  await relay?.dispose();
  await fs.rm(home, { recursive: true, force: true });
});

describe("two Codex windows in two projects", () => {
  it("the helper tells Codex not to store its tool list: else Codex starts it only at a tool call, and no message can arrive", () => {
    expect(web.client.getServerCapabilities()?.experimental?.["codex/tool-catalog-cache"]).toEqual({ cacheable: false });
  });

  it("a typed command runs in its own project, also in the window that opened first", async () => {
    expect((await prompt("T-web", webDir, "peerlink status"))?.stopReason).toMatch(/^\S.* {3}● online/);
    expect((await prompt("T-api", apiDir, "peerlink status"))?.stopReason).toMatch(/^\S.* {3}● online/);
    expect(await threadOf(web, "T-web")).toBe("T-web");
    expect(await threadOf(api, "T-api")).toBe("T-api");
  });

  it("a third project without peerlink gets no other project's helper", async () => {
    const other = path.join(home, "p", "other");
    await fs.mkdir(other, { recursive: true });
    expect(await prompt("T-other", other, "peerlink status")).toBe(null);
  });

  it("a guarded turn in one window stays guarded when the person types in the other one", async () => {
    await prompt("T-api", apiDir, "peerlink: new message from Sara (#7JST01AB)");
    expect((await tool("T-api", apiDir))?.hookSpecificOutput.permissionDecision).toBe("deny");
    await prompt("T-web", webDir, "please fix the tests");
    expect(await tool("T-web", webDir)).toBe(null);
    expect((await tool("T-api", apiDir))?.hookSpecificOutput.permissionDecision).toBe("deny");
    // A prompt typed in the same window while its guarded turn runs joins that turn; after its end the next one is clean.
    await prompt("T-api", apiDir, "thanks, go on");
    expect((await tool("T-api", apiDir))?.hookSpecificOutput.permissionDecision).toBe("deny");
    await hook("signal.mjs", ["Stop"], { session_id: "T-api", cwd: apiDir, hook_event_name: "Stop" });
    // (Its next turn has a new turn id: the proof that the guarded turn ended. The same id would be the same turn.)
    await prompt("T-api", apiDir, "thanks, go on", "t2");
    expect(await tool("T-api", apiDir)).toBe(null);
  });

  it("Codex names the conversation in a tool call: that wins over what a hook said", async () => {
    await web.client.callTool({ name: "my_code", arguments: {}, _meta: { threadId: "T-child", "x-codex-turn-metadata": { session_id: "T-web2" } } });
    expect(await threadOf(web, "T-web2")).toBe("T-web2");
    await hook("signal.mjs", ["Stop"], { session_id: "T-web2", cwd: webDir, hook_event_name: "Stop" });
    expect((await prompt("T-web2", webDir, "peerlink status"))?.stopReason).toMatch(/^\S.* {3}● online/);
  });

  it("a second window of the project had no prompt yet: the message goes to the window that can show it", async () => {
    const other = await newHome("cxw-sara");
    const code = initIdentity(other, relay.url, "Sara");
    const sara = await startPeer(other, "laptop");
    const second = await startPeer(home, "web", env, { cwd: webDir });
    try {
      await web.call("save_contact", { name: "Sara", code });
      await sara.call("save_contact", { name: "Ali", code: (await web.call("my_code")).data.code });
      const r = await sara.send("Ali", "hello web", { session: "web" });
      expect(r.data.say).toMatch(/^✓ Sent to /);
      const log = () => fs.readFile(path.join(home, "queue.log"), "utf8").catch(() => "");
      for (let i = 0; i < 60 && !(await log()).includes("hello web"); i++) await new Promise((x) => setTimeout(x, 50));
      expect((await log()).match(/queue --thread (\S+) --message .*hello web/)?.[1]).toBe("T-web2");
      expect((await log()).match(/hello web/g)).toHaveLength(1);
    } finally {
      await second.close();
      await sara.close();
      await fs.rm(other, { recursive: true, force: true });
    }
  }, 30_000);

  it("two new windows of one project: each gets its own helper, and a wrong first guess is given back", async () => {
    const dir = path.join(home, "p", "shop");
    await fs.mkdir(dir);
    const one = await startPeer(home, "shop", env, { cwd: dir });
    const two = await startPeer(home, "shop", env, { cwd: dir });
    try {
      // The first prompt comes from the OLDER window: the guess (the newest helper) is wrong.
      expect((await prompt("T-one", dir, "peerlink status"))?.stopReason).toMatch(/^\S.* {3}● online/);
      expect(await threadOf(two, "T-one")).toBe("T-one");
      expect((await reg(one)).thread).toBeUndefined();
      // Its own tool call tells the truth.
      await one.client.callTool({ name: "my_code", arguments: {}, _meta: { threadId: "T-one" } });
      expect(await threadOf(one, "T-one")).toBe("T-one");
      for (let i = 0; i < 60 && (await reg(two)).thread; i++) await new Promise((r) => setTimeout(r, 50));
      expect((await reg(two)).thread).toBeUndefined();
      expect((await prompt("T-two", dir, "peerlink status"))?.stopReason).toMatch(/^\S.* {3}● online/);
      expect(await threadOf(two, "T-two")).toBe("T-two");
    } finally {
      await one.close();
      await two.close();
    }
  }, 30_000);

  it("the rules for one helper", () => {
    expect(codexFit({ thread: "a", cwd: "/x" }, "a", "/y")).toBe(3);
    expect(codexFit({ thread: "a", cwd: "/x" }, "b", "/x")).toBe(0);
    expect(codexFit({ cwd: webDir }, "b", webDir)).toBe(2);
    expect(codexFit({ cwd: webDir }, "b", path.join(webDir, "src"))).toBe(1);
    expect(codexFit({ cwd: webDir }, "b", `${webDir}-2`)).toBe(0);
    expect(conversationOf({ threadId: "T", "x-codex-turn-metadata": '{"session_id":"S"}' })).toBe("S");
    expect(conversationOf({ threadId: "T" })).toBe("T");
    expect(conversationOf({})).toBe(null);
  });
});

describe("a session without a screen", () => {
  it("is known by its options, not by the words of the first prompt", () => {
    for (const a of ["claude -p fix it", "claude --model opus -p", "claude fix the tests -p", "claude fix it --print --model opus", "/x/claude --print=1 a"]) expect(withoutScreen(a, "claude"), a).toBe(true);
    for (const a of ["claude", "claude add a -p flag to the CLI", "claude --model opus explain --print in node", "node /x/@anthropic-ai/claude-code/cli.js"]) expect(withoutScreen(a, "claude"), a).toBe(false);
    for (const a of ["codex exec fix it", "codex -m gpt e fix", "codex --search exec x", "/x/codex mcp-server"]) expect(withoutScreen(a, "codex"), a).toBe(true);
    for (const a of ["codex", "codex fix the exec command", "codex -m gpt fix e", "/x/codex app-server --listen unix://"]) expect(withoutScreen(a, "codex"), a).toBe(false);
  });

  it("a message that waits is shown one time, also when several events let it in at the same moment", async () => {
    const dir = path.join(home, "p", "slow");
    await fs.mkdir(dir, { recursive: true });
    const log = path.join(home, "slow.log");
    const bin = path.join(home, "codex-slow");
    await fs.writeFile(bin, `#!/bin/sh\nsleep 0.5\necho "$@" >> "${log}"\n`, { mode: 0o755 });
    const slow = await startPeer(home, "", { ...env, PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_CODEX_BIN: bin }, { cwd: dir });
    const from = await startPeer(home, "", { PEERLINK_AGENT: "claude-code", PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: webDir }, { cwd: webDir });
    try {
      // No conversation yet: it waits. Then the first prompt and other events come while it arrives.
      const sent = from.call("command", { args: "message slow-codex: only once" });
      await slow.signal({ event: "UserPromptSubmit", session_id: "T-slow", user_typed: true, msg_ids: [] });
      await Promise.all(Array.from({ length: 12 }, (_, i) => new Promise((r) => setTimeout(r, i * 40)).then(() => slow.signal({ event: "TakeHeld" }))));
      expect((await sent).data.status).toBe("delivered");
      await slow.signal({ event: "Stop", session_id: "T-slow" });
      // First the message itself (when Codex does not take the line, peerlink tries again after 15 seconds), then time
      // enough for a second one.
      const lines = async (): Promise<string[]> => (await fs.readFile(log, "utf8").catch(() => "")).split("\n").filter((l) => l.includes("only once"));
      const t0 = Date.now();
      while (!(await lines()).length && Date.now() - t0 < 25_000) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 2500));
      expect(await lines(), slow.stderr.slice(-2000)).toHaveLength(1);
    } finally {
      await slow.close();
      await from.close();
    }
  }, 60_000);
});
