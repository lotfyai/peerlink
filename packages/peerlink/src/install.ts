// Where peerlink lives on this computer, and how it gets in and out of the coding agents.
//
// `setup` copies this package to ~/.peerlink/app/<version>/ and runs everything from there (no npx at
// each session start). For Claude Code it does NOT install a plugin into Claude Code's settings: the
// `peerlink` command starts `claude --plugin-dir <app>/claude-plugin --settings <app>/claude-settings.json`,
// so only sessions started with `peerlink` load it. Other sessions get no helper, no hooks and no
// connection. OpenCode: setup puts peerlink's plugin in OpenCode's own plugins folder (connectOpenCode in setup.ts), and it
// sleeps in each project folder until the person types a peerlink command there (opencode-plugin.ts). (Antigravity CLI:
// antigravity-plugin.ts.) `uninstall` removes every file, the keychain item and the identity at the server.
import { LAUNCHER_MARKER, processInfo, terminalRootChanged } from "../../../plugin/hooks/lib.mjs";
import { existsSync, promises as fs, readFileSync, realpathSync } from "node:fs";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureHome, peerlinkHome, pidAlive, withLock, writeFileAtomic } from "./fsutil.ts";
import { USER_SHIM_JS, USER_SHIM_SH } from "./codex-sleeper.ts";
import { programVersion, runProgram as run, whichBin } from "./program.ts";
import { SETUP_LINE, downloadUrl } from "./version.ts";

export { pidAlive, whichBin };


export interface AgentInfo {
  id: "claude-code" | "opencode" | "codex" | "antigravity";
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
  codex: "a new message wakes your session",
  antigravity: "a new message wakes your session",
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
export const codexBin = () => bin("PEERLINK_CODEX_BIN", "codex");
/** Antigravity's installer adds its folder to PATH only for new terminals: look there too. */
export const agyBin = (): string => {
  const name = bin("PEERLINK_AGY_BIN", "agy");
  if (name !== "agy" || path.isAbsolute(whichBin(name))) return name;
  const own = process.platform === "win32" ? path.join(process.env.LOCALAPPDATA ?? "", "agy", "bin", "agy.exe") : path.join(os.homedir(), ".local", "bin", "agy");
  return existsSync(own) ? own : name;
};

/** Which coding agents are installed (in parallel). */
export async function detectAgents(): Promise<AgentInfo[]> {
  const [c, o, x, a] = await Promise.all([programVersion(claudeBin()), programVersion(opencodeBin()), programVersion(codexBin()), programVersion(agyBin())]);
  return [
    { id: "claude-code", name: "Claude Code", version: c, supported: true, works: AGENT_LINES["claude-code"] },
    { id: "opencode", name: "OpenCode", version: o, supported: true, works: AGENT_LINES.opencode },
    { id: "codex", name: "Codex", version: x, supported: true, works: AGENT_LINES.codex },
    { id: "antigravity", name: "Antigravity CLI", version: a, supported: true, works: AGENT_LINES.antigravity },
  ];
}

/** The npm package folder (dist/, claude-plugin/). */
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
  /**
   * The second, short name of the command, `peer`, that setup wrote beside `launcher`. null: setup did not add it,
   * because another program named peer is on this computer. Texts for a terminal say "peer <word>" only when it is set.
   */
  peer?: string | null;
  /** Every agent any setup connected (a union over all setups). */
  agents: string[];
  /** peerlink 0.2.6 and older: OpenCode's /peerlink command file (setup no longer writes it). */
  opencode_command?: string | null;
  /** peerlink 0.2.6 and older: a global OpenCode plugin (peerlink-cli), loaded in every OpenCode session. */
  opencode_plugin?: boolean;
  /** peerlink's plugin folder in OpenCode's plugins folder (<OpenCode config>/plugins/peerlink), which setup wrote. */
  opencode_dir?: string | null;
  /** Folders that setup created for it (OpenCode's config folder, its plugins folder): uninstall removes them when empty. */
  opencode_made?: string[];
  /** The Codex profile file that setup wrote. */
  codex_profile?: string | null;
  /** peerlink 0.3.0 test versions and older: the Gemini CLI extension that setup installed (removed now). */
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
    // (The name of the program in a terminal is in this record: lib.mjs terminalRoot.)
    terminalRootChanged();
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
  # (Behind the keeper, which starts the helper again when it ends: src/keeper-sh.ts.)
  [ -f "$app/dist/keeper.sh" ] && exec /bin/sh "$app/dist/keeper.sh" "$node" "$app/dist/cli.js" "$@"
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
      [ -e "$t" ] && printf '%s\\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"peerlink guard: a turn may handle a message from another person, and the guard cannot start, so this tool call is blocked. The user can repair peerlink in a terminal: ${SETUP_LINE}"}}'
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
  // The guard fails closed: an exit other than 0 and 2 becomes exit 2 with the reason (Codex and Claude Code block then).
  if (args[0] === "guard.mjs") process.on("exit", (c) => { if (c !== 0 && c !== 2) { process.stderr.write(${JSON.stringify(GUARD_FAILED)}); process.exitCode = 2; } });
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
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "peerlink guard: a turn may handle a message from another person, and the guard cannot start, so this tool call is blocked. The user can repair peerlink in a terminal: ${SETUP_LINE}" } }));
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
/** Why a guard that could not run refuses the tool call (stderr of exit 2: Claude Code and Codex show it). */
export const GUARD_FAILED = `peerlink guard could not run, so this tool call is blocked. To repair peerlink, run in a terminal: ${SETUP_LINE}`;
/**
 * Windows: Node starts the guard through this, with no shell: any failure (a missing or broken file, an exit other than 0
 * and 2, an error that nothing caught) ends as exit 2 with the reason on stderr, which blocks the tool call.
 */
