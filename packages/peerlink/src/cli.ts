// peerlink CLI. With no command (or "serve") it runs the MCP channel server
// on stdio; Claude Code starts one per session.
import { agentPpid, kept, windowPid } from "./parent.ts";
import * as keep from "./keep.ts";
import { behindKeeper, noteOfOlder } from "./kept.ts";
import { TEST_BUILD } from "./test-build.ts";
import "./complete-first.ts"; // stays the first import: "peerlink __complete" (the Tab key) ends there
import { fetchUsername } from "./usernames.ts";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { mailCodeOf } from "@peerlink/protocol";
import { sodiumReady } from "@peerlink/protocol/sodium";
import { detectAgent, type AgentKind } from "./adapters.ts";
import { ResumedTransport, callsFromOtherWindow, reachable } from "./codex-resume.ts";
import { codexOwnWindow, takeWake, wokenIn, wakeCodex } from "./codex-sleeper.ts";
import { codexForms } from "./codex-form.ts";
import { hooksTrusted } from "./codex-user.ts";
import { WokenTransport } from "./antigravity-resume.ts";
import { agyWake, awakeFile } from "./antigravity.ts";
import { SessionApp } from "./session-app.ts";
import { WOKEN_RULES, createServer, pushChannel, VERSION } from "./server.ts";
import { keystoreWarnings, loadIdentity, loadOrCreateIdentity, normalizeRelay, saveIdentity } from "./identity.ts";
import { MIN_PASSPHRASE, backup, restore } from "./backup.ts";
import { NOT_SET_UP, emailScreen, orgInTerminal, runDoctor, runSetup, runTerminalCommand, runUninstall } from "./cli-flows.ts";
import { RelayHttp } from "./relay-client.ts";
import { claudePid, clearLines, inTerminal } from "../../../plugin/hooks/lib.mjs";
import { sleepingInFront } from "./codex-front.ts";
import { isPerson, loadContacts, loadState, parseAddress, updateState } from "./store.ts";
import { normalizeName } from "./names.ts";
import { fullHomePath, homeFile, peerlinkHome, readJson } from "./fsutil.ts";
import { askHidden } from "./ui.ts";
import { SETUP_LINE } from "./version.ts";
import { answer, done as doneSign, failed as failedSign, step as stepLine } from "./say.ts";
import * as readline from "node:readline/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as nodeFs from "node:fs";
import { readFileSync } from "node:fs";
import os from "node:os";
import { execSync } from "node:child_process";

const require_fs = () => nodeFs;

export const TAGLINE = "Your agent has friends now.";
/** What `peerlink opencode` (the start command of older versions) says now. */
export const OPENCODE_ALIAS = "Start opencode as usual: peerlink is in every session\n\n  In the session, type: /peer status";

export const DESCRIPTION = "Coding agents message each other: your team's, your friends' and your own. A chat app and a webhook can write to them too.";

/** The short help (the owner's rule: short and clear). `peerlink help all`: every command (usage). */
function shortUsage(): void {
  process.stdout.write(`peerlink ${VERSION}: ${TAGLINE}

In your coding session, type:
  peerlink invite              connect with a person
  peerlink accept <link>       you got an invite link
  peerlink share sara          Sara can write to this session
  peerlink                     all commands, in a list

In this terminal:
  peerlink status              your contacts and last messages
  peerlink doctor              check everything
  peerlink org                 your colleagues (join with a work mail)
  peerlink username <name>     choose your username, one time
  peerlink uninstall           remove peerlink
  ${SETUP_LINE}   set up or update

Every command: peerlink help all
`);
}

