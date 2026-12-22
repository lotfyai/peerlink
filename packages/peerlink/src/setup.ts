// `peerlink setup`, `peerlink doctor` and `peerlink uninstall`.
// Setup: keys, sign-up with the peerlink server, a copy of peerlink in ~/.peerlink/app/<version>/, the
// chosen coding agents, and the `peerlink` command. It never writes to Claude Code's settings (only removes
// what peerlink 0.1.0 put there). In a terminal each step shows a spinner and a live label (ui.ts); in
// scripts the result is one line.
import { endChatAddresses } from "./chat-store.ts";
import { agyConfigDir } from "./antigravity.ts";
import { agyPluginInstalled, installAgyPlugin, removeAgyPlugin } from "./antigravity-plugin.ts";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { finishKeyChange, identityPath, keystoreWarnings, loadIdentity, loadOrCreateIdentity, loginName, normalizeRelay, saveIdentity } from "./identity.ts";
import { KEYCHAIN_SERVICE, keychainAccount, removeKeychainItem } from "./keystore.ts";
import { RelayHttp } from "./relay-client.ts";
import { loadContacts, updateState } from "./store.ts";
import { ensureHome, isHomeEntry, peerlinkHome, readJson, withLock } from "./fsutil.ts";
import {
  CODEX_PROFILE_HEADER,
  InstallError,
  appDir,
  checkLauncherSlot,
  foreignPeer,
  claudeBin,
  agyBin,
  cmdPath,
  codexBin,
  codexHome,
  codexProfilePath,
  currentEnvPath,
  forgetAgents,
  removeOldGeminiExtension,
  hookShimPath,
  isOwnOpencodeCommand,
  installApp,
  installOpencodePlugin,
  isOwnOpencodePart,
  opencodePluginDir,
  removeOpencodePlugin,
  installLauncher,
  installPeer,
  launcherFile,
  launcherHome,
  addToUserPath,
  closeFolderToOthers,
  launcherOnPath,
  removeFromUserPath,
  shellFinds,
  opencodeBin,
  opencodeCommandPath,
  opencodeGlobalPlugin,
  ownProgram,
  readRecord,
  removeLauncher,
  removeable,
  peerFile,
  PEER_TAKEN,
  removeOldClaudePlugin,
  setupNode,
  updateRecord,
  whichBin,
  type InstallRecord,
  type LaunchAgent,
} from "./install.ts";
import { removeService } from "./service-install.ts";
import { programVersion, runProgram as run, whyNoVersion } from "./program.ts";
import { firstOnPath, receivedHome } from "../../../plugin/hooks/lib.mjs";
import { interactive, step, type Step } from "./ui.ts";
import { anywhereChecks, installAnywhere, openClaudeSessions, openSessionsNote, removeAnywhere } from "./anywhere.ts"; // [commands anywhere]
import { installCompletions, removeCompletions } from "./completion-install.ts";


import { PACKAGE_URL, SETUP_LINE, VERSION, compareVersions, olderRelease, setupLine } from "./version.ts";
import { newerVersion, updateLine } from "./update-check.ts";
import { peerlinkPrograms, programAt, programsProblem, startsTheInstalled } from "./one-peerlink.ts";
import type { LeaveReason } from "@peerlink/protocol";
export { VERSION, compareVersions, olderRelease };
const PKG_NAME = "peerlink-cli";
/**
 * The oldest Claude Code that was tried with everything: typed commands, a message that wakes an idle session (plugin
 * monitors), and the guard. What newer versions add is used when it is there: the process id for hooks (CLAUDE_PID), the
 * block after a failed hook (2.1.295), and hooks modules (the list over the input box, "/pe", the clean answer).
 * Windows: the hooks start Node.js directly with `args` (2.1.139), and the guard must fail closed also when Node.js cannot
 * start or its file is missing: only onFailure "block" does that there (2.1.295), so that is the Windows minimum.
 */
export const MIN_CLAUDE = process.platform === "win32" ? "2.1.295" : "2.1.129";
/** Advanced mode only (channels): the plugin marketplace, pinned to this version's release tag. */
export const DEFAULT_MARKETPLACE = `lotfyai/peerlink#v${VERSION}`;
/** The public peerlink server. `--relay` or PEERLINK_RELAY picks another one; PEERLINK_DEFAULT_RELAY="" means none. */
export const DEFAULT_RELAY = process.env.PEERLINK_DEFAULT_RELAY ?? "https://relay.peerlink-cli.com";
export const PLUGIN_ID = "peerlink@peerlink";
/** The OpenCode version that the adapter was tested with (scripts/e2e). */
export const MIN_OPENCODE = "2.5.1";
/**
 * Codex: `codex queue` (an idle conversation takes a queued message within 10 seconds), and all hooks that peerlink uses.
 * Tested live on 0.170.0 and 0.178.0. Older ones have the parts in their source, but nobody proved there that the guard
 * sees the calls inside "exec" (code mode, openai/codex#23411), so they are not accepted.
 */
export const MIN_CODEX = "0.170.0";
/** Antigravity CLI: its hooks name the window's conversation since 1.5.32. Tested on 1.5.32. */
export const MIN_AGY = "1.5.32";

export type SetupAgent = "claude-code" | "opencode" | "codex" | "antigravity";

export interface Check {
  name: string;
  ok: boolean;
  /** One sentence with the exact fix (when not ok). */
  fix?: string;
}

export const claudeVersion = () => programVersion(claudeBin());
export const opencodeVersion = () => programVersion(opencodeBin());
export const codexVersion = () => programVersion(codexBin());
export const AGENT_VERSION: Record<SetupAgent, () => Promise<string | null>> = { "claude-code": () => claudeVersion(), opencode: () => opencodeVersion(), codex: () => codexVersion(), antigravity: () => programVersion(agyBin()) };
export const AGENT_MIN: Record<SetupAgent, string> = { "claude-code": MIN_CLAUDE, opencode: MIN_OPENCODE, codex: MIN_CODEX, antigravity: MIN_AGY };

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

