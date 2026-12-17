// Where peerlink lives on this computer, and how it gets in and out of the coding agents.
//
// `setup` copies this package to ~/.peerlink/app/<version>/ and runs everything from there (no npx at
// each session start). For Claude Code it does NOT install a plugin into Claude Code's settings: the
// `peerlink` command starts `claude --plugin-dir <app>/claude-plugin --settings <app>/claude-settings.json`,
// so only sessions started with `peerlink` load it. Other sessions get no helper, no hooks and no
// connection. The same holds for the other agents: `peerlink codex`, `peerlink opencode` and
// `peerlink gemini` load peerlink for that run only. `uninstall` removes every file, the keychain item
// and the identity at the server.
import { processInfo } from "../../../plugin/hooks/lib.mjs";
import { spawn } from "node:child_process";
import { existsSync, promises as fs, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureHome, peerlinkHome, pidAlive, withLock, writeFileAtomic } from "./fsutil.ts";
import { USER_SHIM_JS, USER_SHIM_SH } from "./codex-sleeper.ts";
import { programVersion, runProgram as run, startable, whichBin } from "./program.ts";

export { pidAlive, whichBin };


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
/** Claude Code's own installers can leave it outside PATH (a shell alias only): look in their two folders too. */
export const claudeBin = (): string => {
  const name = bin("PEERLINK_CLAUDE_BIN", "claude");
  if (name !== "claude" || path.isAbsolute(whichBin(name))) return name;
  const exe = process.platform === "win32" ? ".exe" : "";
  return [path.join(os.homedir(), ".local", "bin", `claude${exe}`), path.join(os.homedir(), ".claude", "local", `claude${exe}`)].find((f) => existsSync(f)) ?? name;
};
export const opencodeBin = () => bin("PEERLINK_OPENCODE_BIN", "opencode");
export const geminiBin = () => bin("PEERLINK_GEMINI_BIN", "gemini");
export const codexBin = () => bin("PEERLINK_CODEX_BIN", "codex");

/** Which coding agents are installed (in parallel). */
export async function detectAgents(): Promise<AgentInfo[]> {
  const [c, o, g, x] = await Promise.all([programVersion(claudeBin()), programVersion(opencodeBin()), programVersion(geminiBin()), programVersion(codexBin())]);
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
  // (fileURLToPath: the folder can have spaces or letters such as é.)
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..");
}

export const appsDir = (): string => path.join(peerlinkHome(), "app");
export const appDir = (version: string): string => path.join(appsDir(), version);
const recordPath = (): string => path.join(peerlinkHome(), "install.json");

/**
 * install.json: what setup changed on this computer, so uninstall can undo exactly that. Setup writes each
 * item here BEFORE it changes the other program's files, and never drops what an earlier setup recorded.
 */
export interface InstallRecord {
  v: 1;
  version: string;
  app: string;
  launcher: string | null;
  /** Every agent any setup connected (a union over all setups). */
  agents: string[];
  /** peerlink 0.2.6 and older: OpenCode's /peerlink command file (setup no longer writes it). */
  opencode_command?: string | null;
  /** peerlink 0.2.6 and older: a global OpenCode plugin (peerlink-cli), loaded in every OpenCode session. */
  opencode_plugin?: boolean;
  /** The Codex profile file that setup wrote. */
  codex_profile?: string | null;
  /** The name of the Gemini CLI extension that setup installed. */
  gemini_extension?: string | null;
  /** The OS credential store item of the keys: uninstall deletes it without reading the keys. */
  keychain?: { service: string; account: string } | null;
  /** The hook shim (its path stays the same across updates). */
  shim?: string | null;
  /** Windows: the folder that setup put on this user's PATH. */
  path_entry?: string | null;
  /** The shell completion files that any setup wrote (full paths). */
  completions?: string[];
}

export type RecordPatch = Partial<Omit<InstallRecord, "v">>;

/** install.json, or null when it is missing or broken (uninstall then looks for peerlink's markers). */
export async function readRecord(): Promise<InstallRecord | null> {
  try {
    const r = JSON.parse(await fs.readFile(recordPath(), "utf8")) as Partial<InstallRecord> | null;
    if (!r || typeof r !== "object" || Array.isArray(r)) return null;
    return {
      ...r,
      v: 1,
      version: typeof r.version === "string" ? r.version : "",
      app: typeof r.app === "string" ? r.app : "",
      launcher: typeof r.launcher === "string" ? r.launcher : null,
      agents: Array.isArray(r.agents) ? r.agents.filter((a): a is string => typeof a === "string") : [],
    };
  } catch {
    return null;
  }
}

/**
 * Merge a change into install.json (never overwrite): `agents` are added to the old list; a field that is
 * given replaces the old value (null clears it); fields not given stay. Under a lock, because setup connects
 * several agents at the same time.
 */
export async function updateRecord(patch: RecordPatch): Promise<InstallRecord> {
  return withLock("install", async () => {
    const next: InstallRecord = { v: 1, version: "", app: "", launcher: null, agents: [], ...((await readRecord()) ?? {}) };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (k === "agents") next.agents = [...new Set([...next.agents, ...(v as string[])])];
      else (next as unknown as Record<string, unknown>)[k] = v;
    }
    await writeFileAtomic(recordPath(), `${JSON.stringify(next, null, 2)}\n`);
    return next;
  });
}

/** These agents are not connected any more (peerlink uninstall --agent). */
export async function forgetAgents(agents: string[]): Promise<void> {
  if (!existsSync(recordPath())) return;
  await withLock("install", async () => {
    const r = await readRecord();
    if (!r) return;
    r.agents = r.agents.filter((a) => !agents.includes(a));
    if (agents.includes("gemini")) r.gemini_extension = null;
    await writeFileAtomic(recordPath(), `${JSON.stringify(r, null, 2)}\n`);
  });
}

/** Keep install.json's keychain item in step with the identity (after a restore); only when setup made a record. */
export async function recordKeychain(keychain: InstallRecord["keychain"]): Promise<void> {
  if (!existsSync(recordPath())) return;
  await updateRecord({ keychain });
}

// ------------------------------------------------------------------ the hook shim (a stable path)

export const binDir = (): string => path.join(peerlinkHome(), "bin");
/** `<PEERLINK_HOME>/bin/peerlink-hook`: the only path the Codex profile's hooks name. (Windows: a Node.js script.) */
export const hookShimPath = (): string => path.join(binDir(), process.platform === "win32" ? "peerlink-hook.mjs" : "peerlink-hook");
/** Which Node.js and which peerlink copy the shim runs (written at each setup). */
export const currentEnvPath = (): string => path.join(peerlinkHome(), "current.env");
/** The Node.js that setup wrote there, or null. */
export async function setupNode(): Promise<string | null> {
  return /^node=(.+)$/m.exec(await fs.readFile(currentEnvPath(), "utf8").catch(() => ""))?.[1] ?? null;
}

const shq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * The hook shim (POSIX sh). Codex's hook trust covers the exact command string, so the command must not
 * name the app version or the Node.js path: it names this file, and this file reads both from current.env.
 * When current.env or the script is missing (peerlink removed), it exits 0 with no output.
 */
