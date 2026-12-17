// Session access (contacts vs sessions). A contact is trust between two people; it gives no access to any
// session. Each project's peerlink session is an endpoint: a random id (the only thing the relay sees),
// a name the owner picks (default: the folder name), and the contacts it is shared with. Default: shared
// with nobody. The same project gets the same endpoint after a restart. A further window of the same agent in the same
// folder is a session of its own (Endpoint.window), as long as it is open.
import { randomBytes } from "node:crypto";
import { promises as fs, statSync } from "node:fs";
import path from "node:path";
import { sessionNameFromFolder } from "@peerlink/protocol";
import { homeFile, peerlinkHome, readJson, updateJson } from "./fsutil.ts";
import { forgetMcp } from "./mcp-store.ts";
import { normalizeName } from "./names.ts";
import { updateState } from "./store.ts";
import { sameWindow, windowOpen, type AgentWindow, type Holder } from "./window.ts";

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
  /** The window that has this session now. */
  holder?: Holder;
  /** A further window in the folder: a session of its own that ends with the window. */
  window?: true;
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

/** Is this session gone: its folder (deleted, or moved and not opened there yet), or its further window closed? */
export const folderGone = (e: Endpoint): boolean => {
  if (e.window && !windowOpen(e.holder)) return true;
  try {
    return !statSync(e.dir).isDirectory();
  } catch {
    return true;
  }
};

const holderOf = (w: AgentWindow, soft: boolean): Holder => ({ pid: w.pid, started: w.started, space: w.space, ...(soft ? { soft: true as const } : {}) });

/**
 * The session of a project folder. Claude Code keeps the folder's own entry; another agent in the same
 * folder (Codex, OpenCode) gets its own session, so the two can link and talk to each other.
 *
 * `win`: the window that asks. The first open window has the folder's session (with its name and its shares, also after
 * a restart). While it is open, each further window gets a new session of its own, shared with nobody. `soft`: one typed
 * command in a window where peerlink is not loaded: it has the folder's session until a window loads peerlink.
 */
export async function endpointForDir(dir: string, agent = otherAgent(), win: AgentWindow | null = null, soft = false): Promise<Endpoint> {
  const abs = path.resolve(dir);
  const key = agent ? `${abs}#${agent}` : abs;
  const now = await readJson<EndpointsFile>(homeFile("endpoints.json"));
  const hit = now?.byDir[key];
  const fid = folderId(abs);
  if (hit && (!fid || hit.fid === fid) && (!win || (sameWindow(hit.holder, win) && (soft || !hit.holder?.soft)))) return hit;
  let out: Endpoint | null = null;
  let ended: Endpoint[] = [];
  // One locked step: two windows that start in the same moment never get one session.
  await updateJson<EndpointsFile>("endpoints", empty, (f) => {
    const base = folderEntry(f, abs, key, agent, fid);
    out = base;
    if (!win) return;
    ended = Object.entries(f.byDir).filter(([, e]) => e.window && !windowOpen(e.holder)).map(([k, e]) => (delete f.byDir[k], e));
    const own = Object.entries(f.byDir).find(([k, e]) => e.window && k.startsWith(`${base.dir}#${agent ?? "claude"}#`) && sameWindow(e.holder, win));
    if (own) return void (out = own[1]);
    const mine = sameWindow(base.holder, win);
    if (mine || !base.holder || base.holder.soft || !windowOpen(base.holder)) {
      // Without a screen (claude -p) it works as the folder's session, but a window that opens now still gets it.
      if (win.screen && !(mine && soft)) base.holder = holderOf(win, soft);
      return;
    }
    const used = new Set(Object.values(f.byDir).map((e) => normalizeName(e.name)));
    let n = 2;
    while (used.has(normalizeName(`${base.name}-${n}`))) n++;
    const id = newEndpointId();
    out = f.byDir[`${base.dir}#${agent ?? "claude"}#${id}`] = { id, name: cleanSessionName(`${base.name.slice(0, 36)}-${n}`), dir: base.dir, shares: [], created_at: Date.now(), holder: holderOf(win, soft), window: true };
  });
  if (ended.length) await forgetSessions(ended);
  return out!;
}