export const AGENT_NAMES: Record<SetupAgent, string> = { "claude-code": "Claude Code", opencode: "OpenCode", codex: "Codex", antigravity: "Antigravity CLI" };
const READY: Record<SetupAgent, string> = {
  "claude-code": "Claude Code: ready. A new message wakes your session.",
  opencode: "OpenCode: ready. A new message wakes your session.",
  codex: "Codex: ready. A new message wakes your session.",
  antigravity: "Antigravity CLI: ready. A new message wakes your session.",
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
  /** Every agent this setup connected (the chosen ones, plus OpenCode from an earlier setup). */
  agents?: SetupAgent[];
  /** How to type the peerlink command: "peerlink", or its full path when the terminal does not find it. */
  start?: string;
  /** An agent from an earlier setup could not be connected again: one sentence with the fix each. */
  warnings?: string[];
  /** Facts that help, and are not problems. */
  notes?: string[];
  /** This person's peerlink code (pl-XXXX-XXXX), shown on the last screen. */
  code?: string;
  /** The name that contacts see; `nameIsLogin`: nobody chose it, it is this computer's login name. */
  name?: string;
  nameIsLogin?: boolean;
  /** peerlink commands in every session (the prompt filter): the agents that have it, and problems. */
  anywhere?: { installed: string[]; lines: string[] };
  /** The Tab key in zsh needs one line in a startup file that peerlink never edits: the file and the line. */
  tab?: { file: string; line: string };
}

/** The agent that a bare `peerlink` starts: Claude Code first, then Codex, OpenCode. */
export function firstAgent(agents: readonly string[]): LaunchAgent {
  for (const a of ["claude-code", "codex", "opencode"] as const) if (agents.includes(a)) return a; // (agy starts as usual)
  return "claude-code";
}

/** The word after `peerlink` that starts each agent. */
export const AGENT_WORD: Record<SetupAgent, string> = { "claude-code": "claude", codex: "codex", opencode: "opencode", antigravity: "agy" };

/** Windows: delete a folder of peerlink when this process ended, then the folder around it when it is empty. */
function removeAfterExit(dir: string, parent: string): void {
  // (No maxRetries here: Node.js repeats them at each folder level, and one locked file would take minutes.)
  const script = `const fs=require("fs"),[,pid,dir,up]=process.argv;let n=0;const t=setInterval(()=>{if(n++<600){try{process.kill(+pid,0);return}catch{}try{fs.rmSync(dir,{recursive:true,force:true})}catch{return}}try{fs.rmdirSync(up)}catch{}clearInterval(t)},200)`;
  spawn(process.execPath, ["-e", script, String(process.pid), dir, parent], { detached: true, stdio: "ignore", windowsHide: true, cwd: tmpdir() }).unref();
}

/** Run an agent's own command; a failure that only says "it is not there" counts as done. */
async function runQuiet(bin: string, args: string[], timeout: number): Promise<{ ok: boolean; out: string }> {
  try {
    const r = await run(bin, args, { timeout, answer: "" });
    return { ok: true, out: `${r.stdout} ${r.stderr}` };
  } catch (e) {
    const out = `${(e as { stderr?: string }).stderr ?? ""} ${(e as { stdout?: string }).stdout ?? ""} ${(e as Error).message}`;
    return { ok: /not (found|installed)|no such|does not exist|is not installed/i.test(out), out };
  }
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
 * The agents setup connects without a question (owner decision, 2026-12-16): Claude Code, Codex, Antigravity CLI and
 * OpenCode, when installed and new enough. peerlink does nothing in them until the person types a peerlink command.
 */
export async function autoAgents(): Promise<{ agents: SetupAgent[]; old: string[]; versions: Versions }> {
  const ids: SetupAgent[] = ["claude-code", "codex", "antigravity", "opencode"];
  const versions = await Promise.all(ids.map((a) => AGENT_VERSION[a]()));
  const agents: SetupAgent[] = [];
  const old: string[] = [];
  ids.forEach((a, i) => {
    const v = versions[i];
    if (!v) {
      if (commandExists(a)) old.push(noVersion(a));
      return;
    }
    if (compareVersions(v, AGENT_MIN[a]) >= 0) agents.push(a);
    else old.push(`${AGENT_NAMES[a]} ${v} is too old for peerlink (it needs ${AGENT_MIN[a]} or newer). Run: ${UPDATE[a]}`);
  });
  return { agents, old, versions: Object.fromEntries(ids.map((a, i) => [a, versions[i]])) as Versions };
}

const UPDATE: Record<SetupAgent, string> = { "claude-code": "claude update", opencode: "opencode upgrade", codex: "codex update", antigravity: "agy update" };

/** Versions that are known already (an agent's --version can take seconds). */
type Versions = Partial<Record<SetupAgent, string | null>>;

const AGAIN = SETUP_LINE;

/** The agent's command (also when it has another name or path). */
const agentCommand = (a: SetupAgent): string => ({ "claude-code": claudeBin, opencode: opencodeBin, codex: codexBin, antigravity: agyBin })[a]();

const commandExists = (a: SetupAgent): boolean => {
  const file = whichBin(agentCommand(a));
  return path.isAbsolute(file) && existsSync(file);
};
/** Found, but it did not start: what peerlink ran, and what came back. Nothing that the person must repair. */
const noVersion = (a: SetupAgent): string => `${AGENT_NAMES[a]} is installed, but peerlink could not start it, so peerlink goes on without it. peerlink ran: ${whichBin(agentCommand(a))} --version. The answer: ${whyNoVersion(agentCommand(a)) ?? "none"}`;

/** An operating system error in plain words, with the fix; null: another kind of error. */
export function diskProblem(e: unknown): { message: string; fix: string } | null {
  const { code, path: file, syscall } = e as NodeJS.ErrnoException;
  if (syscall?.startsWith("spawn")) return null;
  if (code === "ENOSPC" || code === "EDQUOT") return { message: "The disk is full.", fix: `Free some space, then run: ${AGAIN}` };
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
    const where = file ?? peerlinkHome();
    return { message: `peerlink cannot write to ${where} (${code === "EROFS" ? "the disk is read-only" : "this user has no permission"}).`, fix: `Give your user the right to write there, then run: ${AGAIN}` };
  }
  return null;
}

interface SetupOptions {
  relay?: string;
  name?: string;
  agents: SetupAgent[];
  compact?: Step;
  anywhere?: boolean;
  versions?: Versions;
  /** Agents that setup could not connect: what is wrong and what to run. */
  left?: string[];
}

