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
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { INVITE_BASE } from "./app.ts";
import { ensureHome, peerlinkHome, writeFileAtomic } from "./fsutil.ts";
import { claudeBin, codexHome, packageRoot, readRecord } from "./install.ts";
import { confirm, line, red, step, wrap } from "./ui.ts";
import type { SessionApp } from "./session-app.ts";

const run = promisify(execFile);

export const ANYWHERE_MARKETPLACE = "peerlink-anywhere";
export const ANYWHERE_PLUGIN = "peerlink-anywhere@peerlink-anywhere";
/** The agents allow the hook 25 s; peerlink answers by 20 s. */
const HOOK_TIMEOUT_S = 25;
const LIMIT_MS = 20_000;
/** The same prompt again within this time (a second Enter) runs nothing. */
const AGAIN_MS = 30_000;

export const RECEIVE_LINE = "To receive messages, start a session with peerlink.";
export const STILL_WORKING = "peerlink is still working on this. Type: peerlink status";
const PLAIN_SESSION = "This session was not started with peerlink, so it can send but cannot receive messages. To receive messages, start a session with peerlink.";

export const ANYWHERE_HELP = [
  "peerlink in this session (start with the word peerlink):",
  "  peerlink invite sara            invite Sara (you get a link to send her)",
  "  peerlink accept <link>          accept an invite link",
  "  peerlink message sara: <text>   send Sara a message",
  "  peerlink status                 your contacts and your last messages",
  PLAIN_SESSION,
].join("\n");

// ------------------------------------------------------------------ paths

const envFile = (): string => path.join(peerlinkHome(), "anywhere.env");
/** The filter's stable path: the hook commands point here and never change between versions. */
export const filterPath = (): string => path.join(peerlinkHome(), "bin", "peerlink-filter");
const recordFile = (): string => path.join(peerlinkHome(), "anywhere.json");
const backupFile = (): string => path.join(peerlinkHome(), "anywhere-codex-hooks.backup");
const marketplaceDir = (): string => path.join(peerlinkHome(), "anywhere-marketplace");
const lastFile = (): string => path.join(peerlinkHome(), "anywhere-last.json");

/** A double-quoted shell word (the agents run hook commands with a shell). */
const dq = (s: string): string => `"${s.replace(/[\\"$\x60]/g, "\\$&")}"`;
/** A single-quoted shell word (anywhere.env is sourced by /bin/sh). */
const sq = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;
export const claudeHookCommand = (): string => `sh ${dq(filterPath())}`;
/** Peerlink's entry in Codex's hooks.json is known by this exact command string. */
export const codexHookCommand = (): string => `sh ${dq(filterPath())} --codex`;

const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;
const sha = (b: string | Buffer): string => createHash("sha256").update(b).digest("hex");
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const firstLine = (e: unknown): string => {
  const x = e as { stderr?: string; message?: string };
  return (`${x.stderr ?? ""}`.trim() || `${x.message ?? e}`).split("\n")[0]!.slice(0, 200);
};

// ------------------------------------------------------------------ the runner (peerlink anywhere-hook)

export type AnywhereKind = "invite" | "accept" | "message" | "reply" | "status" | "help";

const NAME = String.raw`[\p{L}\p{N}][\p{L}\p{N}_.'-]{0,39}`;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Any line break: CR, LF, NEL, LINE SEPARATOR, PARAGRAPH SEPARATOR. */
const LINE_BREAK = new RegExp(`[\\r\\n${String.fromCharCode(0x85, 0x2028, 0x2029)}]`);

/**
 * The exact forms, and the words for runCommand (without "peerlink"). null: not one of them, so the
 * prompt goes to the model. One line only, and no tags of any source.
 */
