// peerlink CLI. With no command (or "serve") it runs the MCP channel server
// on stdio; Claude Code starts one per session.
import "./complete-first.ts"; // stays the first import: "peerlink __complete" (the Tab key) ends there
import { fetchUsername } from "./usernames.ts";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { mailCodeOf } from "@peerlink/protocol";
import { sodiumReady } from "@peerlink/protocol/sodium";
import { detectAgent, type AgentKind } from "./adapters.ts";
import { SessionApp } from "./session-app.ts";
import { createServer, pushChannel, VERSION } from "./server.ts";
import { keystoreWarnings, loadIdentity, loadOrCreateIdentity, normalizeRelay, saveIdentity } from "./identity.ts";
import { MIN_PASSPHRASE, backup, restore } from "./backup.ts";
import { emailScreen, runDoctor, runSetup, runTerminalCommand, runUninstall } from "./cli-flows.ts";
import { RelayHttp } from "./relay-client.ts";
import { isPerson, loadContacts, loadState, parseAddress, updateState } from "./store.ts";
import { normalizeName } from "./names.ts";
import { fullHomePath, homeFile, peerlinkHome, readJson } from "./fsutil.ts";
import { askHidden } from "./ui.ts";
import { LEVELS, LEVEL_HELP, readApproval, updateApproval, type Level } from "../../../plugin/hooks/approval.mjs";
import * as readline from "node:readline/promises";
import path from "node:path";
import * as nodeFs from "node:fs";
import { readFileSync } from "node:fs";
import os from "node:os";
import { execSync } from "node:child_process";

const require_fs = () => nodeFs;

export const TAGLINE = "Sessions that talk. And listen.";
export const DESCRIPTION = "Your coding sessions message each other, and any API or webhook can wake one up. Every message gets a receipt.";

