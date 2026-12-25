// Shared code for peerlink's plugin hooks. No dependencies, no network.
// Every hook finishes in well under 100 ms. signal.mjs exits 0 on any internal
// error; guard.mjs fails closed in a guarded turn (see guard.mjs).
import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { accessSync, closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { CODEX_ON_WINDOWS, WINDOWS, processes } from "./windows.mjs";
import { screenLine, shapeLog } from "./screen-rule.mjs";
import { GONE, ROOT, ROOT_TAKEN, SIGNED, joinedInvite, knownFirstWord, linksApart, secretLine, shown as shownAs, shownInTerminal, typedRoot, unknownWord } from "./root.mjs";
export { knownFirstWord, unknownWord };

export { ROOT, ROOT_TAKEN, linksApart };

export const home = () => process.env.PEERLINK_HOME || path.join(os.homedir(), ".peerlink");

/**
 * The folder of received files: the files of messages, kept for 24 hours. Never inside peerlink's own folder (its keys:
 * the guard keeps that folder closed for agents), and never in a project. A turn may read it, and never write it
 * (guard.mjs). The system's folder for such files: ~/Library/Caches on a Mac, %LOCALAPPDATA% on Windows, ~/.cache (or
 * $XDG_CACHE_HOME) elsewhere. With another peerlink folder (PEERLINK_HOME: tests, a second profile) one of its own beside
 * it. (Its name holds no ".peerlink" and no "peerlink-<digits>-": the guard's rules for peerlink's own places.)
 */
export function receivedHome(peerHome = process.env.PEERLINK_HOME) {
  if (process.env.PEERLINK_RECEIVED_DIR) return path.resolve(process.env.PEERLINK_RECEIVED_DIR);
  if (peerHome && path.resolve(peerHome) !== path.join(os.homedir(), ".peerlink")) {
    const h = path.resolve(peerHome);
    return path.join(path.dirname(h), `peerlink-received-${createHash("sha256").update(h).digest("hex").slice(0, 8)}`);
  }
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Caches", "peerlink-received");
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "peerlink-received");
  return path.join(process.env.XDG_CACHE_HOME && path.isAbsolute(process.env.XDG_CACHE_HOME) ? process.env.XDG_CACHE_HOME : path.join(os.homedir(), ".cache"), "peerlink-received");
}

/** Marks the file of the peerlink command that setup wrote (install.ts): both names, "peerlink" and "peer", have it. */
export const LAUNCHER_MARKER = 'peerlink launcher (written by "peerlink setup")';

let terminalKnown = null;
/**
 * The file that a shell here runs for a program name: the first one in the folders of PATH (a relative folder, and an
 * empty one, are the current folder). Windows: the current folder first (cmd.exe looks there first), with the endings of
 * PATHEXT and .ps1. macOS and Linux: a file that can run. null: none.
 */
