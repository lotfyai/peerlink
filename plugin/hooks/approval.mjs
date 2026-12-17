// What the owner allowed for other people's work: which contacts may send tasks, and the exact commands that
// their tasks may run (~/.peerlink/approval.json). Also: where the messages of a turn came from.
// No dependencies, no network.
//
// There are no levels: what a turn with another person's message may do is one fixed rule (guard.mjs).
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { home } from "./lib.mjs";

export function emptyApproval() {
  // Per contact code: may that contact send tasks (off by default), and the exact shell commands its
  // tasks may run (like a webhook's allowed_commands).
  return { v: 2, tasks: { contacts: {} } };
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

/** The settings, or none when the file is missing or broken. */
export function readApproval(dir = home()) {
  try {
    const f = JSON.parse(readFileSync(path.join(dir, "approval.json"), "utf8"));
    const out = emptyApproval();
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
 * moment (the terminal and a session) never lose one. A lock older than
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

/**
 * peerlink 0.3.0-rc.12 and earlier kept approval levels in this file. They are gone: the file is written again without them,
 * one time. True when the person had chosen some, so a session can say it.
 */
export function dropOldLevels(dir = home()) {
  const old = () => {
    try {
      const f = JSON.parse(readFileSync(path.join(dir, "approval.json"), "utf8"));
      return f && typeof f === "object" && f.v === 1 ? f : null;
    } catch {
      return null;
    }
  };
  if (!old()) return false;
  let chosen = false;
  updateApproval(() => {
    const f = old(); // under the lock: one session says it, not each one
    const some = (x) => Boolean(x) && typeof x === "object" && Object.keys(x).length > 0;
    chosen = Boolean(f) && ((f.level !== undefined && f.level !== "ask") || some(f.contacts) || some(f.hooks) || some(f.ci?.contacts) || some(f.ci?.hooks));
  }, dir);
  return chosen;
}

/** Saved contacts (public data only). */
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

/** May this contact send tasks? Only when its owner typed "tasks on <name>" (off by default). */
export function tasksOn(code, approval = readApproval()) {
  return typeof code === "string" && approval?.tasks?.contacts?.[code]?.on === true;
}

/**
 * The exact shell commands that this contact's tasks may run ("allow <name> to run:
 * <command>"), only while tasks are on for that contact; otherwise none. A message can never add one.
 */
export function taskCommands(code, approval = readApproval()) {
  if (!tasksOn(code, approval)) return [];
  return [...(approval.tasks.contacts[code].allow ?? [])];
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