export function anywhereForm(prompt: unknown): { kind: AnywhereKind; words: string } | null {
  if (typeof prompt !== "string") return null;
  const p = prompt.trim();
  if (!p || p.length > 4000) return null;
  if (LINE_BREAK.test(p) || /<[A-Za-z/!?]/.test(p)) return null;
  const m = /^peerlink +(\S.*)$/i.exec(p);
  if (!m) return null;
  const w = m[1]!.trim();
  if (/^(status|help)$/i.test(w)) return { kind: w.toLowerCase() as AnywhereKind, words: w.toLowerCase() };
  if (new RegExp(`^(?:invite|add) +${NAME}(?: ${NAME})?$`, "iu").test(w)) return { kind: "invite", words: w };
  if (new RegExp(`^accept +${escapeRe(INVITE_BASE)}/i/\\S+$`, "i").test(w)) return { kind: "accept", words: w };
  if (/^message +[^:]{1,80}?\s*:\s*\S/i.test(w)) return { kind: "message", words: w };
  if (/^reply(?: +[^:]{1,40}?)?\s*:\s*\S/i.test(w)) return { kind: "reply", words: w };
  return null;
}

const CLAUDE_PROC = /(^|\/)claude(\s|$)|\/claude\/versions\/|claude-code|@anthropic-ai\//;
const CODEX_PROC = /(^|\/)codex(-[A-Za-z0-9_.-]+)?(\s|$)/;
/** Claude Code without a screen (scripts, a model's Bash): claude -p / --print. */
const CLAUDE_NO_SCREEN = /\s(-p|--print)(\s|=|$)/;
/** Codex without a screen: codex exec (e), or Codex as an MCP server for another agent. */
const CODEX_NO_SCREEN = /\s(exec|e|mcp-server)(\s|$)/;

const testArgs = (): string | undefined => (process.env.VITEST ? process.env.PEERLINK_TEST_CLAUDE_ARGS : undefined);