export function firstOnPath(name, env = process.env, cwd = process.cwd()) {
  const dirs = String(env.PATH ?? env.Path ?? "").split(path.delimiter);
  const ends = WINDOWS ? [...String(env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean), ".PS1"] : [""];
  for (const d of WINDOWS ? [cwd, ...dirs] : dirs) {
    const dir = path.resolve(cwd, d || ".");
    for (const e of ends) {
      const f = path.join(dir, `${name}${e.toLowerCase()}`);
      try {
        if (!statSync(f).isFile()) continue;
        if (!WINDOWS) accessSync(f, fsConstants.X_OK);
        return f;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

/**
 * The name of the program in a terminal of this computer (root.mjs): "peer" where setup added the short name, and the
 * "peer" that a shell finds first (PATH; on Windows the current folder first) is peerlink's own launcher; else "peerlink".
 * So a text never tells the person or the agent to run "peer ..." where a project's file or another tool would run.
 * Setup records the file in install.json ("peer"); another program with that name is never replaced, so on such a
 * computer the record is empty and every text says "peerlink". (A shell alias or function "peer" is not seen here.)
 */
export function terminalRoot(homeDir = home()) {
  const now = Date.now();
  if (terminalKnown && terminalKnown.home === homeDir && now - terminalKnown.at < 2000) return terminalKnown.root;
  let root = ROOT.terminal;
  try {
    const file = JSON.parse(readFileSync(path.join(homeDir, "install.json"), "utf8")).peer;
    const own = (f) => typeof f === "string" && Boolean(f) && readFileSync(f, "utf8").slice(0, 400).includes(LAUNCHER_MARKER);
    if (own(file) && own(firstOnPath("peer"))) root = "peer";
  } catch {
    /* no setup record, or no such file: the long name */
  }
  terminalKnown = { home: homeDir, at: now, root };
  return root;
}

/** Setup changed its record in this process: the next text reads it again. */
export const terminalRootChanged = () => {
  terminalKnown = null;
};

/** A text of peerlink in the form of one place (root.mjs `shown`), with the name that the program has in a terminal here. */
export const shown = (text, root, terminal) => (typeof text === "string" && text.includes("peerlink ") ? shownAs(text, root, terminal ?? terminalRoot()) : text);

/** A text that a terminal shows (root.mjs `shownInTerminal`). */
export const inTerminal = (text, under, terminal = terminalRoot()) => shownInTerminal(text, terminal, under);
export const runDir = () => path.join(home(), "run");
/** Codex runs these hooks with "--codex". */
export const isCodexHook = () => process.argv.includes("--codex");

/**
 * The Codex process among the parents in a `ps -A -o pid=,ppid=,comm=` listing, starting at `pid`.
 * Codex runs each hook through the user's shell ($SHELL -lc "<command>"), so the hook's own parent is
 * usually that shell, not Codex. null when no Codex process is among the first 8 parents.
 */
export function codexAmongParents(ps, pid) {
  const map = new Map();
  for (const line of String(ps).split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) map.set(Number(m[1]), { ppid: Number(m[2]), comm: m[3].trim() });
  }
  // The Codex binary itself ("codex"); its helper processes ("codex-code-mode-host") never run hooks.
  for (let i = 0, at = pid; i < 8 && at > 1; i++) {
    const p = map.get(at);
    if (!p) return null;
    if (/(^|\/)codex$/.test(p.comm)) return at;
    at = p.ppid;
  }
  return null;
}

const CLAUDE_PROCESS = /(^|\/)claude(\s|$)|\/claude\/versions\/|[\/@]claude-code[\/@]|@anthropic-ai\//;
const SHELL = /^-?(?:\S*\/)?(?:(?:ba|z|da|k|fi|pw|power)?(?:sh|shell)|cmd)(\s|$)/i;
/** The Claude Code process above `pid` (its shells have peerlink's own paths in their command line: never one of them). */
export function claudeAmongParents(pid = process.ppid, info = processInfo) {
  try {
    for (let i = 0, at = pid; i < 8 && at > 1; i++) {
      const p = info(at);
      if (!SHELL.test(p.args) && CLAUDE_PROCESS.test(p.args)) return at;
      at = p.ppid;
    }
  } catch {
    /* the process is gone, or there is no ps */
  }
  return null;
}

let claudeFound;
let codexPid;
/**
 * The coding agent's process: Claude Code's CLAUDE_PID, or the Codex process above this hook (found
 * once per hook run). The guard file and the helper are found by it: with the shell's pid instead, a
 * Codex turn that handles a peer message would not be guarded.
 */
export const claudePid = () => {
  // Codex first: a CLAUDE_PID in the environment can come from a Claude Code session that started the
  // terminal Codex runs in (it names that Claude Code process, not this Codex session).
  if (!isCodexHook()) {
    const n = Number(process.env.CLAUDE_PID);
    if (Number.isInteger(n) && n > 1) return n;
    // An older Claude Code does not give its process id: it is the nearest one above this hook.
    // (Windows: it started this hook itself, with no shell in between, see setHookCommand.)
    if (claudeFound === undefined) claudeFound = WINDOWS ? process.ppid : claudeAmongParents();
    return claudeFound;
  }
  if (WINDOWS) return CODEX_ON_WINDOWS;
  if (process.env.VITEST && process.env.PEERLINK_TEST_CODEX_PID) return Number(process.env.PEERLINK_TEST_CODEX_PID);
  if (codexPid === undefined) {
    let found = null;
    try {
      found = codexAmongParents(processList(), process.ppid);
    } catch {
      /* no ps: the parent below */
    }
    codexPid = found ?? (process.ppid > 1 ? process.ppid : null);
  }
  return codexPid;
};

/**
 * Codex runs the hooks and MCP servers of ALL its windows from one background process, with the environment of
 * the first window. So the process id names no session there: the conversation (and the folder, until the helper
 * knows its conversation) does. readInput fills this in.
 */
const codexNow = { thread: null, cwd: null };
const THREAD = /^[A-Za-z0-9_-]{1,100}$/;

const realDir = (d) => {
  let real;
  try {
    real = realpathSync(d);
  } catch {
    real = path.resolve(d);
  }
  return WINDOWS ? real.toLowerCase() : real;
};

/** How well a helper fits a Codex conversation: 3 its own, 2 the same folder, 1 a folder inside the other, 0 not its helper. */
export function codexFit(r, thread, cwd) {
  if (typeof r.thread === "string" && r.thread) return r.thread === thread ? 3 : 0;
  if (!cwd || typeof r.cwd !== "string") return 2;
  const [a, b] = [realDir(cwd), realDir(r.cwd)];
  if (a === b) return 2;
  // The home folder holds every project: a session there is not the session of a project.
  if ([a, b].some((d) => d === realDir(os.homedir()) || realDir(path.join(d, ".codex")) === realDir(process.env.CODEX_HOME || path.join(os.homedir(), ".codex")))) return 0;
  const inside = (x, y) => x.startsWith(y.endsWith(path.sep) ? y : y + path.sep);
  return inside(a, b) || inside(b, a) ? 1 : 0;
}

/**
 * Does this command line run the agent without a screen (claude -p, codex exec)? `ps` joins the words, so a prompt
 * such as "add a -p flag" looks the same as options: only a flag in the place of an option counts.
 */
export function withoutScreen(args, agent) {
  const all = String(args).trim().split(/\s+/);
  const t = all.slice(all.findIndex((x) => (agent === "codex" ? /(^|\/)codex/ : /claude/).test(x)) + 1);
  const option = (x) => /^-/.test(x ?? "");
  if (agent === "codex") {
    for (let i = 0; i < t.length; i++) {
      if (/^(exec|e|mcp-server)$/.test(t[i])) return true;
      // An option can have a value: one plain word after it.
      if (!option(t[i]) && !option(t[i - 1])) return false;
    }
    return false;
  }
  const print = (x) => /^(-p|--print)(=|$)/.test(x ?? "");
  for (let i = 0; i < t.length && (option(t[i]) || option(t[i - 1])); i++) if (print(t[i])) return true;
  // claude "<prompt>" -p [options]: only options after it.
  return t.some((x, i) => print(x) && t.slice(i + 1).every((y, j, rest) => option(y) || option(rest[j - 1])));
}

/** Read the hook's JSON input from stdin (bounded in time and size). null when it is missing or not JSON. */
export function readInput(timeoutMs = 3000) {
  return new Promise((resolve) => {
    let buf = "";
    let over = false;
    const done = () => {
      if (over) return resolve(null);
      try {
        const j = buf ? JSON.parse(buf) : null;
        const v = j && typeof j === "object" && !Array.isArray(j) ? j : null;
        if (v && isCodexHook()) {
          codexNow.thread = typeof v.session_id === "string" && THREAD.test(v.session_id) ? v.session_id : null;
          codexNow.cwd = typeof v.cwd === "string" ? v.cwd : process.cwd();
        }
        resolve(v);
      } catch {
        resolve(null);
      }
    };
    const t = setTimeout(done, timeoutMs);
    // A letter outside ASCII can be cut in two between two pieces: the decoder keeps the first half.
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => {
      buf += d;
      // A big paste reaches the hook whole (seen: 1.2 MB); a message file can be 10 MB.
      if (buf.length > 16_000_000) over = true;
    });
    process.stdin.on("end", () => {
      clearTimeout(t);
      done();
    });
    process.stdin.on("error", () => {
      clearTimeout(t);
      done();
    });
  });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** What did not happen, as the first line: "Nothing was sent: ..." or "..., so nothing was sent." */
const NOT = { sent: "Not sent", changed: "Nothing changed", done: "Nothing done", opened: "Not opened", read: "Not read", saved: "Not saved", made: "Not made", asked: "Not asked", removed: "Nothing removed", blocked: "Not blocked" };
const VERB = Object.keys(NOT).join("|");
/** A line that says what to type. */
const STEP = /^(?:To|In|Type|Then|Or|First|Make|Connect|Give|Open|Start|Run|Check|Ask|Choose|Wait|Send|Put|Disconnect)\b.*?(?:\b(?:type|run)(?: there| in it| here| again)?: |: (?=(?:npx -y )?peerlink|\/peer\b|\$peerlink|\/reload))/;

/** Words of one line in lines of at most 78 columns, each with the same space before it. */
function folded(line, width) {
  const lead = /^ */.exec(line)[0];
  if (line.length <= width || /https?:/.test(line)) return [line];
  const out = [];
  let cur = lead;
  for (const w of line.slice(lead.length).split(" ")) {
    if (cur.length > lead.length && cur.length + 1 + w.length > width) {
      out.push(cur);
      cur = `${lead}${w}`;
    } else cur = cur.length > lead.length ? `${cur} ${w}` : `${lead}${w}`;
  }
  return [...out, cur];
}

/**
 * The one form of an answer (packages/peerlink/src/say.ts) for a text that is written as sentences: first what happened, or
 * that it did not happen; then why, with space around it; then what to type, on a line of its own. A text that has the form
 * already, a question with its text, a list and a link stay as they are. `width`: where lines are folded (an agent that
 * shows the text itself folds it in its own way: Infinity). What such an agent must do ("Ask the user ...") is not for the
 * person: it is left out of the lines that the person reads.
 */
export function clearLines(say, width = 78) {
  const text = String(say).replace(/, type(?= there| in it| here|:)(?: there| in it| here)?: (?=\/?peerlink|\/peer\b|\$peerlink|\/reload|npx )/g, ": ");
  if (/^[✓✗○●] |\n\n/.test(text) || /^(?:\s*>|\s+\S|\d+\. )/m.test(text)) return text;
  const parts = text.split("\n").flatMap((l) => (/https?:/.test(l) ? [l] : l.replace(/([.!?)]) (?=[A-Z"])/g, "$1\n").split("\n"))).filter((x) => x && !(width < Infinity && /^(?:Ask|Tell) the user\b/.test(x)));
  // A sentence and the next one belong together, until a step begins.
  const steps = parts.filter((x) => STEP.test(x));
  let rest = parts.filter((x) => !STEP.test(x));
  let head = "";
  // "Not sent: sara/payments is closed." says it in two words already.
  const short = /^(Not (?:sent|read|opened|saved|connected)): (.+)$/.exec(rest[0] ?? "");
  if (short) [head, rest] = [`✗ ${short[1]}`, [/^(?:you|this|that|the|it|no|a|an|too)\b/.test(short[2]) ? short[2].charAt(0).toUpperCase() + short[2].slice(1) : short[2], ...rest.slice(1)]];
  for (const [k, x] of short ? [] : rest.entries()) {
    const m = new RegExp(`^Nothing was (${VERB})(?: yet)?(?: to ([^:.]+))?(?:[:.]\\s*(.*))?$`).exec(x) ?? (k === 0 ? new RegExp(`^(.*), so nothing was (${VERB})\\b[^.]*\\.$`).exec(x) : null);
    if (!m) continue;
    const late = m[0].startsWith("Nothing was ");
    head = `✗ ${NOT[late ? m[1] : m[2]]}${late && m[2] ? ` to ${m[2]}` : ""}`;
    const why = late ? m[3] : `${m[1]}.`;
    rest = [...rest.slice(0, k), ...(why ? [why.charAt(0).toUpperCase() === why.charAt(0) || /^\S+ (?:is|has|shares|does)\b/.test(why) ? why : why.charAt(0).toUpperCase() + why.slice(1)] : []), ...rest.slice(k + 1)];
    break;
  }
  if (!head) {
    // Only a step, or one long sentence: there is no result to put first.
    if (!rest.length || (rest.length === 1 && !steps.length)) return parts.flatMap((l) => folded(l, width)).join("\n");
    head = rest.shift().replace(/(?<![.…])\.$/, "");
  }
  const body = [...(rest.length ? folded(`  ${rest.join(" ")}`, width) : []), ...steps.flatMap((l) => folded(`  ${l}`, width))];
  return [...folded(head, width), ...(body.length ? ["", ...body] : [])].join("\n");
}

/**
 * A line (after the word peerlink) with a mail address or the code from the mail: "email sara@...", "org omar@...",
 * "4821 7730", or with the signing secret of a service: "webhook start stripe whsec_...". The model must never read it, so its prompt is blocked and left out of the history, never only stopped.
 * (After "org", one word that is not a word of the command is an address, also with a wrong form; and every line with an @.
 * A sentence about the org, "peerlink org is slow, find out why", is for the model.)
 */
export const PRIVATE_LINE = /^(?:email\s+\S|webhooks?\s+start\s+(?:stripe|slack|linear|sentry|gitlab(?:-server)?)\s+\S|org\s+(?!(?:all|leave|prove|list|members|status|help)(?:\s|$))(?:\S+$|\S*@)|[\d\u0660-\u0669\u06f0-\u06f9](?:[\s-]*[\d\u0660-\u0669\u06f0-\u06f9]){7,}$)/iu;

/** A whole prompt that is only the 8 digits of a mail code: spaces and one hyphen between them, and nothing else. */
export function bareCode(prompt) {
  if (typeof prompt !== "string" || prompt.length > 40 || !/^[\s\d\u0660-\u0669\u06f0-\u06f9-]+$/u.test(prompt)) return false;
  return (prompt.match(/-/g) ?? []).length <= 1 && (prompt.match(/[\d\u0660-\u0669\u06f0-\u06f9]/gu) ?? []).length === 8;
}

/** A prompt that is only the secret of a service, while a webhook waits for it: "peerlink webhook start sentry <secret>". Or null. */
export function bareSecret(prompt) {
  try {
    const line = secretLine(prompt, readFileSync(path.join(home(), "run", "secret-open"), "utf8"));
    return line && `peerlink ${line}`;
  } catch {
    return null; // no webhook waits
  }
}

/**
 * Does a code of a mail wait? peerlink wrote run/code-open when a mail with a code went out for this account (the address
 * was typed in any conversation, in a terminal or at setup), and run/code-<conversation> (the older form) for one
 * conversation: the end time, and no code. Only then a typed line of only 8 digits is that code, in every conversation of
 * the account; at every other time such a line goes to the model as before. A broken or old file takes nothing.
 */
export function codeWaits(sessionId, now = Date.now()) {
  const fresh = (name) => {
    try {
      const until = Number(readFileSync(path.join(home(), "run", name), "utf8").trim());
      return Number.isFinite(until) && until > now && until < now + 16 * 60_000;
    } catch {
      return false;
    }
  };
  if (fresh("code-open")) return true;
  return typeof sessionId === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(sessionId) && fresh(`code-${sessionId}`);
}

/**
 * A typed command in every form that a person can give it, as "peerlink <words>": "/peer status" and "/peer-share sara"
 * (Claude Code, OpenCode, Antigravity), and from Codex's "$" list "$peerlink status", "$peerlink-share with sara" and
 * "$peerlink-to-sara-payments hello" (the words of such a name are in codex-skills.json, codex-skills.ts). `say`: no command
 * can run; this is the answer. Other text stays as it is: "/peerlink status" is no command any more, and "$peer is null"
 * never was one (root.mjs). `place`: "antigravity" has its own list, and "/peerlink" as its root when another skill has
 * "/peer" there (antigravity-plugin.ts writes that into the list).
 */
export const PASTED_INVITE = /^peer\s+(accept\s+https:\/\/peerlink-cli\.com\/i\/\S+(?:[ \t]+as[ \t]+\S.{0,39}|[ \t]+yes)?)$/i;
/**
 * One root word typed two times ("/peer peer message ...", "/peer peerlink message ...", "peerlink peer message ..."): the
 * line is that command once. Only before a word of peerlink ("peerlink peer review" stays as it is).
 */
export const oneRoot = (line) => String(line).replace(/^peerlink\s+(?:peer|peerlink)\s+(?=(\S+))/i, (all, word) => (knownFirstWord(word) ? "peerlink " : all));

export function typedCommand(prompt, place = "") {
  const form = typedCommandOnce(prompt, place);
  return { ...form, text: oneRoot(form.text) };
}

function typedCommandOnce(prompt, place) {
  const text = joinedInvite(typeof prompt === "string" ? prompt.trim() : "");
  // The line of an invite, pasted as it is: "peer accept https://peerlink-cli.com/i/#...". The plain word peer is no root
  // (a sentence can start with it: "peer review this change"); this one exact form, with a peerlink invite link, is safe.
  const pasted = PASTED_INVITE.exec(text);
  if (pasted) return { text: `peerlink ${pasted[1]}` };
  const list = place === "antigravity" ? "antigravity-commands.json" : "codex-skills.json";
  let record = null;
  const read = () => {
    try {
      record ??= JSON.parse(readFileSync(path.join(home(), list), "utf8"));
    } catch {
      record = {};
    }
    return record;
  };
  // Antigravity: "/peer status" (peerlink's skill in the person's folder), and the rows of peerlink's plugin, which
  // Antigravity names "/peerlink:message". Else: Claude Code's "/peer..." and Codex's "$peerlink...".
  const agy = place === "antigravity" ? (read().root === "peerlink" ? "peerlink" : "peer") : null;
  const m = typedRoot(text, agy ? { slash: ["peer", "peerlink"] } : { slash: SIGNED.claude.slash, dollar: SIGNED.codex.dollar });
  if (!m || (agy && m.root !== agy && !(m.root === "peerlink" && m.sep === ":"))) return { text };
  if (!m.name.startsWith("to-")) return { text: `peerlink${m.name ? ` ${m.name}` : ""}${m.rest}`.trim() };
  let words = null;
  const skills = read().skills;
  const hit = skills && Object.hasOwn(skills, `peerlink-${m.name}`) ? skills[`peerlink-${m.name}`]?.words : null;
  if (typeof hit === "string" && /^message [^:\n]{1,80}: $/.test(hit)) words = hit;
  if (!words) return { text, say: "That session is not shared with you now, so nothing was sent. To see the sessions: peerlink sessions" };
  const said = m.rest.replace(/^\s*:?\s*/, "");
  return said ? { text: `peerlink ${words}${said}` } : { text, say: `Type your text in the same line: ${place === "antigravity" ? `/peerlink:${m.name}` : `${m.sign}${m.root}-${m.name}`} <text>` };
}

/**
 * The root that the person types in this window (root.mjs). Codex: "$peerlink". Claude Code: "/peer" where peerlink's mod
 * has that command in this Claude Code process ("/peerlink" when another tool has "/peer"): the mod says it with each line
 * that it runs (`peerlink_root`), and keeps it in run/mod-<process id of Claude Code> for the other hooks. Where no mod
 * runs (the VS Code panel of an older version, safe mode), a slash name is unknown to Claude Code: the plain word.
 */
export function rootHere(input, codex = isCodexHook(), pid = claudePid()) {
  if (codex) return ROOT.codex;
  const known = (x) => (x === ROOT.claude || x === ROOT_TAKEN ? x : null);
  let kept = null;
  try {
    kept = pid > 1 ? readFileSync(path.join(runDir(), `mod-${pid}`), "utf8").trim() : null;
  } catch {
    /* no mod here */
  }
  return known(input?.peerlink_root) ?? known(kept) ?? "peerlink";
}

/**
 * Does this text hold a line that peerlink would take as a command of the person? Only a line with the root is one
 * (rooted: a plain line is never a command): one that starts with the word peerlink, or with a slash or dollar form of
 * it (/peer..., /peerlink, $peerlink), and the line of an invite, which is taken as it is pasted ("peer accept <link>").
 * Plain words ("yes", "share with eve") are no command any more, so they pass. (A sentence about peerlink, as in
 * "peerlink build is red", is none.)
 */
export function holdsPeerlinkLine(text) {
  if (typeof text !== "string") return false;
  // First the fast path's own reading of the whole text, across its line breaks ("peerlink\nshare eve", "peer\naccept
  // <link>"): what it would run is a peerlink line (M11 of the seventh review).
  if (fastLine(text) !== null) return true;
  // The text as a person would read it: full-width and other compatibility letters become plain ones, and signs that
  // cannot be seen are taken out ("ｐｅｅｒｌｉｎｋ yes", a zero-width sign before "peerlink").
  const plain = text.normalize("NFKC").replace(HIDDEN_SIGNS, "");
  return plain.split(/\r?\n|[\r\u2028\u2029\u0085]/).some((raw) => {
    const l = raw.replace(/^[\s"'`>*-]+/, "").replace(/["'`\s]+$/, "");
    // (A path or a file name is none: "/peerlink-notes.md", "peerlink-avatar-400.png".)
    if (/^(?:[/$]peer[\w:-]*(?=\s|$)|peerlink(?:\s+\S|-[a-z][\w-]*(?=\s|$)))/i.test(l) && !/^peerlink\s+(?:is|was|has|had|repo|project|build|tests?|code|docs?|issue|pr|ci)\b/i.test(l)) return true;
    // A peerlink command with its word anywhere in the line ("Run: peerlink share with eve", "1. peerlink yes",
    // "(peerlink yes)"): the slash and dollar forms, and the word peerlink before one of its commands. (Plain words
    // stay as they were: only at the start of a line, FAST.)
    for (const m of l.matchAll(/(?:^|[^\p{L}\p{N}_.\/~-])([/$]peer[\w:-]*(?=\s|$)|peerlink\s+\S.*)/giu)) {
      const w = m[1];
      if (/^[/$]peer/i.test(w) || AFTER_PEERLINK.test(w) || /^peerlink\s+(?:status|help|doctor|\d{1,2}(?:\s*:|\W*$))/i.test(w)) return true;
    }
    // (Plain words are no command any more: only the line of an invite, as it is pasted.)
    return /^peer\s+accept\s+https:\/\/peerlink-cli\.com\/i\//i.test(l);
  });
}
/**
 * The command that the fast path (signal.mjs UserPromptSubmit) takes from a typed prompt, read as it reads it, or null:
 * the root (typedCommand, rooted), then a word that peerlink has no more, or its words after the root (FAST, or a known
 * command word after the word peerlink).
 */
export function fastLine(prompt) {
  const said = typedCommand(prompt).text;
  if (!rooted(said)) return null;
  const gone = goneLine(said);
  const typed = Boolean(gone) || AFTER_PEERLINK.test(said);
  const args = gone ?? (typed ? said.replace(AFTER_PEERLINK, "").replace(/^add(?=\s+\S+$|$)/i, "invite").replace(/^msg(?=\s|$)/i, "message") : said);
  return args && (gone || FAST.test(args) || (typed && PREFIXED_COMMAND.test(args))) ? args : null;
}
/** Signs that cannot be seen (the same set as the helper takes out of a message: access.ts shownText). */
const HIDDEN_SIGNS = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]|\udb40[\udc00-\udfff]/g;

/**
 * A line is for peerlink only when it starts with its root: "/peer" (Codex: "$peerlink") or the word peerlink, which
 * typedCommand all turns into "peerlink ...". The one line with no root is the line of an invite, pasted as it is
 * ("peer accept <link>": typedCommand reads it too). A plain line ("share with sara", "reply: ok", "yes") is text for
 * the agent, in every agent: it can never be taken by mistake.
 */
export const rooted = (line) => typeof line === "string" && /^peerlink(?=\s|$)/i.test(line);

/**
 * The exact forms after the root that the fast path may try (the helper checks each one again before it does
 * anything). They count only in a line that has the root (`rooted`).
 */
export const FAST = /^(yes|no|service(?:\s+(?:stop|start|on|off|status))?|stop\s+work|accept\s+https:\/\/peerlink-cli\.com\/i\/\S+(?:\s+as\s+\S.{0,39})?|(?:un)?block\s+\S{1,40}|message\s+[^:\n]{1,80}:\s*\S[\s\S]*|reply(?:\s+[^:\n]{1,40})?\s*:\s*\S[\s\S]*|(?:add|invite)\s+[\p{L}\p{N}][\p{L}\p{N}_.-]{0,39}|share with\s+\S{1,40}|unshare\s+\S{1,40}|peerlink (status(?: all)?|help(?: \S{1,40})?|doctor)|send\s+\S{1,40}\s+the\s+files?\s+.+|file\s+[^:\n]{1,40}:\s*\S.*|(?:stop|allow)\s+files\s+from\s+\S{1,40}|files(?:\s+(?:on|off)(?:\s+\S{1,40})?)?|ask\s+\S{1,40}\s+for\s+access|(?:allow|deny)\s+\S{1,40}|get\s+\S.{0,119})$/iu;

/** "peerlink " in front of a command that has a form without it. ("peerlink status" keeps the word.) */
export const AFTER_PEERLINK = /^peerlink\s+(?=(?:not\s+now\b|result$|inbox|msg|service|invite|uninvite|add|accept|message|reply|share|unshare|block|unblock|send|files?|stop|allow|deny|ask|get|save|yes|no|rename|remove|requests|webhooks?|mcp|connect|username|email|org|whoami|uninstall|setup|hook|backup|restore|version|sessions|tell|\d{1,2}(?=\s*(?::|$)))\b|[\d\u0660-\u0669\u06f0-\u06f9](?:[\s-]*[\d\u0660-\u0669\u06f0-\u06f9]){7,}$)/i;

/**
 * Commands that run with no model after the word peerlink, also in a form that the exact patterns do not know (a name
 * of two words, "message <text>" with no name, "reply <text>", "send <file> to <name>"). Not "read" (the agent must
 * see the text), and not a sentence such as "remove the plugin".
 */
export const PREFIXED_COMMAND = /^(?:not\s+now(?:\s+\S.{0,200})?$|result$|(?:inbox|message|msg|tell|reply|send|rename|username|email|remove(?!\s+(?:the|this|it|from)\b)|requests|sessions|webhooks?|mcp|connect|invite|uninvite|accept|share|unshare|block|unblock|ask|allow|deny|files|get|save|doctor|whoami|uninstall|setup|hook|backup|restore|version)\b|service(?:\s+\S+)?$|stop\s+work$|org(?:\s+\S+|\s+leave\s+\S{1,40}|\s+\S*@.*)?$|(?:yes|no)\s+#[0-9A-Za-z]{6,26}$|yes\s+[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?\.?$|\d{1,2}\s*(?::|$)|[\d\u0660-\u0669\u06f0-\u06f9](?:[\s-]*[\d\u0660-\u0669\u06f0-\u06f9]){7,}$)/i;

/**
 * A line with a word that peerlink has no more (root.mjs GONE: the task words), after the root: the words for the helper,
 * which answers with one fixed text. Else null.
 */
export function goneLine(line) {
  if (!rooted(line)) return null;
  const words = line.replace(/^peerlink\s+/i, "");
  return GONE.test(words) ? words : null;
}

/** A typed line that may run with no model: the words for the helper (which checks them again), and whether "peerlink" was typed. */
export function fastCommand(line) {
  if (!rooted(line)) return null;
  const gone = goneLine(line);
  if (gone) return { args: gone, prefixed: true };
  const prefixed = AFTER_PEERLINK.test(line);
  // ("msg" is the short word of "message"; only after the root.)
  const args = prefixed ? line.replace(AFTER_PEERLINK, "").replace(/^add(?=\s+\S+$|$)/i, "invite").replace(/^msg(?=\s|$)/i, "message") : line;
  return args && (FAST.test(args) || (prefixed && PREFIXED_COMMAND.test(args))) ? { args, prefixed } : null;
}

/** The process id space: a container that shares ~/.peerlink with this computer has its own ids, with other meanings. */
export function pidSpace() {
  let ns = "";
  try {
    ns = process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : "";
  } catch {
    /* no /proc */
  }
  return `${os.hostname()} ${ns}`.trim();
}

/**
 * The helpers of THIS session: their ancestors contain CLAUDE_PID. An agent started inside another
 * agent's session has both processes among its helper's parents, so a helper that named another agent
 * process (agent_pid, from its SessionStart hook) is left out, and the nearest one wins. Normally one
 * helper; two when peerlink is loaded twice in one session (two plugin copies), the newest first.
 * Fallback: the same Claude session id. Codex: only the helpers that fit this conversation best (codexFit).
 */
export function findHelpers(sessionId) {
  const pid = claudePid();
  let byId = null;
  let mine = [];
  let files = [];
  try {
    files = readdirSync(runDir()).filter((f) => /^h-\d+\.json$/.test(f));
  } catch {
    return [];
  }
  for (const f of files) {
    let r;
    try {
      r = JSON.parse(readFileSync(path.join(runDir(), f), "utf8"));
    } catch {
      continue;
    }
    if (!r || typeof r !== "object" || (r.space !== undefined && r.space !== pidSpace()) || !alive(r.pid) || !keeperOf(r)) continue;
    // The helper of a run with no window serves the hooks of that run only: a window that the person opened beside the run
    // has no helper until the run ended (its prompt waits), so its commands and its end never reach the run's helper.
    if (typeof r.wake_run === "string" && r.wake_run !== process.env.PEERLINK_WAKE_RUN) continue;
    const depth = pid && Array.isArray(r.ancestors) ? r.ancestors.indexOf(pid) : -1;
    const other = Number.isInteger(r.agent_pid) && r.agent_pid !== pid;
    // Codex: the hooks in the user's own settings belong to the helpers from there, a project's hooks to the others.
    if (isCodexHook() && (r.own === true) !== (process.env.PEERLINK_CODEX_USER_HOOK === "1")) continue;
    const fit = isCodexHook() ? codexFit(r, sessionId, codexNow.cwd) : 2;
    if (!fit) continue;
    if (depth >= 0 && !other) mine.push({ r, depth, fit, exact: r.agent_pid === pid });
    else if (depth < 0 && sessionId && r.claude_session_id === sessionId) byId = r;
  }
  if (!mine.length) return byId ? [byId] : [];
  const fit = Math.max(...mine.map((x) => x.fit));
  mine = mine.filter((x) => x.fit === fit);
  mine.sort((a, b) => Number(b.exact) - Number(a.exact) || a.depth - b.depth || (b.r.started_at ?? 0) - (a.r.started_at ?? 0));
  const best = mine[0].r;
  // Codex, and no helper knows this conversation yet: one takes it, and the others stay free for the other windows.
  if (isCodexHook() && fit < 3) return [best];
  return mine.map((x) => x.r).filter((r) => r === best || (typeof r.session === "string" && r.session === best.session)).slice(0, 3);
}

/** Wait until a helper of this session is there (a run's helper that is still starting), at most `ms`. */
export async function waitForHelpers(sessionId, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const found = findHelpers(sessionId);
    if (found.length) return found;
  }
  return [];
}

/**
 * A helper behind a keeper belongs to the window only while that window's keeper has the helper's mark: a keeper that is gone
 * can leave its number to a new one (packages/peerlink/src/keeper-sh.ts, "its mark").
 */
function keeperOf(r) {
  if (r.kept !== true || typeof r.keeper !== "string") return true;
  try {
    return readFileSync(path.join(runDir(), `k-${r.pid}.id`), "utf8").trim() === r.keeper;
  } catch {
    return false;
  }
}

/** The one helper that answers for this session. */
export const findHelper = (sessionId) => findHelpers(sessionId)[0] ?? null;

/**
 * The turn state that all helpers of this session know, the strictest one: guarded when any says so.
 * "timeout" when one of them runs but does not answer in time; null without an answer.
 */
export async function turnStateOf(helpers, waitMs = 1500) {
  const all = await Promise.all(helpers.map((h) => request(h, { event: "TurnState" }, waitMs, "timeout")));
  if (all.includes("timeout")) return "timeout";
  const states = all.filter((r) => r && typeof r === "object");
  const guarded = states.filter((r) => r.tainted === true);
  if (guarded.length < 2) return guarded[0] ?? states[0] ?? null;
  return {
    ...guarded[0],
    hook: guarded.every((r) => r.hook === guarded[0].hook) ? guarded[0].hook : null,
    exposed: guarded.some((r) => r.exposed === true),
  };
}

/**
 * Send one JSON line to the helper; its answer (parsed JSON, or true for "ok"), or null after waitMs
 * or on a connection error. `onTimeout`: the value for "the helper is there but did not answer in time".
 */
export async function request(helper, msg, waitMs = 60, onTimeout = null) {
  const first = await requestOnce(helper, msg, waitMs, onTimeout);
  if (first !== NO_HELPER) return first;
  // Behind a keeper (packages/peerlink/src/keeper.ts) a helper that ended comes back in about a second, with a new socket:
  // the hook waits for it. A turn's start or end must not get lost because the helper was just killed.
  if (helper?.kept !== true) return null;
  for (const end = Date.now() + KEPT_WAIT_MS; Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, 100));
    let now = null;
    try {
      now = JSON.parse(readFileSync(path.join(runDir(), `h-${helper.pid}.json`), "utf8"));
    } catch {
      /* being written */
    }
    if (!now?.sock || now.sock === helper.sock || !alive(now.pid) || !keeperOf(now)) continue;
    const r = await requestOnce(now, msg, waitMs, onTimeout);
    if (r !== NO_HELPER) return r;
  }
  return null;
}
const NO_HELPER = Symbol("no helper");
/** Under the time of the shortest hook that matters (Stop: 5 s). */
const KEPT_WAIT_MS = 3500;

function requestOnce(helper, msg, waitMs, onTimeout) {
  return new Promise((resolve) => {
    if (!helper?.sock) return resolve(null);
    let connected = false;
    const c = net.connect(helper.sock);
    c.setEncoding("utf8");
    let buf = "";
    const t = setTimeout(() => {
      c.destroy();
      resolve(onTimeout);
    }, waitMs);
    c.on("connect", () => {
      connected = true;
      c.write(`${JSON.stringify(msg)}\n`);
    });
    c.on("data", (d) => {
      buf += d;
      const i = buf.indexOf("\n");
      if (i < 0 && buf.length < 65536) return;
      clearTimeout(t);
      c.end();
      const line = (i < 0 ? buf : buf.slice(0, i)).trim();
      if (line === "ok") return resolve(true);
      try {
        resolve(JSON.parse(line));
      } catch {
        resolve(true);
      }
    });
    // Closed with no answer (the helper ended): do not wait for the time limit.
    for (const end of ["error", "close"])
      c.on(end, () => {
        clearTimeout(t);
        // Never reached it: nobody listens on this socket (the helper ended).
        resolve(connected ? null : NO_HELPER);
      });
  });
}

/** Send one JSON line to the helper; true when it answered within waitMs. */
export async function signal(helper, msg, waitMs = 60) {
  return (await request(helper, msg, waitMs)) !== null;
}

const taintFile = () => (claudePid() ? path.join(runDir(), `taint-${claudePid()}${isCodexHook() && codexNow.thread ? `-${codexNow.thread}` : ""}.json`) : null);

/**
 * The guard state of this session's current turn, or null when the turn is not guarded.
 * Fails closed: a taint file that exists but cannot be read or parsed counts as guarded.
 */
export function readTaint() {
  const f = taintFile();
  if (!f) return null;
  let raw;
  try {
    raw = readFileSync(f, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    return { tainted: true, from: "a peer", exposed: true, unreadable: true };
  }
  try {
    const t = JSON.parse(raw);
    if (t && t.tainted === false) return null;
    return { ...(t && typeof t === "object" ? t : {}), tainted: true, from: typeof t?.from === "string" ? t.from : "a peer" };
  } catch {
    return { tainted: true, from: "a peer", exposed: true, unreadable: true };
  }
}

/** Rename over a file. Windows refuses it for a moment while another program reads that file: try again (up to 0.4 s). */
function replaceWith(tmp, file) {
  for (let i = 0; ; i++) {
    try {
      return renameSync(tmp, file);
    } catch (e) {
      if (!WINDOWS || i >= 20 || !/^(EPERM|EACCES|EBUSY)$/.test(e?.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

export function writeTaint(t) {
  const f = taintFile();
  if (!f) return;
  try {
    mkdirSync(runDir(), { recursive: true, mode: 0o700 });
    const tmp = `${f}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(t), { mode: 0o600 });
    replaceWith(tmp, f);
  } catch {
    /* ignore */
  }
}

export function clearTaint() {
  const f = taintFile();
  if (f) {
    try {
      unlinkSync(f);
    } catch {
      /* none */
    }
  }
}

/**
 * peerlink channel tags in a prompt: <channel source="peerlink" or "plugin:peerlink:peerlink" ...>.
 * `kinds` keeps every kind="…" value of the tag: a forged second kind attribute must not hide a peer message.
 */
export function channelTags(prompt) {
  const out = [];
  if (typeof prompt !== "string") return out;
  const re = /<channel\s+source="(?:plugin:peerlink:)?peerlink"([^>]*)>/g;
  let m;
  while ((m = re.exec(prompt))) {
    const attrs = {};
    const kinds = [];
    for (const a of m[1].matchAll(/([A-Za-z0-9_]+)="([^"]*)"/g)) {
      if (a[1] === "kind") kinds.push(a[2]);
      if (!(a[1] in attrs)) attrs[a[1]] = a[2];
    }
    out.push({ ...attrs, kinds });
  }
  return out;
}

/** A tag that may carry a peer or webhook message: anything but one clean kind="system". */
export function fromPeerOrHook(tag) {
  const kinds = tag.kinds ?? (tag.kind ? [tag.kind] : []);
  return !(kinds.length === 1 && kinds[0] === "system");
}

/** The description of peerlink's plugin monitor (plugin.json); Claude Code puts it in the turn's prompt. */
export const MONITOR_SUMMARY = 'Monitor event: "peerlink inbox"';

/**
 * A run with no window works in this conversation now (the background service wrote its mark: wake-store.ts), and this hook
 * is not a hook of that run. Returns who it works for and since when, or null.
 */
export function runBeside(conversation) {
  if (typeof conversation !== "string" || !conversation) return null;
  try {
    const file = path.join(runDir(), `wake-${createHash("sha256").update(conversation).digest("hex").slice(0, 24)}.json`);
    const m = JSON.parse(readFileSync(file, "utf8"));
    if (!m || m.conv !== conversation || !alive(m.service)) return null;
    if (process.env.PEERLINK_WAKE_RUN && process.env.PEERLINK_WAKE_RUN === m.run) return null;
    return { for: String(m.for ?? "somebody").replace(/[\u0000-\u001f\u007f"<>]/g, " ").slice(0, 40), since: Number(m.since) || Date.now(), run: String(m.run) };
  } catch {
    return null;
  }
}

/** "This window saw a run beside it": its conversation in memory is older than the file. One small file for the window. */
const staleFile = (conversation) => path.join(runDir(), `wake-old-${createHash("sha256").update(`${conversation}|${claudePid() ?? 0}`).digest("hex").slice(0, 24)}`);
export function markStale(conversation, who) {
  try {
    writeFileSync(staleFile(conversation), String(who).slice(0, 40), { mode: 0o600 });
  } catch {
    /* the run folder cannot be written: the prompt is still held while the run works */
  }
}
export function staleFor(conversation) {
  try {
    return readFileSync(staleFile(conversation), "utf8") || "somebody";
  } catch {
    return null;
  }
}
export function clearStale(conversation) {
  rmSync(staleFile(conversation), { force: true });
}

/**
 * This window ended in the normal way (the agent's end hook says so). Written as a small file, so that the word is not lost
 * when no background service runs in this moment (wake-store.ts takeEnded reads it). `agentPid`: the agent's process that
 * this hook runs under; only the record of that window is marked by it.
 */
export function noteEnded(conversation, agentPid) {
  try {
    writeFileSync(path.join(runDir(), `wake-ended-${createHash("sha256").update(conversation).digest("hex").slice(0, 24)}.json`), JSON.stringify({ conv: conversation, at: Date.now(), ...(Number.isInteger(agentPid) && agentPid > 1 ? { agent_pid: agentPid } : {}) }), { mode: 0o600 });
  } catch {
    /* no run folder: peerlink is not set up here */
  }
}

/** One question to peerlink's background service (packages/peerlink/src/service-core.ts). null: no service, no answer. */
export async function askService(msg, waitMs = 1000) {
  try {
    const info = JSON.parse(readFileSync(path.join(runDir(), "service.json"), "utf8"));
    if (!alive(info.pid) || typeof info.key !== "string" || !/^[0-9a-f]{64}$/.test(info.key)) return null;
    // The service proves itself with the key of its start, which only this user's own folder holds (and so does this hook).
    const proof = (side, n) => createHmac("sha256", Buffer.from(info.key, "hex")).update(`${side}\n${n}`).digest("hex");
    const n = randomBytes(16).toString("hex");
    const r = await request({ sock: info.sock, pid: info.pid }, { ...msg, n, mac: proof("client", n) }, waitMs);
    if (!r || typeof r !== "object" || r.proof !== proof("service", n)) return null;
    const { proof: _p, ...answer } = r;
    return answer;
  } catch {
    return null;
  }
}

/** `peerlink stop work`, typed in a window beside a run: the hook asks the background service itself (no helper yet). */
export const stopRunBeside = (conversation) => askService({ event: "StopWork", conv: conversation }, 4000);

const hhmm = (t) => `${String(new Date(t).getHours()).padStart(2, "0")}:${String(new Date(t).getMinutes()).padStart(2, "0")}`;
/** The texts of a window beside a run (the same words as wake-helper.ts). */
export const besideLine = (b) => `peerlink works here for ${b.for} since ${hhmm(b.since)}\n  To end it now: peerlink stop work`;
export const besideWait = (b) =>
  `✗ Not started: peerlink works here for ${b.for}\n\n  Your text is still in the input box: press Enter when the work ended.\n  To end the work now: peerlink stop work`;
export const besideOld = (who) =>
  `✗ Not started: peerlink worked here for ${who}\n\n  This window does not show it yet. Your text is still in the input box.\n  To see it: type /resume and choose this conversation again`;

/** The one prompt of a run with no window that peerlink's background service starts (packages/peerlink/src/wake.ts). */
export const WAKE_PROMPT = "peerlink: something waits for this session. peerlink's next message here says what it is.";

/** A prompt made only of peerlink lines ("peerlink: ..."), as Codex shows a queued peerlink notice. */
export function peerlinkLinesOnly(prompt) {
  const lines = String(prompt).split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.length <= 20 && lines.every((l) => l.startsWith("peerlink: "));
}
const MONITOR_LINE = {
  // The line may end with the message itself: ...(#id): "text" (the helper cleans it; one line).
  // A question of a chat app ("peerlink mcp") has the same form with its own words.
  peer: /^peerlink: (?:new message|question|answer) from (.{1,200}?) \(#([0-9A-Za-z]{6,40})\)(?:: ".*")?$/,
  // A message that asks the owner first: the line has no text of its sender.
  wait: /^peerlink: a message from (.{1,200}?) waits for the user's yes \(#([0-9A-Za-z]{6,40})\)$/,
  hook: /^peerlink: new webhook event "([A-Za-z0-9_.-]{1,40})"(?: with the file [^()"#]{1,90})? \(#([0-9A-Za-z]{6,40})\)$/,
  // peerlink's own fixed lines, with no word of anybody else in them: a turn that only they start is no guarded turn.
  own: /^peerlink: peerlink doctor: this is a test event\. If you can read it, tell the user in one sentence: peerlink delivery works\.$/,
};

/**
 * Lines from peerlink's monitor in a prompt that Claude Code started for a monitor event
 * (`<task-notification>` with our monitor's summary). Same shape as channelTags. A line that is
 * not one of the known forms counts as a peer message from an unknown sender (guarded).
 */
/** The sender's name of a line "from nogli · desk · 2 files": the part before the session and the files (BUILD-003). */
const senderOfLine = (who) => String(who).split(" · ")[0].trim() || String(who);

export function monitorTags(prompt) {
  const out = [];
  if (typeof prompt !== "string") return out;
  // Codex: peerlink queues its lines into the session as a prompt of only those lines.
  if (isCodexHook() && peerlinkLinesOnly(prompt)) {
    for (const raw of prompt.split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      let x;
      if ((x = MONITOR_LINE.peer.exec(line) ?? MONITOR_LINE.wait.exec(line))) out.push({ kind: "peer", kinds: ["peer"], from_name: senderOfLine(x[1]), msg_id: x[2], monitor: true });
      else if ((x = MONITOR_LINE.hook.exec(line))) out.push({ kind: "hook", kinds: ["hook"], hook_name: x[1], msg_id: x[2], monitor: true });
      else out.push({ kind: "system", kinds: ["system"], monitor: true, ...(MONITOR_LINE.own.test(line) ? { own: true } : {}) });
    }
    return out;
  }
  for (const m of prompt.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const body = m[1];
    if (!body.includes(`<summary>${MONITOR_SUMMARY}</summary>`)) continue;
    for (const e of body.matchAll(/<event>([\s\S]*?)<\/event>/g)) {
      for (const raw of e[1].split("\n")) {
        const line = raw.trim();
        if (!line) continue;
        let x;
        if ((x = MONITOR_LINE.peer.exec(line) ?? MONITOR_LINE.wait.exec(line))) out.push({ kind: "peer", kinds: ["peer"], from_name: senderOfLine(x[1]), msg_id: x[2], monitor: true });
        else if ((x = MONITOR_LINE.hook.exec(line))) out.push({ kind: "hook", kinds: ["hook"], hook_name: x[1], msg_id: x[2], monitor: true });
        else if (line.startsWith("peerlink: ")) out.push({ kind: "system", kinds: ["system"], monitor: true, ...(MONITOR_LINE.own.test(line) ? { own: true } : {}) });
        else out.push({ kind: "peer", kinds: ["peer"], monitor: true });
      }
    }
  }
  return out;
}

/**
 * The prompt has text besides channel tags and task notifications: the user typed something (or a
 * scheduled task fired). A turn that Claude Code started for a monitor or background task is not typed.
 */
export function userTyped(prompt) {
  if (typeof prompt !== "string") return false;
  if (isCodexHook() && peerlinkLinesOnly(prompt)) return false;
  return prompt
    .replace(/<channel\b[^>]*>[\s\S]*?<\/channel>/g, "")
    .replace(/<task-notification>[\s\S]*?<\/task-notification>/g, "")
    .trim().length > 0;
}

/**
 * One process: its parent and its command line. Linux: from /proc (small systems and containers have no ps).
 * Throws when the process is gone or cannot be read.
 */
export function processInfo(pid) {
  if (!Number.isInteger(pid) || pid < 1) throw new Error("no such process");
  if (WINDOWS) {
    const p = processes(3000, pid).get(pid);
    if (!p) throw new Error("no such process");
    return { ppid: p.ppid, args: p.args };
  }
  if (process.platform === "linux" && existsSync("/proc/self/stat")) {
    const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+$/, "").replace(/\0/g, " ");
    return { ppid: statOf(pid).ppid, args };
  }
  const m = /^\s*(\d+)\s+([\s\S]*)$/.exec(execFileSync("ps", ["-ww", "-o", "ppid=,args=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }));
  if (!m) throw new Error("no such process");
  return { ppid: Number(m[1]), args: m[2].trim() };
}

/** /proc/<pid>/stat: the name (it can hold spaces and brackets) and the parent. */
function statOf(pid) {
  const s = readFileSync(`/proc/${pid}/stat`, "utf8");
  const end = s.lastIndexOf(")");
  return { comm: s.slice(s.indexOf("(") + 1, end), ppid: Number(s.slice(end + 2).split(" ")[1]) };
}

/** All processes, one "pid ppid name" line each (as ps -A -o pid=,ppid=,comm=). */
function processList() {
  if (process.platform === "linux" && existsSync("/proc/self/stat")) {
    const out = [];
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const { comm, ppid } = statOf(d);
        out.push(`${d} ${ppid} ${comm}`);
      } catch {
        /* it ended */
      }
    }
    return out.join("\n");
  }
  return execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 1500, maxBuffer: 8 << 20 });
}

/** The last 256 KB of the agent's own record of the session, the newest line first. */
function lastLines(file) {
  if (typeof file !== "string" || !file) return [];
  let text = "";
  try {
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, 256 * 1024));
      readSync(fd, buf, 0, buf.length, size - buf.length);
      text = buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
  return text.split("\n").reverse();
}

/**
 * Claude Code: what the person's newest "!" commands printed, since their last prompt. Only "!" makes such an entry; what
 * the agent's own shell prints is in another kind of entry.
 */
export function shellScreen(file, prompt = "") {
  const out = [];
  for (const line of lastLines(file)) {
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue; // empty, or cut at the start
    }
    if (j?.type !== "user" || j.isMeta === true || j.isSidechain === true) continue;
    const c = j.message?.content;
    const said = typeof c === "string" ? c : Array.isArray(c) && c.length === 1 && c[0]?.type === "text" ? String(c[0].text) : null;
    if (said === null || /^\s*<bash-input>/.test(said)) continue;
    const m = /^\s*<bash-stdout>([\s\S]*?)<\/bash-stdout>/.exec(said);
    if (!m && !out.length && said.trim() === prompt.trim()) continue; // the prompt that asks now
    if (!m) break;
    out.push(m[1]);
  }
  return out.join("\n").slice(0, 20_000);
}

/**
 * Did the user stop the last turn (Esc)? Then no Stop hook came, and the helper still thinks that the turn runs.
 * The agent's own record of the session says it: Claude Code writes "[Request interrupted by user]" as a whole
 * entry, Codex a turn_aborted event. Anything else, or a record that cannot be read: false. `since`: only a stop after
 * this time counts (the record of a turn that starts now can still end with the stop of the turn before it).
 */
export function lastTurnStopped(file, since = 0) {
  for (const line of lastLines(file)) {
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue; // empty, or cut at the start
    }
    const codex = j?.payload?.type;
    const late = !since || Date.parse(j?.timestamp) >= since;
    if (codex === "turn_aborted") return late;
    if (codex === "task_complete" || codex === "agent_message" || codex === "function_call" || (codex === "message" && j.payload.role === "assistant")) return false;
    if (j?.type === "assistant") return false;
    if (j?.type !== "user") continue;
    const c = j.message?.content;
    const said = typeof c === "string" ? c : Array.isArray(c) && c.length === 1 && c[0]?.type === "text" ? c[0].text : "";
    return late && /^\[Request interrupted by user( for tool use)?\]$/.test(String(said).trim());
  }
  return false;
}

/** Was Claude Code started with peerlink enabled as a channel? (reads its own command line) */
export function launchedWithChannel() {
  const pid = claudePid();
  if (!pid) return null;
  try {
    const { args } = processInfo(pid);
    if (/--dangerously-load-development-channels\b[^-]*peerlink/.test(args)) return true;
    if (/--channels\b[^-]*peerlink/.test(args)) return true;
    return false;
  } catch {
    return null;
  }
}

/** The answer of a hook. On Windows in plain ASCII (other letters as \\uXXXX): a shell in between can have an old code page. */
export function out(obj) {
  // (Inside the tests: the texts that the person reads keep the rule of a screen. screen-rule.mjs.)
  if (shapeLog()) for (const k of ["systemMessage", "reason", "stopReason"]) screenLine(obj?.[k], `hook ${k}`);
  process.stdout.write(hookJson(obj));
}
/**
 * One notice as the person reads it where peerlink has no bar (Codex, Antigravity CLI): its first line starts with
 * "peerlink: ", so that every notice belongs visibly to peerlink, and its other lines stand indented under it. Never cut.
 * A "." ends it only where its last sentence has no end sign and does not end with a line to type: a "." after a command
 * would be typed with it.
 */
export function personLine(text) {
  const lines = String(text).replace(/\r/g, "").split("\n").map((l) => l.trimEnd());
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  if (!lines.length) return "";
  const first = lines[0].replace(/^peerlink: /, "");
  const typed = /(?:^|[\s:(])(?:\$peerlink|\/peer(?:link)?|peerlink|npx|agy|codex|opencode)\b[^.!?]*$/.test(first.replace(/^.*[.!?] (?=[A-Z])/, ""));
  // (A notice of several lines is a block: its lines are its own, also the last.)
  const dot = lines.length > 1 || /[.!?…:"')\]>]$/.test(first) || typed ? "" : ".";
  const rest = lines.slice(1).map((l) => (!l.trim() || /^\s/.test(l) ? l : `  ${l}`));
  return [`peerlink: ${first}`, ...rest].join("\n") + dot;
}

export const hookJson = (obj) => (WINDOWS ? JSON.stringify(obj).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`) : JSON.stringify(obj));

/**
 * Guarded subagents of this Claude Code process: a marker file run/sub-<pid>-<agent id>.json exists while a subagent
 * that a guarded turn started runs (the helper writes and deletes it). The guard then asks the helper about every
 * subagent tool call. (run/task-<pid>-<msg id>.json is the marker of a version that still had tasks: the guard refuses
 * the agents of that time, guard.mjs.)
 */
export function subagentMarkers() {
  const pid = claudePid();
  if (!pid) return false;
  try {
    return readdirSync(runDir()).some((f) => (f.startsWith(`task-${pid}-`) || f.startsWith(`sub-${pid}-`)) && f.endsWith(".json"));
  } catch {
    return false;
  }
}

/** The subagent ids in the "<task-id>" of Claude Code's background-task notifications in a prompt. */
export function finishedAgentIds(prompt) {
  const out = [];
  if (typeof prompt !== "string") return out;
  for (const m of prompt.matchAll(/<task-notification>\s*<task-id>([A-Za-z0-9_-]{6,64})<\/task-id>/g)) out.push(m[1]);
  return out;
}

/** Did a guarded turn start this subagent (the helper's marker file)? */
export function guardedSubagent(agentId) {
  const pid = claudePid();
  return Boolean(pid) && existsSync(path.join(runDir(), `sub-${pid}-${agentId}.json`));
}
