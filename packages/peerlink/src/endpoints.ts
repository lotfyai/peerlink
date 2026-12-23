// Session access (contacts vs sessions). A contact is trust between two people; it gives no access to any
// session. A peerlink session is an endpoint: a random id (the only thing the relay sees), a name the owner picks
// (default: the folder name), and the contacts it is shared with. Default: shared with nobody.
// An endpoint belongs to one conversation of the coding agent (Endpoint.convs), not to the folder: a new conversation
// gets a new endpoint, and only the same conversation, opened again, gets its endpoint back with its shares
// (openConversation). The conversation that was opened last in a folder has the folder's name and the folder's key in
// the file; an earlier one is kept "parked" (nobody reaches it) until it is opened again. Two windows that are open at
// the same time are two sessions.
import { randomBytes } from "node:crypto";
import { promises as fs, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { sessionNameFromFolder } from "@peerlink/protocol";
import { homeFile, peerlinkHome, readJson, updateJson } from "./fsutil.ts";
import type { Grant } from "./access.ts";
import { normalizeName } from "./names.ts";
import { loadState, updateState } from "./store.ts";
import { sameWindow, windowOpen, type AgentWindow, type Holder } from "./window.ts";

export interface Endpoint {
  /** Random, opaque: "e" + 19 characters [a-z0-9]. */
  id: string;
  /** Visible name, 1-40 characters. */
  name: string;
  dir: string;
  /** Contact codes that may reach this session. */
  shares: string[];
  /**
   * The chat apps (ids of chat.json) that may reach this session: they stand beside the people (chat-share.ts). The row of
   * each is in `rows`, under the code that a chat app has as a sender ("mcp:<app id>").
   */
  chats?: string[];
  /**
   * The strong row of a code in `shares`, or of a chat app in `chats` (access.ts). No entry, or a value that this version
   * does not know: "Ask first". So an older file, a lost field and every share from before ask first. A strong row ends
   * when the session ends.
   */
  rows?: Record<string, Grant>;
  created_at: number;
  /** Named by the person from the terminal (`peerlink invite my-codex`, accepted here): their terminal and
   * their other sessions can send it messages by that name. */
  named?: number;
  /** The folder itself (see folderId): a moved or renamed folder keeps its session. */
  fid?: string;
  /** The person chose this name (rename): the conversation's title never takes its place. */
  renamed?: number;
  /** Contacts this session was unshared from, and when: an answer to an older message does not enter either. */
  unshared?: Record<string, number>;
  /** The agent of this session, from its key in the file (never saved): no value for Claude Code. */
  agent?: string;
  /** The window that has this session now. */
  holder?: Holder;
  /** Not the folder's own entry: a further window, or a parked conversation. */
  window?: true;
  /** The agent's ids of this conversation, the newest first (/clear gives a new id in the same window). */
  convs?: string[];
  /** A conversation that is not open now, while another one has the folder's name: nobody reaches it. */
  parked?: number;
  /** The agent did not say yet which conversation this window has: shared with nobody until then. */
  pending?: true;
  /**
   * "peerlink share" in a window where peerlink was not loaded, and peerlink told the person to start the agent again:
   * the next start in this folder takes this session over, one time, until then, for these people only.
   */
  carry?: { until: number; codes: string[] };
  /** For the person, at the next start line only (startNews). */
  news?: StartNews;
  /** Who the person wrote to last from this conversation (`conv`: which one): a typed message with no name goes there. */
  /** `reply`: the person answered that one last (a reply): a text with no name answers them again. */
  last_to?: { to: string; conv: string | null; reply?: boolean; at?: number };
  /** For each contact (by code): the session of theirs that this conversation sent to last (a message, a file, a picture). */
  sent_to?: Record<string, { endpoint: string; conv: string | null; at: number }>;
}

/** What the start of a session must say once. */
export interface StartNews {
  /** New conversation: the last one in this folder was shared with these people. */
  before?: string[];
  /** New conversation: the chat apps that the last one was shared with (their ids), and its webhooks: they do not reach this one. */
  chats?: string[];
  hooks?: string[];
  /** Opened again, but another open session has its old name. */
  was?: string;
  /** Shared in the moment before the start (see Endpoint.carry). */
  carried?: true;
  /** A strong row ended with the last end of this session: these people are asked-first senders again (their codes). */
  ended?: string[];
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
export function otherAgent(): string | null {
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

/** Is this session gone: its folder (deleted, or moved and not opened there yet), its further window closed, or its conversation parked? */
export const folderGone = (e: Endpoint): boolean => {
  if (e.window && !windowOpen(e.holder)) return true;
  try {
    return !statSync(e.dir).isDirectory();
  } catch {
    return true;
  }
};

const holderOf = (w: AgentWindow, soft: boolean): Holder => ({ pid: w.pid, started: w.started, space: w.space, ...(soft ? { soft: true as const } : {}) });

/** The folder's own entry, made when there is none: the terminal's address. (A session: openConversation.) */
export async function endpointForDir(dir: string, agent = otherAgent()): Promise<Endpoint> {
  const abs = path.resolve(dir);
  const key = agent ? `${abs}#${agent}` : abs;
  const fid = folderId(abs);
  const hit = (await readJson<EndpointsFile>(homeFile("endpoints.json")))?.byDir[key];
  if (hit && (!fid || hit.fid === fid)) return hit;
  let out: Endpoint | null = null;
  await updateJson<EndpointsFile>("endpoints", empty, (f) => void (out = folderEntry(f, abs, key, agent, fid)));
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

const CONV = /^[A-Za-z0-9_-]{1,100}$/;
export const isConversationId = (x: unknown): x is string => typeof x === "string" && CONV.test(x);
/** A conversation that nobody opened again: its session is forgotten after this time. Answers wait 7 days at the server. */
const PARKED_MS = 90 * 24 * 3_600_000;
const ANSWERS_MS = 7 * 24 * 3_600_000;
const CARRY_MS = 15 * 60_000;

/** What this computer knows about sessions besides endpoints.json: which ones have a past that another conversation must not get. */
interface Past {
  /** Sessions that wrote to a person, or have something from one. */
  used: Set<string>;
  /** Sessions that are shared with a chat app, or that one gets at its sign-in. */
  doors: Set<string>;
  /** The chat apps that get a session at their sign-in: session id -> their ids. */
  waits: Map<string, string[]>;
  hooks: Map<string, string[]>;
  me: string | null;
}
async function readPast(): Promise<Past> {
  const st = await loadState();
  const me = (await readJson<{ code?: string }>(homeFile("identity.json")))?.code ?? null;
  const used = new Set<string>();
  for (const o of st.outgoing ?? []) if (o.from && o.relay !== "local") used.add(o.from);
  for (const h of [...(st.held ?? []), ...(st.shown ?? [])]) if (h.session && h.key !== me) used.add(h.session);
  for (const f of st.files_in ?? []) used.add(f.session);
  const hooks = new Map<string, string[]>();
  for (const [name, h] of Object.entries((await readJson<{ hooks?: Record<string, { session?: string }> }>(homeFile("hooks.json")))?.hooks ?? {})) if (h?.session) hooks.set(h.session, [...(hooks.get(h.session) ?? []), name]);
  // The chat apps that get a session at their sign-in (chat-wait.ts): it is a door too, so its conversation keeps it.
  const waits = new Map<string, string[]>();
  for (const a of st.chat_waits ?? []) if (a.until > Date.now()) for (const id of a.sessions) waits.set(id, [...(waits.get(id) ?? []), a.id]);
  return { waits, used, doors: new Set([...Object.values((await readJson<EndpointsFile>(homeFile("endpoints.json")))?.byDir ?? {}).filter((e) => e?.chats?.length).map((e) => e.id), ...waits.keys()]), hooks, me };
}

export interface OpenAs {
  /** One typed command in a window where peerlink is not loaded. */
  soft?: boolean;
  /** The session that this window has now: it goes on to another conversation (a /resume in the window). */
  leave?: string;
  /** No id will come: treat it as a new conversation now. */
  fresh?: boolean;
}

/**
 * The session of a conversation that opens in a folder (a helper starts, or the window goes to another conversation).
 * `conv`: the agent's id of the conversation, or null when it did not say it yet. Closed until proved: only an id that
 * this file knows gives a session with shares back. Everything else is a new session, shared with nobody; it takes the
 * folder's name when no other open window has it, and the conversation that had it before is parked.
 */
export async function openConversation(dir: string, agent: string | null, win: AgentWindow | null, conv: string | null, as: OpenAs = {}): Promise<Endpoint> {
  const abs = path.resolve(dir);
  const key = agent ? `${abs}#${agent}` : abs;
  const fid = folderId(abs);
  const past = await readPast();
  let out!: Endpoint;
  const parked: Endpoint[] = [];
  const ended: Endpoint[] = [];
  const back: Endpoint[] = [];
  const moves: Array<[from: string, to: string]> = [];
  const dropped: Array<{ id: string; code: string }> = [];
  // A chat app is a sender with a name like "claude chat": a new session in a folder with that name gets a number.
  // (Also of one that did not sign in yet: its link was sent with that name.)
  const st = await loadState();
  const chatNames = [...(st.chat_apps ?? []), ...(st.chat_waits ?? []).filter((a) => a.until > Date.now())].map((a) => normalizeName(a.name));
  await updateJson<EndpointsFile>("endpoints", empty, (f) => {
    let base = folderEntry(f, abs, key, agent, fid);
    const baseKey = Object.keys(f.byDir).find((k) => f.byDir[k] === base)!;
    const part = `${base.dir}#${agent ?? "claude"}#`;
    const others = (): Array<[string, Endpoint]> => Object.entries(f.byDir).filter(([k, e]) => e.window && k.startsWith(part));
    const mine = (e: Endpoint): boolean => win !== null && sameWindow(e.holder, win);
    const open = (e: Endpoint): boolean => e.holder !== undefined && !e.holder.soft && !mine(e) && windowOpen(e.holder);
    const knows = (e: Endpoint): boolean => conv !== null && (e.convs ?? []).includes(conv);
    // (A conversation that no session of this computer knows: a new one. The agent's own word "new" counts too.)
    const newConversation = as.fresh === true || (conv !== null && !Object.values(f.byDir).some(knows));
    const hasPast = (e: Endpoint): boolean => e.shares.length > 0 || Object.keys(e.unshared ?? {}).length > 0 || past.used.has(e.id) || past.doors.has(e.id) || past.hooks.has(e.id);
    const take = (e: Endpoint): void => {
      if (win) e.holder = holderOf(win, as.soft === true);
      delete e.pending;
      if (conv) e.convs = [conv, ...(e.convs ?? []).filter((x) => x !== conv)].slice(0, 20);
      out = e;
    };
    const freeName = (name: string, self?: Endpoint): string => {
      const used = new Set([...chatNames, ...Object.values(f.byDir).filter((e) => e !== self && !e.parked).map((e) => normalizeName(e.name))]);
      if (!used.has(normalizeName(name))) return name;
      const stem = name.replace(/-\d{1,2}$/, "").slice(0, 36);
      let n = 2;
      while (used.has(normalizeName(`${stem}-${n}`))) n++;
      return cleanSessionName(`${stem}-${n}`);
    };
    // (A chat app took this name before the folder had a session: the session is the later one, so it gets the number.)
    if (chatNames.includes(normalizeName(base.name))) base.name = freeName(base.name, base);
    /** This entry is nobody's now: kept for its conversation, or forgotten when nothing would be lost. */
    const retire = (k: string, e: Endpoint): void => {
      delete f.byDir[k];
      for (const x of ["holder", "pending", "carry", "news", "named", "fid"] as const) delete e[x];
      // The owner's rule (2026-12-18): a session with a conversation (a "topic session") keeps its shares and their rows
      // as they are while it is parked; opened again (resumed), it has them all. A new, empty conversation is another
      // session, shared with nobody.
      if (!(e.convs?.length || past.doors.has(e.id) || past.hooks.has(e.id)) || !hasPast(e)) return void ended.push(e);
      e.window = true;
      e.parked = Date.now();
      f.byDir[`${part}${e.id}`] = e;
      parked.push(e);
    };
    const add = (name: string, more: Partial<Endpoint>): Endpoint => {
      const id = newEndpointId();
      return (f.byDir[`${part}${id}`] = { id, name, dir: base.dir, shares: [], created_at: Date.now(), window: true, ...more });
    };
    /** `e` gets the folder's place (its name on this computer, my own waiting messages), and who had it is retired. */
    const toFolder = (e: Endpoint): void => {
      const old = base;
      const { named, fid: oldFid } = old;
      for (const [k, x] of Object.entries(f.byDir)) if (x === e) delete f.byDir[k];
      delete e.window;
      delete e.parked;
      const name = old.name;
      retire(baseKey, old);
      moves.push([old.id, e.id]);
      f.byDir[baseKey] = base = e;
      if (oldFid ?? fid) e.fid = oldFid ?? fid!;
      if (named) (e.named = named), (e.name = name);
    };
    const news = (from: Endpoint): StartNews | undefined => {
      const n: StartNews = { ...(from.shares.length ? { before: [...from.shares] } : {}), ...(from.chats?.length || past.waits.has(from.id) ? { chats: [...(from.chats ?? []), ...(past.waits.get(from.id) ?? [])] } : {}), ...(past.hooks.has(from.id) ? { hooks: past.hooks.get(from.id)! } : {}) };
      return Object.keys(n).length ? n : undefined;
    };

    // Windows that closed without a goodbye, and parked conversations that are too old.
    for (const [k, e] of others()) {
      if (e.parked ? Date.now() - e.parked > (e.shares.length || past.doors.has(e.id) || past.hooks.has(e.id) ? PARKED_MS : ANSWERS_MS) : !mine(e) && !open(e) && !e.holder?.soft) {
        if (e.parked) delete f.byDir[k], ended.push(e);
        else if (!knows(e)) retire(k, e);
      }
    }

    let own = [base, ...others().map(([, e]) => e)].find((e) => (as.leave ? e.id === as.leave : mine(e)));
    let hit = conv ? [base, ...others().map(([, e]) => e)].find(knows) : undefined;
    // The window has another conversation now: what it had stays with the old one. (Claude Code gives a helper the id of
    // the conversation that is open when the helper starts, so another id is another conversation also after a reload.)
    // A session that had no id yet takes this one, when no other session knows it.
    if (own && !own.pending && (conv === null ? as.leave !== undefined : hit !== own && (hit !== undefined || own.convs?.length))) {
      delete own.holder;
      if (own !== base) retire(`${part}${own.id}`, own);
      own = undefined;
    }
    // The same conversation in two windows: the first one has the session.
    const twice = hit !== undefined && open(hit);
    if (twice) hit = undefined;

    // A reload in this window: it keeps what it has.
    if (own && !own.pending) {
      if (conv && !own.convs?.length) own.convs = [conv];
      if (own.holder?.soft && win) own.holder = holderOf(win, as.soft === true);
      return void (out = own);
    }
    const unpend = (): void => {
      if (own) for (const [k, x] of Object.entries(f.byDir)) if (x === own) delete f.byDir[k];
      if (own) ended.push(own);
      own = undefined;
    };
    if (hit) {
      unpend();
      const was = hit.name;
      const wasParked = hit.parked !== undefined;
      if (hit !== base) {
        if (!open(base)) toFolder(hit);
        else delete hit.parked;
        hit.name = freeName(hit.name, hit);
        if (normalizeName(hit.name) !== normalizeName(was)) hit.news = { ...hit.news, was };
      }
      if (wasParked) back.push(hit);
      return take(hit);
    }
    const carry = base.carry;
    // (One more typed command, of an agent that does not say which conversation it is.)
    if (as.soft && conv === null && carry && Date.now() < carry.until && !open(base)) return take(base);
    // (Only for an agent that names no conversation: a new conversation that it names is an empty session, shared with
    // nobody, by the owner's rule. To keep a topic's access after an update: /reload-plugins, or open that conversation again.)
    if (!own && !as.soft && !as.fresh && !twice && conv === null && carry && Date.now() < carry.until && !open(base)) {
      delete base.carry;
      for (const code of base.shares.filter((c) => !carry.codes.includes(c))) dropped.push({ id: base.id, code });
      base.shares = base.shares.filter((c) => carry.codes.includes(c));
      // A strong row goes with its share to the next start (the owner's rule: "It's me" and "Always allow" hold until he
      // takes them away; an update that asks him to start the agent again is no reason to lose them).
      if (base.rows) for (const c of Object.keys(base.rows)) if (!base.shares.includes(c) && !(c.startsWith("mcp:") && (base.chats ?? []).includes(c.slice(4)))) delete base.rows[c];
      if (base.rows && !Object.keys(base.rows).length) delete base.rows;
      if (base.shares.length) base.news = { carried: true };
      return take(base);
    }
    // claude -p: a session for this one run. A conversation that a person has in this folder keeps its place.
    if (!own && win && !win.screen) return take(add(freeName(base.name), {}));
    if (!own && !open(base) && !hasPast(base) && !twice) {
      delete base.convs;
      // (The folder's session with its shares: its strong rows stay with them, as the owner chose them.)
      return take(base);
    }
    if (conv === null && !as.fresh && !as.soft) {
      // It can still be the conversation that has the shares: the folder's entry stays as it is, and this window waits beside it.
      own = own ?? add(open(base) ? freeName(base.name) : base.name, { pending: true });
      if (win) own.holder = holderOf(win, false);
      return void (out = own);
    }
    if (open(base)) {
      const e = own ?? add(freeName(base.name), {});
      e.name = freeName(e.name, e);
      return twice ? ((e.holder = win ? holderOf(win, false) : undefined), delete e.pending, void (out = e)) : take(e);
    }
    const e = own ?? add(base.name, {});
    const n = news(base);
    const name = base.name;
    toFolder(e);
    e.name = name;
    if (n) e.news = n;
    take(e);
  });
  for (const [from, to] of moves) await moveOwn(from, to, past.me);
  if (ended.length) await forgetSessions(ended);
  const tell = (list: Endpoint[], op: "share" | "unshare") => list.flatMap((e) => e.shares.map((code) => ({ code, op, endpoint: e.id, at: Date.now() })));
  // (A session that is shared with a chat app too: the server hears its list again, so the chat app's list follows.)
  const shared = (e: Endpoint): boolean => e.shares.length > 0 || (e.chats?.length ?? 0) > 0;
  if (parked.some(shared) || back.some(shared) || dropped.length)
    await updateState((s) => {
      const ids = new Set([...parked, ...back].map((e) => e.id));
      s.control_out = [
        ...(s.control_out ?? []).filter((x) => !(x.endpoint && ids.has(x.endpoint) && x.op !== "access_answer")),
        ...tell(parked, "unshare"),
        ...tell(back, "share"),
        ...dropped.map((d) => ({ code: d.code, op: "unshare" as const, endpoint: d.id, at: Date.now() })),
      ].slice(-200);
      const open = new Set(back.map((e) => e.id));
      s.shares_ended = [...(s.shares_ended ?? []).filter((id) => !open.has(id)), ...parked.filter(shared).map((e) => e.id)].slice(-200);
    });
  return out;
}

/** The agent's id of this conversation changed in the same window (/clear, compact): the session stays. */
export async function sameConversation(id: string, conv: string): Promise<void> {
  if ((await endpointById(id))?.convs?.[0] === conv) return;
  await updateEndpoint(id, (e) => void (e.convs = [conv, ...(e.convs ?? []).filter((x) => x !== conv)].slice(0, 20)));
}

/**
 * This session ends, or a helper starts for it again: its strong rows end (access.ts). Its senders stay, and are asked
 * first. Returns their codes; the next start says it once.
 */
export async function endRows(id: string, keep: ReadonlySet<string> = new Set()): Promise<string[]> {
  let ended: string[] = [];
  if (!Object.keys((await endpointById(id))?.rows ?? {}).length) return ended;
  await updateEndpoint(id, (e) => {
    // (A chat app of this session is a sender too: its code is "mcp:<app id>". `keep`: rows that do not end here: WAKE hands
    // them over, or a helper of the same window took them over.)
    ended = Object.keys(e.rows ?? {}).filter((c) => (e.shares.includes(c) || (c.startsWith("mcp:") && (e.chats ?? []).includes(c.slice(4)))) && !keep.has(c));
    const left = Object.fromEntries(Object.entries(e.rows ?? {}).filter(([c]) => keep.has(c)));
    if (Object.keys(left).length) e.rows = left;
    else delete e.rows;
    if (ended.length) e.news = { ...e.news, ended: [...new Set([...(e.news?.ended ?? []), ...ended])] };
  });
  return ended;
}

/**
 * A helper that starts in this session takes its strong rows over (Grant.by): the session is one conversation, so this is
 * the same conversation (an update, /reload-plugins, a crash, the window opened again). A strong row holds until the
 * person takes it away or starts a new conversation here (openConversation ends it then). Returns the codes.
 */
export async function takeRows(id: string, helper = process.pid): Promise<Set<string>> {
  const kept = new Set<string>();
  if (!Object.keys((await endpointById(id))?.rows ?? {}).length) return kept;
  await updateEndpoint(id, (e) => {
    for (const [code, g] of Object.entries(e.rows ?? {})) {
      if (!g || typeof g !== "object") continue;
      g.by = helper;
      kept.add(code);
    }
  });
  return kept;
}

/** What the person must hear once at the start of this session, or null. */
export async function takeNews(id: string): Promise<StartNews | null> {
  if (!(await endpointById(id))?.news) return null;
  let n: StartNews | null = null;
  await updateEndpoint(id, (e) => {
    n = e.news ?? null;
    delete e.news;
  });
  return n;
}

/** peerlink told the person to start the agent again: the next start in this folder has this session (see Endpoint.carry). */
export const carryToNextStart = (id: string): Promise<unknown> => updateEndpoint(id, (e) => void (e.carry = { until: Date.now() + CARRY_MS, codes: [...e.shares] }));

/** Messages between my own sessions follow the folder's name, not the conversation: they never left this computer. */
async function moveOwn(from: string, to: string, me: string | null): Promise<void> {
  await updateState((s) => {
    if (s.links) {
      const l = s.links.map((x) => ({ ...x, from: x.from === from ? to : x.from, to: x.to === from ? to : x.to })).filter((x) => x.from !== x.to);
      s.links = l.filter((x, i) => !l.slice(i + 1).some((y) => y.from === x.from && y.to === x.to));
    }
    for (const h of [...(s.held ?? []), ...(s.shown ?? [])]) if (h.session === from && h.key === me) h.session = to;
  });
  const q = (id: string) => path.join(peerlinkHome(), "run", `queue-${id}.jsonl`);
  const text = await fs.readFile(q(from), "utf8").catch(() => "");
  if (!text) return;
  await fs.appendFile(q(to), text.endsWith("\n") ? text : `${text}\n`, { mode: 0o600 });
  await fs.rm(q(from), { force: true }).catch(() => {});
}

/**
 * This window closes (not a reload). The folder's own session stays until another conversation opens here. A further
 * window's session waits for its conversation, reached by nobody; with nothing to keep it ends.
 */
export async function endWindow(id: string, win: AgentWindow | null): Promise<void> {
  if (!win) return;
  const past = await readPast();
  let ended: Endpoint | null = null;
  let parked: Endpoint | null = null;
  await updateJson<EndpointsFile>("endpoints", empty, (f) => {
    // (claude -p works in the folder's session without having it.)
    const hit = Object.entries(f.byDir).find(([, e]) => e.id === id && sameWindow(e.holder, win));
    if (!hit) return;
    const [k, e] = hit;
    delete e.holder;
    if (!e.window) return;
    if (!e.pending && e.convs?.length && (e.shares.length || past.used.has(id) || past.doors.has(id) || past.hooks.has(id))) {
      e.parked = Date.now();
      return void (parked = e);
    }
    ended = e;
    delete f.byDir[k];
  });
  if (ended) await forgetSessions([ended]);
  if (parked) await updateState((s) => {
    const e = parked!;
    s.control_out = [...(s.control_out ?? []), ...e.shares.map((code) => ({ code, op: "unshare" as const, endpoint: e.id, at: Date.now() }))].slice(-200);
    if (e.shares.length || e.chats?.length) s.shares_ended = [...(s.shares_ended ?? []), e.id].slice(-200);
  });
}

/** Sessions that ended for good: nothing of them stays, and the people who could reach them are told (control_out). */
async function forgetSessions(list: Endpoint[]): Promise<void> {
  const ids = new Set(list.map((e) => e.id));
  await updateState((s) => {
    s.control_out = [...(s.control_out ?? []), ...list.flatMap((e) => e.shares.map((code) => ({ code, op: "unshare" as const, endpoint: e.id, at: Date.now() })))].slice(-200);
    s.shares_ended = [...(s.shares_ended ?? []), ...list.filter((e) => e.shares.length || e.chats?.length).map((e) => e.id)].slice(-200);
    if (s.links) s.links = s.links.filter((l) => !ids.has(l.from) && !ids.has(l.to));
    if (s.held) s.held = s.held.filter((h) => !h.session || !ids.has(h.session));
    if (s.shown) s.shown = s.shown.filter((h) => !h.session || !ids.has(h.session));
    for (const id of ids) delete s.sessions[id];
  });
  for (const id of ids) await fs.rm(path.join(peerlinkHome(), "run", `queue-${id}.jsonl`), { force: true }).catch(() => {});
}

/** The session of a conversation in a folder, or null when it has none yet. */
export async function sessionOf(dir: string, agent: string | null, conv: unknown): Promise<Endpoint | null> {
  if (!isConversationId(conv)) return null;
  const abs = path.resolve(dir);
  return (await allEndpoints()).find((e) => e.dir === abs && (e.agent ?? null) === agent && (e.convs ?? []).includes(conv)) ?? null;
}

/** The parked conversations of the same agent in the folder of this session, the last one first. */
export async function earlierHere(id: string): Promise<Endpoint[]> {
  const all = await allEndpoints();
  const me = all.find((e) => e.id === id);
  return all.filter((e) => me && e.parked && e.dir === me.dir && e.agent === me.agent).sort((a, b) => b.parked! - a.parked!);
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
      if (e.rows) delete e.rows[code];
      e.unshared = { ...e.unshared, [code]: Date.now() };
    }
  });
  return had;
}

/** The process of the helper that holds this session now (run/state-<id>.json, which that helper writes), or null. */
export function helperOf(id: string): number | null {
  try {
    const pid = Number((JSON.parse(readFileSync(path.join(peerlinkHome(), "run", `state-${id}.json`), "utf8")) as { pid?: unknown }).pid);
    if (!Number.isInteger(pid) || pid <= 1) return null;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EPERM") return null;
    }
    return pid;
  } catch {
    return null;
  }
}