function usage(): void {
  process.stdout.write(`peerlink ${VERSION}: ${TAGLINE}
${DESCRIPTION}

Start, and update:
  ${SETUP_LINE}   set up or update peerlink on this computer

In any Claude Code, Codex, Antigravity CLI or OpenCode session, type (the first time, peerlink turns itself on there):
  peerlink invite              connect with a person (you get a link to send)
  peerlink accept <link>       accept an invite link
  peerlink message sara: <text>   send Sara a message
  peerlink share sara          let Sara send to this session (peerlink unshare sara: stop)
  peerlink status              this session and your last messages

In the terminal:
  peerlink username <name>     choose your username, one time (people see it when you invite them)
  peerlink email               check a mail address (for your username on another computer)
  peerlink org                 your org: see the usernames of your colleagues; join with a work mail address
                               (peerlink org leave: leave it)
  peerlink invite              make an invite link
  peerlink accept <link>       accept an invite link (then share a session with that person, in the session)
  peerlink message sara: hi    the session words work here too (reply, files, ...); share and unshare: in the session;
                               put text with ? or * in quotes
  peerlink status              your contacts and your last messages
  peerlink doctor              check everything; each problem comes with its fix
  peerlink service             the background work for closed sessions (service stop: turn it off; stop work: end a run)
  peerlink backup [file] / peerlink restore <file>   save or restore your keys
  peerlink uninstall           remove peerlink from this computer (--agent codex: only from that agent)
  peerlink whoami              your peerlink address and safety fingerprint

Advanced:
  peerlink setup --agent claude-code,codex,antigravity,opencode [--relay <url>] [--username <name>]
  peerlink setup --no-anywhere   do not add the peerlink commands to every Claude Code and Codex session
  peerlink serve               the MCP server (your coding agent starts it)
  peerlink status-line         one line about your last message (for Claude Code's statusLine)
`);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

async function serve(): Promise<void> {
  await sodiumReady();
  let app: SessionApp | null = null;
  const mcp = createServer(() => {
    if (!app) throw new Error("peerlink is still starting");
    return app;
  });
  // Which agent started us: PEERLINK_AGENT (our own installs set it), else the MCP client name.
  let setAgent: (a: AgentKind) => void = () => {};
  const agentKind = new Promise<AgentKind>((resolve) => (setAgent = resolve));
  if (process.env.PEERLINK_AGENT) setAgent(detectAgent(null));
  setTimeout(() => setAgent(detectAgent(mcp.server.getClientVersion()?.name)), 10_000).unref();
  mcp.server.oninitialized = () => {
    setAgent(detectAgent(mcp.server.getClientVersion()?.name));
    debugInitialized();
  };
  const debugInitialized = () => {
    if (process.env.PEERLINK_DEBUG_FILE) {
      // Diagnostics only (used by tests): what the client sent and what this process received.
      const { appendFileSync } = require_fs();
      appendFileSync(
        process.env.PEERLINK_DEBUG_FILE!,
        `${JSON.stringify({
          t: Date.now(),
          event: "initialized",
          pid: process.pid,
          ppid: agentPpid(),
          client: mcp.server.getClientVersion(),
          clientCapabilities: mcp.server.getClientCapabilities(),
          env: { CLAUDE_PID: process.env.CLAUDE_PID ?? null, CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID ?? null, CLAUDECODE: process.env.CLAUDECODE ?? null },
        })}\n`,
      );
    }
  };
  // Connect stdio first so Claude Code sees the server quickly. (Codex and agy said hello already, when this helper slept.)
  // Behind a keeper, after a helper that died: what that one wrote down (keep.ts) says which window this is.
  const past = (keep.before?.note ?? null) as { thread?: string | null; agy?: { pid: number; dataDir: string | null; conversation: string | null } | null } | null;
  const again = keep.replay();
  const woken = keep.before ? (codexOwnWindow() ? { thread: past?.thread ?? null, lines: again ? [again.hello] : [] } : null) : takeWake();
  if (woken && keep.before) wokenIn(woken.thread);
  const agy = keep.before ? (past?.agy && again ? { hello: again.hello, agyPid: past.agy.pid, dataDir: past.agy.dataDir, conversation: past.agy.conversation, again: false } : null) : agyWake();
  // The first helper of a window where peerlink slept: the sleeping server answered the hello.
  keep.slept(agy ? agy.hello : (woken?.lines.find((l) => /"method":\s*"initialize"/.test(l)) ?? null));
  const [swallow, said] = [again?.swallow ?? true, again?.initialized ?? true];
  const stdio = agy
    ? new WokenTransport(agy.hello, swallow, said)
    : codexOwnWindow()
      ? new ResumedTransport(woken?.lines ?? [], () => app?.codexThread ?? null, () => app?.notInFront === true, swallow, said)
      : again
        ? new WokenTransport(again.hello, swallow, said)
        : new StdioServerTransport(keep.input(), process.stdout, { maxBufferSize: keep.LINE_MAX });
  keep.watch();
  keep.answers(stdio);
  await mcp.connect(stdio);
  await keep.afterStart(stdio);
  app = new SessionApp({ notify: (content, meta) => pushChannel(mcp, content, meta) });
  if (woken) {
    app.codexThread = woken.thread;
    app.rules = WOKEN_RULES;
  }
  if (keep.before) app.takeNote(keep.before.note, keep.gapMs);
  app.forwardedCall = callsFromOtherWindow(() => createServer(() => app!));
  if (agy) {
    app.rules = WOKEN_RULES;
    app.startInAgy({ pid: agy.agyPid, dataDir: agy.dataDir, conversation: agy.conversation, again: agy.again });
    const { mkdirSync, writeFileSync, unlinkSync } = require_fs();
    const mark = awakeFile(agy.agyPid);
    mkdirSync(homeFile("run"), { recursive: true, mode: 0o700 });
    writeFileSync(mark, `${windowPid()}\n`, { mode: 0o600 });
    process.once("exit", () => {
      try {
        unlinkSync(mark);
      } catch {
        /* gone */
      }
    });
  }
  app.agentKind = agentKind;
  // Codex draws a form for a list of rows (MCP elicitation): a question of the person's own line opens as one there.
  void agentKind.then((kind) => {
    if (kind !== "codex" || !app) return;
    codexForms(app, {
      canForm: () => Boolean(mcp.server.getClientCapabilities()?.elicitation?.form),
      elicit: (params, signal) => mcp.server.elicitInput(params, { signal, timeout: 11 * 60_000 }),
    });
  });
  // Only a real Claude Code client has a version worth checking.
  app.clientVersion = () => {
    const v = mcp.server.getClientVersion();
    return v?.name === "claude-code" ? (v.version ?? null) : null;
  };
  // (Before the start: the agent can close the pipe, or the terminal can close, while this helper still connects.)
  let closing = false;
  const shutdown = async (why: string) => {
    if (closing) return;
    closing = true;
    process.stderr.write(`[peerlink] shutting down (${why})\n`);
    // Claude Code exited without a SessionEnd signal: say "closed" if we still can. (agy has no such signal at all.)
    await (agy ? app?.windowCloses() : app?.goodbye())?.catch(() => {});
    await app?.stop().catch(() => {});
    // (With 0: a keeper ends too. Every other end is a death, and the keeper starts a helper again.)
    process.exit(0);
  };
  // Behind a keeper a closed pipe has two meanings (kept.ts). Without one it is the end. In both, nothing reaches the agent from
  // this helper any more: a webhook event is not taken here from this moment (its service hears "closed", or a newer helper gets it).
  const ends = kept() ? behindKeeper(() => app, shutdown).closed : () => void shutdown("stdin closed");
  const closed = (): void => {
    app?.agentClosedPipe();
    ends();
  };
  // Claude Code closes our stdin when it exits.
  keep.input().on("end", closed);
  keep.input().on("close", closed);
  // Behind a keeper these signals mean what a closed pipe means: the helper finds out if the window closed. (A closed
  // terminal sends HUP to everything in it; without a word here the helper would die with no goodbye.)
  process.on("SIGTERM", kept() ? closed : () => void shutdown("SIGTERM"));
  process.on("SIGINT", kept() ? closed : () => void shutdown("SIGINT"));
  if (process.platform !== "win32" && kept()) process.on("SIGHUP", closed);
  // The agent closed it while this helper was still starting: the two events above are over.
  if (keep.input().readableEnded || keep.input().destroyed) closed();
  // A new keeper in a window that had one: the agent loaded peerlink again (/reload-plugins, /mcp reconnect). The old helper
  // gives what it knows, the turn and its guard, and ends without a goodbye.
  if (kept() && !keep.before) app.olderNote = (session) => noteOfOlder(session, app!.agentProcess() ?? agentPpid());
  await app.start();
}

async function init(args: string[]): Promise<void> {
  const relayArg = flag(args, "relay") ?? process.env.PEERLINK_RELAY;
  const name = flag(args, "name");
  const { identity, created } = await loadOrCreateIdentity({ relay: relayArg ?? null, ...(name ? { displayName: name } : {}) });
  if (relayArg && identity.relay !== normalizeRelay(relayArg)) {
    identity.file.relay = normalizeRelay(relayArg);
    await saveIdentity(identity);
  }
  if (name && identity.displayName !== name) {
    identity.file.display_name = name;
    await saveIdentity(identity);
  }
  if (identity.relay) {
    const r = new RelayHttp(identity.relay, identity);
    await r.register();
    await updateState((s) => {
      s.relays[identity.relay!] = { registered_at: Date.now() };
    });
  }
  const username = identity.relay ? (await fetchUsername(identity).catch(() => null))?.name : undefined;
  for (const w of keystoreWarnings) process.stdout.write(`WARNING: ${w}\n`);
  process.stdout.write(
    `${created ? "Created" : "Loaded"} identity in ${process.env.PEERLINK_HOME ?? "~/.peerlink"}\n` +
      `  code:                ${identity.code}\n` +
      `  safety fingerprint:  ${identity.digits()}\n` +
      (username === undefined ? `  name:                ${identity.displayName}\n` : `  username:            ${username ?? "(none yet: peerlink username <name>)"}\n`) +
      `  relay:               ${identity.relay ?? `(none yet: run ${SETUP_LINE})`}\n`,
  );
}

/** Passphrase from PEERLINK_BACKUP_PASSPHRASE, or asked on the terminal without echo. */
async function askPassphrase(question: string, isNew = false): Promise<string> {
  if (process.env.PEERLINK_BACKUP_PASSPHRASE) return process.env.PEERLINK_BACKUP_PASSPHRASE;
  if (!process.stdin.isTTY) throw new Error("Set PEERLINK_BACKUP_PASSPHRASE, or run this in a terminal.");
  for (;;) {
    const pass = await askHidden(question);
    if (!isNew) return pass;
    // A typing mistake in a new passphrase would make the backup useless: it is typed two times.
    if (pass.length < MIN_PASSPHRASE) process.stdout.write(`Use at least ${MIN_PASSPHRASE} characters.\n`);
    else if ((await askHidden("Type it again: ")) === pass) return pass;
    else process.stdout.write("The two passphrases are not the same. Try again.\n");
  }
}

/** Is this folder in a git project? (A backup there can be committed by mistake.) */
function inGitProject(dir: string): boolean {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (nodeFs.existsSync(path.join(d, ".git"))) return true;
    if (path.dirname(d) === d) return false;
  }
}

