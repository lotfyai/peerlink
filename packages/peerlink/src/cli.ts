// peerlink CLI. With no command (or "serve") it runs the MCP channel server
// on stdio; Claude Code starts one per session.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { sodiumReady } from "@peerlink/protocol/sodium";
import { detectAgent, type AgentKind } from "./adapters.ts";
import { SessionApp } from "./session-app.ts";
import { createServer, pushChannel, VERSION } from "./server.ts";
import { keystoreWarnings, loadIdentity, loadOrCreateIdentity, normalizeRelay, saveIdentity } from "./identity.ts";
import { backup, restore } from "./backup.ts";
import { runDoctor, runSetup, runTerminalCommand, runUninstall } from "./cli-flows.ts";
import { RelayHttp } from "./relay-client.ts";
import { loadContacts, loadState, parseAddress, updateState } from "./store.ts";
import { normalizeName } from "./names.ts";
import { peerlinkHome } from "./fsutil.ts";
import { LEVELS, LEVEL_HELP, readApproval, writeApproval, type Level } from "../../../plugin/hooks/approval.mjs";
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
  peerlink                     start Claude Code with peerlink (other agents: start them as usual)

In your coding session, type in plain words (any language works):
  add sara                     invite Sara (you get a link to send her)
  accept <link>                accept an invite link
  message sara: <text>         send Sara a message
  share with sara              let Sara send to this session (unshare sara: stop)
  peerlink status              this session and your last messages

In the terminal:
  peerlink invite <name>       make an invite link
  peerlink message sara: hi    the session words work here too (accept, reply, share, files, ...);
                               put text with ? or * in quotes
  peerlink status              your contacts and your last messages
  peerlink doctor              check everything; each problem comes with its fix
  peerlink level [ask|trusted|auto]   how much peerlink asks before it acts on someone else's message
  peerlink backup [file] / peerlink restore <file>   save or restore your keys
  peerlink uninstall           remove peerlink from this computer
  peerlink whoami              your peerlink address and safety fingerprint

Advanced:
  peerlink setup --agent claude-code,opencode,gemini [--relay <url>] [--name <you>] [--level ask|trusted|auto]
  peerlink setup --anywhere    also catch "peerlink invite/accept/message/status" in every Claude Code and Codex session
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
  for (const w of keystoreWarnings) process.stdout.write(`WARNING: ${w}\n`);
  process.stdout.write(
    `${created ? "Created" : "Loaded"} identity in ${process.env.PEERLINK_HOME ?? "~/.peerlink"}\n` +
      `  code:                ${identity.code}\n` +
      `  safety fingerprint:  ${identity.digits()}\n` +
      `  name:                ${identity.displayName}\n` +
      `  relay:               ${identity.relay ?? "(none yet: run peerlink init --relay <url>)"}\n`,
  );
}

