// peerlink CLI. With no command (or "serve") it runs the MCP channel server
// on stdio; Claude Code starts one per session.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { sodiumReady } from "@peerlink/protocol/sodium";
import { detectAgent, type AgentKind } from "./adapters.ts";
import { azure, statusWord } from "./style.ts";
import { SessionApp } from "./session-app.ts";
import { createServer, pushChannel, VERSION } from "./server.ts";
import { keystoreWarnings, loadIdentity, loadOrCreateIdentity, normalizeRelay, saveIdentity } from "./identity.ts";
import { backup, restore } from "./backup.ts";
import { doctor, setup } from "./setup.ts";
import { RelayHttp } from "./relay-client.ts";
import { loadContacts, loadState, parseAddress, updateState } from "./store.ts";
import { normalizeName } from "./names.ts";
import { peerlinkHome } from "./fsutil.ts";
import { LEVELS, LEVEL_HELP, readApproval, writeApproval, type Level } from "../../../plugin/hooks/approval.mjs";
import * as readline from "node:readline/promises";
import path from "node:path";
import * as nodeFs from "node:fs";

const require_fs = () => nodeFs;

export const TAGLINE = "Sessions that talk. And listen.";
export const DESCRIPTION = "Your coding sessions message each other, and any API or webhook can wake one up. Every message gets a receipt.";

