// Setup, launcher, doctor, broken setups and the self-check.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI } from "./fixtures/peer.ts";
import { selfCheck } from "../src/session-app.ts";
import { DEFAULT_MARKETPLACE, DEFAULT_RELAY, MIN_CLAUDE, VERSION } from "../src/setup.ts";
import { SETUP_LINE } from "../src/version.ts";
import { CODEX_PROFILE_HEADER, LAUNCHER_MARKER, OPENCODE_COMMAND } from "../src/install.ts";

/** Preload for a CLI process: one line per outgoing fetch() in $PEERLINK_FETCH_LOG. */
const COUNT_FETCH = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/count-fetch.mjs");

const run = promisify(execFile);

let relay: LocalRelay;
let tmp: string;
let fakeBin: string;
const kids: ChildProcess[] = [];

/** A fake `claude`: version from FAKE_CLAUDE_VERSION; plugin commands write to a state file. */
async function makeFakeClaude(dir: string): Promise<string> {
  const f = path.join(dir, "claude");
  const log = path.join(path.dirname(dir), "plugin-log");
  await fs.writeFile(
    f,
    `#!/bin/sh
case "$1" in
  --version) echo "\${FAKE_CLAUDE_VERSION:-${MIN_CLAUDE}} (Claude Code)"; exit 0 ;;
  plugin)
    case "$2" in
      list) if [ -n "$FAKE_OLD_PLUGIN" ]; then echo "  peerlink@peerlink"; else echo "  peerlink-anywhere@peerlink-local"; echo "  peerlink@peerlink-local"; fi; exit 0 ;;
      uninstall) echo "uninstall $3" >> "${log}"; exit 0 ;;
      marketplace) echo "marketplace $3 $4" >> "${log}"; exit 0 ;;
      *) exit 0 ;;
    esac ;;
  *) sleep 30 ;;
esac
`,
    { mode: 0o755 },
  );
  return f;
}

async function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  try {
    const { stdout } = await run(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, timeout: 60000 });
    return { code: 0, out: stdout };
  } catch (e) {
    const err = e as { code: number; stdout: string };
    return { code: err.code, out: err.stdout };
  }
}

beforeAll(async () => {
  relay = await startRelay();
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pl-setup-"));
  fakeBin = path.join(tmp, "fakebin");
  await fs.mkdir(fakeBin);
  await makeFakeClaude(fakeBin);
});

afterAll(async () => {
  for (const k of kids) k.kill("SIGKILL");
  await relay?.dispose();
  await fs.rm(tmp, { recursive: true, force: true });
});

const envFor = (name: string, extra: Record<string, string> = {}) => ({
  PEERLINK_HOME: path.join(tmp, name, ".peerlink"),
  PEERLINK_BIN_DIR: path.join(tmp, name, "bin"),
  PEERLINK_CLAUDE_BIN: path.join(fakeBin, "claude"),
  PEERLINK_MANAGED_SETTINGS: path.join(tmp, name, "managed-settings.json"),
  PEERLINK_CLAUDE_SETTINGS: path.join(tmp, name, "claude-settings.json"),
  // Setup finds Codex by itself now: tests never see the machine's real Codex or ~/.codex.
  PEERLINK_CODEX_BIN: path.join(tmp, name, "no-codex"),
  CODEX_HOME: path.join(tmp, name, "codex-home"),
  // Setup and uninstall look for peerlink's entries in OpenCode's and Gemini CLI's folders: tests never see the
  // machine's real ones, and never run the real opencode.
  XDG_CONFIG_HOME: path.join(tmp, name, "xdg"),
  XDG_DATA_HOME: path.join(tmp, name, "xdg-data"),
  PEERLINK_ZSH_DIRS: path.join(tmp, name, "no-zsh"),
  GEMINI_CLI_HOME: path.join(tmp, name, "gemini-home"),
  PEERLINK_OPENCODE_BIN: path.join(tmp, name, "no-opencode"),
  // (OpenCode's own variable wins over XDG_CONFIG_HOME: empty, so XDG_CONFIG_HOME counts.)
  OPENCODE_CONFIG_DIR: "",
  PATH: `${path.join(tmp, name, "bin")}:${fakeBin}:${process.env.PATH}`,
  ...extra,
});

