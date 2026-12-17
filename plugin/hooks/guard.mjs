#!/usr/bin/env node
// PreToolUse guard for turns that carry a message from a peer or a webhook
// ("guarded" or "tainted" turns, marked by signal.mjs and by the helper).
// Outside those turns it prints nothing, so the user's normal permission
// settings apply unchanged.
//
// In a guarded turn it sees EVERY tool (hooks.json matcher "*"). It only ever
// answers "deny" (never "ask": Claude Code can approve "ask" by itself in some
// permission modes). Real approvals happen inside peerlink: a held message is
// sent only after the user types their yes in a new prompt (confirm_send), and a
// blocked action runs when the user asks for it in their own turn.
//
// Always, in every approval level:
//   - deny reads, searches, edits and shell commands that touch secret paths
//     (real paths: symlinks resolved, case-insensitive on macOS and Windows);
//   - deny confirm_send, confirm_safety_number and approval changes (they need
//     the user's own turn).
// Approval level "ask" (approval.mjs; "trusted" for an unverified contact or a
// webhook works the same), also deny until the user asks:
//   - every shell command except a short list that can neither read file
//     contents nor reach the network (pwd, ls, git status, ...), and except a
//     webhook's own allowed_commands;
//   - edits of files that change how tools run later (settings, hooks, shell
//     startup files, agent instructions, CI workflows, .git);
//   - web access, other MCP servers' tools, subagents, schedules, unknown tools,
//     and peerlink's own tools that change contacts, invites or hooks.
// Level "auto": nothing but the "always" list.
// It fails closed: in a guarded turn, a tool call it cannot read or a crash is denied.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findHelper, home, isCodexHook, out, readInput, readTaint, request, taskMarkers, writeTaint } from "./lib.mjs";

const HOME = os.homedir();
/** File systems that ignore case by default. */
const FOLD = process.platform === "darwin" || process.platform === "win32";
const fold = (s) => (FOLD ? s.toLowerCase() : s);

