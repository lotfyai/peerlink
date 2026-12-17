// Approval levels for turns that handle a peer or webhook message. No dependencies, no network.
//
//   ask      (default) every outgoing message waits for the user's yes in a new prompt, and every
//            shell command except a short read-nothing list is blocked until the user asks for it;
//   trusted  no questions for contacts whose safety number is verified (invite link or compared);
//            webhook turns and unverified contacts work as "ask";
//   auto     no questions at all, for peers and webhooks.
//
// Overrides per contact (code) and per hook (name). A turn with several sources uses the strictest.
// Always on, in every level: secret files are never read in such a turn and never sent; messages
// from codes that are not contacts never reach the session; webhook bodies are marked untrusted.
// This is a peerlink setting, stored in ~/.peerlink/approval.json; it is not Claude Code's
// permission mode.
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { home } from "./lib.mjs";

export const LEVELS = ["ask", "trusted", "auto"];
const RANK = { ask: 0, trusted: 1, auto: 2 };
const isLevel = (x) => typeof x === "string" && LEVELS.includes(x);

/** One-line explanations, shown by setup and by the tool. */
export const LEVEL_HELP = {
  ask: "ask: every reply waits for your yes, and commands are blocked until you ask for them (default).",
  trusted: "trusted: no questions for contacts whose safety number is verified; webhooks and unverified contacts work as ask.",
  auto: "auto: no questions at all, for peers and webhooks (secret files stay blocked).",
};

export function emptyApproval() {
  // ci: contacts and hooks whose turns may change CI files in level "auto" (blocked by default).
  // tasks: per contact code, whether that contact may send tasks (off by default), and the exact shell
  // commands its tasks may run in level "ask" (like a webhook's allowed_commands).
  return { v: 1, level: "ask", contacts: {}, hooks: {}, ci: { contacts: {}, hooks: {} }, tasks: { contacts: {} } };
}

const CODE_RE = /^pl-[0-9A-Z]{4}-[0-9A-Z]{4}$/;

/** At most this many allowed commands per contact, each at most this many characters. */
export const TASK_COMMANDS_MAX = 50;
export const TASK_COMMAND_CHARS = 300;

/**
 * One allowed command for a contact's tasks, trimmed, or null when it is not allowed: empty, longer
 * than 300 characters, a line break or another control character, a wildcard (* ? [ ] { }) or a
 * variable ($ or a backquote). The owner writes each one exactly as it runs, as for a webhook.
 */
export function cleanTaskCommand(raw) {
  if (typeof raw !== "string") return null;
  const c = raw.trim();
  if (!c || c.length > TASK_COMMAND_CHARS) return null;
  if (/[\u0000-\u001f\u007f\u0085\u2028\u2029*?[\]{}$`]/.test(c)) return null;
  return c;
}

/** One contact's task settings from the file, checked: { on, allow } or null when it is not valid. */
function cleanTaskEntry(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const allow = [];
  for (const raw of Array.isArray(v.allow) ? v.allow : []) {
    const c = cleanTaskCommand(raw);
    if (c && !allow.includes(c) && allow.length < TASK_COMMANDS_MAX) allow.push(c);
  }
  return { on: v.on === true, allow };
}

/** The settings, or the defaults ("ask") when the file is missing or broken. */
export function readApproval(dir = home()) {
  try {
    const f = JSON.parse(readFileSync(path.join(dir, "approval.json"), "utf8"));
    const out = emptyApproval();
    if (isLevel(f?.level)) out.level = f.level;
    for (const [k, v] of Object.entries(f?.contacts ?? {})) if (CODE_RE.test(k) && isLevel(v)) out.contacts[k] = v;
    for (const [k, v] of Object.entries(f?.hooks ?? {})) if (/^[a-z0-9][a-z0-9_-]{0,39}$/.test(k) && isLevel(v)) out.hooks[k] = v;
    for (const [k, v] of Object.entries(f?.ci?.contacts ?? {})) if (CODE_RE.test(k) && v === true) out.ci.contacts[k] = true;
    for (const [k, v] of Object.entries(f?.ci?.hooks ?? {})) if (/^[a-z0-9][a-z0-9_-]{0,39}$/.test(k) && v === true) out.ci.hooks[k] = true;
    const tasks = f?.tasks?.contacts;
    if (tasks && typeof tasks === "object" && !Array.isArray(tasks)) {
      for (const [k, v] of Object.entries(tasks)) {
        const e = CODE_RE.test(k) ? cleanTaskEntry(v) : null;
        if (e) out.tasks.contacts[k] = e;
      }
    }
    return out;
  } catch {
    return emptyApproval();
  }
}

export function writeApproval(a, dir = home()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = path.join(dir, "approval.json");
  const tmp = `${f}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(a, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, f);
}

/**
 * Change the settings: read, change, write, one program at a time (a lock file), so two changes at the same
 * moment (the terminal and a session) never lose one, for example a stricter level. A lock older than
 * 5 seconds is left over from a crash. Without the lock after 2 seconds, the change is written anyway.
 */
export function updateApproval(change, dir = home()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, "approval.json.lock");
  let held = false;
  for (const end = Date.now() + 2000; !held && Date.now() < end; ) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      held = true;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > 5000) unlinkSync(lock);
      } catch {
        /* gone already */
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    const a = readApproval(dir);
    change(a);
    writeApproval(a, dir);
    return a;
  } finally {
    if (held) {
      try {
        unlinkSync(lock);
      } catch {
        /* gone */
      }
    }
  }
}

