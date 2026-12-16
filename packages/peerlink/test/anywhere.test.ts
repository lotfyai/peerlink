// "Commands anywhere" (design review, phase 5): the /bin/sh prompt filter, the runner behind it
// (peerlink anywhere-hook), and the install into Claude Code (its own plugin commands) and Codex (hooks.json).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI, initIdentity, newHome } from "./fixtures/peer.ts";
import { ANYWHERE_HELP, RECEIVE_LINE, codexHookCommand, installAnywhere, removeAnywhere, runForm } from "../src/anywhere.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const FILTER = path.join(ROOT, "plugin-anywhere", "hooks", "filter.sh");
const dirs: string[] = [];

/** The test runner's environment without anything that would turn the filter off (or point it elsewhere). */
function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ["PEERLINK_LAUNCHER", "CODEX_TOOL_CALL_ID", "PEERLINK_HOME", "PEERLINK_NAME", "CLAUDE_CODE_ENTRYPOINT", "PEERLINK_TEST_CLAUDE_ARGS"]) delete e[k];
  return { ...e, ...extra };
}

/** A UserPromptSubmit input as Claude Code writes it (compact JSON, the prompt last). */
const hookInput = (prompt: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ session_id: "s-1", transcript_path: "/tmp/t.jsonl", cwd: "/tmp", permission_mode: "default", hook_event_name: "UserPromptSubmit", ...extra, prompt });

async function tmpDir(label: string): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), `pl-any-${label}-`));
  dirs.push(d);
  return d;
}

let fakeApp: string;

beforeAll(async () => {
  // A stand-in for <app>/dist/cli.js: prints what the filter passed to it.
  fakeApp = path.join(await tmpDir("app"), "app");
  await fs.mkdir(path.join(fakeApp, "dist"), { recursive: true });
  await fs.writeFile(path.join(fakeApp, "package.json"), JSON.stringify({ version: "9.9.9" }));
  await fs.writeFile(
    path.join(fakeApp, "dist", "cli.js"),
    `let s = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (s += d));
process.stdin.on("end", () => process.stdout.write(JSON.stringify({ args: process.argv.slice(2), input: s, home: process.env.PEERLINK_HOME })));
`,
  );
});

afterAll(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
});