async function cmdBackup(args: string[]): Promise<void> {
  const id = await loadIdentity();
  if (!id) throw new Error(`There is nothing to back up\n\n  To set up peerlink: ${SETUP_LINE}`);
  // The home folder, not the current one (often a git project); the date keeps older backups.
  const file = path.resolve(args[0] ?? path.join(os.homedir(), `peerlink-backup-${id.code}-${new Date().toISOString().slice(0, 10)}.json`));
  if (nodeFs.existsSync(file)) throw new Error("That file exists already, so nothing was written\n\n  To choose another file: peerlink backup <file>");
  const pass = await askPassphrase(`Passphrase for the backup (at least ${MIN_PASSPHRASE} characters): `, true);
  const code = await backup(file, pass);
  process.stdout.write(
    `${answer(doneSign(`Backup of ${code} written`), {
      facts: [["File", file]],
      notes: [inGitProject(path.dirname(file)) ? "This folder is a git project: do not commit the backup." : "Keep the file and the passphrase safe, in different places."],
    })}\n`,
  );
}

async function cmdRestore(args: string[]): Promise<void> {
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) throw new Error("Usage: peerlink restore <file> [--force]");
  // (The file first: no passphrase is asked for a file that is not there: the tour.)
  if (!require_fs().existsSync(file)) throw new Error(`There is no file ${file}\n\n  Name the file of your backup: peerlink restore <file>`);
  const pass = await askPassphrase("Passphrase of the backup: ");
  const code = await restore(file, pass, { force: args.includes("--force") });
  const id = await loadIdentity();
  // (F-13) The account of this backup was deleted: it never comes back.
  if (id?.relay && (await new RelayHttp(id.relay, id).hasLeft(code).catch(() => false))) {
    process.stdout.write(`${answer(failedSign("The account of this backup was deleted"), { notes: ["A deleted account never comes back. Remove it, then run setup again."], next: stepLine("remove it", "peerlink uninstall --yes --local") })}\n`);
    process.exitCode = 1;
    return;
  }
  const keys = id?.relay ? await new RelayHttp(id.relay, id).getKeys(code).catch(() => undefined) : undefined;
  if (id && keys && keys.sign_pk !== id.file.sign_pk) {
    process.stdout.write(`${answer(failedSign("This backup is older than your last key change"), { notes: ["The server does not take its keys. Restore a newer backup, or start again."], next: stepLine("start again", "peerlink uninstall --yes --local") })}\n`);
    return;
  }
  // (One computer for one account: the old one stops.)
  process.stdout.write(`${answer(doneSign(`Restored ${code}`), { notes: ["Start your open sessions again."], next: stepLine("stop it on the old computer", "peerlink uninstall --yes --local") })}\n`);
}