describe("one-command setup (Claude Code)", () => {
  it("copies peerlink to ~/.peerlink/app, adds the launcher, never writes Claude Code's settings, prints one line", async () => {
    const env = envFor("u1", { CLAUDE_CONFIG_DIR: path.join(tmp, "u1", "claude-config") });
    await fs.mkdir(path.join(tmp, "u1"), { recursive: true });
    const r = await cli(["setup", "--relay", relay.url, "--name", "Mo"], env);
    expect(r.out).toBe("Ready. In any Claude Code session, type: /peer invite to connect with a person, or /peer accept <link> if you got an invite link. The first time in a project, peerlink turns itself on there.\n");
    expect(r.code).toBe(0);
    const id = JSON.parse(await fs.readFile(path.join(env.PEERLINK_HOME, "identity.json"), "utf8"));
    expect(id.display_name).toBe("Mo");
    const app = path.join(env.PEERLINK_HOME, "app", VERSION);
    // The plugin runs this Node.js and this copy of the CLI; its monitor announces messages.
    const mcp = JSON.parse(await fs.readFile(path.join(app, "claude-plugin", ".mcp.json"), "utf8"));
    // (Behind the keeper, which starts the helper again when it ends. Windows has no sh: there cli.js becomes the keeper.)
    const start = process.platform === "win32" ? { command: process.execPath, args: [path.join(app, "dist", "cli.js"), "serve"] } : { command: "/bin/sh", args: [path.join(app, "dist", "keeper.sh"), process.execPath, path.join(app, "dist", "cli.js")] };
    expect(mcp.mcpServers.peerlink).toEqual({ ...start, env: { PEERLINK_AGENT: "claude-code", PEERLINK_HOME: env.PEERLINK_HOME } });
    expect(existsSync(path.join(app, "dist", "keeper.sh"))).toBe(true);
    // The guard's first step (plain shell) still finds this Node.js, also when no "node" is on the PATH: the command in
    // .mcp.json is a shell now, and the guard must never take that for Node.js.
    if (process.platform !== "win32") {
      const g = spawnSync("/bin/sh", [path.join(app, "claude-plugin", "hooks", "guard.sh")], { env: { PATH: "/usr/bin:/bin", PEERLINK_HOME: env.PEERLINK_HOME }, input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }), encoding: "utf8" });
      expect({ code: g.status, err: g.stderr, out: g.stdout }).toEqual({ code: 0, err: "", out: "" });
      expect(await fs.readFile(path.join(app, "claude-plugin", "node"), "utf8")).toBe(`${process.execPath}\n`);
    }
    const manifest = JSON.parse(await fs.readFile(path.join(app, "claude-plugin", ".claude-plugin", "plugin.json"), "utf8"));
    // The monitor is a tail of one file (monitor.sh; the Node monitor is its fallback and the Windows one).
    // A peerlink folder other than ~/.peerlink is written into the plugin (no launcher passes it any more).
    const q = `'${env.PEERLINK_HOME}'`;
    expect(manifest.experimental.monitors).toEqual([{ name: "peerlink", command: `/usr/bin/env PEERLINK_HOME=${q} sh "\${CLAUDE_PLUGIN_ROOT}/hooks/monitor.sh"`, description: "peerlink inbox" }]);
    const hooks = await fs.readFile(path.join(app, "claude-plugin", "hooks", "hooks.json"), "utf8");
    expect(hooks).not.toMatch(/"command": "(?:PEERLINK_HOME=\S+ )?node /);
    for (const list of Object.values(JSON.parse(hooks).hooks) as Array<Array<{ hooks: Array<{ command: string; args?: string[] }> }>>)
      for (const h of list[0]!.hooks) expect([h.command.startsWith(`PEERLINK_HOME=${q} `), h.args]).toEqual([true, undefined]);
    expect(await fs.readFile(path.join(env.PEERLINK_HOME, "bin", "peerlink-hook"), "utf8")).toContain(`export PEERLINK_HOME=${q}\n`);
    expect(JSON.parse(await fs.readFile(path.join(app, "claude-settings.json"), "utf8")).permissions.allow).toContain("mcp__plugin_peerlink_peerlink__command");
    // The launcher: the peerlink command line only (Claude Code starts as usual); no development flag.
    const launcher = await fs.readFile(path.join(env.PEERLINK_BIN_DIR, "peerlink"), "utf8");
    expect(launcher).not.toContain("--plugin-dir");
    expect(launcher).not.toContain("dangerously");
    expect(launcher).toContain(`APP='${app}'`);
    // Nothing in Claude Code's own config.
    await expect(fs.stat(path.join(tmp, "u1", "claude-config", "settings.json"))).rejects.toThrow();
    await expect(fs.stat(env.PEERLINK_CLAUDE_SETTINGS)).rejects.toThrow();
    // Again: same identity, same line. A deleted launcher comes back.
    await fs.rm(path.join(env.PEERLINK_BIN_DIR, "peerlink"));
    expect((await cli(["setup", "--relay", relay.url], env)).out).toBe("Ready. In any Claude Code session, type: /peer invite to connect with a person, or /peer accept <link> if you got an invite link. The first time in a project, peerlink turns itself on there.\n");
    expect(JSON.parse(await fs.readFile(path.join(env.PEERLINK_HOME, "identity.json"), "utf8")).code).toBe(id.code);
    const d = await cli(["doctor"], env);
    expect(d.out).toContain("ok    The peerlink command\n");
    expect(d.code).toBe(0);
    // Problems: each one is named, with its fix. Every agent of --agent is checked.
    await fs.rm(path.join(app, "claude-plugin", "hooks", "guard.mjs"));
    await fs.writeFile(path.join(env.PEERLINK_HOME, "current.env"), `node=/no/such/node\napp=${app}\n`);
    await fs.rm(path.join(env.PEERLINK_HOME, "bin", "peerlink-filter"));
    await fs.writeFile(path.join(env.PEERLINK_HOME, "contacts.json"), "{");
    const bad = await cli(["doctor", "--agent", "claude,codex"], env);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("FIX   Codex installed: Codex is not installed.");
    expect(bad.out).toContain(`FIX   peerlink installed: Some of peerlink's files are missing in ${app}.`);
    expect(bad.out).toContain("FIX   The Node.js that peerlink uses: /no/such/node is gone (an update or a version switch)");
    expect(bad.out).toContain("FIX   peerlink commands in your sessions: peerlink's prompt filter");
    expect(bad.out).toMatch(/FIX   contacts\.json: .*contacts\.json is damaged/);
  }, 120_000);

  it("removes what peerlink 0.1.0 put into Claude Code (plugin and allow rules), inside CLAUDE_CONFIG_DIR", async () => {
    const cfg = path.join(tmp, "u5", "claude-config");
    const env = envFor("u5", { CLAUDE_CONFIG_DIR: cfg, PEERLINK_CLAUDE_SETTINGS: "", FAKE_OLD_PLUGIN: "1" });
    await fs.mkdir(cfg, { recursive: true });
    await fs.writeFile(path.join(cfg, "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(ls:*)", "mcp__plugin_peerlink_peerlink__send_message"] }, theme: "dark" }));
    const r = await cli(["setup", "--relay", relay.url], env);
    expect(r.code).toBe(0);
    expect(JSON.parse(await fs.readFile(path.join(cfg, "settings.json"), "utf8"))).toEqual({ permissions: { allow: ["Bash(ls:*)"] }, theme: "dark" });
    expect((await fs.readFile(path.join(tmp, "plugin-log"), "utf8")).trim().split("\n")).toEqual(expect.arrayContaining(["uninstall peerlink@peerlink", "marketplace remove peerlink"]));
  }, 120_000);

  it("uninstall --yes deletes the identity at the server, the keys, the launcher and ~/.peerlink", async () => {
    const env = envFor("u6");
    expect((await cli(["setup", "--relay", relay.url], env)).code).toBe(0);
    const id = JSON.parse(await fs.readFile(path.join(env.PEERLINK_HOME, "identity.json"), "utf8"));
    expect((await fetch(`${relay.url}/keys/${id.code}`)).status).toBe(200);
    const noYes = await cli(["uninstall"], env);
    expect(noYes.code).toBe(1);
    expect(noYes.out).toContain("--yes");
    const u = await cli(["uninstall", "--yes"], env);
    expect(u.out).toBe("peerlink is removed from this computer.\n");
    // (A deleted account stays deleted: the server answers 410 "this person left peerlink", nothing-stored 3b402cd.)
    expect((await fetch(`${relay.url}/keys/${id.code}`)).status).toBe(410);
    await expect(fs.stat(env.PEERLINK_HOME)).rejects.toThrow();
    await expect(fs.stat(path.join(env.PEERLINK_BIN_DIR, "peerlink"))).rejects.toThrow();
  }, 120_000);
});