describe("the prompt filter (/bin/sh)", () => {
  let home: string;
  const sh = (input: string, env: Record<string, string> = {}, args: string[] = [], file = FILTER) =>
    spawnSync("sh", [file, ...args], { input, env: baseEnv({ PEERLINK_HOME: home, ...env }), encoding: "utf8", timeout: 20_000 });

  beforeAll(async () => {
    home = await tmpDir("filter");
    await fs.writeFile(path.join(home, "anywhere.env"), `PEERLINK_NODE='${process.execPath}'\nPEERLINK_APP='${fakeApp}'\n`);
  });

  it("passes sh -n", () => {
    expect(spawnSync("sh", ["-n", FILTER]).status).toBe(0);
  });

  it("an exact command starts the runner with the same input; --codex is passed on", () => {
    const input = hookInput("peerlink status");
    const r = sh(input);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ args: ["anywhere-hook"], input, home });
    const codex = hookInput("peerlink message sara: hi there", { turn_id: "t-1", model: "gpt" });
    expect(JSON.parse(sh(codex, {}, ["--codex"]).stdout).args).toEqual(["anywhere-hook", "--codex"]);
    for (const p of ["peerlink invite sara", "peerlink add sara", "peerlink accept https://peerlink-cli.com/i/#abc", "peerlink reply sara: ok", "peerlink reply: ok", "peerlink help"])
      expect(JSON.parse(sh(hookInput(p)).stdout).args, p).toEqual(["anywhere-hook"]);
  });

  it("upper case and a space after the colon also match", () => {
    const input = '{"hook_event_name": "UserPromptSubmit", "prompt": "Peerlink Invite sara"}';
    expect(JSON.parse(sh(input).stdout).input).toBe(input);
  });

  it("anything else: no output, exit 0 (Node.js never starts)", () => {
    for (const p of ["fix the peerlink status line", "peerlink", "peerlinks status", "please peerlink status", "peerlink statusx", "peerlink invite", "peerlink delete all", "add sara", "status"]) {
      const r = sh(hookInput(p));
      expect(r.stdout, p).toBe("");
      expect(r.status, p).toBe(0);
    }
    expect(sh("not json at all").stdout).toBe("");
  });

  it("a line break in the prompt: no output", () => {
    const r = sh(hookInput("peerlink message sara: hi\nand more"));
    expect(r.stdout).toBe("");
    expect(r.status).toBe(0);
  });

  it("a session started with peerlink (PEERLINK_LAUNCHER) or a Codex tool shell: no output", () => {
    expect(sh(hookInput("peerlink status"), { PEERLINK_LAUNCHER: "1" }).stdout).toBe("");
    expect(sh(hookInput("peerlink status"), { CODEX_TOOL_CALL_ID: "call_1" }).stdout).toBe("");
  });

  it("anywhere.env missing, or a path in it missing: no output, exit 0", async () => {
    const empty = await tmpDir("filter-empty");
    const r = sh(hookInput("peerlink status"), { PEERLINK_HOME: empty });
    expect(r.stdout).toBe("");
    expect(r.status).toBe(0);
    await fs.writeFile(path.join(empty, "anywhere.env"), `PEERLINK_NODE='${process.execPath}'\nPEERLINK_APP='${path.join(empty, "gone")}'\n`);
    expect(sh(hookInput("peerlink status"), { PEERLINK_HOME: empty }).stdout).toBe("");
    await fs.writeFile(path.join(empty, "anywhere.env"), `PEERLINK_NODE='/no/such/node'\nPEERLINK_APP='${fakeApp}'\n`);
    expect(sh(hookInput("peerlink status"), { PEERLINK_HOME: empty }).stdout).toBe("");
    await fs.writeFile(path.join(empty, "anywhere.env"), `PEERLINK_NODE='unterminated\n`);
    const broken = sh(hookInput("peerlink status"), { PEERLINK_HOME: empty });
    expect(broken.stdout).toBe("");
    expect(broken.status).toBe(0);
  });
});