export const GUARD_START = `process.on("exit",(c)=>{if(c!==0&&c!==2){process.stderr.write(${JSON.stringify(GUARD_FAILED)});process.exitCode=2}});const[f,...a]=process.argv.slice(1);process.argv=[process.argv[0],f,...a];import(require("node:url").pathToFileURL(f).href).catch(()=>{process.stderr.write(${JSON.stringify(GUARD_FAILED)});process.exit(2)})`;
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

/** The first line of the Codex profile: uninstall deletes the profile only when it starts with it. */
export const CODEX_PROFILE_HEADER = '# peerlink for Codex (written by "peerlink setup").';

/** Low-risk peerlink tools that sessions started with `peerlink` may use without a permission question. */
export const SAFE_TOOLS = [
  "command", "my_code", "list_contacts", "find_contact", "list_sessions", "create_invite", "accept_invite", "send_message",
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
 * One hook of the Claude Code plugin, with this Node.js (and the peerlink folder, when it is another one). macOS and
 * Linux: one shell line, never `args`. A Claude Code before 2.1.139 does not know `args`: it would start `sh` with the
 * hook's input, which holds other people's text, as the script. Windows has no sh: there Node starts directly.
 */
export function setHookCommand(h: { command: string; args?: string[] }, node: string, home?: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") {
    const m = /^(?:node|sh) "([^"]+)"(?: (\w+))?/.exec(h.command);
    if (!m) return;
    const script = m[1]!.replace(/guard\.sh$/, "guard.mjs");
    // (Windows has no /usr/bin/env: for another peerlink folder the shim in it, which knows that folder, starts the script.)
    const run = [...(home ? [hookShimPath(), path.posix.basename(script)] : [script]), ...(m[2] ? [m[2]] : [])];
    // The guard fails closed: a missing or broken file, or any exit other than 0 and 2, becomes exit 2 (a block). No shell
    // there for "|| exit 2" (Git Bash or PowerShell); onFailure "block" is the second net, also when Node cannot start.
    [h.command, h.args] = [node, /guard\.mjs$/.test(script) ? ["-e", GUARD_START, "--", ...run] : run];
    return;
  }
  h.command = h.command.replace(/^node /, () => `${shq(node)} `);
  if (home) h.command = `PEERLINK_HOME=${shq(home)} ${h.command}`;
}

/**
 * Copy this package into ~/.peerlink/app/<version>/ and write the files that need absolute paths:
 * the Claude Code plugin's MCP server, hooks and monitor (this Node.js), and the session settings.
 */