describe("one-command setup for OpenCode", () => {
  /** A fake `opencode`: version from FAKE_OC_VERSION; every call is written to a log. */
  async function fakeOpenCode(dir: string, log: string): Promise<string> {
    const f = path.join(dir, "opencode");
    await fs.writeFile(
      f,
      `#!/bin/sh
echo "$*" >> "${log}"
case "$1" in
  --version) echo "opencode v\${FAKE_OC_VERSION:-2.5.1}"; exit 0 ;;
  plugin) exit 0 ;;
esac
exit 1
`,
      { mode: 0o755 },
    );
    return f;
  }

  it("setup finds OpenCode by itself and puts peerlink's plugin in OpenCode's plugins folder, and nothing else; an old global plugin and command file are removed; uninstall leaves OpenCode's folder as it was", async () => {
    const dir = path.join(tmp, "oc1");
    await fs.mkdir(dir, { recursive: true });
    const log = path.join(dir, "oc-log");
    const xdg = path.join(dir, "xdg");
    // (No Claude Code here: OpenCode is the one agent that setup finds.)
    const env = envFor("oc1", { PEERLINK_OPENCODE_BIN: await fakeOpenCode(dir, log), XDG_CONFIG_HOME: xdg, PEERLINK_CLAUDE_BIN: path.join(dir, "no-claude"), PEERLINK_AGY_BIN: path.join(dir, "no-agy") });
    // What peerlink 0.2.6 left: the plugin in OpenCode's global config, a /peerlink command file, and a user's own command.
    await fs.mkdir(path.join(xdg, "opencode", "commands"), { recursive: true });
    const theirs = '{\n  // global\n  "plugins": ["other-plugin"]\n}\n';
    await fs.writeFile(path.join(xdg, "opencode", "opencode.jsonc"), '{\n  // global\n  "plugins": ["other-plugin", "peerlink-cli@0.2.6"]\n}\n');
    await fs.writeFile(path.join(xdg, "opencode", "commands", "peerlink.md"), OPENCODE_COMMAND);
    await fs.writeFile(path.join(xdg, "opencode", "commands", "review.md"), "---\ndescription: mine\n---\nReview it\n");
    const r = await cli(["setup", "--relay", relay.url, "--name", "Oc"], env);
    expect(r.out).toBe("Ready. In any OpenCode session, type: /peer invite to connect with a person, or /peer accept <link> if you got an invite link. An OpenCode window that is open now gets peerlink when you open it again.\n");
    expect(r.code).toBe(0);
    const calls = (await fs.readFile(log, "utf8")).trim().split("\n");
    expect(calls).toContain("plugin remove peerlink-cli");
    expect(calls.some((c) => c.startsWith("plugin add"))).toBe(false);
    expect(existsSync(path.join(xdg, "opencode", "commands", "peerlink.md"))).toBe(false);
    expect(existsSync(path.join(xdg, "opencode", "commands", "review.md"))).toBe(true);
    // (The fake `opencode plugin remove` changes nothing: the person's config as OpenCode's own command would leave it.)
    await fs.writeFile(path.join(xdg, "opencode", "opencode.jsonc"), theirs);
    // A plain `opencode` loads the plugin from OpenCode's plugins folder: one folder of peerlink's, which hands over to this app copy.
    const app = path.join(env.PEERLINK_HOME, "app", VERSION);
    const plugin = path.join(xdg, "opencode", "plugins", "peerlink");
    expect((await fs.readdir(plugin)).sort()).toEqual(["server.js", "tui.js"]);
    expect(await fs.readFile(path.join(plugin, "server.js"), "utf8")).toContain(pathToFileURL(path.join(app, "dist", "opencode-plugin.js")).href);
    expect(existsSync(path.join(app, "dist", "opencode-plugin.js"))).toBe(true);
    // No start command of peerlink's any more: `peerlink opencode` only says how to start OpenCode.
    const launcher = await fs.readFile(path.join(env.PEERLINK_BIN_DIR, "peerlink"), "utf8");
    expect(launcher).not.toMatch(/opencode\)|--standalone|OPENCODE_CONFIG_CONTENT/);
    expect(existsSync(path.join(app, "agent-config.mjs"))).toBe(false);
    const alias = await cli(["opencode"], env);
    expect([alias.code, alias.out]).toEqual([0, "Start opencode as usual: peerlink is in every session\n\n  In the session, type: /peer status\n"]);
    expect((await cli(["opencode", "run", "hi"], env)).code).toBe(2);
    const rec = JSON.parse(await fs.readFile(path.join(env.PEERLINK_HOME, "install.json"), "utf8"));
    expect(rec.agents).toEqual(["opencode"]);
    expect(rec.opencode_plugin).toBe(false);
    expect(rec.opencode_dir).toBe(plugin);
    // A second setup has nothing old to remove: no OpenCode command runs except --version.
    await fs.rm(log);
    expect((await cli(["setup", "--agent", "opencode", "--relay", relay.url], env)).code).toBe(0);
    expect((await fs.readFile(log, "utf8")).trim().split("\n")).toEqual(["--version"]);
    const old = await cli(["setup", "--agent", "opencode", "--relay", relay.url], { ...env, FAKE_OC_VERSION: "2.4.0" });
    expect(old.out).toBe("OpenCode 2.4.0 is too old for peerlink (it needs 2.5.1 or newer). Run: opencode upgrade\n");
    const bad = await cli(["setup", "--agent", "vim"], env);
    expect(bad.code).toBe(1);
    expect(bad.out.trim().split("\n")).toHaveLength(1);
    // doctor checks the folder: this version's plugin, and a missing one with its fix.
    expect((await cli(["doctor"], env)).out).toContain("ok    The peerlink plugin in OpenCode\n");
    const server = await fs.readFile(path.join(plugin, "server.js"), "utf8");
    await fs.rm(path.join(plugin, "server.js"));
    expect((await cli(["doctor"], env)).out).toContain(`OpenCode has no peerlink plugin of this version. Run: ${SETUP_LINE}`);
    await fs.writeFile(path.join(plugin, "server.js"), server);
    // Uninstall: peerlink's folder goes; the person's config and commands stay byte for byte.
    expect((await cli(["uninstall", "--yes", "--local"], env)).code).toBe(0);
    expect(existsSync(plugin)).toBe(false);
    expect(await fs.readFile(path.join(xdg, "opencode", "opencode.jsonc"), "utf8")).toBe(theirs);
    // (Setup made the plugins folder: it goes too.)
    expect((await fs.readdir(path.join(xdg, "opencode"))).sort()).toEqual(["commands", "opencode.jsonc"]);
  }, 120_000);

  it("no OpenCode on this computer: setup writes nothing in OpenCode's folder", async () => {
    const env = envFor("oc0", { CLAUDE_CONFIG_DIR: path.join(tmp, "oc0", "claude-config") });
    await fs.mkdir(path.join(tmp, "oc0"), { recursive: true });
    expect((await cli(["setup", "--relay", relay.url, "--name", "Nooc"], env)).code).toBe(0);
    expect(existsSync(path.join(env.XDG_CONFIG_HOME, "opencode"))).toBe(false);
    expect(JSON.parse(await fs.readFile(path.join(env.PEERLINK_HOME, "install.json"), "utf8")).opencode_dir).toBeUndefined();
  }, 120_000);
});