describe("install and remove", () => {
  const saved = { ...process.env };
  let fakeClaude: string;

  beforeAll(async () => {
    fakeClaude = path.join(await tmpDir("claude-bin"), "claude");
    // A fake `claude`: plugin commands write to a log and keep a little state.
    await fs.writeFile(
      fakeClaude,
      `#!/bin/sh
d=$FAKE_CLAUDE_DIR
mkdir -p "$d"
echo "$*" >> "$d/log"
case "$1 $2 $3" in
  "plugin marketplace list") if [ -f "$d/market" ]; then echo "  peerlink-anywhere (directory)"; fi; exit 0 ;;
  "plugin marketplace add") touch "$d/market"; exit 0 ;;
  "plugin marketplace remove") rm -f "$d/market"; exit 0 ;;
  "plugin marketplace update") exit 0 ;;
esac
case "$1 $2" in
  "plugin list") if [ -f "$d/plugin" ]; then echo "  peerlink-anywhere@peerlink-anywhere (enabled)"; else echo "No plugins installed"; fi; exit 0 ;;
  "plugin install") touch "$d/plugin"; exit 0 ;;
  "plugin uninstall") rm -f "$d/plugin"; exit 0 ;;
esac
exit 0
`,
      { mode: 0o755 },
    );
  });

  afterAll(() => {
    for (const k of ["PEERLINK_HOME", "CODEX_HOME", "PEERLINK_CLAUDE_BIN", "FAKE_CLAUDE_DIR", "CLAUDE_CONFIG_DIR"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  /** A new peerlink home, Codex home and fake Claude Code for one test. */
  async function sandbox(label: string) {
    const dir = await tmpDir(label);
    const s = { dir, home: path.join(dir, ".peerlink"), codex: path.join(dir, "codex-home"), claude: path.join(dir, "claude-state") };
    await fs.mkdir(s.codex, { recursive: true });
    process.env.PEERLINK_HOME = s.home;
    process.env.CODEX_HOME = s.codex;
    process.env.PEERLINK_CLAUDE_BIN = fakeClaude;
    process.env.FAKE_CLAUDE_DIR = s.claude;
    process.env.CLAUDE_CONFIG_DIR = path.join(dir, "claude-config");
    return { ...s, hooks: path.join(s.codex, "hooks.json"), filter: path.join(s.home, "bin", "peerlink-filter") };
  }
  const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

  it("Codex without hooks.json: a new file with only peerlink's entry, a stable filter copy, no trust records; uninstall deletes it", async () => {
    const s = await sandbox("cx-new");
    expect(await installAnywhere(fakeApp, ["codex"])).toEqual({ installed: ["codex"], lines: [] });
    expect(codexHookCommand()).toBe(`sh "${s.filter}" --codex`);
    expect(JSON.parse(await fs.readFile(s.hooks, "utf8"))).toEqual({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `sh "${s.filter}" --codex`, timeout: 25 }] }] } });
    // Codex writes its own trust records when the user says so: peerlink writes nothing else there.
    expect(await fs.readdir(s.codex)).toEqual(["hooks.json"]);
    expect((await fs.stat(s.filter)).mode & 0o777).toBe(0o755);
    expect(await fs.readFile(s.filter, "utf8")).toBe(await fs.readFile(FILTER, "utf8"));
    const env = await fs.readFile(path.join(s.home, "anywhere.env"), "utf8");
    expect(env).toContain(`PEERLINK_NODE='${process.execPath}'`);
    expect(env).toContain(`PEERLINK_APP='${fakeApp}'`);
    // The copy finds its own home (no PEERLINK_HOME in the session, HOME elsewhere) and starts the saved app.
    const r = spawnSync("sh", [s.filter, "--codex"], { input: hookInput("peerlink status"), env: baseEnv({ HOME: path.join(s.dir, "elsewhere") }), encoding: "utf8" });
    expect(JSON.parse(r.stdout)).toMatchObject({ args: ["anywhere-hook", "--codex"], home: s.home });
    expect(await removeAnywhere()).toEqual([]);
    expect(existsSync(s.hooks)).toBe(false);
    for (const f of [s.filter, path.join(s.home, "anywhere.env"), path.join(s.home, "anywhere.json")]) expect(existsSync(f), f).toBe(false);
  });

  it("Codex with the user's hooks.json: their entries stay first, peerlink's goes last; setup again changes nothing; uninstall restores the exact bytes and mode", async () => {
    const s = await sandbox("cx-merge");
    const user = `{\n    "hooks": {\n        "UserPromptSubmit": [ { "hooks": [ { "type": "command", "command": "echo mine", "timeout": 5 } ] } ],\n        "Stop": [ { "hooks": [ { "type": "command", "command": "say done" } ] } ]\n    }\n}\n`;
    await fs.writeFile(s.hooks, user);
    await fs.chmod(s.hooks, 0o644);
    expect((await installAnywhere(fakeApp, ["codex"])).installed).toEqual(["codex"]);
    const j = JSON.parse(await fs.readFile(s.hooks, "utf8"));
    expect(j.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: "say done" }] }]);
    expect(j.hooks.UserPromptSubmit.map((g: { hooks: Array<{ command: string }> }) => g.hooks[0]!.command)).toEqual(["echo mine", codexHookCommand()]);
    expect((await fs.stat(s.hooks)).mode & 0o777).toBe(0o644);
    const after = await fs.readFile(s.hooks, "utf8");
    expect((await installAnywhere(fakeApp, ["codex"])).installed).toEqual(["codex"]);
    expect(await fs.readFile(s.hooks, "utf8")).toBe(after);
    expect(await removeAnywhere()).toEqual([]);
    expect(await fs.readFile(s.hooks, "utf8")).toBe(user);
    expect((await fs.stat(s.hooks)).mode & 0o777).toBe(0o644);
  });

  it("Codex: a symlinked hooks.json is changed at its target, and the link stays", async () => {
    const s = await sandbox("cx-link");
    const target = path.join(s.dir, "dotfiles", "codex-hooks.json");
    await fs.mkdir(path.dirname(target), { recursive: true });
    const user = json({ hooks: {} });
    await fs.writeFile(target, user);
    await fs.symlink(target, s.hooks);
    await installAnywhere(fakeApp, ["codex"]);
    expect((await fs.lstat(s.hooks)).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await fs.readFile(target, "utf8")).hooks.UserPromptSubmit[0].hooks[0].command).toBe(codexHookCommand());
    expect(await removeAnywhere()).toEqual([]);
    expect((await fs.lstat(s.hooks)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, "utf8")).toBe(user);
  });

  it("Codex: a hooks.json that is not valid JSON is not changed, and setup says so in one line", async () => {
    const s = await sandbox("cx-bad");
    const bad = '{ "hooks": { "UserPromptSubmit": [ \n';
    await fs.writeFile(s.hooks, bad);
    const r = await installAnywhere(fakeApp, ["codex"]);
    expect(r).toEqual({ installed: [], lines: [`Codex: ${s.hooks} is not valid JSON, so peerlink did not change it. Fix the file, then run setup again.`] });
    expect(await fs.readFile(s.hooks, "utf8")).toBe(bad);
    expect(existsSync(path.join(s.home, "anywhere.json"))).toBe(false);
  });

  it("Codex: the user changed hooks.json after setup, so uninstall removes only peerlink's entry", async () => {
    const s = await sandbox("cx-changed");
    await fs.writeFile(s.hooks, json({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo mine" }] }] } }));
    await installAnywhere(fakeApp, ["codex"]);
    const j = JSON.parse(await fs.readFile(s.hooks, "utf8"));
    j.hooks.Stop = [{ hooks: [{ type: "command", command: "echo later" }] }];
    await fs.writeFile(s.hooks, JSON.stringify(j));
    expect(await removeAnywhere()).toEqual([]);
    expect(JSON.parse(await fs.readFile(s.hooks, "utf8"))).toEqual({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo mine" }] }], Stop: [{ hooks: [{ type: "command", command: "echo later" }] }] },
    });
  });

  it("Codex: without peerlink's record, uninstall still finds its entry by the exact command", async () => {
    const s = await sandbox("cx-norecord");
    await fs.writeFile(s.hooks, json({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } }));
    await installAnywhere(fakeApp, ["codex"]);
    await fs.rm(path.join(s.home, "anywhere.json"));
    expect(await removeAnywhere()).toEqual([]);
    expect(JSON.parse(await fs.readFile(s.hooks, "utf8"))).toEqual({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } });
  });

  it("Claude Code: a separate plugin from a marketplace folder, through Claude Code's own commands; never peerlink@peerlink, never its settings", async () => {
    const s = await sandbox("claude");
    const log = async () => (await fs.readFile(path.join(s.claude, "log"), "utf8")).trim().split("\n");
    expect(await installAnywhere(fakeApp, ["claude-code"])).toEqual({ installed: ["claude-code"], lines: [] });
    const market = path.join(s.home, "anywhere-marketplace");
    expect(await log()).toEqual(expect.arrayContaining([`plugin marketplace add ${market}`, "plugin install peerlink-anywhere@peerlink-anywhere --scope user"]));
    const hooks = JSON.parse(await fs.readFile(path.join(market, "plugin", "hooks", "hooks.json"), "utf8"));
    expect(Object.keys(hooks.hooks)).toEqual(["UserPromptSubmit"]);
    expect(hooks.hooks.UserPromptSubmit).toEqual([{ hooks: [{ type: "command", command: `sh "${s.filter}"`, timeout: 25 }] }]);
    const manifest = JSON.parse(await fs.readFile(path.join(market, "plugin", ".claude-plugin", "plugin.json"), "utf8"));
    expect(manifest).toMatchObject({ name: "peerlink-anywhere", version: "9.9.9" });
    const mk = JSON.parse(await fs.readFile(path.join(market, ".claude-plugin", "marketplace.json"), "utf8"));
    expect(mk.name).toBe("peerlink-anywhere");
    expect(mk.plugins).toEqual([expect.objectContaining({ name: "peerlink-anywhere", source: "./plugin" })]);
    // Setup again: an update, not a second install.
    await installAnywhere(fakeApp, ["claude-code"]);
    expect(await log()).toEqual(expect.arrayContaining(["plugin marketplace update peerlink-anywhere", "plugin update peerlink-anywhere@peerlink-anywhere"]));
    expect((await log()).filter((l) => l.startsWith("plugin install"))).toHaveLength(1);
    expect(await removeAnywhere()).toEqual([]);
    expect(await log()).toEqual(expect.arrayContaining(["plugin uninstall peerlink-anywhere@peerlink-anywhere --scope user", "plugin marketplace remove peerlink-anywhere"]));
    expect((await log()).join("\n")).not.toContain("peerlink@peerlink");
    expect(existsSync(market)).toBe(false);
    expect(existsSync(path.join(s.dir, "claude-config"))).toBe(false);
  });
});

