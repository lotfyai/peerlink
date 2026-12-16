// `peerlink setup`, `peerlink doctor` and `peerlink uninstall`.
// Setup: keys, sign-up with the peerlink server, a copy of peerlink in ~/.peerlink/app/<version>/, the
// chosen coding agents, and the `peerlink` command. It never writes to Claude Code's settings (only removes
// what peerlink 0.1.0 put there). In a terminal each step shows a spinner and a live label (ui.ts); in
// scripts the result is one line.
import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { loadIdentity, loadOrCreateIdentity, normalizeRelay, saveIdentity } from "./identity.ts";
import { RelayHttp } from "./relay-client.ts";
import { updateState } from "./store.ts";
import { peerlinkHome } from "./fsutil.ts";
import {
  OPENCODE_COMMAND,
  appDir,
  claudeBin,
  geminiBin,
  codexBin,
  codexHome,
  codexProfile,
  codexProfilePath,
  codexHooksTrusted,
  keepCodexState,
  CODEX_TRUST_FIX,
  installApp,
  installLauncher,
  launcherDir,
  launcherOnPath,
  opencodeBin,
  opencodeCommandPath,
  readRecord,
  removeOldClaudePlugin,
  writeRecord,
} from "./install.ts";
import { step, type Step } from "./ui.ts";
import { removeAnywhere } from "./anywhere.ts"; // [commands anywhere]

const run = promisify(execFile);

/**
 * Run a command and give it one answer on stdin. Gemini CLI 0.73 asks "trust this folder and continue
 * with the installation? [y/N]" even with --consent; the user chose Gemini, so setup answers "y".
 * stdin is closed after the answer, so a second question can never wait for a hidden prompt.
 */
function runAnswering(bin: string, args: string[], answer: string, timeout: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const c = execFile(bin, args, { timeout }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stdout, stderr })) : resolve({ stdout, stderr })));
    // A program that exits before it reads the answer closes the pipe: that is not an error here.
    c.stdin?.on("error", () => {});
    c.stdin?.end(answer);
  });
}

export const VERSION = "0.2.6";
const PKG_NAME = "peerlink-cli";
/**
 * Oldest Claude Code with everything peerlink relies on: plugin monitors (they wake an idle session),
 * bare skill commands (/peerlink), CLAUDE_PID for hooks. Tested on 2.1.348.
 */
export const MIN_CLAUDE = "2.1.348";
/** Advanced mode only (channels): the plugin marketplace, pinned to this version's release tag. */
export const DEFAULT_MARKETPLACE = `lotfyai/peerlink#v${VERSION}`;
/** The public peerlink server. `--relay` or PEERLINK_RELAY picks another one; PEERLINK_DEFAULT_RELAY="" means none. */
export const DEFAULT_RELAY = process.env.PEERLINK_DEFAULT_RELAY ?? "https://relay.peerlink-cli.com";
export const PLUGIN_ID = "peerlink@peerlink";
/** The OpenCode and Gemini CLI versions the adapters were tested with (scripts/e2e). */
export const MIN_OPENCODE = "2.5.1";
export const MIN_GEMINI = "0.73.0";
/** Codex: `codex queue` wakes an idle session, hooks, profiles (tested on 0.178.0). */
export const MIN_CODEX = "0.178.0";

export type SetupAgent = "claude-code" | "opencode" | "gemini" | "codex";