function userPatterns() {
  try {
    const cfg = JSON.parse(readFileSync(path.join(home(), "guard.json"), "utf8"));
    return Array.isArray(cfg.secret_paths) ? cfg.secret_paths.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

const expand = (p) => (p === "~" ? HOME : /^~[\\/]/.test(p) ? path.join(HOME, p.slice(2)) : p);
/** macOS exposes the same files under /System/Volumes/Data. */
const dataVolume = (p) => p.replace(/^\/System\/Volumes\/Data(?=\/)/i, "");

/**
 * The path as the file system sees it: absolute, symlinks resolved (also for a file that does not
 * exist yet: its nearest existing folder is resolved), the macOS data-volume prefix removed, and
 * lower case where the file system ignores case.
 */
export function realPath(p, cwd = process.cwd(), depth = 0) {
  let abs = dataVolume(path.resolve(cwd, expand(p)));
  const rest = [];
  let cur = abs;
  for (let i = 0; i < 128; i++) {
    try {
      const r = realpathSync.native(cur);
      abs = rest.length ? path.join(r, ...rest.reverse()) : r;
      break;
    } catch {
      // A symlink whose target does not exist yet still points somewhere: follow it.
      if (depth < 8) {
        try {
          if (lstatSync(cur).isSymbolicLink()) {
            const target = path.resolve(path.dirname(cur), readlinkSync(cur));
            return realPath(rest.length ? path.join(target, ...rest.reverse()) : target, "/", depth + 1);
          }
        } catch {
          /* not there at all */
        }
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
  return fold(dataVolume(abs));
}

/** The path without resolving symlinks (absolute, folded). */
const plainPath = (p, cwd) => fold(dataVolume(path.resolve(cwd, expand(p))));

function globToRe(g) {
  const s = fold(expand(g))
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, ".*");
  return new RegExp(g.includes("/") ? `^${s}$` : `(^|/)${s}$`);
}

/** Folders and files under the home folder that hold credentials. */
const SECRET_DIRS = [".ssh", ".aws", ".config/gcloud", ".claude", ".gnupg", ".kube", ".docker", ".azure", ".config/gh", ".password-store", "Library/Keychains", ".wrangler", ".config/.wrangler", "Library/Preferences/.wrangler", ".terraform.d"];
const SECRET_FILES = [".netrc", ".npmrc", ".pypirc", ".git-credentials", ".pgpass", ".claude.json", ".vault-token", ".cargo/credentials.toml", ".cargo/credentials", ".bash_history", ".zsh_history", ".histfile", ".python_history", ".node_repl_history", ".psql_history", ".mysql_history"];

let secretRoots = null;
function roots() {
  if (secretRoots) return secretRoots;
  const dirs = new Set();
  for (const d of SECRET_DIRS) {
    dirs.add(plainPath(path.join(HOME, d), "/"));
    dirs.add(realPath(path.join(HOME, d), "/"));
  }
  dirs.add(plainPath(home(), "/"));
  dirs.add(realPath(home(), "/"));
  const files = new Set();
  for (const f of SECRET_FILES) {
    files.add(plainPath(path.join(HOME, f), "/"));
    files.add(realPath(path.join(HOME, f), "/"));
  }
  secretRoots = { dirs: [...dirs], files: [...files] };
  return secretRoots;
}

function secretByName(abs) {
  const base = path.basename(abs);
  if (/^\/proc\/[^/]+\/environ$/.test(abs)) return true; // Linux: a process's environment (tokens)
  if (/^\.env/i.test(base) || /^\.dev\.vars/i.test(base)) return true;
  if (/\.(pem|key|p12|pfx|jks|keystore)$/i.test(base)) return true;
  if (/^id_[a-z0-9_]+$/i.test(base)) return true; // private SSH keys (id_rsa.pub does not match)
  return false;
}

function secretAbs(abs) {
  if (secretByName(abs)) return true;
  const { dirs, files } = roots();
  if (files.includes(abs)) return true;
  if (dirs.some((d) => abs === d || abs.startsWith(d + path.sep) || abs.startsWith(`${d}/`))) return true;
  return userPatterns().some((g) => globToRe(g).test(abs));
}

/**
 * Level "auto": the paths a shell command names, each checked with the folder it runs in (a cd
 * earlier in the command counts): a secret path, or a recursive search over a folder that holds one.
 */
const SEARCHERS = /^(grep|egrep|fgrep|rg|ag|ack|find|tar|zip|7z|rsync|cp|scp|du)$/;
export function shellTouchesSecret(cmd, cwd = process.cwd()) {
  if (typeof cmd !== "string") return false;
  let dir = cwd;
  for (const seg of cmd.split(/&&|\|\||[;|\n]/)) {
    const words = seg.replace(/["'`\\]/g, "").trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    const at = (w) => (w === "~" ? HOME : w.startsWith("~/") ? path.join(HOME, w.slice(2)) : w);
    if (words[0] === "cd") {
      dir = path.resolve(dir, at(words[1] ?? "~"));
      continue;
    }
    const args = words.slice(1).filter((w) => !w.startsWith("-")).map(at);
    for (const a of args) if (isSecretPath(a, dir) && !isInboxPath(a, dir)) return true;
    const recursive = /^(rg|ag|ack|find|tar|zip|7z|rsync|du)$/.test(words[0]) || words.slice(1).some((w) => /^-[a-z]*[rR]|^--recursive$|^-a$/.test(w));
    if (SEARCHERS.test(words[0]) && recursive) {
      const folders = args.filter((a) => {
        try {
          return lstatSync(path.resolve(dir, a)).isDirectory();
        } catch {
          return false;
        }
      });
      for (const f of folders.length ? folders : [dir]) if (folderHoldsSecret(f, dir)) return true;
    }
  }
  return false;
}

/** A file in peerlink's quarantine folder for received files (before and after symlinks). */
export function isInboxPath(p, cwd = process.cwd()) {
  if (!p || typeof p !== "string") return false;
  const inbox = [plainPath(path.join(home(), "inbox"), "/"), realPath(path.join(home(), "inbox"), "/")];
  const a = plainPath(p, cwd);
  const r = realPath(p, cwd);
  const inside = (x) => inbox.some((d) => x.startsWith(d + "/") || x.startsWith(d + path.sep));
  return inside(a) && inside(r);
}

/**
 * Does a search over this folder reach a secret? Yes if the folder holds a secret root (the home
 * folder, ~/.config, ...), or if a bounded walk finds a secret-named file in it. A folder too big to
 * walk counts as yes (search a smaller folder or name the files).
 */
export function folderHoldsSecret(dir, cwd = process.cwd()) {
  if (!dir || typeof dir !== "string") return false;
  const abs = plainPath(dir, cwd);
  const real = realPath(dir, cwd);
  let st;
  try {
    st = lstatSync(real);
  } catch {
    return false;
  }
  if (!st.isDirectory()) return false;
  const { dirs, files } = roots();
  for (const r of [...dirs, ...files]) for (const d of [abs, real]) if (r === d || r.startsWith(d.endsWith("/") ? d : d + "/")) return true;
  let seen = 0;
  const stack = [real];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (++seen > 5000) return true;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name === ".git") continue;
        if (secretAbs(full)) return true;
        stack.push(full);
      } else if (secretAbs(full)) return true;
    }
  }
  return false;
}

/** Is this path (file, folder or glob) a secret location? Checked before and after symlinks. */
export function isSecretPath(p, cwd = process.cwd()) {
  if (!p || typeof p !== "string") return false;
  return secretAbs(plainPath(p, cwd)) || secretAbs(realPath(p, cwd));
}

/**
 * A shell command as text, lower case, and the same text without quotes and backslashes, so that
 * cat .e""nv or ~/.z''shrc is still seen. Text matching cannot see a name built at run time
 * (for example in Python); docs/SECURITY.md says so (rule 8).
 */
function shellForms(text) {
  const t = text.toLowerCase();
  const plain = t.replace(/["'`\\]|\$(?=["'])/g, "");
  // Also without variable expansions and [x] classes: cat .e${_}nv, cat .en[v].
  const bare = plain.replace(/\$\{[^}]*\}|\$[a-z_][a-z0-9_]*|\$[_@*#?$!-]/g, "").replace(/\[(.)\]/g, "$1");
  return [...new Set([t, plain, bare])];
}

/** Secret paths mentioned anywhere in a shell command or a glob (any case). */
export function mentionsSecret(text) {
  if (!text || typeof text !== "string") return false;
  return shellForms(text).some(mentionsSecretIn);
}

function mentionsSecretIn(t) {
  if (/(^|[\s'"=/*{,])\.env/.test(t)) return true;
  // A glob that can match .env and other dot-files (.e*, .en?, .*), and ANSI-C quoting of a dot.
  if (/(^|[\s'"=/{,])\.(e|en|env)?[*?[]/.test(t)) return true;
  if (/\$'[^']*\\(x2e|056|u002e)/i.test(t)) return true;
  // Home credential folders and files named without ~/ (after cd ~, or from the home folder).
  if (/(^|[\s'"=/])\.(ssh|aws|gnupg|kube|docker|azure|password-store|peerlink|netrc|npmrc|pypirc|git-credentials|pgpass|vault-token|cargo\/credentials|terraform\.d)(\/|\b)/.test(t)) return true;
  if (/(^|[\s'"=/])\.config\/(gcloud|gh|\.wrangler|wrangler)\b/.test(t)) return true;
  if (/(^|[\s'"=/*{,])\.dev\.vars\b/.test(t)) return true;
  if (/\.(pem|key|p12|pfx|jks|keystore)\b/.test(t)) return true;
  if (/(^|[\s'"/*])id_(rsa|ed25519|ecdsa|dsa)\b/.test(t)) return true;
  if (/(~|\$home|\$\{home\})\/(\.(ssh|aws|claude|peerlink|gnupg|kube|docker|azure|netrc|npmrc|pypirc|git-credentials|pgpass|password-store)|\.config\/(gcloud|gh)|library\/keychains)/.test(t)) return true;
  const { dirs, files } = roots();
  if ([...dirs, ...files].some((d) => t.includes(d.toLowerCase()))) return true;
  return userPatterns().some((g) => {
    const stem = expand(g).replace(/\*.*$/, "").toLowerCase();
    return stem.length > 3 && t.includes(stem);
  });
}

const SHELL_STARTUP = [
  ".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".zshrc", ".zprofile", ".zshenv", ".zlogin", ".zlogout",
  ".profile", ".login", ".cshrc", ".tcshrc", "config.fish",
];
const CI_FILES = [".gitlab-ci.yml", "azure-pipelines.yml", "azure-pipelines.yaml", "jenkinsfile", "bitbucket-pipelines.yml", ".travis.yml", ".drone.yml", ".woodpecker.yml"];
const CI_DIRS = [".circleci", ".buildkite", ".woodpecker"];
const LATER_DIRS = [".git", ".vscode", ".idea", ".devcontainer"];
/** Folders of coding agents (settings, hooks, MCP servers, skills): blocked in every level. */
const AGENT_DIRS = [".claude", ".codex", ".gemini", ".opencode", ".agents"];
const AGENT_FILES = [".mcp.json", "opencode.json", "opencode.jsonc"];
const LATER_FILES = [
  "claude.md", "claude.local.md", "agents.md", "gemini.md", ".envrc", ".inputrc", ".gitconfig",
  ".gitattributes", ".gitmodules", ".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs", ".tool-versions", ".nvmrc",
];

/**
 * Files whose edits act after this turn, by how strictly they are guarded in a peer or webhook turn:
 *  - "always": blocked in every approval level: coding-agent settings, hooks, MCP servers, skills and
 *    agents (.claude/, .codex/ and CODEX_HOME, .gemini/, .opencode/, .agents/, ~/.config/opencode,
 *    ~/.config/gemini), .mcp.json, opencode.json, git hooks (.git/hooks, .git/config, .husky,
 *    .githooks), shell startup files;
 *  - "ci": CI files (.github/workflows/ and other CI config): blocked in level "ask", and in level
 *    "auto" unless the hook's or contact's override allows them;
 *  - "later": other files that act later (agent instructions, editor and agent settings, other
 *    .git files, tool versions): blocked in level "ask" only.
 * peerlink's own config and keys (~/.peerlink) are secret paths, blocked in every level.
 */
export function persistentKind(p, cwd = process.cwd()) {
  if (!p || typeof p !== "string") return null;
  let found = null;
  const rank = { later: 1, ci: 2, always: 3 };
  const take = (k) => {
    if (!found || rank[k] > rank[found]) found = k;
  };
  const codexHome = process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME).toLowerCase() : null;
  for (const abs of [plainPath(p, cwd), realPath(p, cwd)]) {
    const parts = abs.toLowerCase().split(/[\\/]+/);
    const base = parts.at(-1) ?? "";
    const dirs = parts.slice(0, -1);
    if (dirs.some((d) => AGENT_DIRS.includes(d)) || AGENT_DIRS.includes(base) || AGENT_FILES.includes(base)) take("always");
    if (codexHome && (abs.toLowerCase() === codexHome || abs.toLowerCase().startsWith(codexHome + "/"))) take("always");
    if (dirs.includes(".husky") || dirs.includes(".githooks") || base === ".husky" || base === ".githooks") take("always");
    if (SHELL_STARTUP.includes(base)) take("always");
    // Hooks and config under any .git folder (also .git/modules/<submodule>/hooks and /config).
    const gi = dirs.indexOf(".git");
    if (gi >= 0 && (dirs.slice(gi + 1).includes("hooks") || base === "config")) take("always");
    for (let i = 0; i < dirs.length; i++) {
      if (dirs[i] === ".github" && dirs[i + 1] === "workflows") take("ci");
      if (dirs[i] === ".config" && ["opencode", "gemini"].includes(dirs[i + 1] ?? "")) take("always");
      if (dirs[i] === ".config" && ["git", "direnv"].includes(dirs[i + 1] ?? "")) take("later");
    }
    if (CI_FILES.includes(base) || dirs.some((d) => CI_DIRS.includes(d))) take("ci");
    if (dirs.some((d) => LATER_DIRS.includes(d)) || base === ".git" || LATER_FILES.includes(base)) take("later");
  }
  return found;
}

/** Any file whose edits act later (see persistentKind). */
export function isPersistentPath(p, cwd = process.cwd()) {
  return persistentKind(p, cwd) !== null;
}

/** "always" or "ci" when a shell command names such a file (for level "auto", where commands run freely). */
export function mentionsPersistent(text) {
  if (!text || typeof text !== "string") return null;
  const found = shellForms(text).map(mentionsPersistentIn);
  return found.includes("always") ? "always" : found.includes("ci") ? "ci" : null;
}

function mentionsPersistentIn(t) {
  const codexHome = process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME).toLowerCase() : null;
  if (
    /(^|[\s'"=/~])\.(claude|codex|gemini|opencode|agents)(\/|\b)/.test(t) ||
    /\.config\/(opencode|gemini)\b/.test(t) ||
    /\bopencode\.jsonc?\b/.test(t) ||
    (codexHome !== null && t.includes(codexHome)) ||
    /\$\{?codex_home\b/.test(t) ||
    /\.mcp\.json\b/.test(t) ||
    /\.git\/(hooks|config)\b/.test(t) ||
    /(^|[\s'"/])\.(husky|githooks)(\/|\b)/.test(t) ||
    /\bgit\s+config\b[^\n]*\bcore\.(hookspath|fsmonitor)\b/.test(t) ||
    // Any git config write (pager, alias, sshCommand, filters run commands later); reads are fine.
    (/\bgit\s+(-c\s+\S+\s+)*config\b/.test(t) && !/\bgit\s+(-c\s+\S+\s+)*config\s+(--get|--get-all|--get-regexp|--list|-l\b|--show-origin)/.test(t)) ||
    /\.git\/modules\/\S*\/(hooks|config)\b/.test(t) ||
    /(^|[\s'"/~])\.(bashrc|bash_profile|bash_login|bash_logout|zshrc|zprofile|zshenv|zlogin|zlogout|profile|login|cshrc|tcshrc)\b/.test(t) ||
    /config\.fish\b/.test(t)
  )
    return "always";
  if (
    /\.github\/workflows\b/.test(t) ||
    /(\.gitlab-ci\.yml|azure-pipelines\.ya?ml|bitbucket-pipelines\.yml|\.travis\.yml|\.drone\.yml|\.woodpecker\.yml)\b/.test(t) ||
    /\bjenkinsfile\b/.test(t) ||
    /(^|[\s'"/])\.(circleci|buildkite|woodpecker)(\/|\b)/.test(t)
  )
    return "ci";
  return null;
}

const OUTBOUND = [
  /(^|[\s;|&(`$])(curl|wget|nc|ncat|netcat|ssh|scp|rsync|sftp|ftp|telnet|socat)\b/,
  /(^|[\s;|&(`$])git\s+(push|send-email)\b/,
  /(^|[\s;|&(`$])(npm|pnpm|yarn|bun)\s+publish\b/,
  /(^|[\s;|&(`$])gh\s/,
  /\b[a-z][a-z0-9+.-]*:\/\/\S+/i,
  /\/dev\/(tcp|udp)\//,
];

/** Commands that can obviously send data out (used for messages; every unsafe command asks anyway). */
export function isOutbound(cmd) {
  return typeof cmd === "string" && OUTBOUND.some((re) => re.test(cmd));
}

/**
 * The only shell commands that run without a question in a guarded turn: they can neither read
 * file contents nor reach the network. No quotes, variables, globs, pipes, redirects or chaining.
 */
export function isSafeCommand(cmd, cwd = process.cwd()) {
  if (typeof cmd !== "string") return false;
  const c = cmd.trim();
  if (!c || c.length > 300 || !/^[A-Za-z0-9 ._/,+@%:-]+$/.test(c)) return false;
  const w = c.split(/ +/);
  if (w[0] === "pwd") return w.length === 1;
  if (w[0] === "ls") {
    for (const a of w.slice(1)) {
      if (a.startsWith("-")) {
        if (!/^-[aAlhF1dtrSGpR]+$/.test(a)) return false;
      } else if (isSecretPath(a, cwd)) return false;
    }
    return true;
  }
  if (w[0] === "git") {
    const rest = w.slice(1).join(" ");
    return (
      /^status( (-s|--short|-b|--branch|-sb|--porcelain))*$/.test(rest) ||
      /^diff (--stat|--name-only|--name-status|--shortstat)( (--cached|--staged))?$/.test(rest) ||
      /^branch --show-current$/.test(rest)
    );
  }
  return false;
}

const OWN = /^mcp__(?:plugin_peerlink_peerlink|peerlink)__(.+)$/;
/** peerlink tools that read nothing local and change nothing. */
const OWN_PLAIN = new Set(["my_code", "find_contact", "list_contacts", "list_sessions", "get_status", "message_status", "list_requests", "doctor", "read_held"]);
/** peerlink tools that send text to a peer. */
const OWN_SEND = new Set(["reply", "send_message"]);
/** peerlink tools that only the user's own turn may use. */
const OWN_USER_ONLY = new Set(["confirm_send", "confirm_safety_number", "approval_level", "confirm_approval_level"]);
/** Built-in tools with no effect outside the conversation. */
const PLAIN = new Set(["TodoWrite", "TodoRead", "AskUserQuestion", "ToolSearch", "EnterPlanMode", "ExitPlanMode"]);
/** Tools that make a prompt or a task for later: a later prompt could look typed by the user. */
const SCHEDULES = new Set(["CronCreate", "CronDelete", "ScheduleWakeup", "RemoteTrigger"]);
/** Programs that start a coding agent or run peerlink: their prompts and commands could look typed by the user. */
const AGENT_PROGRAMS = /(?:^|[\s;&|(`'"${}]|\/)(claude|codex|opencode|gemini|peerlink|peerlink-cli)(?=$|[\s;&|)`'"])/i;

/** Does this shell command start a coding agent or peerlink (claude -p, codex exec, npx peerlink-cli, ...)? */
export function startsAgent(command) {
  return typeof command === "string" && AGENT_PROGRAMS.test(command);
}
const READS = new Set(["Read", "Grep", "Glob", "NotebookRead", "LS"]);
const WRITES = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/**
 * The exact shell commands the owner allowed for a hook's turns (create_hook allowed_commands),
 * read from ~/.peerlink/hooks.json on this machine. A webhook body or header can never add one.
 */
export function hookCommands(name, homeDir = home()) {
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name)) return [];
  try {
    const f = JSON.parse(readFileSync(path.join(homeDir, "hooks.json"), "utf8"));
    const list = f?.hooks?.[name]?.allowed_commands;
    return Array.isArray(list) ? list.filter((c) => typeof c === "string" && c.trim()).map((c) => c.trim()) : [];
  } catch {
    return [];
  }
}

/** Shell commands that publish (push, release, deploy): never from a peer's task, in every level. */
const PUBLISH =
  /(^|[;&|(`\s])(git\s+(?:(?:-[Cc]\s+\S+|--?[A-Za-z][\w-]*(?:=\S*)?)\s+)*push|(?:npm|pnpm|bun)\s+publish|yarn\s+(?:npm\s+)?publish|gh\s+(?:release|pr\s+create|pr\s+merge|repo\s+create)|wrangler\s+(?:deploy|publish|pages\s+deploy)|docker\s+push|cargo\s+publish|twine\s+upload|vercel\s+(?:deploy|--prod)|fly(?:ctl)?\s+deploy|firebase\s+deploy|netlify\s+deploy)\b/;
export const publishes = (cmd) => typeof cmd === "string" && PUBLISH.test(cmd);

/** The peerlink tool name ("reply"), or null for other tools. */
export function ownTool(tool) {
  const m = typeof tool === "string" ? OWN.exec(tool) : null;
  return m ? m[1] : null;
}

/** Does this tool call read local data or run something (so later outgoing text needs the user's check)? */
export function exposes(tool) {
  if (typeof tool !== "string") return true;
  const own = ownTool(tool);
  if (own) return !OWN_PLAIN.has(own) && !OWN_SEND.has(own) && !OWN_USER_ONLY.has(own);
  return !PLAIN.has(tool);
}

/** The text a peerlink send tool would send, and to whom. */
export function outgoingOf(tool, input) {
  const own = ownTool(tool);
  if (!own || !OWN_SEND.has(own)) return null;
  const i = input ?? {};
  const text = typeof i.text === "string" ? i.text : "";
  const to =
    own === "reply"
      ? `the sender of message ${String(i.msg_id ?? "?")}`
      : Array.isArray(i.contact_ids) && i.contact_ids.length
        ? i.contact_ids.map(String).join(", ")
        : `${String(i.contact_id ?? "?")}${i.user_words ? ` ("${String(i.user_words)}")` : ""}`;
  return { text, to };
}

export const textHash = (text) => createHash("sha256").update(String(text), "utf8").digest("hex");

/**
 * The guard's answer for one tool call in a turn that handles a message from `from`.
 * `turn.exposed`: this turn already read a file or ran a command. `turn.allowed`: in a turn that
 * handles only one webhook's events, the exact commands its owner allowed. `turn.level`: "ask" or
 * "auto". `turn.ci`: in level "auto", every sender of the turn may change CI files. null = no objection.
 */
export function decide(tool, input, from, cwd, turn = {}) {
  const auto = turn.level === "auto";
  const reason = (r) => ({ permissionDecision: "deny", permissionDecisionReason: r });
  // Level "ask": blocked until the user asks for it. No question here: the user's next prompt allows it.
  const needsUser = reason(
    `peerlink (approval level "ask"): ${from}'s message led to this action, so it needs the user's OK. Do not retry it now. Tell the user what you want to do and why; if they agree, their next prompt allows it.`,
  );
  const secret = reason(`peerlink guard: this turn handles a message from ${from}, so secret files are blocked (in every approval level). If the user really wants this, they must ask for it directly.`);
  const persistent = reason(
    `peerlink (approval level "ask"): this turn handles a message from ${from}, so changes to files that act later (agent instructions, editor and agent settings, CI, .git) are blocked. If the user really wants this, they must ask for it directly.`,
  );
  const always = reason(
    `peerlink guard: this turn handles a message from ${from}, so changes to Claude Code settings, hooks, commands and agents (.claude/), .mcp.json, git hooks and shell startup files are blocked in every approval level. If the user really wants this, they must ask for it in their own turn.`,
  );
  const ci = reason(
    `peerlink (approval level "auto"): this turn handles a message from ${from}, so changes to CI files are blocked. The user can allow them for one hook or contact (peerlink level --hook <name> --allow-ci). Tell the user what you wanted to change.`,
  );
  const i = input ?? {};
  if (typeof tool !== "string" || !tool) return needsUser;
  // A peer's task in its own subagent: it reads its task, sends its one result, and does the work;
  // nothing else of peerlink's, no other agents, and no publishing, in every level.
  if (turn.task) {
    const t = ownTool(tool);
    if (t && t !== "read_held" && t !== "reply") return reason(`peerlink guard: a task from ${from} can only read its task (read_held) and send its one result (reply).`);
    if (tool === "Agent" || tool === "Task") return reason(`peerlink guard: a task from ${from} cannot start other agents (in every approval level).`);
    if ((tool === "Bash" || tool === "PowerShell") && publishes(i.command))
      return reason(`peerlink guard: a task from ${from} cannot publish (git push, npm publish, releases, deploys), in every approval level. Say so in the result; the user can do it.`);
  }
  const own = ownTool(tool);
  if (own) {
    if (OWN_PLAIN.has(own)) return null;
    // The command tool with a form that only reads (status, help, doctor, waiting requests, the files list).
    if (own === "command") {
      const words = String(i.args ?? i.command ?? "").trim().replace(/^peerlink\s+/i, "").toLowerCase();
      if (/^(status|help|doctor|requests|files)$/.test(words)) return null;
    }
    if (OWN_USER_ONLY.has(own)) {
      return reason(`peerlink guard: this turn handles a message from ${from}. ${own} needs the user's own answer: ask the user in the chat, and call it in the turn that starts with their answer.`);
    }
    // reply and send_message: peerlink itself holds the text for the user's yes in level "ask".
    if (OWN_SEND.has(own)) return null;
    return auto ? null : needsUser; // invites, contacts, hooks, keys, status sharing
  }
  if (PLAIN.has(tool)) return null;
  // In every approval level: no prompt for later, and no other agent (or peerlink) started from this turn.
  // Their prompts would look typed by the user (an accept, a yes) although this message led to them.
  if (SCHEDULES.has(tool)) return reason(`peerlink guard: this turn handles a message from ${from}, so it cannot schedule prompts or tasks (in every approval level). If the user wants this, they must ask for it in their own turn.`);
  if ((tool === "Bash" || tool === "PowerShell") && startsAgent(i.command))
    return reason(`peerlink guard: this turn handles a message from ${from}, so it cannot start a coding agent or peerlink (in every approval level). If the user wants this, they must ask for it in their own turn.`);
  if (READS.has(tool)) {
    const p = i.file_path ?? i.notebook_path ?? i.path;
    // Received files (quarantine folder) are data the user asked for: they can be read.
    if (isSecretPath(p, cwd) && !isInboxPath(p, cwd)) return secret;
    if (tool === "Grep" && (mentionsSecret(i.glob) || isSecretPath(i.glob, cwd))) return secret;
    // A content search over a folder must not reach secret files it does not name.
    if (tool === "Grep" && folderHoldsSecret(typeof p === "string" && p ? p : cwd, cwd)) return secret;
    if (tool === "Glob" && (mentionsSecret(i.pattern) || isSecretPath(i.pattern, cwd))) return secret;
    return null;
  }
  if (WRITES.has(tool)) {
    const p = i.file_path ?? i.notebook_path;
    if (typeof p !== "string" || !p) return auto ? null : needsUser;
    if (isSecretPath(p, cwd)) return secret;
    const kind = persistentKind(p, cwd);
    if (kind === "always") return always;
    if (kind === "ci") return auto ? (turn.ci ? null : ci) : persistent;
    if (kind === "later") return auto ? null : persistent;
    return null;
  }
  if (tool === "Bash" || tool === "PowerShell") {
    if (mentionsSecret(i.command)) return secret;
    if (shellTouchesSecret(i.command, cwd)) return secret;
    if (!auto) {
      if (tool === "Bash" && typeof i.command === "string" && Array.isArray(turn.allowed) && turn.allowed.includes(i.command.trim())) return null;
      return tool === "Bash" && isSafeCommand(i.command, cwd) ? null : needsUser;
    }
    // Level "auto": commands run freely, but not on files that must never change in such a turn.
    const pk = mentionsPersistent(i.command);
    if (pk === "always") return always;
    if (pk === "ci" && !turn.ci) return ci;
    return null;
  }
  // WebFetch, WebSearch, other MCP servers, Agent/Task, Skill, Monitor, and every tool not listed above.
  return auto ? null : needsUser;
}

/** The files a Codex apply_patch names ("*** Add File: x", "*** Update File: x", "*** Delete File: x", "*** Move to: x"). */
export function patchPaths(input) {
  const text = typeof input?.command === "string" ? input.command : typeof input?.patch === "string" ? input.patch : typeof input?.input === "string" ? input.input : "";
  const out = [];
  for (const m of text.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) out.push((m[1] ?? m[2]).trim());
  return out;
}

/** A Codex patch in a guarded turn: the strictest answer for any of its files (no file named: ask). */
export function decidePatch(input, from, cwd, turn) {
  const paths = patchPaths(input);
  if (!paths.length) return decide("Write", {}, from, cwd, turn);
  for (const p of paths) {
    const d = decide("Write", { file_path: p }, from, cwd, turn);
    if (d) return d;
  }
  return null;
}

async function main() {
  // Tests only: make the guard slow or make it fail, to prove the fail-closed paths.
  // Only inside the test runner (VITEST): a user's environment must never weaken the guard.
  if (process.env.VITEST && process.env.PEERLINK_TEST_GUARD_SLOW_MS) await new Promise((r) => setTimeout(r, Number(process.env.PEERLINK_TEST_GUARD_SLOW_MS)));
  if (process.env.VITEST && process.env.PEERLINK_TEST_GUARD_THROW === "1") throw new Error("test failure");
  let input;
  // A peer's task runs in its own subagent with its own guard state (the helper keeps it). Only while
  // a task waits for its subagent or runs in one; other subagents and the main thread go on below.
  if (taskMarkers()) {
    input = await readInput();
    if (input && typeof input.agent_id === "string" && /^[A-Za-z0-9_-]{4,64}$/.test(input.agent_id) && (await taskSubagentCall(input))) return;
  }
  let taint = readTaint();
  if (!taint) {
    // No guard file. The helper may still know of a peer message in this turn (pushed into a
    // running turn, or read with read_held); without a helper no message can arrive.
    input ??= await readInput();
    // Codex: input that cannot be read is answered with a deny (Codex would let the tool run).
    if (!input && isCodexHook()) throw new Error("unreadable hook input");
    const helper = findHelper(input?.session_id);
    if (!helper) return;
    const r = await request(helper, { event: "TurnState" }, 1500, "timeout");
    // A helper that is running but does not answer in time: fail closed (it may know of a message in
    // this turn). A helper that is gone (connection refused) cannot have received anything.
    if (r === "timeout") taint = { tainted: true, from: "an unknown sender", exposed: true, hook: null, level: "ask", ci: false };
    else if (!r || typeof r !== "object" || r.tainted !== true) {
      // Not a guarded turn, but the agent opens a received file: from now on this turn is guarded.
      const p = input?.tool_input?.file_path ?? input?.tool_input?.path ?? input?.tool_input?.notebook_path;
      if (!(typeof input?.tool_name === "string" && READS.has(input.tool_name) && isInboxPath(p, typeof input?.cwd === "string" ? input.cwd : process.cwd()))) return;
      taint = { tainted: true, from: "a received file", exposed: false, hook: null, level: "ask", ci: false };
      writeTaint({ ...taint, since: Date.now() });
      await request(helper, { event: "UntrustedRead", from: "a received file" }, 500);
    }
    else {
      taint = { tainted: true, from: typeof r.from === "string" && r.from ? r.from : "a peer", exposed: r.exposed === true, hook: typeof r.hook === "string" ? r.hook : null, level: r.level === "auto" ? "auto" : "ask", ci: r.ci === true, ...(r.task === true ? { task: true, allow: Array.isArray(r.allow) ? r.allow : [] } : {}) };
      writeTaint({ ...taint, since: Date.now() });
    }
  }
  // The guard file may be older than the helper's state: a second sender in the same turn makes the
  // level stricter and removes a webhook's allowed commands. Ask the helper when it matters.
  if (taint.level === "auto" || typeof taint.hook === "string") {
    input ??= await readInput();
    const helper = findHelper(input?.session_id);
    if (helper) {
      const r = await request(helper, { event: "TurnState" }, 1500, "timeout");
      if (r === "timeout") taint = { ...taint, level: "ask", hook: null, ci: false };
      else if (r && typeof r === "object" && r.tainted === true)
        taint = { ...taint, level: taint.level === "auto" && r.level === "auto" ? "auto" : "ask", hook: taint.hook && r.hook === taint.hook ? taint.hook : null, ci: taint.ci === true && r.ci === true };
    }
  }
  const from = taint.from || "a peer";
  try {
    input ??= await readInput();
    const tool = input?.tool_name;
    if (typeof tool !== "string" || !tool) {
      out({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `peerlink guard: this turn handles a message from ${from}, and the guard could not read this tool call, so it is blocked.`,
        },
      });
      return;
    }
    const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
    // A webhook's allowed commands stop after any file edit in its turn: the edit could change what
    // the command runs (a test file, a package.json script).
    // A task the main thread does itself: its sender's allowed commands (until a file edit), no publishing.
    const task = taint.task === true;
    const allowed =
      taint.wrote === true ? [] : typeof taint.hook === "string" ? hookCommands(taint.hook) : task && Array.isArray(taint.allow) ? taint.allow.filter((c) => typeof c === "string" && c.trim()).map((c) => c.trim()) : [];
    // Anything but a clear "auto" from the helper (or the guard file) counts as "ask".
    const turn = { exposed: taint.exposed === true, allowed, level: taint.level === "auto" ? "auto" : "ask", ci: taint.ci === true, task };
    // Codex edits files with apply_patch: each file it names is checked like a write.
    const d = tool === "apply_patch" ? decidePatch(input.tool_input, from, cwd, turn) : decide(tool, input.tool_input, from, cwd, turn);
    const helper = d?.permissionDecision === "deny" ? null : findHelper(input.session_id);
    if (d?.permissionDecision !== "deny" && exposes(tool === "apply_patch" ? "Write" : tool) && taint.exposed !== true) {
      taint = { ...taint, exposed: true };
      writeTaint(taint);
      await request(helper, { event: "Exposed" }, 500);
    }
    if (d?.permissionDecision !== "deny" && (WRITES.has(tool) || tool === "apply_patch") && (typeof taint.hook === "string" || task) && taint.wrote !== true) writeTaint({ ...taint, wrote: true });
    if (d) out({ hookSpecificOutput: { hookEventName: "PreToolUse", ...d } });
  } catch {
    out({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `peerlink guard: this turn handles a message from ${from}, and the guard failed on this tool call, so it is blocked.`,
      },
    });
  }
}

/**
 * One tool call of a subagent while peer tasks exist. The helper answers whether this subagent runs a
 * task (binding it on its first call: read_held with the task's id, only for the peer-task agent),
 * with that task's sender, level, allowed commands and limits. true: answered here; false: not a task
 * subagent, the normal guard decides. A peer-task agent never runs without a task (fail closed).
 */
async function taskSubagentCall(input) {
  const peerTask = input.agent_type === "peerlink:peer-task";
  const deny = (r) => {
    out({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: r } });
    return true;
  };
  const tool = typeof input.tool_name === "string" ? input.tool_name : "";
  const helper = findHelper(input.session_id);
  const r = helper ? await request(helper, { event: "TaskTurn", agent_id: input.agent_id, agent_type: input.agent_type ?? null, tool, tool_input: input.tool_input ?? {} }, 1500, "timeout") : null;
  if (r === "timeout" || !r || typeof r !== "object") return peerTask ? deny("peerlink guard: this task's helper did not answer, so the tool call is blocked.") : false;
  if (r.task !== true) return peerTask ? deny(typeof r.reason === "string" ? r.reason : "peerlink guard: this peer-task agent has no task. Start it only with the id from a \"peerlink: task from\" line.") : false;
  if (typeof r.deny === "string") return deny(r.deny);
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  const from = typeof r.from === "string" && r.from ? r.from : "a peer";
  const turn = { exposed: r.exposed === true, allowed: Array.isArray(r.allow) ? r.allow.filter((c) => typeof c === "string") : [], level: r.level === "auto" ? "auto" : "ask", ci: false, task: true };
  const d = decide(tool, input.tool_input, from, cwd, turn);
  if (d?.permissionDecision !== "deny" && (exposes(tool) || WRITES.has(tool)))
    await request(helper, { event: "TaskUsed", agent_id: input.agent_id, exposed: exposes(tool), wrote: WRITES.has(tool) }, 500);
  if (d) out({ hookSpecificOutput: { hookEventName: "PreToolUse", ...d } });
  return true;
}

/** True when this file is the script node was started with (any OS, spaces in the path, symlinks). */
function isMain() {
  const arg = process.argv[1];
  // The OpenCode plugin and the Gemini hook bundle these rules: never run main() there.
  if (!arg || !/(^|[\\/])guard\.mjs$/.test(arg)) return false;
  try {
    const me = realpathSync(fileURLToPath(import.meta.url));
    return me === realpathSync(arg);
  } catch {
    return false;
  }
}

/**
 * Codex lets a tool run when a hook fails, times out or answers something it cannot read (only an
 * explicit deny or exit code 2 blocks). So for Codex every error, bad input or slow path in this
 * process answers with an explicit JSON deny (it works on Windows too), well before Codex's own
 * hook timeout. A crash of the process before it can answer stays possible: then Codex's sandbox
 * and approval policy are the boundary (docs/SECURITY.md).
 */
export const CODEX_GUARD_LIMIT_MS = 3000;
let answered = false;
function codexDeny(why) {
  if (answered) return;
  answered = true;
  try {
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `peerlink guard: ${why}, so this tool call is blocked to be safe. Try it again.` } })}\n`);
  } catch {
    /* stdout closed: nothing else can be done */
  }
}

if (isMain()) {
  const codex = isCodexHook();
  let timer = null;
  if (codex) {
    timer = setTimeout(() => {
      codexDeny("the guard did not finish in time");
      process.exit(0);
    }, CODEX_GUARD_LIMIT_MS);
    process.on("uncaughtException", () => {
      codexDeny("the guard failed");
      process.exit(0);
    });
    process.on("unhandledRejection", () => {
      codexDeny("the guard failed");
      process.exit(0);
    });
  }
  main()
    .catch(() => {
      if (codex) codexDeny("the guard failed");
    })
    .finally(() => {
      if (timer) clearTimeout(timer);
      process.exit(0);
    });
}
