// Setup, launcher, doctor, broken setups and the self-check.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI } from "./fixtures/peer.ts";
import { selfCheck } from "../src/session-app.ts";
import { DEFAULT_MARKETPLACE, DEFAULT_RELAY, VERSION } from "../src/setup.ts";

const run = promisify(execFile);
const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");

let relay: LocalRelay;
let tmp: string;
let fakeBin: string;
let pluginState: string;
const kids: ChildProcess[] = [];

/** A fake `claude`: version from FAKE_CLAUDE_VERSION; plugin commands write to a state file. */
async function makeFakeClaude(dir: string): Promise<string> {
  const f = path.join(dir, "claude");
  await fs.writeFile(
    f,
    `#!/bin/sh
case "$1" in
  --version) echo "\${FAKE_CLAUDE_VERSION:-2.1.347} (Claude Code)"; exit 0 ;;
  plugin)
    case "$2" in
      list) if [ -f "${pluginState}" ]; then echo '[{"id":"peerlink@peerlink","enabled":true}]'; else echo '[]'; fi; exit 0 ;;
      install) touch "${pluginState}"; echo "Installed"; exit 0 ;;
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
  pluginState = path.join(tmp, "plugin-installed");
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
  PATH: `${path.join(tmp, name, "bin")}:${fakeBin}:${process.env.PATH}`,
  ...extra,
});

describe("one-command setup", () => {
  it("does everything with no questions and prints exactly one line; running it again is safe and repairs", async () => {
    const env = envFor("u1");
    await fs.mkdir(path.join(tmp, "u1"), { recursive: true });
    await fs.writeFile(env.PEERLINK_CLAUDE_SETTINGS, JSON.stringify({ theme: "dark", permissions: { allow: ["Bash(npm test)"] } }));
    const r = await cli(["setup", "--relay", relay.url, "--name", "Mo"], env);
    expect(r.code).toBe(0);
    expect(r.out).toBe("Ready. Start Claude Code with: peerlink\n");
    const launcher = await fs.readFile(path.join(env.PEERLINK_BIN_DIR, "peerlink"), "utf8");
    expect(launcher).toContain("--dangerously-load-development-channels plugin:peerlink@peerlink \"$@\"");
    expect(launcher).toContain("npx -y peerlink-cli@0.1.0");
    // Low-risk peerlink tools are allowed; the user's other settings stay.
    const cs = JSON.parse(await fs.readFile(env.PEERLINK_CLAUDE_SETTINGS, "utf8"));
    expect(cs.theme).toBe("dark");
    expect(cs.permissions.allow).toContain("Bash(npm test)");
    expect(cs.permissions.allow).toContain("mcp__plugin_peerlink_peerlink__send_message");
    expect(cs.permissions.allow).not.toContain("mcp__plugin_peerlink_peerlink__create_hook");
    // Keys are registered at the relay.
    const id = JSON.parse(await fs.readFile(path.join(env.PEERLINK_HOME, "identity.json"), "utf8"));
    expect((await fetch(`${relay.url}/keys/${id.code}`)).status).toBe(200);
    // Again: same identity, same one line.
    const again = await cli(["setup", "--relay", relay.url], env);
    expect(again.out).toBe("Ready. Start Claude Code with: peerlink\n");
    expect(JSON.parse(await fs.readFile(path.join(env.PEERLINK_HOME, "identity.json"), "utf8")).code).toBe(id.code);
    // Broken install (launcher deleted): setup repairs it.
    await fs.rm(path.join(env.PEERLINK_BIN_DIR, "peerlink"));
    expect((await cli(["setup", "--relay", relay.url], env)).out).toBe("Ready. Start Claude Code with: peerlink\n");
    expect((await cli(["doctor"], env)).code).toBe(0);
  }, 120_000);
});

describe("one-command setup for OpenCode (G2)", () => {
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
      list) if [ -f "${state}" ]; then echo "$(cat "${state}") npm"; else echo "No plugins found"; fi; exit 0 ;;
    esac ;;
esac
exit 1
`,
      { mode: 0o755 },
    );
    return f;
  }

  it("installs keys, registers, adds the pinned OpenCode plugin and prints one line; doctor shows tier 1", async () => {
    const dir = path.join(tmp, "oc1");
    await fs.mkdir(dir, { recursive: true });
    const state = path.join(dir, "oc-plugin");
    const env = envFor("oc1", { PEERLINK_OPENCODE_BIN: await fakeOpenCode(dir, state) });
    const r = await cli(["setup", "--agent", "opencode", "--relay", relay.url, "--name", "Oc"], env);
    expect(r.out).toBe("Ready. Start OpenCode in your project folder: opencode\n");
    expect(r.code).toBe(0);
    expect((await fs.readFile(state, "utf8")).trim()).toBe("peerlink-cli@0.1.0");
    // No Claude Code changes for an OpenCode setup.
    await expect(fs.stat(path.join(env.PEERLINK_BIN_DIR, "peerlink"))).rejects.toThrow();
    const d = await cli(["doctor", "--agent", "opencode"], env);
    expect(d.code).toBe(0);
    expect(d.out).toContain("OpenCode 2.5.1 (tier 1");
    const old = await cli(["setup", "--agent", "opencode", "--relay", relay.url], { ...env, FAKE_OC_VERSION: "2.4.0" });
    expect(old.out).toBe("OpenCode 2.4.0 is too old for peerlink. Run: opencode upgrade\n");
    const bad = await cli(["setup", "--agent", "vim"], env);
    expect(bad.code).toBe(1);
    expect(bad.out.trim().split("\n")).toHaveLength(1);
  }, 120_000);
});

