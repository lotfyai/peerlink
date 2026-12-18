// peerlink "commands anywhere": exact peerlink commands in Claude Code and Codex sessions that were NOT
// started with peerlink (design review, phase 5).
//
//   plugin-anywhere/hooks/filter.sh   /bin/sh on every prompt (a few ms); Node.js only on an exact match.
//   anywhereHook                      `peerlink anywhere-hook`: checks the prompt again, runs the command
//                                     once in a one-shot terminal app, and blocks the prompt with the answer.
//   installAnywhere / removeAnywhere  the filter copy in <home>/bin, a tiny Claude Code plugin (installed
//                                     with Claude Code's own plugin commands), and Codex's hooks.json.
//
// A plain session has no session id: an invite or an accept made there never shares a peerlink session,
// and it cannot receive messages. Every answer that needs it says: start a session with peerlink.
import { agentPpid } from "./parent.ts";
import { PRIVATE_LINE, typedCommand, clearLines, codexFit, hookJson, personLine, processInfo, rootHere, shown, withoutScreen } from "../../../plugin/hooks/lib.mjs";
import { onlyCode, waitsForCode } from "./org.ts";
import { CODEX_ON_WINDOWS, WINDOWS } from "../../../plugin/hooks/windows.mjs";
import { anyShell, hookShimPath, shimCommand } from "./install.ts";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { GONE } from "../../../plugin/hooks/root.mjs";
import { INVITE_BASE } from "./app.ts";
import { goneAnswer } from "./gone.ts";
import { unwrapPastes } from "./paste.ts";
import { ensureHome, peerlinkHome, pidAlive, withLock, writeFileAtomic, oneSpelling, renameOver, readJson } from "./fsutil.ts";
import { loadState, updateState } from "./store.ts";
import { toolsFile, wakeCodex, writeToolsFile } from "./codex-sleeper.ts";
import { hooksTrusted, userHooks, withServer, withoutServer } from "./codex-user.ts";
import { installCodexSkills, removeCodexSkills, syncCodexSkills } from "./codex-skills.ts";
import { codexState } from "./codex-state.ts";
import { helpText } from "./help.ts";
import { off } from "./say.ts";
import { allEndpoints, carryToNextStart, isConversationId, sessionOf } from "./endpoints.ts";
import { claudeBin, codexHome, packageRoot, readRecord } from "./install.ts";
import { confirm, line, red, step, wrap } from "./ui.ts";
import type { SessionApp } from "./session-app.ts";
import { NUMBER, OPEN_QUESTION, withNumbers } from "./pick.ts";
import { runProgram as run } from "./program.ts";
import { TEST_BUILD } from "./test-build.ts";
import { SETUP_LINE } from "./version.ts";


/** One marketplace folder on this computer holds both of peerlink's Claude Code plugins. */
export const ANYWHERE_MARKETPLACE = "peerlink-local";
export const ANYWHERE_PLUGIN = `peerlink-anywhere@${ANYWHERE_MARKETPLACE}`;
/** The full peerlink plugin (helper, hooks, monitor, bar): installed for the user but off; the first
 * peerlink command in a project turns it on for that project only (.claude/settings.local.json). */
export const FULL_PLUGIN = `peerlink@${ANYWHERE_MARKETPLACE}`;
/** The agents allow the hook 25 s; peerlink answers by 20 s. */
const HOOK_TIMEOUT_S = 25;
const LIMIT_MS = 20_000;
/** The same prompt again within this time (a second Enter) runs nothing. */
const AGAIN_MS = 30_000;

export const RECEIVE_LINE = "To receive messages in this session: /reload-plugins";
/**
 * Codex loads peerlink only when it starts. "codex resume --last" can open an older conversation (one with only typed
 * peerlink lines does not count there), so the line names this one; with no id, it is the line that Codex prints itself.
 */
const codexRestart = (session: unknown, then: string): string =>
  `1. Type: /quit\n2. Run: ${typeof session === "string" && /^[0-9a-f-]{36}$/i.test(session) ? `codex resume ${session}` : "the line that Codex shows then (codex resume ...)"}\n3. If Codex asks, choose "Trust and continue", then "Trust all and continue".\n4. Type: ${then}`;
/** Windows with no terminal (VS Code, the desktop app): there /reload-plugins starts no helper in an open conversation. */
const noTerminal = (): boolean => !["", "cli"].includes(process.env.CLAUDE_CODE_ENTRYPOINT ?? "");
/**
 * An older Claude Code (tried: 2.1.178 to 2.1.300): /reload-plugins refuses when tools change ("--force"), and up to
 * 2.1.250 it does not see the settings of a project that had no .claude folder. 2.1.345 and newer load peerlink themselves.
 * The version is in AI_AGENT ("claude-code_2-1-178_harness").
 */
function oldReload(): boolean {
  const v = /^claude-code_(\d+)-(\d+)-(\d+)/.exec(process.env.AI_AGENT ?? "");
  if (!v) return process.env.CLAUDE_CODE_ENTRYPOINT === "cli" && !process.env.CLAUDE_PID;
  return !loadsItself(v.slice(1).map(Number));
}
/** Claude Code 2.1.345 and newer (for setup: the open sessions get peerlink with /reload-plugins). */
export const loadsItself = ([a = 0, b = 0, c = 0]: number[]): boolean => a * 1e8 + b * 1e4 + c >= 200010345;
const noReload = (): boolean => noTerminal() || oldReload();
const newWindow = (): string => (noTerminal() ? "open a new Claude Code conversation in this project" : "start Claude Code again in this folder (claude --continue opens this conversation)");
const inWindow = (line: string): string => (noReload() ? line.replace("To receive messages in this session: /reload-plugins", `To receive messages, ${newWindow()}.`) : line);
/** Is peerlink on in a project: turned on now, before, not possible there ("shared", "bad-settings"), or no (null). */
export type Activation = "on" | "already" | "shared" | "bad-settings" | null;
/** The first peerlink command in a project turned peerlink on there. */
export const ACTIVATED_LINE = "peerlink is on in this project now.\nTo receive messages in this session: /reload-plugins";
/** The filter ran this with another Node.js, because the one of setup is gone (filter.sh). */
const REPAIR_LINE = `peerlink needs a repair: the Node.js that it used is gone (an update or a version switch). In a terminal, run: ${SETUP_LINE}. Then type the command again.`;
export const STILL_WORKING = "peerlink did not finish in 20 seconds, so it stopped. Check your internet connection, then type the command again. For a message, first type: peerlink status (it shows if the message went out).";
/** The worker of a hook (anywhereHookMain): it may work this long, and the hook waits for it this long. */
const WORKER_MS = 5 * 60_000;
// (A little over the 20 s of the plugin's hook, which an awake Codex session answers with (throughHelper), and under the 25 s.)
const WAIT_MS = 22_000;
/** The hook's answer when its worker needs longer: the worker goes on, and its answer comes at the next chance, whole. */
export const TAKES_LONGER = "○ This takes longer than usual\n\n  The result comes with your next peerlink command here.";
/** Answers that a worker finished after its hook had answered (they wait in state.json as notices): shown with this answer. */
let laterNotes: string[] = [];


// ------------------------------------------------------------------ paths

const envFile = (): string => path.join(peerlinkHome(), "anywhere.env");
/** The filter's stable path: the hook commands point here and never change between versions. */
export const filterPath = (): string => path.join(peerlinkHome(), "bin", WINDOWS ? "peerlink-filter.mjs" : "peerlink-filter");
const recordFile = (): string => path.join(peerlinkHome(), "anywhere.json");
const backupFile = (): string => path.join(peerlinkHome(), "anywhere-codex-hooks.backup");
const marketplaceDir = (): string => path.join(peerlinkHome(), "anywhere-marketplace");
const lastFile = (): string => path.join(peerlinkHome(), "anywhere-last.json");

/** A double-quoted shell word (the agents run hook commands with a shell). */
const dq = (s: string): string => `"${s.replace(/[\\"$\x60]/g, "\\$&")}"`;
/** A single-quoted shell word (anywhere.env is sourced by /bin/sh). */
const sq = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;
// (Without the file, for example after its folder was deleted by hand, the hook does nothing: no error at each prompt.)
export const claudeHookCommand = (): string => `[ ! -f ${dq(filterPath())} ] || sh ${dq(filterPath())}`;
/** Peerlink's entry in Codex's hooks.json is known by this exact command string. */
export const codexHookCommand = (): string => (WINDOWS ? `node ${anyShell(filterPath())} --codex` : `[ ! -f ${dq(filterPath())} ] || sh ${dq(filterPath())} --codex`);

const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;
const sha = (b: string | Buffer): string => createHash("sha256").update(b).digest("hex");
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const firstLine = (e: unknown): string => {
  const x = e as { stderr?: string; message?: string };
  return (`${x.stderr ?? ""}`.trim() || `${x.message ?? e}`).split("\n")[0]!.slice(0, 200);
};

// ------------------------------------------------------------------ the runner (peerlink anywhere-hook)

export type AnywhereKind = "invite" | "username" | "email" | "accept" | "message" | "reply" | "status" | "help" | "load" | "hint" | "gone";

/** Commands that need peerlink loaded in the session: the answer says how to load it. */
const LOAD_WORDS = /^(remove(?! +(?:the|this|it|from)\b)|block|unblock|share|unshare|rename|name|allow|deny|ask|requests|doctor|files?|get|read|save|webhooks?|mcp|send|stop +files)\b/i;
/** A command word with a wrong form: the answer is the line to type. */
const HINTS: Record<string, string> = {
  invite: "To make an invite link: peerlink invite",
  add: "To make an invite link: peerlink invite",
  connect: "To make an invite link: peerlink invite",
  username: "Type one name: peerlink username <name>",
  accept: "Type the whole invite link: peerlink accept <link> (it starts with https://peerlink-cli.com/i/)",
  message: "Type a name, then a colon, then the text: peerlink message <name>: <text>",
  tell: "Type a name, then a colon, then the text: peerlink message <name>: <text>",
  reply: "Type a name, then a colon, then the text: peerlink reply <name>: <text>",
};
/** The answer to a command word with a wrong form, or null. */
function hintFor(words: string): string | null {
  const first = /^[a-z]*/i.exec(words)![0].toLowerCase();
  const rest = words.slice(first.length).trim();
  if (/^(invite|add|connect)$/.test(first) && /[,،;@]|\sand\s/i.test(rest))
    return "One invite link is for one person. For each person, type: peerlink invite";
  if (/^(setup|update|uninstall|backup|restore|whoami|version|stats)$/.test(first)) return `"${first}" works only in a terminal. Run there: ${first === "setup" || first === "update" ? SETUP_LINE : `peerlink ${first}`}`;
  if (/^(mute|off|stop|pause|leave)$/.test(first))
    return `To stop one person's messages to this session: peerlink unshare <name>. To stop them everywhere: peerlink block <name>. To remove peerlink from this computer, run in a terminal: peerlink uninstall`;
  return HINTS[first] ?? null;
}

