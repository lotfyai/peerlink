// "Commands anywhere" (design review, phase 5): the /bin/sh prompt filter, the runner behind it
// (peerlink anywhere-hook), and the install into Claude Code (its own plugin commands) and Codex (hooks.json).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { ANYWHERE_HELP, FULL_PLUGIN, RECEIVE_LINE, activateClaudeProject, activateCodexProject, anywhereChecks, anywhereForm, codexHookCommand, installAnywhere, removeAnywhere, runForm } from "../src/anywhere.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const FILTER = path.join(ROOT, "plugin-anywhere", "hooks", "filter.sh");
const dirs: string[] = [];

/** The test runner's environment without anything that would turn the filter off (or point it elsewhere). */
function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ["PEERLINK_LAUNCHER", "CODEX_TOOL_CALL_ID", "PEERLINK_HOME", "PEERLINK_NAME", "CLAUDE_PROJECT_DIR", "CLAUDE_CODE_ENTRYPOINT", "PEERLINK_TEST_CLAUDE_ARGS"]) delete e[k];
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

const peers: Peer[] = [];

/** The hook's answer as the person sees it: Claude Code stops the prompt (stopReason), Codex blocks it (reason). */
const answer = (out: string): Record<string, any> => {
  const v = JSON.parse(out) as Record<string, unknown>;
  return v.continue === false ? { ...v, reason: v.stopReason } : v;
};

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

  it("every other one-line prompt that starts with the word peerlink starts the runner too (it decides)", () => {
    for (const p of ["peerlink", "PeerLink", "peerlink share with ali", "peerlink invite", "peerlink tasks on sara"]) expect(JSON.parse(sh(hookInput(p)).stdout).args, p).toEqual(["anywhere-hook"]);
  });

  it("the slash form, and the rows of Codex's \"$\" list, start the runner; the Windows filter takes the same ones", () => {
    const win = (prompt: string) => {
      const bin = path.join(home, "bin");
      mkdirSync(bin, { recursive: true });
      copyFileSync(path.join(ROOT, "plugin-anywhere", "hooks", "filter.mjs"), path.join(bin, "peerlink-filter.mjs"));
      return spawnSync(process.execPath, [path.join(bin, "peerlink-filter.mjs"), "--codex"], { input: hookInput(prompt, { turn_id: "t" }), env: baseEnv(), encoding: "utf8", timeout: 20_000 }).stdout;
    };
    for (const p of ["/peerlink status", "$peerlink", "$peerlink status", "$peerlink-status", "$Peerlink-share with ali", "$peerlink-message ali: a\nb", "$peerlink-to-ali-web a\nb", "$peerlink-reply: a\nb"]) {
      expect(JSON.parse(sh(hookInput(p), {}, ["--codex"]).stdout).input, p).toBe(hookInput(p));
      expect(win(p), p).not.toBe("");
    }
    for (const p of ["peerlink-cli is slow", "$peerlinked", "$PEER", "/peer", "$path peerlink status", "/ peerlink status"]) {
      expect(sh(hookInput(p)).stdout, p).toBe("");
      expect(win(p), p).toBe("");
    }
    // One line only, as for the word peerlink.
    for (const p of ["$peerlink-share with ali\nand more", "/peerlink status\nrm -rf x"]) expect(sh(hookInput(p)).stdout, p).toBe("");
  });

  it("anything else: no output, exit 0 (Node.js never starts)", () => {
    for (const p of ["fix the peerlink status line", "peerlinks status", "peerlinked", "please peerlink status", "add sara", "status"]) {
      const r = sh(hookInput(p));
      expect(r.stdout, p).toBe("");
      expect(r.status, p).toBe(0);
    }
    expect(sh("not json at all").stdout).toBe("");
  });

  it("a line break in a command that is not a message: no output", () => {
    const r = sh(hookInput("peerlink invite sara\nand more"));
    expect(r.stdout).toBe("");
    expect(r.status).toBe(0);
  });

  it("a pasted message: the filter takes it (line breaks inside), and hands the runner the WHOLE input, not only the first 8 KB", async () => {
    const paste = Array.from({ length: 1500 }, (_, i) => `line ${i}: the tests are green`).join("\n");
    const prompt = `peerlink message sara: \n\n<pasted_content id="8590">\n${paste}\n</pasted_content id="8590">\n`;
    const input = hookInput(prompt);
    expect(input.length).toBeGreaterThan(40_000);
    const r = sh(input);
    expect(JSON.parse(r.stdout).input).toBe(input);
    // Line breaks in other commands are still refused.
    expect(sh(hookInput("peerlink status\nrm -rf x")).stdout).toBe("");
  });

  it("anywhereForm: a paste is unwrapped; only the typed words must be one line; after peerlink, a message may hold line breaks", () => {
    const pasted = anywhereForm(`peerlink message sara: \n\n<pasted_content id="1">\na\nb\n</pasted_content id="1">\n`);
    expect(pasted).toEqual({ kind: "message", words: "message sara:\n\na\nb" });
    expect(anywhereForm("peerlink message sara: a\nb")).toEqual({ kind: "message", words: "message sara: a\nb" });
    expect(anywhereForm("peerlink reply: a\nb")).toEqual({ kind: "reply", words: "reply: a\nb" });
    expect(anywhereForm("peerlink invite sara\nand more")).toBeNull();
    const link = "https://peerlink-cli.com/i/#AbCdEfGhIjKlMnOpQrStUv";
    expect(anywhereForm(`peerlink accept ${link} as Sara Ali`)).toEqual({ kind: "accept", words: `accept ${link} as Sara Ali` });
    for (const p of ["block sara", "unblock sara", "remove sara"]) expect(anywhereForm(`peerlink ${p}`), p).toEqual({ kind: "load", words: p });
    expect(anywhereForm("peerlink remove the plugin here")).toBeNull();
    expect(anywhereForm(`peerlink message sara: <b>hi</b> \n\n<pasted_content id="1">\na\n</pasted_content id="1">\n`)).toBeNull();
    expect(anywhereForm(`fix the build \n\n<pasted_content id="1">\npeerlink message sara: a\n</pasted_content id="1">\n`)).toBeNull();
  });

  it("a session where peerlink is on (its helper names this Claude Code process): no output, the plugin runs the command", async () => {
    const home = path.join(await tmpDir("on"), ".peerlink");
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    await fs.writeFile(path.join(home, "run", `h-${process.pid}.json`), JSON.stringify({ pid: process.pid, ancestors: [9100, 4242, 1], sock: "/x" }));
    const r = spawnSync("sh", [FILTER], { input: hookInput("peerlink status"), env: baseEnv({ PEERLINK_HOME: home, CLAUDE_PID: "4242" }), encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    // Another Claude Code process (a plain session): the filter runs (here it finds no anywhere.env, so it stops quietly).
    const other = spawnSync("sh", [FILTER], { input: hookInput("peerlink status"), env: baseEnv({ PEERLINK_HOME: home, CLAUDE_PID: "424" }), encoding: "utf8" });
    expect(other.status).toBe(0);
    // A pid that only appears as part of another number never counts.
    expect(spawnSync("grep", ["-qsE", "[[,]424[],]", path.join(home, "run", `h-${process.pid}.json`)]).status).toBe(1);
  });

  it("a helper that was killed left its file: the filter answers (kill -9, no memory)", async () => {
    const home = path.join(await tmpDir("dead home"), ".peerlink");
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    await fs.writeFile(path.join(home, "run", `h-${dead}.json`), JSON.stringify({ pid: dead, ancestors: [4242, 1] }));
    await fs.writeFile(path.join(home, "anywhere.env"), `PEERLINK_NODE='${process.execPath}'\nPEERLINK_APP='${fakeApp}'\n`);
    const run = () => spawnSync("sh", [FILTER], { input: hookInput("peerlink status"), env: baseEnv({ PEERLINK_HOME: home, CLAUDE_PID: "4242" }), encoding: "utf8" }).stdout;
    expect(run()).toContain("anywhere-hook");
    await fs.writeFile(path.join(home, "run", `h-${process.pid}.json`), JSON.stringify({ pid: process.pid, ancestors: [4242, 1] }));
    expect(run()).toBe("");
  });

  it("spaces or line breaks before the word peerlink do not matter", () => {
    for (const p of [" peerlink status", "\npeerlink status", "  \n peerlink status"]) expect(sh(hookInput(p)).stdout, JSON.stringify(p)).toContain("anywhere-hook");
    expect(sh(hookInput("  please fix peerlink")).stdout).toBe("");
  });

  it("names as people write them, and links as they get pasted", () => {
    const words = (p: string) => anywhereForm(`peerlink ${p}`);
    for (const n of ["Sara Ali Hassan", "हिन्दी", "مُحَمَّد", "O’Brien", "Jose\u0301", "🦊 Fox"]) expect(words(`invite ${n}`), n).toEqual({ kind: "invite", words: `invite ${n}` });
    expect(words('invite "Sara Ali"')).toEqual({ kind: "invite", words: "invite Sara Ali" });
    expect(words("invite \u200fسارة")).toEqual({ kind: "invite", words: "invite سارة" });
    expect(words("invite sara please")).toEqual({ kind: "invite", words: "invite sara" });
    expect(words("connect with sara")).toEqual({ kind: "invite", words: "connect sara" });
    const link = "https://peerlink-cli.com/i/#abc";
    expect(words(`accept <${link}>`)).toEqual({ kind: "accept", words: `accept ${link}` });
    expect(words(`accept ${link} as Sara Ali Hassan`)?.kind).toBe("accept");
    expect(words("accept pl-ABCD-1234 as Sara")?.kind).toBe("load");
    expect(words("status.")?.kind).toBe("status");
    for (const h of ["invite sara, omar", "invite sara@x.com", "uninstall", "whoami", "mute sara", "off"]) expect(words(h)?.kind, h).toBe("hint");
  });

  it("a session started with peerlink (PEERLINK_LAUNCHER) or a Codex tool shell: no output", () => {
    expect(sh(hookInput("peerlink status"), { PEERLINK_LAUNCHER: "1" }).stdout).toBe("");
    expect(sh(hookInput("peerlink status"), { CODEX_TOOL_CALL_ID: "call_1" }).stdout).toBe("");
  });

  it("anywhere.env or the app folder missing: no output, exit 0; only Node.js missing: the one on PATH runs, and the runner says how to repair it", async () => {
    const empty = await tmpDir("filter-empty");
    const r = sh(hookInput("peerlink status"), { PEERLINK_HOME: empty });
    expect(r.stdout).toBe("");
    expect(r.status).toBe(0);
    await fs.writeFile(path.join(empty, "anywhere.env"), `PEERLINK_NODE='${process.execPath}'\nPEERLINK_APP='${path.join(empty, "gone")}'\n`);
    expect(sh(hookInput("peerlink status"), { PEERLINK_HOME: empty }).stdout).toBe("");
    await fs.writeFile(path.join(empty, "anywhere.env"), `PEERLINK_NODE='/no/such/node'\nPEERLINK_APP='${fakeApp}'\n`);
    expect(JSON.parse(sh(hookInput("peerlink status"), { PEERLINK_HOME: empty, PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` }).stdout).args).toEqual(["anywhere-hook"]);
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
if [ -f "$d/json" ]; then case "$*" in
  "plugin marketplace list --json") if [ -f "$d/market" ]; then echo "[{\\"name\\":\\"peerlink-local\\",\\"path\\":\\"$(cat "$d/market")\\"}]"; else echo "[]"; fi; exit 0 ;;
  "plugin list --json") cat "$d/json"; exit 0 ;;
esac; fi
case "$1 $2 $3" in
  "plugin marketplace list") if [ -f "$d/market" ]; then echo "  peerlink-local (directory)"; fi; exit 0 ;;
  "plugin marketplace add") echo "$4" > "$d/market"; exit 0 ;;
  "plugin marketplace remove") rm -f "$d/market"; exit 0 ;;
  "plugin marketplace update") exit 0 ;;
esac
case "$1 $2" in
  "plugin list") ls "$d" | sed -n 's/^plugin-//p' | sed 's/^/  /'; exit 0 ;;
  "plugin install") touch "$d/plugin-$3"; exit 0 ;;
  "plugin uninstall") rm -f "$d/plugin-$3"; exit 0 ;;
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
    expect(codexHookCommand()).toBe(`[ ! -f "${s.filter}" ] || sh "${s.filter}" --codex`);
    expect(JSON.parse(await fs.readFile(s.hooks, "utf8"))).toEqual({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `[ ! -f "${s.filter}" ] || sh "${s.filter}" --codex`, timeout: 25 }] }] } });
    // Codex writes its own trust records when the user says so: peerlink writes nothing else there.
    expect((await fs.readdir(s.codex)).sort()).toEqual(["hooks.json", "skills"]);
    const skill = await fs.readFile(path.join(s.codex, "skills", "add-invite-or-message-a-person-with-peerlink", "SKILL.md"), "utf8");
    expect(skill).toMatch(/^---\nname: add-invite-or-message-a-person-with-peerlink\ndescription: .+\n---\n/);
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
    expect(existsSync(path.join(s.codex, "skills"))).toBe(false);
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
    // Tab completion and the moving dot come with it.
    expect(JSON.parse(await fs.readFile(path.join(market, "plugin", "hooks", "hooks.json"), "utf8")).modules).toEqual(["./register.js"]);
    for (const f of ["register.js", "complete.mjs"]) expect(existsSync(path.join(market, "plugin", "hooks", f)), f).toBe(true);
    expect(await log()).toEqual(expect.arrayContaining([`plugin marketplace add ${market}`, "plugin install peerlink-anywhere@peerlink-local --scope user"]));
    const hooks = JSON.parse(await fs.readFile(path.join(market, "plugin", "hooks", "hooks.json"), "utf8"));
    expect(Object.keys(hooks.hooks)).toEqual(["UserPromptSubmit"]);
    expect(hooks.hooks.UserPromptSubmit).toEqual([{ hooks: [{ type: "command", command: `[ ! -f "${s.filter}" ] || sh "${s.filter}"`, timeout: 25 }] }]);
    const manifest = JSON.parse(await fs.readFile(path.join(market, "plugin", ".claude-plugin", "plugin.json"), "utf8"));
    expect(manifest).toMatchObject({ name: "peerlink-anywhere", version: "9.9.9" });
    const mk = JSON.parse(await fs.readFile(path.join(market, ".claude-plugin", "marketplace.json"), "utf8"));
    expect(mk.name).toBe("peerlink-local");
    expect(mk.plugins).toEqual([expect.objectContaining({ name: "peerlink-anywhere", source: "./plugin" })]);
    // Setup again: an update, not a second install.
    await installAnywhere(fakeApp, ["claude-code"]);
    expect(await log()).toEqual(expect.arrayContaining(["plugin marketplace update peerlink-local", "plugin update peerlink-anywhere@peerlink-local"]));
    expect((await log()).filter((l) => l.startsWith("plugin install"))).toHaveLength(1);
    expect(await removeAnywhere()).toEqual([]);
    expect(await log()).toEqual(expect.arrayContaining(["plugin uninstall peerlink-anywhere@peerlink-local --scope user", "plugin marketplace remove peerlink-local"]));
    // Never the old 0.1.0 plugin peerlink@peerlink.
    expect((await log()).join("\n")).not.toMatch(/peerlink@peerlink(\s|$)/);
    expect(existsSync(market)).toBe(false);
    expect(existsSync(path.join(s.dir, "claude-config"))).toBe(false);
  });

  it("Claude Code has the marketplace name from another folder, and the plugins only in one project: setup replaces the folder and installs for the user", async () => {
    const s = await sandbox("claude-old");
    await fs.mkdir(s.claude, { recursive: true });
    await fs.writeFile(path.join(s.claude, "market"), "/old/anywhere-marketplace\n");
    await fs.writeFile(path.join(s.claude, "json"), JSON.stringify([{ id: "peerlink-anywhere@peerlink-local", scope: "local" }]));
    expect(await installAnywhere(fakeApp, ["claude-code"])).toEqual({ installed: ["claude-code"], lines: [] });
    const log = (await fs.readFile(path.join(s.claude, "log"), "utf8")).trim().split("\n").filter((l) => !/ list/.test(l));
    expect(log).toEqual(["plugin marketplace remove peerlink-local", `plugin marketplace add ${path.join(s.home, "anywhere-marketplace")}`, "plugin install peerlink-anywhere@peerlink-local --scope user"]);
  });

  it("Codex: the entry of an earlier version (another command) is replaced; without the filter file the hook does nothing, with no error", async () => {
    const s = await sandbox("cx-old-entry");
    const old = `sh "${s.filter}" --codex`;
    await fs.mkdir(s.codex, { recursive: true });
    await fs.writeFile(s.hooks, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: old, timeout: 25 }] }] } }));
    await fs.mkdir(s.home, { recursive: true });
    await fs.writeFile(path.join(s.home, "anywhere.json"), JSON.stringify({ v: 1, codex: { path: await fs.realpath(s.hooks), command: old, created: false, backup: null, hash: "" } }));
    await installAnywhere(fakeApp, ["codex"]);
    const entries = JSON.parse(await fs.readFile(s.hooks, "utf8")).hooks.UserPromptSubmit;
    expect(entries).toEqual([{ hooks: [{ type: "command", command: codexHookCommand(), timeout: 25 }] }]);
    await fs.rm(s.filter);
    const r = spawnSync("sh", ["-c", codexHookCommand()], { input: "{}", encoding: "utf8" });
    expect([r.status, r.stdout, r.stderr]).toEqual([0, "", ""]);
  });

  it("Codex in the home folder: peerlink is on there, and in every other folder its entries do nothing", async () => {
    const s = await sandbox("cx-home");
    const homeDir = await tmpDir("cx-home-dir");
    const codex = path.join(homeDir, ".codex");
    await fs.mkdir(codex, { recursive: true });
    process.env.CODEX_HOME = codex;
    const cfg = path.join(codex, "config.toml");
    await fs.writeFile(cfg, 'model = "x"\n');
    await installAnywhere(fakeApp, ["codex"]);
    expect(await activateCodexProject(homeDir)).toBe("on");
    expect(await activateCodexProject(homeDir)).toBe("already");
    expect(await fs.readFile(cfg, "utf8")).toContain(`args = ["--only", ${JSON.stringify(homeDir)}, "--serve"]`);
    const { hookShimPath, codexProjectToml, writeCurrent } = await import("../src/install.ts");
    await writeCurrent(fakeApp);
    // Another folder: a helper with no tools that starts no Node.js, and silent hooks.
    const other = await tmpDir("cx-other");
    const off = (args: string[], input: string) => spawnSync(hookShimPath(), ["--only", homeDir, ...args], { cwd: other, input, encoding: "utf8" });
    const r = off(["--serve"], `${[
      { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "codex", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", id: "p", method: "ping" },
    ].map((m) => JSON.stringify(m)).join("\n")}\n`);
    const said = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
    expect(said.map((m) => m.id)).toEqual([0, 1, "p"]);
    expect(said[0].result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {}, experimental: { "codex/tool-catalog-cache": { cacheable: false } } } });
    expect(said[1].result).toEqual({ tools: [] });
    expect([r.status, r.stderr]).toEqual([0, ""]);
    const hook = off(["signal.mjs", "UserPromptSubmit", "--codex"], "{}");
    expect([hook.status, hook.stdout, hook.stderr]).toEqual([0, "", ""]);
    // What rc.1 wrote there (on in every project) becomes the entry for this folder only.
    const text = await fs.readFile(cfg, "utf8");
    await fs.writeFile(cfg, `model = "x"\n\n${codexProjectToml()}`);
    await installAnywhere(fakeApp, ["codex"]);
    expect(await fs.readFile(cfg, "utf8")).toBe(text);
    // Uninstall: the user's own settings stay.
    await removeAnywhere();
    expect(await fs.readFile(cfg, "utf8")).toBe('model = "x"\n');
    expect(existsSync(s.filter)).toBe(false);
  });

  it("Codex: the first peerlink command in a project writes .codex/ there (between marker lines); a project that shares .codex through git is left alone; uninstall removes only peerlink's parts", async () => {
    const s = await sandbox("cx-proj");
    await installAnywhere(fakeApp, ["codex"]);
    const proj = await tmpDir("cxp");
    expect(spawnSync("git", ["init", "-q", proj]).status).toBe(0);
    await fs.mkdir(path.join(proj, ".codex"), { recursive: true });
    await fs.writeFile(path.join(proj, ".codex", "config.toml"), 'model = "mine"\n');
    expect(await activateCodexProject(proj)).toBe("on");
    const cfg = await fs.readFile(path.join(proj, ".codex", "config.toml"), "utf8");
    expect(cfg.startsWith('model = "mine"\n\n# >>> peerlink')).toBe(true);
    expect(cfg).toContain("[mcp_servers.peerlink]");
    expect(cfg).toContain(`command = ${JSON.stringify(path.join(s.home, "bin", "peerlink-hook"))}`);
    expect(cfg).toContain('args = ["--serve"]');
    expect(cfg).toContain('[mcp_servers.peerlink.tools.command]\napproval_mode = "approve"');
    const hooks = JSON.parse(await fs.readFile(path.join(proj, ".codex", "hooks.json"), "utf8"));
    expect(Object.keys(hooks.hooks)).toEqual(["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop", "SessionEnd"]);
    for (const list of Object.values(hooks.hooks) as Array<Array<{ hooks: Array<{ command: string }> }>>) expect(list[0]!.hooks[0]!.command).toContain("peerlink-hook' ");
    // Only the file that peerlink created is kept out of git (the project's own config.toml was there before).
    expect(await fs.readFile(path.join(proj, ".git", "info", "exclude"), "utf8")).toContain(".codex/hooks.json");
    expect(await fs.readFile(path.join(proj, ".git", "info", "exclude"), "utf8")).not.toContain(".codex/config.toml");
    expect(await activateCodexProject(proj)).toBe("already");
    // A project that shares its .codex settings through git: nothing written.
    const shared = await tmpDir("cxs");
    spawnSync("git", ["init", "-q", shared]);
    await fs.mkdir(path.join(shared, ".codex"), { recursive: true });
    await fs.writeFile(path.join(shared, ".codex", "config.toml"), "# team\n");
    spawnSync("git", ["-C", shared, "add", ".codex/config.toml"]);
    expect(await activateCodexProject(shared)).toBe("shared");
    expect(await fs.readFile(path.join(shared, ".codex", "config.toml"), "utf8")).toBe("# team\n");
    expect(existsSync(path.join(shared, ".codex", "hooks.json"))).toBe(false);
    // Uninstall: the project's own line stays; the file peerlink created goes.
    expect(await removeAnywhere()).toEqual([]);
    expect(await fs.readFile(path.join(proj, ".codex", "config.toml"), "utf8")).toBe('model = "mine"\n');
    expect(existsSync(path.join(proj, ".codex", "hooks.json"))).toBe(false);
  });

  it("Codex: files that git clean removed come back with the next command; a half-written project gets its hooks; setup refreshes peerlink's table; another CODEX_HOME leaves nothing in the old one", async () => {
    const s = await sandbox("cx-again");
    await installAnywhere(fakeApp, ["codex"]);
    const proj = await tmpDir("cxa");
    const cfg = path.join(proj, ".codex", "config.toml");
    const hooks = path.join(proj, ".codex", "hooks.json");
    expect(await activateCodexProject(proj)).toBe("on");
    const fresh = await fs.readFile(cfg, "utf8");
    expect(fresh).toContain('"PEERLINK_PASSPHRASE"');
    await fs.rm(path.join(proj, ".codex"), { recursive: true });
    expect(await activateCodexProject(proj)).toBe("on");
    // peerlink's server without its guard hooks is never "already on".
    await fs.rm(hooks);
    expect(await activateCodexProject(proj)).toBe("on");
    expect(await fs.readFile(hooks, "utf8")).toContain("guard.mjs");
    expect(await fs.readFile(cfg, "utf8")).toBe(fresh);
    expect(await activateCodexProject(proj)).toBe("already");
    expect(JSON.parse(await fs.readFile(path.join(s.home, "anywhere.json"), "utf8")).codexProjects).toEqual([{ dir: proj, createdConfig: true, createdHooks: true }]);
    // A table from an older version (other lines): setup writes the present one, and keeps the rest.
    await fs.writeFile(cfg, `model = "x"\n\n${fresh.replace('"PEERLINK_PASSPHRASE", ', "")}\n[tail]\na = 1\n`);
    await installAnywhere(fakeApp, ["codex"]);
    expect(await fs.readFile(cfg, "utf8")).toBe(`model = "x"\n\n${fresh}\n[tail]\na = 1\n`);
    // Hooks from an older version (a shorter time limit) next to the user's own: only peerlink's are replaced.
    const own = { hooks: [{ type: "command", command: "my-hook" }] };
    const oldHooks = JSON.parse((await fs.readFile(hooks, "utf8")).replace(/"timeout": 25/g, '"timeout": 10')) as { hooks: Record<string, unknown[]> };
    oldHooks.hooks.UserPromptSubmit!.unshift(own);
    await fs.writeFile(hooks, JSON.stringify(oldHooks));
    await installAnywhere(fakeApp, ["codex"]);
    const now = JSON.parse(await fs.readFile(hooks, "utf8")) as { hooks: Record<string, Array<{ hooks: Array<{ timeout: number }> }>> };
    expect(now.hooks.UserPromptSubmit).toEqual([own, expect.objectContaining({ hooks: [expect.objectContaining({ timeout: 25 })] })]);
    // CODEX_HOME changes.
    const other = path.join(s.dir, "codex-home-2");
    process.env.CODEX_HOME = other;
    await installAnywhere(fakeApp, ["codex"]);
    expect(existsSync(s.hooks)).toBe(false);
    expect(existsSync(path.join(s.codex, "skills", "add-invite-or-message-a-person-with-peerlink"))).toBe(false);
    expect(await fs.readFile(path.join(other, "hooks.json"), "utf8")).toContain("peerlink-filter");
    expect((await anywhereChecks("")).map((c) => c.ok)).toEqual([true, true]);
    process.env.CODEX_HOME = s.codex;
    expect((await anywhereChecks("")).map((c) => c.ok)).toEqual([true, false]);
    process.env.CODEX_HOME = other;
    expect(await removeAnywhere()).toEqual([]);
  });

  it("a project inside a repository and a linked worktree: peerlink's files stay out of git; team files in a subfolder are left alone", async () => {
    await sandbox("subdir");
    await installAnywhere(fakeApp, ["codex"]);
    const repo = await tmpDir("repo");
    const git = (...a: string[]) => spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
    expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
    const sub = path.join(repo, "packages", "app");
    const team = path.join(repo, "packages", "team");
    await fs.mkdir(sub, { recursive: true });
    await fs.mkdir(path.join(team, ".codex"), { recursive: true });
    await fs.writeFile(path.join(team, ".codex", "config.toml"), "# team\n");
    git("add", ".");
    expect(git("commit", "-q", "-m", "x", "--no-verify").status).toBe(0);
    expect(await activateCodexProject(team)).toBe("shared");
    expect(await activateCodexProject(sub)).toBe("on");
    expect(git("status", "--porcelain").stdout).toBe("");
    const tree = path.join(await tmpDir("tree"), "wt");
    expect(git("worktree", "add", "-q", tree).status).toBe(0);
    expect(await activateCodexProject(tree)).toBe("on");
    expect(spawnSync("git", ["-C", tree, "status", "--porcelain"], { encoding: "utf8" }).stdout).toBe("");
    // No repository at all: it works, and nothing is written outside .codex.
    const plain = await tmpDir("plain");
    expect(await activateCodexProject(plain)).toBe("on");
    expect(await fs.readdir(plain)).toEqual([".codex"]);
    expect(await removeAnywhere()).toEqual([]);
  });

  it("settings that peerlink must not write: shared with the team, not readable, or in a folder that git refuses", async () => {
    const home = await tmpDir("keep");
    vi.stubEnv("PEERLINK_HOME", home);
    await fs.writeFile(path.join(home, "anywhere.json"), JSON.stringify({ v: 1, claude: true, claudeFull: true, codex: { path: "/nonexistent", command: "x", created: false, backup: null, hash: "" } }));
    try {
      const team = await tmpDir("team");
      const git = (...a: string[]) => spawnSync("git", ["-C", team, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" });
      git("init", "-q");
      await fs.mkdir(path.join(team, ".claude"));
      const file = path.join(team, ".claude", "settings.local.json");
      await fs.writeFile(file, '{"model":"x"}');
      git("add", "-f", ".");
      expect(await activateClaudeProject(team)).toBe("shared");
      expect(await fs.readFile(file, "utf8")).toBe('{"model":"x"}');

      const inline = await tmpDir("inline");
      await fs.mkdir(path.join(inline, ".codex"));
      await fs.writeFile(path.join(inline, ".codex", "config.toml"), "mcp_servers = { a = { command = \"x\" } }\n");
      expect(await activateCodexProject(inline)).toBe("bad-settings");

      // Git gives no answer (missing, or "dubious ownership"): files that are there count as shared.
      const odd = await tmpDir("odd");
      await fs.mkdir(path.join(odd, ".git"));
      await fs.mkdir(path.join(odd, ".codex"));
      await fs.writeFile(path.join(odd, ".codex", "config.toml"), "model = \"x\"\n");
      expect(await activateCodexProject(odd)).toBe("shared");

      if (process.getuid?.() !== 0) {
        const locked = await tmpDir("locked");
        await fs.mkdir(path.join(locked, ".claude"));
        const f = path.join(locked, ".claude", "settings.local.json");
        await fs.writeFile(f, '{"model":"mine"}', { mode: 0o000 });
        expect(await activateClaudeProject(locked)).toBe("bad-settings");
        await fs.chmod(f, 0o600);
        expect(await fs.readFile(f, "utf8")).toBe('{"model":"mine"}');
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("the full plugin: installed for the user but off; the first peerlink command in a project turns it on there only; uninstall turns it off", async () => {
    const s = await sandbox("claude-full");
    const log = async () => (await fs.readFile(path.join(s.claude, "log"), "utf8")).trim().split("\n");
    // An app copy with its Claude Code plugin.
    const app = path.join(await tmpDir("app-full"), "app");
    await fs.cp(fakeApp, app, { recursive: true });
    await fs.mkdir(path.join(app, "claude-plugin", ".claude-plugin"), { recursive: true });
    await fs.writeFile(path.join(app, "claude-plugin", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "peerlink", version: "9.9.9" }));
    expect(await installAnywhere(app, ["claude-code"])).toEqual({ installed: ["claude-code"], lines: [] });
    expect(await log()).toEqual(expect.arrayContaining([`plugin install ${FULL_PLUGIN} --scope user`, `plugin disable ${FULL_PLUGIN} --scope user`]));
    const market = path.join(s.home, "anywhere-marketplace");
    const mk = JSON.parse(await fs.readFile(path.join(market, ".claude-plugin", "marketplace.json"), "utf8"));
    expect(mk.plugins).toEqual([expect.objectContaining({ name: "peerlink-anywhere" }), expect.objectContaining({ name: "peerlink", source: "./peerlink" })]);
    // A project (a git clone) with the user's own local settings.
    const proj = await tmpDir("proj");
    expect(spawnSync("git", ["init", "-q", proj]).status).toBe(0);
    await fs.mkdir(path.join(proj, ".claude"), { recursive: true });
    await fs.writeFile(path.join(proj, ".claude", "settings.local.json"), JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] }, theme: "dark" }));
    expect(await activateClaudeProject(proj)).toBe("on");
    const local = JSON.parse(await fs.readFile(path.join(proj, ".claude", "settings.local.json"), "utf8"));
    expect(local.enabledPlugins).toEqual({ [FULL_PLUGIN]: true });
    expect(local.theme).toBe("dark");
    expect(local.permissions.allow).toEqual(expect.arrayContaining(["Bash(ls:*)", "mcp__plugin_peerlink_peerlink__command"]));
    expect(local.statusLine.command).toMatch(/peerlink-hook' status-line\.mjs$/);
    expect(local.statusLine.refreshInterval).toBe(5);
    expect(await fs.readFile(path.join(proj, ".git", "info", "exclude"), "utf8")).toContain(".claude/settings.local.json");
    // Once only.
    expect(await activateClaudeProject(proj)).toBe("already");
    // Claude Code keeps one plugin copy per version, with the Node.js path in it: another Node.js needs another version.
    const pluginVersion = async () => JSON.parse(await fs.readFile(path.join(market, "peerlink", ".claude-plugin", "plugin.json"), "utf8")).version as string;
    expect(await pluginVersion()).toBe("9.9.9");
    const recFile = path.join(s.home, "anywhere.json");
    await fs.writeFile(recFile, JSON.stringify({ ...JSON.parse(await fs.readFile(recFile, "utf8")), claudeNode: "/old/node" }));
    await installAnywhere(app, ["claude-code"]);
    const moved = await pluginVersion();
    expect(moved).toMatch(/^9\.9\.9\+node\.[0-9a-f]{8}$/);
    await installAnywhere(app, ["claude-code"]);
    expect(await pluginVersion()).toBe(moved);
    expect(JSON.parse(await fs.readFile(recFile, "utf8")).projects).toEqual([proj]);
    // Uninstall: only peerlink's keys leave; the user's own stay.
    expect(await removeAnywhere()).toEqual([]);
    expect(JSON.parse(await fs.readFile(path.join(proj, ".claude", "settings.local.json"), "utf8"))).toEqual({ permissions: { allow: ["Bash(ls:*)"] }, theme: "dark" });
    expect(await log()).toEqual(expect.arrayContaining([`plugin uninstall ${FULL_PLUGIN} --scope user`]));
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
      // Each home has its own project folder (the first command turns peerlink on in it).
      c.stdin.end(input.replace('"cwd":"/tmp"', `"cwd":${JSON.stringify(project(home))}`));
    });
  }
  const project = (home: string): string => path.join(home, "project");

  beforeAll(async () => {
    relay = await startRelay();
    ali = await newHome("any-ali");
    sara = await newHome("any-sara");
    dirs.push(ali, sara);
    initIdentity(ali, relay.url, "Ali");
    initIdentity(sara, relay.url, "Sara");
    for (const h of [ali, sara]) {
      await fs.mkdir(project(h), { recursive: true });
      await fs.writeFile(path.join(h, "anywhere.json"), JSON.stringify({ v: 1, claude: true, claudeFull: true, codex: { path: "/nonexistent", command: "x", created: false, backup: null, hash: "" } }));
    }
  }, 120_000);

  afterAll(async () => {
    for (const p of peers) await p.close().catch(() => {});
    await relay?.dispose();
  });

  it("a session where peerlink is on (a live helper is a child of this agent process): no output, the plugin answers", async () => {
    const run = path.join(ali, "run");
    await fs.mkdir(run, { recursive: true });
    const file = path.join(run, `h-${process.pid}.json`);
    await fs.writeFile(file, JSON.stringify({ pid: process.pid, ancestors: [4242, 1] }));
    try {
      for (const args of [[], ["--codex"]]) {
        const r = await hook(ali, hookInput("peerlink status", args.length ? { turn_id: "t-1" } : {}), args, { PEERLINK_TEST_AGENT_PID: "4242" });
        expect(r.out, args.join()).toBe("");
      }
      // Another agent process: the runner answers.
      expect((await hook(ali, hookInput("peerlink status"), [], { PEERLINK_TEST_AGENT_PID: "4243" })).out).toContain('"continue":false');
    } finally {
      await fs.rm(file, { force: true });
    }
  }, 60_000);

  it("a command that needs peerlink loaded, or has a wrong form, never reaches the model: the answer is what to type", async () => {
    const dir = await tmpDir("load");
    const say = async (prompt: string, codex = false) =>
      answer((await hook(ali, hookInput(prompt, { cwd: dir, ...(codex ? { turn_id: "t-1" } : {}) }), codex ? ["--codex"] : [], codex ? { PEERLINK_TEST_CLAUDE_ARGS: "codex" } : {})).out).reason as string;
    // Only what needs the running helper waits for the load.
    expect(await say("peerlink get notes.md")).toBe("peerlink must load in this session first.\n1. Type: /reload-plugins\n2. Type again: peerlink get notes.md");
    expect(await say("peerlink doctor", true)).toBe(
      'This needs peerlink in this session, and Codex loads it only when it starts:\n1. Type: /quit\n2. Run: the line that Codex shows then (codex resume ...)\n3. If Codex asks, choose "Trust and continue", then "Trust all and continue".\n4. Type: peerlink doctor',
    );
    // VS Code: /reload-plugins starts no helper in an open conversation there.
    expect(answer((await hook(ali, hookInput("peerlink get notes.md", { cwd: dir }), [], { CLAUDE_CODE_ENTRYPOINT: "claude-vscode" })).out).reason).toBe(
      "peerlink must load in this session first.\n1. Open a new Claude Code conversation in this project.\n2. Type again: peerlink get notes.md",
    );
    // A command about this session is done at once, as this session: no second try.
    expect(await say("peerlink share with nobodyhere")).toMatch(/^nobodyhere is not a contact yet\./);
    expect(await say("peerlink rename shop")).toMatch(/shop/);
    expect(await say("peerlink status")).toContain('This session ("shop")');
    expect(await say("peerlink invite sara, omar")).toBe("One invite link is for one person. For each person, type: peerlink invite");
    expect(await say("peerlink message sara hi")).toBe("Type a name, then a colon, then the text: peerlink message <name>: <text>");
    expect(await say("peerlink")).toContain("peerlink invite  ");
  }, 60_000);

  it("refuses a sentence about peerlink and every prompt a person did not type: no output, exit 0", async () => {
    const cases: Array<[string, string[], Record<string, string>]> = [
      [hookInput("peerlink delete everything"), [], {}],
      [hookInput("peerlink message delivery is slow in the relay, find out why it is slow"), [], {}],
      [hookInput("peerlink invite sara\nthere"), [], {}],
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

  it("the Node.js of setup is gone (the filter found another one): a command gets the repair line, a sentence goes to the model", async () => {
    const r = answer((await hook(ali, hookInput("peerlink status"), [], { PEERLINK_REPAIR: "1" })).out);
    expect(r.reason).toContain("the Node.js that it used is gone");
    expect(r.reason).toContain("npx -y peerlink-cli setup");
    expect((await hook(ali, hookInput("peerlink delete everything"), [], { PEERLINK_REPAIR: "1" })).out).toBe("");
  }, 60_000);

  it("peerlink help: blocks the prompt with the help (Claude Code: suppressed; Codex: a stopped prompt, and only its text)", async () => {
    const c = answer((await hook(ali, hookInput("peerlink help"))).out);
    expect(c).toMatchObject({ continue: false, stopReason: expect.stringMatching(/^peerlink in this session .*type: \/reload-plugins$/s) });
    // A long text takes the other form: the model's history does not keep it.
    const long = JSON.parse((await hook(ali, hookInput(`peerlink message nobody: ${"x".repeat(2100)}`))).out);
    expect(long).toMatchObject({ decision: "block", hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true } });
    const x = answer((await hook(ali, hookInput("Peerlink Help", { turn_id: "t-1" }), ["--codex"], { PEERLINK_TEST_CLAUDE_ARGS: "codex" })).out);
    expect(x).toEqual({ continue: false, stopReason: x.reason, reason: expect.stringMatching(/^peerlink in this session .*\n1\. Type: \/quit\n2\. Run: .*\n4\. Type: peerlink status$/s) });
    expect(x.reason).not.toContain("/reload-plugins");
  }, 60_000);

  it("peerlink status: blocks with the status text, which says this session cannot receive messages", async () => {
    const c = answer((await hook(ali, hookInput("peerlink status"))).out);
    expect(c.continue).toBe(false);
    expect(c.reason).toMatch(/^This session \("project"\): connected\./);
    expect(c.reason.endsWith(RECEIVE_LINE), c.reason).toBe(true);
    expect(c.reason).toContain("type: peerlink invite");
    // An older Claude Code: /reload-plugins does not load peerlink there, so no text names it.
    const old = answer((await hook(ali, hookInput("peerlink status"), [], { AI_AGENT: "claude-code_2-1-178_harness", CLAUDE_CODE_ENTRYPOINT: "cli" })).out);
    expect(old.reason).toMatch(/To receive messages, start Claude Code again in this folder \(claude --continue opens this conversation\)\.$/);
    expect(old.reason).not.toContain("/reload-plugins");
    const now = answer((await hook(ali, hookInput("peerlink status"), [], { AI_AGENT: "claude-code_2-1-345_harness", CLAUDE_CODE_ENTRYPOINT: "cli" })).out);
    expect(now.reason.endsWith(RECEIVE_LINE), now.reason).toBe(true);
    const raw = (await hook(ali, hookInput("peerlink status", { turn_id: "t-1", session_id: "01a2837a-2bfe-7ea3-8526-9fbc8d02750e" }), ["--codex"], { PEERLINK_TEST_CLAUDE_ARGS: "codex" })).out;
    expect(raw).not.toContain("additionalContext");
    expect(Object.keys(JSON.parse(raw))).toEqual(["continue", "stopReason"]);
    const cx = JSON.parse(raw).stopReason as string;
    expect(cx).toMatch(/^This session \("project-codex"\): peerlink is not loaded in it yet\./);
    // The state of this session, then the exact steps: this conversation, by its id.
    expect(cx).toMatch(/\nThis session: shared with nobody · messages wait until Codex starts again\nTo get messages in this window:\n1\. Type: \/quit\n2\. Run: codex resume 01a2837a-2bfe-7ea3-8526-9fbc8d02750e\n3\. If Codex asks, choose "Trust and continue", then "Trust all and continue"\.\n4\. Type: peerlink status$/);
  }, 60_000);

  it("invite and accept before peerlink loads belong to each project's session: both directions work, and an answer waits until it loads; the same prompt again does nothing", async () => {
    const inv = answer((await hook(ali, hookInput("peerlink invite sara", { session_id: "plain-1" }))).out);
    expect(inv.reason).toContain("Send this line to the person");
    expect(inv.reason.endsWith(RECEIVE_LINE), inv.reason).toBe(true);
    const line = /peerlink accept https?:\/\/\S+\/i\/\S+/.exec(inv.reason)?.[0];
    expect(line).toBeTruthy();
    const endpoint = async (h: string) => (JSON.parse(await fs.readFile(path.join(h, "endpoints.json"), "utf8")).byDir as Record<string, { id: string; shares: string[] }>)[project(h)]!;
    const invites = async () => Object.values(JSON.parse(await fs.readFile(path.join(ali, "state.json"), "utf8")).invites as Record<string, { endpoint?: string }>);
    expect(await invites()).toHaveLength(1);
    expect((await invites())[0]!.endpoint).toBe((await endpoint(ali)).id);
    // A second Enter on the same words: nothing new.
    const again = answer((await hook(ali, hookInput("peerlink invite sara", { session_id: "plain-1" }))).out);
    expect(again.reason).toContain("Already done a moment ago, so nothing was done again.");
    expect(await invites()).toHaveLength(1);
    const acc = answer((await hook(sara, hookInput(line!, { session_id: "plain-2" }))).out);
    expect(acc.reason).toContain("Connected with Ali.");
    expect(acc.reason).toContain("No session is shared yet.");
    expect([(await endpoint(sara)).shares, (await endpoint(ali)).shares]).toEqual([[], []]);
    const early = answer((await hook(sara, hookInput("peerlink message ali: too early", { session_id: "plain-2" }))).out);
    expect(early.reason).toContain("Ali has not shared a session with you yet, so nothing was sent.");
    const load = async (h: string, conv?: string) => {
      const p = await startPeer(h, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: project(h), PEERLINK_AGENT: "claude-code", ...(conv ? { CLAUDE_CODE_SESSION_ID: conv } : {}) });
      peers.push(p);
      return p;
    };
    // Ali's project loads peerlink, and Ali opens it for Sara.
    const a = await load(ali);
    const end = Date.now() + 10_000;
    while (!/can now send/.test((await a.call("command", { args: "share with sara" })).text)) if (Date.now() > end) throw new Error("not shared");
    // Sara writes from the session where peerlink is not loaded yet; the answer reaches that project's session.
    const sent = answer((await hook(sara, hookInput("peerlink message ali: hi from sara", { session_id: "plain-2" }))).out);
    expect(sent.reason).not.toContain("has not shared");
    const got = await a.waitEvent((x) => x.content === "hi from sara", 15_000);
    await a.signal({ event: "Stop" });
    await a.userSays();
    const r = await a.call("command", { args: "reply sara: hello sara" });
    expect(r.isError, r.text).toBe(false);
    expect(got.meta.from_name).toBe("Sara");
    const s = await load(sara, "plain-2");
    await s.waitEvent((x) => x.content === "hello sara", 15_000);
  }, 120_000);

  it("a question from the command is answered by the typed command itself; a choice is shown and nothing is sent", async () => {
    const answered: Array<{ yes: boolean; typed: boolean }> = [];
    const app: { lastUserPromptAt: number | null; answerOpenQuestion: (yes: boolean, typed?: boolean) => Promise<Record<string, unknown>> } = {
      lastUserPromptAt: null,
      answerOpenQuestion: async (yes: boolean, typed = false) => {
        answered.push({ yes, typed });
        return { status: "delivered", say: "Sent. Sara's session got it." };
      },
    };
    const asks = async () => ({ status: "needs_confirmation", say: "This is your first message to Sara, so it waits for your OK:\n> hi\n\nSend it? (yes or no)", confirm_id: "cf_1" });
    expect(await runForm(app as never, asks as never, { kind: "message", words: "message sara: hi" })).toBe("Sent. Sara's session got it.");
    expect(answered).toEqual([{ yes: true, typed: true }]);
    const choice = async () => ({
      status: "needs_session_choice",
      say: "Sara shared 2 sessions with you. Which one should get it?",
      choose: { options: [{ label: "sara/api", then: "message sara/api: hi" }, { label: "sara/web", then: "message sara/web: hi" }] },
    });
    expect(await runForm(app as never, choice as never, { kind: "message", words: "message sara: hi" })).toBe(
      "Sara shared 2 sessions with you. Which one should get it?\n  1  sara/api\n  2  sara/web\nType the number: peerlink 1",
    );
    expect(answered).toHaveLength(1);
  });
});