/** The command line of the coding agent among this process's parents (up to 6), or null. */
async function agentCommandLine(): Promise<string | null> {
  const t = testArgs();
  if (t !== undefined) return t;
  if (process.platform === "win32") return null;
  let pid = process.ppid;
  for (let i = 0; i < 6 && pid > 1; i++) {
    let out: string;
    try {
      out = (await run("ps", ["-o", "ppid=,args=", "-p", String(pid)], { timeout: 2000 })).stdout.trim();
    } catch {
      return null;
    }
    const m = /^(\d+)\s+([\s\S]*)$/.exec(out);
    if (!m) return null;
    if (CLAUDE_PROC.test(m[2]!) || CODEX_PROC.test(m[2]!)) return m[2]!;
    pid = Number(m[1]);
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
  if (CODEX_PROC.test(args) && !CLAUDE_PROC.test(args)) return !CODEX_NO_SCREEN.test(` ${args}`);
  return !CLAUDE_NO_SCREEN.test(` ${args}`);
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
  await writeFileAtomic(lastFile(), JSON.stringify({ key, at: now })).catch(() => {});
  return false;
}

/** Hints in session words ("type: add <name>") become the words that work in a plain session. */
export function forPlainSession(text: string): string {
  return text.replace(/\btype: add /g, "type: peerlink invite ").replace(/\btype: (message|accept|reply) /g, "type: peerlink $1 ");
}

/** status: the first line is about the one-shot connection, not about this session. */
function plainStatus(say: string): string {
  const [first = "", ...more] = say.split("\n");
  return [first.replace(/^This session(?: \("[^"]*"\))?: /, "peerlink: "), PLAIN_SESSION, ...more].join("\n");
}

type RunCommand = (app: SessionApp, input: string) => Promise<Record<string, unknown>>;

/** Run one allowed command in the terminal app; the text to show. (Exported for tests.) */
export async function runForm(app: SessionApp, runCommand: RunCommand, form: { kind: AnywhereKind; words: string }): Promise<string> {
  // The person typed it: a new user turn (the turn guard is clean in a one-shot app).
  app.lastUserPromptAt = Date.now();
  let r = await runCommand(app, form.words);
  if (r.status === "needs_confirmation") {
    // The person typed the whole command with its text, so the command is the answer to the question.
    // (A yes must come after the question: wait 2 ms so the times differ.)
    await new Promise((res) => setTimeout(res, 2));
    app.lastUserPromptAt = Date.now();
    r = await app.answerOpenQuestion(true);
  }
  let say = typeof r.say === "string" ? r.say : typeof r.ask === "string" ? r.ask : typeof r.note === "string" ? r.note : "Done.";
  // A choice (which of Sara's sessions): nothing was sent; one line to type for each option.
  const options = ((r.choose as { options?: Array<{ then?: unknown }> } | undefined)?.options ?? [])
    .map((o) => o.then)
    .filter((t): t is string => typeof t === "string" && !t.includes("\n"));
  if (options.length) say = `${say}\nType one of:\n${options.map((t) => `  peerlink ${t}`).join("\n")}`;
  if (form.kind === "status") say = plainStatus(say);
  return forPlainSession(say);
}

/** Run the command with a 20 s limit, and always stop the one-shot app. */
async function runWithLimit(form: { kind: AnywhereKind; words: string }): Promise<string> {
  const held: { app: SessionApp | null } = { app: null };
  const work = (async (): Promise<string> => {
    const { terminalApp } = await import("./cli-flows.ts");
    const { runCommand } = await import("./command.ts");
    // The invite link is shown in the answer; it is not copied (the clipboard keeps a history).
    process.env.PEERLINK_NO_CLIPBOARD = "1";
    held.app = await terminalApp();
    return runForm(held.app, runCommand, form);
  })().catch((e: unknown) => forPlainSession(String((e as Error)?.message ?? e)));
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), LIMIT_MS)));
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
  if (text === null) return STILL_WORKING;
  return form.kind === "invite" || form.kind === "accept" || form.kind === "reply" ? `${text}\n${RECEIVE_LINE}` : text;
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
  const form = anywhereForm(input.prompt);
  if (!form) return null;
  if (!(await typedByPerson(input))) return null;
  // Codex: decision and reason only (no additionalContext: it would stay in the model's history).
  const codex = argv.includes("--codex") || typeof input.turn_id === "string";
  const block = (reason: string): string =>
    JSON.stringify(codex ? { decision: "block", reason } : { decision: "block", reason, hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true } });
  if (form.kind === "help") return block(ANYWHERE_HELP);
  if (form.kind !== "status" && (await seenRecently(typeof input.session_id === "string" ? input.session_id : "", form.words)))
    return block("Already done a moment ago, so nothing was done again. To see what happened, type: peerlink status");
  return block(await runWithLimit(form));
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