/** More words than this: a sentence about peerlink (for the model), not a command with a small mistake. */
const MAX_COMMAND_WORDS = 8;

/** A person's name: letters of every script with their marks, up to 4 words. What else is wrong, NAME_HINT says. */
const WORD = String.raw`[\p{L}\p{N}\p{Extended_Pictographic}][\p{L}\p{M}\p{N}\p{Extended_Pictographic}_.'’-]{0,39}`;
const NAME = `${WORD}(?: +${WORD}){0,3}`;
/** Quotes around a name, and characters that nobody sees (direction marks), are no part of it. */
const plainWords = (s: string): string => s.replace(/[\p{Cf}\uFE00-\uFE0F]/gu, "").replace(/(^|\s)["“”«»]+|["“”«»]+(?=\s|$)/gu, "$1");
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Any line break: CR, LF, NEL, LINE SEPARATOR, PARAGRAPH SEPARATOR. */
const LINE_BREAK = new RegExp(`[\\r\\n${String.fromCharCode(0x85, 0x2028, 0x2029)}]`);

/**
 * The exact forms, and the words for runCommand (without "peerlink"). "load": a real command that needs
 * peerlink loaded here. "hint": a command word with a wrong form. Neither goes to the model: it has no
 * peerlink tool in this session, so it would try other tools. null: not a command (a sentence about
 * peerlink), so the prompt goes to the model. One line only, and no tags of any source.
 */
export function anywhereForm(input: unknown): { kind: AnywhereKind; words: string } | null {
  if (typeof input !== "string") return null;
  const prompt = typedCommand(input).text;
  // Pasted text (Claude Code wraps it): only the words the person typed must be one plain line.
  const u = unwrapPastes(prompt.trim());
  // The help writes <link>: a link that was typed with the < > around it.
  const bareLink = (s: string): string => s.trim().replace(/^(peerlink +accept +)<(https:\/\/\S+?)>/i, "$1$2");
  const p = bareLink(u.text);
  // "peerlink message sara: <text>" (or reply): after the word peerlink, line breaks are the
  // text's (Codex gives a paste as raw text, with no wrapper): then only the first line is what was typed.
  // (A task line of an earlier version is read the same way: it gets its one answer, gone.ts.)
  const gone = /^peerlink +/i.test(p) && GONE.test(p.replace(/^peerlink +/i, ""));
  const messageForm = gone || /^peerlink +(?:(?:message|reply)\b|\d{1,2}\s*:)/i.test(p);
  const typed = (messageForm && !u.pastes ? (u.typed.trim().split(LINE_BREAK)[0] ?? "") : bareLink(u.typed)).trim();
  if (!typed || typed.length > 4000) return null;
  if (LINE_BREAK.test(typed) || /<[A-Za-z/!?]/.test(typed)) return null;
  if (!messageForm && LINE_BREAK.test(p)) return null;
  if (/^peerlink$/i.test(p)) return { kind: "help", words: "help" };
  const m = /^peerlink +(\S[\s\S]*)$/i.exec(p);
  if (!m) return null;
  const w = m[1]!.trim();
  // Everything but a message or a reply is one line.
  if (LINE_BREAK.test(w) && !messageForm) return null;
  // A word that peerlink has no more (the task words): peerlink answers it itself.
  if (gone) return { kind: "gone", words: w };
  // A name or a link in quotes or < >, "please" at the end, "with" before the name.
  const one = plainWords(w).replace(/<(\S+)>/, "$1").replace(/^(invite|add|connect) +(?:with|to) +/i, "$1 ").replace(/^((?:invite|add|connect) +\S.*?) +please[.!]?$/i, "$1").trim();
  const bare = w.toLowerCase().replace(/(?: +please)?[.!?]*$/, "");
  if (/^(?:status(?: +all)?|help)$/.test(bare)) return { kind: bare.split(" ")[0] as AnywhereKind, words: bare };
  if (/^(status|help)$/i.test(w)) return { kind: w.toLowerCase() as AnywhereKind, words: w.toLowerCase() };
  if (new RegExp(`^(?:invite|add|connect)(?: +${NAME})?$`, "iu").test(one)) return { kind: "invite", words: one };
  if (/^email$/i.test(one) || PRIVATE_LINE.test(w)) return { kind: "email", words: w };
  // The org: its list, leaving it, the proof of its domain. (A line with an address is a private line, above.)
  if (/^org(?: +(?:all|prove|leave(?: +@?[a-z0-9][a-z0-9-]{0,39})?))?$/i.test(one)) return { kind: "email", words: one };
  if (/^username(?: +@?[\p{L}\p{N}._@-]{1,60}(?: +yes)?)?$/iu.test(one)) return { kind: "username", words: one };
  if (new RegExp(`^accept +${escapeRe(INVITE_BASE)}/i/\\S+(?: +as +${NAME}| +yes)?$`, "iu").test(one)) return { kind: "accept", words: one };
  // The person's own yes to the question about another peerlink server, a line of its own ("peerlink yes relay.example.com").
  if (/^yes +[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?\.?$/i.test(one)) return { kind: "accept", words: one };
  if (/^(?:message|tell) +[^:\n]{1,80}?\s*:\s*\S/i.test(w)) return { kind: "message", words: w };
  // "peerlink message" shows the list; "peerlink 2: hello" takes a row of it.
  if (/^(?:message|tell|sessions|uninvite(?: +all| +[0-9a-f]{8,64})?)$/i.test(w) || NUMBER.test(w)) return { kind: "message", words: w };
  if (/^send +(?!.*\bfiles?\b[^:]*:)[^:\n]{1,80}?\s*:\s*\S/i.test(w)) return { kind: "message", words: w };
  if (/^reply(?: +[^:\n]{1,40}?)?\s*:\s*\S/i.test(w)) return { kind: "reply", words: w };
  if (LINE_BREAK.test(w) || w.split(/\s+/).length > MAX_COMMAND_WORDS) return null;
  if (LOAD_WORDS.test(w) || /^accept +<?pl-/i.test(w)) return { kind: "load", words: w };
  if (hintFor(w)) return { kind: "hint", words: w };
  return null;
}

const CLAUDE_PROC = /(^|\/)claude(\s|$)|\/claude\/versions\/|claude-code|@anthropic-ai\//;
const CODEX_PROC = /(^|\/)codex(-[A-Za-z0-9_.-]+)?(\s|$)/;

const testArgs = (): string | undefined => (TEST_BUILD ? process.env.PEERLINK_TEST_CLAUDE_ARGS : undefined);

/** The command line of the coding agent among this process's parents (up to 6), or null. */
/** The coding agent process among the parents (Claude Code or Codex), found by agentCommandLine. */
let agentPid: number | null = null;

async function agentCommandLine(): Promise<string | null> {
  const t = testArgs();
  if (t !== undefined) {
    const n = Number(process.env.PEERLINK_TEST_AGENT_PID);
    agentPid = Number.isInteger(n) && n > 1 ? n : null;
    return t;
  }
  let pid = agentPpid();
  for (let i = 0; i < 6 && pid > 1; i++) {
    let p: { ppid: number; args: string };
    try {
      p = processInfo(pid);
    } catch {
      return null;
    }
    if (CLAUDE_PROC.test(p.args) || CODEX_PROC.test(p.args)) {
      // (Codex on Windows: one number for all its windows, see windows.mjs.)
      agentPid = WINDOWS && !CLAUDE_PROC.test(p.args) ? CODEX_ON_WINDOWS : pid;
      return p.args;
    }
    pid = p.ppid;
  }
  return null;
}

/**
 * Did a person type this prompt in an interactive session? Not in a session started with peerlink
 * (its own fast path answers), not in a Codex tool shell or subagent, not without a screen
 * (claude -p, the Agent SDK, codex exec). No agent found among the parents: no (fail closed).
 */
async function typedByPerson(input: Record<string, unknown>): Promise<boolean> {
  if (process.env.PEERLINK_LAUNCHER) return false;
  if (process.env.CODEX_TOOL_CALL_ID) return false;
  if (input.agent_id !== undefined && input.agent_id !== null) return false;
  if (testArgs() === undefined && /^sdk/i.test(process.env.CLAUDE_CODE_ENTRYPOINT ?? "")) return false;
  const args = await agentCommandLine();
  if (args === null) return false;
  if (CODEX_PROC.test(args) && !CLAUDE_PROC.test(args)) return !withoutScreen(args, "codex");
  return !withoutScreen(args, "claude");
}

/** Is a live peerlink helper a child of this agent process (peerlink is on in this session)? */
async function helperOfThisSession(input: Record<string, unknown>, codex: boolean): Promise<boolean> {
  if (!agentPid) return false;
  const dir = path.join(peerlinkHome(), "run");
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  for (const f of files) {
    if (!/^h-\d+\.json$/.test(f)) continue;
    try {
      const r = JSON.parse(await fs.readFile(path.join(dir, f), "utf8")) as { pid?: unknown; ancestors?: unknown; thread?: unknown; cwd?: unknown };
      if (typeof r.pid !== "number" || !Array.isArray(r.ancestors) || !r.ancestors.includes(agentPid)) continue;
      // All Codex windows share one process: another project's helper is not this session's.
      if (codex && !codexFit(r, typeof input.session_id === "string" ? input.session_id : null, typeof input.cwd === "string" ? input.cwd : null)) continue;
      process.kill(r.pid, 0); // throws when that helper is gone
      return true;
    } catch {
      /* not this one */
    }
  }
  return false;
}

/** One run per typed prompt: the same words in the same session within 30 s are a second Enter. */
async function seenRecently(session: string, words: string): Promise<boolean> {
  // Only a hash and a time: never the words (an invite link must not land in a file).
  const key = sha(`${session}\0${words}`);
  let prev = null as { key?: unknown; at?: unknown } | null;
  try {
    prev = JSON.parse(await fs.readFile(lastFile(), "utf8")) as { key?: unknown; at?: unknown };
  } catch {
    /* first run */
  }
  const now = Date.now();
  if (prev?.key === key && typeof prev.at === "number" && now - prev.at >= 0 && now - prev.at < AGAIN_MS) return true;
  // Marked before the command runs (a second Enter can come meanwhile); a command that failed is unmarked.
  await writeFileAtomic(lastFile(), JSON.stringify({ key, at: now })).catch(() => {});
  return false;
}

/** The status of a session where peerlink is not loaded: the connection was the one of this command, not of the session. */
const plainStatus = (say: string): string => say.replace(/^([^\n]*? {3})(?:[●○] )?(?:online|not connected)\b/, `$1${off("not loaded here yet")}`);

type RunCommand = (app: SessionApp, input: string, typed?: boolean) => Promise<Record<string, unknown>>;

/** Run one allowed command in the terminal app; the text to show. (Exported for tests.) */
export async function runForm(app: SessionApp, runCommand: RunCommand, form: { kind: AnywhereKind; words: string }): Promise<string> {
  // The person typed it: a new user turn (the turn guard is clean in a one-shot app).
  app.lastUserPromptAt = Date.now();
  // "peerlink add logging": the word peerlink makes it clear that this is an invite, not a coding task.
  let r = await runCommand(app, form.kind === "invite" ? form.words.replace(/^add\b/i, "invite") : form.words, true);
  // A question about the person, not about a text: one more line to type, because this run ends with its answer.
  if (r.status === "needs_confirmation" && typeof r.yes === "string") return `${String(r.change).replace(/\? (?=\S)/, "?\n\n  ")}\n  To do it: peerlink ${r.yes}`;
  if (r.status === "needs_confirmation") {
    // The person typed the whole command with its text, so the command is the answer to the question.
    r = await app.answerOpenQuestion(true, true);
  }
  let say = typeof r.say === "string" ? r.say : typeof r.ask === "string" ? r.ask : typeof r.note === "string" ? r.note : "Done.";
  // A choice (which of Sara's sessions): nothing was sent; a numbered list.
  say = (await withNumbers(app, r, say)).say;
  if (form.kind === "status") say = plainStatus(say);
  return say;
}

/** Run the command with a 20 s limit, and always stop the one-shot app. */
async function runWithLimit(form: { kind: AnywhereKind; words: string }, project: { dir: string; agent: string | null; conv: string | null } | null, line: { session: string | null; bare: boolean } | null = null): Promise<string> {
  const held: { app: SessionApp | null } = { app: null };
  const work = (async (): Promise<string> => {
    const { terminalApp } = await import("./cli-flows.ts");
    const { runCommand } = await import("./command.ts");
    // The invite link is shown in the answer; it is not copied (the clipboard keeps a history).
    process.env.PEERLINK_NO_CLIPBOARD = "1";
    held.app = await terminalApp({ offlineOk: form.kind === "status" });
    // The command belongs to this project's session: answers wait for it until peerlink loads there.
    if (project) await held.app.actAs(project.dir, project.agent, agentPid, project.conv);
    // The person typed this line in that conversation (for the code of a mail: org-command.ts).
    held.app.hookLine = line;
    const say = await runForm(held.app, runCommand, form);
    // (The answers of commands that were slower than an earlier hook: they come with this answer, each one whole.)
    laterNotes = await takeLater().catch(() => []);
    // The next step that peerlink names is a new conversation, or the id of this one is not known: then the next start
    // in this folder has this session, one time. (Else the same conversation, opened again, finds it.)
    if (project && (project.conv === null || (!project.agent && noTerminal()))) await carryToNextStart(held.app.session);
    return say;
  })().catch(async (e: unknown) => {
    await fs.rm(lastFile(), { force: true }).catch(() => {});
    return String((e as Error)?.message ?? e);
  });
  let timer: NodeJS.Timeout | undefined;
  const worker = process.env.PEERLINK_ANYWHERE_WORKER === "1";
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), worker ? WORKER_MS : LIMIT_MS)));
  const text = await Promise.race([work, late]);
  clearTimeout(timer);
  const app = held.app as SessionApp | null;
  if (app) {
    const stop = (async () => {
      await app.goodbye().catch(() => {});
      await app.stop().catch(() => {});
    })();
    await Promise.race([stop, new Promise((r) => setTimeout(r, 2000))]);
  }
  if (text === null) {
    await fs.rm(lastFile(), { force: true }).catch(() => {});
    return worker ? STILL_WORKING.replace("20 seconds", "5 minutes") : STILL_WORKING;
  }
  return text;
}

