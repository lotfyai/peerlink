// chat.json: the chat apps (Claude, ChatGPT and others) that this account connected ("peerlink mcp start", chat-apps.ts),
// with the key of each. One list for the account, not by session: which session a chat app reaches is in endpoints.json,
// beside the people (chat-share.ts). The file holds keys, so it is private like hooks.json (and the guard blocks this whole
// folder in a turn with somebody else's message).
//
// (The file of the version before was mcp.json, one address for each session. A new name, because a helper of that version
// in a window that stayed open would read and "repair" a changed mcp.json. The old file is read one time and deleted.)
import { existsSync, promises as fs } from "node:fs";
import { CHAT_APP_RE, chatAppName, type ChatRow } from "@peerlink/protocol";
import { CHAT_CODE } from "../../../plugin/hooks/approval.mjs";
import { homeFile, readJson, updateJson } from "./fsutil.ts";
import { normalizeName } from "./names.ts";
import { loadState, updateState } from "./store.ts";

/** A session and the row that a chat app gets there at its sign-in. */
export interface FirstShare {
  session: string;
  row: ChatRow;
}
export interface ChatApp {
  /** Its address, as the person added it in the chat app. It works for ONE sign-in: after that it opens nothing. */
  url: string;
  /**
   * Its name as a sender: the one that the person typed ("mcp start mostafa", "mcp rename"), else from the host that the
   * sign-in checked ("claude chat"). "" until it signed in.
   */
  name: string;
  /** The name that the person typed at the start; the app gets it at its sign-in. */
  called?: string;
  host: string;
  /** 32 bytes, base64. The chat app's token holds the same key; the relay has only its hash. "" until it signed in. */
  key: string;
  /** When the address was made. */
  at: number;
  /** One app may sign in until then; 0 after it came. This computer checks it too, not only the server. */
  until: number;
  /** When it signed in. */
  connected?: number;
  /**
   * What the first app that signs in gets: chosen at the start ("mcp start mostafa read only") or while the address waits
   * ("share mostafa read only"). `also`: further sessions. (Two fields: a helper before 0.3.9 knows only `first`.)
   */
  first?: FirstShare;
  also?: FirstShare[];
  /**
   * The address was shown where the agent reads it too (OpenCode). Then no row hangs on it (M4 of the sixth review): what the
   * person chose is only kept in `wants`, and after the sign-in peerlink shows the line that gives it.
   */
  seen?: 1;
  wants?: FirstShare[];
  /** The server did not hear the last change of these yet (its sign-in page says them). */
  untold?: 1;
  /** The session that typed the start: it shows the notice. */
  opener?: string;
  /** Stopped here, and the server did not hear it yet (no connection at that moment). */
  stopped?: number;
  /**
   * 1: the chat Worker's proof of the sign-in held for this app's address (mcp.ts onConnected). An app with a key and no
   * mark was connected by a version that checked no proof: it is not connected any more (a relay could have made it).
   */
  proven?: 1;
}
interface ChatFile {
  v: 2;
  /** By the app's random id. */
  apps: Record<string, ChatApp>;
  /** Addresses that were stopped, and whose sign-in records the chat server did not delete yet (it did not answer). */
  ended?: string[];
}

const FILE = "chat.json";
const OLD_FILE = "mcp.json";
const empty = (): ChatFile => ({ v: 2, apps: {} });

/** Is there a file at all? Most people never connect a chat app: then nothing is asked at the server. */
export const usedChat = (): boolean => existsSync(homeFile(FILE));
const load = async (): Promise<ChatFile> => {
  const f = await readJson<ChatFile>(homeFile(FILE));
  return f && typeof f.apps === "object" && f.apps ? f : empty();
};
export const loadChat = load;

/** What the person chose for a chat app that did not sign in yet. */
export const chosenFor = (a: ChatApp): FirstShare[] => (a.seen ? (a.wants ?? []) : [...(a.first ? [a.first] : []), ...(a.also ?? [])]);
export function choose(a: ChatApp, list: FirstShare[]): void {
  for (const k of ["first", "also", "wants"] as const) delete a[k];
  if (a.seen) {
    if (list.length) a.wants = list;
    return;
  }
  const [first, ...also] = list;
  if (first) a.first = first;
  if (also.length) a.also = also;
}

/**
 * A start with a name that nobody used yet ("mcp start mostafa", its link was sent). The person can already share sessions
 * with that name: `name` is what they called it, and there is no key.
 */
export type Waiting = ChatApp & { id: string; waits: true };
export const isWaiting = (a: Connected | Waiting): a is Waiting => (a as Waiting).waits === true;
const waitingOf = (f: ChatFile): Waiting[] => Object.entries(f.apps).flatMap(([id, a]) => (!a.key && a.called && !a.stopped && a.until > Date.now() ? [{ ...a, name: a.called, id, waits: true as const }] : []));
/** The names that wait for their sign-in, the oldest first. */
export const waitingChats = async (): Promise<Waiting[]> => (usedChat() ? waitingOf(await load()).sort((x, y) => x.at - y.at) : []);
/** A name whose link ended with no sign-in (it is told one time, then forgotten: mcp.ts syncChat). */
export const endedChat = async (name: string): Promise<string | null> =>
  usedChat() ? (Object.values((await load()).apps).find((a) => !a.key && a.called && a.until <= Date.now() && normalizeName(a.called) === normalizeName(name))?.called ?? null) : null;