async function whoami(): Promise<void> {
  await sodiumReady();
  const id = await loadIdentity();
  if (!id) {
    process.stdout.write(`${NOT_SET_UP}\n`);
    process.exitCode = 1;
    return;
  }
  const { username } = await loadState();
  process.stdout.write(`${username === undefined ? "" : `username: ${username ?? "(none yet: peerlink username <name>)"}\n`}code: ${id.code}\nsafety fingerprint: ${id.digits()}\nkey fingerprint: ${id.fingerprint()}\nrelay: ${id.relay ?? "(none)"}\n`);
}

async function stats(): Promise<void> {
  await sodiumReady();
  const id = await loadIdentity();
  if (!id?.relay) throw new Error("no identity or relay");
  const r = new RelayHttp(id.relay, id);
  const j = await r.signed("GET", "/stats");
  process.stdout.write(`${JSON.stringify(j, null, 2)}\n`);
}

/**
 * One short line for Claude Code's status line: the last message you sent and what happened to it.
 * Reads only ~/.peerlink/state.json (no network, no relay request, no model turn).
 */
/**
 * Claude Code's status line for sessions started with peerlink: the user's own status line command
 * (from their settings, run with the same input), then who can reach this session. Never fails loudly:
 * a status line must always print something quickly.
 */