/**
 * The notices that wait in state.json for the next session (session-app.ts takeSavedNotices): the answer of a command that
 * was slower than its hook (anywhereHookMain), and what came while only a terminal ran. A session where peerlink is not
 * loaded yet has no helper to show them: this answer shows them, each one whole, and takes them out.
 */
async function takeLater(): Promise<string[]> {
  if (!(await loadState()).notices?.length) return [];
  let out: string[] = [];
  await updateState((st) => {
    out = (st.notices ?? []).filter((n) => Date.now() - n.at < 7 * 24 * 3_600_000).map((n) => n.text);
    delete st.notices;
  });
  return out;
}

/** A command that needs peerlink loaded in this session (the project is on already): the two steps. */
function loadFirst(words: string, codex: boolean, session?: unknown): string {
  if (codex) return `This needs peerlink in this session, and Codex loads it only when it starts:\n${codexRestart(session, `peerlink ${words}`)}`;
  const load = noReload() ? `${newWindow().charAt(0).toUpperCase()}${newWindow().slice(1)}.` : "Type: /reload-plugins";
  return `peerlink must load in this session first.\n1. ${load}\n2. Type again: peerlink ${words}`;
}

/**
 * Claude Code: turn peerlink on in the project of this folder. Codex: peerlink is in every session, asleep, so here it is a
 * session that Codex started before setup, or without peerlink's hooks. `ready`: the command can run as this session.
 * `next`: the one step that is left.
 */
async function turnOn(cwd: string | null, codex: boolean, session?: unknown): Promise<{ ready: boolean; next: string }> {
  if (codex) {
    const has = (await readAnywhereRecord())?.codexServer !== undefined;
    return { ready: true, next: has ? `To get messages in this window:\n${codexRestart(session, "peerlink status")}` : `Messages cannot come into Codex: peerlink is not in its settings file. In a terminal, run: ${SETUP_LINE}` };
  }
  const on: Activation = cwd ? await activateClaudeProject(cwd).catch(() => null) : null;
  const next =
    on === "on" ? inWindow(ACTIVATED_LINE)
    : on === "already" ? inWindow(RECEIVE_LINE)
    : on === "shared" ? "This project shares its .claude/settings.local.json through git, so peerlink did not turn itself on here. You can still send messages from here. To receive messages, use peerlink in Codex or in another folder. (That file is for one person: your team can take it out of git with: git rm --cached .claude/settings.local.json)"
    : on === "bad-settings" ? "peerlink could not turn itself on in this project: .claude/settings.local.json cannot be read or changed. Check that it is yours and has no mistake, then type the command again."
    : `peerlink could not turn itself on in this project. In a terminal, run: ${SETUP_LINE}`;
  return { ready: on === "on" || on === "already", next };
}

/** What needs the running helper: a file that waits there, its self-check. */
const NEEDS_HELPER = /^(?:doctor|get|read|save|send|file)\b/i;

/**
 * A command in an agent's shell where peerlink is not loaded: turn it on, and say the step. Typed in the chat box, the
 * line runs at once (anywhereHook); the shell cannot show that a person typed it.
 */
export async function turnOnHere(words: string, codex: boolean): Promise<string> {
  if (codex) return `peerlink is not on in this session yet. In the chat box, without "!", type: peerlink ${words}`;
  const { ready, next } = await turnOn(oneSpelling(process.env.CLAUDE_PROJECT_DIR || process.cwd()), codex);
  if (!ready) return next;
  return NEEDS_HELPER.test(words) ? loadFirst(words, codex) : `peerlink is on in this project now. In the chat box, without "!", type: peerlink ${words}`;
}

/** The answer of the prompt hook of an awake Codex session (the same step as at every later prompt). */
async function throughHelper(raw: string): Promise<string | null> {
  const words = ["--user", "signal.mjs", "UserPromptSubmit", "--codex"];
  const r = spawnSync(WINDOWS ? process.execPath : hookShimPath(), WINDOWS ? [hookShimPath(), ...words] : words, { input: raw, encoding: "utf8", windowsHide: true, maxBuffer: 16 << 20 });
  return r.stdout?.trim() ? r.stdout : null;
}

/**
 * The hook input (Claude Code or Codex UserPromptSubmit) to the one line to print, or null for no
 * output (the prompt goes to the model unchanged).
 */
export async function anywhereHook(raw: string, argv: string[] = []): Promise<string | null> {
  let input: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(raw);
    if (!isObj(v)) return null;
    input = v;
  } catch {
    return null;
  }
  if (input.hook_event_name !== "UserPromptSubmit") return null;
  // A line of only 8 digits, while this conversation waits for the code of a mail (org.ts): it is that code. Else it is a
  // prompt for the model, as before.
  const digits = onlyCode(input.prompt);
  const bare = digits !== null && waitsForCode(input.session_id);
  const form = bare ? { kind: "email" as const, words: digits } : anywhereForm(input.prompt);
  const { say: cannot } = typedCommand(input.prompt);
  if (!form && !cannot) return null;
  if (!(await typedByPerson(input))) return null;
  // peerlink is on in this session (a helper of this agent process): the plugin's own fast path runs
  // the command; it must never run twice.
  const codex = argv.includes("--codex") || typeof input.turn_id === "string";
  if (await helperOfThisSession(input, codex)) return null;
  // Codex: a stopped prompt, always, also for a line with a mail address or a mail code: the label is then "Hook stopped",
  // not "Blocked by hook", and the model sees neither the prompt nor the answer (no additionalContext: that would stay in
  // its history). Codex keeps a stopped prompt out of the model's history and the session's record as it does a blocked
  // one (codex-rs core turn.rs, 0.170 to 0.178: only should_stop counts). Claude Code: a line with a mail address or a
  // mail code is blocked.
  // (The lines to type have the form of this window: "/peer status", "$peerlink status"; root.mjs.)
  // (Notices that waited, laterNotes: Codex draws them as an entry of their own above the answer, systemMessage, only for the
  // person; Claude Code reads them under the answer.)
  const notes = (): string => laterNotes.map((n) => shown(personLine(n), rootHere(input, codex))).join("\n");
  const block = (say: string, reason = shown(clearLines(say), rootHere(input, codex))): string =>
    // Claude Code: a stopped prompt leaves the input box empty (a blocked one comes back into it). A long text
    // is blocked: a stopped prompt stays in the model's history.
    hookJson(codex || (String(input.prompt).length <= 2000 && !(form?.kind === "email" && PRIVATE_LINE.test(form.words))) ? { continue: false, stopReason: codex || !notes() ? reason : `${reason}\n\n${notes()}`, ...(codex && notes() ? { systemMessage: notes() } : {}) } : { decision: "block", reason: notes() ? `${reason}\n\n${notes()}` : reason, hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true } });
  if (process.env.PEERLINK_REPAIR === "1") return block(REPAIR_LINE);
  if (!form || cannot) return block(cannot!);
  if (form.kind === "hint") return block(hintFor(form.words)!);
  // A task word of an earlier version: the one answer. Nothing is turned on for it.
  if (form.kind === "gone") return block(goneAnswer(form.words)!);
  // Codex: peerlink is in this session, asleep. This typed line wakes it, and the helper runs the command.
  if (codex && typeof input.session_id === "string" && typeof input.cwd === "string" && (await hooksTrusted()) && (await wakeCodex(input.session_id, input.cwd)))
    return throughHelper(raw);
  // The project's folder, as peerlink's helper will see it there (in Claude Code the model can change cwd).
  const at = typeof input.cwd === "string" ? input.cwd : null;
  const here = process.env.CLAUDE_PROJECT_DIR || at;
  const cwd = codex ? at && (await fs.realpath(at).catch(() => at)) : here && oneSpelling(here);
  if (form.kind !== "status" && form.kind !== "help" && form.kind !== "load" && form.kind !== "email" && !/^(?:message|tell|sessions)$/i.test(form.words) && (await seenRecently(typeof input.session_id === "string" ? input.session_id : "", form.words)))
    return block("Already done a moment ago, so nothing was done again. The answer above still applies. To do it again, wait 30 seconds.");
  // The fence (fence.ts): while another session works on a message that can start programs, a typed line here can be
  // keys of a program of that turn. Nothing opens, answers or sends, and peerlink is not turned on here for it.
  const fenced = form.kind === "help" || form.kind === "status" ? null : await (await import("./fence.ts")).fenceInTerminal(form.words);
  if (fenced) return block(fenced);
  // The first peerlink command in this project: peerlink turns itself on here, in this agent. Then the
  // command acts as this project's session, so answers wait for it until peerlink loads.
  const { ready, next } = await turnOn(cwd, codex, input.session_id);
  // An invite link works one time: in the home folder it stays good for the project folder.
  // Commands about this session itself ("share with sara", "mcp start") are done now, as this session; peerlink loads after
  // it. Only what needs the running helper (a file that waits there, its self-check) asks for the load first.
  if (form.kind === "load" && (!ready || NEEDS_HELPER.test(form.words))) return block(ready ? loadFirst(form.words, codex, input.session_id) : next);
  const text = form.kind === "help" ? helpText(null, rootHere(input, codex), true) : await runWithLimit(form, ready && cwd ? { dir: cwd, agent: codex ? "codex" : null, conv: isConversationId(input.session_id) ? input.session_id : null } : null, { session: isConversationId(input.session_id) ? input.session_id : null, bare });
  await syncCodexSkills().catch(() => {});
  if (codex && OPEN_QUESTION.test(text)) return block(text);
  // Codex has no bar for this: each answer says the state of this session.
  const own = codex && form.kind !== "status" && ready && cwd ? await sessionOf(cwd, "codex", input.session_id).catch(() => null) : null;
  const state = own ? await codexState(own.id, null).catch(() => null) : null;
  // One next step, as the last line.
  return block([clearLines(text), state, next.replace(/^(?=.)/gm, "  ")].filter(Boolean).join("\n\n"));
}