export async function installApp(version: string, phase: (what: string) => void = () => {}): Promise<string> {
  // Each part says its name on the screen and writes its time to setup-times.log: a slow part on one computer
  // (Windows took minutes for the owner) is then named, not guessed.
  const t0 = Date.now();
  let last = t0;
  let name = "start";
  const times: string[] = [];
  const at = (next: string): void => {
    const now = Date.now();
    times.push(`${name} ${now - last} ms`);
    [name, last] = [next, now];
    phase(next);
  };
  const log = (): Promise<void> => fs.appendFile(path.join(peerlinkHome(), "setup-times.log"), `${new Date().toISOString()} ${process.platform} ${version}: ${[...times, `${name} ${Date.now() - last} ms`].join(", ")}; all ${Date.now() - t0} ms\n`).catch(() => {});
  await ensureHome();
  at("copying files");
  const src = packageRoot();
  const dst = appDir(version);
  const tmp = `${dst}.tmp-${process.pid}`;
  await fs.rm(tmp, { recursive: true, force: true });
  await fs.mkdir(tmp, { recursive: true });
  // plugin-anywhere: [commands anywhere] the prompt filter, so `peerlink setup` run from this copy can install it.
  for (const p of ["dist", "claude-plugin", "plugin-anywhere", "package.json", "LICENSE"]) {
    if (existsSync(path.join(src, p))) await fs.cp(path.join(src, p), path.join(tmp, p), { recursive: true, dereference: true });
  }
  at("copying the key library");
  await copyDependency("@napi-rs/keyring", src, path.join(tmp, "node_modules"));
  at("writing settings");
  const node = process.execPath;
  const cli = path.join(dst, "dist", "cli.js");
  const plugin = path.join(tmp, "claude-plugin");
  if (existsSync(plugin)) {
    // A peerlink folder other than ~/.peerlink (PEERLINK_HOME at setup) is written into the plugin: no
    // launcher passes it any more, and the plugin must never fall back to another person's ~/.peerlink.
    const home = process.env.PEERLINK_HOME;
    const win = process.platform === "win32";
    await fs.writeFile(path.join(plugin, ".mcp.json"), `${JSON.stringify({ mcpServers: { peerlink: { ...(win ? { command: node, args: [cli, "serve"] } : { command: "/bin/sh", args: [path.join(dst, "dist", "keeper.sh"), node, cli] }), env: { PEERLINK_AGENT: "claude-code", ...(home ? { PEERLINK_HOME: home } : {}) } } } }, null, 2)}\n`);
    // (guard.sh and monitor.sh read which Node.js to use from this file: the command above is the keeper's shell.)
    await fs.writeFile(path.join(plugin, "node"), `${node}\n`);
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
  // Swap by rename: the new copy takes its name in one step. (Deleting first left a moment, and with a slow
  // delete a long one, in which a running session found no files.)
  at("putting the new copy in place");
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
      at("copying over the open copy");
      await copyOver(tmp, dst);
      await fs.rm(tmp, { recursive: true, force: true });
      await writeCurrent(dst);
      await log();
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
  at("removing older copies");
  await removeOldVersions(version);
  await log();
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
    // (agysleep-: a sleeping server in an Antigravity window loads the rest of its copy when it wakes.)
    const m = /^(?:h|agysleep)-(\d+)\.json$/.exec(f);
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
  // Setup never waits for the deletion: each old copy is first renamed (one quick step), and a small program of its own
  // deletes the renamed folders after setup ended. (On the owner's Windows the deletion alone took 213 seconds: the
  // system's virus scan looks at each file that goes.)
  const trash: string[] = [];
  for (const d of names) {
    if (d === current) continue;
    const full = path.join(appsDir(), d);
    // (A folder that an earlier setup renamed and could not delete yet.)
    if (/^\.trash-/.test(d)) {
      trash.push(full);
      continue;
    }
    const temp = /\.(tmp|old)-(\d+)$/.exec(d);
    if (temp ? pidAlive(Number(temp[2])) : live === null || live.has(full)) {
      kept.push(d);
      continue;
    }
    const gone = path.join(appsDir(), `.trash-${d}-${process.pid}-${Date.now().toString(36)}`);
    try {
      await fs.rename(full, gone);
      trash.push(gone);
    } catch (e) {
      // (Windows: a file of it is open. A later setup deletes it then.)
      if (process.platform !== "win32") throw e;
      kept.push(d);
    }
  }
  if (trash.length) deleteLater(trash);
  return kept;
}

/** Delete folders in a small program of their own that goes on after setup ended (nothing waits for it). */
function deleteLater(dirs: string[]): void {
  const script = `const fs=require("node:fs");for(const d of JSON.parse(process.argv[1])){try{fs.rmSync(d,{recursive:true,force:true,maxRetries:3})}catch{}}`;
  try {
    const child = spawn(process.execPath, ["-e", script, JSON.stringify(dirs)], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
  } catch {
    /* a later setup tries again: the renamed folders stay until then */
  }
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
  // A folder where a global npm install of peerlink has the name already is not one: setup never writes over npm's file.
  const free = async (dir: string): Promise<boolean> => !(await npmLinkAt(path.join(dir, process.platform === "win32" ? "peerlink.cmd" : "peerlink")));
  if (onPath(local) && (await free(local))) return local;
  const nodeDir = path.dirname(process.execPath);
  // Windows: the folder of npm's own commands, which the Node.js installer puts on PATH (Node.js itself is in a folder
  // where only an administrator writes).
  const npm = process.platform === "win32" && process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : null;
  if (npm && onPath(npm) && (await writable(npm)) && (await free(npm))) return npm;
  if (onPath(nodeDir) && (await writable(nodeDir)) && (await free(nodeDir))) return nodeDir;
  return local;
}

/** Is this file the command of a global npm install of peerlink: a link into node_modules/peerlink-cli, or npm's small script? */
export async function npmLinkAt(file: string): Promise<boolean> {
  if (!(await fs.lstat(file).catch(() => null))) return false;
  if (/[\\/]node_modules[\\/]peerlink-cli[\\/]/.test(await fs.realpath(file).catch(() => file))) return true;
  const fh = await fs.open(file, "r").catch(() => null);
  if (!fh) return false;
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(4096), 0, 4096, 0);
    const head = buffer.subarray(0, bytesRead).toString("utf8");
    return !isOwnLauncher(head) && /node_modules[\\/]peerlink-cli[\\/]/.test(head);
  } catch {
    return false;
  } finally {
    await fh.close();
  }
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

/** The peerlink folder that a launcher belongs to (another PEERLINK_HOME), or null. */
export async function launcherHome(file: string): Promise<string | null> {
  const text = await fs.readFile(file, "utf8").catch(() => "");
  const app = isOwnLauncher(text) ? /^APP='(.*)'$/m.exec(text)?.[1]?.replaceAll("'\\''", "'") : undefined;
  return app ? path.resolve(app, "..", "..") : null;
}

const CLI_COMMANDS = [
  "setup", "doctor", "codex-check", "status", "invite", "uninstall", "backup", "restore", "whoami", "stats", "version", "help", "--help", "-h", "init", "serve", "status-line",
  // The session words also work in the terminal (peerlink message sara: hi).
  "add", "accept", "message", "tell", "send", "reply", "share", "unshare", "ask", "allow", "deny", "requests", "file", "get", "read", "save", "files", "rename", "username", "email", "yes", "no",
];

/** The agents that `peerlink <agent>` starts. */
export type LaunchAgent = "claude-code" | "codex" | "opencode";

/** Marks a launcher that setup wrote: setup replaces, and uninstall deletes, only a file that has it. */
export { LAUNCHER_MARKER };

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
      ? `It is the peerlink command of a global npm install. Remove it with: npm uninstall -g peerlink-cli. Then run setup again: ${SETUP_LINE}`
      : `Move or delete ${file}, or put the peerlink command in another folder: PEERLINK_BIN_DIR=<folder> ${SETUP_LINE}`;
  if (st.isSymbolicLink()) {
    const to = await fs.realpath(file).catch(() => fs.readlink(file).catch(() => "another file"));
    throw new InstallError(`${file} is a link to ${to}, not peerlink's own launcher, so setup did not change it.`, fix(to));
  }
  if (!st.isFile()) throw new InstallError(`${file} is not a file, so setup cannot put the peerlink command there.`, fix());
  const text = await fs.readFile(file, "utf8").catch(() => "");
  if (!isOwnLauncher(text)) throw new InstallError(`${file} already exists and is not peerlink's own launcher, so setup did not change it.`, fix());
}