export function hookShimScript(): string {
  return `#!/bin/sh
# peerlink hook shim (written by "peerlink setup"). It runs one hook script of the current peerlink copy.
# Its path never changes, so Codex keeps its trust in peerlink's hooks across peerlink and Node.js updates.
${process.env.PEERLINK_HOME && process.platform !== "win32" ? `export PEERLINK_HOME=${shq(process.env.PEERLINK_HOME)}
` : ""}f=${shq(currentEnvPath())}
[ -r "$f" ] || exit 0
node=
app=
while IFS='=' read -r k v; do
  case "$k" in
    node) node=$v ;;
    app) app=$v ;;
  esac
done < "$f"
# The Node.js of setup is gone (an update, or a version switch): the one on PATH, until setup runs again.
[ -n "$node" ] && [ -x "$node" ] || node=$(command -v node 2>/dev/null)
# --user: an entry in the user's own Codex settings, for every session. The helper sleeps until the person types a
# peerlink command there, and a hook ends at once where no helper is awake (codex-sleeper.ts).
${USER_SHIM_SH}# --only <folder>: an entry in the settings for every project (Codex opened in the home folder). It works in that
# folder only; in every other folder the helper is this small loop with no tools, and a hook does nothing.
if [ "$1" = "--only" ]; then
  here=$(pwd -P)
  want=$(cd "$2" 2>/dev/null && pwd -P)
  shift 2
  if [ "$here" != "$want" ]; then
    [ "$1" = "--serve" ] || exit 0
    while IFS= read -r l; do
      case "$l" in *'"id":'*'"method":'* | *'"method":'*'"id":'*) ;; *) continue ;; esac
      id=\${l#*'"id":'}
      id=\${id%%[,\\}]*}
      case "$l" in
        *'"method":"initialize"'*)
          v=\${l#*'"protocolVersion":"'}
          printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"%s","capabilities":{"tools":{},"experimental":{"codex/tool-catalog-cache":{"cacheable":false}}},"serverInfo":{"name":"peerlink","version":"off"}}}\\n' "$id" "\${v%%\\"*}" ;;
        *'"method":"tools/list"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[]}}\\n' "$id" ;;
        *) printf '{"jsonrpc":"2.0","id":%s,"result":{}}\\n' "$id" ;;
      esac
    done
    exit 0
  fi
fi
# --serve: peerlink's helper (an MCP server) for a project that names this path (Codex .codex/config.toml).
if [ "$1" = "--serve" ]; then
  [ -n "$node" ] && [ -x "$node" ] && [ -f "$app/dist/cli.js" ] || exit 1
  shift
  exec "$node" "$app/dist/cli.js" serve "$@"
fi
script=$1
case "$script" in
  ''|*[!A-Za-z0-9._-]*) exit 0 ;;
esac
if ! { [ -n "$node" ] && [ -x "$node" ] && [ -f "$app/claude-plugin/hooks/$script" ]; }; then
  # The guard cannot run (Node.js or peerlink's files moved). While a message from another person is in a turn
  # (a taint file), the tool call is blocked; else there is nothing to guard.
  if [ "$script" = guard.mjs ]; then
    for t in "\${f%/*}"/run/taint-*.json; do
      [ -e "$t" ] && printf '%s\\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"peerlink guard: a turn may handle a message from another person, and the guard cannot start, so this tool call is blocked. The user can repair peerlink in a terminal: npx -y peerlink-cli setup"}}'
      break
    done
  fi
  exit 0
fi
shift
exec "$node" "$app/claude-plugin/hooks/$script" "$@"
`;
}

/**
 * The hook shim for Windows: the same steps in Node.js. Every shell there (Git Bash, PowerShell, cmd) starts it with one
 * line: node "C:/Users/me/.peerlink/bin/peerlink-hook.mjs" signal.mjs Stop --codex
 */
export function hookShimModule(): string {
  return `// peerlink hook shim (written by "peerlink setup"). It runs one hook script of the current peerlink copy.
// Its path never changes, so Codex keeps its trust in peerlink's hooks across peerlink and Node.js updates.
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const home = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
${process.env.PEERLINK_HOME ? `process.env.PEERLINK_HOME = ${JSON.stringify(process.env.PEERLINK_HOME)};\n` : ""}const args = process.argv.slice(2);
const run = async (file, rest) => {
  process.argv = [process.execPath, file, ...rest];
  await import(pathToFileURL(file).href);
};
const real = (d) => {
  try {
    return realpathSync.native(d).toLowerCase();
  } catch {
    return null;
  }
};
let app = "";
try {
  app = /^app=(.+)$/m.exec(readFileSync(path.join(home, "current.env"), "utf8"))?.[1]?.trim() ?? "";
} catch {
  /* peerlink is removed */
}
// --user: an entry in the user's own Codex settings, for every session: asleep until the person types a peerlink command.
${USER_SHIM_JS}// --only <folder>: an entry in the settings for every project (Codex opened in the home folder). It works in that
// folder only; in every other folder the helper is this small answer with no tools, and a hook does nothing.
let off = false;
if (args[0] === "--only") {
  off = real(process.cwd()) !== real(args[1]);
  args.splice(0, 2);
}
if (off && args[0] === "--serve") {
  const say = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  createInterface({ input: process.stdin }).on("line", (line) => {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m?.id === undefined || typeof m.method !== "string") return;
    if (m.method === "initialize") say(m.id, { protocolVersion: m.params?.protocolVersion, capabilities: { tools: {}, experimental: { "codex/tool-catalog-cache": { cacheable: false } } }, serverInfo: { name: "peerlink", version: "off" } });
    else say(m.id, m.method === "tools/list" ? { tools: [] } : {});
  });
} else if (args[0] === "--cli") {
  // The peerlink command, for a peerlink folder other than the usual one (peerlink.cmd).
  await run(path.join(app, "dist", "cli.js"), args.slice(1));
} else if (!off && args[0] === "--serve") {
  // peerlink's helper (an MCP server) for a project that names this path (Codex .codex/config.toml).
  if (!existsSync(path.join(app, "dist", "cli.js"))) process.exit(1);
  await run(path.join(app, "dist", "cli.js"), ["serve", ...args.slice(1)]);
} else if (!off && /^[A-Za-z0-9._-]+$/.test(args[0] ?? "")) {
  const file = path.join(app, "claude-plugin", "hooks", args[0]);
  let failed = !app || !existsSync(file);
  if (!failed)
    try {
      await run(file, args.slice(1));
    } catch {
      failed = true;
    }
  // The guard cannot run (peerlink's files moved). While a message from another person is in a turn (a taint file), the
  // tool call is blocked; else there is nothing to guard.
  if (failed && args[0] === "guard.mjs") {
    let files = [];
    try {
      files = readdirSync(path.join(home, "run"));
    } catch {
      /* peerlink is removed */
    }
    if (files.some((f) => /^taint-.*\\.json$/.test(f)))
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "peerlink guard: a turn may handle a message from another person, and the guard cannot start, so this tool call is blocked. The user can repair peerlink in a terminal: npx -y peerlink-cli setup" } }));
  }
}
`;
}

/**
 * Windows: one path inside a command line that Git Bash, PowerShell and cmd read in the same way: double quotes and
 * forward slashes. A folder name with a sign that one of them changes cannot be written there.
 */