export interface Check {
  name: string;
  ok: boolean;
  /** One sentence with the exact fix (when not ok). */
  fix?: string;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

async function versionOf(cmd: string): Promise<string | null> {
  try {
    const { stdout } = await run(cmd, ["--version"], { timeout: 20000 });
    return /(\d+\.\d+\.\d+)/.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}
export const claudeVersion = () => versionOf(claudeBin());
export const opencodeVersion = () => versionOf(opencodeBin());
export const geminiVersion = () => versionOf(geminiBin());
export const codexVersion = () => versionOf(codexBin());
export const AGENT_VERSION: Record<SetupAgent, () => Promise<string | null>> = { "claude-code": () => claudeVersion(), opencode: () => opencodeVersion(), gemini: () => geminiVersion(), codex: () => codexVersion() };
export const AGENT_MIN: Record<SetupAgent, string> = { "claude-code": MIN_CLAUDE, opencode: MIN_OPENCODE, gemini: MIN_GEMINI, codex: MIN_CODEX };

export function managedSettingsPaths(): string[] {
  if (process.env.PEERLINK_MANAGED_SETTINGS) return [process.env.PEERLINK_MANAGED_SETTINGS];
  if (process.platform === "darwin") return ["/Library/Application Support/ClaudeCode/managed-settings.json"];
  if (process.platform === "win32") return ["C:\\ProgramData\\ClaudeCode\\managed-settings.json"];
  return ["/etc/claude-code/managed-settings.json"];
}

/** Managed settings exist and do not turn channels on (matters only for the advanced channel mode). */
export async function orgBlocksChannels(): Promise<boolean> {
  for (const p of managedSettingsPaths()) {
    try {
      const s = JSON.parse(await fs.readFile(p, "utf8")) as { channelsEnabled?: boolean };
      if (s.channelsEnabled !== true) return true;
    } catch {
      /* no file: nothing blocks */
    }
  }
  return false;
}

export const AGENT_NAMES: Record<SetupAgent, string> = { "claude-code": "Claude Code", opencode: "OpenCode", gemini: "Gemini CLI", codex: "Codex" };
const READY: Record<SetupAgent, string> = {
  "claude-code": "Claude Code: ready. A new message wakes your session.",
  opencode: "OpenCode: ready. A new message wakes your session.",
  gemini: "Gemini CLI: ready. A message arrives with your next prompt.",
  codex: "Codex: ready. A new message wakes your session.",
};

/** What the last screen shows: one command and one sentence. */
export interface Next {
  command: string;
  sentence: string;
}

export interface SetupResult {
  ok: boolean;
  /** The single line for scripts (and the error line in a terminal). */
  line: string;
  /** The fix for a failure: one exact command or action. */
  fix?: string;
  /** The failure line is already on the screen (a step showed it). */
  shown?: boolean;
  next?: Next;
}

/**
 * One spinner for the whole setup (the default screen): each step only changes its words, and the
 * caller prints one "ready" line at the end. Without it, every step gets its own line.
 */
let compactStep: Step | null = null;

/** A step with a spinner in a terminal; nothing off a terminal. */
async function withStep<T>(label: string, work: (s: Step) => Promise<T>, done: (v: T) => string): Promise<T> {
  if (compactStep) {
    compactStep.label(label);
    return work(compactStep);
  }
  const s = step(label);
  try {
    const v = await work(s);
    s.done(done(v));
    return v;
  } catch (e) {
    s.fail((e as Error).message.split("\n")[0]);
    if (e instanceof SetupError) e.shown = true;
    throw e;
  }
}

class SetupError extends Error {
  /** A step line already showed "✗ <message>" in the terminal. */
  shown = false;
  constructor(
    message: string,
    readonly fix: string,
  ) {
    super(message);
  }
}

/**
 * Install peerlink for the chosen agents. In a terminal each step draws its own line; the caller draws
 * the header, the step counter and the last screen.
 */
/**
 * The agents setup connects without a question (owner decision, 2026-12-16): Claude Code and Codex,
 * when installed and new enough. Both change nothing unless the user starts them with peerlink.
 * OpenCode and Gemini CLI connect globally (every session), so only with --agent.
 */
export async function autoAgents(): Promise<{ agents: SetupAgent[]; old: string[] }> {
  const ids: SetupAgent[] = ["claude-code", "codex"];
  const versions = await Promise.all(ids.map((a) => AGENT_VERSION[a]()));
  const agents: SetupAgent[] = [];
  const old: string[] = [];
  ids.forEach((a, i) => {
    const v = versions[i];
    if (!v) return;
    if (compareVersions(v, AGENT_MIN[a]) >= 0) agents.push(a);
    else old.push(`${AGENT_NAMES[a]} ${v} is too old for peerlink (it needs ${AGENT_MIN[a]} or newer). Run: ${a === "codex" ? "codex update" : "claude update"}`);
  });
  return { agents, old };
}

export async function setup(opts: { relay?: string; name?: string; agents: SetupAgent[]; compact?: Step }): Promise<SetupResult> {
  compactStep = opts.compact ?? null;
  try {
    // 1. Agent versions first (all at the same time): nothing is created for an agent that cannot work.
    const versions = await Promise.all(opts.agents.map((a) => AGENT_VERSION[a]()));
    for (const [i, a] of opts.agents.entries()) {
      const v = versions[i];
      const min = AGENT_MIN[a];
      const update = { "claude-code": "claude update", opencode: "opencode upgrade", gemini: "npm install -g @google/gemini-cli@latest", codex: "codex update" }[a];
      const install = { "claude-code": "https://claude.com/claude-code", opencode: "https://opencode.ai", gemini: "https://github.com/google-gemini/gemini-cli", codex: "https://developers.openai.com/codex" }[a];
      if (!v) throw new SetupError(`${AGENT_NAMES[a]} is not installed.`, `Install it from ${install}, then run setup again.`);
      if (compareVersions(v, min) < 0) throw new SetupError(`${AGENT_NAMES[a]} ${v} is too old for peerlink (it needs ${min} or newer).`, `Run: ${update}`);
    }
    // 2. Keys.
    const relayArg = opts.relay ?? process.env.PEERLINK_RELAY ?? DEFAULT_RELAY;
    const { identity, created } = await withStep(
      "Creating your private keys…",
      async () => {
        try {
          return await loadOrCreateIdentity({ relay: relayArg || null, ...(opts.name ? { displayName: opts.name } : {}) });
        } catch (e) {
          throw new SetupError((e as Error).message, "Run setup again. If it fails again, run: peerlink doctor");
        }
      },
      (r) =>
        r.created
          ? r.identity.store.kind === "os"
            ? "Your private keys are saved in your system's password store."
            : "Your private keys are saved in an encrypted file."
          : "Using your existing peerlink keys.",
    );
    if (relayArg && identity.relay !== normalizeRelay(relayArg)) {
      identity.file.relay = normalizeRelay(relayArg);
      await saveIdentity(identity, { keysToo: false });
    }
    if (!identity.relay) throw new SetupError("No peerlink server is set.", `Run: npx -y ${PKG_NAME} setup --relay https://<server>`);
    // 3. Sign-up (proof of work, about a second).
    const host = new URL(identity.relay).host;
    await withStep(
      "Signing up with the peerlink server…",
      async () => {
        try {
          await new RelayHttp(identity.relay!, identity).register();
        } catch (e) {
          const m = (e as Error).message;
          if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH/i.test(m)) {
            const custom = Boolean(opts.relay ?? process.env.PEERLINK_RELAY);
            throw new SetupError(
              `The peerlink server (${host}) cannot be reached.`,
              custom
                ? `This address comes from ${opts.relay ? "--relay" : "PEERLINK_RELAY"}: check it, or run setup without it: npx -y peerlink-cli setup`
                : "Check the internet connection, then run: npx -y peerlink-cli setup",
            );
          }
          const perDay = /max (\d+) new codes per network per day/i.exec(m);
          if (perDay)
            throw new SetupError(
              `The peerlink server (${host}) refused the sign-up: ${perDay[1]} people already signed up from this network today, the most for one day.`,
              "Run setup again tomorrow, or from another network (for example a phone hotspot).",
            );
          if (/proof of work|pow/i.test(m)) throw new SetupError(`The peerlink server (${host}) refused the sign-up check.`, "Run setup again: npx -y peerlink-cli setup");
          throw new SetupError(`The peerlink server (${host}) refused the sign-up: ${m}`, "Wait a minute, then run setup again: npx -y peerlink-cli setup");
        }
        await updateState((s) => {
          s.relays[identity.relay!] = { registered_at: Date.now() };
        });
      },
      () => (created ? `Signed up as ${identity.displayName}. Your contacts see this name.` : `Your peerlink account is active (your name: ${identity.displayName}).`),
    );
    // 4. The app copy (everything runs from it).
    const app = await withStep("Installing peerlink…", () => installApp(VERSION), () => `Installed peerlink ${VERSION}.`);
    // 5. The agents.
    let opencodeCommand: string | null = null;
    const connectOne = async (a: SetupAgent) =>
      withStep(
        `Connecting ${AGENT_NAMES[a]}…`,
        async () => {
          if (a === "claude-code") {
            await removeOldClaudePlugin();
          } else if (a === "opencode") {
            try {
              // PEERLINK_OPENCODE_PLUGIN: tests install an unpublished build (file:<tarball>).
              await run(opencodeBin(), ["plugin", "add", process.env.PEERLINK_OPENCODE_PLUGIN || `${PKG_NAME}@${VERSION}`], { timeout: 180000 });
            } catch (e) {
              const m = `${(e as { stderr?: string }).stderr ?? ""} ${(e as Error).message}`;
              if (!/already/i.test(m)) throw new SetupError("OpenCode did not accept the peerlink plugin.", `Run: opencode plugin add ${PKG_NAME}@${VERSION}`);
            }
            opencodeCommand = opencodeCommandPath();
            await fs.mkdir(path.dirname(opencodeCommand), { recursive: true });
            await fs.writeFile(opencodeCommand, OPENCODE_COMMAND);
          } else if (a === "codex") {
            await fs.mkdir(codexHome(), { recursive: true });
            const before = await fs.readFile(codexProfilePath(), "utf8").catch(() => null);
            await fs.writeFile(codexProfilePath(), keepCodexState(before, codexProfile(app)));
          } else {
            try {
              const r = await runAnswering(geminiBin(), ["extensions", "install", app, "--consent"], "y\n", 30000);
              if (/aborted|not trusted/i.test(`${r.stdout} ${r.stderr}`)) throw Object.assign(new Error("not trusted"), r);
            } catch (e) {
              const m = `${(e as { stderr?: string; stdout?: string }).stderr ?? ""} ${(e as { stdout?: string }).stdout ?? ""} ${(e as Error).message}`;
              if (!/already installed/i.test(m)) throw new SetupError("Gemini CLI did not accept the peerlink extension.", `Run: gemini extensions install ${app}`);
            }
          }
        },
        () => READY[a],
      );
    if (compactStep) {
      // One loading line: all agents at the same time.
      compactStep.label(`Connecting ${opts.agents.map((a) => AGENT_NAMES[a]).join(" and ")}…`);
      await Promise.all(opts.agents.map((a) => connectOne(a)));
    } else for (const a of opts.agents) await connectOne(a);
    // 6. The `peerlink` command.
    let launcher: string | null = null;
    const startAgent: "claude-code" | "codex" = opts.agents.includes("claude-code") || !opts.agents.includes("codex") ? "claude-code" : "codex";
    if (opts.agents.includes("claude-code") || opts.agents.includes("codex") || !opts.agents.length) {
      launcher = await withStep(
        "Adding the peerlink command…",
        () => installLauncher(app, startAgent),
        (f) => (launcherOnPath(f) ? "The peerlink command is ready." : `The peerlink command is ready: ${f}`),
      );
    }
    await writeRecord({ v: 1, version: VERSION, app, launcher, agents: opts.agents, opencode_command: opencodeCommand });
    // 7. The last screen.
    const first: SetupAgent = opts.agents.includes("claude-code") ? "claude-code" : opts.agents.includes("codex") ? "codex" : (opts.agents[0] ?? "claude-code");
    const cmd = launcher && launcherOnPath(launcher) ? "peerlink" : (launcher ?? "peerlink");
    const add = "Then type: add <name> to invite someone, or accept <link> if you got an invite link.";
    const next: Next =
      first === "claude-code"
        ? { command: cmd, sentence: add }
        : first === "codex"
          ? { command: "codex --no-daemon --profile peerlink", sentence: `Once: choose "Trust all and continue" for peerlink's hooks, then type /exit. After that, always start Codex with: ${launcher && launcherOnPath(launcher) ? "peerlink codex" : `${cmd} codex`} (a plain codex session has no peerlink). ${add}` }
          : { command: first === "opencode" ? "opencode" : "gemini", sentence: add };
    const codexToo = first === "claude-code" && opts.agents.includes("codex") ? ` Codex, one time only: codex --no-daemon --profile peerlink, choose "Trust all and continue", then /exit; from then on: peerlink codex` : "";
    const line =
      first === "claude-code"
        ? `Ready. Start Claude Code with: ${next.command}.${codexToo}`.replace(/\.$/, "")
        : first === "codex"
          ? `Ready. Once, let Codex trust peerlink's hooks: ${next.command} (choose "Trust all and continue", then /exit). Then always start Codex with: peerlink codex (a plain codex session has no peerlink)`
          : first === "opencode"
            ? "Ready. Start OpenCode in your project folder: opencode"
            : "Ready. Start Gemini CLI in your project folder: gemini";
    return { ok: true, line, next };
  } catch (e) {
    if (e instanceof SetupError) return { ok: false, line: `${e.message} ${e.fix}`, fix: e.fix, shown: e.shown };
    return { ok: false, line: `Setup stopped: ${(e as Error).message}`, fix: "Run setup again. If it fails again, run: peerlink doctor" };
  }
}

/** Every check, each with a one-sentence fix. */
export async function doctor(opts: { agent?: SetupAgent } = {}): Promise<Check[]> {
  const checks: Check[] = [];
  const node = Number(process.versions.node.split(".")[0]);
  checks.push({ name: `Node.js ${process.versions.node}`, ok: node >= 20, fix: `Node.js ${process.versions.node} is too old. Install Node.js 20 or newer from https://nodejs.org.` });
  const rec = await readRecord();
  const agents: SetupAgent[] = opts.agent ? [opts.agent] : ((rec?.agents as SetupAgent[] | undefined) ?? ["claude-code"]);
  for (const a of agents) {
    const v = await AGENT_VERSION[a]();
    const min = AGENT_MIN[a];
    if (!v) checks.push({ name: `${AGENT_NAMES[a]} installed`, ok: false, fix: `${AGENT_NAMES[a]} is not installed. Install it, then run: npx -y ${PKG_NAME} setup` });
    else checks.push({ name: `${AGENT_NAMES[a]} ${v}`, ok: compareVersions(v, min) >= 0, fix: `${AGENT_NAMES[a]} ${v} is too old for peerlink (it needs ${min} or newer). Update it, then run peerlink again.` });
  }
  if (agents.includes("codex")) checks.push({ name: "Codex trusts peerlink's hooks", ok: codexHooksTrusted(), fix: CODEX_TRUST_FIX });
  if (agents.includes("claude-code")) {
    // The old marketplace plugin next to the launcher: two peerlink copies (two helpers, double hooks) in one session.
    const listed = await run(claudeBin(), ["plugin", "list"], { timeout: 15000 }).then((r) => r.stdout, () => "");
    checks.push({ name: "Only one peerlink copy in Claude Code", ok: !/peerlink@peerlink/.test(listed), fix: "Remove the old peerlink plugin: claude plugin uninstall peerlink@peerlink" });
  }
  checks.push(...(await identityChecks()));
  const app = rec?.app ?? appDir(VERSION);
  checks.push({ name: "peerlink installed", ok: existsSync(path.join(app, "dist", "cli.js")), fix: `peerlink is not installed on this computer. Run: npx -y ${PKG_NAME} setup` });
  if (agents.includes("claude-code") || agents.includes("codex")) {
    const launcher = rec?.launcher ?? path.join(await launcherDir(), process.platform === "win32" ? "peerlink.cmd" : "peerlink");
    const exists = existsSync(launcher);
    checks.push({
      name: "The peerlink command",
      ok: exists && launcherOnPath(launcher),
      fix: exists ? `Your terminal does not find ${path.dirname(launcher)}. Start peerlink with the full path: ${launcher}` : `The peerlink command is missing. Run: npx -y ${PKG_NAME} setup`,
    });
  }
  return checks;
}

async function identityChecks(): Promise<Check[]> {
  const checks: Check[] = [];
  let id = null;
  try {
    id = await loadIdentity();
    checks.push({ name: "Your peerlink keys", ok: Boolean(id), fix: `peerlink is not set up yet. Run: npx -y ${PKG_NAME} setup` });
  } catch (e) {
    checks.push({ name: "Your peerlink keys", ok: false, fix: (e as Error).message });
  }
  if (id?.relay) {
    const host = new URL(id.relay).host;
    const keys = await new RelayHttp(id.relay, id).getKeys(id.code).catch(() => undefined);
    checks.push({
      name: `The peerlink server (${host})`,
      ok: Boolean(keys && keys.sign_pk === id.file.sign_pk),
      fix:
        keys === undefined
          ? `The peerlink server (${host}) cannot be reached. Check the internet connection, then run: peerlink doctor`
          : `This computer is not signed up with ${host}. Run: npx -y ${PKG_NAME} setup`,
    });
  }
  return checks;
}

/** Remove peerlink: the identity at the server, the keys, the agent configs, the command and ~/.peerlink. */
export async function uninstall(opts: { localOnly?: boolean } = {}): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = [];
  const rec = await readRecord();
  let id = null;
  try {
    id = await loadIdentity();
  } catch (e) {
    // The identity exists but its keys cannot be read (a sandbox, a locked keychain, a wrong passphrase):
    // then the server account cannot be deleted. Say so and remove nothing, so a later run can finish it,
    // unless the keys are really gone (then there is nothing to delete on the server either).
    if (!opts.localOnly) {
      return {
        ok: false,
        lines: [
          `peerlink could not read its keys, so it cannot delete your account from the server. Nothing was removed. Run peerlink uninstall again in a normal terminal. If your keys are really gone, run: peerlink uninstall --yes --local (removes only this computer's part; the server account stays). (${(e as Error).message.split(".")[0]}.)`,
        ],
      };
    }
  }
  if (id?.relay) {
    const host = new URL(id.relay).host;
    await withStep(
      "Deleting your address from the peerlink server…",
      async () => {
        try {
          await new RelayHttp(id!.relay!, id!).op("unregister", {});
        } catch (e) {
          if (!/unknown_code|not registered/i.test((e as Error).message)) throw new Error(`The peerlink server (${host}) did not answer, so your account stays there. Run peerlink uninstall again later.`);
        }
      },
      () => "Your peerlink account is deleted from the server.",
    ).catch((e: Error) => lines.push(e.message));
  }
  if (id) await withStep("Removing your private keys…", () => id!.store.remove(), () => "Your private keys are removed.").catch((e: Error) => lines.push(e.message));
  const agents = rec?.agents ?? [];
  if (agents.includes("opencode")) {
    await run(opencodeBin(), ["plugin", "remove", PKG_NAME], { timeout: 60000 }).catch(() => {});
    if (rec?.opencode_command) await fs.rm(rec.opencode_command, { force: true });
  }
  if (agents.includes("gemini")) await run(geminiBin(), ["extensions", "uninstall", "peerlink"], { timeout: 60000 }).catch(() => {});
  if (agents.includes("codex")) await fs.rm(codexProfilePath(), { force: true });
  await removeOldClaudePlugin();
  // [commands anywhere] The prompt filter in Claude Code and Codex (Codex's hooks.json goes back to how it was).
  lines.push(...(await removeAnywhere()));
  const launcher = rec?.launcher ?? path.join(await launcherDir(), process.platform === "win32" ? "peerlink.cmd" : "peerlink");
  await withStep("Removing the peerlink command…", () => fs.rm(launcher, { force: true }), () => "The peerlink command is removed.");
  if (agents.length) step("").done(`peerlink is removed from ${agents.map((a) => AGENT_NAMES[a as SetupAgent] ?? a).join(", ")}.`);
  await withStep("Removing peerlink's files…", () => fs.rm(peerlinkHome(), { recursive: true, force: true }), () => "peerlink's files are removed.");
  return { ok: lines.length === 0, lines };
}