function readStdin(max: number, ms: number): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let buf = "";
    const done = () => {
      process.stdin.pause();
      resolve(buf);
    };
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d: Buffer | string) => {
      buf += String(d);
      if (buf.length > max) {
        buf = "";
        done();
      }
    });
    process.stdin.on("end", done);
    process.stdin.on("error", done);
    setTimeout(done, ms).unref();
  });
}

/**
 * A command that is slower than the hook may wait must never be lost (FORM-007 where peerlink is not loaded yet, or
 * asleep: Codex before it trusted the hooks, Claude Code before /reload-plugins). So the hook runs the work in a worker
 * process of its own (`--worker <id>`, its own process group: the agent ends only the hook's group) and waits up to 20 s
 * for its answer. Later than that, the hook answers TAKES_LONGER; the worker goes on (at most 5 minutes) and puts its
 * answer, whole, in state.json's notices: the next peerlink command here shows it (takeLater), and a helper that starts
 * shows it too. Files: run/aw-<id>.in (the hook input), .out (the answer), .late (the hook answered already). Windows:
 * the agents end every process of a hook there (a job object), so the work stays in the hook, as before.
 */
async function viaWorker(raw: string, argv: string[]): Promise<string | null> {
  const id = randomBytes(12).toString("hex");
  const run = path.join(peerlinkHome(), "run");
  const base = path.join(run, `aw-${id}`);
  try {
    await fs.mkdir(run, { recursive: true, mode: 0o700 });
    await fs.writeFile(`${base}.in`, raw, { mode: 0o600, flag: "wx" });
  } catch {
    return anywhereHook(raw, argv);
  }
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, "anywhere-hook", ...argv, "--worker", id], { detached: true, stdio: "ignore", env: { ...process.env, PEERLINK_ANYWHERE_WORKER: "1" } });
  let gone = false;
  child.on("exit", () => (gone = true));
  child.on("error", () => (gone = true));
  child.unref();
  const take = async (): Promise<string | null> => {
    const out = await fs.readFile(`${base}.out`, "utf8").catch(() => null);
    if (out !== null) await fs.rm(`${base}.out`, { force: true }).catch(() => {});
    return out;
  };
  for (const end = Date.now() + ((TEST_BUILD && Number(process.env.PEERLINK_TEST_AW_WAIT_MS)) || WAIT_MS); Date.now() < end; await new Promise((r) => setTimeout(r, 40))) {
    const out = await take();
    if (out !== null) return out || null;
    // The worker ended with no answer (it failed): nothing for the agent, as when the hook itself fails.
    if (gone && !existsSync(`${base}.out`)) {
      await fs.rm(`${base}.in`, { force: true }).catch(() => {});
      return null;
    }
  }
  await fs.writeFile(`${base}.late`, "", { mode: 0o600 }).catch(() => {});
  const last = await take();
  if (last !== null) {
    await fs.rm(`${base}.late`, { force: true }).catch(() => {});
    return last || null;
  }
  let input: Record<string, unknown> = {};
  try {
    input = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    /* (the worker answers nothing then) */
  }
  const codex = argv.includes("--codex") || typeof input.turn_id === "string";
  const reason = shown(TAKES_LONGER, rootHere(input, codex));
  // (Claude Code: blocked, the line never stays in the model's history; Codex: stopped, "Hook stopped".)
  return hookJson(codex ? { continue: false, stopReason: reason } : { decision: "block", reason, hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true } });
}

/** The worker of viaWorker: the whole hook, with the longer limit; its answer goes to the hook, or (late) to state.json. */
async function workerMain(id: string, argv: string[]): Promise<void> {
  if (!/^[0-9a-f]{24}$/.test(id)) return;
  const base = path.join(peerlinkHome(), "run", `aw-${id}`);
  const raw = await fs.readFile(`${base}.in`, "utf8").catch(() => "");
  await fs.rm(`${base}.in`, { force: true }).catch(() => {});
  let out: string | null = null;
  try {
    out = await anywhereHook(raw, argv);
  } catch {
    out = null;
  }
  const save = async (): Promise<void> => {
    let text = "";
    try {
      const v = JSON.parse(out ?? "") as { stopReason?: unknown; reason?: unknown; systemMessage?: unknown };
      text = [v.systemMessage, typeof v.stopReason === "string" ? v.stopReason : v.reason].filter((x): x is string => typeof x === "string" && x.trim() !== "").join("\n\n");
    } catch {
      /* no answer */
    }
    if (text) await updateState((st) => void (st.notices = [...(st.notices ?? []), { text, at: Date.now() }].slice(-20)));
    await fs.rm(`${base}.late`, { force: true }).catch(() => {});
  };
  if (existsSync(`${base}.late`)) return save();
  await writeFileAtomic(`${base}.out`, out ?? "");
  // The hook can have given up between the look above and this write: then the answer is taken back here and saved.
  if (existsSync(`${base}.late`)) {
    const mine = `${base}.mine`;
    if (await fs.rename(`${base}.out`, mine).then(() => true, () => false)) {
      await fs.rm(mine, { force: true }).catch(() => {});
      await save();
    }
  }
}

/** `peerlink anywhere-hook [--codex]`: always exit 0; print at most one JSON line. */
export async function anywhereHookMain(argv: string[]): Promise<void> {
  // Only the one JSON line may reach the agent: the one-shot app's log lines would show up there.
  if (process.env.PEERLINK_ANYWHERE_DEBUG !== "1") process.stderr.write = (() => true) as typeof process.stderr.write;
  const w = argv.indexOf("--worker");
  if (w >= 0) {
    await workerMain(argv[w + 1] ?? "", argv.filter((_, i) => i !== w && i !== w + 1)).catch(() => {});
    process.exit(0);
  }
  let out: string | null = null;
  try {
    // A big paste reaches the hook whole (seen: 1.2 MB); a message file can be 10 MB.
    const raw = await readStdin(16_000_000, 5000);
    out = WINDOWS ? await anywhereHook(raw, argv) : await viaWorker(raw, argv);
  } catch {
    out = null;
  }
  if (out) {
    const text = out;
    await new Promise<void>((resolve) => process.stdout.write(text, () => resolve()));
  }
  process.exit(0);
}

// ------------------------------------------------------------------ install and remove

interface CodexRecord {
  /** The real file (a symlinked hooks.json is changed at its target). */
  path: string;
  command: string;
  /** peerlink created the file (uninstall deletes it while nobody changed it). */
  created: boolean;
  /** The exact bytes before peerlink's change (a 0600 file), or null. */
  backup: string | null;
  /** SHA-256 of the file right after peerlink wrote it. */
  hash: string;
}

interface AnywhereRecord {
  v: 1;
  claude?: boolean;
  /** The full plugin is installed (off for the user). */
  claudeFull?: boolean;
  /** The Node.js in the full plugin, and the plugin's version (see pluginVersion). */
  claudeNode?: string;
  claudeVersion?: string;
  /** Projects where the first peerlink command turned the full plugin on (uninstall turns them off). */
  projects?: string[];
  /** Codex projects that peerlink turned on, and which of the two files it created there. */
  /** Codex projects where an older version turned itself on (setup takes it out of them). */
  codexProjects?: Array<{ dir: string; createdConfig: boolean; createdHooks: boolean }>;
  /** peerlink's server in the user's Codex config.toml. */
  codexServer?: { path: string; created: boolean; noEol?: true };
  codex?: CodexRecord;
}

async function readAnywhereRecord(): Promise<AnywhereRecord | null> {
  try {
    const r = JSON.parse(await fs.readFile(recordFile(), "utf8")) as AnywhereRecord;
    return isObj(r) && r.v === 1 ? r : null;
  } catch {
    return null;
  }
}

/** Change anywhere.json under a lock (two sessions can turn peerlink on in two projects at the same time). */
async function changeRecord(fn: (r: AnywhereRecord) => void): Promise<void> {
  await withLock("anywhere", async () => {
    const r = await readAnywhereRecord();
    if (!r) return;
    fn(r);
    await writeFileAtomic(recordFile(), json(r));
  });
}

