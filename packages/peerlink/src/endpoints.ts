// Session access (contacts vs sessions). A contact is trust between two people; it gives no access to any
// session. Each project's peerlink session is an endpoint: a random id (the only thing the relay sees),
// a name the owner picks (default: the folder name), and the contacts it is shared with. Default: shared
// with nobody. The same project gets the same endpoint after a restart.
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { sessionNameFromFolder } from "@peerlink/protocol";
import { homeFile, readJson, updateJson } from "./fsutil.ts";
import { normalizeName } from "./names.ts";

export interface Endpoint {
  /** Random, opaque: "e" + 19 characters [a-z0-9]. */
  id: string;
  /** Visible name, 1-40 characters. */
  name: string;
  dir: string;
  /** Contact codes that may reach this session. */
  shares: string[];
  created_at: number;
  /** Named by the person from the terminal (`peerlink invite my-codex`, accepted here): their terminal and
   * their other sessions can send it messages by that name. */
  named?: number;
  /** The folder itself (see folderId): a moved or renamed folder keeps its session. */
  fid?: string;
  /** Contacts this session was unshared from, and when: an answer to an older message does not enter either. */
  unshared?: Record<string, number>;
  /** The agent of this session, from its key in the file (never saved): no value for Claude Code. */
  agent?: string;
}

interface EndpointsFile {
  v: 1;
  byDir: Record<string, Endpoint>;
}

const empty = (): EndpointsFile => ({ v: 1, byDir: {} });
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export function newEndpointId(): string {
  const b = randomBytes(19);
  return `e${[...b].map((x) => ALPHABET[x % 36]).join("")}`;
}

export const isEndpointId = (s: unknown): s is string => typeof s === "string" && /^e[a-z0-9]{19}$/.test(s);

/** A clean visible name: 1-40 characters, no line breaks, quotes or angle brackets. */
/** A session name: letters, digits, spaces and . _ - only (it is shown to other people's agents). */
export function cleanSessionName(s: string): string {
  return s
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N} ._-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

/** The agent of this helper when it is not Claude Code (set by peerlink's own install for Codex and OpenCode). */
function otherAgent(): string | null {
  const a = process.env.PEERLINK_AGENT?.trim().toLowerCase();
  return a && a !== "claude-code" && a !== "claude" && /^[a-z]{2,20}$/.test(a) ? a : null;
}

/**
 * The folder itself: device, file number and time of birth. It stays the same when the folder is moved or
 * renamed, and a new folder with an old name gets another one. null: this file system cannot say.
 */
function folderId(dir: string): string | null {
  try {
    const st = statSync(dir);
    return st.isDirectory() && st.ino && st.birthtimeMs ? `${st.dev}:${st.ino}:${Math.round(st.birthtimeMs)}` : null;
  } catch {
    return null;
  }
}

/** Is the folder of this session gone (deleted, or moved and not opened there yet)? */
export const folderGone = (e: Endpoint): boolean => {
  try {
    return !statSync(e.dir).isDirectory();
  } catch {
    return true;
  }
};

/**
 * The session of a project folder. Claude Code keeps the folder's own entry; another agent in the same
 * folder (Codex, OpenCode) gets its own session, so the two can link and talk to each other.
 */
export async function endpointForDir(dir: string, agent = otherAgent()): Promise<Endpoint> {
  const abs = path.resolve(dir);
  const key = agent ? `${abs}#${agent}` : abs;
  const now = await readJson<EndpointsFile>(homeFile("endpoints.json"));
  const hit = now?.byDir[key];
  const fid = folderId(abs);
  if (hit && (!fid || hit.fid === fid)) return hit;
  let out: Endpoint | null = null;
  await updateJson<EndpointsFile>("endpoints", empty, (f) => {
    const mine = f.byDir[key];
    if (mine) {
      if (fid) mine.fid = fid;
      out = mine;
      return;
    }
    // The same folder under another path: it was moved or renamed (its session moves with it), or this
    // path goes through a link (the same session, at its first path).
    const old = fid ? Object.entries(f.byDir).find(([k, e]) => e.fid === fid && k === (agent ? `${e.dir}#${agent}` : e.dir)) : undefined;
    if (old) {
      const [oldKey, e] = old;
      out = e;
      if (folderId(e.dir) === fid) return;
      delete f.byDir[oldKey];
      e.dir = abs;
      f.byDir[key] = e;
      return;
    }
    const folder = path.basename(abs);
    // The server never sees this name, so a folder with Arabic, Chinese or accented letters keeps them.
    const base = (/^[\x20-\x7e]*$/.test(folder) ? sessionNameFromFolder(folder) : cleanSessionName(folder)) || "session";
    f.byDir[key] ??= { id: newEndpointId(), name: cleanSessionName(agent ? `${base}-${agent}` : base) || "session", dir: abs, shares: [], created_at: Date.now(), ...(fid ? { fid } : {}) };
    out = f.byDir[key]!;
  });
  return out!;
}

/** Every session of this person on this computer. */
export async function allEndpoints(): Promise<Endpoint[]> {
  const f = await readJson<EndpointsFile>(homeFile("endpoints.json"));
  return Object.entries(f?.byDir ?? {}).map(([key, e]) => (key.startsWith(`${e.dir}#`) ? { ...e, agent: key.slice(e.dir.length + 1) } : e));
}

export async function endpointById(id: string): Promise<Endpoint | null> {
  const f = await readJson<EndpointsFile>(homeFile("endpoints.json"));
  return Object.values(f?.byDir ?? {}).find((e) => e.id === id) ?? null;
}

export async function updateEndpoint(id: string, fn: (e: Endpoint) => void): Promise<Endpoint | null> {
  let out: Endpoint | null = null;
  await updateJson<EndpointsFile>("endpoints", empty, (f) => {
    const e = Object.values(f.byDir).find((x) => x.id === id);
    if (e) {
      fn(e);
      out = e;
    }
  });
  return out;
}

/**
 * Give a session the name that my terminal and my other sessions call it by (one locked step, so two
 * sessions never get the same name). "taken": another session has it. A session whose folder is gone loses its name.
 */
export async function nameEndpoint(id: string, name: string): Promise<"ok" | "taken"> {
  let r: "ok" | "taken" = "ok";
  await updateJson<EndpointsFile>("endpoints", empty, (f) => {
    const n = normalizeName(name);
    const other = Object.values(f.byDir).find((e) => e.id !== id && e.named && normalizeName(e.name) === n);
    if (other && !folderGone(other)) {
      r = "taken";
      return;
    }
    if (other) delete other.named;
    const e = Object.values(f.byDir).find((x) => x.id === id);
    if (!e) return;
    e.name = name;
    e.named = Date.now();
  });
  return r;
}

/** Stop sharing every session with this contact (blocked or removed). Returns the sessions that were shared. */
export async function unshareEverywhere(code: string): Promise<Endpoint[]> {
  const had: Endpoint[] = [];
  await updateJson<EndpointsFile>("endpoints", empty, (f) => {
    for (const e of Object.values(f.byDir)) {
      if (e.shares.includes(code)) had.push(e);
      e.shares = e.shares.filter((x) => x !== code);
      e.unshared = { ...e.unshared, [code]: Date.now() };
    }
  });
  return had;
}