/** `peerlink anywhere-hook [--codex]`: always exit 0; print at most one JSON line. */
export async function anywhereHookMain(argv: string[]): Promise<void> {
  // Only the one JSON line may reach the agent: the one-shot app's log lines would show up there.
  if (process.env.PEERLINK_ANYWHERE_DEBUG !== "1") process.stderr.write = (() => true) as typeof process.stderr.write;
  let out: string | null = null;
  try {
    out = await anywhereHook(await readStdin(64 * 1024, 2000), argv);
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
    await fs.rename(tmp, file);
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
  const ups = (v.hooks as Record<string, unknown> | undefined)?.UserPromptSubmit;
  if (ups !== undefined && !(Array.isArray(ups) && ups.every((g) => isObj(g) && (g.hooks === undefined || Array.isArray(g.hooks)))))
    return "has a UserPromptSubmit list that peerlink does not understand";
  return v;
}

function promptGroups(parsed: Record<string, unknown>): Array<Record<string, unknown>> {
  return ((parsed.hooks as Record<string, unknown> | undefined)?.UserPromptSubmit as Array<Record<string, unknown>> | undefined) ?? [];
}

const hasEntry = (parsed: Record<string, unknown>, command: string): boolean =>
  promptGroups(parsed).some((g) => ((g.hooks as unknown[] | undefined) ?? []).some((h) => isObj(h) && h.command === command));

const changedLine = (file: string): string => `Codex: ${file} changed while peerlink was writing it, so peerlink did not change it. Run setup again.`;

/**
 * Codex: peerlink's UserPromptSubmit entry in $CODEX_HOME/hooks.json. A new file has only that entry;
 * an existing file keeps every entry, and peerlink's goes last (Codex's trust records count entries).
 * Never trust records: Codex asks the user once ("Trust all and continue").
 */
async function installCodex(prev: CodexRecord | undefined): Promise<{ rec?: CodexRecord; line?: string }> {
  const command = codexHookCommand();
  const where = await realTarget(path.join(codexHome(), "hooks.json"));
  if ("line" in where) return { line: where.line };
  const file = where.path;
  const before = await readOrNull(file);
  const entry = { hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_S }] };
  if (before === null) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const text = json({ hooks: { UserPromptSubmit: [entry] } });
    if (!(await replaceFile(file, text, 0o600, null))) return { line: changedLine(file) };
    return { rec: { path: file, command, created: true, backup: null, hash: sha(text) } };
  }
  const parsed = parseHooks(before);
  if (typeof parsed === "string") return { line: `Codex: ${file} ${parsed}, so peerlink did not change it. Fix the file, then run setup again.` };
  if (hasEntry(parsed, command)) {
    // Already there (an earlier setup): nothing to write, and that setup's record stays.
    return { rec: prev && prev.path === file && prev.command === command ? prev : { path: file, command, created: false, backup: null, hash: sha(before) } };
  }
  const hooks = (parsed.hooks ??= {}) as Record<string, unknown>;
  ((hooks.UserPromptSubmit ??= []) as unknown[]).push(entry);
  const text = json(parsed);
  const mode = (await fs.stat(file)).mode & 0o777;
  await replaceFile(backupFile(), before, 0o600, undefined);
  if (!(await replaceFile(file, text, mode, before))) return { line: changedLine(file) };
  return { rec: { path: file, command, created: false, backup: backupFile(), hash: sha(text) } };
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
  const kept: Array<Record<string, unknown>> = [];
  let changed = false;
  for (const g of promptGroups(parsed)) {
    const hs = (g.hooks as unknown[] | undefined) ?? [];
    const rest = hs.filter((h) => !(isObj(h) && h.command === command));
    if (rest.length === hs.length) kept.push(g);
    else {
      changed = true;
      if (rest.length) kept.push({ ...g, hooks: rest });
    }
  }
  if (!changed) return null;
  const hooks = parsed.hooks as Record<string, unknown>;
  if (kept.length) hooks.UserPromptSubmit = kept;
  else delete hooks.UserPromptSubmit;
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

/**
 * Claude Code: a separate tiny plugin from a marketplace folder on this computer, installed with Claude
 * Code's own plugin commands (peerlink never writes Claude Code's settings). Its only hook runs the filter.
 * A problem line, or null.
 */