/** The plugin-anywhere folder: in the app copy, in this package, or in the repository (tests). */
function anywhereSource(app: string): string | null {
  for (const d of [path.join(app, "plugin-anywhere"), path.join(packageRoot(), "plugin-anywhere"), path.resolve(packageRoot(), "../../plugin-anywhere")]) {
    if (existsSync(path.join(d, "hooks", "filter.sh"))) return d;
  }
  return null;
}

async function readOrNull(file: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/**
 * Replace a file through a temp file in the same folder and a rename, with this mode. `before`: the
 * bytes the change was made from (null: the file must not exist yet); if the file changed meanwhile,
 * nothing is written and the result is false. undefined: no check.
 */
async function replaceFile(file: string, data: string | Buffer, mode: number, before: Buffer | null | undefined): Promise<boolean> {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await fs.writeFile(tmp, data, { mode, flag: "wx" });
    await fs.chmod(tmp, mode);
    if (before !== undefined) {
      const now = await readOrNull(file);
      if (before === null ? now !== null : now === null || !now.equals(before)) {
        await fs.rm(tmp, { force: true });
        return false;
      }
    }
    await renameOver(tmp, file);
    return true;
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/** Where a write to this file goes: the file itself, or the target of a symlink. */
async function realTarget(file: string): Promise<{ path: string } | { line: string }> {
  const st = await fs.lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (!st?.isSymbolicLink()) return { path: file };
  try {
    return { path: await fs.realpath(file) };
  } catch {
    return { line: `Codex: ${file} links to a file that does not exist, so peerlink did not change it.` };
  }
}

/** Codex's hooks.json, strictly: the object, or what is wrong with it. */
function parseHooks(bytes: Buffer): Record<string, unknown> | string {
  let v: unknown;
  try {
    v = JSON.parse(bytes.toString("utf8"));
  } catch {
    return "is not valid JSON";
  }
  if (!isObj(v)) return "is not a JSON object";
  if (v.hooks !== undefined && !isObj(v.hooks)) return 'has a "hooks" value that is not an object';
  for (const event of ["UserPromptSubmit", ...Object.keys(userHooks())]) {
    const list = (v.hooks as Record<string, unknown> | undefined)?.[event];
    if (list !== undefined && !(Array.isArray(list) && list.every((g) => isObj(g) && (g.hooks === undefined || Array.isArray(g.hooks)))))
      return `has a ${event} list that peerlink does not understand`;
  }
  return v;
}

function groupsOf(parsed: Record<string, unknown>, event: string): Array<Record<string, unknown>> {
  return ((parsed.hooks as Record<string, unknown> | undefined)?.[event] as Array<Record<string, unknown>> | undefined) ?? [];
}

const hasEntry = (parsed: Record<string, unknown>, command: string, event = "UserPromptSubmit"): boolean =>
  groupsOf(parsed, event).some((g) => ((g.hooks as unknown[] | undefined) ?? []).some((h) => isObj(h) && h.command === command));

/** What peerlink has in the user's hooks.json: the prompt filter, and the hooks for an awake helper. */
const codexEntries = (command: string): Array<[string, { hooks: Array<{ type: string; command: string; timeout: number }> }]> => [
  ["UserPromptSubmit", { hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_S }] }],
  ...Object.entries(userHooks()).flatMap(([event, list]) => list.map((g): [string, typeof g] => [event, g])),
];

const changedLine = (file: string): string => `Codex: ${file} changed while peerlink was writing it, so peerlink did not change it. Run setup again.`;

/**
 * Codex: peerlink's UserPromptSubmit entry in $CODEX_HOME/hooks.json. A new file has only that entry;
 * an existing file keeps every entry, and peerlink's goes last (Codex's trust records count entries).
 * Never trust records: Codex asks the user once ("Trust all and continue").
 */
const codexSkill = (): string => path.join(codexHome(), "skills", "add-invite-or-message-a-person-with-peerlink", "SKILL.md");

async function installCodex(prev: CodexRecord | undefined): Promise<{ rec?: CodexRecord; line?: string }> {
  const command = codexHookCommand();
  // An earlier version wrote another command: its entry goes first.
  if (prev && prev.command !== command) {
    await removeCodex(prev);
    prev = undefined;
  }
  const where = await realTarget(path.join(codexHome(), "hooks.json"));
  if ("line" in where) return { line: where.line };
  const file = where.path;
  const before = await readOrNull(file);
  const entries = codexEntries(command);
  if (before === null) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const text = json({ hooks: Object.fromEntries(entries.map(([event, g]) => [event, [g]])) });
    if (!(await replaceFile(file, text, 0o600, null))) return { line: changedLine(file) };
    return { rec: { path: file, command, created: true, backup: null, hash: sha(text) } };
  }
  const parsed = parseHooks(before);
  if (typeof parsed === "string") return { line: `Codex: ${file} ${parsed}, so peerlink did not change it. Fix the file, then run setup again.` };
  const had = hasEntry(parsed, command);
  const missing = entries.filter(([event, g]) => !hasEntry(parsed, g.hooks[0]!.command, event));
  if (!missing.length) {
    // Already there (an earlier setup): nothing to write, and that setup's record stays.
    return { rec: prev && prev.path === file && prev.command === command ? prev : { path: file, command, created: false, backup: null, hash: sha(before) } };
  }
  const hooks = (parsed.hooks ??= {}) as Record<string, unknown>;
  // (At the end of each list: Codex's trust records count the entries.)
  for (const [event, g] of missing) ((hooks[event] ??= []) as unknown[]).push(g);
  const text = json(parsed);
  const mode = (await fs.stat(file)).mode & 0o777;
  // An update from a version with fewer entries: the bytes from before the first setup stay the ones to bring back, while
  // nobody else changed the file. With entries of peerlink in it, the file itself is no such copy.
  const same = prev !== undefined && prev.path === file && sha(before) === prev.hash ? prev : null;
  if (!same && !had) await replaceFile(backupFile(), before, 0o600, undefined);
  if (!(await replaceFile(file, text, mode, before))) return { line: changedLine(file) };
  return { rec: { path: file, command, created: same ? same.created : false, backup: same ? same.backup : had ? null : backupFile(), hash: sha(text) } };
}

/** The user's Codex config.toml: peerlink's server, asleep until a typed command wakes it. A problem line, or the record. */
async function installCodexServer(prev: AnywhereRecord["codexServer"]): Promise<{ rec?: AnywhereRecord["codexServer"]; line?: string }> {
  const where = await realTarget(path.join(codexHome(), "config.toml"));
  if ("line" in where) return { line: where.line };
  const before = await readOrNull(where.path);
  const text = before?.toString("utf8") ?? "";
  const next = withServer(text);
  const sends = "You can send messages from Codex, but they cannot come in.";
  if (next === "inline") return { line: `Codex: ${where.path} has "mcp_servers = { ... }" in one line, so peerlink cannot add itself there. ${sends} Write it as [mcp_servers.<name>] tables, then run setup again.` };
  if (next === "own") return { line: `Codex: ${where.path} has a peerlink server that setup did not write, so peerlink did not change it. ${sends} Delete its [mcp_servers.peerlink] table, then run setup again.` };
  const mine = prev?.path === where.path ? prev : undefined;
  const rec = mine ?? { path: where.path, created: before === null, ...(text && !text.endsWith("\n") ? { noEol: true as const } : {}) };
  if (next === text) return { rec };
  await fs.mkdir(path.dirname(where.path), { recursive: true });
  const mode = before === null ? 0o600 : (await fs.stat(where.path)).mode & 0o777;
  return (await replaceFile(where.path, next, mode, before)) ? { rec } : { line: changedLine(where.path) };
}

/** Uninstall: peerlink's server leaves config.toml, and the rest stays byte for byte. */
async function removeCodexServer(prev: AnywhereRecord["codexServer"]): Promise<string | null> {
  const where = prev ? { path: prev.path } : await realTarget(path.join(codexHome(), "config.toml"));
  if ("line" in where) return null;
  const before = await readOrNull(where.path);
  const rest = before === null ? null : withoutServer(before.toString("utf8"));
  if (rest === null) return null;
  if (!rest && prev?.created) {
    await fs.rm(where.path, { force: true });
    return null;
  }
  const text = prev?.noEol ? rest.replace(/\r?\n$/, "") : rest;
  return (await replaceFile(where.path, text, (await fs.stat(where.path)).mode & 0o777, before)) ? null : changedLine(where.path);
}

/**
 * Codex at uninstall: nobody changed the file since setup -> the exact old bytes come back (or the file
 * goes, if peerlink created it). Otherwise only peerlink's own entry is removed. A problem line, or null.
 */