export function anyShell(file: string): string {
  if (/["$\x60%\u201c-\u201f]/.test(file)) throw new InstallError(`The path ${file} has a sign (", $, %, or a back quote) that Windows shells change, so peerlink cannot put it in a command.`, "Use another folder for peerlink: set PEERLINK_HOME, then run setup again.");
  return `"${file.replaceAll("\\", "/")}"`;
}
/** The shim with these words, as one command line for the agents' hooks and status line. */
export const shimCommand = (words: string): string => (process.platform === "win32" ? `node ${anyShell(hookShimPath())} ${words}` : `${shq(hookShimPath())} ${words}`);

/** Write the shim and current.env (this Node.js, this app copy). */
export async function writeCurrent(app: string): Promise<void> {
  if (/[\r\n]/.test(process.execPath + app)) throw new Error("The path of Node.js or of peerlink's folder has a line break; peerlink cannot use it.");
  await fs.mkdir(binDir(), { recursive: true, mode: 0o700 });
  await writeFileAtomic(hookShimPath(), process.platform === "win32" ? hookShimModule() : hookShimScript(), { mode: 0o755 });
  await writeFileAtomic(currentEnvPath(), `node=${process.execPath}\napp=${app}\n`);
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

/** The first line of the Codex profile: uninstall deletes the profile only when it starts with it. */
export const CODEX_PROFILE_HEADER = '# peerlink for Codex (written by "peerlink setup").';

const tableHeader = (line: string): boolean => /^\s*\[/.test(line);
/** Tables that peerlink writes into the profile; every other table there is Codex's own. */
const peerlinkTable = (line: string): boolean => /^\s*\[\[hooks\./.test(line) || /^\s*\[mcp_servers\.peerlink(\]|\.)/.test(line);

/** The [[hooks.*]] tables of a profile: what Codex's trust covers (command and timeout of each hook). */
export function codexHookTables(profile: string): string {
  const out: string[] = [];
  let inHook = false;
  for (const line of profile.split("\n")) {
    if (tableHeader(line)) inHook = /^\s*\[\[hooks\./.test(line);
    if (inHook) out.push(line);
  }
  return out.join("\n").trim();
}

/**
 * Keep Codex's own records (hook trust, folder trust, its [tui] settings, its top-level keys) when setup
 * writes the profile again. Only a change of peerlink's hooks drops their old trust records: Codex must ask
 * again, and "a trust record exists" keeps meaning "the user trusted these exact hooks" (codexHooksTrusted).
 * A new app version or Node.js changes only the MCP server lines, so the trust stays.
 */
export function keepCodexState(oldProfile: string | null, freshIn: string): string {
  if (!oldProfile) return freshIn;
  // [tui]: peerlink's own (exactly CODEX_TUI_TABLE) is replaced; one that Codex or the user changed stays,
  // and then the fresh profile adds none (two [tui] tables would stop Codex).
  const oldTui = /^\s*\[tui\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m.exec(oldProfile);
  const theirsTui = oldTui !== null && oldTui[1]!.trim() !== CODEX_TUI_TABLE.replace("[tui]\n", "").trim();
  const fresh = theirsTui ? freshIn.replace(CODEX_TUI_TABLE, "") : freshIn;
  const sameHooks = codexHookTables(oldProfile) === codexHookTables(fresh);
  const top: string[] = [];
  const kept: string[] = [];
  let seenTable = false;
  let keep = false;
  for (const line of oldProfile.split("\n")) {
    if (tableHeader(line)) {
      seenTable = true;
      // peerlink's own [tui] goes (the fresh profile has it); one that Codex or the user changed stays.
      keep = !peerlinkTable(line) && !(/^\s*\[tui\]\s*$/.test(line) && !theirsTui) && (sameHooks || !/^\s*\[hooks\.state[\].]/.test(line));
    } else if (!seenTable) {
      // Before the first table: peerlink's comment, or top-level keys that Codex wrote (peerlink writes none).
      if (line.trim() && !line.trim().startsWith("#")) top.push(line);
      continue;
    }
    if (keep) kept.push(line);
  }
  const at = fresh.search(/^[ \t]*\[/m);
  const head = at < 0 ? fresh : fresh.slice(0, at);
  const body = at < 0 ? "" : fresh.slice(at);
  const withTop = top.length ? `${head.trimEnd()}\n${top.join("\n")}\n\n${body}` : fresh;
  const tail = kept.join("\n").trim();
  return tail ? `${withTop.trimEnd()}\n\n${tail}\n` : withTop;
}

/**
 * The Codex profile: the peerlink MCP server and peerlink's hooks, for sessions started with
 * `peerlink codex` only. Codex passes MCP servers and hooks a filtered environment, so the values
 * they need are written in. The hook commands name only the hook shim (hookShimPath), never the app
 * version or the Node.js path: Codex's trust hash covers the command string and the timeout, so they
 * stay the same across peerlink and Node.js updates and Codex asks for trust only once.
 */
/** The marker lines around peerlink's table in a project's .codex/config.toml. */
export const CODEX_PROJECT_BEGIN = '# >>> peerlink (added when you first used peerlink in this project; "peerlink uninstall" removes it)';
export const CODEX_PROJECT_END = "# <<< peerlink";

/**
 * Codex, one project: peerlink's MCP server, started through the path that never changes (the shim).
 * `only`: the home folder, whose .codex holds the settings for every project: on in that folder alone.
 */
export function codexProjectToml(only?: string): string {
  const t = (s: string) => JSON.stringify(s);
  const env: Record<string, string> = { PEERLINK_AGENT: "codex", PEERLINK_CODEX_BIN: whichBin(codexBin()), CODEX_HOME: codexHome() };
  if (process.env.PEERLINK_HOME) env.PEERLINK_HOME = process.env.PEERLINK_HOME;
  return [
    CODEX_PROJECT_BEGIN,
    "[mcp_servers.peerlink]",
    // (Windows starts no script by its name: Node.js from PATH runs the shim.)
    `command = ${t(process.platform === "win32" ? "node" : hookShimPath())}`,
    `args = [${[...(process.platform === "win32" ? [hookShimPath()] : []), ...(only ? ["--only", only] : []), "--serve"].map(t).join(", ")}]`,
    `env = { ${Object.entries(env).map(([k, v]) => `${k} = ${t(v)}`).join(", ")} }`,
    // PEERLINK_PASSPHRASE opens the key file on a computer with no password store (the name only, never the value).
    'env_vars = ["HOME", "PATH", "USER", "LANG", "TMPDIR", "PEERLINK_PASSPHRASE", "PEERLINK_KEYSTORE", "PEERLINK_NO_CLIPBOARD", "PEERLINK_RELAY"]',
    'default_tools_approval_mode = "prompt"',
    "",
    ...SAFE_TOOLS.map((tool) => `[mcp_servers.peerlink.tools.${tool}]\napproval_mode = "approve"\n`),
    CODEX_PROJECT_END,
    "",
  ].join("\n");
}

/** Codex, one project: peerlink's hooks for .codex/hooks.json (the same commands in every version). `only`: as above. */
export function codexProjectHooks(only?: string): Record<string, Array<{ hooks: Array<{ type: "command"; command: string; timeout: number }> }>> {
  const sh = shq;
  const hookEnv = `/usr/bin/env ${process.env.PEERLINK_HOME ? `PEERLINK_HOME=${sh(process.env.PEERLINK_HOME)} ` : ""}CODEX_HOME=${sh(codexHome())} `;
  // (On Windows the shim knows its own peerlink folder, and Codex gives its hooks CODEX_HOME when it is set.)
  const win = process.platform === "win32";
  const line = (words: string) => (win ? shimCommand(`${only ? `--only ${anyShell(only)} ` : ""}${words}`) : `${hookEnv}${sh(hookShimPath())} ${only ? `--only ${sh(only)} ` : ""}${words}`);
  const one = (event: string, script = "signal.mjs", arg = event) => [
    { hooks: [{ type: "command" as const, command: line(`${script}${arg ? ` ${arg}` : ""} --codex`), timeout: event === "SessionEnd" ? 3 : event === "UserPromptSubmit" ? 25 : 10 }] },
  ];
  return { SessionStart: one("SessionStart"), UserPromptSubmit: one("UserPromptSubmit"), PreToolUse: one("PreToolUse", "guard.mjs", ""), Stop: one("Stop"), SessionEnd: one("SessionEnd") };
}

export function codexProfile(app: string): string {
  const t = (s: string) => JSON.stringify(s); // a TOML basic string
  const node = process.execPath;
  const env: Record<string, string> = { PEERLINK_AGENT: "codex", PEERLINK_CODEX_BIN: whichBin(codexBin()), CODEX_HOME: codexHome() };
  if (process.env.PEERLINK_HOME) env.PEERLINK_HOME = process.env.PEERLINK_HOME;
  const envToml = Object.entries(env).map(([k, v]) => `${k} = ${t(v)}`).join(", ");
  const sh = shq;
  // The guard protects the Codex folder by its path, so the hooks get CODEX_HOME too.
  const hookEnv = `/usr/bin/env ${process.env.PEERLINK_HOME ? `PEERLINK_HOME=${sh(process.env.PEERLINK_HOME)} ` : ""}CODEX_HOME=${sh(codexHome())} `;
  // Codex allows at most 3 seconds for SessionEnd (it warns and clamps a longer value).
  const hook = (event: string, script = "signal.mjs", arg = event) =>
    `[[hooks.${event}]]\n[[hooks.${event}.hooks]]\ntype = "command"\ncommand = ${t(`${hookEnv}${sh(hookShimPath())} ${script}${arg ? ` ${arg}` : ""} --codex`)}\ntimeout = ${event === "SessionEnd" ? 3 : event === "UserPromptSubmit" ? 25 : 10}\n`;
  return [
    `${CODEX_PROFILE_HEADER} Only sessions started with "peerlink codex" load it.`,
    "",
    "[mcp_servers.peerlink]",
    `command = ${t(node)}`,
    `args = [${t(path.join(app, "dist", "cli.js"))}, "serve"]`,
    `env = { ${envToml} }`,
    'env_vars = ["HOME", "PATH", "USER", "LANG", "TMPDIR", "PEERLINK_NO_CLIPBOARD", "PEERLINK_RELAY"]',
    'default_tools_approval_mode = "prompt"',
    "",
    ...SAFE_TOOLS.map((tool) => `[mcp_servers.peerlink.tools.${tool}]\napproval_mode = "approve"\n`),
    hook("SessionStart"),
    hook("UserPromptSubmit"),
    hook("PreToolUse", "guard.mjs", ""),
    hook("Stop"),
    hook("SessionEnd"),
    // Codex's footer shows peerlink's status bar (who can reach this session): the status_bar tool's resource.
    CODEX_TUI_TABLE,
  ].join("\n");
}

/** peerlink's [tui] table in its Codex profile. A [tui] that Codex or the user changed is kept instead. */
export const CODEX_TUI_TABLE = '[tui]\nstatus_line_provider = { server = "peerlink", tool = "status_bar" }\n';

/** Low-risk peerlink tools that sessions started with `peerlink` may use without a permission question. */
export const SAFE_TOOLS = [
  "command", "my_code", "list_contacts", "find_contact", "list_sessions", "create_invite", "accept_invite", "send_message",
  "reply", "confirm_send", "get_status", "message_status", "list_hooks", "list_requests", "read_held", "doctor", "check_github",
  // The task-watch subagent's only tool (it reads a sent task's state; a background subagent cannot ask).
  "wait_task",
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
 * One hook of the Claude Code plugin, with this Node.js (and the peerlink folder, when it is another one). macOS and
 * Linux: one shell line, never `args`. A Claude Code before 2.1.139 does not know `args`: it would start `sh` with the
 * hook's input, which holds other people's text, as the script. Windows has no sh: there Node starts directly.
 */
export function setHookCommand(h: { command: string; args?: string[] }, node: string, home?: string): void {
  if (process.platform === "win32") {
    const m = /^(?:node|sh) "([^"]+)"(?: (\w+))?/.exec(h.command);
    if (!m) return;
    const script = m[1]!.replace(/guard\.sh$/, "guard.mjs");
    // (Windows has no /usr/bin/env: for another peerlink folder the shim in it, which knows that folder, starts the script.)
    [h.command, h.args] = [node, [...(home ? [hookShimPath(), path.posix.basename(script)] : [script]), ...(m[2] ? [m[2]] : [])]];
    return;
  }
  h.command = h.command.replace(/^node /, () => `${shq(node)} `);
  if (home) h.command = `PEERLINK_HOME=${shq(home)} ${h.command}`;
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
    // A peerlink folder other than ~/.peerlink (PEERLINK_HOME at setup) is written into the plugin: no
    // launcher passes it any more, and the plugin must never fall back to another person's ~/.peerlink.
    const home = process.env.PEERLINK_HOME;
    const win = process.platform === "win32";
    await fs.writeFile(path.join(plugin, ".mcp.json"), `${JSON.stringify({ mcpServers: { peerlink: { command: node, args: [cli, "serve"], env: { PEERLINK_AGENT: "claude-code", ...(home ? { PEERLINK_HOME: home } : {}) } } } }, null, 2)}\n`);
    // Hooks and the monitor run with this Node.js, not whatever `node` a session's PATH has.
    const hooksFile = path.join(plugin, "hooks", "hooks.json");
    const hooks = JSON.parse(await fs.readFile(hooksFile, "utf8")) as { hooks: Record<string, Array<{ hooks: Array<{ command: string; args?: string[] }> }>> };
    for (const list of Object.values(hooks.hooks)) for (const m of list) for (const h of m.hooks) setHookCommand(h, node, home);
    await fs.writeFile(hooksFile, `${JSON.stringify(hooks, null, 2)}\n`);
    const manifestFile = path.join(plugin, ".claude-plugin", "plugin.json");
    const manifest = JSON.parse(await fs.readFile(manifestFile, "utf8")) as { version?: string; experimental?: { monitors?: Array<{ command: string }> } };
    manifest.version = version;
    const sh = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
    if (win) {
      // Windows has no sh: there the monitor stays the Node one, in a line that every shell reads in the same way.
      for (const m of manifest.experimental?.monitors ?? []) m.command = home ? shimCommand("monitor.mjs") : 'node "${CLAUDE_PLUGIN_ROOT}/hooks/monitor.mjs"';
    } else {
      for (const m of manifest.experimental?.monitors ?? []) m.command = m.command.replace(/^node /, `${sh(node)} `);
      if (home) for (const m of manifest.experimental?.monitors ?? []) m.command = `/usr/bin/env PEERLINK_HOME=${sh(home)} ${m.command}`;
    }
    await fs.writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    // The status line of sessions started with peerlink: the user's own status line, then who can reach
    // this session ("status-line" runs the user's own command first and adds peerlink's part).
    // A small script with Node's own modules only: Claude Code runs it on almost every update.
    // refreshInterval: Claude Code redraws the bar only on chat events; a command peerlink runs with no model
    // turn, or a notice, adds none. Every 5 s the bar shows the current state (one small script run).
    const statusLine = { type: "command", command: win ? shimCommand("status-line.mjs") : `${sh(node)} ${sh(path.join(dst, "claude-plugin", "hooks", "status-line.mjs"))}`, padding: 0, refreshInterval: 5 };
    await fs.writeFile(path.join(tmp, "claude-settings.json"), `${JSON.stringify({ permissions: { allow: allowRules() }, statusLine }, null, 2)}\n`);
  }
  // The Gemini CLI extension (this folder) runs this copy too.
  const gx = path.join(tmp, "gemini-extension.json");
  if (existsSync(gx)) {
    const g = JSON.parse(await fs.readFile(gx, "utf8")) as { mcpServers?: Record<string, { command: string; args: string[]; env?: Record<string, string> }> };
    const own = process.env.PEERLINK_HOME;
    if (g.mcpServers?.peerlink) g.mcpServers.peerlink = { ...g.mcpServers.peerlink, command: node, args: [cli, "serve"], env: { ...g.mcpServers.peerlink.env, ...(own ? { PEERLINK_HOME: own } : {}) } };
    await fs.writeFile(gx, `${JSON.stringify(g, null, 2)}\n`);
  }
  // The settings of one `peerlink opencode` or `peerlink gemini` run (the launcher calls it).
  await fs.writeFile(path.join(tmp, "agent-config.mjs"), AGENT_CONFIG_SCRIPT);
  // Swap by rename: the new copy takes its name in one step. (Deleting first left a moment, and with a slow
  // delete a long one, in which a running session found no files.)
  const old = `${dst}.old-${process.pid}`;
  await fs.rm(old, { recursive: true, force: true });
  let hadOld = false;
  try {
    await fs.rename(dst, old);
    hadOld = true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "";
    // Windows: an open session uses a file of this copy, so the folder keeps its name. The new files go over the old
    // ones; only a library that is loaded now stays (it is the same version).
    if (process.platform === "win32" && /^(EPERM|EACCES|EBUSY)$/.test(code)) {
      await copyOver(tmp, dst);
      await fs.rm(tmp, { recursive: true, force: true });
      await writeCurrent(dst);
      return dst;
    }
    if (code !== "ENOENT") throw e;
  }
  try {
    await fs.rename(tmp, dst);
  } catch (e) {
    if (hadOld) await fs.rename(old, dst).catch(() => {});
    throw e;
  }
  if (hadOld) await removeSwapped(old);
  await writeCurrent(dst);
  await removeOldVersions(version);
  return dst;
}

/**
 * Delete the copy that a setup of the same version replaced. Windows does not delete a library (.node) that an open
 * session uses, although the folder could be renamed: the new copy is in place, so setup goes on, and a later setup
 * deletes the rest (removeOldVersions).
 */
export async function removeSwapped(old: string, windows = process.platform === "win32"): Promise<void> {
  await fs.rm(old, { recursive: true, force: true }).catch((e: unknown) => {
    if (!windows) throw e;
  });
}

/** Copy a folder over another one, file by file; a library (.node) that a running program holds stays as it is. */
async function copyOver(from: string, to: string): Promise<void> {
  await fs.mkdir(to, { recursive: true });
  for (const e of await fs.readdir(from, { withFileTypes: true })) {
    const [a, b] = [path.join(from, e.name), path.join(to, e.name)];
    if (e.isDirectory()) await copyOver(a, b);
    else
      await fs.copyFile(a, b).catch((err: NodeJS.ErrnoException) => {
        if (!/\.node$/i.test(b) || !existsSync(b)) throw err;
      });
  }
}

/** The app copy a running helper uses, from its command line; "none" when it runs from somewhere else (npx, a dev build); null when unknown. */
async function appOfProcess(pid: number): Promise<string | "none" | null> {
  if (process.platform === "win32") return null;
  try {
    const stdout = processInfo(pid).args;
    if (!stdout) return null;
    const base = `${appsDir()}${path.sep}`;
    const i = stdout.indexOf(base);
    if (i < 0) return "none";
    const name = stdout.slice(i + base.length).split(/[/\\\s]/)[0];
    return name ? path.join(appsDir(), name) : null;
  } catch {
    return null;
  }
}

/**
 * The app copies that live helpers use (registry files run/h-<pid>.json of running processes). null: a live
 * helper's copy could not be found out, so no old copy may be deleted now.
 */
export async function liveAppDirs(): Promise<Set<string> | null> {
  const runDir = path.join(peerlinkHome(), "run");
  const used = new Set<string>();
  let unknown = false;
  for (const f of await fs.readdir(runDir).catch(() => [] as string[])) {
    const m = /^h-(\d+)\.json$/.exec(f);
    if (!m) continue;
    let reg: { pid?: unknown; app?: unknown } = {};
    try {
      reg = JSON.parse(await fs.readFile(path.join(runDir, f), "utf8")) as typeof reg;
    } catch {
      /* being written: the pid from the name is enough */
    }
    const pid = typeof reg.pid === "number" ? reg.pid : Number(m[1]);
    if (!pidAlive(pid)) continue;
    if (typeof reg.app === "string" && reg.app) {
      used.add(path.resolve(reg.app));
      continue;
    }
    const dir = await appOfProcess(pid);
    if (dir === null) unknown = true;
    else if (dir !== "none") used.add(dir);
  }
  return unknown ? null : used;
}

/**
 * Delete the app copies of other versions, except those that a live helper still uses (its session would
 * lose its hooks: in Claude Code every tool call is then blocked; in Codex the guard would be off). A copy
 * that is kept now is deleted by a later setup, when no session uses it any more. Temp folders of a setup
 * that still runs are kept too.
 */
export async function removeOldVersions(current: string): Promise<string[]> {
  const kept: string[] = [];
  const names = await fs.readdir(appsDir()).catch(() => [] as string[]);
  if (!names.some((d) => d !== current)) return kept;
  const live = await liveAppDirs();
  for (const d of names) {
    if (d === current) continue;
    const full = path.join(appsDir(), d);
    const temp = /\.(tmp|old)-(\d+)$/.exec(d);
    if (temp ? pidAlive(Number(temp[2])) : live === null || live.has(full)) {
      kept.push(d);
      continue;
    }
    // (Windows: a file of it can be open for a moment more. A later setup deletes it then.)
    await fs.rm(full, { recursive: true, force: true, maxRetries: 3 }).catch((e: unknown) => {
      if (process.platform !== "win32") throw e;
      kept.push(d);
    });
  }
  return kept;
}

const onPath = (dir: string): boolean => (process.env.PATH ?? "").split(path.delimiter).some((p) => p && path.resolve(p) === path.resolve(dir));

export async function writable(dir: string): Promise<boolean> {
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
  // Windows: the folder of npm's own commands, which the Node.js installer puts on PATH (Node.js itself is in a folder
  // where only an administrator writes).
  const npm = process.platform === "win32" && process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : null;
  if (npm && onPath(npm) && (await writable(npm))) return npm;
  if (onPath(nodeDir) && (await writable(nodeDir))) return nodeDir;
  return local;
}

export const launcherOnPath = (file: string): boolean => onPath(path.dirname(file));

/**
 * Does the shell that this setup runs in find `peerlink`? Windows with Git Bash: that shell itself is asked (it does not
 * start a .cmd file by its name). npx puts its own folders on PATH for this run only: they do not count.
 */
export async function shellFinds(launcher: string): Promise<boolean> {
  if (!launcherOnPath(launcher)) return false;
  const shell = process.env.SHELL ?? "";
  if (process.platform !== "win32" || !process.env.MSYSTEM || !existsSync(shell)) return true;
  const own = (process.env.PATH ?? "").split(path.delimiter).filter((d) => !/[\\/]node_modules[\\/]\.bin[\\/]?$|[\\/]_npx[\\/]/.test(d));
  return run(shell, ["-c", "command -v peerlink"], { timeout: 10_000, env: { ...process.env, PATH: own.join(path.delimiter) } }).then((r) => r.stdout.trim() !== "", () => false);
}

/**
 * Windows: a peerlink folder outside this user's own folder (PEERLINK_HOME on another disk) can be open to everybody, and
 * file modes such as 0600 do nothing there. It is given to this user, to Windows and to the administrators alone.
 */
export async function closeFolderToOthers(dir: string): Promise<boolean> {
  const own = process.env.USERPROFILE;
  if (process.platform !== "win32" || (own && path.resolve(dir).toLowerCase().startsWith(`${path.resolve(own).toLowerCase()}\\`))) return true;
  const sys = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
  try {
    const sid = /S-1-[0-9-]+/.exec((await run(path.join(sys, "whoami.exe"), ["/user", "/fo", "csv", "/nh"])).stdout)![0];
    await run(path.join(sys, "icacls.exe"), [dir, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F"], { timeout: 60_000 });
    return true;
  } catch {
    return false;
  }
}

/** Windows: put a folder on this user's PATH (new terminals find it). Variables such as %APPDATA% in it stay as they are. */
export async function addToUserPath(dir: string): Promise<boolean> {
  return userPath(dir, "$p=(@($old -split ';' | ?{$_ -and $_ -ne $d}) + $d) -join ';'");
}
/** The reverse, at uninstall. */
export async function removeFromUserPath(dir: string): Promise<boolean> {
  return userPath(dir, "$p=@($old -split ';' | ?{$_ -and $_ -ne $d}) -join ';'");
}
async function userPath(dir: string, change: string): Promise<boolean> {
  const script = `$ErrorActionPreference='Stop';$d=$env:PEERLINK_PATH_DIR;$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment');$old=[string]$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);${change};if($p -ne $old){$k.SetValue('Path',$p,[Microsoft.Win32.RegistryValueKind]::ExpandString);[Environment]::SetEnvironmentVariable('PEERLINK_PATH_DIR',$null,'User')}`;
  // (The last step tells Windows that the variables changed; without it only a new sign-in would see them.)
  return run(powershell(), ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 20_000, env: { ...process.env, PEERLINK_PATH_DIR: dir } }).then(() => true, () => false);
}
/** Windows PowerShell by its full path: never another program with that name on PATH. */
export const powershell = (): string => path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