/** Passphrase from PEERLINK_BACKUP_PASSPHRASE, or asked on the terminal without echo. */
async function askPassphrase(question: string): Promise<string> {
  if (process.env.PEERLINK_BACKUP_PASSPHRASE) return process.env.PEERLINK_BACKUP_PASSPHRASE;
  if (!process.stdin.isTTY) throw new Error("Set PEERLINK_BACKUP_PASSPHRASE, or run this in a terminal.");
  process.stdout.write(question);
  return new Promise((resolve) => {
    let buf = "";
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const on = (d: Buffer) => {
      for (const ch of d.toString()) {
        if (ch === "\r" || ch === "\n") {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off("data", on);
          process.stdout.write("\n");
          return resolve(buf);
        }
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    process.stdin.on("data", on);
  });
}

async function cmdBackup(args: string[]): Promise<void> {
  const id = await loadIdentity();
  const file = args[0] ?? `peerlink-backup-${id?.code ?? "identity"}.json`;
  const pass = await askPassphrase("Passphrase for the backup: ");
  const code = await backup(file, pass);
  process.stdout.write(`Backup of ${code} written to ${file}. Keep it and the passphrase safe and separate.\n`);
}

async function cmdRestore(args: string[]): Promise<void> {
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) throw new Error("Usage: peerlink restore <file> [--force]");
  const pass = await askPassphrase("Passphrase of the backup: ");
  const code = await restore(file, pass, { force: args.includes("--force") });
  process.stdout.write(`Restored identity ${code}.\n`);
}

async function whoami(): Promise<void> {
  await sodiumReady();
  const id = await loadIdentity();
  if (!id) {
    process.stdout.write("No identity yet. Run: peerlink init --relay <url>\n");
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`code: ${id.code}\nsafety fingerprint: ${id.digits()}\nkey fingerprint: ${id.fingerprint()}\nrelay: ${id.relay ?? "(none)"}\n`);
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
  const input = await new Promise<string>((resolve) => {
    let buf = "";
    if (process.stdin.isTTY) return resolve("");
    process.stdin.on("data", (d) => (buf += d));
    process.stdin.on("end", () => resolve(buf));
    setTimeout(() => resolve(buf), 500);
  });
  let info: { workspace?: { project_dir?: string; current_dir?: string }; cwd?: string } = {};
  try {
    info = JSON.parse(input) as typeof info;
  } catch {
    /* no input */
  }
  // 1. The user's own status line, if they have one.
  let own = "";
  try {
    const cfg = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
    const s = JSON.parse(readFileSync(path.join(cfg, "settings.json"), "utf8")) as { statusLine?: { type?: string; command?: string } };
    const c = s.statusLine?.type === "command" && typeof s.statusLine.command === "string" ? s.statusLine.command : "";
    if (c && !c.includes("status-line")) own = execSync(c, { input, encoding: "utf8", timeout: 2000, stdio: ["pipe", "pipe", "ignore"] }).split("\n")[0]!.trimEnd();
  } catch {
    /* their command failed: show peerlink's part only */
  }
  // 2. Who can reach this session (its project folder's shares).
  let part = "";
  try {
    const dir = info.workspace?.project_dir || info.workspace?.current_dir || info.cwd || process.cwd();
    const ep = (JSON.parse(readFileSync(path.join(peerlinkHome(), "endpoints.json"), "utf8")) as { byDir?: Record<string, { shares?: string[] }> }).byDir?.[path.resolve(dir)];
    const contacts = await loadContacts();
    const names = (ep?.shares ?? []).map((code) => contacts.find((c) => c.code === code)?.name ?? code).map((n) => n.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 20));
    part = names.length ? `shared with ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` +${names.length - 3}` : ""}` : "not shared";
  } catch {
    part = "not shared";
  }
  // 3. The last message from this machine and its state, while it is recent (one hour).
  try {
    const o = (await loadState()).outgoing?.at(-1);
    const e = o ? (o.timeline ?? [{ state: "sent", at: o.sent_at }]).at(-1)! : null;
    if (o && e && Date.now() - e.at < 3_600_000) {
      const mins = Math.max(0, Math.round((Date.now() - e.at) / 60_000));
      const word = ({ sent: "sent", delivered: "delivered", queued: "queued", waiting_open: "waiting", started: "reading", waiting_approval: "waiting for approval", done: "done", replied: "replied", refused: "refused", closed: "closed", lost: "lost", expired: "expired", failed: "failed" } as Record<string, string>)[e.state] ?? e.state;
      part += ` · ${o.name.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 20)} ${word} ${mins < 1 ? "now" : `${mins}m ago`}`;
    }
  } catch {
    /* no state */
  }
  process.stdout.write(`${own ? `${own} · ` : ""}peerlink: ${part}\n`);
}

/** peerlink level [ask|trusted|auto] [--contact X | --hook Y] [--clear] */
/**
 * Commands that change who can reach the user, or that send something, need a person at a terminal:
 * an agent's shell (no terminal) must not run them (a peer's message could ask it to). Says why, once.
 */
function needsPerson(what: string): boolean {
  const tty = (process.stdin.isTTY && process.stdout.isTTY) || (process.env.VITEST !== undefined && process.env.PEERLINK_TEST_TTY === "1");
  if (tty) return false;
  process.stderr.write(`peerlink: "${what}" changes who can reach you or sends something, so a person must type it: run it in your own terminal, or type it in a session started with peerlink.\n`);
  process.exitCode = 2;
  return true;
}

/** The session command words that also work in the terminal (peerlink message sara: hi). */
const SESSION_WORDS = new Set(["add", "accept", "message", "tell", "send", "reply", "share", "unshare", "ask", "allow", "deny", "requests", "file", "get", "read", "files", "rename", "yes", "no"]);