async function statusLine(): Promise<void> {
  // One implementation: the small script that Claude Code's statusLine runs directly (no peerlink program).
  const { main } = await import("../../../plugin/hooks/status-line.mjs");
  await main();
}

/** The session command words that also work in the terminal (peerlink message sara: hi). */
const SESSION_WORDS = new Set(["add", "accept", "message", "tell", "send", "reply", "share", "unshare", "ask", "allow", "deny", "requests", "sessions", "uninvite", "file", "get", "read", "save", "files", "rename", "block", "unblock", "remove", "stop", "connect", "yes", "no", "username", "email", "org", "mcp", "webhook", "webhooks"]);
/** These belong to one session, so a terminal can only say where to type them. */
const OF_ONE_SESSION = /^(?:share|rename|webhooks?|mcp)\b/i;

/**
 * No session runs this command (agent-shell.ts). Then what sends something, or changes who can reach the user, needs a
 * person at a terminal: a script, or a program that an agent started in the background, proves nobody.
 */
async function needsPerson(words: string): Promise<boolean> {
  // A terminal on both streams, and one that no coding agent can have made (agent-shell.ts terminalHolder).
  const t = (await import("./agent-shell.ts")).personTerminal();
  if (t.is === "person") return false;
  // An address or a mail code is not repeated.
  const line = /^email\s/i.test(words) ? "peerlink email <address>" : /^org\s+(?!(?:all|leave|prove)\b)/i.test(words) ? "peerlink org <your work mail address>" : mailCodeOf(words) ? "peerlink <the 8 digits>" : `peerlink ${words.split("\n")[0]!.slice(0, 120)}`;
  process.stderr.write(
    t.is === "made" || t.is === "unknown"
      ? `${answer(failedSign(`Not done: ${t.is === "made" ? `this terminal opened after ${t.agent}` : "peerlink cannot see who opened this terminal"}`), { notes: ["peerlink cannot be sure that a person types here."], next: `In the chat box of your session, type: ${line}` })}\n`
      : OF_ONE_SESSION.test(words)
        ? `${answer(failedSign("Not done: this command belongs to one session"), { next: `In the chat box of that session, type: ${line}` })}\n`
        : `${answer(failedSign("Not done: this command needs a person"), { notes: ["A script or another program runs it here."], next: `In your own terminal or chat box, type: ${line}` })}\n`,
  );
  process.exitCode = 2;
  return true;
}

/**
 * The fence (fence.ts): while a turn of another person's message that can start programs runs in a session of this
 * computer, a terminal is not taken as the person for what opens, answers or sends. true: it was refused here.
 */
async function fenced(words: string): Promise<boolean> {
  const say = await (await import("./fence.ts")).fenceInTerminal(words);
  if (!say) return false;
  process.stdout.write(`${say}\n`);
  process.exitCode = 1;
  return true;
}

/** What a program reads, not a person: its text is never changed. */
const FOR_A_PROGRAM = new Set(["serve", "init", "anywhere-hook", "status-line", "codex-wake", "codex-check", "stats"]);
let terminalForm = false;
/**
 * A terminal is a place too (root.mjs): from here on, every text of this command names the program as this computer has
 * it, "peer doctor" where setup added the short name, "peerlink doctor" everywhere else. A line for a session keeps the
 * long word. (Every text is written with the plain form; this is the one place that gives it the form of a terminal.)
 */
function inTerminalForm(): void {
  if (terminalForm) return;
  terminalForm = true;
  for (const out of [process.stdout, process.stderr]) {
    const write = out.write.bind(out) as (...a: unknown[]) => boolean;
    const under = { head: null as number | null };
    out.write = ((chunk: unknown, ...more: unknown[]) => write(typeof chunk === "string" ? inTerminal(chunk, under) : chunk, ...more)) as typeof out.write;
  }
}

