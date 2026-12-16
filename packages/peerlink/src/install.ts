// Where peerlink lives on this computer, and how it gets in and out of the coding agents.
//
// `setup` copies this package to ~/.peerlink/app/<version>/ and runs everything from there (no npx at
// each session start). For Claude Code it does NOT install a plugin into Claude Code's settings: the
// `peerlink` command starts `claude --plugin-dir <app>/claude-plugin --settings <app>/claude-settings.json`,
// so only sessions started with `peerlink` load it. Other sessions get no helper, no hooks and no
// connection. `uninstall` removes every file, the keychain item and the identity at the server.
import { execFile } from "node:child_process";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ensureHome, peerlinkHome, writeFileAtomic } from "./fsutil.ts";

const run = promisify(execFile);

export interface AgentInfo {
  id: "claude-code" | "opencode" | "gemini" | "codex";
  name: string;
  version: string | null;
  /** peerlink can connect it. */
  supported: boolean;
  /** One plain line: what works there. */
  works: string;
}

export const AGENT_LINES: Record<AgentInfo["id"], string> = {
  "claude-code": "a new message wakes your session",
  opencode: "a new message wakes your session",
  gemini: "a message arrives with your next prompt",
  codex: "a new message wakes your session",
};

const bin = (envName: string, fallback: string) => process.env[envName] || fallback;
export const claudeBin = () => bin("PEERLINK_CLAUDE_BIN", "claude");
export const opencodeBin = () => bin("PEERLINK_OPENCODE_BIN", "opencode");
export const geminiBin = () => bin("PEERLINK_GEMINI_BIN", "gemini");
export const codexBin = () => bin("PEERLINK_CODEX_BIN", "codex");