async function removeCodex(prev: CodexRecord | undefined): Promise<string | null> {
  const command = prev?.command ?? codexHookCommand();
  const where = prev?.path ? { path: prev.path } : await realTarget(path.join(codexHome(), "hooks.json"));
  if ("line" in where) return null;
  const file = where.path;
  const now = await readOrNull(file);
  if (now === null) return null;
  if (prev && sha(now) === prev.hash) {
    if (prev.created) {
      await fs.rm(file, { force: true });
      return null;
    }
    const old = prev.backup ? await readOrNull(prev.backup) : null;
    if (old) return (await replaceFile(file, old, (await fs.stat(file)).mode & 0o777, now)) ? null : changedLine(file);
  }
  const parsed = parseHooks(now);
  if (typeof parsed === "string")
    return now.toString("utf8").includes("peerlink-filter")
      ? `Codex: ${file} ${parsed}, so peerlink could not remove its hook. Open the file and delete the entry with peerlink-filter in it.`
      : null;
  // (The shim's folder can be another one than now: PEERLINK_HOME changed.)
  const mine = (c: unknown): boolean => c === command || (typeof c === "string" && /peerlink-hook(?:\.mjs)?["']? --user /.test(c));
  const hooks = (parsed.hooks ?? {}) as Record<string, unknown>;
  let changed = false;
  for (const event of ["UserPromptSubmit", ...Object.keys(userHooks())]) {
    const kept: Array<Record<string, unknown>> = [];
    let here = false;
    for (const g of groupsOf(parsed, event)) {
      const hs = (g.hooks as unknown[] | undefined) ?? [];
      const rest = hs.filter((h) => !(isObj(h) && mine(h.command)));
      if (rest.length === hs.length) kept.push(g);
      else {
        here = true;
        if (rest.length) kept.push({ ...g, hooks: rest });
      }
    }
    if (!here) continue;
    changed = true;
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  if (!changed) return null;
  if (prev?.created && !Object.keys(hooks).length && Object.keys(parsed).every((k) => k === "hooks")) {
    await fs.rm(file, { force: true });
    return null;
  }
  return (await replaceFile(file, json(parsed), (await fs.stat(file)).mode & 0o777, now)) ? null : changedLine(file);
}

const unlessAlready = (e: { stderr?: string; message: string }): void => {
  if (!/already/i.test(`${e.stderr ?? ""} ${e.message}`)) throw e;
};
const output = (bin: string, args: string[]): Promise<string> =>
  run(bin, args, { timeout: 30000 }).then(
    (r) => r.stdout,
    () => "",
  );

/** The project's local Claude Code settings (never shared through git). */
const localSettings = (project: string): string => path.join(project, ".claude", "settings.local.json");

/**
 * The first peerlink command in a project (Claude Code): turn the full plugin on for this project only,
 * with the sharing bar and the allow rules for peerlink's low-risk tools, in the project's own
 * .claude/settings.local.json (merged; a file that is not valid JSON is left alone). The file is kept
 * out of git (.git/info/exclude). Returns true when peerlink was turned on now.
 */
export async function activateClaudeProject(project: string): Promise<Activation> {
  const rec = await readAnywhereRecord();
  if (!rec?.claudeFull || !path.isAbsolute(project) || !existsSync(project)) return null;
  const file = localSettings(project);
  let settings: Record<string, unknown> = {};
  // Only "no such file" means that there is none: a file that cannot be read is never replaced.
  let before: string | null;
  try {
    before = (await readOrNull(file))?.toString("utf8") ?? null;
  } catch {
    return "bad-settings";
  }
  if (before !== null && before.trim()) {
    try {
      const v: unknown = JSON.parse(before);
      if (!isObj(v)) return "bad-settings";
      settings = v;
    } catch {
      return "bad-settings";
    }
  }
  const enabled = isObj(settings.enabledPlugins) ? (settings.enabledPlugins as Record<string, unknown>) : {};
  if (enabled[FULL_PLUGIN] === true) return "already";
  if (await tracked(project, ".claude/settings.local.json")) return "shared";
  settings.enabledPlugins = { ...enabled, [FULL_PLUGIN]: true };
  // The bar (the user's own status line first, then peerlink's part), through the path that never changes.
  const { allowRules } = await import("./install.ts");
  // refreshInterval: the bar redraws every 5 s (fast commands and notices add no chat event that would redraw it).
  if (!settings.statusLine) settings.statusLine = { type: "command", command: shimCommand("status-line.mjs"), padding: 0, refreshInterval: 5 };
  const perms = isObj(settings.permissions) ? (settings.permissions as Record<string, unknown>) : {};
  const allow = Array.isArray(perms.allow) ? (perms.allow as unknown[]).filter((x): x is string => typeof x === "string") : [];
  settings.permissions = { ...perms, allow: [...new Set([...allow, ...allowRules()])] };
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, json(settings));
  // Out of git, for this clone only (the project's tracked .gitignore stays as it is).
  await excludeFromGit(project, [".claude/settings.local.json"]);
  await changeRecord((r) => {
    r.projects = [...new Set([...(r.projects ?? []), project])].slice(-500);
  });
  return "on";
}

/** Is this file in the project's git index (shared with the team)? Then peerlink must not write it. */
async function tracked(project: string, rel: string): Promise<boolean> {
  // (Also when the project is a folder inside a repository.) Exit code 1: git knows that it is not shared. Any
  // other failure (git is missing, or refuses a folder of another owner): a file that is there can be shared.
  return run("git", ["-C", project, "ls-files", "--error-unmatch", rel], { timeout: 3000 }).then(
    () => true,
    (e: { code?: unknown }) => {
      if (e.code === 1 || !existsSync(path.join(project, rel))) return false;
      for (let d = project; ; d = path.dirname(d)) {
        if (existsSync(path.join(d, ".git"))) return true;
        if (d === path.dirname(d)) return false;
      }
    },
  );
}

/** Add lines to the project's .git/info/exclude (this clone only), once. */
async function excludeFromGit(project: string, rels: string[]): Promise<void> {
  if (!rels.length) return;
  let file = path.join(project, ".git", "info", "exclude");
  let prefix = "";
  if (!existsSync(path.dirname(file))) {
    // A linked worktree (.git is a file), or a folder inside a repository: git knows the place.
    const out = await run("git", ["-C", project, "rev-parse", "--show-prefix", "--git-path", "info/exclude"], { timeout: 3000 }).then(
      (r) => r.stdout.split("\n"),
      () => [] as string[],
    );
    if (!out[1]) return; // not in a repository
    prefix = out[0] ?? "";
    file = path.resolve(project, out[1]);
    await fs.mkdir(path.dirname(file), { recursive: true });
  }
  const cur = await fs.readFile(file, "utf8").catch(() => "");
  const have = new Set(cur.split("\n"));
  const add = rels.map((r) => `${prefix}${r}`).filter((r) => !have.has(r));
  if (add.length) await fs.appendFile(file, `${cur && !cur.endsWith("\n") ? "\n" : ""}${add.join("\n")}\n`);
}

/** Uninstall: the lines that peerlink added there. */
async function includeInGit(project: string, rels: string[]): Promise<void> {
  const out = await run("git", ["-C", project, "rev-parse", "--show-prefix", "--git-path", "info/exclude"], { timeout: 3000 }).then(
    (r) => r.stdout.split("\n"),
    () => [] as string[],
  );
  if (!out[1]) return;
  const file = path.resolve(project, out[1]);
  const cur = await fs.readFile(file, "utf8").catch(() => null);
  if (cur === null) return;
  const gone = new Set(rels.map((r) => `${out[0] ?? ""}${r}`));
  const next = cur.split("\n").filter((l) => !gone.has(l)).join("\n");
  if (next !== cur) await fs.writeFile(file, next);
}

/** peerlink 0.3.0-rc.13 and older turned itself on in each Codex project: its table and hooks leave (files it made go when empty). */
async function deactivateCodexProject(p: { dir: string; createdConfig: boolean; createdHooks: boolean }): Promise<void> {
  const cfg = path.join(p.dir, ".codex", "config.toml");
  const text = await fs.readFile(cfg, "utf8").catch(() => null);
  const rest = text === null ? null : withoutServer(text);
  if (rest !== null) {
    if (rest.trim() || !p.createdConfig) await writeFileAtomic(cfg, rest, { mode: (await fs.stat(cfg)).mode & 0o777 });
    else await fs.rm(cfg, { force: true });
  }
  const hf = path.join(p.dir, ".codex", "hooks.json");
  const ht = await fs.readFile(hf, "utf8").catch(() => null);
  if (ht !== null) {
    try {
      const v = JSON.parse(ht) as { hooks?: Record<string, Array<{ hooks?: Array<{ command?: unknown }> }>> };
      for (const [event, list] of Object.entries(v.hooks ?? {})) {
        const keep = list.filter((g) => !(g.hooks ?? []).some((h) => typeof h.command === "string" && h.command.includes("peerlink-hook")));
        if (keep.length) v.hooks![event] = keep;
        else delete v.hooks![event];
      }
      if (v.hooks && !Object.keys(v.hooks).length) delete v.hooks;
      if (!Object.keys(v).length && p.createdHooks) await fs.rm(hf, { force: true });
      else await fs.writeFile(hf, json(v));
    } catch {
      /* not valid JSON: leave it */
    }
  }
  await includeInGit(p.dir, [...(p.createdConfig ? [".codex/config.toml"] : []), ...(p.createdHooks ? [".codex/hooks.json"] : [])]);
}

/** Uninstall: remove only peerlink's keys from a project's settings.local.json (the file goes when it is empty then). */
async function deactivateClaudeProject(project: string): Promise<void> {
  const file = localSettings(project);
  const text = await fs.readFile(file, "utf8").catch(() => null);
  if (text === null) return;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return;
  }
  if (!isObj(v)) return;
  const s = v as Record<string, unknown>;
  if (isObj(s.enabledPlugins)) {
    const e = { ...(s.enabledPlugins as Record<string, unknown>) };
    delete e[FULL_PLUGIN];
    if (Object.keys(e).length) s.enabledPlugins = e;
    else delete s.enabledPlugins;
  }
  const sl = s.statusLine as { command?: unknown } | undefined;
  if (typeof sl?.command === "string" && sl.command.includes("peerlink-hook") && sl.command.includes("status-line")) delete s.statusLine;
  if (isObj(s.permissions) && Array.isArray((s.permissions as { allow?: unknown }).allow)) {
    const p = s.permissions as { allow: unknown[] };
    p.allow = p.allow.filter((x) => !(typeof x === "string" && x.startsWith("mcp__plugin_peerlink_peerlink__")));
    if (!p.allow.length) delete (p as { allow?: unknown }).allow;
    if (!Object.keys(p).length) delete s.permissions;
  }
  if (Object.keys(s).length) await fs.writeFile(file, json(s));
  else await fs.rm(file, { force: true });
  await includeInGit(project, [".claude/settings.local.json"]);
}

/**
 * Claude Code: a separate tiny plugin from a marketplace folder on this computer, installed with Claude
 * Code's own plugin commands (peerlink never writes Claude Code's settings). Its only hook runs the filter.
 * A problem line, or null.
 */
async function installClaude(src: string, version: string, app: string, fullVersion: string): Promise<string | null> {
  const dir = marketplaceDir();
  // The full plugin: this app copy's Claude Code plugin (its paths already name this Node.js and copy).
  const full = existsSync(path.join(app, "claude-plugin"));
  await switchFull(dir, full ? path.join(app, "claude-plugin") : null, fullVersion);
  const plugin = path.join(dir, "plugin");
  await fs.mkdir(path.join(dir, ".claude-plugin"), { recursive: true });
  await fs.mkdir(path.join(plugin, ".claude-plugin"), { recursive: true });
  await fs.mkdir(path.join(plugin, "hooks"), { recursive: true });
  const manifest = JSON.parse(await fs.readFile(path.join(src, ".claude-plugin", "plugin.json"), "utf8")) as Record<string, unknown>;
  manifest.version = version;
  await fs.writeFile(path.join(plugin, ".claude-plugin", "plugin.json"), json(manifest));
  const hooks = JSON.parse(await fs.readFile(path.join(src, "hooks", "hooks.json"), "utf8")) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
  // (Windows: Node.js itself, with no shell, so it works with and without Git Bash.)
  for (const g of hooks.hooks.UserPromptSubmit ?? []) for (const h of g.hooks) Object.assign(h, WINDOWS ? { command: "node", args: [filterPath()] } : { command: claudeHookCommand() });
  // A prompt that the agent schedules for later never holds a peerlink line (it would come as the person's own): the same
  // schedule hook as in peerlink's plugin, through the hook shim (S6 of the sixth review).
  for (const g of hooks.hooks.PreToolUse ?? []) for (const h of g.hooks) Object.assign(h, WINDOWS ? { command: "node", args: [hookShimPath(), "signal.mjs", "Scheduled"] } : { command: `${shimCommand("signal.mjs Scheduled")} || exit 2` });
  // Tab completion and the moving dot (a module that runs inside Claude Code). (Each file switched in one step: an open session may read it.)
  for (const f of ["register.js", "complete.mjs", "paint.mjs", "root.mjs"]) await swapFile(path.join(plugin, "hooks", f), await fs.readFile(path.join(src, "hooks", f)));
  await swapFile(path.join(plugin, "hooks", "hooks.json"), json(hooks));
  // Plain words ("please add Ali"): a small skill tells the model which peerlink line the person types.
  await fs.rm(path.join(plugin, "skills"), { recursive: true, force: true });
  await fs.cp(path.join(src, "skills"), path.join(plugin, "skills"), { recursive: true });
  await fs.writeFile(
    path.join(dir, ".claude-plugin", "marketplace.json"),
    json({
      name: ANYWHERE_MARKETPLACE,
      description: "peerlink commands in every Claude Code session (written by peerlink setup).",
      owner: { name: "peerlink" },
      plugins: [
        { name: "peerlink-anywhere", source: "./plugin", description: manifest.description, version },
        ...(full ? [{ name: "peerlink", source: "./peerlink", description: "Your agent has friends now.", version: fullVersion }] : []),
      ],
    }),
  );
  const claude = claudeBin();
  try {
    // The same name from another folder (another peerlink home, or a folder that is gone): Claude Code would
    // keep loading that old copy. It goes, with its plugins, and this copy comes in its place.
    const from = await marketplaceFolder(claude);
    if (from !== null && from !== dir && (await fs.realpath(from).catch(() => from)) !== (await fs.realpath(dir).catch(() => dir)))
      await run(claude, ["plugin", "marketplace", "remove", ANYWHERE_MARKETPLACE], { timeout: 60000 });
    if ((await output(claude, ["plugin", "marketplace", "list"])).includes(ANYWHERE_MARKETPLACE))
      await run(claude, ["plugin", "marketplace", "update", ANYWHERE_MARKETPLACE], { timeout: 60000 }).catch(() => {});
    else await run(claude, ["plugin", "marketplace", "add", dir], { timeout: 120000 }).catch(unlessAlready);
    if (await installedForUser(claude, ANYWHERE_PLUGIN)) {
      await run(claude, ["plugin", "update", ANYWHERE_PLUGIN], { timeout: 120000 }).catch(() => {});
      await run(claude, ["plugin", "enable", ANYWHERE_PLUGIN], { timeout: 60000 }).catch(() => {});
    } else await run(claude, ["plugin", "install", ANYWHERE_PLUGIN, "--scope", "user"], { timeout: 180000 }).catch(unlessAlready);
    if (full) {
      // Installed for the user, but off: no helper, hooks or monitor in any session until a project turns it on.
      if (await installedForUser(claude, FULL_PLUGIN))
        await run(claude, ["plugin", "update", FULL_PLUGIN, "--scope", "user"], { timeout: 120000 }).catch(() => {});
      else await run(claude, ["plugin", "install", FULL_PLUGIN, "--scope", "user"], { timeout: 180000 }).catch(unlessAlready);
      await run(claude, ["plugin", "disable", FULL_PLUGIN, "--scope", "user"], { timeout: 60000 }).catch(() => {});
    }
    // A copy of an older version in one project gets this version too (in that project's folder, as Claude Code asks).
    for (const p of await projectInstalls())
      if (p.version !== (p.id === FULL_PLUGIN ? fullVersion : version)) await run(claude, ["plugin", "update", p.id, "--scope", p.scope], { timeout: 120000, cwd: p.projectPath }).catch(() => {});
    return null;
  } catch (e) {
    return `Claude Code did not accept the peerlink-anywhere plugin (${firstLine(e)}). Run: claude plugin marketplace add ${dq(dir)} && claude plugin install ${ANYWHERE_PLUGIN} --scope user`;
  }
}

/**
 * One file of a plugin that an open Claude Code session may run now, written beside the old one and switched with one
 * rename: a session never meets a missing or half-written hook file (SET-088, START-030).
 */
async function swapFile(file: string, data: Buffer | string, mode?: number): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.new-${process.pid}`;
  await fs.writeFile(tmp, data, mode === undefined ? {} : { mode });
  await renameOver(tmp, file).catch(async (e: unknown) => {
    await fs.rm(tmp, { force: true });
    throw e;
  });
}

/**
 * The full plugin's folder "peerlink" in the marketplace folder (SET-088, START-030). Claude Code reads a plugin of a
 * marketplace folder in place ("read from that folder itself, never from the copy `claude plugin install` made"), so an
 * open session runs these hook files at each tool call. Each file is written beside the old one and switched with one
 * rename, the hook commands last; no file is deleted (an open session may still name one that the new version has not).
 * `from`: the plugin to copy; null: no full plugin (the folder goes).
 */
async function switchFull(dir: string, from: string | null, fullVersion: string): Promise<void> {
  const to = path.join(dir, "peerlink");
  if (!from) return void (await fs.rm(to, { recursive: true, force: true }));
  const files: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const e of await fs.readdir(path.join(from, rel), { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) await walk(r);
      else if (e.isFile()) files.push(r);
    }
  };
  await walk("");
  // (The lines that start the hooks, and the guard's first step, last: what they run is new already.)
  const last = (f: string) => Number(f === path.join("hooks", "hooks.json") || f === path.join("hooks", "guard.sh"));
  for (const f of files.sort((x, y) => last(x) - last(y))) {
    const st = await fs.stat(path.join(from, f));
    let data: Buffer | string = await fs.readFile(path.join(from, f));
    if (f === path.join(".claude-plugin", "plugin.json")) data = json({ ...(JSON.parse(data.toString("utf8")) as Record<string, unknown>), version: fullVersion });
    await swapFile(path.join(to, f), data, st.mode & 0o777);
  }
  // A skill, an agent or a command of an older version that this one has not (0.3.0-rc.3 to rc.5: the skill "/peerlink";
  // rc.3 to rc.17: the agents peer-task and task-watch): it would stay in Claude Code's lists. No hook file is among them.
  for (const kind of ["skills", "agents", "commands"]) {
    const now = new Set(await fs.readdir(path.join(from, kind)).catch(() => [] as string[]));
    for (const e of await fs.readdir(path.join(to, kind)).catch(() => [] as string[])) if (!now.has(e)) await fs.rm(path.join(to, kind, e), { recursive: true, force: true });
  }
}

/**
 * peerlink's plugins that Claude Code has in one project only (scope "local" or "project"): an older version put the full
 * plugin there (0.3.0-rc.3: "local" in the folder where it turned itself on). Claude Code keeps such a copy at its old
 * version, with the old commands, in that project. Read from Claude Code's own list; never changed here.
 */
async function projectInstalls(): Promise<Array<{ id: string; scope: string; projectPath: string; version: string }>> {
  const file = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "plugins", "installed_plugins.json");
  const all = await readJson<{ plugins?: Record<string, unknown> }>(file).catch(() => null);
  const out: Array<{ id: string; scope: string; projectPath: string; version: string }> = [];
  for (const id of [ANYWHERE_PLUGIN, FULL_PLUGIN]) {
    const list = all?.plugins?.[id];
    for (const e of Array.isArray(list) ? (list as Array<Record<string, unknown>>) : [])
      if ((e.scope === "local" || e.scope === "project") && typeof e.projectPath === "string" && existsSync(e.projectPath))
        out.push({ id, scope: e.scope, projectPath: e.projectPath, version: typeof e.version === "string" ? e.version : "" });
  }
  return out;
}

/**
 * The version of the full plugin. Claude Code copies a plugin once per version, and the copy names this
 * Node.js: after a Node.js switch the same peerlink version needs another plugin version, else Claude Code
 * keeps the copy with the old path.
 */
function pluginVersion(version: string, rec: AnywhereRecord): string {
  const had = rec.claudeVersion;
  if (!had || had.split("+")[0] !== version) return version;
  return rec.claudeNode === process.execPath ? had : `${version}+node.${sha(process.execPath).slice(0, 8)}`;
}

/** Checks for "peerlink doctor": is the prompt filter where each agent looks now? `plugins`: Claude Code's plugin list. */
export async function anywhereChecks(plugins: string): Promise<Array<{ name: string; ok: boolean; fix: string }>> {
  const rec = await readAnywhereRecord();
  const out: Array<{ name: string; ok: boolean; fix: string }> = [];
  if (rec?.claude || rec?.codex) {
    const gone = [filterPath(), envFile()].find((f) => !existsSync(f));
    out.push({ name: "peerlink commands in your sessions", ok: !gone, fix: `peerlink's prompt filter (${gone}) is gone, so peerlink commands do nothing in new sessions. Run: ${SETUP_LINE}` });
  }
  if (rec?.claude) out.push({ name: "peerlink commands in Claude Code", ok: plugins.includes(ANYWHERE_PLUGIN), fix: `Claude Code does not have peerlink's plugin any more. Run: ${SETUP_LINE}` });
  if (rec?.codex) {
    const file = path.join(codexHome(), "hooks.json");
    const parsed = parseHooks((await readOrNull(file).catch(() => null)) ?? Buffer.from("{}"));
    out.push({ name: "peerlink commands in Codex", ok: typeof parsed !== "string" && codexEntries(codexHookCommand()).every(([event, g]) => hasEntry(parsed, g.hooks[0]!.command, event)), fix: `peerlink's entry is not in ${file} (the file or CODEX_HOME changed after setup). Run: ${SETUP_LINE}` });
    const cfg = path.join(codexHome(), "config.toml");
    out.push({ name: "Messages into Codex", ok: withoutServer((await fs.readFile(cfg, "utf8").catch(() => "")) ?? "") !== null, fix: `peerlink's entry is not in ${cfg}, so messages cannot come into Codex. Run: ${SETUP_LINE}` });
    out.push({ name: "Codex trusts peerlink's hooks", ok: await hooksTrusted(), fix: 'Start Codex. When it says "Hooks need review", choose "Trust all and continue".' });
  }
  return out;
}