function usage(): void {
  process.stdout.write(`peerlink ${VERSION}: ${TAGLINE}
${DESCRIPTION}

Usage:
  peerlink setup [--relay <url>] [--name <you>] [--agent claude-code|opencode|gemini]
                                                        one-time setup: keys, relay, plugin (and launcher for Claude Code)
  peerlink doctor [--agent claude-code|opencode|gemini]        check everything and print the fix for each problem
  peerlink init --relay <url> [--name <display name>]   create your identity and register at a relay (no plugin)
  peerlink whoami                                       show your code and safety fingerprint
  peerlink serve                                        run the MCP channel server on stdio (Claude Code does this)
  peerlink stats                                        relay usage today (relay operator only)
  peerlink status-line                                  one line: your last sent message and its state (for Claude Code's statusLine)
  peerlink level [ask|trusted|auto] [--contact <name|code>|--hook <name>] [--clear] [--allow-ci|--block-ci]
                                                        show or set how much peerlink asks in turns that handle a peer
                                                        or webhook message (setup asks once; --level on setup sets it)
  peerlink backup [file]                                export your keys, encrypted with a passphrase
  peerlink restore <file> [--force]                     restore keys from a backup
  peerlink version

Environment:
  PEERLINK_NAME      session name for this Claude Code session (default: random, e.g. blue-otter)
  PEERLINK_RELAY     relay URL used when creating the identity
  PEERLINK_HOME      data folder (default ~/.peerlink)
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

/** --agent claude-code | opencode (default claude-code). false = bad value (message printed). */
function agentFlag(args: string[]): "claude-code" | "opencode" | "gemini" | false {
  const a = flag(args, "agent") ?? "claude-code";
  if (a === "claude-code" || a === "opencode" || a === "gemini") return a;
  process.stdout.write(`Unknown agent "${a}". Use --agent claude-code, opencode or gemini. Other agents can use peerlink as a plain MCP server (tier 3): see the README.\n`);
  process.exitCode = 1;
  return false;
}

/**
 * One short line for Claude Code's status line: the last message you sent and what happened to it.
 * Reads only ~/.peerlink/state.json (no network, no relay request, no model turn).
 */
async function statusLine(): Promise<void> {
  const o = (await loadState()).outgoing?.at(-1);
  if (!o) return;
  const e = (o.timeline ?? [{ state: "sent", at: o.sent_at }]).at(-1)!;
  const mins = Math.max(0, Math.round((Date.now() - e.at) / 60_000));
  const ago = mins < 1 ? "now" : mins < 60 ? `${mins}m ago` : `${Math.round(mins / 60)}h ago`;
  const name = o.name.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 30);
  process.stdout.write(`peerlink → ${name}: ${e.state.replace("_", " ")} ${ago}\n`);
}

const LEVEL_LINES = [
  "  1  ask      every reply waits for your yes, and commands are blocked until you ask for them (recommended)",
  "  2  trusted  no questions for contacts whose safety number is verified; webhooks and other contacts: ask",
  "  3  auto     no questions at all, for peers and webhooks (secret files stay blocked)",
];

/** One question during setup: how much peerlink asks in turns that handle a peer or webhook message. */
async function chooseLevel(given: string | undefined): Promise<boolean> {
  const cur = readApproval();
  const save = (lvl: Level) => {
    writeApproval({ ...cur, level: lvl });
    process.stdout.write(`Approval level: ${lvl}. Change it later with: peerlink level <ask|trusted|auto>\n`);
  };
  if (given !== undefined) {
    if (!LEVELS.includes(given as Level)) {
      process.stderr.write(`--level must be one of: ${LEVELS.join(", ")}\n`);
      process.exitCode = 1;
      return false;
    }
    save(given as Level);
    return true;
  }
  // Not a terminal (scripts, CI), or already chosen: keep the setting ("ask" when there is none).
  if (!process.stdin.isTTY || nodeFs.existsSync(path.join(peerlinkHome(), "approval.json"))) return true;
  process.stdout.write(`\nWhen a message from another person's session or a webhook arrives, how much should peerlink ask you?\n${LEVEL_LINES.join("\n")}\n`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("Choose 1, 2 or 3 [1]: ")).trim().toLowerCase();
  rl.close();
  save(({ "": "ask", "1": "ask", "2": "trusted", "3": "auto", ask: "ask", trusted: "trusted", auto: "auto" } as Record<string, Level>)[answer] ?? "ask");
  return true;
}

/** peerlink level [ask|trusted|auto] [--contact X | --hook Y] [--clear] */
async function level(args: string[]): Promise<void> {
  const a = readApproval();
  const lvl = args.find((x) => LEVELS.includes(x as Level)) as Level | undefined;
  const contactArg = flag(args, "contact");
  const hookArg = flag(args, "hook");
  const clear = args.includes("--clear");
  const ci = args.includes("--allow-ci") ? true : args.includes("--block-ci") ? false : undefined;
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
  switch (cmd) {
    case "serve":
      return serve();
    case "init":
      return init(rest);
    case "setup": {
      const agent = agentFlag(rest);
      if (agent === false) return;
      // A banner only on a terminal: scripts still get exactly one line.
      if (process.stdout.isTTY) process.stdout.write(`peerlink: ${TAGLINE}\n`);
      if (!(await chooseLevel(flag(rest, "level")))) return;
      const r = await setup({ relay: flag(rest, "relay"), marketplace: flag(rest, "marketplace"), name: flag(rest, "name"), skipPlugin: rest.includes("--skip-plugin"), noAllowRules: rest.includes("--no-allow-rules"), agent });
      process.stdout.write(`${r.ok ? r.line.replace(/: (\S+)$/, (_m, cmd: string) => `: ${azure(cmd)}`) : r.line}\n`);
      if (!r.ok) process.exitCode = 1;
      return;
    }
    case "doctor": {
      const agent = agentFlag(rest);
      if (agent === false) return;
      const checks = await doctor({ skipPlugin: rest.includes("--skip-plugin"), agent });
      for (const c of checks) process.stdout.write(c.ok ? `${statusWord("ok")}  ${c.name}\n` : `${statusWord("fix")}  ${c.name}: ${c.fix}\n`);
      if (checks.some((c) => !c.ok)) process.exitCode = 1;
      return;
    }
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
      usage();
      process.exitCode = 2;
  }
}

main().catch((e) => {
  process.stderr.write(`peerlink: ${(e as Error).message}\n`);
  process.exit(1);
});