describe("the runner (peerlink anywhere-hook)", () => {
  let relay: LocalRelay;
  let ali: string;
  let sara: string;

  /** The runner as the filter starts it. The parent's command line comes from PEERLINK_TEST_CLAUDE_ARGS (tests only). */
  function hook(home: string, input: string, args: string[] = [], env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
    return new Promise((resolve) => {
      const c = spawn(process.execPath, [CLI, "anywhere-hook", ...args], { env: baseEnv({ PEERLINK_HOME: home, PEERLINK_TEST_CLAUDE_ARGS: "/usr/local/bin/claude", ...env }) });
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      c.on("close", (code) => resolve({ code, out }));
      c.stdin.end(input);
    });
  }

  beforeAll(async () => {
    relay = await startRelay();
    ali = await newHome("any-ali");
    sara = await newHome("any-sara");
    dirs.push(ali, sara);
    initIdentity(ali, relay.url, "Ali");
    initIdentity(sara, relay.url, "Sara");
  }, 120_000);

  afterAll(async () => {
    await relay?.dispose();
  });

  it("refuses a form that is not exact and every prompt a person did not type: no output, exit 0", async () => {
    const cases: Array<[string, string[], Record<string, string>]> = [
      [hookInput("peerlink delete everything"), [], {}],
      [hookInput("peerlink invite"), [], {}],
      [hookInput("peerlink message sara: hi\nthere"), [], {}],
      [hookInput("peerlink message sara: <b>hi</b>"), [], {}],
      [hookInput("peerlink status", { hook_event_name: "Stop" }), [], {}],
      ["not json", [], {}],
      // A Codex subagent's prompt.
      [hookInput("peerlink status", { turn_id: "t-1", agent_id: "sub-1" }), ["--codex"], {}],
      // Without a screen: claude -p, codex exec.
      [hookInput("peerlink status"), [], { PEERLINK_TEST_CLAUDE_ARGS: "/usr/local/bin/claude -p peerlink status" }],
      [hookInput("peerlink status"), [], { PEERLINK_TEST_CLAUDE_ARGS: "/usr/local/bin/claude --print" }],
      [hookInput("peerlink status", { turn_id: "t-1" }), ["--codex"], { PEERLINK_TEST_CLAUDE_ARGS: "codex exec peerlink status" }],
      // A session started with peerlink, and a Codex tool shell.
      [hookInput("peerlink status"), [], { PEERLINK_LAUNCHER: "1" }],
      [hookInput("peerlink status"), [], { CODEX_TOOL_CALL_ID: "call_1" }],
    ];
    for (const [input, args, env] of cases) {
      const r = await hook(ali, input, args, env);
      expect(r.out, input).toBe("");
      expect(r.code, input).toBe(0);
    }
  }, 60_000);

  it("peerlink help: blocks the prompt with the help (Claude Code: suppressed; Codex: decision and reason only)", async () => {
    const c = JSON.parse((await hook(ali, hookInput("peerlink help"))).out);
    expect(c).toEqual({ decision: "block", reason: ANYWHERE_HELP, hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true } });
    const x = JSON.parse((await hook(ali, hookInput("Peerlink Help", { turn_id: "t-1" }), ["--codex"], { PEERLINK_TEST_CLAUDE_ARGS: "codex" })).out);
    expect(x).toEqual({ decision: "block", reason: ANYWHERE_HELP });
  }, 60_000);

  it("peerlink status: blocks with the status text, which says this session cannot receive messages", async () => {
    const c = JSON.parse((await hook(ali, hookInput("peerlink status"))).out);
    expect(c.decision).toBe("block");
    expect(c.hookSpecificOutput).toEqual({ hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true });
    expect(c.reason).toContain("This session was not started with peerlink, so it can send but cannot receive messages.");
    expect(c.reason).toContain("type: peerlink invite <name>");
    const raw = (await hook(ali, hookInput("peerlink status", { turn_id: "t-1" }), ["--codex"], { PEERLINK_TEST_CLAUDE_ARGS: "codex" })).out;
    expect(raw).not.toContain("additionalContext");
    expect(Object.keys(JSON.parse(raw))).toEqual(["decision", "reason"]);
  }, 60_000);

  it("invite and accept from plain sessions share no session; the same prompt again does nothing", async () => {
    const inv = JSON.parse((await hook(ali, hookInput("peerlink invite sara", { session_id: "plain-1" }))).out);
    expect(inv.reason).toContain("Invite for Sara");
    expect(inv.reason.endsWith(RECEIVE_LINE)).toBe(true);
    const link = /(https?:\/\/\S+\/i\/\S+)/.exec(inv.reason)?.[1];
    expect(link).toBeTruthy();
    const invites = async () => Object.values(JSON.parse(await fs.readFile(path.join(ali, "state.json"), "utf8")).invites as Record<string, { endpoint?: string }>);
    expect(await invites()).toHaveLength(1);
    expect((await invites())[0]!.endpoint).toBeUndefined();
    // A second Enter on the same words: nothing new.
    const again = JSON.parse((await hook(ali, hookInput("peerlink invite sara", { session_id: "plain-1" }))).out);
    expect(again.reason).toContain("Already done a moment ago, so nothing was done again.");
    expect(await invites()).toHaveLength(1);
    const acc = JSON.parse((await hook(sara, hookInput(`peerlink accept ${link}`, { session_id: "plain-2" }))).out);
    expect(acc.reason).toContain("Connected with Ali.");
    expect(acc.reason).toContain("type: peerlink message ali: <text>");
    expect(acc.reason).not.toContain("can also send messages to this session");
    expect(acc.reason.endsWith(RECEIVE_LINE)).toBe(true);
  }, 120_000);

  it("a question from the command is answered by the typed command itself; a choice is shown and nothing is sent", async () => {
    const answered: Array<{ yes: boolean; after: boolean }> = [];
    let askedAt = 0;
    const app: { lastUserPromptAt: number | null; answerOpenQuestion: (yes: boolean) => Promise<Record<string, unknown>> } = {
      lastUserPromptAt: null,
      answerOpenQuestion: async (yes: boolean) => {
        answered.push({ yes, after: (app.lastUserPromptAt ?? 0) > askedAt });
        return { status: "delivered", say: "Sent. Sara's session got it." };
      },
    };
    const asks = async () => {
      askedAt = Date.now();
      return { status: "needs_confirmation", say: "This is your first message to Sara, so it waits for your OK:\n> hi\n\nSend it? (yes or no)", confirm_id: "cf_1" };
    };
    expect(await runForm(app as never, asks as never, { kind: "message", words: "message sara: hi" })).toBe("Sent. Sara's session got it.");
    expect(answered).toEqual([{ yes: true, after: true }]);
    const choice = async () => ({
      status: "needs_session_choice",
      say: "Sara shared 2 sessions with you. Which one should get it?",
      choose: { options: [{ label: "sara/api", then: "message sara/api: hi" }, { label: "sara/web", then: "message sara/web: hi" }] },
    });
    expect(await runForm(app as never, choice as never, { kind: "message", words: "message sara: hi" })).toBe(
      "Sara shared 2 sessions with you. Which one should get it?\nType one of:\n  peerlink message sara/api: hi\n  peerlink message sara/web: hi",
    );
    expect(answered).toHaveLength(1);
  });
});
