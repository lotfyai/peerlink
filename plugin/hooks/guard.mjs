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
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drivePath, windowsDanger, WINDOWS_SECRET_DIRS } from "./guard-windows.mjs";
import { WINDOWS } from "./windows.mjs";
import { findHelpers, guardedSubagent, home, isCodexHook, out, readInput, readTaint, request, taskMarkers, turnStateOf, writeTaint } from "./lib.mjs";

const HOME = os.homedir();
/** File systems that ignore case by default. */
const FOLD = process.platform === "darwin" || process.platform === "win32";
const fold = (s) => (FOLD ? s.toLowerCase() : s);

/** The user's own globs, kept for one second (a folder walk asks for them once per file). */
let patterns = { file: "", at: 0, list: [] };
function userPatterns() {
  const file = path.join(home(), "guard.json");
  if (patterns.file === file && Date.now() - patterns.at < 1000) return patterns.list;
  let list = [];
  try {
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(cfg?.secret_paths)) list = cfg.secret_paths.filter((x) => typeof x === "string" && x);
  } catch {
    /* none, or broken (doctor says so) */
  }
  patterns = { file, at: Date.now(), list };
  return list;
}

const expand = (p) => (p === "~" ? HOME : /^~[\\/]/.test(p) ? path.join(HOME, p.slice(2)) : WINDOWS ? drivePath(p) : p);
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
const SECRET_DIRS = [".ssh", ".aws", ".config/gcloud", ".claude", ".gnupg", ".kube", ".docker", ".azure", ".config/gh", ".password-store", "Library/Keychains", ".wrangler", ".config/.wrangler", "Library/Preferences/.wrangler", ".terraform.d",
  // Password managers, key rings, agent transcripts, browser profiles (cookies, saved passwords), mail and messages.
  ".config/op", ".config/rclone", ".config/sops", ".config/age", ".local/share/keyrings", ".local/share/kwalletd", ".codex/sessions",
  "Library/Application Support/1Password", "Library/Application Support/Google/Chrome", "Library/Application Support/Chromium", "Library/Application Support/BraveSoftware",
  "Library/Application Support/Microsoft Edge", "Library/Application Support/Firefox", "Library/Application Support/Arc", "Library/Cookies", "Library/Safari", "Library/Messages", "Library/Mail",
  ".mozilla", ".config/google-chrome", ".config/chromium", ".config/BraveSoftware", ".config/microsoft-edge",
  "AppData/Local/Google/Chrome", "AppData/Local/Microsoft/Edge", "AppData/Roaming/Mozilla", "AppData/Roaming/gnupg", ...WINDOWS_SECRET_DIRS];
const SECRET_FILES = [".netrc", ".npmrc", ".pypirc", ".git-credentials", ".pgpass", ".claude.json", ".vault-token", ".cargo/credentials.toml", ".cargo/credentials", ".bash_history", ".zsh_history", ".histfile", ".python_history", ".node_repl_history", ".psql_history", ".mysql_history", ".local/share/fish/fish_history",
  ".codex/auth.json", ".codex/history.jsonl", ".gemini/oauth_creds.json", ".gemini/google_accounts.json", ".local/share/opencode/auth.json",
  ".s3cfg", ".boto", ".my.cnf", ".m2/settings.xml", ".gradle/gradle.properties", ".gem/credentials", ".composer/auth.json", ".config/composer/auth.json", ".terraformrc"];

/** Agent config folders that the user moved with an environment variable (the hooks run with the agent's environment). */
function movedAgentDirs() {
  const e = process.env;
  const at = (v, ...more) => (typeof v === "string" && v ? [path.join(path.resolve(v), ...more)] : []);
  return {
    claude: at(e.CLAUDE_CONFIG_DIR),
    codex: at(e.CODEX_HOME),
    all: [...at(e.CLAUDE_CONFIG_DIR), ...at(e.CODEX_HOME), ...at(e.OPENCODE_CONFIG_DIR), ...at(e.XDG_CONFIG_HOME, "opencode"), ...at(e.XDG_CONFIG_HOME, "gemini"), ...at(e.GEMINI_CLI_HOME, ".gemini")],
  };
}