async function installClaude(src: string, version: string): Promise<string | null> {
  const dir = marketplaceDir();
  const plugin = path.join(dir, "plugin");
  await fs.mkdir(path.join(dir, ".claude-plugin"), { recursive: true });
  await fs.mkdir(path.join(plugin, ".claude-plugin"), { recursive: true });
  await fs.mkdir(path.join(plugin, "hooks"), { recursive: true });
  const manifest = JSON.parse(await fs.readFile(path.join(src, ".claude-plugin", "plugin.json"), "utf8")) as Record<string, unknown>;
  manifest.version = version;
  await fs.writeFile(path.join(plugin, ".claude-plugin", "plugin.json"), json(manifest));
  const hooks = JSON.parse(await fs.readFile(path.join(src, "hooks", "hooks.json"), "utf8")) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
  for (const g of hooks.hooks.UserPromptSubmit ?? []) for (const h of g.hooks) h.command = claudeHookCommand();
  await fs.writeFile(path.join(plugin, "hooks", "hooks.json"), json(hooks));
  await fs.writeFile(
    path.join(dir, ".claude-plugin", "marketplace.json"),
    json({
      name: ANYWHERE_MARKETPLACE,
      description: "peerlink commands in every Claude Code session (written by peerlink setup).",
      owner: { name: "Lotfy", url: "https://lotfy.ai" },
      plugins: [{ name: "peerlink-anywhere", source: "./plugin", description: manifest.description, version }],
    }),
  );
  const claude = claudeBin();
  try {
    if ((await output(claude, ["plugin", "marketplace", "list"])).includes(ANYWHERE_MARKETPLACE))
      await run(claude, ["plugin", "marketplace", "update", ANYWHERE_MARKETPLACE], { timeout: 60000 }).catch(() => {});
    else await run(claude, ["plugin", "marketplace", "add", dir], { timeout: 120000 }).catch(unlessAlready);
    if ((await output(claude, ["plugin", "list"])).includes(ANYWHERE_PLUGIN)) {
      await run(claude, ["plugin", "update", ANYWHERE_PLUGIN], { timeout: 120000 }).catch(() => {});
      await run(claude, ["plugin", "enable", ANYWHERE_PLUGIN], { timeout: 60000 }).catch(() => {});
    } else await run(claude, ["plugin", "install", ANYWHERE_PLUGIN, "--scope", "user"], { timeout: 180000 }).catch(unlessAlready);
    return null;
  } catch (e) {
    return `Claude Code did not accept the peerlink-anywhere plugin (${firstLine(e)}). Run: claude plugin marketplace add ${dq(dir)} && claude plugin install ${ANYWHERE_PLUGIN} --scope user`;
  }
}

async function removeClaude(known: boolean): Promise<void> {
  const claude = claudeBin();
  const has =
    known || (await output(claude, ["plugin", "list"])).includes(ANYWHERE_PLUGIN) || (await output(claude, ["plugin", "marketplace", "list"])).includes(ANYWHERE_MARKETPLACE);
  if (!has) return;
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
  if (process.platform === "win32") return { installed, lines: ["peerlink commands in every session do not work on Windows yet."] };
  const src = anywhereSource(app);
  if (!src) return { installed, lines: ["This copy of peerlink has no prompt filter (plugin-anywhere is missing). Run: npx -y peerlink-cli setup"] };
  await ensureHome();
  await writeFileAtomic(envFile(), `# peerlink "commands anywhere": the Node.js and the peerlink copy that the prompt filter starts (written by peerlink setup).\nPEERLINK_NODE=${sq(process.execPath)}\nPEERLINK_APP=${sq(app)}\n`);
  await fs.mkdir(path.dirname(filterPath()), { recursive: true, mode: 0o700 });
  await replaceFile(filterPath(), await fs.readFile(path.join(src, "hooks", "filter.sh")), 0o755, undefined);
  const rec: AnywhereRecord = (await readAnywhereRecord()) ?? { v: 1 };
  const version = await appVersion(app);
  const [claude, codex] = await Promise.all([
    agents.includes("claude-code") ? installClaude(src, version).catch((e: unknown) => `Claude Code: ${firstLine(e)}`) : Promise.resolve(undefined),
    agents.includes("codex") ? installCodex(rec.codex).catch((e: unknown) => ({ line: `Codex: ${firstLine(e)}` }) as { rec?: CodexRecord; line?: string }) : Promise.resolve(undefined),
  ]);
  if (claude === null) {
    rec.claude = true;
    installed.push("claude-code");
  } else if (typeof claude === "string") lines.push(claude);
  if (codex?.rec) {
    rec.codex = codex.rec;
    installed.push("codex");
  } else if (codex?.line) lines.push(codex.line);
  if (rec.claude || rec.codex) await writeFileAtomic(recordFile(), json(rec));
  return { installed, lines };
}