export async function setup(opts: SetupOptions): Promise<SetupResult> {
  compactStep = opts.compact ?? null;
  try {
    if (process.env.CODEX_SANDBOX || process.env.CODEX_SANDBOX_NETWORK_DISABLED)
      throw new SetupError("peerlink setup cannot run inside the Codex sandbox (it has no network and no password store).", `In your own terminal, run: ${AGAIN}`);
    if (process.env.SUDO_USER && process.getuid?.() === 0) throw new SetupError("peerlink setup runs for your own user, not with sudo.", `Run it without sudo: ${AGAIN}`);
    // 1. Agent versions first (all at the same time): nothing is created for an agent that cannot work.
    // OpenCode from an earlier setup is connected again too (when still installed and new
    // enough): its old connection would point to a deleted peerlink copy, or load peerlink in every session.
    const before = await readRecord();
    const again = (before?.agents ?? []).filter((a): a is SetupAgent => a === "opencode" && !opts.agents.includes(a));
    const [versions, againVersions] = await Promise.all([Promise.all(opts.agents.map((a) => opts.versions?.[a] ?? AGENT_VERSION[a]())), Promise.all(again.map((a) => AGENT_VERSION[a]()))]);
    const problems: Array<{ message: string; fix: string }> = [];
    const good: SetupAgent[] = [];
    for (const [i, a] of opts.agents.entries()) {
      const v = versions[i];
      const min = AGENT_MIN[a];
      const update = UPDATE[a];
      const install = { "claude-code": "https://claude.com/claude-code", opencode: "https://opencode.ai", codex: "https://developers.openai.com/codex", antigravity: "https://antigravity.google/docs/install/?tab=cli" }[a];
      if (!v && commandExists(a)) problems.push({ message: `${noVersion(a)}.`, fix: "Please send this text to https://github.com/lotfyai/peerlink/issues" });
      else if (!v) problems.push({ message: `${AGENT_NAMES[a]} is not installed.`, fix: `Install it from ${install}, then run setup again.` });
      else if (compareVersions(v, min) < 0) problems.push({ message: `${AGENT_NAMES[a]} ${v} is too old for peerlink (it needs ${min} or newer).`, fix: `Run: ${update}` });
      else good.push(a);
    }
    if (problems.length === 1 && !good.length) throw new SetupError(problems[0]!.message, problems[0]!.fix);
    if (problems.length && !good.length) throw new SetupError(problems.map((p) => `${p.message}\n  ${p.fix}`).join("\n\n"), `Then run: ${AGAIN}`);
    // One agent that cannot be connected never stops the others: its fix is shown at the end.
    opts = { ...opts, agents: good, left: problems.map((p) => `${p.message} ${p.fix}`) };
    const agents: SetupAgent[] = [...good, ...again.filter((a, i) => againVersions[i] && compareVersions(againVersions[i]!, AGENT_MIN[a]) >= 0)];
    // One setup at a time (6 s: the lock of a setup that was stopped is free after 5 s).
    return await withLock("setup", () => connectAll(opts, before, agents), { waitMs: 6000, busy: "another peerlink setup is running on this computer. Wait until it ends" });
  } catch (e) {
    if (e instanceof SetupError) return { ok: false, line: `${e.message}${e.message.includes("\n") ? "\n\n" : " "}${e.fix}`, fix: e.fix, shown: e.shown };
    const disk = diskProblem(e);
    if (disk) return { ok: false, line: `${disk.message} ${disk.fix}`, fix: disk.fix };
    const fix = "Run setup again. If it fails again, run: peerlink doctor";
    return { ok: false, line: `Setup stopped: ${(e as Error).message.replace(/\.$/, "")}. ${fix}`, fix };
  }
}

