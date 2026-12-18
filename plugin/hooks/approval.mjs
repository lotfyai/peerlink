// peerlink's settings file of earlier versions (~/.peerlink/approval.json), and where the messages of a turn came from.
// The file held approval levels (0.3.0-rc.12 and earlier) and what a contact's tasks could do (0.3.0-rc.18 and
// earlier). Both are gone: the file is written one time without them, and nothing reads a setting from it.
// No dependencies, no network.
//
// What a turn with another person's message may do is one fixed rule (guard.mjs) and the row of its sender (access.ts).
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { home } from "./lib.mjs";

export function emptyApproval() {
  return { v: 2 };
}

/** The settings. Nothing is in them now: what an earlier version kept there is left out. */
export function readApproval(_dir = home()) {
  return emptyApproval();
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
 * peerlink 0.3.0-rc.12 and earlier kept approval levels in this file, and 0.3.0-rc.18 and earlier what a contact's tasks
 * could do. Both are gone: the file is written again without them, one time. True when the person had chosen levels, so
 * a session can say it.
 */
export function dropOldLevels(dir = home()) {
  const read = () => {
    try {
      const f = JSON.parse(readFileSync(path.join(dir, "approval.json"), "utf8"));
      return f && typeof f === "object" && !Array.isArray(f) ? f : null;
    } catch {
      return null;
    }
  };
  const old = (f) => Boolean(f) && (f.v === 1 || f.tasks !== undefined);
  if (!old(read())) return false;
  let chosen = false;
  updateApproval(() => {
    const f = read(); // under the lock: one session says it, not each one
    const some = (x) => Boolean(x) && typeof x === "object" && Object.keys(x).length > 0;
    chosen = Boolean(f) && f.v === 1 && ((f.level !== undefined && f.level !== "ask") || some(f.contacts) || some(f.hooks) || some(f.ci?.contacts) || some(f.ci?.hooks));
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