/** The folder that Claude Code has for peerlink's marketplace name, or null (none, or an older Claude Code that cannot say). */
async function marketplaceFolder(claude: string): Promise<string | null> {
  try {
    const list = JSON.parse(await output(claude, ["plugin", "marketplace", "list", "--json"])) as Array<{ name?: unknown; path?: unknown }>;
    const hit = list.find((m) => m.name === ANYWHERE_MARKETPLACE);
    return typeof hit?.path === "string" ? hit.path : null;
  } catch {
    return null;
  }
}

/** Is this plugin installed for the user (not only in one project)? An older Claude Code: installed at all. */
async function installedForUser(claude: string, id: string): Promise<boolean> {
  try {
    const list = JSON.parse(await output(claude, ["plugin", "list", "--json"])) as Array<{ id?: unknown; scope?: unknown }>;
    return list.some((x) => x.id === id && x.scope === "user");
  } catch {
    return new RegExp(`(^|\\s)${escapeRe(id)}(\\s|$)`, "m").test(await output(claude, ["plugin", "list"]));
  }
}

async function removeClaude(known: boolean): Promise<void> {
  const claude = claudeBin();
  const has =
    known || (await output(claude, ["plugin", "list"])).includes(ANYWHERE_PLUGIN) || (await output(claude, ["plugin", "marketplace", "list"])).includes(ANYWHERE_MARKETPLACE);
  const inProjects = await projectInstalls();
  if (!has && !inProjects.length) return;
  for (const p of inProjects) await run(claude, ["plugin", "uninstall", p.id, "--scope", p.scope], { timeout: 60000, cwd: p.projectPath }).catch(() => {});
  await run(claude, ["plugin", "uninstall", FULL_PLUGIN, "--scope", "user"], { timeout: 60000 }).catch(() => {});
  await run(claude, ["plugin", "uninstall", ANYWHERE_PLUGIN, "--scope", "user"], { timeout: 60000 }).catch(() => {});
  await run(claude, ["plugin", "marketplace", "remove", ANYWHERE_MARKETPLACE], { timeout: 60000 }).catch(() => {});
}