export function launcherScript(app: string): string {
  const q = shq;
  const node = q(process.execPath);
  const home = process.env.PEERLINK_HOME ? `export PEERLINK_HOME=${q(process.env.PEERLINK_HOME)}\n` : "";
  return `#!/bin/sh
# ${LAUNCHER_MARKER}
# peerlink: the peerlink command line (peerlink status, peerlink invite, peerlink doctor, ...).
# Claude Code, Codex, Antigravity CLI and OpenCode start as usual: the first peerlink command in a session turns peerlink on.
${home}
APP=${q(app)}
NODE=${node}
# setup and update never run this copy's own setup: dist/cli.js starts the newest peerlink. With this copy gone, this
# version's own file on the website does it.
case "$1" in
  setup|update) if { [ ! -x "$NODE" ] || [ ! -f "$APP/dist/cli.js" ]; } && command -v npx >/dev/null 2>&1; then shift; exec npx -y ${downloadUrl()} setup "$@"; fi ;;
esac
# An update or a version switch can remove that Node.js.
[ -x "$NODE" ] || { echo "peerlink: the Node.js that setup used is gone ($NODE). Run: ${SETUP_LINE}" >&2; exit 1; }
[ -f "$APP/dist/cli.js" ] || { echo "peerlink: its files are gone ($APP). Run: ${SETUP_LINE}" >&2; exit 1; }
case "$1" in
  "") exec ${node} "$APP/dist/cli.js" help ;;
esac
exec ${node} "$APP/dist/cli.js" "$@"
`;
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

/** The file of the second name of the command, `peer`, beside the file of `peerlink` (Windows: peer.cmd). */
export const peerFile = (launcher: string): string => path.join(path.dirname(launcher), /\.cmd$/i.test(launcher) ? "peer.cmd" : "peer");

/** The names that a terminal runs for the word `peer`. Windows: also the forms that npm and other installers make. */
const peerNames = (): string[] => (process.platform === "win32" ? ["peer", "peer.cmd", "peer.exe", "peer.bat", "peer.com", "peer.ps1"] : ["peer"]);

/**
 * Is this file peerlink's own program: a launcher with peerlink's marker, or the link (Windows: the small script) that
 * npm makes for the package peerlink-cli? Only the start of the file is read: another program can be a large binary.
 */
export async function ownProgram(file: string): Promise<boolean> {
  const real = await fs.realpath(file).catch(() => file);
  if (/[\\/]node_modules[\\/]peerlink-cli[\\/]/.test(real)) return true;
  const fh = await fs.open(file, "r").catch(() => null);
  if (!fh) return false;
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(4096), 0, 4096, 0);
    const head = buffer.subarray(0, bytesRead).toString("utf8");
    return isOwnLauncher(head) || /node_modules[\\/]peerlink-cli[\\/]/.test(head);
  } catch {
    return false;
  } finally {
    await fh.close();
  }
}