/** Steps 2 to 7 of setup: keys, sign-up, the app copy, the agents, the command. */
async function connectAll(opts: SetupOptions, before: InstallRecord | null, agents: SetupAgent[]): Promise<SetupResult> {
  const warnings: string[] = [...(opts.left ?? [])];
  const notes: string[] = [];
  // 2. Keys. The server of an earlier setup stays, unless --relay names another one.
  const saved = await readJson<{ relay?: unknown }>(identityPath()).catch(() => null);
  const relayArg = opts.relay ?? (typeof saved?.relay === "string" ? saved.relay : (process.env.PEERLINK_RELAY ?? DEFAULT_RELAY));
  try {
    if (relayArg) normalizeRelay(relayArg);
  } catch {
    throw new SetupError(`"${relayArg}" is not the address of a peerlink server (it must start with https://).`, `${opts.relay ? "Correct --relay" : "Correct or unset PEERLINK_RELAY"}, then run setup again: ${AGAIN}${opts.relay ? " --relay https://<server>" : ""}`);
  }
  await ensureHome();
  if (!(await closeFolderToOthers(peerlinkHome()))) warnings.push(`peerlink could not close ${peerlinkHome()} to other users of this computer. Use a folder in your own user folder, or check who can open it.`);
  const { identity, created } = await withStep(
    "Creating your private keys…",
    async () => {
      try {
        return await loadOrCreateIdentity({ relay: relayArg || null, ...(opts.name ? { displayName: opts.name } : {}) });
      } catch (e) {
        const disk = diskProblem(e);
        if (disk) throw new SetupError(disk.message, disk.fix);
        const m = (e as Error).message;
        // These messages name their own fix.
        // No password store: the reason, and then the one command to run.
        const cut = m.indexOf(" Choose a long passphrase");
        if (cut > 0) throw new SetupError(m.slice(0, cut), m.slice(cut + 1));
        throw new SetupError(m, /peerlink restore|PEERLINK_PASSPHRASE|npx -y/.test(m) ? "Then run setup again." : "Run setup again. If it fails again, run: peerlink doctor");
      }
    },
    (r) =>
      r.created
        ? r.identity.store.kind === "os"
          ? "Your private keys are saved in your system's password store."
          : "Your private keys are saved in an encrypted file."
        : "Using your existing peerlink keys.",
  );
  // Uninstall deletes the keychain item by this name, also when it cannot read the keys.
  await updateRecord({ keychain: identity.store.kind === "os" ? { service: KEYCHAIN_SERVICE, account: keychainAccount(identity.code) } : null });
  notes.push(...keystoreWarnings);
  const oldRelay = created ? null : identity.relay;
  let newRelay = created;
  if (relayArg && identity.relay !== normalizeRelay(relayArg)) {
    if (identity.relay && (await loadContacts()).length) warnings.push(`Your peerlink server is ${new URL(relayArg).host} now. Your contacts still write to ${new URL(identity.relay).host}: send each one a new invite.`);
    identity.file.relay = normalizeRelay(relayArg);
    // Saved after the sign-up: an address with a mistake must not stay for the next setup.
    newRelay = true;
  }
  if (!created && opts.name && identity.displayName !== opts.name) {
    identity.file.display_name = opts.name;
    await saveIdentity(identity, { keysToo: false });
  }
  if (!identity.relay) throw new SetupError("No peerlink server is set.", `Run: ${AGAIN} --relay https://<server>`);
  // 3. Sign-up (proof of work, about a second).
  const host = new URL(identity.relay).host;
  const contacts = await loadContacts();
  await withStep(
    "Signing up with the peerlink server…",
    async () => {
      try {
        const http = new RelayHttp(identity.relay!, identity);
        await finishKeyChange(identity, http);
        await http.register(contacts);
        if (newRelay) await saveIdentity(identity, { keysToo: false });
      } catch (e) {
        if (newRelay) {
          identity.file.relay = oldRelay;
          await saveIdentity(identity, { keysToo: false }).catch(() => {});
        }
        const m = (e as Error).message;
        if ((e as { code?: unknown }).code === "conflict")
          throw new SetupError(
            `The peerlink server (${host}) knows your code ${identity.code} with other keys, or not at all.`,
            `If you restored a backup, it is older than your last key change: restore a newer one. If you changed the server, use your old one again: ${AGAIN} --relay https://<old server>. To start again with a new code, run: peerlink uninstall --yes --local, then: ${AGAIN}`,
          );
        if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH/i.test(m)) {
          const custom = opts.relay !== undefined || (created && process.env.PEERLINK_RELAY !== undefined);
          throw new SetupError(
            `The peerlink server (${host}) cannot be reached.`,
            custom
              ? `This address comes from ${opts.relay ? "--relay" : "PEERLINK_RELAY"}: check it, or run setup without it: ${AGAIN}`
              : `Check the internet connection, then run: ${AGAIN}`,
          );
        }
        const perDay = /max (\d+) new codes per network per day/i.exec(m);
        if (perDay)
          throw new SetupError(
            `The peerlink server (${host}) refused the sign-up: ${perDay[1]} people already signed up from this network today, the most for one day.`,
            "Run setup again tomorrow, or from another network (for example a phone hotspot).",
          );
        if (/proof of work|pow/i.test(m)) throw new SetupError(`The peerlink server (${host}) refused the sign-up check.`, `Run setup again: ${AGAIN}`);
        throw new SetupError(`The peerlink server (${host}) refused the sign-up: ${m}`, `Wait a minute, then run setup again: ${AGAIN}`);
      }
      await updateState((s) => {
        s.relays[identity.relay!] = { registered_at: Date.now() };
      });
    },
    () => (created ? "Signed up with the peerlink server." : "Your peerlink account is active."),
  );
  // 4. The app copy (everything runs from it) and the hook shim.
  await updateRecord({ version: VERSION, app: appDir(VERSION), shim: hookShimPath() });
  const app = await withStep("Installing peerlink…", (s) => installApp(VERSION, (what) => s.label(`Installing peerlink: ${what}…`)), () => `Installed peerlink ${VERSION}.`);
  // The background service, when this computer has it: its file names the folder of the version before, which is gone now.
  await import("./wake-helper.ts").then((w) => w.refreshService(app)).catch(() => {});
  // Gemini CLI is not supported any more: an extension of an older version goes, and its name in the record.
  await removeOldGeminiExtension().catch(() => false);
  if (before?.agents.includes("gemini")) await forgetAgents(["gemini"]);
  if (before?.gemini_extension) await updateRecord({ gemini_extension: null });
  // 5. The agents. Each one is recorded in install.json BEFORE its files change, so a setup that stops
  // halfway still leaves uninstall a complete list.
  const connectOne = async (a: SetupAgent) =>
    withStep(
      "Getting peerlink ready…",
      async () => {
        await updateRecord({ agents: [a] });
        if (a === "claude-code") {
          await removeOldClaudePlugin();
        } else if (a === "opencode") {
          await connectOpenCode(before, app);
        } else if (a === "codex") {
          // Its hooks and its sleeping server come with the prompt filter below. The profile of peerlink 0.2.x
          // ("peerlink codex") goes.
          const file = codexProfilePath();
          const old = await fs.readFile(file, "utf8").catch(() => null);
          if (old !== null && old.startsWith(CODEX_PROFILE_HEADER)) await fs.rm(file, { force: true });
        } else {
          const problem = await installAgyPlugin(app, VERSION, cmdPath);
          if (problem) throw new SetupError(problem, "Move that folder away, then run setup again.");
        }
      },
      () => READY[a],
    );
  // An agent from an earlier setup that fails now does not stop this setup: its fix is shown at the end.
  const connect = (a: SetupAgent) =>
    opts.agents.includes(a)
      ? connectOne(a)
      : connectOne(a).catch((e: Error) => {
          warnings.push(e instanceof SetupError ? `${e.message} ${e.fix}` : `${AGENT_NAMES[a]}: ${e.message}`);
        });
  // peerlink commands in every Claude Code and Codex session (the prompt filter): no question, at the
  // same time as the agents connect, in the same loading line. --no-anywhere leaves it out.
  const filterAgents = agents.filter((a) => a === "claude-code" || a === "codex");
  const anywhereRun =
    opts.anywhere !== false && filterAgents.length
      ? installAnywhere(app, filterAgents).catch((e: unknown) => ({ installed: [] as string[], lines: [`peerlink commands could not be added: ${(e as Error).message}`] }))
      : Promise.resolve(null);
  if (compactStep) {
    // One loading line: all agents at the same time.
    compactStep.label("Getting peerlink ready…");
    await Promise.all(agents.map((a) => connect(a)));
  } else for (const a of agents) await connect(a);
  const anywhere = await anywhereRun;
  // 6. The `peerlink` command (every agent starts with it). A bare `peerlink` starts the first agent of
  // every setup so far, so a later `setup --agent opencode` does not change what `peerlink` starts.
  if (before?.version && olderRelease(VERSION, before.version)) warnings.push(`This computer had peerlink ${before.version}. Setup installed the older ${VERSION}. For the newest version, run: ${setupLine(before.version)}`);
  const startAgent = firstAgent([...(before?.agents ?? []), ...agents]);
  let both = false;
  const launcher = await withStep(
    "Adding the peerlink command…",
    async () => {
      const file = await launcherFile();
      try {
        await checkLauncherSlot(file);
        const other = await launcherHome(file);
        if (other && other !== path.resolve(peerlinkHome())) warnings.push(`The peerlink command used the folder ${other} before. It uses ${peerlinkHome()} now: the command and your coding agents work with one peerlink folder at a time.`);
        await updateRecord({ launcher: file });
        const written = await installLauncher(app, startAgent, file);
        // The second name, `peer`: recorded first, and taken back when another program has that name.
        await updateRecord({ peer: peerFile(written) });
        const short = await installPeer(app, written);
        if (!short.file) await updateRecord({ peer: null });
        if (short.other) notes.push(PEER_TAKEN);
        both = short.file !== null;
        // The command of an earlier setup in another folder (the choice of folder changed): it would start an old
        // version. Only peerlink's own launcher of this peerlink folder goes.
        for (const old of [before?.launcher, before?.peer]) {
          if (!old || [written, peerFile(written)].some((f) => path.resolve(f) === path.resolve(old))) continue;
          const home = await launcherHome(old);
          if (home === null || home === path.resolve(peerlinkHome())) await removeLauncher(old);
        }
        return written;
      } catch (e) {
        if (e instanceof InstallError) throw new SetupError(e.message, e.fix);
        if (/^(EACCES|EPERM|EROFS)$/.test((e as NodeJS.ErrnoException).code ?? "")) throw new SetupError(`peerlink cannot write its command to ${path.dirname(file)}.`, `Choose a folder where your user can write: PEERLINK_BIN_DIR=<folder> ${AGAIN}`);
        throw e;
      }
    },
    (f) => `${both ? "The peer and peerlink commands are ready" : "The peerlink command is ready"}${launcherOnPath(f) ? "." : `: ${both ? path.dirname(f) : f}`}`,
  );
  // What a terminal starts for the word peerlink now: this launcher, or a global npm install of the same version (it
  // ran this setup, for example), is right. Another version first is one warning with the one command.
  const programs = await peerlinkPrograms();
  const ref = { version: VERSION, kind: "launcher" as const, file: launcher, root: app };
  const front = programs[0];
  const firstIsRight = front !== undefined && (path.resolve(front.file) === path.resolve(launcher) || (front.kind !== "other" && front.version === VERSION) || startsTheInstalled(front, VERSION));
  const found = (await shellFinds(launcher)) || firstIsRight;
  // Windows: new terminals find the command after this; the one that is open now gets a line that works at once.
  const now = `npx -y ${PACKAGE_URL}`;
  if (!launcherOnPath(launcher) && process.platform === "win32") {
    const dir = path.dirname(launcher);
    const added = await addToUserPath(dir);
    if (added) await updateRecord({ path_entry: dir });
    if (!found) notes.push(`This terminal does not find the peerlink command yet. Here, type ${now} in its place, for example: ${now} accept <link>${added ? " In a new terminal, peerlink works." : ""}`);
  } else if (!found) notes.push(`Your terminal does not find the peerlink command. Type its full path there (${launcher}), or add ${path.dirname(launcher)} to your PATH. In your coding sessions, "peerlink" works as it is.`);
  const problem = programsProblem(programs.slice(0, 1), ref);
  if (problem) warnings.push(problem);
  // The Tab key in the terminal: quiet, and never a reason for setup to fail.
  const tab = await installCompletions(both).catch(() => null);
  // 7. The last screen. No start command: the agents start as usual; the first peerlink command in a
  // project turns peerlink on there (Codex, Antigravity: in that session).
  const first: SetupAgent = (["claude-code", "codex", "antigravity", "opencode"] as const).find((a) => opts.agents.includes(a)) ?? "claude-code";
  const cmd = found ? "peerlink" : process.platform === "win32" ? now : launcher;
  const where = new Intl.ListFormat("en", { type: "disjunction" }).format(opts.agents.map((a) => AGENT_NAMES[a]));
  // The word in front of a command in a session (root.mjs): "/peer"; Codex alone: "$peerlink"; with both, one more sentence.
  const slashAgent = opts.agents.some((a) => a === "claude-code" || a === "antigravity" || a === "opencode");
  const root = slashAgent ? "/peer" : "$peerlink";
  const add = `In any ${where} session, type: ${root} invite to connect with a person, or ${root} accept <link> if you got an invite link.${slashAgent && opts.agents.includes("codex") ? " In Codex the word in front is $peerlink." : ""}`;
  // Every agent starts with its own command (claude, codex, agy, opencode).
  const next: Next = { command: AGENT_WORD[first], sentence: add };
  const line = `Ready. ${add}${opts.agents.includes("claude-code") ? " The first time in a project, peerlink turns itself on there." : ""}${opts.agents.includes("codex") ? ' Codex asks one time to review the hooks, at its next start: choose "Trust all and continue".' : ""}${opts.agents.includes("opencode") ? " An OpenCode window that is open now gets peerlink when you open it again." : ""}`;
  const nameIsLogin = identity.displayName === loginName() && !opts.name;
  return { ok: true, line, next, agents, start: cmd, code: identity.code, name: identity.displayName, nameIsLogin: created && nameIsLogin, notes, ...(warnings.length ? { warnings } : {}), ...(anywhere ? { anywhere } : {}), ...(tab ? { tab } : {}) };
}