/** Another `peerlink` that the terminal finds before this launcher (for example a global npm install), or null. */
export function otherCommandFirst(launcher: string): string | null {
  const real = (f: string): string => {
    try {
      return realpathSync(f);
    } catch {
      return path.resolve(f);
    }
  };
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    // npx and npm scripts put their own node_modules/.bin first, for this run only.
    if (!dir || /[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir)) continue;
    const f = path.join(dir, path.basename(launcher));
    if (!existsSync(f)) continue;
    return real(f) === real(launcher) ? null : f;
  }
  return null;
}

/** The fix for another `peerlink` that comes first. */
export const otherCommandFix = (file: string): string =>
  `Your terminal finds another peerlink command first: ${file}. If you installed it with npm, run: npm uninstall -g peerlink-cli. Else move or delete that file.`;

/** The peerlink folder that a launcher belongs to (another PEERLINK_HOME), or null. */
export async function launcherHome(file: string): Promise<string | null> {
  const text = await fs.readFile(file, "utf8").catch(() => "");
  const app = isOwnLauncher(text) ? /^APP='(.*)'$/m.exec(text)?.[1]?.replaceAll("'\\''", "'") : undefined;
  return app ? path.resolve(app, "..", "..") : null;
}

const CLI_COMMANDS = [
  "setup", "doctor", "codex-check", "status", "invite", "uninstall", "backup", "restore", "whoami", "stats", "version", "help", "--help", "-h", "init", "serve", "status-line",
  // The session words also work in the terminal (peerlink message sara: hi).
  "add", "accept", "message", "tell", "send", "reply", "share", "unshare", "ask", "allow", "deny", "requests", "file", "get", "read", "files", "rename", "username", "email", "yes", "no",
];