/**
 * Another program named `peer` on this computer (other tools have that name, for example Hyperledger Fabric): anything
 * with that name in the folder of the launcher, and a program with that name in any folder of PATH. Its file, or null.
 * peerlink's own launcher, and the link of a global npm install of peerlink, are not "another program". The folders that
 * npx puts on PATH for one run do not count (the package's own `peer` is there).
 */
export async function foreignPeer(launcher: string): Promise<string | null> {
  const slot = path.dirname(launcher);
  for (const name of peerNames()) {
    const f = path.join(slot, name);
    // (Also a folder, or a link to nothing: setup never writes over it.)
    if ((await fs.lstat(f).catch(() => null)) && !(await ownProgram(f))) return f;
  }
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir) || path.resolve(dir) === path.resolve(slot) || /[\\/]node_modules[\\/]\.bin[\\/]?$|[\\/]_npx[\\/]/.test(dir)) continue;
    for (const name of peerNames()) {
      const f = path.join(dir, name);
      const st = await fs.stat(f).catch(() => null);
      if (!st?.isFile()) continue;
      // (macOS and Linux: a file that cannot run is no program.)
      if (process.platform !== "win32" && !(await fs.access(f, fs.constants.X_OK).then(() => true, () => false))) continue;
      if (!(await ownProgram(f))) return f;
    }
  }
  return null;
}

/** The one line that setup says when it did not add the short name. */
export const PEER_TAKEN = "Another program named peer is on this computer, so only peerlink was added.";

/**
 * The second name of the command: `peer`, the same launcher beside `peerlink` (Windows: peer.cmd, and the sh script for
 * Git Bash). Never over another program: with a `peer` that is not peerlink's own, in that folder or anywhere on PATH,
 * nothing is written, and a `peer` of an earlier setup is taken away (it would stand in front of the other program, or
 * behind it). `file`: the launcher that is there now, or null; `other`: the other program.
 */