describe("one-command setup for Gemini CLI (G3)", () => {
  it("installs the package as a Gemini CLI extension (with consent) and prints one line; doctor shows tier 2", async () => {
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
      list) if [ -f "${state}" ]; then echo "✓ peerlink (0.1.0)"; else echo "No extensions installed."; fi; exit 0 ;;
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
    // The extension is the package folder: manifest, hooks and the bundled hook script.
    const manifest = JSON.parse(await fs.readFile(path.join(src!, "gemini-extension.json"), "utf8"));
    expect(manifest.mcpServers.peerlink.args).toContain("peerlink-cli@0.1.0");
    expect(manifest.mcpServers.peerlink.env.PEERLINK_AGENT).toBe("gemini");
    expect(await fs.readFile(path.join(src!, "hooks", "hooks.json"), "utf8")).toContain("gemini-hook.js");
    const d = await cli(["doctor", "--agent", "gemini"], env);
    expect(d.code).toBe(0);
    expect(d.out).toContain("Gemini CLI 0.73.0 (tier 2");
  }, 120_000);
});

describe("broken setups print exactly one sentence with the fix", () => {
  it("Claude Code too old", async () => {
    const r = await cli(["setup", "--relay", relay.url], envFor("u2", { FAKE_CLAUDE_VERSION: "2.0.1" }));
    expect(r.code).toBe(1);
    expect(r.out).toBe("Claude Code 2.0.1 is too old for peerlink. Run: claude update\n");
  });

  it("organization policy blocks channels", async () => {
    const env = envFor("u3");
    await fs.mkdir(path.dirname(env.PEERLINK_MANAGED_SETTINGS), { recursive: true });
    await fs.writeFile(env.PEERLINK_MANAGED_SETTINGS, JSON.stringify({ channelsEnabled: false }));
    const r = await cli(["setup", "--relay", relay.url], env);
    expect(r.code).toBe(1);
    expect(r.out.trim().split("\n")).toHaveLength(1);
    expect(r.out).toContain("Your organization's managed settings turn channels off.");
  });

  it("the plugin comes from this version's release tag, never from the newest commit on main", async () => {
    expect(DEFAULT_MARKETPLACE).toBe(`lotfyai/peerlink#v${VERSION}`);
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const market = JSON.parse(await fs.readFile(path.join(root, ".claude-plugin/marketplace.json"), "utf8"));
    expect(market.plugins).toEqual([expect.objectContaining({ name: "peerlink", source: { source: "git-subdir", url: "https://github.com/lotfyai/peerlink.git", path: "plugin", ref: `v${VERSION}` } })]);
    const plugin = JSON.parse(await fs.readFile(path.join(root, "plugin/.claude-plugin/plugin.json"), "utf8"));
    expect(plugin.version).toBe(VERSION);
  });

  it("the default relay is the public one; with no default and no --relay, setup says what to do", async () => {
    expect(DEFAULT_RELAY).toBe("https://relay.peerlink-cli.com");
    const r = await cli(["setup"], envFor("u4", { PEERLINK_DEFAULT_RELAY: "" }));
    expect(r.out).toBe("No relay is set. Run: npx peerlink-cli@0.1.0 setup --relay https://<your relay>\n");
  });

  it("plain `claude` launch: the SessionStart hook prints one line; the peerlink launcher does not", async () => {
    const fake = path.join(fakeBin, "claude");
    const plain = spawn(fake, ["--model", "x"], { stdio: "ignore" });
    const launched = spawn(fake, ["--dangerously-load-development-channels", "plugin:peerlink@peerlink"], { stdio: "ignore" });
    kids.push(plain, launched);
    await new Promise((r) => setTimeout(r, 300));
    const hook = async (pid: number) => {
      const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "SessionStart"], { env: { ...process.env, CLAUDE_PID: String(pid), PEERLINK_HOME: path.join(tmp, "hookhome") } });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stdin.end("{}");
      await new Promise((r) => child.on("exit", r));
      return out;
    };
    expect(JSON.parse(await hook(plain.pid!))).toEqual({ systemMessage: "peerlink can send but not receive in this session. Start with: peerlink" });
    expect(await hook(launched.pid!)).toBe("");
    // The helper's own self-check finds the same problems.
    expect(await selfCheck([plain.pid!], "2.1.347")).toEqual(["peerlink can send but not receive in this session. Start with: peerlink"]);
    expect(await selfCheck([launched.pid!], "2.1.347")).toEqual([]);
    expect(await selfCheck([launched.pid!], "2.0.1")).toEqual(["Claude Code 2.0.1 is too old for peerlink. Run: claude update"]);
    const print = spawn(fake, ["-p", "hi", "--dangerously-load-development-channels", "server:peerlink"], { stdio: "ignore" });
    kids.push(print);
    await new Promise((r) => setTimeout(r, 200));
    expect((await selfCheck([print.pid!], "2.1.347"))[0]).toContain("non-interactive (-p)");
  });
});