/**
 * OpenCode: peerlink's plugin goes into OpenCode's own plugins folder (<OpenCode config>/plugins/peerlink), so a plain
 * `opencode` loads it in every project; it sleeps there until the person types a peerlink command (opencode-plugin.ts).
 * OpenCode's config files are not changed. What peerlink 0.2.6 and older installed is removed here: the npm plugin in
 * OpenCode's config (it started a helper in every session) and the command file.
 */
async function connectOpenCode(before: InstallRecord | null, app: string): Promise<void> {
  // A record of 0.2.6 or older lists opencode without opencode_plugin: that setup installed the global plugin.
  const legacy =
    before?.opencode_plugin === true || (before !== null && before.agents.includes("opencode") && before.opencode_plugin === undefined) || (await opencodeGlobalPlugin());
  if (legacy) {
    const r = await runQuiet(opencodeBin(), ["plugin", "remove", PKG_NAME], 120000);
    if (!r.ok && (await opencodeGlobalPlugin()))
      throw new SetupError("OpenCode still loads the old peerlink plugin in every session, so setup stopped.", `Run: opencode plugin remove ${PKG_NAME}. Then run setup again: ${AGAIN}`);
  }
  for (const file of new Set([before?.opencode_command, opencodeCommandPath()].filter((f): f is string => Boolean(f)))) {
    const text = await fs.readFile(file, "utf8").catch(() => null);
    if (text !== null && isOwnOpencodeCommand(text)) await fs.rm(file, { force: true });
  }
  await updateRecord({ opencode_plugin: false, opencode_command: null });
  const problem = await installOpencodePlugin(app);
  if (problem) throw new SetupError(problem, "Move that folder away, then run setup again.");
}