export async function installPeer(app: string, launcher: string): Promise<{ file: string | null; other: string | null }> {
  const target = peerFile(launcher);
  const other = await foreignPeer(launcher);
  if (other) {
    if (path.resolve(other) !== path.resolve(target)) await removeLauncher(target);
    return { file: null, other };
  }
  // (An older setup's link of npm in this place is not a file that setup may replace: checkLauncherSlot says no.)
  try {
    await checkLauncherSlot(target);
    const twin = process.platform === "win32" ? launcherTwin(target) : null;
    if (twin) {
      await checkLauncherSlot(twin);
      await writeLauncher(twin, bashLauncher(app));
    }
    await writeLauncher(target, process.platform === "win32" ? cmdLauncher(app, path.dirname(target)) : launcherScript(app));
    terminalRootChanged();
    return { file: target, other: null };
  } catch {
    // The long name works; the short one is not there.
    return { file: null, other: null };
  }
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

/** What is at the place of a launcher: nothing, peerlink's own launcher (a regular file with the marker), or something else. */
export async function removeable(file: string): Promise<"absent" | "own" | "foreign"> {
  const st = await fs.lstat(file).catch(() => null);
  if (!st) return "absent";
  return st.isFile() && isOwnLauncher(await fs.readFile(file, "utf8").catch(() => "")) ? "own" : "foreign";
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

// ------------------------------------------------------------------ OpenCode

/**
 * OpenCode's global config folder: OPENCODE_CONFIG_DIR, else $XDG_CONFIG_HOME/opencode, else ~/.config/opencode (the same
 * rule as OpenCode 2's own, packages/util/src/global.ts). Its plugins folder is loaded in every OpenCode session.
 */
export const opencodeConfigDir = (): string => process.env.OPENCODE_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode");

/** peerlink's folder in OpenCode's plugins folder: OpenCode loads its server.js in its server, and its tui.js in each window. */
export const opencodePluginDir = (): string => path.join(opencodeConfigDir(), "plugins", "peerlink");

/** The first line of each file that setup writes in that folder: setup replaces, and uninstall deletes, only such files. */
export const OPENCODE_PART_MARKER = "// peerlink: written by \"peerlink setup\"; \"peerlink uninstall\" deletes this folder.";

/** Is this text a file of peerlink's OpenCode plugin folder (any version)? */
export const isOwnOpencodePart = (text: string): boolean => text.startsWith(`${OPENCODE_PART_MARKER}\n`);

const jsString = (v: string): string => JSON.stringify(v);

/**
 * server.js: OpenCode's server loads it, in every project folder. It only hands over to this app copy's plugin, which sleeps
 * there until the person types a peerlink command (opencode-plugin.ts plainPlugin). `home`: the peerlink folder of this setup.
 */
export function opencodeServerPart(app: string, home: string): string {
  const plugin = pathToFileURL(path.join(app, "dist", "opencode-plugin.js")).href;
  return `${OPENCODE_PART_MARKER}
// OpenCode loads it in every session. peerlink sleeps in each project folder until you type a peerlink command there
// (/peer status, or peerlink status): until then it starts nothing, opens no connection, and nobody can reach the folder.
import { plainPlugin } from ${jsString(plugin)};

export default plainPlugin({ home: ${jsString(home)} });
`;
}

/**
 * tui.js: each OpenCode window loads it. It writes one small file while the window is open (its process id and folder), so
 * that the plugin in OpenCode's server knows that a person can see this folder: peerlink never sends a prompt into a
 * folder that no window shows (OpenCode's shared server keeps a folder for up to an hour after its window closed).
 * It also offers a question of peerlink as a list for the arrow keys (PEERLINK_LISTS).
 */
export function opencodeTuiPart(home: string): string {
  return `${OPENCODE_PART_MARKER}
// An OpenCode window is open in this folder, while this process runs. (No connection.) It also shows peerlink's notices
// for this folder as toasts: only the person sees them, never the model. A question of peerlink that the person asked for
// here opens as a list for the arrow keys.
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const RUN = ${jsString(path.join(home, "run"))};
${PEERLINK_NOTICES}
${PEERLINK_LISTS}

export default {
  id: "peerlink",
  setup(ctx) {
    const file = path.join(RUN, \`ocw-\${process.pid}.json\`);
    const dir = typeof ctx?.location?.directory === "string" ? ctx.location.directory : process.cwd();
    try {
      mkdirSync(RUN, { recursive: true, mode: 0o700 });
      const tmp = \`\${file}.\${Date.now()}.tmp\`;
      writeFileSync(tmp, JSON.stringify({ pid: process.pid, dir, at: Date.now() }), { mode: 0o600 });
      renameSync(tmp, file);
    } catch {}
    const gone = () => {
      try {
        rmSync(file, { force: true });
      } catch {}
    };
    process.once("exit", gone);
    const notices = peerlinkNotices(ctx, dir);
    const lists = peerlinkLists(ctx, dir);
    return () => {
      notices();
      lists();
      gone();
    };
  },
};
`;
}

/**
 * The part of tui.js that shows peerlink's notices (FORM-012): every second it takes the notice files of its folder
 * (opencode-plugin.ts windowNotice writes them), claims each one (a rename: one window shows it), shows it as a toast,
 * and deletes it. A notice that no window showed stays for the next window, 7 days at most. A notice of several lines
 * (a block) waits longer on the screen. Returns its end.
 */
const PEERLINK_NOTICES = `
function peerlinkNotices(ctx, dir) {
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const here = real(dir);
  const show = (text) => {
    const toast = ctx?.ui?.toast;
    if (!toast || typeof toast.show !== "function") return false;
    const lines = String(text).split("\\n").length;
    toast.show({ title: "peerlink", message: String(text), variant: /^\\u2717 /.test(String(text)) ? "warning" : "info", duration: Math.min(30000, 6000 + 40 * String(text).length + 1500 * lines) });
    return true;
  };
  const look = () => {
    let names = [];
    try {
      names = readdirSync(RUN).filter((f) => /^ocn-[\\w-]+\\.json$/.test(f)).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const file = path.join(RUN, name);
      try {
        const n = JSON.parse(readFileSync(file, "utf8"));
        if (typeof n.at === "number" && Date.now() - n.at > 7 * 86400000) {
          rmSync(file, { force: true });
          continue;
        }
        if (n.dir !== here || typeof n.text !== "string") continue;
        const mine = path.join(RUN, "." + name + "." + process.pid);
        renameSync(file, mine);
        if (show(n.text)) rmSync(mine, { force: true });
        else renameSync(mine, file);
      } catch {}
    }
  };
  look();
  const timer = setInterval(look, 1000);
  timer.unref?.();
  return () => clearInterval(timer);
}
`;

/**
 * The part of tui.js that offers a question of peerlink as a list for the arrow keys: OpenCode's own ui.dialog.select,
 * drawn in this window, which only a key press of the person answers. It offers the share list that the person's own
 * prompt asked for ("share with sara": pick.ts savePicks marks it `own`), never a list of the agent's own call. The row
 * that changes nothing is marked (the list's own "not now" row, else "Not now"), so Enter by habit changes nothing. A
 * chosen row goes back as the person's own line ("peerlink share sara always allow"), and only while that list is still
 * the newest question of this folder's session (its id). It reads peerlink's files only. Returns its end.
 */
const PEERLINK_LISTS = `
export function peerlinkLists(ctx, dir, since = Date.now()) {
  const ui = ctx?.ui;
  const client = ctx?.client;
  if (typeof ui?.dialog?.select !== "function" || typeof client?.session?.prompt !== "function") return () => {};
  const home = path.dirname(RUN);
  const NOT_NOW = "not-now";
  const clean = (t) =>
    String(t ?? "")
      .replace(/\\u001b(?:\\[[0-9;:?]*[ -\\/]*[@-~]|\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)?|.)?/g, "")
      .replace(/[\\u0000-\\u001f\\u007f-\\u009f]+/g, " ")
      .trim()
      .slice(0, 200);
  const read = (name) => {
    try {
      return JSON.parse(readFileSync(path.join(home, name), "utf8"));
    } catch {
      return null;
    }
  };
  const dirs = new Set([dir]);
  try {
    dirs.add(realpathSync(dir));
  } catch {}
  // The person's own question of this folder's session that waits now (10 minutes, as pick.ts), made after "since".
  const waiting = () => {
    const byDir = read("endpoints.json")?.byDir ?? {};
    const picks = read("state.json")?.picks ?? {};
    for (const [key, e] of Object.entries(byDir)) {
      if (![...dirs].some((d) => key === d + "#opencode" || key.startsWith(d + "#opencode#"))) continue;
      const p = typeof e?.id === "string" ? picks[e.id] : null;
      if (!p || p.own !== true || typeof p.id !== "string" || typeof p.at !== "number" || p.at < since || Date.now() - p.at > 600000) continue;
      if (!Array.isArray(p.then) || !p.then.length || !Array.isArray(p.labels) || p.labels.length !== p.then.length || !p.then.every((t) => typeof t === "string")) continue;
      return p;
    }
    return null;
  };
  const dialog = (q) => {
    const own = q.then.findIndex((t) => /^not (?:now|yet)\\b/i.test(t.trim()));
    const options = q.then.map((t, i) => ({ title: String(i + 1) + "  " + (clean(q.labels[i]) || clean(t)), value: i === own ? NOT_NOW : String(i) }));
    if (own < 0) options.unshift({ title: "Not now: change nothing", value: NOT_NOW });
    else options.unshift(...options.splice(own, 1));
    return { title: clean(q.question) || "Choose one:", options, current: NOT_NOW };
  };
  const offered = new Set();
  let stamp = 0;
  let busy = false;
  const look = async () => {
    if (busy) return;
    let at;
    try {
      at = statSync(path.join(home, "state.json")).mtimeMs;
    } catch {
      return;
    }
    if (at === stamp) return;
    stamp = at;
    const q = waiting();
    const route = ui.router?.current?.();
    if (!q || offered.has(q.id) || route?.type !== "session" || typeof route.sessionID !== "string") return;
    offered.add(q.id);
    busy = true;
    try {
      const v = await ui.dialog.select(dialog(q));
      if (typeof v !== "string" || v === NOT_NOW) return;
      const row = q.then[Number(v)];
      // (A row that needs a text: the person types it. The row must still be of the newest question here.)
      if (typeof row !== "string" || row.endsWith(":") || waiting()?.id !== q.id) return;
      await client.session.prompt({ sessionID: route.sessionID, text: "peerlink " + row });
    } catch {
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void look(), 400);
  timer.unref?.();
  return () => clearInterval(timer);
}
`;

/** The files of peerlink's OpenCode plugin folder. */
const OPENCODE_PARTS = ["server.js", "tui.js"] as const;

/**
 * The reason why setup cannot use `dir` for peerlink's OpenCode plugin (another program's folder or file with that name,
 * a link, a file in it that peerlink did not write), or null.
 */
async function opencodeSlotProblem(dir: string): Promise<string | null> {
  const st = await fs.lstat(dir).catch(() => null);
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isDirectory()) return `${dir} is there already and is not peerlink's plugin folder, so setup did not change it.`;
  for (const f of await fs.readdir(dir)) {
    if (/\.tmp$/.test(f)) continue;
    const text = (OPENCODE_PARTS as readonly string[]).includes(f) ? await fs.readFile(path.join(dir, f), "utf8").catch(() => "") : "";
    if (!isOwnOpencodePart(text)) return `${dir} holds files that peerlink did not write (${f}), so setup did not change it.`;
  }
  return null;
}

/**
 * Put peerlink's plugin in OpenCode's plugins folder: every OpenCode session loads it, and it sleeps in each project folder
 * until a peerlink command there. Only this one folder is written; OpenCode's config files are never changed. The folder,
 * and every folder that setup creates for it, is recorded in install.json first. A problem (another program's folder with
 * this name): its sentence, and nothing is changed.
 */
export async function installOpencodePlugin(app: string, home = peerlinkHome()): Promise<string | null> {
  const dir = opencodePluginDir();
  const problem = await opencodeSlotProblem(dir);
  if (problem) return problem;
  const kept = (await readRecord())?.opencode_made;
  const before = Array.isArray(kept) ? kept.filter((d): d is string => typeof d === "string") : [];
  const made = [opencodeConfigDir(), path.dirname(dir)].filter((d) => !existsSync(d));
  await updateRecord({ opencode_dir: dir, opencode_made: [...new Set([...before, ...made])] });
  await fs.mkdir(dir, { recursive: true });
  // The window's part first: a server part without it holds every message back (no window is known), never the other way.
  await writeFileAtomic(path.join(dir, "tui.js"), opencodeTuiPart(home), { mode: 0o644 });
  await writeFileAtomic(path.join(dir, "server.js"), opencodeServerPart(app, home), { mode: 0o644 });
  return null;
}

/**
 * Take peerlink's plugin out of OpenCode's plugins folder: only files that peerlink wrote, then the folder and the folders
 * that setup created for it, each only when it is empty. true: something of peerlink was there. A file that is not
 * peerlink's stays, and `notes` says so.
 */
export async function removeOpencodePlugin(rec: InstallRecord | null, notes: string[] = []): Promise<boolean> {
  let found = false;
  const dirs = [...new Set([rec?.opencode_dir, opencodePluginDir()].filter((d): d is string => typeof d === "string" && path.basename(d) === "peerlink"))];
  for (const dir of dirs) {
    const st = await fs.lstat(dir).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    for (const f of await fs.readdir(dir)) {
      const file = path.join(dir, f);
      const ours = (OPENCODE_PARTS as readonly string[]).includes(f) && isOwnOpencodePart(await fs.readFile(file, "utf8").catch(() => ""));
      if (ours) {
        await fs.rm(file, { force: true });
        found = true;
      } else if (/^(?:server|tui)\.js\.\d+\.[0-9a-f]+\.tmp$/.test(f)) await fs.rm(file, { force: true });
    }
    if (found && !(await fs.rmdir(dir).then(() => true, () => false))) notes.push(`${dir} holds files that peerlink did not write, so that folder stays.`);
  }
  // (Deepest first: the plugins folder, then OpenCode's config folder; only these two, and only when empty.)
  const made = Array.isArray(rec?.opencode_made) ? rec.opencode_made : [];
  const near = new Set(dirs.flatMap((d) => [path.dirname(d), path.dirname(path.dirname(d))]));
  for (const d of made.filter((x): x is string => typeof x === "string" && near.has(x)).sort((a, b) => b.length - a.length)) await fs.rmdir(d).catch(() => {});
  return found;
}

/** peerlink 0.2.6 and older wrote a /peerlink command file here (every OpenCode session saw it). */
export const opencodeCommandPath = (): string => path.join(opencodeConfigDir(), "commands", "peerlink.md");

const OPENCODE_COMMAND_DESCRIPTION = "peerlink: write to a person, share this session, see what waits. For example: /peer invite, /peer message sara: hi, /peer status";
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

/**
 * peerlink worked in Gemini CLI before Antigravity CLI took its place. Take that old extension away: only the folder
 * ~/.gemini/extensions/peerlink with peerlink's own manifest, and its one entry in Gemini CLI's list of switched-off
 * extensions. (GEMINI_CLI_HOME: Gemini CLI's own name for another home folder.) true: something was there.
 */
export async function removeOldGeminiExtension(): Promise<boolean> {
  const dir = path.join(process.env.GEMINI_CLI_HOME || os.homedir(), ".gemini", "extensions");
  const own = path.join(dir, "peerlink");
  const name = await fs.readFile(path.join(own, "gemini-extension.json"), "utf8").then((t) => (JSON.parse(t) as { name?: unknown }).name, () => null);
  if (name !== "peerlink" || !(await fs.lstat(own)).isDirectory()) return false;
  await fs.rm(own, { recursive: true, force: true });
  const list = path.join(dir, "extension-enablement.json");
  const rules = await fs.readFile(list, "utf8").then((t) => JSON.parse(t) as Record<string, unknown>, () => null);
  if (rules && typeof rules === "object" && Object.hasOwn(rules, "peerlink")) {
    delete rules.peerlink;
    await writeFileAtomic(list, JSON.stringify(rules, null, 2));
  }
  return true;
}