async function level(args: string[]): Promise<void> {
  const a = readApproval();
  const lvl = args.find((x) => LEVELS.includes(x as Level)) as Level | undefined;
  const contactArg = flag(args, "contact");
  const hookArg = flag(args, "hook");
  const clear = args.includes("--clear");
  const ci = args.includes("--allow-ci") ? true : args.includes("--block-ci") ? false : undefined;
  if ((lvl || clear || ci !== undefined) && needsPerson("peerlink level")) return;
  if (!lvl && !clear && ci === undefined) {
    process.stdout.write(`General level: ${a.level}\n`);
    const contacts = await loadContacts();
    for (const [code, l] of Object.entries(a.contacts)) process.stdout.write(`  contact ${contacts.find((c) => c.code === code)?.name ?? code} (${code}): ${l}\n`);
    for (const [name, l] of Object.entries(a.hooks)) process.stdout.write(`  hook ${name}: ${l}\n`);
    for (const code of Object.keys(a.ci.contacts)) process.stdout.write(`  contact ${contacts.find((c) => c.code === code)?.name ?? code} (${code}): may change CI files in level auto\n`);
    for (const name of Object.keys(a.ci.hooks)) process.stdout.write(`  hook ${name}: may change CI files in level auto\n`);
    process.stdout.write(`${Object.values(LEVEL_HELP).join("\n")}\n`);
    return;
  }
  if (contactArg) {
    const contacts = await loadContacts();
    const addr = parseAddress(contactArg);
    const m = addr ? contacts.filter((c) => c.code === addr.code) : contacts.filter((c) => normalizeName(c.name) === normalizeName(contactArg));
    if (m.length !== 1) throw new Error(`"${contactArg}" does not name exactly one contact.`);
    const code = m[0]!.code;
    if (clear) delete a.contacts[code];
    else if (lvl) a.contacts[code] = lvl;
    if (ci === true) a.ci.contacts[code] = true;
    if (ci === false || clear) delete a.ci.contacts[code];
  } else if (hookArg) {
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(hookArg)) throw new Error("--hook must be a hook name.");
    if (clear) delete a.hooks[hookArg];
    else if (lvl) a.hooks[hookArg] = lvl;
    if (ci === true) a.ci.hooks[hookArg] = true;
    if (ci === false || clear) delete a.ci.hooks[hookArg];
  } else if (ci !== undefined) throw new Error("--allow-ci and --block-ci need --contact or --hook.");
  else if (lvl) a.level = lvl;
  else throw new Error("--clear needs --contact or --hook.");
  writeApproval(a);
  process.stdout.write(`Saved.${lvl ? ` ${LEVEL_HELP[lvl]}` : ""}\n`);
}

async function main(): Promise<void> {
  const [cmd = "serve", ...rest] = process.argv.slice(2);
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
    case "codex-check": {
      // Used by "peerlink codex" before Codex starts.
      const { codexHooksTrusted, CODEX_TRUST_FIX } = await import("./install.ts");
      if (!codexHooksTrusted()) {
        process.stderr.write(`${CODEX_TRUST_FIX}\n`);
        process.exitCode = 1;
      }
      return;
    }
    case "anywhere-hook": {
      // [commands anywhere] The prompt filter (<peerlink home>/bin/peerlink-filter) runs this on an exact match.
      const { anywhereHookMain } = await import("./anywhere.ts");
      return anywhereHookMain(rest);
    }
    case "uninstall":
      return runUninstall(rest);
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
      process.stdout.write(`${VERSION}\n`);
      return;
    case "help":
    case "--help":
    case "-h":
      return usage();
    default:
      if (SESSION_WORDS.has(cmd.toLowerCase())) {
        // The same words as in a session. Reading (requests, files) is fine from a script; the rest needs a person.
        const readOnly = cmd === "requests" || (cmd === "files" && !rest.length);
        if (!readOnly && needsPerson(`peerlink ${cmd}`)) return;
        return runTerminalCommand("do", [cmd, ...rest].join(" "));
      }
      usage();
      process.exitCode = 2;
  }
}

main().catch((e) => {
  process.stderr.write(`peerlink: ${(e as Error).message}\n`);
  process.exit(1);
});