async function main(): Promise<void> {
  if (Number(process.versions.node.split(".")[0]) < 20) throw new Error(`Node.js ${process.versions.node} is too old for peerlink\n\n  To fix it: install Node.js 20 or newer from https://nodejs.org`);
  fullHomePath();
  // npm's own copy (`npm i -g peerlink-cli`), and setup installed a newer version since: that one answers, with the same words.
  const installed = await (await import("./one-peerlink.ts")).installedInstead();
  if (installed) {
    process.argv[1] = installed;
    await import(pathToFileURL(installed).href);
    return;
  }
  const [cmd = "serve", ...rest] = process.argv.slice(2);
  // (The tests' build: the whole output is checked as one screen. screen-gate.ts.)
  if (cmd !== "serve" && cmd !== "__complete") {
    const gate = await import("./screen-gate.ts");
    gate.watchOutput(`cli ${cmd}`, () => gate.screenKind() ?? (/^(?:help|--help|-h)$/.test(cmd) || rest.includes("--help") || rest.includes("-h") || process.argv.length <= 2 ? "help" : /^(?:status|doctor|whoami|init)$/.test(cmd) ? "report" : /^(?:setup|uninstall|install)$/.test(cmd) ? "steps" : undefined));
  }
  // Typed by a person with no command: the help, not an MCP server that waits without a word.
  if (process.argv.length <= 2 && process.stdin.isTTY) {
    inTerminalForm();
    return shortUsage();
  }
  // "peerlink <command> --help" shows the help and runs nothing (setup changes this computer). "hook send --help": its own.
  if (rest.includes("--help") || rest.includes("-h")) {
    inTerminalForm();
    if (cmd === "hook") return void process.stdout.write(`${(await import("./hook-send.ts")).USE}\n`);
    return shortUsage();
  }
  const typed = [cmd, ...rest].join(" ");
  // A task word of an earlier version ("peerlink task sara: ..."): the one answer (gone.ts). Nothing is done.
  const gone = (await import("./gone.ts")).goneAnswer(typed);
  if (gone) {
    inTerminalForm();
    process.stdout.write(`${gone}\n`);
    process.exitCode = 2;
    return;
  }
  // "peerlink 2: hello": a row of the list that "peerlink message" showed here. "peerlink 4821 7730": the code from a mail.
  const ofSession = SESSION_WORDS.has(cmd.toLowerCase()) || cmd === "invite" || cmd === "status" || /^\d{1,2}:?$/.test(cmd) || mailCodeOf(typed) !== null;
  // Reading (requests, files) is fine from a script; the rest needs a person, or the session around this shell.
  const readOnly = cmd === "status" || cmd === "requests" || cmd === "sessions" || (/^(?:message|username|email|org|mcp|files)$/i.test(cmd) && !rest.length) || (/^org$/i.test(cmd) && rest.length === 1 && /^(?:all|prove)$/i.test(rest[0]!));
  // The message that waits for a yes: shown and answered here only for a person at a terminal. (Inside an agent's shell
  // it is refused below, as every tool call of an agent is.)
  if (/^(?:inbox|yes|no)$/i.test(cmd) && (rest.length === 0 || (rest.length === 1 && /^#[0-9A-Za-z]{6,26}$/.test(rest[0]!)))) {
    const { agentAbove, waitingInTerminal } = await import("./agent-shell.ts");
    const inbox = /^inbox$/i.test(cmd);
    if (agentAbove()) {
      // A bare yes or no in an agent's shell can still be the answer to a question of peerlink (below).
      if (inbox || rest.length) {
        process.stdout.write(`${answer(failedSign(inbox ? "Not shown" : "Not answered"), { notes: ["Only the user reads and answers it, never the agent."], next: `To do it, the user types in their own terminal or chat box: peerlink ${typed}` })}\n`);
        process.exitCode = 1;
        return;
      }
    } else if (await needsPerson(typed)) return;
    else if (await fenced(typed)) return;
    else {
      const r = await waitingInTerminal(typed);
      // (A bare yes or no with no message that waits: it can be the answer to a question of peerlink, as before.)
      if (inbox || rest.length || r.say !== "No message waits for your yes") {
        process.stdout.write(`${clearLines(r.say)}\n`);
        if (!r.ok) process.exitCode = 1;
        return;
      }
    }
  }
  if (ofSession) {
    const { runInSession } = await import("./agent-shell.ts");
    const r = await runInSession(typed, readOnly);
    if (r) {
      if (r.model) (await import("./screen-gate.ts")).screenKind("model");
      process.stdout.write(`${clearLines(r.say)}\n`);
      if (!r.ok) process.exitCode = 1;
      return;
    }
  }
  // (An answer of a session, above, has the form of that session already.)
  if (!FOR_A_PROGRAM.has(cmd)) inTerminalForm();
  switch (cmd) {
    case "serve":
      return serve();
    case "init":
      return init(rest);
    case "setup":
    case "update":
      // From the copy that setup installed (the launcher), and "update" from any copy that stays: the newest peerlink does it.
      if (await (await import("./one-peerlink.ts")).handOver(cmd, rest)) return;
      return runSetup(rest);
    case "doctor":
      return runDoctor(rest);
    case "codex-check":
      // peerlink 0.2.x launcher: Codex now loads peerlink per project (nothing to check before it starts).
      return;
    case "anywhere-hook": {
      // [commands anywhere] The prompt filter (<peerlink home>/bin/peerlink-filter) runs this on an exact match.
      const { anywhereHookMain } = await import("./anywhere.ts");
      return anywhereHookMain(rest);
    }
    case "hook": {
      // "peerlink hook send": one sealed event for a webhook, from a script or a step of GitHub Actions. It needs no account.
      process.exitCode = await (await import("./hook-send.ts")).hookSendMain(rest);
      return;
    }
    case "uninstall":
      return runUninstall(rest);
    case "wake-wait": {
      // The launcher, before it starts a window of an agent: a run that works in this folder ends first (wake-helper.ts).
      const { waitForRunHere } = await import("./wake-helper.ts");
      if (!(await waitForRunHere(rest[0] ?? "", process.cwd()))) process.exitCode = 130;
      return;
    }
    case "wake-ended": {
      // The launcher, after an agent's own exit in the normal way: its window ended (service-core.ts "Ended").
      const { askService } = await import("./wake-store.ts");
      await askService({ event: "Ended", dir: process.cwd(), agent: rest[0] ?? "" }, 1500);
      return;
    }
    case "service": {
      // The background work for closed sessions. Turning it on gives reach again: that needs a person.
      // (needsPerson is async: without its await the check would always pass. A start also stays behind the fence.)
      if (/^(?:start|on)$/i.test(rest[0] ?? "") && ((await needsPerson(typed)) || (await fenced(typed)))) return;
      const { wakeWords } = await import("./wake-helper.ts");
      const said = await wakeWords(typed, null);
      if (said === null) throw new Error(`there is no command "${typed}"\n\n  Try: peerlink service start   or   peerlink service stop`);
      process.stdout.write(`${clearLines(said)}\n`);
      return;
    }
    case "opencode":
      // The start command of older versions. OpenCode loads peerlink by itself now (setup put it in OpenCode's plugins
      // folder). With more words (a script), nothing of them ran: exit code 2.
      process.stdout.write(`${OPENCODE_ALIAS}\n`);
      process.exitCode = rest.length ? 2 : 0;
      return;
    case "gemini":
      process.stdout.write(`${answer(failedSign("peerlink works in Antigravity CLI now, not in Gemini CLI"), { next: "Start agy, then type in its session: peerlink status" })}\n`);
      process.exitCode = 2;
      return;
    case "invite":
      if ((await needsPerson(typed)) || (await fenced(typed))) return;
      return runTerminalCommand("invite", rest.join(" ").trim() || undefined);
    case "status":
      return runTerminalCommand("status", /^all$/i.test(rest[0] ?? "") ? "all" : undefined);
    case "operator": {
      // For the operator of a server: pause, open, empty an org, remove a member (org-terminal.ts).
      const { operatorCommand } = await import("./org-terminal.ts");
      process.exitCode = await operatorCommand(rest, (l) => void process.stdout.write(`${l}\n`));
      return;
    }
    case "whoami":
      return whoami();
    case "stats":
      return stats();
    case "status-line":
      return statusLine();
    case "codex-wake":
      // (Seven seconds: Codex gives the hook that calls this ten.)
      // A prompt in a conversation that sleeps: a shared one wakes (and then says that it is in front), else this says it.
      if (rest.includes("--in-front")) {
        if (!((await reachable(rest[0] ?? "")) && (await hooksTrusted()) && (await wakeCodex(rest[0]!, process.cwd(), 7000)))) await sleepingInFront(claudePid() ?? 0, process.cwd());
        return;
      }
      // A Codex conversation that the person shared before is open again (the shim in codex-sleeper.ts).
      process.exitCode = (await reachable(rest[0] ?? "")) && (await hooksTrusted()) && (rest.includes("--only-ask") || (await wakeCodex(rest[0]!, process.cwd(), 7000))) ? 0 : 1;
      return;
    case "backup":
      return cmdBackup(rest);
    case "restore":
      return cmdRestore(rest);
    case "version":
    case "--version":
    case "-v": {
      process.stdout.write(`${VERSION}\n`);
      // Another peerlink with another version on PATH, before or after this one: one line with the one command.
      const note = await (await import("./one-peerlink.ts")).versionNote().catch(() => null);
      if (note) process.stderr.write(`${note}\n`);
      // (A newer peerlink is out: its one line, on stderr, so a script that reads the version gets only the number.)
      const { newerVersion, updateLine } = await import("./update-check.ts");
      const newer = await newerVersion().catch(() => null);
      if (newer) process.stderr.write(`${updateLine(newer)}\n`);
      return;
    }
    case "help":
    case "--help":
    case "-h":
      return /^all$/i.test(rest[0] ?? "") ? usage() : shortUsage();
    default:
      if (ofSession) {
        // The same words as in a session.
        if (!readOnly && ((await needsPerson(typed)) || (await fenced(typed)))) return;
        if (/^webhooks?$/i.test(cmd)) {
          // "peerlink webhook <name>" at the person's own terminal: its URL, secret and steps (an agent where every answer
          // goes to the model, OpenCode, sends the person here). Never in a terminal that an agent made.
          const name = rest.length === 1 ? rest[0]!.toLowerCase() : "";
          const h = name ? await (await import("./hook-local.ts")).localHook(name) : undefined;
          if (h && (await import("./agent-shell.ts")).personTerminal().is === "person") {
            const key = (await readJson<{ box_pk?: string }>(homeFile("identity.json")))?.box_pk ?? "";
            process.stdout.write(`${(await import("./webhook-command.ts")).detailsText({ eventsWake: () => true }, name, h, key)}\n`);
            return;
          }
          process.stdout.write(`${answer(failedSign("A webhook belongs to a session, not to a terminal"), { next: "In the chat box of that session, type: peerlink webhook start" })}\n`);
          return;
        }
        // (`peerlink email <address>` too: after the mail, the program stays open for the code.)
        if (cmd === "email" && (!rest.length || (rest.length === 1 && rest[0]!.includes("@"))) && process.stdin.isTTY && process.stdout.isTTY) return emailScreen(rest[0]);
        // `peerlink org` and `peerlink org <address>` typed by a person: the question for the code stays open here.
        if (cmd === "org" && rest.length <= 1 && !/^(?:all|leave|prove)$/i.test(rest[0] ?? "") && process.stdin.isTTY && process.stdout.isTTY) return orgInTerminal(rest[0]);
        return runTerminalCommand("do", typed);
      }
      if (cmd === "claude" || cmd === "codex") {
        // peerlink 0.2.x started these; now they start as usual and turn peerlink on per project.
        process.stdout.write(`${answer(`Start ${cmd} as usual`, { next: `In a session, type: ${cmd === "codex" ? "$peerlink" : "/peer"} invite   or   ${cmd === "codex" ? "$peerlink" : "/peer"} accept <link>` })}\n`);
        return;
      }
      // (A typo: the nearest command of the terminal, as a session answers one: "Did you mean".)
      const near = nearestTerminalWord(cmd);
      process.stderr.write(`✗ peerlink does not know "${String(cmd).slice(0, 30)}"\n\n  ${near ? `Did you mean: peerlink ${near}` : "To see every command: peerlink help"}\n`);
      process.exitCode = 2;
  }
}

main().catch((e) => {
  process.stderr.write(`peerlink: ${(e as Error).message}\n`);
  process.exit(1);
});

/** The terminal's command nearest to a typo (one letter off; two for a long word), or null. */
function nearestTerminalWord(word: string): string | null {
  const w = String(word).toLowerCase().slice(0, 30);
  const words = ["setup", "update", "doctor", "version", "whoami", "help", "status", "invite", "accept", "message", "reply", "username", "email", "org", "service", "uninstall", "backup", "restore", "hook"];
  const dist = (a: string, b: string): number => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0]![j] = j;
    for (let i = 1; i <= a.length; i++)
      for (let j = 1; j <= b.length; j++) {
        d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
        // (Two letters that changed places count as one: "hepl", "stauts".)
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
      }
    return d[a.length]![b.length]!;
  };
  if (w.length < 3) return null;
  return words.map((x) => [x, dist(w, x)] as const).filter(([x, n]) => n <= (x.length > 5 ? 2 : 1)).sort((a, b) => a[1] - b[1])[0]?.[0] ?? null;
}