describe("Gemini CLI (an older version of peerlink worked in it)", () => {
  it("setup and uninstall take the old extension away, and nothing else there; the words name Antigravity CLI", async () => {
    const env = envFor("gem1");
    const ext = path.join(env.GEMINI_CLI_HOME, ".gemini", "extensions");
    const old = async (name: string): Promise<void> => {
      await fs.mkdir(path.join(ext, "peerlink"), { recursive: true });
      await fs.writeFile(path.join(ext, "peerlink", "gemini-extension.json"), JSON.stringify({ name }));
      await fs.writeFile(path.join(ext, "extension-enablement.json"), JSON.stringify({ peerlink: { overrides: ["!/*"] }, mine: { overrides: ["!/x/*"] } }));
    };
    await fs.mkdir(path.join(ext, "mine"), { recursive: true });
    await old("peerlink");
    await fs.mkdir(env.PEERLINK_HOME, { recursive: true });
    await fs.writeFile(path.join(env.PEERLINK_HOME, "install.json"), JSON.stringify({ v: 1, version: "0.3.0-rc.1", app: "", launcher: null, agents: ["claude-code", "gemini"], gemini_extension: "peerlink" }));
    const r = await cli(["setup", "--relay", relay.url, "--name", "Gem"], env);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain("Gemini");
    expect(await fs.readdir(ext)).toEqual(["extension-enablement.json", "mine"]);
    expect(JSON.parse(await fs.readFile(path.join(ext, "extension-enablement.json"), "utf8"))).toEqual({ mine: { overrides: ["!/x/*"] } });
    const rec = JSON.parse(await fs.readFile(path.join(env.PEERLINK_HOME, "install.json"), "utf8"));
    expect(rec).toMatchObject({ agents: ["claude-code"], gemini_extension: null });
    expect((await cli(["gemini"], env)).out).toContain("peerlink works in Antigravity CLI now, not in Gemini CLI");
    expect((await cli(["setup", "--agent", "gemini"], env)).out).toContain("peerlink does not work in Gemini CLI any more. Use Antigravity CLI");
    // It came back (an old version ran again): uninstall takes it too. Somebody else's extension of that name stays.
    await old("peerlink");
    expect((await cli(["uninstall", "--yes", "--local"], env)).code).toBe(0);
    expect(existsSync(path.join(ext, "peerlink"))).toBe(false);
    await old("another");
    expect((await cli(["setup", "--relay", relay.url], env)).code).toBe(0);
    expect(existsSync(path.join(ext, "peerlink"))).toBe(true);
  }, 120_000);
});