/** The agents that `peerlink <agent>` starts. */
export type LaunchAgent = "claude-code" | "codex" | "opencode" | "gemini";

/** Marks a launcher that setup wrote: setup replaces, and uninstall deletes, only a file that has it. */
export const LAUNCHER_MARKER = 'peerlink launcher (written by "peerlink setup")';

/** Is this file text peerlink's own launcher (this version's marker, or the first line of 0.2.6 and older)? */
export function isOwnLauncher(text: string): boolean {
  return (
    text.split(/\r?\n/).some((l) => l === `# ${LAUNCHER_MARKER}` || l === `REM ${LAUNCHER_MARKER}`) ||
    /^#!\/bin\/sh\n# peerlink: start [^\n]*\(installed by "peerlink setup"\)/.test(text) ||
    text.startsWith("@echo off\r\nset PEERLINK_LAUNCHER=1\r\n")
  );
}

/** A setup step that cannot go on: what is wrong, and the one fix. */
export class InstallError extends Error {
  constructor(
    message: string,
    readonly fix: string,
  ) {
    super(message);
  }
}

/** The file of the `peerlink` command. */
export async function launcherFile(): Promise<string> {
  return path.join(await launcherDir(), process.platform === "win32" ? "peerlink.cmd" : "peerlink");
}

