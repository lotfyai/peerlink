// "Sara accepted your invite" is for the person only: it never starts a model turn, in any agent.
// Claude Code: the sharing bar shows it. Codex and Gemini CLI (no bar): their next hook shows it to the
// user (systemMessage), never to the model. OpenCode: a line added with no turn (resume: false).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { barNotice, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { barNotice as toBar } from "../src/session-app.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOKS = path.resolve(HERE, "../../../plugin/hooks");
const GEMINI_HOOK = path.resolve(HERE, "../dist/gemini-hook.js");
let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];

async function person(label: string, display: string, agent: string): Promise<{ p: Peer; home: string; dir: string }> {
  const home = await newHome(label);
  homes.push(home);
  initIdentity(home, relay.url, display);
  // Real sharing (no test "open access"): the session belongs to a project folder.
  const dir = path.join(`${home}-projects`, "app");
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(home, "", { PEERLINK_AGENT: agent, PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
  peers.push(p);
  return { p, home, dir };
}

/** Run a hook script as the agent does: a child of the process that started the helper (this test). */
async function run(file: string, args: string[], home: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const env: Record<string, string | undefined> = { ...process.env, PEERLINK_HOME: home, PEERLINK_TEST_CLAUDE_ARGS: "" };
  delete env.CLAUDE_PID;
  const child = spawn(process.execPath, [file, ...args], { env, stdio: ["pipe", "pipe", "ignore"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stdin.end(JSON.stringify({ cwd: process.cwd(), ...input }));
  await new Promise((r) => child.on("exit", r));
  return out ? (JSON.parse(out) as Record<string, unknown>) : null;
}

async function connect(a: { p: Peer }, b: { p: Peer }, name: string): Promise<void> {
  const inv = await a.p.call("create_invite", {});
  const acc = await b.p.call("accept_invite", { link: inv.data.link });
  expect(acc.isError, acc.text).toBe(false);
}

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

describe("notices for the person only", () => {
  it("the bar text: no code, one short line", () => {
    expect(toBar("Sara (pl-AB12-CD34) accepted your invite. To send Sara a message, type: peerlink message sara: <text>")).toBe("Sara accepted your invite");
    expect(toBar('Your Codex session accepted your invite link: it is "lotfy_codex" now. To send it a message, type: peerlink message lotfy_codex: <text>')).toBe(
      'Your Codex session accepted your invite link (it is "lotfy_codex" now)',
    );
  });

  it("Codex: no model turn; the next hook (Stop) shows it to the user once", async () => {
    const ali = await person("nc-ali", "Ali", "codex");
    const sara = await person("nc-sara", "Sara", "claude-code");
    await ali.p.signal({ event: "SessionStart", session_id: "thread-1" });
    await connect(ali, sara, "Sara");
    expect(await barNotice(ali.home, "Sara accepted your invite")).toBe("Sara accepted your invite");
    expect(ali.p.events.some((e) => e.content.includes("accepted your invite"))).toBe(false);
    const stop = await run(path.join(HOOKS, "signal.mjs"), ["Stop", "--codex"], ali.home, { hook_event_name: "Stop", session_id: "thread-1", turn_id: "t-1" });
    expect(stop).toEqual({ systemMessage: "peerlink: Sara accepted your invite." });
    // Once only.
    expect(await run(path.join(HOOKS, "signal.mjs"), ["Stop", "--codex"], ali.home, { hook_event_name: "Stop", session_id: "thread-1", turn_id: "t-2" })).toBeNull();
  }, 60_000);

  it("Gemini CLI: no model turn; the next hook (BeforeAgent) shows it to the user, not to the model", async () => {
    const ali = await person("ng-ali", "Ali", "gemini");
    const sara = await person("ng-sara", "Sara", "claude-code");
    await connect(ali, sara, "Sara");
    await barNotice(ali.home, "Sara accepted your invite");
    const out = await run(GEMINI_HOOK, ["BeforeAgent"], ali.home, { hook_event_name: "BeforeAgent", prompt: "hello" });
    expect(out).toEqual({ systemMessage: "peerlink: Sara accepted your invite." });
    // No bar in Gemini CLI: at a session's start, the user sees who can reach it (nobody, before a share).
    expect(JSON.stringify(await run(GEMINI_HOOK, ["SessionStart"], ali.home, { hook_event_name: "SessionStart" }))).not.toContain("shared with");
    await ali.p.call("command", { args: "share with sara" });
    const start = await run(GEMINI_HOOK, ["SessionStart"], ali.home, { hook_event_name: "SessionStart" });
    expect(start).toEqual({ systemMessage: "peerlink: this session is shared with Sara. Sara can send messages to it. To stop: peerlink unshare sara." });
  }, 60_000);

  it("Claude Code: the bar shows it for 10 minutes (and no line reaches the agent)", async () => {
    const ali = await person("nb-ali", "Ali", "claude-code");
    const sara = await person("nb-sara", "Sara", "claude-code");
    await connect(ali, sara, "Sara");
    await barNotice(ali.home, "Sara accepted your invite");
    // The bar finds this session by its project folder and reads run/state-<session>.json.
    const proj = ali.dir;
    const bar = await new Promise<string>((resolve) => {
      const c = spawn(process.execPath, [path.join(HOOKS, "status-line.mjs")], { env: { ...process.env, PEERLINK_HOME: ali.home, CLAUDE_CONFIG_DIR: path.join(ali.home, "no-claude"), NO_COLOR: "1" } });
      let o = "";
      c.stdout.on("data", (d) => (o += d));
      c.on("close", () => resolve(o));
      c.stdin.end(JSON.stringify({ session_id: ali.p.conv, workspace: { project_dir: proj } }));
    });
    expect(bar.trim()).toMatch(/^peer>●<link  ● online · not shared · Sara accepted your invite now$/);
    expect(ali.p.events.some((e) => e.content.includes("accepted your invite"))).toBe(false);
  }, 60_000);
});
