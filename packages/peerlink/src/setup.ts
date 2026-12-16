// `peerlink setup` (one command; in a terminal it asks one question, the approval level), the launcher, and `peerlink doctor`.
import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadIdentity, loadOrCreateIdentity, normalizeRelay, saveIdentity } from "./identity.ts";
import { RelayHttp } from "./relay-client.ts";
import { updateState } from "./store.ts";
import { peerlinkHome } from "./fsutil.ts";

const run = promisify(execFile);

export const VERSION = "0.1.0";
const PKG_NAME = "peerlink-cli";
/** Oldest Claude Code with everything peerlink relies on (channels, CLAUDE_PID for hooks, onFailure "block"). */
export const MIN_CLAUDE = "2.1.295";
/**
 * The plugin marketplace, pinned to this version's release tag: the plugin hooks come from the same
 * release as this package, never from the newest commit on main.
 */
export const DEFAULT_MARKETPLACE = `lotfyai/peerlink#v${VERSION}`;
/** The public relay. `--relay` or PEERLINK_RELAY picks another one; PEERLINK_DEFAULT_RELAY="" means none. */
export const DEFAULT_RELAY = process.env.PEERLINK_DEFAULT_RELAY ?? "https://relay.peerlink-cli.com";
export const PLUGIN_ID = "peerlink@peerlink";

/**
 * Low-risk peerlink tools that setup allows, so normal use asks no permission
 * questions. Not included (Claude Code keeps asking): create_hook, revoke_hook,
 * rotate_hook, rotate_keys, save_contact, accept_request, block, set_status_sharing.
 */
export const SAFE_TOOLS = [
  "my_code", "list_contacts", "find_contact", "rename_contact", "list_sessions", "create_invite", "accept_invite", "send_message", "reply", "confirm_send",
  "get_status", "message_status", "list_hooks", "list_requests", "read_held", "doctor", "check_github",
];
export const allowRules = (prefix = "mcp__plugin_peerlink_peerlink__") => SAFE_TOOLS.map((t) => `${prefix}${t}`);

export const claudeSettingsPath = () => process.env.PEERLINK_CLAUDE_SETTINGS || path.join(os.homedir(), ".claude", "settings.json");