async function versionOf(cmd: string): Promise<string | null> {
  try {
    const { stdout } = await run(cmd, ["--version"], { timeout: 20000 });
    return /(\d+\.\d+\.\d+)/.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Which coding agents are installed (in parallel). */
export async function detectAgents(): Promise<AgentInfo[]> {
  const [c, o, g, x] = await Promise.all([versionOf(claudeBin()), versionOf(opencodeBin()), versionOf(geminiBin()), versionOf(codexBin())]);
  return [
    { id: "claude-code", name: "Claude Code", version: c, supported: true, works: AGENT_LINES["claude-code"] },
    { id: "opencode", name: "OpenCode", version: o, supported: true, works: AGENT_LINES.opencode },
    { id: "gemini", name: "Gemini CLI", version: g, supported: true, works: AGENT_LINES.gemini },
    { id: "codex", name: "Codex", version: x, supported: true, works: AGENT_LINES.codex },
  ];
}

/** The npm package folder (dist/, claude-plugin/, gemini files). */
export function packageRoot(): string {
  // dist/cli.js -> the package; src/*.ts (tests) -> the package too.
  const here = path.dirname(new URL(import.meta.url).pathname);
  return path.resolve(here, "..");
}

export const appsDir = (): string => path.join(peerlinkHome(), "app");
export const appDir = (version: string): string => path.join(appsDir(), version);
const recordPath = (): string => path.join(peerlinkHome(), "install.json");

export interface InstallRecord {
  v: 1;
  version: string;
  app: string;
  launcher: string | null;
  agents: string[];
  opencode_command?: string | null;
}

export async function readRecord(): Promise<InstallRecord | null> {
  try {
    return JSON.parse(await fs.readFile(recordPath(), "utf8")) as InstallRecord;
  } catch {
    return null;
  }
}

export async function writeRecord(r: InstallRecord): Promise<void> {
  await writeFileAtomic(recordPath(), `${JSON.stringify(r, null, 2)}\n`);
}

/** Codex's home folder (CODEX_HOME, or ~/.codex). */
export const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
/** The Codex profile that `peerlink codex` loads (codex --profile peerlink). Other Codex sessions never load it. */
export const codexProfilePath = () => path.join(codexHome(), "peerlink.config.toml");

/** The hooks in the peerlink profile, by the event name Codex uses in its trust records. */
export const CODEX_HOOK_EVENTS = ["session_start", "user_prompt_submit", "pre_tool_use", "stop", "session_end"];

/**
 * Has Codex trusted peerlink's hooks? Codex writes one record per hook into the profile file:
 * [hooks.state."<profile path>:<event>:0:0"] trusted_hash = "sha256:...". Codex silently skips a hook
 * that is not trusted, and then peerlink's guard would not run.
 */
export function codexHooksTrusted(profile = codexProfilePath()): boolean {
  let text: string;
  try {
    text = readFileSync(profile, "utf8");
  } catch {
    return false;
  }
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return CODEX_HOOK_EVENTS.every((ev) => new RegExp(`\\[hooks\\.state\\."${esc(profile)}:${ev}:0:0"\\]\\s*\\ntrusted_hash = "sha256:[0-9a-f]{64}"`).test(text));
}

/** The one fix when Codex has not trusted peerlink's hooks. */
export const CODEX_TRUST_FIX =
  "Codex does not trust peerlink's hooks yet, so peerlink cannot guard this session. Do this one time:\n  1. Run: codex --no-daemon --profile peerlink\n  2. Choose \"Trust all and continue\", then type /exit.\n  3. Run: peerlink codex";

/**
 * Keep Codex's own records (hook trust, folder trust, its [tui] settings) when setup writes the profile
 * again. If peerlink's hooks changed, their old trust records are dropped: Codex must ask again, and
 * "a trust record exists" keeps meaning "the user trusted these exact hooks" (codexHooksTrusted).
 */
export function keepCodexState(oldProfile: string | null, fresh: string): string {
  if (!oldProfile) return fresh;
  const i = oldProfile.indexOf("\n[hooks.state]");
  if (i < 0) return fresh;
  const j = fresh.indexOf("\n[hooks.state]");
  const sameHooks = oldProfile.slice(0, i).trimEnd() === (j < 0 ? fresh : fresh.slice(0, j)).trimEnd();
  let tail = oldProfile.slice(i);
  if (!sameHooks) {
    // Drop every [hooks.state...] table with its lines; keep the other tables Codex wrote.
    const out: string[] = [];
    let skip = false;
    for (const line of tail.split("\n")) {
      if (/^\[/.test(line)) skip = /^\[hooks\.state[\].]/.test(line);
      if (!skip) out.push(line);
    }
    tail = `\n${out.join("\n").replace(/^\n+/, "")}`;
  }
  return `${(j < 0 ? fresh : fresh.slice(0, j)).trimEnd()}\n${tail}`;
}

/** A command found on PATH, as an absolute path (or the name itself). */
export function whichBin(name: string): string {
  if (path.isAbsolute(name)) return name;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const f = path.join(dir, name);
    if (dir && existsSync(f)) return f;
  }
  return name;
}

/**
 * The Codex profile: the peerlink MCP server and peerlink's hooks, for sessions started with
 * `peerlink codex` only. Codex passes MCP servers and hooks a filtered environment, so the values
 * they need are written in.
 */
export function codexProfile(app: string): string {
  const t = (s: string) => JSON.stringify(s); // a TOML basic string
  const node = process.execPath;
  const env: Record<string, string> = { PEERLINK_AGENT: "codex", PEERLINK_CODEX_BIN: whichBin(codexBin()), CODEX_HOME: codexHome() };
  if (process.env.PEERLINK_HOME) env.PEERLINK_HOME = process.env.PEERLINK_HOME;
  const envToml = Object.entries(env).map(([k, v]) => `${k} = ${t(v)}`).join(", ");
  const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  // The guard protects the Codex folder by its path, so the hooks get CODEX_HOME too.
  const hookEnv = `/usr/bin/env ${process.env.PEERLINK_HOME ? `PEERLINK_HOME=${sh(process.env.PEERLINK_HOME)} ` : ""}CODEX_HOME=${sh(codexHome())} `;
  // Codex allows at most 3 seconds for SessionEnd (it warns and clamps a longer value).
  const hook = (event: string, script = "signal.mjs", arg = event) =>
    `[[hooks.${event}]]\n[[hooks.${event}.hooks]]\ntype = "command"\ncommand = ${t(`${hookEnv}${sh(node)} ${sh(path.join(app, "claude-plugin", "hooks", script))}${arg ? ` ${arg}` : ""} --codex`)}\ntimeout = ${event === "SessionEnd" ? 3 : 10}\n`;
  return [
    "# peerlink for Codex (written by \"peerlink setup\"). Only sessions started with \"peerlink codex\" load it.",
    "",
    "[mcp_servers.peerlink]",
    `command = ${t(node)}`,
    `args = [${t(path.join(app, "dist", "cli.js"))}, "serve"]`,
    `env = { ${envToml} }`,
    'env_vars = ["HOME", "PATH", "USER", "LANG", "TMPDIR", "PEERLINK_NO_CLIPBOARD", "PEERLINK_NOTIFY_LOG", "PEERLINK_RELAY"]',
    'default_tools_approval_mode = "prompt"',
    "",
    ...SAFE_TOOLS.map((tool) => `[mcp_servers.peerlink.tools.${tool}]\napproval_mode = "approve"\n`),
    hook("SessionStart"),
    hook("UserPromptSubmit"),
    hook("PreToolUse", "guard.mjs", ""),
    hook("Stop"),
    hook("SessionEnd"),
  ].join("\n");
}

/** Low-risk peerlink tools that sessions started with `peerlink` may use without a permission question. */
export const SAFE_TOOLS = [
  "command", "my_code", "list_contacts", "find_contact", "rename_contact", "list_sessions", "create_invite", "accept_invite", "send_message",
  "reply", "confirm_send", "get_status", "message_status", "list_hooks", "list_requests", "read_held", "doctor", "check_github",
];
export const allowRules = (prefix = "mcp__plugin_peerlink_peerlink__") => SAFE_TOOLS.map((t) => `${prefix}${t}`);

/** Copy one installed npm dependency (and its platform package) into the app's node_modules. */
async function copyDependency(name: string, from: string, toNodeModules: string): Promise<void> {
  const req = createRequire(path.join(from, "package.json"));
  let pkgJson: string;
  try {
    pkgJson = req.resolve(`${name}/package.json`);
  } catch {
    return; // optional: not installed here (the encrypted key file still works)
  }
  const dir = path.dirname(pkgJson);
  await fs.cp(dir, path.join(toNodeModules, name), { recursive: true, dereference: true, force: true });
  const meta = JSON.parse(await fs.readFile(pkgJson, "utf8")) as { optionalDependencies?: Record<string, string> };
  for (const dep of Object.keys(meta.optionalDependencies ?? {})) {
    try {
      const p = createRequire(pkgJson).resolve(`${dep}/package.json`);
      await fs.cp(path.dirname(p), path.join(toNodeModules, dep), { recursive: true, dereference: true, force: true });
    } catch {
      /* another platform */
    }
  }
}

/**
 * Copy this package into ~/.peerlink/app/<version>/ and write the files that need absolute paths:
 * the Claude Code plugin's MCP server, hooks and monitor (this Node.js), and the session settings.
 */
export async function installApp(version: string): Promise<string> {
  await ensureHome();
  const src = packageRoot();
  const dst = appDir(version);
  const tmp = `${dst}.tmp-${process.pid}`;
  await fs.rm(tmp, { recursive: true, force: true });
  await fs.mkdir(tmp, { recursive: true });
  // plugin-anywhere: [commands anywhere] the prompt filter, so `peerlink setup` run from this copy can install it.
  for (const p of ["dist", "claude-plugin", "plugin-anywhere", "hooks", "commands", "package.json", "gemini-extension.json", "GEMINI.md", "LICENSE"]) {
    if (existsSync(path.join(src, p))) await fs.cp(path.join(src, p), path.join(tmp, p), { recursive: true, dereference: true });
  }
  await copyDependency("@napi-rs/keyring", src, path.join(tmp, "node_modules"));
  const node = process.execPath;
  const cli = path.join(dst, "dist", "cli.js");
  const plugin = path.join(tmp, "claude-plugin");
  if (existsSync(plugin)) {
    await fs.writeFile(path.join(plugin, ".mcp.json"), `${JSON.stringify({ mcpServers: { peerlink: { command: node, args: [cli, "serve"] } } }, null, 2)}\n`);
    // Hooks and the monitor run with this Node.js, not whatever `node` a session's PATH has.
    const hooksFile = path.join(plugin, "hooks", "hooks.json");
    const hooks = JSON.parse(await fs.readFile(hooksFile, "utf8")) as { hooks: Record<string, Array<{ hooks: Array<{ command: string; args?: string[] }> }>> };
    for (const list of Object.values(hooks.hooks)) for (const m of list) for (const h of m.hooks) if (h.command === "node") h.command = node;
    // Windows has no sh: there the guard runs in Node from its first step (a failing hook blocks every tool).
    if (process.platform === "win32")
      for (const m of hooks.hooks.PreToolUse ?? []) for (const h of m.hooks) if (h.command === "sh") [h.command, h.args] = [node, (h.args ?? []).map((a) => a.replace(/guard\.sh$/, "guard.mjs"))];
    await fs.writeFile(hooksFile, `${JSON.stringify(hooks, null, 2)}\n`);
    const manifestFile = path.join(plugin, ".claude-plugin", "plugin.json");
    const manifest = JSON.parse(await fs.readFile(manifestFile, "utf8")) as { version?: string; experimental?: { monitors?: Array<{ command: string }> } };
    manifest.version = version;
    const sh = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
    for (const m of manifest.experimental?.monitors ?? []) m.command = m.command.replace(/^node /, `${sh(node)} `);
    // Windows has no sh: there the monitor stays the Node one.
    if (process.platform === "win32") for (const m of manifest.experimental?.monitors ?? []) m.command = m.command.replace(/^sh "(.*)monitor\.sh"$/, `${sh(node)} "$1monitor.mjs"`);
    await fs.writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    // The status line of sessions started with peerlink: the user's own status line, then who can reach
    // this session ("status-line" runs the user's own command first and adds peerlink's part).
    // A small script with Node's own modules only: Claude Code runs it on almost every update.
    const statusLine = { type: "command", command: `${sh(node)} ${sh(path.join(dst, "claude-plugin", "hooks", "status-line.mjs"))}`, padding: 0 };
    await fs.writeFile(path.join(tmp, "claude-settings.json"), `${JSON.stringify({ permissions: { allow: allowRules() }, statusLine }, null, 2)}\n`);
  }
  // The Gemini CLI extension (this folder) runs this copy too.
  const gx = path.join(tmp, "gemini-extension.json");
  if (existsSync(gx)) {
    const g = JSON.parse(await fs.readFile(gx, "utf8")) as { mcpServers?: Record<string, { command: string; args: string[] }> };
    if (g.mcpServers?.peerlink) g.mcpServers.peerlink = { ...g.mcpServers.peerlink, command: node, args: [cli, "serve"] };
    await fs.writeFile(gx, `${JSON.stringify(g, null, 2)}\n`);
  }
  await fs.rm(dst, { recursive: true, force: true });
  await fs.rename(tmp, dst);
  // Older versions are no longer used.
  for (const d of await fs.readdir(appsDir()).catch(() => [] as string[])) {
    if (d !== version) await fs.rm(path.join(appsDir(), d), { recursive: true, force: true });
  }
  return dst;
}

const onPath = (dir: string): boolean => (process.env.PATH ?? "").split(path.delimiter).some((p) => p && path.resolve(p) === path.resolve(dir));

async function writable(dir: string): Promise<boolean> {
  try {
    await fs.access(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where the `peerlink` command goes: PEERLINK_BIN_DIR; else ~/.local/bin when it is on PATH; else the
 * folder of this Node.js when it is on PATH and writable (nvm, Homebrew: `peerlink` works at once);
 * else ~/.local/bin (the last screen then shows the full path).
 */
export async function launcherDir(): Promise<string> {
  if (process.env.PEERLINK_BIN_DIR) return process.env.PEERLINK_BIN_DIR;
  const local = path.join(os.homedir(), ".local", "bin");
  if (onPath(local)) return local;
  const nodeDir = path.dirname(process.execPath);
  if (onPath(nodeDir) && (await writable(nodeDir))) return nodeDir;
  return local;
}

export const launcherOnPath = (file: string): boolean => onPath(path.dirname(file));

const CLI_COMMANDS = [
  "setup", "doctor", "codex-check", "status", "invite", "level", "uninstall", "backup", "restore", "whoami", "stats", "version", "help", "--help", "-h", "init", "serve", "status-line",
  // The session words also work in the terminal (peerlink message sara: hi).
  "add", "accept", "message", "tell", "send", "reply", "share", "unshare", "ask", "allow", "deny", "requests", "file", "get", "read", "files", "rename", "yes", "no",
];

export function launcherScript(app: string, first: "claude-code" | "codex" = "claude-code"): string {
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const home = process.env.PEERLINK_HOME ? `export PEERLINK_HOME=${q(process.env.PEERLINK_HOME)}\n` : "";
  const claude = `exec ${q(whichBin(claudeBin()))} --plugin-dir "$APP/claude-plugin" --settings "$APP/claude-settings.json" "$@"`;
  // --no-daemon: a profile needs Codex's embedded mode; saying so avoids Codex's warning about it.
  // Codex: first check that Codex trusts peerlink's hooks (an untrusted hook is skipped silently).
  const codex = `${q(process.execPath)} "$APP/dist/cli.js" codex-check || exit 1; exec ${q(whichBin(codexBin()))} --no-daemon --profile peerlink "$@"`;
  // The trust check first (its fix is the useful answer), then the terminal check, then Codex.
  const codexStart = codex.replace(" || exit 1; exec ", ' || exit 1; tty_or_stop "$@"; exec ');
  return `#!/bin/sh
# peerlink: start your coding agent with peerlink (installed by "peerlink setup"), for that session only.
#   peerlink           ${first === "codex" ? "Codex" : "Claude Code"}; extra arguments go to it
#   peerlink claude    Claude Code       peerlink codex    Codex
#   peerlink <${CLI_COMMANDS.slice(0, 6).join("|")}|...>   the peerlink command line
${home}export PEERLINK_LAUNCHER=1
APP=${q(app)}
# A coding session needs a terminal: another program (for example an agent's shell) gets a short answer.
tty_or_stop() {
  # Scripts may run the agent without a session screen: claude -p/--print, codex exec.
  for a in "$@"; do case "$a" in -p|--print|exec|e) return 0 ;; esac; done
  if [ ! -t 0 ] || [ ! -t 1 ]; then
    echo "peerlink starts a coding session, so it needs a terminal. In a session, ask in plain words (add <name>, message <name>: <text>). Terminal commands: peerlink help" >&2
    exit 2
  fi
}
case "$1" in
  ${CLI_COMMANDS.join("|")}) exec ${q(process.execPath)} "$APP/dist/cli.js" "$@" ;;
  claude) shift; tty_or_stop "$@"; ${claude} ;;
  codex) shift; ${codexStart} ;;
esac
${first === "codex" ? codexStart : `tty_or_stop "$@"; ${claude}`}
`;
}

export async function installLauncher(app: string, first: "claude-code" | "codex" = "claude-code"): Promise<string> {
  const dir = await launcherDir();
  await fs.mkdir(dir, { recursive: true });
  if (process.platform === "win32") {
    const file = path.join(dir, "peerlink.cmd");
    await fs.writeFile(
      file,
      `@echo off\r\nset PEERLINK_LAUNCHER=1\r\nfor %%c in (${CLI_COMMANDS.filter((c) => !c.startsWith("-")).join(" ")}) do if /I "%1"=="%%c" ("${process.execPath}" "${app}\\dist\\cli.js" %* & exit /b)\r\n${claudeBin()} --plugin-dir "${app}\\claude-plugin" --settings "${app}\\claude-settings.json" %*\r\n`,
    );
    return file;
  }
  const file = path.join(dir, "peerlink");
  await fs.writeFile(file, launcherScript(app, first), { mode: 0o755 });
  await fs.chmod(file, 0o755);
  return file;
}

/** Claude Code's settings file (CLAUDE_CONFIG_DIR when set). */
export const claudeSettingsPath = (): string =>
  process.env.PEERLINK_CLAUDE_SETTINGS || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "settings.json");

/**
 * peerlink 0.1.0 installed a plugin into Claude Code and allow rules into its settings. Remove both
 * (only peerlink's own entries; inside CLAUDE_CONFIG_DIR when set). Best effort.
 */
export async function removeOldClaudePlugin(): Promise<boolean> {
  let changed = false;
  try {
    const { stdout } = await run(claudeBin(), ["plugin", "list"], { timeout: 30000 });
    if (/peerlink@peerlink/.test(stdout)) {
      await run(claudeBin(), ["plugin", "uninstall", "peerlink@peerlink"], { timeout: 60000 }).catch(() => {});
      await run(claudeBin(), ["plugin", "marketplace", "remove", "peerlink"], { timeout: 60000 }).catch(() => {});
      changed = true;
    }
  } catch {
    /* no claude, or no plugin list: nothing to remove */
  }
  const file = claudeSettingsPath();
  try {
    const settings = JSON.parse(await fs.readFile(file, "utf8")) as { permissions?: { allow?: string[] } };
    const allow = settings.permissions?.allow;
    if (Array.isArray(allow) && allow.some((r) => r.startsWith("mcp__plugin_peerlink_peerlink__"))) {
      settings.permissions!.allow = allow.filter((r) => !r.startsWith("mcp__plugin_peerlink_peerlink__"));
      await writeFileAtomic(file, `${JSON.stringify(settings, null, 2)}\n`);
      changed = true;
    }
  } catch {
    /* no settings file */
  }
  return changed;
}

/** OpenCode: the peerlink plugin, plus a /peerlink command file in OpenCode's user commands. */
export const opencodeCommandPath = (): string =>
  path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode", "commands", "peerlink.md");

export const OPENCODE_COMMAND = `---
description: "peerlink (typed form). You can also just write in plain words: add sara, message sara: hi, peerlink status"
---
Call the peerlink command tool with args set to exactly: $ARGUMENTS
Show its "say" text to the user exactly as it is. If it returns "ask", ask the user that question. If it returns "choose", show its question and options to the user, let the user pick one, then call the command tool again with args set to the "then" text of the chosen option. If it returns status "needs_confirmation", show its "say" text, and call confirm_send only after the user says yes.
`;