/**
 * Setup may write the launcher only where nothing is, or where peerlink's own launcher is. A symlink is
 * never followed (after `npm i -g peerlink-cli`, `peerlink` is a link into that package, and writing
 * through it would overwrite the package's cli.js), and another program's `peerlink` is never replaced.
 */
export async function checkLauncherSlot(file: string): Promise<void> {
  const st = await fs.lstat(file).catch(() => null);
  if (!st) return;
  const fix = (to = "") =>
    /node_modules[\\/]peerlink-cli[\\/]/.test(to)
      ? "It is the peerlink command of a global npm install. Remove it with: npm uninstall -g peerlink-cli. Then run setup again: npx -y peerlink-cli setup"
      : `Move or delete ${file}, or put the peerlink command in another folder: PEERLINK_BIN_DIR=<folder> npx -y peerlink-cli setup`;
  if (st.isSymbolicLink()) {
    const to = await fs.realpath(file).catch(() => fs.readlink(file).catch(() => "another file"));
    throw new InstallError(`${file} is a link to ${to}, not peerlink's own launcher, so setup did not change it.`, fix(to));
  }
  if (!st.isFile()) throw new InstallError(`${file} is not a file, so setup cannot put the peerlink command there.`, fix());
  const text = await fs.readFile(file, "utf8").catch(() => "");
  if (!isOwnLauncher(text)) throw new InstallError(`${file} already exists and is not peerlink's own launcher, so setup did not change it.`, fix());
}

/**
 * The settings of one `peerlink opencode` run: peerlink's plugin (this app copy) and the /peerlink command.
 * OpenCode reads them from OPENCODE_CONFIG_CONTENT. The plugin then adds the peerlink helper to that run.
 * The plugin is the app folder: OpenCode finds its parts through that folder's package.json (a copy of this
 * package's), "exports"["./server"] for the server part and "exports"["./tui"] for the sidebar's task list.
 */
export function opencodeRunConfig(app: string): { plugins: string[]; commands: Record<string, { description: string; template: string }> } {
  return { plugins: [app], commands: { peerlink: { description: OPENCODE_COMMAND_DESCRIPTION, template: OPENCODE_COMMAND_TEMPLATE } } };
}

export function launcherScript(app: string): string {
  const q = shq;
  const node = q(process.execPath);
  const home = process.env.PEERLINK_HOME ? `export PEERLINK_HOME=${q(process.env.PEERLINK_HOME)}\n` : "";
  // OpenCode 2 runs one shared background server for all sessions, and that server does not take a
  // client's OPENCODE_CONFIG* variables. --standalone starts a private server for this run only, and it
  // reads OPENCODE_CONFIG_CONTENT; plugin lists from all config sources are combined, so the user's own
  // plugins and settings stay. Sources: https://opencode.ai/docs/cli/ (--standalone, the shared server),
  // https://opencode.ai/docs/plugins/ ("Plugin arrays from applicable config files are applied from lowest
  // to highest precedence instead of replacing one another"), https://opencode.ai/v1/docs/config/
  // (OPENCODE_CONFIG_CONTENT), OpenCode 2 source packages/core/src/config.ts (the "OPENCODE_CONFIG_CONTENT"
  // source, loaded above the project config) and packages/core/src/config/plugin/source.ts (an absolute
  // directory path is a plugin). A user value of OPENCODE_CONFIG_CONTENT is kept: agent-config.mjs adds
  // peerlink to it.
  const ocConfig = q(JSON.stringify(opencodeRunConfig(app)));
  const opencode = `if [ -n "\${OPENCODE_CONFIG_CONTENT:-}" ]; then OPENCODE_CONFIG_CONTENT=$(${node} "$APP/agent-config.mjs" opencode ${ocConfig}) || exit 1; else OPENCODE_CONFIG_CONTENT=${ocConfig}; fi; export OPENCODE_CONFIG_CONTENT; exec ${q(whichBin(opencodeBin()))} --standalone "$@"`;
  // Gemini CLI: setup installs the peerlink extension and turns it off for normal sessions
  // ("gemini extensions disable peerlink"). --extensions loads exactly the extensions it names, also a
  // turned-off one, so this run names peerlink plus the user's extensions that Gemini CLI would load here
  // anyway (agent-config.mjs). Sources: https://geminicli.com/docs/cli/cli-reference/ (--extensions: "List of
  // extensions to use"), https://geminicli.com/docs/extensions/reference/ (disable, enable, --scope) and
  // gemini-cli source packages/cli/src/config/extensions/extensionEnablement.ts ("If we have explicit
  // overrides, only enable those extensions").
  const gemini = `ext=$(${node} "$APP/agent-config.mjs" gemini) || ext=; [ -n "$ext" ] || ext=peerlink; exec ${q(whichBin(geminiBin()))} --extensions "$ext" "$@"`;
  // Claude Code and Codex start as usual (peerlink turns itself on per project); OpenCode and Gemini CLI, for now, here.
  const start = {
    opencode: `tty_or_stop "$@"; ${opencode}`,
    gemini: `tty_or_stop "$@"; ${gemini}`,
  };
  return `#!/bin/sh
# ${LAUNCHER_MARKER}
# peerlink: the peerlink command line (peerlink status, peerlink invite, peerlink doctor, ...).
# Claude Code and Codex start as usual: the first peerlink command in a project turns peerlink on there.
#   peerlink opencode  OpenCode          peerlink gemini    Gemini CLI   (these two, for now)
${home}
APP=${q(app)}
NODE=${node}
# An update or a version switch can remove that Node.js.
[ -x "$NODE" ] || { echo "peerlink: the Node.js that setup used is gone ($NODE). Run: npx -y peerlink-cli setup" >&2; exit 1; }
[ -f "$APP/dist/cli.js" ] || { echo "peerlink: its files are gone ($APP). Run: npx -y peerlink-cli setup" >&2; exit 1; }
# A coding session needs a terminal: another program (for example an agent's shell) gets a short answer.
tty_or_stop() {
  # Scripts may run the agent without a session screen: claude -p/--print, codex exec, gemini -p/--prompt, opencode run.
  for a in "$@"; do case "$a" in -p|--print|--prompt|exec|e|run) return 0 ;; esac; done
  if [ ! -t 0 ] || [ ! -t 1 ]; then
    echo "peerlink starts a coding session, so it needs a terminal. In a session, ask in plain words (invite, message <name>: <text>). Terminal commands: peerlink help" >&2
    exit 2
  fi
}
case "$1" in
  opencode) shift; ${start.opencode} ;;
  gemini) shift; ${start.gemini} ;;
  "") exec ${node} "$APP/dist/cli.js" help ;;
esac
exec ${node} "$APP/dist/cli.js" "$@"
`;
}

