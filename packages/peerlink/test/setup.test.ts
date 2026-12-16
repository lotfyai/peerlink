// Setup, launcher, doctor, broken setups and the self-check.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI } from "./fixtures/peer.ts";
import { selfCheck } from "../src/session-app.ts";
import { DEFAULT_MARKETPLACE, DEFAULT_RELAY, MIN_CLAUDE, VERSION } from "../src/setup.ts";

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
      list) if [ -n "$FAKE_OLD_PLUGIN" ]; then echo "  peerlink@peerlink"; else echo "No plugins installed"; fi; exit 0 ;;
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
  PATH: `${path.join(tmp, name, "bin")}:${fakeBin}:${process.env.PATH}`,
  ...extra,
});

describe("one-command setup (Claude Code)", () => {
  it("copies peerlink to ~/.peerlink/app, adds the launcher, never writes Claude Code's settings, prints one line", async () => {
    const env = envFor("u1", { CLAUDE_CONFIG_DIR: path.join(tmp, "u1", "claude-config") });
    await fs.mkdir(path.join(tmp, "u1"), { recursive: true });
    const r = await cli(["setup", "--relay", relay.url, "--name", "Mo"], env);
    expect(r.out).toBe("Ready. Start Claude Code with: peerlink\n");
    expect(r.code).toBe(0);
    const id = JSON.parse(await fs.readFile(path.join(env.PEERLINK_HOME, "identity.json"), "utf8"));
    expect(id.display_name).toBe("Mo");
    const app = path.join(env.PEERLINK_HOME, "app", VERSION);
    // The plugin runs this Node.js and this copy of the CLI; its monitor announces messages.
    const mcp = JSON.parse(await fs.readFile(path.join(app, "claude-plugin", ".mcp.json"), "utf8"));
    expect(mcp.mcpServers.peerlink).toEqual({ command: process.execPath, args: [path.join(app, "dist", "cli.js"), "serve"] });
    const manifest = JSON.parse(await fs.readFile(path.join(app, "claude-plugin", ".claude-plugin", "plugin.json"), "utf8"));
    // The monitor is a tail of one file (monitor.sh; the Node monitor is its fallback and the Windows one).
    expect(manifest.experimental.monitors).toEqual([{ name: "peerlink", command: 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/monitor.sh"', description: "peerlink inbox" }]);
    const hooks = await fs.readFile(path.join(app, "claude-plugin", "hooks", "hooks.json"), "utf8");
    expect(hooks).not.toContain('"command": "node"');
    expect(JSON.parse(await fs.readFile(path.join(app, "claude-settings.json"), "utf8")).permissions.allow).toContain("mcp__plugin_peerlink_peerlink__command");
    // The launcher: plain claude with peerlink loaded for that session only; no development flag.
    const launcher = await fs.readFile(path.join(env.PEERLINK_BIN_DIR, "peerlink"), "utf8");
    expect(launcher).toContain(`--plugin-dir "$APP/claude-plugin" --settings "$APP/claude-settings.json" "$@"`);
    expect(launcher).not.toContain("dangerously");
    expect(launcher).toContain(`APP='${app}'`);
    // Nothing in Claude Code's own config.
    await expect(fs.stat(path.join(tmp, "u1", "claude-config", "settings.json"))).rejects.toThrow();
    await expect(fs.stat(env.PEERLINK_CLAUDE_SETTINGS)).rejects.toThrow();
    // Again: same identity, same line. A deleted launcher comes back.
    await fs.rm(path.join(env.PEERLINK_BIN_DIR, "peerlink"));
    expect((await cli(["setup", "--relay", relay.url], env)).out).toBe("Ready. Start Claude Code with: peerlink\n");
    expect(JSON.parse(await fs.readFile(path.join(env.PEERLINK_HOME, "identity.json"), "utf8")).code).toBe(id.code);
    const d = await cli(["doctor"], env);
    expect(d.out).toContain("ok    The peerlink command\n");
    expect(d.code).toBe(0);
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
    expect((await fetch(`${relay.url}/keys/${id.code}`)).status).toBe(404);
    await expect(fs.stat(env.PEERLINK_HOME)).rejects.toThrow();
    await expect(fs.stat(path.join(env.PEERLINK_BIN_DIR, "peerlink"))).rejects.toThrow();
  }, 120_000);
});

describe("one-command setup for OpenCode", () => {
  /** A fake `opencode`: version from FAKE_OC_VERSION; `plugin add` records the package. */
  async function fakeOpenCode(dir: string, state: string): Promise<string> {
    const f = path.join(dir, "opencode");
    await fs.writeFile(
      f,
      `#!/bin/sh
case "$1" in
  --version) echo "opencode v\${FAKE_OC_VERSION:-2.5.1}"; exit 0 ;;
  plugin)
    case "$2" in
      add) echo "$3" > "${state}"; echo "Added $3"; exit 0 ;;
      remove) rm -f "${state}"; exit 0 ;;
      list) if [ -f "${state}" ]; then echo "$(cat "${state}") npm"; else echo "No plugins found"; fi; exit 0 ;;
    esac ;;
esac
exit 1
`,
      { mode: 0o755 },
    );
    return f;
  }

  it("adds the pinned OpenCode plugin and a /peerlink command file, and prints one line", async () => {
    const dir = path.join(tmp, "oc1");
    await fs.mkdir(dir, { recursive: true });
    const state = path.join(dir, "oc-plugin");
    const env = envFor("oc1", { PEERLINK_OPENCODE_BIN: await fakeOpenCode(dir, state), XDG_CONFIG_HOME: path.join(dir, "xdg") });
    const r = await cli(["setup", "--agent", "opencode", "--relay", relay.url, "--name", "Oc"], env);
    expect(r.out).toBe("Ready. Start OpenCode in your project folder: opencode\n");
    expect(r.code).toBe(0);
    expect((await fs.readFile(state, "utf8")).trim()).toBe(`peerlink-cli@${VERSION}`);
    expect(await fs.readFile(path.join(dir, "xdg", "opencode", "commands", "peerlink.md"), "utf8")).toContain("$ARGUMENTS");
    // No `peerlink` command for an OpenCode-only setup.
    await expect(fs.stat(path.join(env.PEERLINK_BIN_DIR, "peerlink"))).rejects.toThrow();
    const old = await cli(["setup", "--agent", "opencode", "--relay", relay.url], { ...env, FAKE_OC_VERSION: "2.4.0" });
    expect(old.out).toBe("OpenCode 2.4.0 is too old for peerlink (it needs 2.5.1 or newer). Run: opencode upgrade\n");
    const bad = await cli(["setup", "--agent", "vim"], env);
    expect(bad.code).toBe(1);
    expect(bad.out.trim().split("\n")).toHaveLength(1);
  }, 120_000);
});

describe("one-command setup for Gemini CLI", () => {
  it("installs the app copy as a Gemini CLI extension (with consent): the copy runs this CLI and has /peerlink", async () => {
    const dir = path.join(tmp, "gem1");
    await fs.mkdir(dir, { recursive: true });
    const state = path.join(dir, "gem-ext");
    const bin = path.join(dir, "gemini");
    await fs.writeFile(
      bin,
      `#!/bin/sh
case "$1" in
  --version) echo "\${FAKE_GEM_VERSION:-0.73.0}"; exit 0 ;;
  extensions)
    case "$2" in
      install) echo "$3 $4" > "${state}"; echo 'Extension "peerlink" installed successfully and enabled.'; exit 0 ;;
      list) if [ -f "${state}" ]; then echo "✓ peerlink (${VERSION})"; else echo "No extensions installed."; fi; exit 0 ;;
    esac ;;
esac
exit 1
`,
      { mode: 0o755 },
    );
    const env = envFor("gem1", { PEERLINK_GEMINI_BIN: bin });
    const r = await cli(["setup", "--agent", "gemini", "--relay", relay.url, "--name", "Gem"], env);
    expect(r.out).toBe("Ready. Start Gemini CLI in your project folder: gemini\n");
    const [src, consent] = (await fs.readFile(state, "utf8")).trim().split(" ");
    expect(consent).toBe("--consent");
    expect(src).toBe(path.join(env.PEERLINK_HOME, "app", VERSION));
    const manifest = JSON.parse(await fs.readFile(path.join(src!, "gemini-extension.json"), "utf8"));
    expect(manifest.mcpServers.peerlink.command).toBe(process.execPath);
    expect(manifest.mcpServers.peerlink.args).toEqual([path.join(src!, "dist", "cli.js"), "serve"]);
    expect(manifest.mcpServers.peerlink.env.PEERLINK_AGENT).toBe("gemini");
    expect(await fs.readFile(path.join(src!, "commands", "peerlink.toml"), "utf8")).toContain("{{args}}");
  }, 120_000);
});

describe("setup for Codex", () => {
  it("writes a peerlink profile in the Codex home, a launcher that starts Codex with it, and uninstall removes the profile", async () => {
    const bin = path.join(tmp, "fakecodex");
    await fs.writeFile(bin, `#!/bin/sh\n[ "$1" = "--version" ] && { echo "codex-cli 0.178.0"; exit 0; }\nexit 1\n`, { mode: 0o755 });
    const codexHome = path.join(tmp, "cx1", "codex-home");
    const env = envFor("cx1", { PEERLINK_CODEX_BIN: bin, CODEX_HOME: codexHome });
    const r = await cli(["setup", "--agent", "codex", "--relay", relay.url, "--name", "Cody"], env);
    expect(r.out).toContain("Ready. Once, let Codex trust peerlink's hooks: codex --no-daemon --profile peerlink");
    const profile = await fs.readFile(path.join(codexHome, "peerlink.config.toml"), "utf8");
    const app = path.join(env.PEERLINK_HOME, "app", VERSION);
    expect(profile).toContain("[mcp_servers.peerlink]");
    expect(profile).toContain(`args = [${JSON.stringify(path.join(app, "dist", "cli.js"))}, "serve"]`);
    expect(profile).toContain('PEERLINK_AGENT = "codex"');
    expect(profile).toContain('default_tools_approval_mode = "prompt"');
    expect(profile).toContain('[mcp_servers.peerlink.tools.command]\napproval_mode = "approve"');
    expect(profile).not.toContain("[mcp_servers.peerlink.tools.approval_level]");
    for (const ev of ["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop", "SessionEnd"]) expect(profile).toContain(`[[hooks.${ev}]]`);
    expect(profile).toContain("guard.mjs");
    expect(profile).toContain("--codex");
    // The profile never sets a model: the user's own choice stays.
    expect(profile).not.toMatch(/^model\s*=/m);
    const launcher = await fs.readFile(path.join(env.PEERLINK_BIN_DIR, "peerlink"), "utf8");
    expect(launcher.trim().split("\n").at(-1)).toBe(`'${process.execPath}' "$APP/dist/cli.js" codex-check || exit 1; tty_or_stop "$@"; exec '${bin}' --no-daemon --profile peerlink "$@"`);
    // Codex has not trusted the hooks yet: "peerlink codex" stops with the fix and starts nothing.
    const stop = await new Promise<{ code: number | null; err: string }>((resolve) => {
      const c = spawn(path.join(env.PEERLINK_BIN_DIR, "peerlink"), ["codex"], { env: { ...process.env, ...env } });
      let err = "";
      c.stderr.on("data", (d) => (err += d));
      c.on("close", (code) => resolve({ code, err }));
    });
    expect(stop.code).toBe(1);
    expect(stop.err).toContain("Codex does not trust peerlink's hooks yet");
    // Codex's trust records survive a second setup.
    const prof = path.join(codexHome, "peerlink.config.toml");
    const trust = ["session_start", "user_prompt_submit", "pre_tool_use", "stop", "session_end"].map((e) => `\n[hooks.state."${prof}:${e}:0:0"]\ntrusted_hash = "sha256:${"a".repeat(64)}"\n`).join("");
    await fs.writeFile(prof, `${await fs.readFile(prof, "utf8")}\n[hooks.state]\n${trust}`);
    await cli(["setup", "--agent", "codex", "--relay", relay.url, "--name", "Cody"], env);
    expect(await fs.readFile(prof, "utf8")).toContain(`[hooks.state."${prof}:pre_tool_use:0:0"]`);
    const d = await cli(["doctor"], env);
    expect(d.out).toContain("ok    Codex trusts peerlink's hooks");
    expect(launcher).toContain("claude) shift;");
    const un = await cli(["uninstall", "--yes"], env);
    expect(un.code).toBe(0);
    expect(existsSync(path.join(codexHome, "peerlink.config.toml"))).toBe(false);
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
    expect(r.out).toBe("The peerlink server (127.0.0.1:9) cannot be reached. This address comes from --relay: check it, or run setup without it: npx -y peerlink-cli setup\n");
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
    expect(r.out).toBe("No peerlink server is set. Run: npx -y peerlink-cli setup --relay https://<server>\n");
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

  it("the launcher: a session needs a terminal, but claude -p (scripts) runs without one", async () => {
    const env = envFor("tty");
    await cli(["setup", "--agent", "claude", "--relay", relay.url, "--name", "Tty"], env);
    const launch = (args: string[]) =>
      new Promise<{ code: number | null; err: string }>((resolve) => {
        const c = spawn(path.join(env.PEERLINK_BIN_DIR, "peerlink"), args, { env: { ...process.env, ...env } });
        let err = "";
        c.stderr.on("data", (d) => (err += d));
        c.on("close", (code) => resolve({ code, err }));
        c.stdin.end();
      });
    const session = await launch(["invite", "Sara", "now"].slice(1));
    expect(session.code).toBe(2);
    expect(session.err).toContain("needs a terminal");
    const print = await launch(["-p", "hi"]);
    expect(print.err).not.toContain("needs a terminal");
  });

  it("status line: the user's own status line, then who can reach this session", async () => {
    const env = envFor("sl");
    const home = env.PEERLINK_HOME;
    const proj = path.join(tmp, "sl-proj");
    await fs.mkdir(proj, { recursive: true });
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ v: 1, contacts: [{ name: "Ali", code: "pl-AAAA-AAAA", relay: "https://r", sign_pk: "x", box_pk: "y", added_at: 1 }] }));
    await fs.writeFile(path.join(home, "endpoints.json"), JSON.stringify({ v: 1, byDir: { [proj]: { id: "e1", name: "p", dir: proj, shares: ["pl-AAAA-AAAA"], created_at: 1 } } }));
    const cfg = path.join(tmp, "sl-claude");
    await fs.mkdir(cfg, { recursive: true });
    await fs.writeFile(path.join(cfg, "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "echo my-own-line" } }));
    const out = await new Promise<string>((resolve) => {
      const c = spawn(process.execPath, [CLI, "status-line"], { env: { ...process.env, ...env, CLAUDE_CONFIG_DIR: cfg, NO_COLOR: "1" } });
      let o = "";
      c.stdout.on("data", (d) => (o += d));
      c.on("close", () => resolve(o));
      c.stdin.end(JSON.stringify({ workspace: { project_dir: proj } }));
    });
    expect(out.trim()).toBe("my-own-line · peer>●<link  shared with Ali");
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