describe("setup for Codex", () => {
  it("Codex: only peerlink's own entries in the user's settings; the profile of peerlink 0.2.x goes, and peerlink codex explains the new way", async () => {
    const bin = path.join(tmp, "fakecodex");
    await fs.writeFile(bin, `#!/bin/sh\n[ "$1" = "--version" ] && { echo "codex-cli 0.178.0"; exit 0; }\nexit 1\n`, { mode: 0o755 });
    const codexHome = path.join(tmp, "cx1", "codex-home");
    const env = envFor("cx1", { PEERLINK_CODEX_BIN: bin, CODEX_HOME: codexHome });
    // What peerlink 0.2.x left: its profile in the Codex home.
    await fs.mkdir(codexHome, { recursive: true });
    const prof = path.join(codexHome, "peerlink.config.toml");
    await fs.writeFile(prof, `${CODEX_PROFILE_HEADER} Only sessions started with "peerlink codex" load it.\n[mcp_servers.peerlink]\n`);
    const r = await cli(["setup", "--agent", "codex", "--relay", relay.url, "--name", "Cody"], env);
    expect(r.out).toBe("Ready. In any Codex session, type: $peerlink invite to connect with a person, or $peerlink accept <link> if you got an invite link. Codex asks one time to review the hooks, at its next start: choose \"Trust all and continue\".\n");
    expect(existsSync(prof)).toBe(false);
    expect((await fs.readdir(codexHome)).sort()).toEqual(["config.toml", "hooks.json", "skills"]);
    // The shim (a path that never changes) can start the helper for a project that names it.
    const shim = path.join(env.PEERLINK_HOME, "bin", "peerlink-hook");
    const app = path.join(env.PEERLINK_HOME, "app", VERSION);
    expect((await fs.stat(shim)).mode & 0o777).toBe(0o755);
    expect(await fs.readFile(shim, "utf8")).toContain('exec /bin/sh "$app/dist/keeper.sh" "$node" "$app/dist/cli.js" "$@"');
    expect(await fs.readFile(path.join(env.PEERLINK_HOME, "current.env"), "utf8")).toBe(`node=${process.execPath}\napp=${app}\n`);
    // "peerlink codex" starts nothing: it says how it works now.
    const said = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const c = spawn(path.join(env.PEERLINK_BIN_DIR, "peerlink"), ["codex"], { env: { ...process.env, ...env } });
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      c.on("close", (code) => resolve({ code, out }));
    });
    expect(said.code).toBe(0);
    expect(said.out).toContain("Start codex as usual\n\n  In a session, type: $peerlink invite   or   $peerlink accept <link>");
    expect((await cli(["doctor"], env)).out).toMatch(/Codex trusts peerlink's hooks: Start Codex\. When it says "Hooks need review"/);
    // A file of the user's own at that path is never removed.
    await fs.writeFile(prof, "# mine\n");
    await cli(["setup", "--agent", "codex", "--relay", relay.url, "--name", "Cody"], env);
    expect(await fs.readFile(prof, "utf8")).toBe("# mine\n");
    const un = await cli(["uninstall", "--yes"], env);
    expect(un.code).toBe(0);
    expect(await fs.readFile(prof, "utf8")).toBe("# mine\n");
  }, 120_000);
});