/** Every check, each with a one-sentence fix. */
export async function doctor(opts: { agents?: SetupAgent[] } = {}): Promise<Check[]> {
  const checks: Check[] = [];
  const node = Number(process.versions.node.split(".")[0]);
  const used = await setupNode();
  if (used && !existsSync(used)) checks.push({ name: "The Node.js that peerlink uses", ok: false, fix: `${used} is gone (an update or a version switch). Run: ${AGAIN}` });
  checks.push({ name: `Node.js ${process.versions.node}`, ok: node >= 20, fix: `Node.js ${process.versions.node} is too old. Install Node.js 20 or newer from https://nodejs.org.` });
  // (A newer peerlink: the update-check.ts line, as a check that is not ok.)
  const newer = await newerVersion().catch(() => null);
  checks.push({ name: `peerlink ${VERSION}`, ok: newer === null, fix: newer ? updateLine(newer) : undefined });
  const rec = await readRecord();
  // No setup record (setup never ran, or install.json is gone): the agents that setup would connect.
  const found = opts.agents || rec ? [] : (await autoAgents()).agents;
  const agents: SetupAgent[] = opts.agents ?? (rec?.agents as SetupAgent[] | undefined) ?? (found.length ? found : ["claude-code"]);
  for (const a of agents) {
    const v = await AGENT_VERSION[a]();
    const min = AGENT_MIN[a];
    if (!v) checks.push({ name: `${AGENT_NAMES[a]} installed`, ok: false, fix: `${AGENT_NAMES[a]} is not installed. Install it, then run: ${AGAIN}` });
    else checks.push({ name: `${AGENT_NAMES[a]} ${v}`, ok: compareVersions(v, min) >= 0, fix: `${AGENT_NAMES[a]} ${v} is too old for peerlink (it needs ${min} or newer). Update it, then run peerlink again.` });
  }
  let listed = "";
  if (agents.includes("claude-code")) {
    // The old marketplace plugin next to the launcher: two peerlink copies (two helpers, double hooks) in one session.
    listed = await run(claudeBin(), ["plugin", "list"], { timeout: 15000 }).then((r) => r.stdout, () => "");
    checks.push({ name: "Only one peerlink copy in Claude Code", ok: !/peerlink@peerlink(?![\w.-])/.test(listed), fix: "Remove the old peerlink plugin: claude plugin uninstall peerlink@peerlink" });
  }
  checks.push(...(await anywhereChecks(listed)));
  checks.push(...(await identityChecks()));
  const app = rec?.app ?? appDir(VERSION);
  const cli = existsSync(path.join(app, "dist", "cli.js"));
  const whole = cli && ["signal.mjs", "guard.mjs", "hooks.json"].every((f) => existsSync(path.join(app, "claude-plugin", "hooks", f)));
  checks.push({ name: "peerlink installed", ok: whole, fix: cli ? `Some of peerlink's files are missing in ${app}. Run: ${AGAIN}` : `peerlink is not installed on this computer. Run: ${AGAIN}` });
  if (agents.includes("antigravity")) checks.push({ name: "The peerlink plugin in Antigravity CLI", ok: await agyPluginInstalled(), fix: `Antigravity CLI has no peerlink plugin. Run: ${AGAIN}` });
  if (agents.includes("opencode")) {
    const server = await fs.readFile(path.join(opencodePluginDir(), "server.js"), "utf8").catch(() => "");
    checks.push({ name: "The peerlink plugin in OpenCode", ok: isOwnOpencodePart(server) && server.includes(JSON.stringify(pathToFileURL(path.join(app, "dist", "opencode-plugin.js")).href)), fix: `OpenCode has no peerlink plugin of this version. Run: ${AGAIN}` });
  }
  // The peerlink command (terminal commands; every agent starts with its own command).
  if (agents.length) {
    const launcher = rec?.launcher ?? (await launcherFile());
    const exists = existsSync(launcher);
    // Every program named peerlink on PATH against the launcher: another version (first or later), or another program first.
    const programs = await peerlinkPrograms();
    const mine = exists ? await programAt(launcher) : null;
    const version = mine?.version ?? rec?.version ?? VERSION;
    const sameFirst = programs[0] !== undefined && ((programs[0].kind !== "other" && programs[0].version === version) || startsTheInstalled(programs[0], version));
    checks.push({
      name: "The peerlink command",
      ok: exists && (launcherOnPath(launcher) || sameFirst),
      fix: exists ? `Your terminal does not find ${path.dirname(launcher)}. Start peerlink with the full path: ${launcher}` : `The peerlink command is missing. Run: ${AGAIN}`,
    });
    const problem = exists ? programsProblem(programs, { version, kind: "launcher", file: launcher, root: mine?.root ?? null }) : null;
    if (problem) checks.push({ name: "One version of peerlink", ok: false, fix: problem });
    // The second name, looked at again each time (setup looked only once): another program named peer on PATH now, or a
    // file that a shell finds before peerlink's own (a project's file, "." on PATH, on Windows one in the current folder).
    // null in the record: another program was named peer at setup, and setup left it alone.
    const first = firstOnPath("peer");
    const taken = (await foreignPeer(launcher)) ?? (first && !(await ownProgram(first)) ? first : null);
    if (rec && rec.peer === null)
      checks.push(
        taken
          ? { name: "The peer command (not added: another program has that name; peerlink is the name here)", ok: true, fix: "" }
          : { name: "The peer command", ok: false, fix: `No other program is named peer now, so the short name can be added. To add it, run: ${AGAIN}` },
      );
    else if (exists) {
      const peer = rec?.peer ?? peerFile(launcher);
      const own = (await removeable(peer)) === "own";
      checks.push({
        name: "The peer command",
        ok: own && !taken,
        fix: taken
          ? `Another program named peer runs first on this computer (${taken}), so type peerlink in its place. To correct peerlink's texts, run: ${AGAIN}`
          : `The short name peer is missing; peerlink works. To add it, run: ${AGAIN}`,
      });
    }
  }
  return checks;
}