/** Saved contacts (public data only), for the "verified" check. */
export function readContactList(dir = home()) {
  try {
    const f = JSON.parse(readFileSync(path.join(dir, "contacts.json"), "utf8"));
    return Array.isArray(f?.contacts) ? f.contacts : [];
  } catch {
    return [];
  }
}

/** A chat app that the owner let into one session with "peerlink mcp" (mcp.ts), as the sender of a message. */
export const CHAT_CODE = /^mcp:[A-Za-z0-9_-]{16,64}$/;

/** Its level is the one of that session's MCP: "work" is "auto", every other one "ask". The general level never counts for it. */
function chatLevel(code, dir = home()) {
  try {
    const doors = JSON.parse(readFileSync(path.join(dir, "mcp.json"), "utf8"))?.doors ?? {};
    return Object.values(doors).some((d) => d?.level === "work" && d.apps && Object.hasOwn(d.apps, code.slice(4))) ? "auto" : "ask";
  } catch {
    return "ask";
  }
}

const verified = (c) => Boolean(c) && !c.blocked && (c.verified === "invite" || c.verified === "compared") && !c.key_mismatch && !c.key_confirm;

/** The level that applies to one source: "ask" or "auto". */
export function sourceLevel(src, approval, contacts) {
  if (src?.kind === "peer" && typeof src.code === "string") {
    if (CHAT_CODE.test(src.code)) return chatLevel(src.code);
    const c = contacts.find((x) => x.code === src.code);
    // Not a contact, blocked, or their keys changed and nobody compared them yet: always "ask".
    if (!c || c.blocked || c.key_mismatch || c.key_confirm) return "ask";
    const lvl = approval.contacts[src.code] ?? approval.level;
    // Saved by code only: nobody checked that the keys are this person's. Always "ask", also when the level is "auto".
    return (lvl === "trusted" || lvl === "auto") && verified(c) ? "auto" : "ask";
  }
  if (src?.kind === "hook" && typeof src.name === "string") {
    const lvl = approval.hooks[src.name] ?? approval.level;
    return lvl === "auto" ? "auto" : "ask"; // "trusted" does not cover webhooks
  }
  return "ask";
}

/** The level of a turn: "auto" only when every source of the turn is "auto". No known source: "ask". */
export function turnLevel(sources, approval = readApproval(), contacts = readContactList()) {
  if (!Array.isArray(sources) || sources.length === 0) return "ask";
  return sources.every((s) => sourceLevel(s, approval, contacts) === "auto") ? "auto" : "ask";
}

/** In level "auto", may this turn change CI files? Only when every sender of the turn is allowed. */
export function turnCiAllowed(sources, approval = readApproval()) {
  if (!Array.isArray(sources) || sources.length === 0) return false;
  return sources.every((s) => (s?.kind === "peer" ? approval.ci.contacts[s.code] === true : s?.kind === "hook" ? approval.ci.hooks[s.name] === true : false));
}

/**
 * Is the level the user configured for these senders literally "auto"? ("trusted" is not, even for a
 * verified contact.) Used for the question about code and long text, which only "auto" drops.
 */
export function configuredAuto(sources, approval = readApproval()) {
  if (!Array.isArray(sources) || sources.length === 0) return false;
  return sources.every((s) =>
    s?.kind === "peer" && CHAT_CODE.test(s.code) ? chatLevel(s.code) === "auto" : s?.kind === "peer" ? (approval.contacts[s.code] ?? approval.level) === "auto" : s?.kind === "hook" ? (approval.hooks[s.name] ?? approval.level) === "auto" : false,
  );
}

/** May this contact send tasks? Only when its owner typed "tasks on <name>" (off by default). */
export function tasksOn(code, approval = readApproval()) {
  return typeof code === "string" && approval?.tasks?.contacts?.[code]?.on === true;
}

/**
 * The exact shell commands that this contact's tasks may run in level "ask" ("allow <name> to run:
 * <command>"), only while tasks are on for that contact; otherwise none. A message can never add one.
 */
export function taskCommands(code, approval = readApproval()) {
  if (!tasksOn(code, approval)) return [];
  return [...(approval.tasks.contacts[code].allow ?? [])];
}

/** Is `next` less strict than `cur`? (Lowering a level needs the user's yes.) */
export function looser(next, cur) {
  return RANK[next] > RANK[cur];
}

/** The sources of a turn from peerlink <channel> tags (attributes from_code, hook_name, kind). */
export function sourcesOfTags(tags) {
  const out = [];
  for (const t of tags ?? []) {
    const kinds = t.kinds ?? (t.kind ? [t.kind] : []);
    if (kinds.length === 1 && kinds[0] === "system") continue;
    if (kinds.length === 1 && kinds[0] === "hook" && t.hook_name) out.push({ kind: "hook", name: t.hook_name });
    else if (kinds.length === 1 && kinds[0] === "peer" && t.from_code) out.push({ kind: "peer", code: t.from_code });
    else out.push({ kind: "unknown" });
  }
  return out;
}