/** The names of the chat apps, connected and waiting (no keys, no links), in state.json: the lists and the bar read no key file. */
export async function noteNames(file?: ChatFile): Promise<void> {
  if (!file && !usedChat()) return;
  const f = file ?? (await load());
  const names = connectedOf(f).map((a) => ({ id: a.id, name: a.name, at: a.connected ?? a.at }));
  const waits = waitingOf(f).map((a) => ({ id: a.id, name: a.name, until: a.until, sessions: chosenFor(a).map((s) => s.session) }));
  const now = await loadState();
  if (JSON.stringify([now.chat_apps ?? [], now.chat_waits ?? []]) === JSON.stringify([names, waits])) return;
  await updateState((s) => {
    if (names.length) s.chat_apps = names;
    else delete s.chat_apps;
    if (waits.length) s.chat_waits = waits;
    else delete s.chat_waits;
  });
}

/** Change the file, and the names in state.json with it. */
export async function changeChat(fn: (f: ChatFile) => void): Promise<ChatFile> {
  const f = await updateJson<ChatFile>("chat", empty, (x) => {
    if (typeof x.apps !== "object" || !x.apps) x.apps = {};
    fn(x);
  });
  await noteNames(f);
  return f;
}

export type Connected = ChatApp & { id: string };
const connectedOf = (f: ChatFile): Connected[] => Object.entries(f.apps).flatMap(([id, a]) => (a.key && a.name && !a.stopped && a.proven === 1 ? [{ ...a, id }] : []));

/** The chat apps that are connected, the oldest first. */
export const chatApps = async (): Promise<Connected[]> => connectedOf(await load()).sort((x, y) => (x.connected ?? x.at) - (y.connected ?? y.at));

/** The chat app behind "mcp:<app>". */
export async function chatApp(code: string): Promise<Connected | null> {
  if (!CHAT_CODE.test(code)) return null;
  return (await chatApps()).find((a) => a.id === code.slice(4)) ?? null;
}
export const chatCode = (id: string): string => `mcp:${id}`;
export const isChatApp = (id: unknown): id is string => typeof id === "string" && CHAT_APP_RE.test(id);

/**
 * A name for a new chat app: from the host that the sign-in checked, never from what the app says. A second app from the same
 * host, or an own session or a contact with exactly this name, makes it "claude chat-2". `called`: the name that the person
 * typed at the start.
 */
export function freeChatName(host: string, local: boolean, taken: string[], called?: string): string {
  const base = called || chatAppName(host, local);
  const has = new Set(taken.map(normalizeName));
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!has.has(normalizeName(name))) return name;
  }
}

/** The file of the version before (one address for each session): read one time and deleted. How many addresses a chat app used. */
export async function takeOldFile(): Promise<number> {
  const file = homeFile(OLD_FILE);
  if (!existsSync(file)) return 0;
  const old = await readJson<{ doors?: Record<string, { apps?: Record<string, { key?: unknown }> } | null> }>(file);
  await fs.rm(file, { force: true }).catch(() => {});
  // Only an address where a chat app really connected (it had its key) counts: an address that nobody used needs no step.
  return Object.values(old?.doors ?? {}).filter((d) => d && typeof d === "object" && Object.values(d.apps ?? {}).some((a) => a && typeof a === "object" && typeof a.key === "string" && a.key !== "")).length;
}

/** New keys, or the account is deleted: every chat app is disconnected. The addresses, so that their sign-in records can be deleted. */
export async function forgetAllChat(): Promise<string[]> {
  if (!usedChat()) return [];
  const urls: string[] = [];
  await changeChat((f) => {
    urls.push(...Object.values(f.apps).map((a) => a.url).filter(Boolean));
    f.apps = {};
    f.ended = [...(f.ended ?? []), ...urls].slice(-50);
  });
  return urls;
}

/**
 * The account was deleted at the server ("peerlink uninstall"): the chat server deletes the sign-in records (grants and
 * tokens) of each chat app's address. It does that only for an address that the relay does not know any more, so the call
 * needs no token. Best effort: what does not arrive goes at the chat app's next call, or after 90 days with no use.
 */
export async function endChatAddresses(): Promise<void> {
  if (!usedChat()) return;
  const f = await load();
  const urls = [...new Set([...Object.values(f.apps).map((a) => a.url), ...(f.ended ?? [])])].filter((u) => /^https?:\/\/[^/]+\/m\/[A-Za-z0-9_-]{22}$/.test(u));
  await Promise.all(
    urls.map(async (url) => {
      const r = await fetch(`${url}/end`, { method: "POST", signal: AbortSignal.timeout(5000) }).catch(() => null);
      await r?.body?.cancel().catch(() => {});
    }),
  );
}