/** Add the allow rules to the user's Claude Code settings (keeps everything else). */
export async function addAllowRules(): Promise<number> {
  const file = claudeSettingsPath();
  let settings: { permissions?: { allow?: string[] } } & Record<string, unknown> = {};
  try {
    settings = JSON.parse(await fs.readFile(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`cannot read ${file}: ${(e as Error).message}`);
  }
  settings.permissions ??= {};
  const allow = new Set(settings.permissions.allow ?? []);
  let added = 0;
  for (const r of allowRules()) if (!allow.has(r)) {
    allow.add(r);
    added++;
  }
  if (!added) return 0;
  settings.permissions.allow = [...allow];
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.peerlink.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  await fs.rename(tmp, file);
  return added;
}

export interface Check {
  name: string;
  ok: boolean;
  /** One sentence with the exact fix (when not ok). */
  fix?: string;
}

const claudeBin = () => process.env.PEERLINK_CLAUDE_BIN || "claude";
const opencodeBin = () => process.env.PEERLINK_OPENCODE_BIN || "opencode";
/** The OpenCode version the adapter was tested with (scripts/e2e/opencode.mjs). */
export const MIN_OPENCODE = "2.5.1";

export async function opencodeVersion(): Promise<string | null> {
  try {
    const { stdout } = await run(opencodeBin(), ["--version"], { timeout: 20000 });
    return /(\d+\.\d+\.\d+)/.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

const geminiBin = () => process.env.PEERLINK_GEMINI_BIN || "gemini";
/** The Gemini CLI version the adapter was tested with (scripts/e2e/gemini.mjs). */
export const MIN_GEMINI = "0.73.0";

export async function geminiVersion(): Promise<string | null> {
  try {
    const { stdout } = await run(geminiBin(), ["--version"], { timeout: 20000 });
    return /(\d+\.\d+\.\d+)/.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** The npm package folder: it is also the Gemini CLI extension (gemini-extension.json, hooks/, dist/). */
export function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

/** `gemini extensions install <this package>`: Gemini copies it; hooks and the helper come with it. */
export async function installGeminiExtension(): Promise<void> {
  await run(geminiBin(), ["extensions", "install", packageRoot(), "--consent"], { timeout: 180000 }).catch((e: { stderr?: string; stdout?: string; message: string }) => {
    if (!/already installed/i.test(`${e.stderr ?? ""} ${e.stdout ?? ""} ${e.message}`)) throw e;
  });
}

async function geminiExtensionInstalled(): Promise<boolean> {
  try {
    const { stdout, stderr } = await run(geminiBin(), ["extensions", "list"], { timeout: 60000 });
    return /(^|\s)peerlink(\s|\(|@|$)/m.test(`${stdout}\n${stderr}`);
  } catch {
    return false;
  }
}

/** `opencode plugin add peerlink-cli@<this version>`: the plugin then adds the helper by itself. */
export async function installOpenCodePlugin(): Promise<void> {
  await run(opencodeBin(), ["plugin", "add", `${PKG_NAME}@${VERSION}`], { timeout: 180000 }).catch((e: { stderr?: string; message: string }) => {
    if (!/already/i.test(`${e.stderr ?? ""} ${e.message}`)) throw e;
  });
}

async function opencodePluginInstalled(): Promise<boolean> {
  try {
    const { stdout } = await run(opencodeBin(), ["plugin", "list"], { timeout: 60000 });
    return new RegExp(`(^|[\\s/])${PKG_NAME}(@|\\s|$)`, "m").test(stdout);
  } catch {
    return false;
  }
}
export const binDir = () => process.env.PEERLINK_BIN_DIR || path.join(os.homedir(), ".local", "bin");

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export async function claudeVersion(): Promise<string | null> {
  try {
    const { stdout } = await run(claudeBin(), ["--version"], { timeout: 15000 });
    return /(\d+\.\d+\.\d+)/.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

export function managedSettingsPaths(): string[] {
  if (process.env.PEERLINK_MANAGED_SETTINGS) return [process.env.PEERLINK_MANAGED_SETTINGS];
  if (process.platform === "darwin") return ["/Library/Application Support/ClaudeCode/managed-settings.json"];
  if (process.platform === "win32") return ["C:\\ProgramData\\ClaudeCode\\managed-settings.json"];
  return ["/etc/claude-code/managed-settings.json"];
}

/** Managed settings exist and do not turn channels on: the organization blocks channels. */
export async function orgBlocksChannels(): Promise<boolean> {
  for (const p of managedSettingsPaths()) {
    try {
      const s = JSON.parse(await fs.readFile(p, "utf8")) as { channelsEnabled?: boolean; allowedChannelPlugins?: unknown };
      if (s.channelsEnabled !== true) return true;
    } catch {
      /* no file: nothing blocks */
    }
  }
  return false;
}

export function launcherScript(): string {
  const home = process.env.PEERLINK_HOME ? `export PEERLINK_HOME='${process.env.PEERLINK_HOME.replace(/'/g, "'\\''")}'\n` : "";
  return `#!/bin/sh
# peerlink launcher, installed by "npx peerlink-cli@${VERSION} setup".
# "peerlink" starts Claude Code with the peerlink channel; extra arguments go to claude.
# "peerlink setup|doctor|backup|restore|whoami|stats" run the peerlink CLI.
${home}export PEERLINK_LAUNCHER=1
case "$1" in
  setup|doctor|backup|restore|whoami|stats|version|help|--help|init|serve) exec npx -y peerlink-cli@${VERSION} "$@" ;;
esac
exec ${claudeBin()} --dangerously-load-development-channels plugin:${PLUGIN_ID} "$@"
`;
}

export async function installLauncher(): Promise<string> {
  const dir = binDir();
  await fs.mkdir(dir, { recursive: true });
  if (process.platform === "win32") {
    const file = path.join(dir, "peerlink.cmd");
    await fs.writeFile(
      file,
      `@echo off\r\nset PEERLINK_LAUNCHER=1\r\nfor %%c in (setup doctor backup restore whoami stats version help init serve) do if /I "%1"=="%%c" (npx -y peerlink-cli@${VERSION} %* & exit /b)\r\n${claudeBin()} --dangerously-load-development-channels plugin:${PLUGIN_ID} %*\r\n`,
    );
    return file;
  }
  const file = path.join(dir, "peerlink");
  await fs.writeFile(file, launcherScript(), { mode: 0o755 });
  await fs.chmod(file, 0o755);
  return file;
}

function onPath(dir: string): boolean {
  return (process.env.PATH ?? "").split(path.delimiter).some((p) => path.resolve(p) === path.resolve(dir));
}

export async function pluginInstalled(): Promise<boolean> {
  try {
    const { stdout } = await run(claudeBin(), ["plugin", "list", "--json"], { timeout: 30000 });
    const list = JSON.parse(stdout) as Array<{ id?: string; name?: string; enabled?: boolean }> | { plugins?: Array<{ id?: string; name?: string; enabled?: boolean }> };
    const arr = Array.isArray(list) ? list : (list.plugins ?? []);
    return arr.some((p) => (p.id ?? p.name ?? "").startsWith("peerlink") && p.enabled !== false);
  } catch {
    return false;
  }
}

export async function installPlugin(marketplace: string): Promise<void> {
  await run(claudeBin(), ["plugin", "marketplace", "add", marketplace], { timeout: 120000 }).catch((e: { stderr?: string; message: string }) => {
    if (!/already/i.test(`${e.stderr ?? ""} ${e.message}`)) throw e;
  });
  await run(claudeBin(), ["plugin", "install", PLUGIN_ID, "--scope", "user"], { timeout: 180000 }).catch((e: { stderr?: string; message: string }) => {
    if (!/already/i.test(`${e.stderr ?? ""} ${e.message}`)) throw e;
  });
  await run(claudeBin(), ["plugin", "enable", PLUGIN_ID], { timeout: 60000 }).catch(() => {});
}

/** Every check with a one-sentence fix. */
export type SetupAgent = "claude-code" | "opencode" | "gemini";

export async function doctor(opts: { skipPlugin?: boolean; agent?: SetupAgent } = {}): Promise<Check[]> {
  const checks: Check[] = [];
  const node = Number(process.versions.node.split(".")[0]);
  checks.push({ name: "Node.js 20 or newer", ok: node >= 20, fix: `Node.js ${process.versions.node} is too old. Install Node.js 20 or newer from https://nodejs.org.` });
  if (opts.agent === "opencode") {
    const ov = await opencodeVersion();
    if (!ov) checks.push({ name: "OpenCode installed", ok: false, fix: "OpenCode is not installed. Install OpenCode 2 from https://opencode.ai, then run: npx peerlink-cli@" + VERSION + " setup --agent opencode" });
    else checks.push({ name: `OpenCode ${ov} (tier 1: wakes an idle session, arrives mid-turn, guard on; needs ${MIN_OPENCODE} or newer)`, ok: compareVersions(ov, MIN_OPENCODE) >= 0, fix: `OpenCode ${ov} is too old for peerlink. Run: opencode upgrade` });
    checks.push(...(await identityChecks()));
    if (!opts.skipPlugin) checks.push({ name: "OpenCode plugin", ok: await opencodePluginInstalled(), fix: `The OpenCode plugin is missing. Run: opencode plugin add ${PKG_NAME}@${VERSION}` });
    return checks;
  }
  if (opts.agent === "gemini") {
    const gv = await geminiVersion();
    if (!gv) checks.push({ name: "Gemini CLI installed", ok: false, fix: "Gemini CLI is not installed. Install it from https://github.com/google-gemini/gemini-cli, then run: npx peerlink-cli@" + VERSION + " setup --agent gemini" });
    else
      checks.push({
        name: `Gemini CLI ${gv} (tier 2: messages at turn starts and after tool calls; an idle session does not wake; needs ${MIN_GEMINI} or newer)`,
        ok: compareVersions(gv, MIN_GEMINI) >= 0,
        fix: `Gemini CLI ${gv} is too old for peerlink. Run: npm install -g @google/gemini-cli@latest`,
      });
    checks.push(...(await identityChecks()));
    if (!opts.skipPlugin) checks.push({ name: "Gemini CLI extension", ok: await geminiExtensionInstalled(), fix: `The Gemini CLI extension is missing. Run: npx peerlink-cli@${VERSION} setup --agent gemini` });
    return checks;
  }
  const v = await claudeVersion();
  if (!v) checks.push({ name: "Claude Code installed", ok: false, fix: "Claude Code is not installed. Install it from https://claude.com/claude-code, then run setup again." });
  else checks.push({ name: `Claude Code ${v} (needs ${MIN_CLAUDE} or newer)`, ok: compareVersions(v, MIN_CLAUDE) >= 0, fix: `Claude Code ${v} is too old for peerlink. Run: claude update` });
  checks.push({ name: "Organization allows channels", ok: !(await orgBlocksChannels()), fix: "Your organization's managed settings turn channels off. Ask an admin to enable channels (Organization settings > Claude Code > Channels, or channelsEnabled: true)." });
  checks.push(...(await identityChecks()));
  if (!opts.skipPlugin) checks.push({ name: "Claude Code plugin", ok: await pluginInstalled(), fix: `The plugin is missing. Run: claude plugin marketplace add ${DEFAULT_MARKETPLACE} && claude plugin install ${PLUGIN_ID}` });
  const launcher = path.join(binDir(), process.platform === "win32" ? "peerlink.cmd" : "peerlink");
  checks.push({ name: "Launcher", ok: existsSync(launcher), fix: `The launcher is missing. Run: npx peerlink-cli@${VERSION} setup` });
  checks.push({
    name: "Launcher on PATH",
    ok: onPath(binDir()),
    fix: `Add ${binDir()} to your PATH (for example: echo 'export PATH="${binDir()}:$PATH"' >> ~/.zshrc), then open a new terminal.`,
  });
  return checks;
}

async function identityChecks(): Promise<Check[]> {
  const checks: Check[] = [];
  let id = null;
  try {
    id = await loadIdentity();
    checks.push({ name: "Identity and private keys", ok: Boolean(id), fix: "No identity yet. Run: npx peerlink-cli@" + VERSION + " setup" });
  } catch (e) {
    checks.push({ name: "Identity and private keys", ok: false, fix: (e as Error).message });
  }
  if (id) {
    if (!id.relay) checks.push({ name: "Relay", ok: false, fix: `No relay is set. Run: npx peerlink-cli@${VERSION} setup --relay https://<your relay>` });
    else {
      const keys = await new RelayHttp(id.relay, id).getKeys(id.code).catch(() => undefined);
      checks.push({
        name: `Relay ${new URL(id.relay).host}`,
        ok: Boolean(keys && keys.sign_pk === id.file.sign_pk),
        fix: keys === undefined ? `The relay ${new URL(id.relay).host} does not answer. Check the network, then run setup again.` : `This identity is not registered at ${new URL(id.relay).host}. Run: npx peerlink-cli@${VERSION} setup`,
      });
    }
  }
  return checks;
}

/** One command (the approval-level question is asked before, in cli.ts). Returns the single line to print. */
export async function setup(opts: {
  relay?: string;
  marketplace?: string;
  name?: string;
  skipPlugin?: boolean;
  noAllowRules?: boolean;
  agent?: SetupAgent;
}): Promise<{ ok: boolean; line: string }> {
  if (opts.agent === "gemini") {
    const gv = await geminiVersion();
    if (!gv) return { ok: false, line: "Gemini CLI is not installed. Install it from https://github.com/google-gemini/gemini-cli, then run setup again." };
    if (compareVersions(gv, MIN_GEMINI) < 0) return { ok: false, line: `Gemini CLI ${gv} is too old for peerlink. Run: npm install -g @google/gemini-cli@latest` };
    const err = await identityAndRelay(opts);
    if (err) return { ok: false, line: err };
    if (!opts.skipPlugin) {
      try {
        await installGeminiExtension();
      } catch (e) {
        return { ok: false, line: `Could not install the Gemini CLI extension (${String((e as Error).message).split("\n")[0]}). Run: gemini extensions install ${packageRoot()}` };
      }
    }
    const bad = (await doctor({ skipPlugin: opts.skipPlugin, agent: "gemini" })).find((c) => !c.ok);
    if (bad) return { ok: false, line: bad.fix ?? bad.name };
    return { ok: true, line: "Ready. Start Gemini CLI in your project folder: gemini" };
  }
  if (opts.agent === "opencode") {
    const ov = await opencodeVersion();
    if (!ov) return { ok: false, line: "OpenCode is not installed. Install OpenCode 2 from https://opencode.ai, then run setup again." };
    if (compareVersions(ov, MIN_OPENCODE) < 0) return { ok: false, line: `OpenCode ${ov} is too old for peerlink. Run: opencode upgrade` };
    const err = await identityAndRelay(opts);
    if (err) return { ok: false, line: err };
    if (!opts.skipPlugin) {
      try {
        await installOpenCodePlugin();
      } catch (e) {
        return { ok: false, line: `Could not install the OpenCode plugin (${String((e as Error).message).split("\n")[0]}). Run: opencode plugin add ${PKG_NAME}@${VERSION}` };
      }
    }
    const bad = (await doctor({ skipPlugin: opts.skipPlugin, agent: "opencode" })).find((c) => !c.ok);
    if (bad) return { ok: false, line: bad.fix ?? bad.name };
    return { ok: true, line: "Ready. Start OpenCode in your project folder: opencode" };
  }
  const v = await claudeVersion();
  if (!v) return { ok: false, line: "Claude Code is not installed. Install it from https://claude.com/claude-code, then run setup again." };
  if (compareVersions(v, MIN_CLAUDE) < 0) return { ok: false, line: `Claude Code ${v} is too old for peerlink. Run: claude update` };
  const err = await identityAndRelay(opts);
  if (err) return { ok: false, line: err };
  if (!opts.skipPlugin) {
    try {
      await installPlugin(opts.marketplace ?? DEFAULT_MARKETPLACE);
    } catch (e) {
      return { ok: false, line: `Could not install the Claude Code plugin (${String((e as Error).message).split("\n")[0]}). Run: claude plugin marketplace add ${opts.marketplace ?? DEFAULT_MARKETPLACE} && claude plugin install ${PLUGIN_ID}` };
    }
  }
  await installLauncher();
  if (!opts.noAllowRules) {
    try {
      await addAllowRules();
    } catch (e) {
      return { ok: false, line: `Could not update Claude Code settings (${(e as Error).message}). Run setup with --no-allow-rules to skip this step.` };
    }
  }
  const bad = (await doctor({ skipPlugin: opts.skipPlugin })).find((c) => !c.ok);
  if (bad) return { ok: false, line: bad.fix ?? bad.name };
  void peerlinkHome;
  return { ok: true, line: "Ready. Start Claude Code with: peerlink" };
}

/** Keys in the credential store and registration at the relay (with proof of work). Returns an error line or null. */
async function identityAndRelay(opts: { relay?: string; name?: string }): Promise<string | null> {
  const relayArg = opts.relay ?? process.env.PEERLINK_RELAY ?? DEFAULT_RELAY;
  let identity;
  try {
    ({ identity } = await loadOrCreateIdentity({ relay: relayArg || null, ...(opts.name ? { displayName: opts.name } : {}) }));
  } catch (e) {
    return (e as Error).message;
  }
  if (relayArg && identity.relay !== normalizeRelay(relayArg)) {
    identity.file.relay = normalizeRelay(relayArg);
    await saveIdentity(identity, { keysToo: false });
  }
  if (!identity.relay) return `No relay is set. Run: npx peerlink-cli@${VERSION} setup --relay https://<your relay>`;
  try {
    await new RelayHttp(identity.relay, identity).register();
    await updateState((s) => {
      s.relays[identity.relay!] = { registered_at: Date.now() };
    });
  } catch (e) {
    return `The relay ${new URL(identity.relay).host} refused or did not answer (${(e as Error).message}). Check the URL and the network, then run setup again.`;
  }
  return null;
}