function usage(): void {
  process.stdout.write(`peerlink ${VERSION}: ${TAGLINE}
${DESCRIPTION}

Start:
  npx -y peerlink-cli setup       set up peerlink on this computer (once)

In any Claude Code or Codex session, type (the first time in a project, peerlink turns itself on there):
  peerlink invite              connect with a person (you get a link to send)
  peerlink accept <link>       accept an invite link
  peerlink message sara: <text>   send Sara a message
  peerlink share with sara     let Sara send to this session (peerlink unshare sara: stop)
  peerlink status              this session and your last messages

OpenCode and Gemini CLI, for now:
  peerlink opencode | gemini   start that agent with peerlink

In the terminal:
  peerlink username <name>     choose your username (people see it when you invite them)
  peerlink email               check a mail address (for your username on another computer)
  peerlink invite              make an invite link
  peerlink accept <link>       accept an invite link (then share a session with that person, in the session)
  peerlink message sara: hi    the session words work here too (reply, files, ...); share and unshare: in the session;
                               put text with ? or * in quotes
  peerlink status              your contacts and your last messages
  peerlink doctor              check everything; each problem comes with its fix
  peerlink level [ask|trusted|auto]   how much peerlink asks before it acts on someone else's message
  peerlink backup [file] / peerlink restore <file>   save or restore your keys
  peerlink uninstall           remove peerlink from this computer (--agent codex: only from that agent)
  peerlink whoami              your peerlink address and safety fingerprint

Advanced:
  peerlink setup --agent claude-code,opencode,gemini [--relay <url>] [--username <name>] [--level ask|trusted|auto]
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
          ppid: process.ppid,
          client: mcp.server.getClientVersion(),
          clientCapabilities: mcp.server.getClientCapabilities(),
          env: { CLAUDE_PID: process.env.CLAUDE_PID ?? null, CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID ?? null, CLAUDECODE: process.env.CLAUDECODE ?? null },
        })}\n`,
      );
    }
  };
  // Connect stdio first so Claude Code sees the server quickly.
  await mcp.connect(new StdioServerTransport());
  app = new SessionApp({ notify: (content, meta) => pushChannel(mcp, content, meta) });
  app.agentKind = agentKind;
  // Only a real Claude Code client has a version worth checking.
  app.clientVersion = () => {
    const v = mcp.server.getClientVersion();
    return v?.name === "claude-code" ? (v.version ?? null) : null;
  };
  await app.start();

  let closing = false;
  const shutdown = async (why: string) => {
    if (closing) return;
    closing = true;
    process.stderr.write(`[peerlink] shutting down (${why})\n`);
    // Claude Code exited without a SessionEnd signal: say "closed" if we still can.
    await app?.goodbye().catch(() => {});
    await app?.stop().catch(() => {});
    process.exit(0);
  };
  // Claude Code closes our stdin when it exits.
  process.stdin.on("end", () => void shutdown("stdin closed"));
  process.stdin.on("close", () => void shutdown("stdin closed"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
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
      `  relay:               ${identity.relay ?? "(none yet: run npx -y peerlink-cli setup)"}\n`,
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
  if (!id) throw new Error("There is nothing to back up: peerlink is not set up on this computer.");
  // The home folder, not the current one (often a git project); the date keeps older backups.
  const file = path.resolve(args[0] ?? path.join(os.homedir(), `peerlink-backup-${id.code}-${new Date().toISOString().slice(0, 10)}.json`));
  if (nodeFs.existsSync(file)) throw new Error(`${file} already exists, so nothing was written. Type another file name: peerlink backup <file>`);
  const pass = await askPassphrase(`Passphrase for the backup (at least ${MIN_PASSPHRASE} characters): `, true);
  const code = await backup(file, pass);
  process.stdout.write(
    `Backup of ${code} written to ${file}. Keep it and the passphrase safe and separate.\nIt holds your keys and contacts. It does not hold your messages, shared sessions and webhook settings. After you change your keys, make a new backup.\n${
      inGitProject(path.dirname(file)) ? "This folder is a git project: do not commit the backup.\n" : ""
    }`,
  );
}

async function cmdRestore(args: string[]): Promise<void> {
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) throw new Error("Usage: peerlink restore <file> [--force]");
  const pass = await askPassphrase("Passphrase of the backup: ");
  const code = await restore(file, pass, { force: args.includes("--force") });
  process.stdout.write(`Restored identity ${code}. Close your open sessions and start them again. Use one identity on one computer at a time: on the old computer, run: peerlink uninstall --yes --local\n`);
  const id = await loadIdentity();
  const keys = id?.relay ? await new RelayHttp(id.relay, id).getKeys(code).catch(() => undefined) : undefined;
  if (id && keys && keys.sign_pk !== id.file.sign_pk)
    process.stdout.write("This backup is older than your last key change, so the peerlink server does not accept its keys. Restore a newer backup, or start again with a new code: peerlink uninstall --yes --local, then: npx -y peerlink-cli setup\n");
}