async function appVersion(app: string): Promise<string> {
  try {
    const v = (JSON.parse(await fs.readFile(path.join(app, "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof v === "string" ? v : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * Install "commands anywhere" for these agents ("claude-code", "codex"; others are ignored). At every
 * setup: anywhere.env (this Node.js and this app folder) and the filter copy at its stable path.
 * Returns the agents where it is installed, and one plain line per problem.
 */
export async function installAnywhere(app: string, agents: string[]): Promise<{ installed: string[]; lines: string[] }> {
  const installed: string[] = [];
  const lines: string[] = [];
  const src = anywhereSource(app);
  if (!src) return { installed, lines: [`This copy of peerlink has no prompt filter (plugin-anywhere is missing). Run: ${SETUP_LINE}`] };
  await ensureHome();
  await writeFileAtomic(envFile(), `# peerlink "commands anywhere": the Node.js and the peerlink copy that the prompt filter starts (written by peerlink setup).\nPEERLINK_NODE=${sq(process.execPath)}\nPEERLINK_APP=${sq(app)}\n${WINDOWS && process.env.PEERLINK_HOME ? `PEERLINK_OWN_HOME=${sq(process.env.PEERLINK_HOME)}\n` : ""}`);
  await fs.mkdir(path.dirname(filterPath()), { recursive: true, mode: 0o700 });
  await replaceFile(filterPath(), await fs.readFile(path.join(src, "hooks", WINDOWS ? "filter.mjs" : "filter.sh")), 0o755, undefined);
  const rec: AnywhereRecord = (await readAnywhereRecord()) ?? { v: 1 };
  // Before the user's entries: in the home folder a project's files are the user's own ones.
  if (agents.includes("codex")) {
    for (const p of rec.codexProjects ?? []) await deactivateCodexProject(p).catch(() => {});
    delete rec.codexProjects;
  }
  // CODEX_HOME changed since the last setup: peerlink's entry leaves the old folder first.
  if (agents.includes("codex") && rec.codex) {
    const now = await realTarget(path.join(codexHome(), "hooks.json")).catch(() => null);
    if (now && "path" in now && now.path !== rec.codex.path) {
      await removeCodex(rec.codex).catch(() => null);
      await removeCodexServer(rec.codexServer).catch(() => null);
      delete rec.codexServer;
      await removeCodexSkills().catch(() => {});
      await fs.rm(path.join(path.dirname(rec.codex.path), "skills", "add-invite-or-message-a-person-with-peerlink"), { recursive: true, force: true }).catch(() => {});
      delete rec.codex;
    }
  }
  const version = await appVersion(app);
  const fullVersion = pluginVersion(version, rec);
  const [claude, codex] = await Promise.all([
    agents.includes("claude-code") ? installClaude(src, version, app, fullVersion).catch((e: unknown) => `Claude Code: ${firstLine(e)}`) : Promise.resolve(undefined),
    agents.includes("codex") ? installCodex(rec.codex).catch((e: unknown) => ({ line: `Codex: ${firstLine(e)}` }) as { rec?: CodexRecord; line?: string }) : Promise.resolve(undefined),
  ]);
  if (claude === null) {
    rec.claude = true;
    rec.claudeFull = existsSync(path.join(app, "claude-plugin"));
    rec.claudeNode = process.execPath;
    rec.claudeVersion = fullVersion;
    installed.push("claude-code");
  } else if (typeof claude === "string") lines.push(claude);
  if (codex?.rec) {
    rec.codex = codex.rec;
    installed.push("codex");
    // After its hooks: the server must never be there without its guard.
    await writeToolsFile();
    const server = await installCodexServer(rec.codexServer).catch((e: unknown) => ({ line: `Codex: ${firstLine(e)}` }) as { rec?: AnywhereRecord["codexServer"]; line?: string });
    if (server.rec) rec.codexServer = server.rec;
    else delete rec.codexServer;
    if (server.line) lines.push(server.line);
    await fs.mkdir(path.dirname(codexSkill()), { recursive: true });
    // The same small skill as in Claude Code (Codex has no user-invocable key).
    const skill = (await fs.readFile(path.join(src, "skills", "add-invite-or-message-a-person-with-peerlink", "SKILL.md"), "utf8")).replace(/^user-invocable: .*\n/m, "");
    await writeFileAtomic(codexSkill(), skill);
    await installCodexSkills(codexHome()).catch((e: unknown) => lines.push(`Codex: peerlink could not write its list for "$peerlink" (${firstLine(e)}). "peerlink ..." works as before.`));
  } else if (codex?.line) lines.push(codex.line);
  if (rec.claude || rec.codex)
    await withLock("anywhere", async () => {
      // A session can have turned peerlink on in a project while setup ran: the lists in the file count.
      const now = await readAnywhereRecord();
      if (now?.projects) rec.projects = now.projects;
      await writeFileAtomic(recordFile(), json(rec));
    });
  return { installed, lines };
}

/**
 * Remove "commands anywhere": the Claude Code plugin (best effort), peerlink's entry in Codex's
 * hooks.json (or the exact old file), and peerlink's own files. One plain line per problem.
 * `only`: one agent leaves (peerlink uninstall --agent); the other one and peerlink's own files stay.
 */
/**
 * The Claude Code sessions with peerlink on that are open now (a live helper: run/h-<pid>.json), by name. Uninstall names
 * them: their hook files go, so each tool call there is refused until they are closed (SET-088).
 */
export async function openClaudeSessions(): Promise<string[]> {
  const runDir = path.join(peerlinkHome(), "run");
  const names: string[] = [];
  const all = await allEndpoints().catch(() => []);
  for (const f of await fs.readdir(runDir).catch(() => [] as string[])) {
    const m = /^h-(\d+)\.json$/.exec(f);
    if (!m) continue;
    const reg = (JSON.parse((await fs.readFile(path.join(runDir, f), "utf8").catch(() => "")) || "{}") as { pid?: unknown; session?: unknown });
    const pid = typeof reg.pid === "number" ? reg.pid : Number(m[1]);
    if (!pidAlive(pid) || typeof reg.session !== "string") continue;
    const e = all.find((x) => x.id === reg.session);
    // (No agent in the file: Claude Code.)
    if (e && !e.agent && !names.includes(e.name)) names.push(e.name);
  }
  return names;
}

/** Uninstall's note for the Claude Code sessions that are open: what happens there, and the one step. */
export const openSessionsNote = (names: string[]): string | null =>
  names.length
    ? `${names.length === 1 ? `A Claude Code session is open: ${names[0]}.` : `${names.length} Claude Code sessions are open: ${names.join(", ")}.`} peerlink is gone from ${names.length === 1 ? "it" : "them"} now, so each tool call there is refused. Close ${names.length === 1 ? "it" : "them"}, then start Claude Code again.`
    : null;

export async function removeAnywhere(only?: string[]): Promise<string[]> {
  const lines: string[] = [];
  const rec = await readAnywhereRecord();
  const claude = !only || only.includes("claude-code");
  const codex = !only || only.includes("codex");
  // Projects that peerlink turned on: only peerlink's own keys leave their settings.local.json.
  if (claude) for (const p of rec?.projects ?? []) await deactivateClaudeProject(p).catch(() => {});
  if (codex) for (const p of rec?.codexProjects ?? []) await deactivateCodexProject(p).catch(() => {});
  if (claude) await removeClaude(rec?.claude === true).catch(() => {});
  let codexLine: string | null = null;
  try {
    if (codex) codexLine = (await removeCodexServer(rec?.codexServer)) ?? (await removeCodex(rec?.codex));
  } catch (e) {
    codexLine = `Codex: peerlink could not remove its hook from ${path.join(codexHome(), "hooks.json")} (${firstLine(e)}).`;
  }
  if (codexLine) lines.push(codexLine);
  // A Codex session that is open now keeps its sleeping loop, which needs nothing more.
  if (codex && !codexLine) await fs.rm(toolsFile(), { force: true }).catch(() => {});
  // (No record of Codex: peerlink's marked skills there go all the same.)
  if (codex && !rec?.codex) await removeCodexSkills(path.join(codexHome(), "skills")).catch(() => {});
  if (codex && rec?.codex) {
    await fs.rm(path.dirname(codexSkill()), { recursive: true, force: true }).catch(() => {});
    await removeCodexSkills(path.join(codexHome(), "skills")).catch(() => {});
    // Codex's skills folder goes only when it is empty.
    await fs.rmdir(path.dirname(path.dirname(codexSkill()))).catch(() => {});
  }
  if (only) {
    if (claude) await fs.rm(marketplaceDir(), { recursive: true, force: true }).catch(() => {});
    await changeRecord((r) => {
      if (claude) for (const k of ["claude", "claudeFull", "claudeNode", "claudeVersion", "projects"] as const) delete r[k];
      if (codex && !codexLine) for (const k of ["codex", "codexProjects", "codexServer"] as const) delete r[k];
    });
    return lines;
  }
  // With a Codex problem the record and the backup stay, so a later run can still finish.
  for (const f of [envFile(), filterPath(), lastFile(), ...(codexLine ? [] : [recordFile(), backupFile()])]) await fs.rm(f, { force: true }).catch(() => {});
  await fs.rm(marketplaceDir(), { recursive: true, force: true }).catch(() => {});
  return lines;
}

const agentNames = (list: string[]): string => list.map((a) => (a === "codex" ? "Codex" : "Claude Code")).join(" and ");

function showProblems(list: string[]): void {
  for (const l of list) wrap(l, 74).forEach((x, i) => line(i ? `  ${x}` : `${red("✗")} ${x}`));
}