async function identityChecks(): Promise<Check[]> {
  const checks: Check[] = [];
  for (const f of ["contacts.json", "state.json", "endpoints.json"]) {
    await readJson(path.join(peerlinkHome(), f)).catch((e: Error) => checks.push({ name: f, ok: false, fix: e.message }));
  }
  let id = null;
  try {
    id = await loadIdentity();
    checks.push({ name: "Your peerlink keys", ok: Boolean(id), fix: `peerlink is not set up yet. Run: ${AGAIN}` });
  } catch (e) {
    checks.push({ name: "Your peerlink keys", ok: false, fix: (e as Error).message });
  }
  if (id?.relay) {
    const host = new URL(id.relay).host;
    const http = new RelayHttp(id.relay, id);
    await finishKeyChange(id, http).catch(() => "unknown");
    const keys = await http.getKeys(id.code).catch(() => undefined);
    checks.push({
      name: `The peerlink server (${host})`,
      ok: Boolean(keys && keys.sign_pk === id.file.sign_pk),
      fix:
        keys === undefined
          ? `The peerlink server (${host}) cannot be reached. Check the internet connection, then run: peerlink doctor`
          : keys
            ? `The peerlink server (${host}) has other keys for your code ${id.code}: this computer has keys from before a key change (for example from an old backup). Restore a newer backup, or start again with a new code: peerlink uninstall --yes --local, then: ${AGAIN}`
            : `This computer is not signed up with ${host}. Run: ${AGAIN}`,
    });
  }
  return checks;
}

export interface UninstallResult {
  ok: boolean;
  /** Problems, one sentence each with the fix. */
  lines: string[];
  /** Facts that need no action (for example a folder that stays because it holds other files). */
  notes: string[];
  /** Uninstall stopped before it removed anything (or anything more): the lines say why. */
  stopped?: boolean;
  /** The fix of a stop, alone (the lines hold the reason and the fix). */
  fix?: string;
  /** A step line already showed the reason of the stop. */
  shown?: boolean;
}

/** Take peerlink out of the coding agents (all, or only these). Returns the names of the agents that had it. */
async function removeFromAgents(rec: InstallRecord | null, lines: string[], notes: string[], only?: SetupAgent[]): Promise<string[]> {
  const on = (a: SetupAgent): boolean => !only || only.includes(a);
  const removedFrom: string[] = [];
  // Codex: the profile, only when its first line is peerlink's header (else someone else wrote it).
  for (const file of new Set(on("codex") ? [rec?.codex_profile, codexProfilePath()].filter((f): f is string => Boolean(f)) : [])) {
    const text = await fs.readFile(file, "utf8").catch(() => null);
    if (text === null) continue;
    if (text.startsWith(CODEX_PROFILE_HEADER)) {
      await fs.rm(file, { force: true });
      removedFrom.push("Codex");
    } else if (file === rec?.codex_profile) notes.push(`${file} is no longer peerlink's Codex profile, so peerlink did not delete it.`);
  }
  // OpenCode: peerlink's plugin folder; and what peerlink 0.2.6 and older installed (a global plugin, a /peerlink command file).
  if (on("opencode")) {
    if (await removeOpencodePlugin(rec, notes)) removedFrom.push("OpenCode");
    const ocPlugin = rec?.opencode_plugin === true || (rec !== null && rec.agents.includes("opencode") && rec.opencode_plugin === undefined) || (await opencodeGlobalPlugin());
    if (ocPlugin) {
      const r = await runQuiet(opencodeBin(), ["plugin", "remove", PKG_NAME], 120000);
      if (!r.ok && (await opencodeGlobalPlugin())) lines.push(`OpenCode still has the old peerlink plugin. Run: opencode plugin remove ${PKG_NAME}`);
    }
    for (const file of new Set([rec?.opencode_command, opencodeCommandPath()].filter((f): f is string => Boolean(f)))) {
      const text = await fs.readFile(file, "utf8").catch(() => null);
      if (text !== null && isOwnOpencodeCommand(text)) await fs.rm(file, { force: true });
    }
    if (ocPlugin || rec?.agents.includes("opencode")) removedFrom.push("OpenCode");
  }
  // An older version put an extension in Gemini CLI.
  if (!only && (await removeOldGeminiExtension().catch(() => false))) removedFrom.push("Gemini CLI");
  if (on("antigravity"))
    try {
      if (await removeAgyPlugin()) removedFrom.push("Antigravity CLI");
    } catch (e) {
      lines.push(`Antigravity CLI still has the peerlink plugin (${(e as Error).message}). Delete this folder: ${path.join(agyConfigDir(), "plugins", "peerlink")}`);
    }
  // Claude Code: only what peerlink 0.1.0 put there (the launcher sessions need nothing in Claude Code).
  if (on("claude-code")) await removeOldClaudePlugin();
  // [commands anywhere] The prompt filter in Claude Code and Codex (Codex's hooks.json goes back to how it was).
  // (Claude Code sessions that are open now lose their hook files: they are named, with what happens there.)
  const open = on("claude-code") ? await openClaudeSessions().catch(() => []) : [];
  if (on("claude-code") || on("codex")) lines.push(...(await removeAnywhere(only)));
  const openNote = openSessionsNote(open);
  if (openNote) notes.push(openNote);
  if (on("codex") && rec?.agents.includes("codex")) removedFrom.push("Codex");
  if (on("claude-code") && rec?.agents.includes("claude-code")) removedFrom.unshift("Claude Code");
  return [...new Set(removedFrom)];
}

/** `peerlink uninstall --agent <name>`: only these agents leave; the keys, the account and the command stay. */
export async function disconnectAgents(agents: SetupAgent[]): Promise<UninstallResult> {
  const lines: string[] = [];
  const notes: string[] = [];
  await removeFromAgents(await readRecord(), lines, notes, agents);
  if (!lines.length) await forgetAgents(agents);
  return { ok: lines.length === 0, lines, notes };
}

const SERVER_FIX =
  "Check the internet connection, then run: peerlink uninstall. To remove only this computer's part (your account stays on the server), run: peerlink uninstall --yes --local";

const NETWORK_ERROR = /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|timed? ?out|aborted|socket/i;

/**
 * Remove peerlink: the account at the server, the keys, the agent configs, the command and peerlink's files.
 * Order matters: when the server account cannot be deleted, uninstall stops BEFORE it deletes the keys
 * (without them the account could never be deleted later). `--local` removes only this computer's part and
 * never talks to the server. Without install.json, peerlink's entries are found by their markers.
 */