let secretRoots = null;
let secretRootsFor = "";
function roots() {
  const key = [home(), process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME].join("\0");
  if (secretRoots && secretRootsFor === key) return secretRoots;
  secretRootsFor = key;
  const dirs = new Set();
  for (const d of SECRET_DIRS) {
    dirs.add(plainPath(path.join(HOME, d), "/"));
    dirs.add(realPath(path.join(HOME, d), "/"));
  }
  dirs.add(plainPath(home(), "/"));
  dirs.add(realPath(home(), "/"));
  const moved = movedAgentDirs();
  for (const d of [...moved.claude, ...moved.codex.map((c) => path.join(c, "sessions"))]) {
    dirs.add(plainPath(d, "/"));
    dirs.add(realPath(d, "/"));
  }
  const files = new Set();
  for (const f of moved.codex.flatMap((c) => [path.join(c, "auth.json"), path.join(c, "history.jsonl")])) {
    files.add(plainPath(f, "/"));
    files.add(realPath(f, "/"));
  }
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
  // Linux: the environment (keys, tokens) and the memory of a process.
  if (/^\/proc\/[^/]+\/(task\/[^/]+\/)?(environ|mem|fd)(\/|$)/.test(abs)) return true;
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
  for (const seg of expandBraces(cmd).split(/&&|\|\||[;|\n]/)) {
    const words = homeForm(seg.replace(/["'`\\]/g, "")).replace(/[<>()=]/g, " ").trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    if (words[0] === "cd") {
      dir = path.resolve(dir, expand(words.slice(1).find((w) => !w.startsWith("-")) ?? HOME));
      continue;
    }
    const args = words.slice(1).filter((w) => !w.startsWith("-"));
    for (const a of args) if ((isSecretPath(a, dir) && !isInboxPath(a, dir)) || globReachesSecret(a, dir)) return true;
    const gitGrep = words[0] === "git" && words.includes("grep") && words.some((w) => /^--(untracked|no-index|no-exclude-standard)$/.test(w));
    const recursive = gitGrep || /^(rg|ag|ack|find|tar|zip|7z|rsync|du)$/.test(words[0]) || words.slice(1).some((w) => /^-[a-z]*[rR]|^--recursive$|^-a$/.test(w));
    if ((gitGrep || SEARCHERS.test(words[0])) && recursive) {
      const folders = args.filter((a) => isFolder(path.resolve(dir, expand(a))));
      for (const f of folders.length ? folders : [dir]) if (folderHoldsSecret(f, dir)) return true;
    }
  }
  return false;
}

function isFolder(p) {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** ~ and $HOME (and ~<me>) written out, where the shell would do it. */
function homeForm(text) {
  return text.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/gi, () => HOME).replace(/(^|[\s=:<>(,])~([A-Za-z0-9._-]*)(?=$|[/\s;|&)<>:,])/g, (m, pre, user) => (!user || user.toLowerCase() === path.basename(HOME).toLowerCase() ? pre + HOME : m));
}

/** cat {.,}env -> cat .env env, as the shell does it (at most 40 groups). */
function expandBraces(text) {
  let t = text;
  for (let i = 0; i < 40 && t.length < 20_000; i++) {
    const m = /\{([^{}\s]*,[^{}\s]*)\}/.exec(t);
    if (!m) break;
    const end = m.index + m[0].length;
    const pre = /\S*$/.exec(t.slice(0, m.index))[0];
    const post = /^\S*/.exec(t.slice(end))[0];
    t = `${t.slice(0, m.index - pre.length)}${m[1].split(",").map((x) => pre + x + post).join(" ")}${t.slice(end + post.length)}`;
  }
  return t;
}

const SECRET_NAMES = ["id_rsa", "id_ed25519", "a.pem", "a.key", "a.p12", "a.pfx", "a.jks", "a.keystore", ".env"];
/** A shell glob (cat *, cat conf/*.k?y): does a secret file here match it? Only its last part is matched by name. */
function globReachesSecret(arg, cwd) {
  if (!/[*?[]/.test(arg)) return false;
  const base = path.basename(arg);
  const dir = path.dirname(arg);
  // src/**/*.ts: its folder counts only when the last part can match a secret file's name (*, *.pem, not *.ts).
  if (/[*?[]/.test(dir) || base.includes("**")) return SECRET_NAMES.some((n) => globName(base).test(n)) && folderHoldsSecret(dir.split(/[*?[]/)[0].replace(/[^/]*$/, "") || ".", cwd);
  const re = globName(base);
  try {
    const abs = path.resolve(cwd, expand(dir));
    // The shell's * does not match names that start with a dot.
    return readdirSync(abs).slice(0, 5000).some((n) => (n.startsWith(".") ? base.startsWith(".") : true) && re.test(fold(n)) && isSecretPath(path.join(abs, n), cwd));
  } catch {
    return false;
  }
}

/** One path part with *, ? and [x] as a pattern (a class counts as any character). */
const globName = (g) =>
  new RegExp(
    `^${fold(g)
      .replace(/\[[^\]]*\]/g, "?")
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*+/g, ".*")
      .replace(/\?/g, ".")}$`,
  );

/** Names of secret files and folders that start with a dot (.env, .ssh, ...): a glob such as .ss* can mean them. */
const DOT_NAMES = [...new Set([".env", ".env.local", ".dev.vars", ...[...SECRET_DIRS, ...SECRET_FILES].flatMap((x) => x.split("/")).filter((x) => x.startsWith(".") && ![".config", ".local"].includes(x))])];

/** A file in peerlink's quarantine folder for received files (before and after symlinks). */
export function isInboxPath(p, cwd = process.cwd()) {
  if (!p || typeof p !== "string") return false;
  const inbox = [plainPath(path.join(home(), "inbox"), "/"), realPath(path.join(home(), "inbox"), "/")];
  const a = plainPath(p, cwd);
  const r = realPath(p, cwd);
  const inside = (x) => inbox.some((d) => x.startsWith(d + "/") || x.startsWith(d + path.sep));
  return inside(a) && inside(r);
}

/** The most files and folders a walk looks at (about 0.1 s). */
const WALK_MAX = 20_000;

/**
 * Does a search over this folder reach a secret? Yes if the folder holds a secret root (the home
 * folder, ~/.config, ...), or if a bounded walk finds a secret-named file in it. A folder too big to
 * walk counts as yes (search a smaller folder or name the files).
 */
export function folderHoldsSecret(dir, cwd = process.cwd()) {
  return folderProblem(dir, cwd) !== null;
}

/** Why a search over this folder is refused: it holds a secret, or it is too big to check; null: it may run. */
export function folderProblem(dir, cwd = process.cwd()) {
  if (!dir || typeof dir !== "string") return null;
  if (holdsSecretRoot(dir, cwd)) return "secret";
  const real = realPath(dir, cwd);
  if (!isFolder(real)) return null;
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
      if (++seen > WALK_MAX) return "big";
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name === ".git") continue;
        if (secretAbs(full)) return "secret";
        stack.push(full);
      } else if (secretAbs(full)) return "secret";
      // A link (a repository can hold one): what it points to counts, as a file and as a folder.
      else if (e.isSymbolicLink()) {
        const to = realPath(full);
        if (secretAbs(to) || holdsSecretRoot(to, "/")) return "secret";
      }
    }
  }
  return null;
}

/** Is a credential folder or file of the home folder (~/.ssh, ~/.aws, ...) inside this folder? */
function holdsSecretRoot(dir, cwd) {
  const real = realPath(dir, cwd);
  if (!isFolder(real)) return false;
  const { dirs, files } = roots();
  return [plainPath(dir, cwd), real].some((d) => [...dirs, ...files].some((r) => r === d || r.startsWith(d.endsWith("/") ? d : d + "/")));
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
  // Also with braces and the home folder written out: cat {.,}env, cat $HOME/.zsh_history.
  const wide = homeForm(expandBraces(plain)).toLowerCase();
  return [...new Set([t, plain, bare, wide, expandBraces(bare)])];
}

/** Commands that print a saved password, key or token (the macOS keychain also holds peerlink's own keys). */
const CREDENTIAL_COMMANDS =
  /(^|[\s;|&(/])(security\s+(-\S+\s+)*(find-(generic|internet)-password|dump-keychain|export)|secret-tool\s+(lookup|search)|gh\s+auth\s+(token|status\s.*--show-token)|gcloud\s+auth\s+(\S+\s+)*print-\S*token|aws\s+configure\s+(export-credentials|get)|op\s+(read|item\s+get)|pass\s+show|git\s+credential\s+fill|npm\s+config\s+get\s+\S*_auth|kubectl\s+get\s+secrets?)\b/;

/** Secret paths mentioned anywhere in a shell command or a glob (any case). */
export function mentionsSecret(text) {
  if (!text || typeof text !== "string") return false;
  return shellForms(text).some(mentionsSecretIn);
}

function mentionsSecretIn(t) {
  if (/\/proc\/\S*(environ|\/mem)\b/.test(t)) return true;
  if (/(^|[\s'"=/*{,:<>(@|&;])\.env/.test(t)) return true;
  // A glob that can match .env and other dot-files (.e*, .en?, .*), and ANSI-C quoting of a dot.
  if (/(^|[\s'"=/{,])\.(e|en|env)?[*?[]/.test(t)) return true;
  if (/\$'[^']*\\(x2e|056|u002e)/i.test(t)) return true;
  // Any other dot-name glob that can mean a secret file or folder: ~/.ss*/config, .aw?/credentials.
  for (const part of t.split(/[\s'"=:/(){},;|&<>]+/)) if (/^\..*[*?[]/.test(part) && DOT_NAMES.some((n) => globName(part).test(n))) return true;
  if (CREDENTIAL_COMMANDS.test(t)) return true;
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
  ".profile", ".login", ".cshrc", ".tcshrc", "config.fish", ".bash_aliases", ".zshrc.local",
];
/** Folders whose files the computer or the shell starts by itself: blocked in every level. */
const AUTOSTART = /(^|\/)(library\/launch(agents|daemons)|\.config\/(autostart|systemd|fish)|\.local\/share\/systemd|etc\/(cron[^/]*|systemd|profile\.d))(\/|$)/;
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
  const agentHomes = movedAgentDirs().all.flatMap((d) => [plainPath(d, "/"), realPath(d, "/")]).map((d) => d.toLowerCase());
  for (const abs of [plainPath(p, cwd), realPath(p, cwd)]) {
    const parts = abs.toLowerCase().split(/[\\/]+/);
    const base = parts.at(-1) ?? "";
    const dirs = parts.slice(0, -1);
    if (dirs.some((d) => AGENT_DIRS.includes(d)) || AGENT_DIRS.includes(base) || AGENT_FILES.includes(base)) take("always");
    if (agentHomes.some((d) => abs.toLowerCase() === d || abs.toLowerCase().startsWith(d + path.sep))) take("always");
    if (AUTOSTART.test(abs.toLowerCase().replace(/\\/g, "/"))) take("always");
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

/** The folders of this session's project: the agent's folder, the folder it was started in, and the repository they are in. */
function projectRoots(cwd) {
  const out = [cwd, process.env.CLAUDE_PROJECT_DIR].filter((d) => typeof d === "string" && path.isAbsolute(d));
  for (const d of [...out]) {
    for (let at = d, i = 0; i < 64; i++) {
      if (existsSync(path.join(at, ".git"))) {
        out.push(at);
        break;
      }
      const up = path.dirname(at);
      if (up === at) break;
      at = up;
    }
  }
  return [...new Set(out.flatMap((d) => [plainPath(d, "/"), realPath(d, "/")]))];
}

const under = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/**
 * Where a file edit of a guarded turn may go: the project and the temporary folder (null). "outside": another place.
 * "runs": a place whose files run or act later by themselves: a folder with programs (PATH), the hidden files of the
 * home folder (~/.vimrc, ~/.oh-my-zsh, ~/.config), and the system's folders.
 */
export function outsideProject(p, cwd = process.cwd()) {
  const homes = [plainPath(HOME, "/"), realPath(HOME, "/")];
  const temps = [os.tmpdir(), "/tmp"].flatMap((d) => [plainPath(d, "/"), realPath(d, "/")]);
  const roots = projectRoots(cwd);
  // The home folder (or a folder above it) as the project: its normal files only.
  const wide = roots.filter((d) => homes.some((h) => under(h, d)));
  const programs = (process.env.PATH ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d)).flatMap((d) => [plainPath(d, "/"), realPath(d, "/")]);
  let found = null;
  for (const abs of [plainPath(p, cwd), realPath(p, cwd)]) {
    if (roots.some((d) => !wide.includes(d) && under(abs, d))) continue;
    const hidden = homes.some((h) => under(abs, h) && path.relative(h, abs).startsWith("."));
    if (hidden || programs.some((d) => under(abs, d)) || /^\/(usr|opt|etc|bin|sbin|lib|library|system|private\/etc)(\/|$)/i.test(abs) || /^[a-z]:\\(windows|program files|programdata)/i.test(abs)) return "runs";
    if (![...wide, ...temps].some((d) => under(abs, d))) found = "outside";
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
  if (
    /(^|[\s'"=/~])\.(claude|codex|gemini|opencode|agents)(\/|\b)/.test(t) ||
    /\.config\/(opencode|gemini)\b/.test(t) ||
    /\bopencode\.jsonc?\b/.test(t) ||
    movedAgentDirs().all.some((d) => t.includes(d.toLowerCase())) ||
    /\$\{?(codex_home|claude_config_dir|opencode_config_dir|gemini_cli_home)\b/.test(t) ||
    /library\/launch(agents|daemons)\b|\.config\/(autostart|systemd|fish)\b|\/etc\/(cron|systemd|profile)/.test(t) ||
    /\.mcp\.json\b/.test(t) ||
    /\.git\/(hooks|config)\b/.test(t) ||
    /(^|[\s'"/])\.(husky|githooks)(\/|\b)/.test(t) ||
    /\bgit\s+config\b[^\n]*\bcore\.(hookspath|fsmonitor)\b/.test(t) ||
    // Any git config write (pager, alias, sshCommand, filters run commands later); reads are fine.
    (/\bgit\s+(-c\s+\S+\s+)*config\b/.test(t) && !/\bgit\s+(-c\s+\S+\s+)*config\s+(--get|--get-all|--get-regexp|--list|-l\b|--show-origin)/.test(t)) ||
    /\.git\/modules\/\S*\/(hooks|config)\b/.test(t) ||
    /(^|[\s'"/~])\.(bashrc|bash_profile|bash_login|bash_logout|zshrc|zprofile|zshenv|zlogin|zlogout|profile|login|cshrc|tcshrc|bash_aliases)\b/.test(t) ||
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
 * The shell commands that run without a question in a guarded turn: they change nothing and cannot reach the
 * network. Reading and searching normal files is what the Read, Grep and Glob tools may do too (Codex has no
 * such tools: it uses cat, sed -n, rg). Only plain words and quoted texts; parts joined with |, && or ; are
 * checked one by one. No variables, globs outside quotes, redirects, or unknown options.
 */
export function isSafeCommand(cmd, cwd = process.cwd()) {
  if (typeof cmd !== "string" || cmd.length > 600) return false;
  const parts = shellParts(cmd.trim());
  return parts !== null && parts.every((p) => safeWords(p.words, p.piped, cwd));
}

/** The commands of a simple line as words, or null when it has anything that the shell would act on. */
function shellParts(cmd) {
  const parts = [{ words: [], piped: false }];
  let word = null;
  const end = () => {
    if (word !== null) parts.at(-1).words.push(word);
    word = null;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "'" || c === '"') {
      const j = cmd.indexOf(c, i + 1);
      const text = j < 0 ? "" : cmd.slice(i + 1, j);
      if (j < 0 || /[\n\r]/.test(text) || (c === '"' && /[$`\\!]/.test(text))) return null;
      word = (word ?? "") + text;
      i = j;
    } else if (c === " ") end();
    else if (c === "|" || c === ";" || c === "&") {
      const two = cmd[i + 1] === c;
      if ((c === "&" && !two) || (c === "|" && two) || (c === ";" && two)) return null;
      end();
      if (!parts.at(-1).words.length) return null;
      parts.push({ words: [], piped: c === "|" });
      if (two) i++;
    } else if (/[A-Za-z0-9._/,+@%:=-]/.test(c)) word = (word ?? "") + c;
    else return null;
  }
  end();
  return parts.at(-1).words.length ? parts : null;
}

/** Options that a search may have: alone, with a value as the next word, or joined (-rn, --glob=x). */
const SEARCH = {
  rg: { alone: /^(--files|--hidden|--no-heading|--line-number|--ignore-case|--files-with-matches|--count|--sort=path|--color=never|-[niSlcwFH]+)$/, value: /^(-g|--glob|-t|--type|-e|-m|--max-count|-A|-B|-C|--max-depth)$/, joined: /^(--glob=|--type=|--max-count=|--max-depth=|-[ABCm]\d)/ },
  grep: { alone: /^(--color=never|-[rnilcwFEHIhos]+)$/, value: /^(-e|-m|-A|-B|-C)$/, joined: /^(--include=|--exclude=|--exclude-dir=|-[ABCm]\d)/ },
};

function safeWords(w, piped, cwd) {
  const name = w[0];
  const rest = w.slice(1);
  if (name === "pwd") return w.length === 1;
  if (name === "ls") {
    for (const a of rest) {
      if (a.startsWith("-")) {
        if (!/^-[aAlhF1dtrSGpR]+$/.test(a)) return false;
      } else if (isSecretPath(a, cwd)) return false;
    }
    // ls -R over the home folder would list the names inside ~/.ssh and the like.
    if (rest.some((a) => /^-.*R/.test(a))) {
      const dirs = rest.filter((a) => !a.startsWith("-"));
      if ((dirs.length ? dirs : ["."]).some((d) => holdsSecretRoot(d, cwd))) return false;
    }
    return true;
  }
  // (Not uniq: its second name is written.)
  if (/^(cat|head|tail|nl|wc|sed|sort)$/.test(name)) {
    let files = rest;
    if (name === "sed") {
      if (rest[0] !== "-n" || !/^\d{1,6}(,\d{1,6})?p$/.test(rest[1] ?? "")) return false;
      files = rest.slice(2);
    } else {
      // Options for numbers and counts only (never tail -f, which does not end, or sort -o, which writes).
      const flags = name === "sort" ? /^-[nru]+$/ : /^(?:-[nblwcmqs]\d{0,6}|-\d{1,6}|-ba)$/;
      // A number as the next word only where it is one: for "cat -n 5" it is a file with the name 5.
      const counts = name === "head" || name === "tail";
      files = rest.filter((a, i) => !(flags.test(a) || (counts && /^\d{1,6}$/.test(a) && /^-[nc]$/.test(rest[i - 1] ?? ""))));
    }
    // At the end of a pipe no file is named: it reads what the safe command before it printed.
    return (piped || files.length > 0) && files.every((f) => !f.startsWith("-") && plainFile(f, cwd));
  }
  if (name === "rg" || name === "grep") {
    const opt = SEARCH[name];
    const names = [];
    let listing = false;
    let pattern = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (opt.value.test(a)) {
        if (a === "-e") pattern = true;
        if (rest[++i] === undefined) return false;
      } else if (a.startsWith("-")) {
        if (!opt.alone.test(a) && !opt.joined.test(a)) return false;
        if (a === "--files") listing = true;
      } else names.push(a);
    }
    const where = listing || pattern ? names : names.slice(1);
    if (!listing && !pattern && !names.length) return false;
    if (piped && !where.length && !listing) return true; // it searches what the pipe brings
    if (name === "grep" && !where.length) return false; // it would wait for input
    return (where.length ? where : ["."]).every((p) => plainFile(p, cwd) || (isFolder(realPath(p, cwd)) && !isSecretPath(p, cwd) && (listing ? !holdsSecretRoot(p, cwd) : folderProblem(p, cwd) === null)));
  }
  if (name === "find") {
    // Folders, then tests that only choose names (never -exec, -delete, -fprint, ...).
    let i = 0;
    while (i < rest.length && !rest[i].startsWith("-")) if (isSecretPath(rest[i], cwd) || holdsSecretRoot(rest[i++], cwd)) return false;
    if (i === 0) return false;
    for (; i < rest.length; i++) {
      if (/^-(name|iname|path|type|maxdepth|mindepth|not)$/.test(rest[i])) {
        if (rest[i] !== "-not" && rest[++i] === undefined) return false;
      } else if (rest[i] !== "-print") return false;
    }
    return true;
  }
  if (name === "git") {
    const r = rest.join(" ");
    return (
      /^status( (-s|--short|-b|--branch|-sb|--porcelain))*$/.test(r) ||
      /^diff (--stat|--name-only|--name-status|--shortstat)( (--cached|--staged))?$/.test(r) ||
      /^branch --show-current$/.test(r)
    );
  }
  return false;
}

/** A normal file that is no secret (not a device, a pipe or a system view such as /proc). */
function plainFile(p, cwd) {
  if (isSecretPath(p, cwd)) return false;
  const real = realPath(p, cwd);
  if (/^\/(proc|sys|dev)(\/|$)/.test(real)) return false;
  try {
    return lstatSync(real).isFile();
  } catch {
    return false;
  }
}

const OWN = /^mcp__(?:plugin_peerlink_peerlink|peerlink)__(.+)$/;
/** peerlink tools that read nothing local and change nothing. */
const OWN_PLAIN = new Set(["my_code", "find_contact", "list_contacts", "list_sessions", "get_status", "message_status", "list_requests", "doctor", "read_held", "wait_task", "status_bar"]);
/** peerlink tools that send text to a peer. */
const OWN_SEND = new Set(["reply", "send_message"]);
/** peerlink tools that only the user's own turn may use. */
const OWN_USER_ONLY = new Set(["confirm_send", "confirm_safety_number", "approval_level", "confirm_approval_level"]);
/** Built-in tools with no effect outside the conversation. */
const PLAIN = new Set(["TodoWrite", "TodoRead", "AskUserQuestion", "ToolSearch", "EnterPlanMode", "ExitPlanMode"]);
/** Tools that make a prompt or a task for later: a later prompt could look typed by the user. */
const SCHEDULES = new Set(["CronCreate", "CronDelete", "ScheduleWakeup", "RemoteTrigger"]);
/** The Agent tool with one of peerlink's two agents and nothing but a task's id as its prompt. */
function startsPeerlinkAgent(i) {
  return (i.subagent_type === "peerlink:peer-task" || i.subagent_type === "peerlink:task-watch") && typeof i.prompt === "string" && /^#?[0-9A-Za-z]{6,26}$/.test(i.prompt.trim());
}
/** Programs that start a coding agent or run peerlink: their prompts and commands could look typed by the user. */
const AGENT_PROGRAMS = /(?:^|[\s;&|(`'"${}]|\/)(claude|claude-code|codex|opencode|opencode-ai|gemini|gemini-cli|peerlink|peerlink-cli)(?=$|[\s;&|)`'"<>@])/i;
/** Shell commands that make the computer run something later, after the guard ended. */
const LATER_COMMANDS = /(^|[;&|(`\n]|\b(?:sudo|nohup|env|exec)\s)\s*(?:\S*\/)?(?:crontab\b(?!\s+-l\s*$)|at\s+(?:-|now|noon|midnight|\d)|batch\s*(?:$|<)|systemd-run\b|launchctl\s+(?:load|bootstrap|submit|start|kickstart)\b|schtasks\b)/i;

/** Does this shell command start a coding agent or peerlink (claude -p, codex exec, npx peerlink-cli, ...)? */
export function startsAgent(command) {
  return typeof command === "string" && shellForms(command).some((t) => AGENT_PROGRAMS.test(t));
}

/** Does this shell command schedule something for later (crontab, at, launchctl load, ...)? */
export function schedulesLater(command) {
  return typeof command === "string" && shellForms(command).some((t) => LATER_COMMANDS.test(t));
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
  const secretFolder = reason(`peerlink guard: this turn handles a message from ${from}, and this folder holds secret files (for example .env or a key), so a search over all of it is blocked (in every approval level). Search a folder without secret files (for example src), or read the files you need one by one.`);
  const bigFolder = reason(`peerlink guard: this turn handles a message from ${from}, and this folder is too big to check for secret files, so a search over all of it is blocked. Search a smaller folder (for example src).`);
  const persistent = reason(
    `peerlink (approval level "ask"): this turn handles a message from ${from}, so changes to files that act later (agent instructions, editor and agent settings, CI, .git) are blocked. If the user really wants this, they must ask for it directly.`,
  );
  const always = reason(
    `peerlink guard: this turn handles a message from ${from}, so changes to coding-agent settings, hooks, commands and agents (.claude/, .codex/ and similar), .mcp.json, git hooks, shell startup files and autostart folders are blocked in every approval level. If the user really wants this, they must ask for it in their own turn.`,
  );
  const ci = reason(
    `peerlink (approval level "auto"): this turn handles a message from ${from}, so changes to CI files are blocked. The user can allow them for one hook or contact (peerlink level --hook <name> --allow-ci). Tell the user what you wanted to change.`,
  );
  let i = input ?? {};
  if (typeof tool !== "string" || !tool) return needsUser;
  const shell = tool === "Bash" || tool === "PowerShell";
  // A command given as a list of words (["bash", "-lc", "cat .env"]) is checked as one text.
  if (shell && Array.isArray(i.command)) i = { ...i, command: i.command.map(String).join(" ") };
  // The agent that runs a contact's task, or that follows a task of the user: the line "task from X (#id)" starts
  // it, so this turn is guarded. It gets only the id; what it may do is checked again at each of its own steps.
  if ((tool === "Agent" || tool === "Task") && !turn.task && startsPeerlinkAgent(i)) return null;
  // A peer's task in its own subagent: it reads its task, sends its one result, and does the work;
  // nothing else of peerlink's, no other agents, and no publishing, in every level.
  if (turn.task) {
    const t = ownTool(tool);
    if (t && t !== "read_held" && t !== "reply") return reason(`peerlink guard: a task from ${from} can only read its task (read_held) and send its one result (reply).`);
    if (tool === "Agent" || tool === "Task") return reason(`peerlink guard: a task from ${from} cannot start other agents (in every approval level).`);
    if (shell && publishes(i.command))
      return reason(`peerlink guard: a task from ${from} cannot publish (git push, npm publish, releases, deploys), in every approval level. Say so in the result; the user can do it.`);
  }
  const own = ownTool(tool);
  if (own) {
    if (OWN_PLAIN.has(own)) return null;
    // The command tool with a form that only reads (status, help, doctor, waiting requests, the files list).
    if (own === "command") {
      const words = String(i.args ?? i.command ?? "").trim().replace(/^peerlink\s+/i, "").toLowerCase();
      if (/^(status|help|doctor|requests|files|tasks)$/.test(words)) return null;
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
  if (shell && schedulesLater(i.command))
    return reason(`peerlink guard: this turn handles a message from ${from}, so it cannot schedule commands for later (in every approval level). If the user wants this, they must ask for it in their own turn.`);
  if (shell && startsAgent(i.command))
    return reason(`peerlink guard: this turn handles a message from ${from}, so it cannot start a coding agent or peerlink (in every approval level). If the user wants this, they must ask for it in their own turn.`);
  if (READS.has(tool)) {
    const p = i.file_path ?? i.notebook_path ?? i.path;
    // Received files (quarantine folder) are data the user asked for: they can be read.
    if (isSecretPath(p, cwd) && !isInboxPath(p, cwd)) return secret;
    if (tool === "Grep" && (mentionsSecret(i.glob) || isSecretPath(i.glob, cwd))) return secret;
    // A content search over a folder must not reach secret files it does not name.
    if (tool === "Grep") {
      const problem = folderProblem(typeof p === "string" && p ? p : cwd, cwd);
      if (problem) return problem === "big" ? bigFolder : secretFolder;
    }
    if (tool === "Glob" && (mentionsSecret(i.pattern) || isSecretPath(i.pattern, cwd))) return secret;
    return null;
  }
  if (WRITES.has(tool)) {
    const p = i.file_path ?? i.notebook_path ?? i.path;
    if (typeof p !== "string" || !p) return reason(`peerlink guard: this turn handles a message from ${from}, and the guard could not read which file this edit changes, so it is blocked.`);
    if (isSecretPath(p, cwd)) return secret;
    const kind = persistentKind(p, cwd);
    if (kind === "always") return always;
    if (kind === "ci") return auto ? (turn.ci ? null : ci) : persistent;
    if (kind === "later" && !auto) return persistent;
    const out = outsideProject(p, cwd);
    if (out === "runs")
      return reason(`peerlink guard: this turn handles a message from ${from}, so it cannot change files in the hidden folders of the home folder, in folders with programs, or in the system (in every approval level). If the user really wants this, they must ask for it in their own turn.`);
    if (out && !auto) return reason(`${needsUser.permissionDecisionReason} (This file is outside this project.)`);
    return null;
  }
  if (shell) {
    // No command text to check: blocked in every level.
    if (typeof i.command !== "string") return reason(`peerlink guard: this turn handles a message from ${from}, and the guard could not read this command, so it is blocked.`);
    if (mentionsSecret(i.command)) return secret;
    if (shellTouchesSecret(i.command, cwd) || (WINDOWS && shellTouchesSecret(i.command.replaceAll("\\", "/"), cwd))) return secret;
    if (!auto) {
      if (tool === "Bash" && typeof i.command === "string" && Array.isArray(turn.allowed) && turn.allowed.includes(i.command.trim())) return null;
      // Codex on Windows runs PowerShell under this name: there only words and paths, no sign that PowerShell reads.
      const simple = !(WINDOWS && isCodexHook()) || (/^[\w\s./\\:@=,-]+$/.test(i.command) && !windowsDanger(i.command));
      if (tool === "Bash" && simple && isSafeCommand(i.command, cwd)) return null;
      return reason(`${needsUser.permissionDecisionReason} Only reading needs no OK: use one plain command without if, loops, variables or redirects (cat, head, sed -n '1,200p', ls, rg, find -name) on normal project files.`);
    }
    // Level "auto": commands run freely, but not on files that must never change in such a turn.
    if (tool === "PowerShell" || WINDOWS) {
      const d = windowsDanger(i.command);
      if (d === "secret") return secret;
      if (d === "always") return always;
      if (d === "hidden") return reason(`peerlink guard: this turn handles a message from ${from}, and this command hides what it does (encoded, made from pieces, or loaded from the network), so it is blocked in every approval level. Write it as a plain command, or the user can ask for it in their own turn.`);
    }
    const pk = mentionsPersistent(i.command);
    if (pk === "always") return always;
    if (pk === "ci" && !turn.ci) return ci;
    return null;
  }
  // WebFetch, WebSearch, other MCP servers, Agent/Task, Skill, Monitor, and every tool not listed above.
  if (!auto) return needsUser;
  // Level "auto": the paths and commands that such a tool names follow the same "always" list.
  const named = toolNames(i);
  if (named.over) return reason(`peerlink guard: this turn handles a message from ${from}, and this tool call has too much input to check, so it is blocked.`);
  if (named.paths.some((p) => isSecretPath(p, cwd) && !isInboxPath(p, cwd)) || named.commands.some((c) => mentionsSecret(c) || shellTouchesSecret(c, cwd))) return secret;
  if (named.paths.some((p) => persistentKind(p, cwd) === "always") || named.commands.some((c) => mentionsPersistent(c) === "always")) return always;
  if (!turn.ci && (named.paths.some((p) => persistentKind(p, cwd) === "ci") || named.commands.some((c) => mentionsPersistent(c) === "ci"))) return ci;
  if (named.commands.some((c) => startsAgent(c) || schedulesLater(c))) return reason(`peerlink guard: this turn handles a message from ${from}, so it cannot start a coding agent or schedule commands (in every approval level). If the user wants this, they must ask for it in their own turn.`);
  return null;
}

/**
 * The paths and shell commands in the input of a tool that the guard does not know (another MCP
 * server's read_file, a new built-in tool): each short text that looks like a path or has a path-like
 * name counts as a path, and each text under a command-like name as a command. Free text (a prompt, a search
 * query) is not checked. `over`: too many texts to check.
 */
function toolNames(input) {
  const paths = [];
  const commands = [];
  let n = 0;
  let over = false;
  const walk = (v, key, depth) => {
    if (depth > 12 || ++n > 5000) {
      over = true;
      return;
    }
    if (typeof v === "string") {
      if (/^(cmd|command|commands|script|shell|chars|args?|argv)$/i.test(key)) commands.push(v);
      const t = v.trim().replace(/^file:\/\/(localhost)?/i, "");
      if (t && t.length <= 1024 && !t.includes("\n") && !/^[a-z][a-z0-9+.-]*:\/\//i.test(t) && (/(path|file|dir|folder|uri|source|destination|target)/i.test(key) || (!/\s/.test(t) && /[\\/]|^[.~]|\.(pem|key|p12|pfx|jks|keystore)$/i.test(t)))) paths.push(t);
    } else if (Array.isArray(v)) {
      if (v.length && v.every((x) => typeof x === "string") && /^(cmd|command|args?|argv)$/i.test(key)) commands.push(v.join(" "));
      for (const x of v) walk(x, key, depth + 1);
    } else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k, depth + 1);
  };
  walk(input, "", 0);
  return { paths, commands, over };
}

/**
 * The user's own turn, and the agent opens a received file: with a read tool, or in a shell command that
 * names peerlink's inbox (Codex reads files that way). The text in it is another person's.
 */
export function opensInbox(input, cwd = process.cwd()) {
  const i = input ?? {};
  const paths = [i.file_path, i.absolute_path, i.path, i.notebook_path, i.dir_path, ...(Array.isArray(i.paths) ? i.paths : []), ...(Array.isArray(i.include) ? i.include : [])];
  if (paths.some((p) => typeof p === "string" && (isInboxPath(p, cwd) || isInboxPath(path.join(p, "x"), cwd)))) return true;
  const cmd = Array.isArray(i.command) ? i.command.join(" ") : i.command;
  if (typeof cmd !== "string") return false;
  if (isInboxPath(path.join(cwd, "x"), "/")) return true;
  if (!/inbox/i.test(cmd)) return false;
  const inbox = [plainPath(path.join(home(), "inbox"), "/"), realPath(path.join(home(), "inbox"), "/")].map((d) => d.toLowerCase());
  return shellForms(cmd).some((t) => inbox.some((d) => t.includes(d)) || /\.peerlink\/inbox\b/.test(t)) || (/\bcd\b/.test(cmd) && /\.peerlink\b/.test(cmd));
}

const PATCH_FILE = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/;
const PATCH_OTHER = /^\*\*\* (?:Begin Patch|End Patch|End of File)$/;

/** The lines of a Codex patch that start with "*** ". Codex drops white space around them before it reads them. */
function patchMarkers(input) {
  const texts = [];
  for (const v of Object.values(input ?? {})) if (typeof v === "string") texts.push(v);
    else if (Array.isArray(v)) texts.push(v.filter((x) => typeof x === "string").join("\n"));
  return texts.flatMap((t) => t.split(/[\n\u2028\u2029]/)).map((l) => l.replace(/^[\s\u0085]+|[\s\u0085]+$/g, "")).filter((l) => /^\*\*\* ?\S/.test(l) && !/^\*\*\* ?\*/.test(l));
}

/** The files a Codex apply_patch names ("*** Add File: x", "*** Update File: x", "*** Delete File: x", "*** Move to: x"). */
export function patchPaths(input) {
  return patchMarkers(input).flatMap((l) => PATCH_FILE.exec(l)?.[1]?.trim() ?? []);
}

/** A Codex patch in a guarded turn: the strictest answer for any of its files (no file named: ask). */
export function decidePatch(input, from, cwd, turn) {
  const paths = patchPaths(input);
  // A patch that names no file, or has a marker that the guard does not know: blocked in every level (the guard
  // cannot say what it changes).
  if (!paths.length || patchMarkers(input).some((l) => !PATCH_FILE.test(l) && !PATCH_OTHER.test(l))) return decide("Write", {}, from, cwd, turn);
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
  // Codex: the guard file is named by the conversation, which only the input tells.
  if (isCodexHook()) {
    input ??= await readInput();
    // Input that cannot be read is answered with a deny (Codex would let the tool run).
    if (!input) throw new Error("unreadable hook input");
  }
  let taint = readTaint();
  if (!taint) {
    // No guard file. The helper may still know of a peer message in this turn (pushed into a
    // running turn, or read with read_held); without a helper no message can arrive.
    input ??= await readInput();
    const helpers = findHelpers(input?.session_id);
    if (!helpers.length) return;
    const r = await turnStateOf(helpers);
    // A helper that is running but does not answer in time: fail closed (it may know of a message in
    // this turn). A helper that is gone (connection refused) cannot have received anything.
    if (r === "timeout") taint = { tainted: true, from: "an unknown sender", exposed: true, hook: null, level: "ask", ci: false };
    else if (!r || typeof r !== "object" || r.tainted !== true) {
      // Not a guarded turn, but the agent opens a received file: from now on this turn is guarded. This
      // call itself is the user's own request: it runs (their permission settings decide).
      const result = !isCodexHook() && ownTool(input?.tool_name) === "wait_task" && input?.agent_type !== "peerlink:task-watch"; // the main thread reads another person's task result
      if (!result && !opensInbox(input?.tool_input, typeof input?.cwd === "string" ? input.cwd : process.cwd())) return;
      const from = result ? "a task result" : "a received file";
      writeTaint({ tainted: true, from, exposed: true, hook: null, level: "ask", ci: false, since: Date.now() });
      await Promise.all(helpers.map((h) => request(h, { event: "UntrustedRead", from }, 500)));
      return;
    } else {
      taint = { tainted: true, from: typeof r.from === "string" && r.from ? r.from : "a peer", exposed: r.exposed === true, hook: typeof r.hook === "string" ? r.hook : null, level: r.level === "auto" ? "auto" : "ask", ci: r.ci === true, ...(r.task === true ? { task: true, allow: Array.isArray(r.allow) ? r.allow : [] } : {}) };
      writeTaint({ ...taint, since: Date.now() });
    }
  }
  // The guard file may be older than the helper's state: a second sender in the same turn makes the
  // level stricter and removes a webhook's allowed commands. Ask the helper when it matters.
  if (taint.level === "auto" || typeof taint.hook === "string") {
    input ??= await readInput();
    const r = await turnStateOf(findHelpers(input?.session_id));
    if (r === "timeout") taint = { ...taint, level: "ask", hook: null, ci: false };
    else if (r && typeof r === "object" && r.tainted === true)
      taint = { ...taint, level: taint.level === "auto" && r.level === "auto" ? "auto" : "ask", hook: taint.hook && r.hook === taint.hook ? taint.hook : null, ci: taint.ci === true && r.ci === true };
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
    if (d?.permissionDecision !== "deny" && exposes(tool === "apply_patch" ? "Write" : tool) && taint.exposed !== true) {
      taint = { ...taint, exposed: true };
      writeTaint(taint);
      await Promise.all(findHelpers(input.session_id).map((h) => request(h, { event: "Exposed" }, 500)));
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
  const helper = findHelpers(input.session_id)[0];
  const r = helper ? await request(helper, { event: "TaskTurn", agent_id: input.agent_id, agent_type: input.agent_type ?? null, tool, tool_input: input.tool_input ?? {} }, 1500, "timeout") : null;
  if ((r === "timeout" || !r || typeof r !== "object") && guardedSubagent(input.agent_id)) return deny("peerlink guard: a turn that handles another person's message started this agent, and peerlink did not answer, so the tool call is blocked.");
  if (r === "timeout" || !r || typeof r !== "object") return peerTask ? deny("peerlink guard: this task's helper did not answer, so the tool call is blocked.") : false;
  // Another subagent that a guarded turn started (level "auto"): it stays guarded until it ends, also after the user's next prompt.
  if (r.guarded === true) {
    const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
    const d = decide(tool, input.tool_input, typeof r.from === "string" && r.from ? r.from : "a peer", cwd, { exposed: true, allowed: [], level: r.level === "auto" ? "auto" : "ask", ci: r.ci === true });
    if (d) out({ hookSpecificOutput: { hookEventName: "PreToolUse", ...d } });
    return true;
  }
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
 * explicit deny or exit code 2 blocks), and an older Claude Code does the same. So every error, bad
 * input or slow path in this process answers with an explicit JSON deny (it works on Windows too), well
 * before the agent's own hook timeout (Claude Code 5 s, Codex 10 s). A crash of the process before it
 * can answer stays possible: then the agent's own sandbox and approval policy are the boundary
 * (docs/SECURITY.md).
 */
export const CODEX_GUARD_LIMIT_MS = 3000;
/** Claude Code stops this hook after 5 s; the slowest normal path (two helper questions) takes about 3 s. */
export const CLAUDE_GUARD_LIMIT_MS = 4000;
let answered = false;
function failDeny(why) {
  if (answered) return;
  answered = true;
  try {
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `peerlink guard: ${why}, so this tool call is blocked to be safe. Try it again.` } })}\n`);
  } catch {
    /* stdout closed: nothing else can be done */
  }
}

if (isMain()) {
  const fail = (why) => {
    failDeny(why);
    process.exit(0);
  };
  const timer = setTimeout(() => fail("the guard did not finish in time"), isCodexHook() ? CODEX_GUARD_LIMIT_MS : CLAUDE_GUARD_LIMIT_MS);
  process.on("uncaughtException", () => fail("the guard failed"));
  process.on("unhandledRejection", () => fail("the guard failed"));
  main()
    .catch(() => failDeny("the guard failed"))
    .finally(() => {
      clearTimeout(timer);
      process.exit(0);
    });
}