describe("install and uninstall safety", () => {
  const fakeCodex = async (name: string) => {
    const bin = path.join(tmp, name, "codex");
    await fs.mkdir(path.dirname(bin), { recursive: true });
    await fs.writeFile(bin, `#!/bin/sh\n[ "$1" = "--version" ] && { echo "codex-cli 0.178.0"; exit 0; }\nexit 1\n`, { mode: 0o755 });
    return bin;
  };
  const record = async (home: string) => JSON.parse(await fs.readFile(path.join(home, "install.json"), "utf8"));

  it("two setups merge install.json, and a bare peerlink shows help (it starts no agent)", async () => {
    const env = envFor("mg", { PEERLINK_CODEX_BIN: await fakeCodex("mg") });
    expect((await cli(["setup", "--agent", "claude", "--relay", relay.url], env)).code).toBe(0);
    expect((await record(env.PEERLINK_HOME)).agents).toEqual(["claude-code"]);
    expect((await cli(["setup", "--agent", "codex", "--relay", relay.url], env)).code).toBe(0);
    const rec = await record(env.PEERLINK_HOME);
    expect(rec.agents).toEqual(["claude-code", "codex"]);
    expect(rec.launcher).toBe(path.join(env.PEERLINK_BIN_DIR, "peerlink"));
    expect(rec.codex_profile).toBeUndefined();
    expect(rec.shim).toBe(path.join(env.PEERLINK_HOME, "bin", "peerlink-hook"));
    expect(rec.keychain).toBeNull(); // tests keep the keys in the encrypted file
    const launcher = await fs.readFile(path.join(env.PEERLINK_BIN_DIR, "peerlink"), "utf8");
    expect(launcher.split("\n")[1]).toBe(`# ${LAUNCHER_MARKER}`);
    expect(launcher.trim().split("\n").at(-1)).toBe(`exec '${process.execPath}' "$APP/dist/cli.js" "$@"`);
    expect(launcher).toContain(`"") exec '${process.execPath}' "$APP/dist/cli.js" help ;;`);
  }, 120_000);

  it("setup refuses another program's `peerlink` file and leaves it as it was", async () => {
    const env = envFor("foreign");
    await fs.mkdir(env.PEERLINK_BIN_DIR, { recursive: true });
    const file = path.join(env.PEERLINK_BIN_DIR, "peerlink");
    await fs.writeFile(file, "#!/bin/sh\necho another tool\n", { mode: 0o755 });
    const r = await cli(["setup", "--agent", "claude", "--relay", relay.url], env);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`${file} already exists and is not peerlink's own launcher, so setup did not change it.`);
    expect(r.out).toContain("PEERLINK_BIN_DIR=<folder>");
    expect(await fs.readFile(file, "utf8")).toBe("#!/bin/sh\necho another tool\n");
    expect((await record(env.PEERLINK_HOME)).launcher).toBeNull();
    // Uninstall does not delete it either (no marker).
    expect((await cli(["uninstall", "--yes"], env)).code).toBe(0);
    expect(await fs.readFile(file, "utf8")).toBe("#!/bin/sh\necho another tool\n");
  }, 120_000);

  it("uninstall stops before it deletes the keys when the server cannot be reached; --local never calls the server", async () => {
    const own = await startRelay();
    const env = envFor("down");
    expect((await cli(["setup", "--agent", "claude", "--relay", own.url], env)).code).toBe(0);
    await own.dispose();
    const r = await cli(["uninstall", "--yes"], env);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`The peerlink server (${new URL(own.url).host}) cannot be reached, so your account could not be deleted. Nothing was removed.`);
    expect(r.out).toContain("peer uninstall --yes --local");
    expect(r.out).not.toContain("peerlink is removed");
    for (const f of ["identity.json", "secrets.enc", "install.json", path.join("app", VERSION)]) expect(existsSync(path.join(env.PEERLINK_HOME, f)), f).toBe(true);
    expect(existsSync(path.join(env.PEERLINK_BIN_DIR, "peerlink"))).toBe(true);
    // --local: this computer's part only, and not one request to the server.
    const fetchLog = path.join(tmp, "down", "fetch.log");
    const local = await cli(["uninstall", "--yes", "--local"], { ...env, NODE_OPTIONS: `--import=${COUNT_FETCH}`, PEERLINK_FETCH_LOG: fetchLog });
    expect(local.code).toBe(0);
    expect(local.out).toBe("peerlink is removed from this computer.\n");
    expect(existsSync(fetchLog) ? (await fs.readFile(fetchLog, "utf8")).trim() : "").toBe("");
    expect(existsSync(env.PEERLINK_HOME)).toBe(false);
    expect(existsSync(path.join(env.PEERLINK_BIN_DIR, "peerlink"))).toBe(false);
  }, 120_000);

  it("uninstall without install.json finds peerlink's entries by their markers, and keeps everything else", async () => {
    const dir = path.join(tmp, "norec");
    const xdg = path.join(dir, "xdg");
    const ocLog = path.join(dir, "oc-log");
    await fs.mkdir(path.join(xdg, "opencode", "commands"), { recursive: true });
    const oc = path.join(dir, "opencode");
    await fs.writeFile(oc, `#!/bin/sh\necho "$*" >> "${ocLog}"\nexit 0\n`, { mode: 0o755 });
    const env = envFor("norec", { PEERLINK_CODEX_BIN: await fakeCodex("norec"), PEERLINK_OPENCODE_BIN: oc, XDG_CONFIG_HOME: xdg });
    expect((await cli(["setup", "--agent", "codex", "--relay", relay.url], env)).code).toBe(0);
    // What peerlink 0.2.6 left in OpenCode, a user's own command, a user's file in PEERLINK_HOME; no record.
    await fs.writeFile(path.join(xdg, "opencode", "opencode.json"), JSON.stringify({ plugins: ["peerlink-cli@0.2.6"] }));
    await fs.writeFile(path.join(xdg, "opencode", "commands", "peerlink.md"), OPENCODE_COMMAND);
    await fs.writeFile(path.join(xdg, "opencode", "commands", "mine.md"), "---\ndescription: mine\n---\nHi\n");
    await fs.writeFile(path.join(env.PEERLINK_HOME, "notes.txt"), "my notes");
    await fs.rm(path.join(env.PEERLINK_HOME, "install.json"));
    const r = await cli(["uninstall", "--yes", "--local"], env);
    expect(r.code).toBe(0);
    expect(r.out).toContain("peerlink is removed from this computer.");
    expect(r.out).toContain(`${env.PEERLINK_HOME} stays, because it also holds files that peerlink did not make.`);
    expect(existsSync(path.join(env.CODEX_HOME, "peerlink.config.toml"))).toBe(false);
    expect(existsSync(path.join(env.PEERLINK_BIN_DIR, "peerlink"))).toBe(false);
    expect((await fs.readFile(ocLog, "utf8")).trim().split("\n")).toContain("plugin remove peerlink-cli");
    expect(existsSync(path.join(xdg, "opencode", "commands", "peerlink.md"))).toBe(false);
    expect(existsSync(path.join(xdg, "opencode", "commands", "mine.md"))).toBe(true);
    expect(await fs.readdir(env.PEERLINK_HOME)).toEqual(["notes.txt"]);
    // Files with peerlink's names but without its markers are someone else's: they stay.
    const env2 = envFor("norec2");
    await fs.mkdir(env2.CODEX_HOME, { recursive: true });
    await fs.mkdir(env2.PEERLINK_BIN_DIR, { recursive: true });
    await fs.writeFile(path.join(env2.CODEX_HOME, "peerlink.config.toml"), "# my own profile\nmodel = \"x\"\n");
    await fs.writeFile(path.join(env2.PEERLINK_BIN_DIR, "peerlink"), "#!/bin/sh\necho mine\n");
    expect((await cli(["uninstall", "--yes", "--local"], env2)).code).toBe(0);
    expect(existsSync(path.join(env2.CODEX_HOME, "peerlink.config.toml"))).toBe(true);
    expect(existsSync(path.join(env2.PEERLINK_BIN_DIR, "peerlink"))).toBe(true);
  }, 120_000);
});