export async function uninstall(opts: { localOnly?: boolean; /** The server also deletes the hashes of the checked mail address. */ forget?: boolean; /** The row that the person chose for why (a total at the server). */ reason?: LeaveReason } = {}): Promise<UninstallResult> {
  const lines: string[] = [];
  const notes: string[] = [];
  const rec = await readRecord();
  // identity.json holds only public data: it names the keychain item even when the keys cannot be read.
  const raw = await readJson<{ code?: unknown; keystore?: unknown }>(identityPath()).catch(() => null);
  let serverDeleted = false;
  // 1. The account at the server.
  if (!opts.localOnly) {
    let id = null;
    try {
      id = await loadIdentity();
    } catch (e) {
      // The identity exists but its keys cannot be read (a sandbox, a locked keychain, a wrong passphrase):
      // then the server account cannot be deleted. Say so and remove nothing, so a later run can finish it.
      return {
        ok: false,
        stopped: true,
        notes,
        lines: [
          `peerlink could not read its keys, so it cannot delete your account from the server. Nothing was removed. Run peerlink uninstall again in a normal terminal. If your keys are really gone, run: peerlink uninstall --yes --local (removes only this computer's part; the server account stays). (${(e as Error).message.split(".")[0]}.)`,
        ],
      };
    }
    if (id?.relay) {
      const ident = id;
      const relay = id.relay;
      const host = new URL(relay).host;
      const failed = await withStep(
        "Deleting your account from the peerlink server…",
        async () => {
          try {
            // A server that takes the connection but never answers must not hang uninstall.
            let timer: NodeJS.Timeout | undefined;
            await Promise.race([
              new RelayHttp(relay, ident).op("unregister", { ...(opts.forget ? { forget: true } : {}), ...(opts.reason ? { reason: opts.reason } : {}) }),
              new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("timed out")), 30_000))),
            ]).finally(() => clearTimeout(timer));
          } catch (e) {
            const m = (e as Error).message;
            if ((e as { code?: unknown }).code === "unknown_code" || /unknown_code|not registered|register first/i.test(m)) return; // already gone
            throw new Error(
              NETWORK_ERROR.test(m)
                ? `The peerlink server (${host}) cannot be reached, so your account could not be deleted. Nothing was removed.`
                : `The peerlink server (${host}) did not delete your account (${m.split("\n")[0]}). Nothing was removed.`,
            );
          }
        },
        () => "Your peerlink account is deleted from the server.",
      ).then(
        () => null,
        (e: Error) => e.message,
      );
      if (failed)
        return {
          ok: false,
          stopped: true,
          // In a terminal the step line already shows the reason; the screen then adds only the fix.
          shown: interactive(),
          fix: SERVER_FIX,
          notes,
          lines: [`${failed} ${SERVER_FIX}`],
        };
      serverDeleted = true;
      // The relay does not know the addresses of this person's chat apps any more: the chat server deletes their sign-in records.
      await endChatAddresses().catch(() => {});
    }
  }
  // 2. The keys. The keychain item is deleted by its name (install.json, or the code in identity.json), so
  // this works without reading the keys. A failure is reported, and nothing more is removed: a later run
  // can then try again (KEY-021: errors are never hidden). The encrypted key file goes with the files below.
  const accounts = new Set<string>();
  if (rec?.keychain?.account) accounts.add(rec.keychain.account);
  if (raw && typeof raw.code === "string" && raw.keystore === "os") accounts.add(keychainAccount(raw.code));
  if (accounts.size) {
    const failed = await withStep(
      "Removing your private keys…",
      async () => {
        for (const a of accounts) await removeKeychainItem(a);
      },
      () => "Your private keys are removed.",
    ).then(
      () => null,
      (e: Error) => e.message,
    );
    if (failed)
      return {
        ok: false,
        stopped: true,
        notes,
        lines: [
          `${serverDeleted ? "Your account is deleted from the server, but peerlink" : "peerlink"} could not remove your private keys from the system password store (${failed}). Nothing else was removed. Unlock the password store, then run: peerlink uninstall --yes --local`,
        ],
      };
  }
  // The background service for closed sessions (service-install.ts): stopped, and nothing of it starts at the next login.
  await removeService().catch(() => ({ removed: false }));
  // 3. The coding agents.
  const s = step("Removing peerlink from your coding agents…");
  const removedFrom = await removeFromAgents(rec, lines, notes).finally(() => s.clear());
  // 4. The peerlink command: only a file with peerlink's marker (never another program's `peerlink`).
  await withStep(
    "Removing the peerlink command…",
    async () => {
      const usual = await launcherFile();
      // Both names, `peerlink` and `peer`: each file only when it has peerlink's marker (another program named peer stays).
      for (const file of new Set([rec?.launcher, usual, rec?.peer, peerFile(rec?.launcher ?? usual), peerFile(usual)].filter((f): f is string => Boolean(f)))) {
        if (rec?.path_entry) await removeFromUserPath(rec.path_entry);
        if ((await removeLauncher(file)) === "foreign" && (file === rec?.launcher || file === rec?.peer)) notes.push(`${file} is not peerlink's launcher any more, so peerlink did not delete it.`);
      }
    },
    () => "The peerlink command is removed.",
  );
  notes.push(...(await removeCompletions(rec ? (rec.completions ?? []) : null)));
  if (removedFrom.length) step("").done(`peerlink is removed from ${removedFrom.join(", ")}.`);
  // 5. peerlink's own files: only the entries peerlink makes; the folder itself only when it is empty then.
  const home = peerlinkHome();
  let left = false;
  let later = false;
  await withStep(
    "Removing peerlink's files…",
    async () => {
      // What is about this person first (the key file too), peerlink's own program last.
      const names = (await fs.readdir(home).catch(() => [] as string[])).filter(isHomeEntry);
      for (const name of names.sort((a, b) => Number(a === "app") - Number(b === "app")))
        await fs.rm(path.join(home, name), { recursive: true, force: true }).catch((e: NodeJS.ErrnoException) => {
          // Windows keeps a library that this command itself uses (the password store). It goes when this command ends.
          if (process.platform !== "win32" || name !== "app" || !/^(EPERM|EACCES|EBUSY)$/.test(e.code ?? "")) throw e;
          removeAfterExit(path.join(home, name), home);
          later = true;
        });
      // The files that this person received (the folder of received files: outside peerlink's own folder).
      await fs.rm(receivedHome(), { recursive: true, force: true }).catch(() => {});
      await fs.rmdir(home).catch((e: NodeJS.ErrnoException) => {
        if (later) return;
        if (e.code === "ENOTEMPTY" || e.code === "EEXIST") left = true;
        else if (e.code !== "ENOENT") throw e;
      });
    },
    () => "peerlink's files are removed.",
  ).catch((e: Error) => lines.push(`peerlink could not remove all of its files in ${home} (${e.message}). Delete that folder yourself.`));
  if (left) notes.push(`${home} stays, because it also holds files that peerlink did not make.`);
  return { ok: lines.length === 0, lines, notes };
}