/** The folder's own entry, made when there is none. */
function folderEntry(f: EndpointsFile, abs: string, key: string, agent: string | null, fid: string | null): Endpoint {
  const mine = f.byDir[key];
  if (mine) {
    if (fid) mine.fid = fid;
    return mine;
  }
  // The same folder under another path: it was moved or renamed (its session moves with it), or this
  // path goes through a link (the same session, at its first path).
  const old = fid ? Object.entries(f.byDir).find(([k, e]) => e.fid === fid && k === (agent ? `${e.dir}#${agent}` : e.dir)) : undefined;
  if (old) {
    const [oldKey, e] = old;
    if (folderId(e.dir) === fid) return e;
    // Its further windows move too.
    const part = `#${agent ?? "claude"}#`;
    for (const [k, x] of Object.entries(f.byDir))
      if (x.window && k.startsWith(`${e.dir}${part}`)) {
        delete f.byDir[k];
        x.dir = abs;
        f.byDir[`${abs}${part}${x.id}`] = x;
      }
    delete f.byDir[oldKey];
    e.dir = abs;
    return (f.byDir[key] = e);
  }
  const folder = path.basename(abs);
  // The server never sees this name, so a folder with Arabic, Chinese or accented letters keeps them.
  const base = (/^[\x20-\x7e]*$/.test(folder) ? sessionNameFromFolder(folder) : cleanSessionName(folder)) || "session";
  return (f.byDir[key] = { id: newEndpointId(), name: cleanSessionName(agent ? `${base}-${agent}` : base) || "session", dir: abs, shares: [], created_at: Date.now(), ...(fid ? { fid } : {}) });
}

/**
 * This window closes (not a reload): a further window's session ends, and its contacts hear that it is not shared any
 * more. The folder's own session stays, free for the next window.
 */
export async function endWindow(id: string, win: AgentWindow | null): Promise<void> {
  if (!win) return;
  let ended: Endpoint | null = null;
  await updateJson<EndpointsFile>("endpoints", empty, (f) => {
    // (claude -p works in the folder's session without having it.)
    const hit = Object.entries(f.byDir).find(([, e]) => e.id === id && sameWindow(e.holder, win));
    if (hit?.[1].window) {
      ended = hit[1];
      delete f.byDir[hit[0]];
    } else if (hit) delete hit[1].holder;
  });
  if (ended) await forgetSessions([ended]);
}

/** Sessions that ended for good: nothing of them stays, and the people who could reach them are told (control_out). */
async function forgetSessions(list: Endpoint[]): Promise<void> {
  const ids = new Set(list.map((e) => e.id));
  await updateState((s) => {
    s.control_out = [...(s.control_out ?? []), ...list.flatMap((e) => e.shares.map((code) => ({ code, op: "unshare" as const, endpoint: e.id, at: Date.now() })))].slice(-200);
    s.shares_ended = [...(s.shares_ended ?? []), ...list.filter((e) => e.shares.length).map((e) => e.id)].slice(-200);
    if (s.links) s.links = s.links.filter((l) => !ids.has(l.from) && !ids.has(l.to));
    if (s.held) s.held = s.held.filter((h) => !h.session || !ids.has(h.session));
    if (s.shown) s.shown = s.shown.filter((h) => !h.session || !ids.has(h.session));
    for (const id of ids) delete s.sessions[id];
  });
  await forgetMcp(ids);
  for (const id of ids) await fs.rm(path.join(peerlinkHome(), "run", `queue-${id}.jsonl`), { force: true }).catch(() => {});
}

/** Every session of this person on this computer. */
export async function allEndpoints(): Promise<Endpoint[]> {
  const f = await readJson<EndpointsFile>(homeFile("endpoints.json"));
  return Object.entries(f?.byDir ?? {}).map(([key, e]) => {
    const agent = key.startsWith(`${e.dir}#`) ? key.slice(e.dir.length + 1).split("#")[0]! : "claude";
    return agent === "claude" ? e : { ...e, agent };
  });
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