describe("broken setups print exactly one sentence with the real cause and the fix", () => {
  it("Claude Code too old, or missing", async () => {
    const old = await cli(["setup", "--relay", relay.url], envFor("u2", { FAKE_CLAUDE_VERSION: "2.0.1" }));
    expect(old.code).toBe(1);
    expect(old.out).toBe(`Claude Code 2.0.1 is too old for peerlink (it needs ${MIN_CLAUDE} or newer). Run: claude update\n`);
    const none = await cli(["setup", "--relay", relay.url, "--agent", "claude-code"], envFor("u2", { PEERLINK_CLAUDE_BIN: "/nonexistent/claude" }));
    expect(none.out).toBe("Claude Code is not installed. Install it from https://claude.com/claude-code, then run setup again.\n");
  });

  it("the peerlink server cannot be reached", async () => {
    const r = await cli(["setup", "--relay", "http://127.0.0.1:9"], envFor("u3"));
    expect(r.code).toBe(1);
    expect(r.out).toBe(`The peerlink server (127.0.0.1:9) cannot be reached. This address comes from --relay: check it, or run setup without it: ${SETUP_LINE}\n`);
  });

  it("too many sign-ups from one network today: the real cause and a fix that works (not 'wait a minute')", async () => {
    const strict = await startRelay({ limits: { newCodesPerIpDay: 0 } });
    try {
      const r = await cli(["setup", "--relay", strict.url], envFor("u5"));
      expect(r.code).toBe(1);
      const host = new URL(strict.url).host;
      expect(r.out).toBe(
        `The peerlink server (${host}) refused the sign-up: 0 people already signed up from this network today, the most for one day. Run setup again tomorrow, or from another network (for example a phone hotspot).\n`,
      );
    } finally {
      await strict.dispose();
    }
  });

  it("the default relay is the public one; with no default and no --relay, setup says what to do", async () => {
    expect(DEFAULT_RELAY).toBe("https://relay.peerlink-cli.com");
    const r = await cli(["setup"], envFor("u4", { PEERLINK_DEFAULT_RELAY: "" }));
    expect(r.out).toBe(`No peerlink server is set. Run: ${SETUP_LINE} --relay https://<server>\n`);
  });

  it("advanced channel mode: the plugin's marketplace entry is pinned to this version's release tag", async () => {
    expect(DEFAULT_MARKETPLACE).toBe(`lotfyai/peerlink#v${VERSION}`);
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const market = JSON.parse(await fs.readFile(path.join(root, ".claude-plugin/marketplace.json"), "utf8"));
    expect(market.plugins).toEqual([expect.objectContaining({ name: "peerlink", source: { source: "git-subdir", url: "https://github.com/lotfyai/peerlink.git", path: "plugin", ref: `v${VERSION}` } })]);
    const plugin = JSON.parse(await fs.readFile(path.join(root, "plugin/.claude-plugin/plugin.json"), "utf8"));
    expect(plugin.version).toBe(VERSION);
  });

  it("the helper's self-check: too old, non-interactive (-p)", async () => {
    const fake = path.join(fakeBin, "claude");
    const print = spawn(fake, ["-p", "hi"], { stdio: "ignore" });
    const plain = spawn(fake, ["--model", "x"], { stdio: "ignore" });
    kids.push(print, plain);
    await new Promise((r) => setTimeout(r, 300));
    expect(await selfCheck([plain.pid!], MIN_CLAUDE)).toEqual([]);
    expect(await selfCheck([plain.pid!], "2.0.1")).toEqual([`Claude Code 2.0.1 is too old for peerlink. Run: claude update`]);
    expect((await selfCheck([print.pid!], MIN_CLAUDE))[0]).toContain("non-interactive (-p)");
  });

  it("<command> --help shows the help and changes nothing", async () => {
    const env = envFor("help");
    for (const c of ["setup", "uninstall", "init", "restore"]) {
      const r = await cli([c, "--help"], env);
      expect(r.out, c).toContain("peerlink");
    }
    expect(existsSync(path.join(env.PEERLINK_HOME, "install.json"))).toBe(false);
    expect(existsSync(path.join(env.PEERLINK_HOME, "identity.json"))).toBe(false);
  });

  it("the launcher starts no agent: peerlink claude starts nothing, peerlink opencode only says how to start OpenCode", async () => {
    const env = envFor("tty");
    await cli(["setup", "--agent", "claude", "--relay", relay.url, "--name", "Tty"], env);
    const launch = (args: string[]) =>
      new Promise<{ code: number | null; err: string; out: string }>((resolve) => {
        const c = spawn(path.join(env.PEERLINK_BIN_DIR, "peerlink"), args, { env: { ...process.env, ...env } });
        let err = "";
        let out = "";
        c.stderr.on("data", (d) => (err += d));
        c.stdout.on("data", (d) => (out += d));
        c.on("close", (code) => resolve({ code, err, out }));
        c.stdin.end();
      });
    const session = await launch(["opencode"]);
    expect([session.code, session.err]).toEqual([0, ""]);
    expect(session.out).toContain("Start opencode as usual");
    const claude = await launch(["claude"]);
    expect(claude.code).toBe(0);
    expect(claude.err).toBe("");
  });

  it("status line: the user's own status line, then who can reach this session", async () => {
    const env = envFor("sl");
    const home = env.PEERLINK_HOME;
    const proj = path.join(tmp, "sl-proj");
    await fs.mkdir(proj, { recursive: true });
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ v: 1, contacts: [{ name: "Ali", code: "pl-AAAA-AAAA", relay: "https://r", sign_pk: "x", box_pk: "y", added_at: 1 }] }));
    await fs.writeFile(path.join(home, "endpoints.json"), JSON.stringify({ v: 1, byDir: { [proj]: { id: "e1", name: "p", dir: proj, shares: ["pl-AAAA-AAAA"], created_at: 1 } } }));
    // (The helper of that session runs: the bar names who can write to it. With no helper it says "off".)
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    await fs.writeFile(path.join(home, "run", "state-e1.json"), JSON.stringify({ state: "online", pid: process.pid, at: Date.now() }));
    const cfg = path.join(tmp, "sl-claude");
    await fs.mkdir(cfg, { recursive: true });
    await fs.writeFile(path.join(cfg, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "echo my-own-line" } }));
    const bar = () => new Promise<string>((resolve) => {
      const c = spawn(process.execPath, [CLI, "status-line"], { env: { ...process.env, ...env, CLAUDE_CONFIG_DIR: cfg, NO_COLOR: "1" } });
      let o = "";
      c.stdout.on("data", (d) => (o += d));
      c.on("close", () => resolve(o));
      c.stdin.end(JSON.stringify({ workspace: { project_dir: proj } }));
    });
    expect((await bar()).trim()).toBe("my-own-line · peer>● Ali<link");
    // The project's shared status line comes before the user's own (as in Claude Code), also when its name has "status-line" in it.
    await fs.mkdir(path.join(proj, ".claude"), { recursive: true });
    await fs.writeFile(path.join(proj, ".claude", "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "echo team-status-line" } }));
    // (The user's own command has 2 seconds; on a busy computer one refresh can come without it: the next one has it.)
    let shown = "";
    for (const end = Date.now() + 20_000; (shown = (await bar()).trim()) !== "team-status-line · peer>● Ali<link" && Date.now() < end; );
    expect(shown).toBe("team-status-line · peer>● Ali<link");
    await fs.rm(path.join(home, "run", "state-e1.json"));
    expect((await bar()).trim()).toBe("team-status-line · peer>– off<link");
  });

  it("uninstall when the keys cannot be read: removes nothing and says why; --local removes this computer's part", async () => {
    const env = envFor("unk", { PEERLINK_KEYSTORE: "file", PEERLINK_PASSPHRASE: "right-passphrase-123" });
    await cli(["setup", "--agent", "claude", "--relay", relay.url, "--name", "Unk"], env);
    const wrong = { ...env, PEERLINK_PASSPHRASE: "wrong-passphrase-456" };
    const r = await cli(["uninstall", "--yes"], wrong);
    expect(r.out).toContain("cannot delete your account from the server. Nothing was removed.");
    expect(existsSync(path.join(env.PEERLINK_HOME, "identity.json"))).toBe(true);
    const local = await cli(["uninstall", "--yes", "--local"], wrong);
    expect(local.code).toBe(0);
    expect(existsSync(path.join(env.PEERLINK_HOME, "identity.json"))).toBe(false);
  });
});