/**
 * Windows: "peerlink opencode" and "peerlink gemini" (the launcher script does it on macOS and Linux, see launcherScript
 * for the reasons of each setting). The exit code of the agent, or a sentence that says why it did not start.
 */
export async function startOnWindows(agent: "opencode" | "gemini", args: string[], app = packageRoot()): Promise<number | string> {
  const script = args.some((a) => /^(?:-p|--print|--prompt|exec|e|run)$/.test(a));
  if (!script && !(process.stdin.isTTY && process.stdout.isTTY)) return "peerlink starts a coding session, so it needs a terminal. Terminal commands: peerlink help";
  const ask = (words: string[]) => run(process.execPath, [path.join(app, "agent-config.mjs"), ...words]).then((r) => r.stdout.trim());
  const env = { ...process.env };
  let all: string[];
  if (agent === "opencode") {
    const own = JSON.stringify(opencodeRunConfig(app));
    env.OPENCODE_CONFIG_CONTENT = env.OPENCODE_CONFIG_CONTENT ? await ask(["opencode", own]) : own;
    all = ["--standalone", ...args];
  } else all = ["--extensions", (await ask(["gemini"]).catch(() => "")) || "peerlink", ...args];
  const s = startable(agent === "opencode" ? opencodeBin() : geminiBin(), all);
  return new Promise((resolve) => {
    spawn(s.file, s.args, { stdio: "inherit", env })
      .on("error", (e) => resolve(`${agent === "opencode" ? "OpenCode" : "Gemini CLI"} did not start (${e.message}).`))
      .on("close", (code) => resolve(code ?? 1));
  });
}

/**
 * Write the `peerlink` command: through a temp file and a rename (never through a symlink), and only where
 * nothing is or where peerlink's own launcher is (checkLauncherSlot).
 */
export async function installLauncher(app: string, first: LaunchAgent = "claude-code", file?: string): Promise<string> {
  const target = file ?? (await launcherFile());
  await fs.mkdir(path.dirname(target), { recursive: true });
  await checkLauncherSlot(target);
  if (process.platform === "win32") {
    // Git Bash finds only a file with exactly this name (a small sh script, as npm makes it); cmd and PowerShell use the .cmd.
    const twin = launcherTwin(target);
    if (twin) {
      await checkLauncherSlot(twin);
      await writeLauncher(twin, bashLauncher(app));
    }
    return writeLauncher(target, cmdLauncher(app, path.dirname(target)));
  }
  return writeLauncher(target, launcherScript(app));
}

/** The sh script beside peerlink.cmd, for Git Bash. */
export const launcherTwin = (file: string): string | null => (/\.cmd$/i.test(file) ? file.slice(0, -4) : null);

/**
 * A path inside a .cmd file: cmd reads the file in an old code page, so a user name such as "José" stays in its variable.
 * Another path with such a letter is written from the folder of the .cmd file (`from`), which cmd knows as %~dp0.
 */
export function cmdPath(file: string, env: NodeJS.ProcessEnv = process.env, from?: string): string {
  for (const v of ["LOCALAPPDATA", "APPDATA", "USERPROFILE", "ProgramFiles"]) {
    const dir = env[v];
    if (dir && file.toLowerCase().startsWith(`${dir.toLowerCase()}\\`)) return `%${v}%${file.slice(dir.length).replaceAll("%", "%%")}`;
  }
  if (from && /[^\x20-\x7e]/.test(file)) {
    const near = path.win32.relative(from, file);
    if (!path.win32.isAbsolute(near) && /^[\x20-\x7e]+$/.test(near)) return `%~dp0${near.replaceAll("%", "%%")}`;
  }
  return file.replaceAll("%", "%%");
}

/**
 * peerlink.cmd. cmd reads such a file line by line while it runs, and "peerlink uninstall" deletes it: "goto" to a label
 * that is not there ends the reading first (npm's own .cmd files do the same), and the exit code is the program's.
 */
export function cmdLauncher(app: string, dir?: string): string {
  const at = (file: string): string => `"${cmdPath(file, process.env, dir)}"`;
  // Another peerlink folder: the shim in it sets PEERLINK_HOME for this one program.
  const start = `${at(process.execPath)} ${process.env.PEERLINK_HOME ? `${at(path.win32.join(process.env.PEERLINK_HOME, "bin", "peerlink-hook.mjs"))} --cli` : at(path.win32.join(app, "dist", "cli.js"))}`;
  return `@echo off\r\nREM ${LAUNCHER_MARKER}\r\nif "%~1"=="" (${start} help & exit /b)\r\ngoto #_peerlink_# 2>NUL || ${start} %*\r\n`;
}

export function bashLauncher(app: string): string {
  const p = (f: string): string => shq(f.replaceAll("\\", "/"));
  // MSYS_NO_PATHCONV: Git Bash would change a text such as "/help" into a Windows path.
  return `#!/bin/sh
# ${LAUNCHER_MARKER}
${process.env.PEERLINK_HOME ? `export PEERLINK_HOME=${shq(process.env.PEERLINK_HOME)}\n` : ""}export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
[ $# -gt 0 ] || set -- help
exec ${p(process.execPath)} ${p(path.win32.join(app, "dist", "cli.js"))} "$@"
`;
}

async function writeLauncher(target: string, text: string): Promise<string> {
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    await fs.rm(tmp, { force: true });
    await fs.writeFile(tmp, text, { mode: 0o755, flag: "wx" });
    await fs.chmod(tmp, 0o755);
    // rename replaces the name itself: it never writes into the file a link points to.
    await fs.rename(tmp, target);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  return target;
}