async function whoami(): Promise<void> {
  await sodiumReady();
  const id = await loadIdentity();
  if (!id) {
    process.stdout.write("peerlink is not set up on this computer yet. Run: npx -y peerlink-cli setup\n");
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

/** peerlink level [ask|trusted|auto] [--contact X | --hook Y] [--clear] */
/**
 * Commands that change who can reach the user, or that send something, need a person at a terminal:
 * an agent's shell (no terminal) must not run them (a peer's message could ask it to). Says why, once.
 */
function needsPerson(what: string): boolean {
  const tty = (process.stdin.isTTY && process.stdout.isTTY) || (process.env.VITEST !== undefined && process.env.PEERLINK_TEST_TTY === "1");
  if (tty) return false;
  process.stderr.write(`Nothing was done. "${what}" is for a person, so it does not run in an agent's shell (and not with "!").\n${/^peerlink (?:share|unshare|allow|disallow|rename|webhook|mcp)\b/.test(what) ? `It belongs to one session: type it in the chat box of that session, without "!".` : `Type it in the chat box of Claude Code or Codex without "!", or in your own terminal.`}\n`);
  process.exitCode = 2;
  return true;
}

/** The session command words that also work in the terminal (peerlink message sara: hi). */
const SESSION_WORDS = new Set(["add", "accept", "message", "tell", "send", "reply", "task", "tasks", "share", "unshare", "ask", "allow", "disallow", "deny", "requests", "sessions", "uninvite", "file", "get", "read", "files", "rename", "block", "unblock", "remove", "stop", "connect", "yes", "no", "username", "email", "mcp"]);

async function level(typed: string[]): Promise<void> {
  // "level auto for sara": the form that peerlink teaches, the same as --contact sara.
  const at = typed.findIndex((x) => /^for$/i.test(x));
  const forName = at >= 0 ? typed.slice(at + 1).join(" ").trim() : undefined;
  const { options } = await import("./cli-flows.ts");
  const words = (at >= 0 ? typed.slice(0, at) : typed).map((x) => (x.startsWith("-") ? x : x.toLowerCase()));
  // An unknown word stops here: "auto sara" must not change the level for everyone.
  const args = options("level", words, ["--contact", "--hook"], ["--clear", "--allow-ci", "--block-ci", ...LEVELS]);
  if (!args) return;
  if (at >= 0 && (!forName || forName.startsWith("-") || args.includes("--contact") || args.includes("--hook")))
    throw new Error('After "for", type one contact: peerlink level ask for sara. Nothing was changed.');
  const a = readApproval();
  const contactArg = forName ?? flag(args, "contact");
  const levels = args.filter((x, i) => LEVELS.includes(x as Level) && !["--contact", "--hook"].includes(args[i - 1] ?? "")) as Level[];
  if (levels.length > 1) throw new Error("Type one level: ask, trusted or auto. Nothing was changed.");
  const lvl = levels[0];
  const hookArg = flag(args, "hook");
  const clear = args.includes("--clear");
  const ci = args.includes("--allow-ci") ? true : args.includes("--block-ci") ? false : undefined;
  if ((lvl || clear || ci !== undefined) && needsPerson("peerlink level")) return;
  if (!lvl && !clear && ci === undefined) {
    process.stdout.write(`General level: ${a.level}\n`);
    const contacts = await loadContacts();
    for (const [code, l] of Object.entries(a.contacts)) process.stdout.write(`  contact ${contacts.find((c) => isPerson(c, code))?.name ?? code} (${code}): ${l}\n`);
    for (const [name, l] of Object.entries(a.hooks)) process.stdout.write(`  hook ${name}: ${l}\n`);
    for (const code of Object.keys(a.ci.contacts)) process.stdout.write(`  contact ${contacts.find((c) => isPerson(c, code))?.name ?? code} (${code}): may change CI files in level auto\n`);
    for (const name of Object.keys(a.ci.hooks)) process.stdout.write(`  hook ${name}: may change CI files in level auto\n`);
    process.stdout.write(`${Object.values(LEVEL_HELP).join("\n")}\n`);
    return;
  }
  if (contactArg && hookArg) throw new Error("Give --contact or --hook, not both. Nothing was changed.");
  let change: (x: typeof a) => void;
  let note = "";
  let scope = "everyone";
  if (contactArg) {
    const contacts = await loadContacts();
    const addr = parseAddress(contactArg);
    const m = addr ? contacts.filter((c) => isPerson(c, addr.code)) : contacts.filter((c) => normalizeName(c.name) === normalizeName(contactArg));
    if (m.length !== 1) throw new Error(`"${contactArg}" does not name exactly one contact.`);
    const code = m[0]!.code;
    scope = m[0]!.name;
    change = (x) => {
      if (clear) delete x.contacts[code];
      else if (lvl) x.contacts[code] = lvl;
      if (ci === true) x.ci.contacts[code] = true;
      if (ci === false || clear) delete x.ci.contacts[code];
    };
  } else if (hookArg) {
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(hookArg)) throw new Error("--hook must be a hook name.");
    scope = `the webhook ${hookArg}`;
    change = (x) => {
      if (clear) delete x.hooks[hookArg];
      else if (lvl) x.hooks[hookArg] = lvl;
      if (ci === true) x.ci.hooks[hookArg] = true;
      if (ci === false || clear) delete x.ci.hooks[hookArg];
    };
    const known = (await readJson<{ hooks?: Record<string, unknown> }>(homeFile("hooks.json")))?.hooks ?? {};
    if (!clear && !known[hookArg]) note = ` There is no webhook named "${hookArg}" on this computer${Object.keys(known).length ? ` (yours: ${Object.keys(known).join(", ")})` : ""}. Make the webhook first, then set its level.`;
  } else if (ci !== undefined) throw new Error("--allow-ci and --block-ci need --contact or --hook.");
  else if (lvl) change = (x) => void (x.level = lvl);
  else throw new Error("--clear needs --contact or --hook.");
  updateApproval(change);
  process.stdout.write(`Saved for ${scope}.${lvl ? ` ${LEVEL_HELP[lvl]}` : ""}${note}\n`);
}

async function main(): Promise<void> {
  if (Number(process.versions.node.split(".")[0]) < 20) throw new Error(`Node.js ${process.versions.node} is too old. Install Node.js 20 or newer from https://nodejs.org, then run the command again.`);
  fullHomePath();
  const [cmd = "serve", ...rest] = process.argv.slice(2);
  // Typed by a person with no command: the help, not an MCP server that waits without a word.
  if (process.argv.length <= 2 && process.stdin.isTTY) return usage();
  // "peerlink <command> --help" shows the help and runs nothing (setup changes this computer).
  if (rest.includes("--help") || rest.includes("-h")) return usage();
  switch (cmd) {
    case "serve":
      return serve();
    case "init":
      return init(rest);
    case "setup":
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
    case "uninstall":
      return runUninstall(rest);
    case "opencode":
    case "gemini": {
      // (macOS and Linux: the peerlink command itself starts them.)
      if (process.platform !== "win32") break;
      const r = await (await import("./install.ts")).startOnWindows(cmd, rest);
      if (typeof r === "string") process.stderr.write(`${r}\n`);
      process.exitCode = typeof r === "number" ? r : 2;
      return;
    }
    case "invite":
      if (needsPerson("peerlink invite")) return;
      return runTerminalCommand("invite", rest.join(" ").trim() || undefined);
    case "status":
      return runTerminalCommand("status");
    case "whoami":
      return whoami();
    case "stats":
      return stats();
    case "status-line":
      return statusLine();
    case "level":
      return level(rest);
    case "backup":
      return cmdBackup(rest);
    case "restore":
      return cmdRestore(rest);
    case "version":
    case "--version":
    case "-v":
      process.stdout.write(`${VERSION}\n`);
      return;
    case "help":
    case "--help":
    case "-h":
      return usage();
    default:
      // "peerlink 2: hello": a row of the list that "peerlink message" showed here.
      // "peerlink 4821 7730": the code from a mail.
      if (SESSION_WORDS.has(cmd.toLowerCase()) || /^\d{1,2}:?$/.test(cmd) || mailCodeOf([cmd, ...rest].join(" "))) {
        // The same words as in a session. Reading (requests, files) is fine from a script; the rest needs a person.
        const readOnly = cmd === "requests" || ((cmd === "username" || cmd === "email" || cmd === "mcp") && !rest.length) || cmd === "sessions" || (/^(?:message|task)$/i.test(cmd) && !rest.length) || ((cmd === "files" || cmd === "tasks") && !rest.length);
        if (!readOnly && needsPerson(`peerlink ${cmd}`)) return;
        if (cmd === "email" && !rest.length && process.stdin.isTTY && process.stdout.isTTY) return emailScreen();
        return runTerminalCommand("do", [cmd, ...rest].join(" "));
      }
      if (cmd === "claude" || cmd === "codex") {
        // peerlink 0.2.x started these; now they start as usual and turn peerlink on per project.
        process.stdout.write(`Start ${cmd} as usual. In a session, type: peerlink invite or peerlink accept <link>; the first time in a project, peerlink turns itself on there.\n`);
        return;
      }
      process.stderr.write(`peerlink: there is no command "${cmd}". To see every command, type: peerlink help\n`);
      process.exitCode = 2;
  }
}

main().catch((e) => {
  process.stderr.write(`peerlink: ${(e as Error).message}\n`);
  process.exit(1);
});