/**
 * Remove "commands anywhere": the Claude Code plugin (best effort), peerlink's entry in Codex's
 * hooks.json (or the exact old file), and peerlink's own files. One plain line per problem.
 */
export async function removeAnywhere(): Promise<string[]> {
  const lines: string[] = [];
  const rec = await readAnywhereRecord();
  await removeClaude(rec?.claude === true).catch(() => {});
  let codexLine: string | null = null;
  try {
    codexLine = await removeCodex(rec?.codex);
  } catch (e) {
    codexLine = `Codex: peerlink could not remove its hook from ${path.join(codexHome(), "hooks.json")} (${firstLine(e)}).`;
  }
  if (codexLine) lines.push(codexLine);
  // With a Codex problem the record and the backup stay, so a later run can still finish.
  for (const f of [envFile(), filterPath(), lastFile(), ...(codexLine ? [] : [recordFile(), backupFile()])]) await fs.rm(f, { force: true }).catch(() => {});
  await fs.rm(marketplaceDir(), { recursive: true, force: true }).catch(() => {});
  return lines;
}

const agentNames = (list: string[]): string => list.map((a) => (a === "codex" ? "Codex" : "Claude Code")).join(" and ");

function showProblems(list: string[]): void {
  for (const l of list) wrap(l, 74).forEach((x, i) => line(i ? `  ${x}` : `${red("✗")} ${x}`));
}

/**
 * The setup step (after the agents are connected). In a terminal: one yes/no question (default yes);
 * no removes an earlier install. Off a terminal: only with --anywhere; an earlier install is kept up to
 * date (the filter must start this version). `line`: what scripts print (null: nothing).
 */
export async function anywhereForSetup(agents: string[], opts: { tty: boolean; flag: boolean }): Promise<{ installed: boolean; line: string | null }> {
  const targets = agents.filter((a) => a === "claude-code" || a === "codex");
  if (!targets.length || process.platform === "win32") return { installed: false, line: null };
  const before = await readAnywhereRecord();
  let want = targets;
  if (!opts.flag && opts.tty) {
    line();
    // Within 80 columns: the question's last line carries the (Y/n).
    const q = wrap(`Also catch peerlink commands in every ${agentNames(targets)} session? Each prompt costs a few milliseconds.`, 70);
    for (const l of q.slice(0, -1)) line(l);
    if (!(await confirm(q.at(-1) ?? "", true))) {
      if (before) showProblems(await removeAnywhere());
      return { installed: false, line: null };
    }
  } else if (!opts.flag) {
    if (!before) return { installed: false, line: null };
    want = [...(before.claude ? (["claude-code"] as const) : []), ...(before.codex ? (["codex"] as const) : [])];
  }
  const app = (await readRecord())?.app;
  if (!app) return { installed: false, line: null };
  const s = opts.tty ? step("Adding peerlink commands to every session…") : null;
  const r = await installAnywhere(app, want);
  const ok = r.installed.length > 0;
  // Codex asks once before it runs a new hook (peerlink never answers for the user).
  const trust = r.installed.includes("codex") && !before?.codex ? 'The next time Codex starts, it asks once about the new hook: choose "Trust all and continue".' : null;
  if (s) {
    if (ok) s.done(`peerlink commands work in every ${agentNames(r.installed)} session.`);
    else s.fail(r.lines[0] ?? "peerlink commands could not be added.");
    if (trust) for (const l of wrap(trust, 74)) line(`  ${l}`);
    showProblems(ok ? r.lines : r.lines.slice(1));
    return { installed: ok, line: null };
  }
  const parts = [
    ...(opts.flag && ok ? [`peerlink commands also work in every ${agentNames(r.installed)} session (type: peerlink invite <name>, peerlink accept <link>, peerlink status).`] : []),
    ...(opts.flag && trust ? [trust] : []),
    ...r.lines,
  ];
  return { installed: ok, line: parts.length ? parts.join(" ") : null };
}