/** Delete the launcher only when it is peerlink's own (a regular file with the marker). */
export async function removeLauncher(file: string): Promise<"removed" | "absent" | "foreign"> {
  const st = await fs.lstat(file).catch(() => null);
  if (!st) return "absent";
  if (!st.isFile() || !isOwnLauncher(await fs.readFile(file, "utf8").catch(() => ""))) return "foreign";
  const twin = launcherTwin(file);
  if (twin && process.platform === "win32") await removeLauncher(twin);
  await fs.rm(file, { force: true });
  return "removed";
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
    // Exactly peerlink@peerlink (0.1.0), never peerlink@peerlink-local (this version's plugin).
    if (/peerlink@peerlink(?![\w.-])/.test(stdout)) {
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

// ------------------------------------------------------------------ OpenCode and Gemini CLI

/** OpenCode's global config folder ($XDG_CONFIG_HOME/opencode or ~/.config/opencode). */
export const opencodeConfigDir = (): string => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode");

/** peerlink 0.2.6 and older wrote a /peerlink command file here (every OpenCode session saw it). */
export const opencodeCommandPath = (): string => path.join(opencodeConfigDir(), "commands", "peerlink.md");

const OPENCODE_COMMAND_DESCRIPTION = "peerlink (typed form). You can also just write in plain words: invite, message sara: hi, peerlink status";
const OPENCODE_COMMAND_TEMPLATE = `Call the peerlink command tool with args set to exactly: $ARGUMENTS
Show its "say" text to the user exactly as it is. If it returns "ask", ask the user that question. If it returns "choose", show its question and options to the user, let the user pick one, then call the command tool again with args set to the "then" text of the chosen option. If it returns status "needs_confirmation", show its "say" text, and call confirm_send only after the user says yes.`;

/** The /peerlink command as a markdown command file (the form 0.2.6 and older wrote). */
export const OPENCODE_COMMAND = `---
description: "${OPENCODE_COMMAND_DESCRIPTION}"
---
${OPENCODE_COMMAND_TEMPLATE}
`;

/** Is this an OpenCode command file that peerlink wrote (any version)? */
export const isOwnOpencodeCommand = (text: string): boolean =>
  text.startsWith('---\ndescription: "peerlink') && text.includes("Call the peerlink command tool with args set to exactly: $ARGUMENTS");

/**
 * Does OpenCode's global config list the peerlink-cli plugin (`opencode plugin add`, peerlink 0.2.6 and
 * older)? Only read: the entry is removed with OpenCode's own command.
 */
export async function opencodeGlobalPlugin(): Promise<boolean> {
  for (const name of ["opencode.jsonc", "opencode.json", "config.json"]) {
    const text = await fs.readFile(path.join(opencodeConfigDir(), name), "utf8").catch(() => "");
    if (/["']plugins?["']\s*:\s*\[[^\]]*["']peerlink-cli(@[^"']*)?["']/.test(text)) return true;
  }
  return false;
}

/** Gemini CLI's extensions folder (~/.gemini/extensions; GEMINI_CLI_HOME replaces the home folder). */
export const geminiExtensionsDir = (): string => path.join(process.env.GEMINI_CLI_HOME || os.homedir(), ".gemini", "extensions");

/** Is the peerlink extension installed in Gemini CLI? (Only read: it is removed with Gemini CLI's own command.) */
export async function geminiExtensionInstalled(name = "peerlink"): Promise<boolean> {
  try {
    const m = JSON.parse(await fs.readFile(path.join(geminiExtensionsDir(), name, "gemini-extension.json"), "utf8")) as { name?: unknown };
    return m.name === name;
  } catch {
    return false;
  }
}

/**
 * <app>/agent-config.mjs: the settings of one `peerlink opencode` or `peerlink gemini` run. Plain
 * JavaScript with no imports from peerlink, so the launcher can run it with one short Node.js start.
 *   node agent-config.mjs opencode '<peerlink json>'   prints OPENCODE_CONFIG_CONTENT: the user's value with
 *                                                      peerlink's plugin and /peerlink command added
 *   node agent-config.mjs gemini                       prints the --extensions list: peerlink, plus each
 *                                                      extension Gemini CLI would load in this folder
 */
export const AGENT_CONFIG_SCRIPT = `// peerlink: the settings of one "peerlink opencode" or "peerlink gemini" run (written by "peerlink setup").
import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** JSON, or JSONC (comments, trailing commas). null when it is neither. */
function parseLoose(text) {
  try {
    return JSON.parse(text);
  } catch {}
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inString) {
      out += c;
      if (c === "\\\\") {
        out += n ?? "";
        i++;
      } else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\\n") i++;
      out += "\\n";
    } else if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\\s/.test(text[j])) j++;
      if (text[j] !== "}" && text[j] !== "]") out += c;
    } else out += c;
  }
  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}

/** Gemini CLI's rule check (extensionEnablement.ts): the last rule that matches the folder wins. */
function enabledHere(overrides, cwd) {
  let on = true;
  for (const rule of overrides) {
    if (typeof rule !== "string") continue;
    const off = rule.startsWith("!");
    let base = off ? rule.slice(1) : rule;
    const sub = base.endsWith("*");
    if (sub) base = base.slice(0, -1);
    const glob = base + (sub ? "*" : "");
    const re = new RegExp("^" + glob.split("*").map((s) => s.replace(/[.+?^\${}()|[\\]\\\\]/g, "\\\\$&")).join(".*") + "$");
    if (re.test(cwd)) on = !off;
  }
  return on;
}

const [mode, own] = process.argv.slice(2);
if (mode === "opencode") {
  const mine = JSON.parse(own);
  const user = parseLoose(process.env.OPENCODE_CONFIG_CONTENT ?? "");
  if (!user || typeof user !== "object" || Array.isArray(user)) {
    process.stderr.write("peerlink: OPENCODE_CONFIG_CONTENT is set, but it is not a JSON object, so peerlink cannot add itself to OpenCode. Fix or unset OPENCODE_CONFIG_CONTENT, then run: peerlink opencode\\n");
    process.exit(1);
  }
  const plugins = Array.isArray(user.plugins) ? user.plugins : [];
  user.plugins = [...plugins.filter((p) => !mine.plugins.includes(p)), ...mine.plugins];
  // The user's own /peerlink command (if any) stays.
  user.commands = { ...mine.commands, ...(user.commands && typeof user.commands === "object" ? user.commands : {}) };
  process.stdout.write(JSON.stringify(user));
} else if (mode === "gemini") {
  const names = ["peerlink"];
  const dir = path.join(process.env.GEMINI_CLI_HOME || os.homedir(), ".gemini", "extensions");
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {}
  try {
    let rules = {};
    try {
      rules = JSON.parse(readFileSync(path.join(dir, "extension-enablement.json"), "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    let cwd = process.cwd().replace(/\\\\/g, "/");
    if (!cwd.startsWith("/")) cwd = "/" + cwd;
    if (!cwd.endsWith("/")) cwd += "/";
    for (const d of entries) {
      if (!d.isDirectory() && !d.isSymbolicLink()) continue;
      let name;
      try {
        name = JSON.parse(readFileSync(path.join(dir, d.name, "gemini-extension.json"), "utf8")).name;
      } catch {
        continue;
      }
      if (typeof name !== "string" || !name || name.toLowerCase() === "peerlink" || /[,\\s]/.test(name)) continue;
      const overrides = rules && typeof rules === "object" && Array.isArray(rules[name]?.overrides) ? rules[name].overrides : [];
      if (enabledHere(overrides, cwd)) names.push(name);
    }
  } catch {
    process.stderr.write("peerlink: your other Gemini CLI extensions are off in this session (peerlink could not read their settings).\\n");
    process.stdout.write("peerlink");
    process.exit(0);
  }
  process.stdout.write([...new Set(names)].join(","));
} else {
  process.stderr.write("peerlink: agent-config.mjs needs opencode or gemini\\n");
  process.exit(2);
}
`;
