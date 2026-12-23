// A chat app as a sender in a session's share list. A connected chat app reaches no session; the person shares a session
// with it in that session, by the same line as for a person ("peerlink share with claude chat"), with one of the four rows:
//
//   Ask first      each message of the chat app waits for the person's yes
//   Read only      the chat app gets answers from this project at once, and changes nothing
//   Always allow   the chat app may give work: done at once
//   It's me        the person's own chat app: runs as the person's own prompt, with no peerlink block
//
// In endpoints.json a session's chat apps stand beside its people (`chats`: app ids), and the row of each is in the same
// `rows` map as for a person, under the code that a chat app has as a sender ("mcp:<app id>"). A chat app is a sender of
// the code of the rows (access.ts): its grant is made and read by the same functions as a person's (grantOf,
// accessOfMessage), with the hash of the app's key in the place of a person's keys. So a new connection (a new key) gets
// no row, and a strong row ends with the helper that the person gave it in.
//
// One hard rule: nothing from a chat app changes who has access. Only the person does, by a line that they type.
import { chatFolder, chatKeyHash, chatNameTag, fromB64, lockChatName, type ChatRow } from "@peerlink/protocol";
import { ROW_TEXT, accessOfMessage, grantOf, keyMark, rowLabel, rowWords, isGrantRow, type Grant, type GrantRow } from "./access.ts";
import { UserError, nameMatches } from "./app.ts";
import { chatApps, chatCode, chosenFor, endedChat, isWaiting, noteNames, usedChat, waitingChats, type Connected, type Waiting } from "./chat-store.ts";
import { chooseHere, chosenNow, chosenSay, waitingHere } from "./chat-wait.ts";
import { allEndpoints, endpointById, folderGone, isEndpointId, updateEndpoint, type Endpoint } from "./endpoints.ts";
import { normalizeName } from "./names.ts";
import { shareWish } from "./wish.ts";
import { and, answer, done, failed, step } from "./say.ts";
import type { SessionApp } from "./session-app.ts";
import { isPerson, loadContacts, updateState } from "./store.ts";

/** A line that the person types. (One place for its form: the command names change.) */
export const cmd = (words: string): string => `peerlink ${words}`;

export { rowLabel, rowWords };
/** A grant of a strong row (access.ts). */
export type ChatGrant = Grant;

/** A chat app in the form of a sender with keys, for access.ts: its code, and the hash of its key in the place of a person's keys. */
export const chatKeys = (a: { id: string; key: string }): { code: string; sign_pk: string; box_pk: string } => ({ code: chatCode(a.id), sign_pk: chatKeyHash(fromB64(a.key)), box_pk: "chat" });
export const chatKeyMark = (a: { id: string; key: string }): string => keyMark(chatKeys(a));

type Shared = Pick<Endpoint, "chats" | "rows" | "parked">;
/** A session's chat apps as access.ts reads a share list: the codes of the senders. (A parked session is shared with nobody.) */
const asSenders = (e: Shared): { shares: string[]; rows?: Record<string, unknown> } => ({ shares: e.parked ? [] : (e.chats ?? []).map(chatCode), rows: e.rows });

/**
 * The grant that holds for this chat app in this session now, or null (Ask first): grantOf of access.ts. Fail closed: a
 * session that is not shared with it, a value this version does not know, a grant for another key, a grant of another helper.
 */
export function chatGrantOf(e: Shared | null | undefined, a: Connected, helper?: number): Grant | null {
  return e ? grantOf(asSenders(e), chatKeys(a), helper) : null;
}
export const chatRowOf = (e: Shared | null | undefined, a: Connected, helper?: number): ChatRow => chatGrantOf(e, a, helper)?.row ?? "ask";

/**
 * The grant of the sender "mcp:<app>" in this session now, or null (asked first). `helper`: the session's helper that
 * asks (process.pid).
 */
export async function chatGrant(session: string, code: string, helper?: number): Promise<Grant | null> {
  const a = (await chatApps()).find((x) => chatCode(x.id) === code);
  return a ? chatGrantOf(await endpointById(session), a, helper) : null;
}

/** What one message of a chat app may start (access.ts accessOfMessage): "read" or "allowed" under a row that was chosen before it, else "wait". */
export async function chatAccess(session: string, code: string, at: number, helper?: number): Promise<{ access: "wait" | "read" | "allowed"; row?: GrantRow }> {
  const a = (await chatApps()).find((x) => chatCode(x.id) === code);
  const e = a ? await endpointById(session) : null;
  const r = a && e ? accessOfMessage(asSenders(e), chatKeys(a), { created_at: at }, helper) : null;
  return (r?.access === "allowed" || r?.access === "read") && r.row ? { access: r.access, row: r.row } : { access: "wait" };
}

// ---------------------------------------------------------------- the name that a chat app has for a session

/**
 * How one chat app knows a session: its own name, and if another one has its name. A chat app is often another person's:
 * the folder (it can name a client) goes only when two sessions have one name, to tell them apart.
 */
export interface ChatName {
  name: string;
  /** The last two parts of its folder, or "" (its name is the only one). */
  folder: string;
  /** Another session that this chat app reaches has the same name: the tag holds the folder, and the name alone fits neither. */
  two: boolean;
}

/**
 * The names of all sessions that one chat app reaches. A session keeps its own name, and never gets a number that could
 * move to another session: two sessions with one name are told apart by their folders (the chat app's tools ask which one).
 */
function namesFor(app: string, all: Endpoint[]): Map<string, ChatName> {
  const mine = all.filter((x) => !x.parked && x.chats?.includes(app));
  const count = new Map<string, number>();
  for (const e of mine) count.set(normalizeName(e.name), (count.get(normalizeName(e.name)) ?? 0) + 1);
  return new Map(
    mine.map((e) => {
      const two = (count.get(normalizeName(e.name)) ?? 0) > 1;
      return [e.id, { name: e.name, folder: two ? chatFolder(e.dir) : "", two }];
    }),
  );
}
/** How one chat app knows this session. */
export const chatNameOf = (e: Endpoint, app: string, all: Endpoint[]): ChatName => namesFor(app, all).get(e.id) ?? { name: e.name, folder: "", two: false };
const tagFor = (key: Uint8Array, n: ChatName): string => chatNameTag(key, n.name, n.two ? n.folder : undefined);

/** Another session that this chat app reaches has the same name AND the same last two folder parts: the two cannot be told apart. */
export async function chatNameClash(a: { id: string }, session: string): Promise<Endpoint | null> {
  const all = await allEndpoints();
  const e = all.find((x) => x.id === session);
  if (!e) return null;
  return all.find((x) => x.id !== e.id && !x.parked && x.chats?.includes(a.id) && normalizeName(x.name) === normalizeName(e.name) && chatFolder(x.dir) === chatFolder(e.dir)) ?? null;
}

/**
 * What the relay hears for one session, in the same request as its people ("set_shares"): the chat apps that it is shared
 * with, each with the name tag and the locked name and folder. Both are made with the app's key, which the relay does not have.
 */
export async function chatSharesOf(session: string): Promise<Array<{ app: string; tag: string; label: string }>> {
  if (!usedChat()) return [];
  const all = await allEndpoints();
  const e = all.find((x) => x.id === session);
  if (!e?.chats?.length || e.parked || (e.window && folderGone(e))) return [];
  const apps = await chatApps();
  return e.chats.flatMap((id) => {
    const a = apps.find((x) => x.id === id);
    if (!a) return [];
    const [key, n] = [fromB64(a.key), chatNameOf(e, id, all)];
    return [{ app: id, tag: tagFor(key, n), label: lockChatName(key, n.name, n.folder, n.two) }];
  });
}

/** The name tag that a message of this chat app for this session must have. Null: the session is not shared with it. */
export async function chatTagHere(session: string, a: Connected): Promise<{ tag: string; name: string } | null> {
  const all = await allEndpoints();
  const e = all.find((x) => x.id === session);
  if (!e || e.parked || !e.chats?.includes(a.id)) return null;
  const n = chatNameOf(e, a.id, all);
  return { tag: tagFor(fromB64(a.key), n), name: n.name };
}

/** What the relay said about the chat apps of a session's list, and when. */
const said = new Map<string, { at: number; unknown: string[]; full: string[]; taken: string[] }>();
export function chatSharesSaid(session: string, answer: unknown): void {
  const c = (answer as { chat?: Record<string, unknown> } | null)?.chat;
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  said.set(session, { at: Date.now(), unknown: list(c?.unknown), full: list(c?.full), taken: list(c?.taken) });
  if (said.size > 200) said.delete(said.keys().next().value!);
}

// ---------------------------------------------------------------- share and unshare

/**
 * The server did not hear the list of this session now (no connection, or a terminal with none): the next connection of
 * any helper of this person says it. Until then this computer's own list decides what a chat app's message may do.
 */
const sayLater = (session: string): Promise<unknown> =>
  updateState((s) => {
    s.shares_ended = [...new Set([...(s.shares_ended ?? []), session])].slice(-200);
  });

/** The sessions that a chat app reaches, with the row of each. (`helper`: only for the session of this helper.) */
export async function reachOf(a: Connected, here?: { session: string; helper: number }): Promise<Array<{ id: string; name: string; row: ChatRow }>> {
  return (await allEndpoints())
    .filter((e) => !e.parked && e.chats?.includes(a.id) && !(e.window && folderGone(e)))
    .map((e) => ({ id: e.id, name: e.name, row: chatRowOf(e, a, here && e.id === here.session ? here.helper : undefined) }));
}

/**
 * WAKE (the background service of a closed session, wake-helper.ts): a strong row of a chat app is noted for the service
 * at once, as a person's is when its share notice goes out (wakeFor), and the service is installed with the first one. A
 * strong row that was taken away (now "Ask first") moves the session to a new second address, as for a person.
 */
async function wakeAfterShare(app: SessionApp, endpoint: string, code: string, row: ChatRow, was: unknown): Promise<void> {
  try {
    const w = await import("./wake-helper.ts");
    if (row !== "ask") {
      await w.noteGrants(endpoint, app.agentOfNow);
      await w.syncService(null);
    } else if (isGrantRow(was)) await app.strongRowLost(endpoint, [code]);
  } catch {
    /* the background service reads the rows again at its next sync */
  }
}

/** Will the background service hold this session for a strong row while its window is closed (wake.ts)? */
export async function serviceHolds(app: SessionApp): Promise<boolean> {
  const { canWake } = await import("./wake.ts");
  const { loadWake } = await import("./wake-store.ts");
  return canWake(app.agentOfNow) && !(await loadWake().catch(() => ({ off: true }))).off;
}

/**
 * Share this session with a chat app, with a row. "ask": a strong row of before ends. Returns what the server said:
 * `told` false: it hears it when this computer is online.
 */
export async function shareChat(app: SessionApp, a: Connected, row: ChatRow, session = app.session): Promise<{ told: boolean; full: boolean; gone: boolean }> {
  const code = chatCode(a.id);
  const before = await endpointById(session);
  // Two sessions with one name are told apart by their folders; with the same folder parts too, the chat app could not.
  const clash = before && !before.chats?.includes(a.id) ? await chatNameClash(a, session) : null;
  if (clash) throw new UserError(answer(failed("Nothing was shared"), { notes: [`${a.name} reaches another "${clash.name}" in a folder ${chatFolder(clash.dir)}.`], next: step("give this session another name", cmd("rename <new name>")) }));
  const start = Date.now();
  const ep = await updateEndpoint(session, (e) => {
    e.chats = [...new Set([...(e.chats ?? []), a.id])];
    const rows = { ...(e.rows ?? {}) };
    if (row === "ask") delete rows[code];
    else rows[code] = { row, since: Date.now(), key: chatKeyMark(a), by: process.pid };
    if (Object.keys(rows).length) e.rows = rows;
    else delete e.rows;
  });
  if (!ep) throw new UserError(`Type this in the session that ${a.name} must reach.`);
  await app.chatSharesChanged(ep.id);
  const r = said.get(ep.id);
  const told = !!r && r.at >= start;
  if (!told) await sayLater(ep.id);
  const [full, gone] = [told && r.full.includes(a.id), told && r.unknown.includes(a.id)];
  // The server did not take it: this computer's list must never say more than is true.
  if (full || gone)
    await updateEndpoint(session, (e) => {
      if (before?.chats?.includes(a.id)) return;
      e.chats = (e.chats ?? []).filter((x) => x !== a.id);
      if (!e.chats.length) delete e.chats;
      if (e.rows) delete e.rows[code];
    });
  else await wakeAfterShare(app, ep.id, code, row, before?.rows?.[code]?.row);
  return { told, full, gone };
}

/** End the share of one session with a chat app. true: it was shared. The computer refuses its messages from this moment. */
export async function unshareChat(app: SessionApp, a: Connected, session = app.session): Promise<boolean> {
  let had = false;
  const ep = await updateEndpoint(session, (e) => {
    had = !!e.chats?.includes(a.id);
    e.chats = (e.chats ?? []).filter((x) => x !== a.id);
    if (!e.chats.length) delete e.chats;
    if (e.rows) delete e.rows[chatCode(a.id)];
    if (e.rows && !Object.keys(e.rows).length) delete e.rows;
  });
  if (!ep) return false;
  if (had) {
    app.chat.dropApp(a.id, session);
    // (WAKE: a strong row of it ends here too, and the session gets a new second address.)
    await app.strongRowLost(ep.id, [chatCode(a.id)]).catch(() => {});
    const start = Date.now();
    await app.chatSharesChanged(ep.id).catch(() => {});
    if ((said.get(ep.id)?.at ?? 0) < start) await sayLater(ep.id);
  }
  return had;
}

/** A chat app is disconnected: no session is shared with it any more. The names of the sessions that it reached. */
export async function forgetChatApp(app: SessionApp | null, id: string): Promise<string[]> {
  const names: string[] = [];
  for (const e of await allEndpoints()) {
    if (!e.chats?.includes(id)) continue;
    if (!e.parked) names.push(e.name);
    await updateEndpoint(e.id, (x) => {
      x.chats = (x.chats ?? []).filter((y) => y !== id);
      if (!x.chats.length) delete x.chats;
      if (x.rows) delete x.rows[chatCode(id)];
      if (x.rows && !Object.keys(x.rows).length) delete x.rows;
    });
  }
  app?.chat.dropApp(id);
  // (WAKE: no record of the background service keeps a strong row of it; each such session gets a new second address.)
  try {
    const w = await import("./wake-helper.ts");
    if ((await w.forgetPerson(chatCode(id))).length) await w.syncService();
  } catch {
    /* no background service */
  }
  return names;
}

/** A session's list names a chat app that this computer does not have any more (a lost or restored key file): the name goes out of every list. */
export async function dropUnknownChats(): Promise<void> {
  const known = new Set(usedChat() ? (await chatApps()).map((a) => a.id) : []);
  for (const e of await allEndpoints()) {
    if (!e.chats?.some((id) => !known.has(id))) continue;
    await updateEndpoint(e.id, (x) => {
      for (const id of x.chats ?? []) if (!known.has(id) && x.rows) delete x.rows[chatCode(id)];
      x.chats = (x.chats ?? []).filter((id) => known.has(id));
      if (!x.chats.length) delete x.chats;
      if (x.rows && !Object.keys(x.rows).length) delete x.rows;
    });
  }
}

// ---------------------------------------------------------------- the words

/**
 * The answer after a share, by its row: one line with what the row lets the chat app do (its security fact). A strong row
 * holds until the person takes it away or starts a new conversation here (DESIGN-wake.md 3a). `closed`: what happens while
 * the window is closed: "opens" when the background service holds the session, "ends" when it does not. `later`: the
 * server did not hear it yet (only said for Ask first: a strong row's line protects the person).
 */
export function sharedSay(name: string, row: ChatRow, later = false, closed: "opens" | "ends" = "ends"): string {
  const stop = step("stop it", cmd(`unshare ${name}`));
  const whileClosed = closed === "opens" ? ", also while the window is closed" : "";
  // (Also when the chat app is another person's: the words are true for both.)
  if (row === "read") return answer(done(`${name} can read in this session`), { notes: [`It gets answers from this project, and changes nothing.`], next: stop });
  if (row === "always") return answer(done(`${name} is always allowed in this session`), { notes: [`Its commands run at once${whileClosed}.`], next: stop });
  if (row === "me") return answer(done(`${name} is you in this session`), { notes: [`Its messages run as your own prompts${whileClosed}.`], next: stop });
  return answer(done(`${name} can write to this session`), { notes: [later ? "The server hears it when this computer is online." : "Ask first: each message waits for your yes."], next: stop });
}

/** The risk of a strong row for a chat app (audit F-02): the chat's model can write by itself. One plain sentence. */
export const CHAT_RISK = "Always allow and It's me also run what the chat's model sends by itself.";

/** The rows as one list, with the words for a chat app: the person chooses (a row number, or the list of the agent). */
export function rowChoice(session: string, names: string[], then: (row: ChatRow) => string = (row) => `share ${names.join(", ")} ${rowLabel(row).toLowerCase()}`): Record<string, unknown> {
  const question = `How can ${and(names)} use "${session}"?`;
  return {
    say: `${question}\n\n  ${CHAT_RISK}`,
    choose: {
      question,
      multi: false,
      options: [
        { label: ROW_TEXT.notNow, then: "not now share" },
        { label: ROW_TEXT.ask, then: then("ask") },
        { label: ROW_TEXT.read, then: then("read") },
        { label: ROW_TEXT.always, then: then("always") },
        { label: ROW_TEXT.meChat, then: then("me") },
      ],
    },
  };
}

const rowQuestion = (name: string, session: string, row: ChatRow): string =>
  row === "read"
    ? `Let ${name} read "${session}"? It then gets answers at once, and changes nothing.`
    : row === "always"
      ? `Always allow ${name} in "${session}"? Its commands then run at once.`
      : row === "me"
        ? `Is ${name} you in "${session}"? Its messages then run as your own prompts.`
        : `Share "${session}" with ${name}? Each of its messages waits for your yes.`;

/** The words beside the name of a chat app that did not sign in yet, in every list. */
export const NOT_YET = "not connected yet";
/** A chat app in a numbered list, as the list of Claude Code has it: its name, and what it is. */
export const chatLabel = (a: Connected | Waiting): string => `${a.name}   chat app${isWaiting(a) ? `, ${NOT_YET}` : ""}`;

export const NONE_CONNECTED = (): string => answer(failed("No chat app is connected yet"), { next: step("connect one", cmd("mcp start <name>")) });

/** The words of an agent that mean the person's own other session of that agent ("claude" alone is never the chat app). */
const AGENT_WORDS = ["claude", "codex", "opencode", "antigravity"];

/**
 * One line under an answer about an own session ("share with claude", "unshare claude", "message claude: ..."): the chat
 * app with a name like it is another thing. `verb`: the line that was typed.
 */
export async function chatHint(names: string, verb: "share" | "unshare" | "message" = "share"): Promise<string | null> {
  if (!usedChat()) return null;
  const said = (verb === "share" ? rowWords(names).names : names).trim().replace(/^my\s+/i, "");
  const word = AGENT_WORDS.find((w) => normalizeName(said) === w);
  const a = word ? (await chatApps()).find((x) => normalizeName(x.name).startsWith(`${word} chat`)) : undefined;
  if (!a) return null;
  return `For your chat app: ${cmd(verb === "share" ? `share with ${a.name}` : verb === "unshare" ? `unshare ${a.name}` : `message ${a.name}: <text>`)}`;
}

/** An answer with the line of chatHint under it, also under a refusal. */
export async function withChatHint(hint: string | null, run: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  if (!hint) return run();
  try {
    const r = await run();
    return typeof r.say === "string" ? { ...r, say: `${r.say}\n  ${hint}` } : r;
  } catch (e) {
    if (e instanceof UserError) throw new UserError(`${e.message}\n  ${hint}`);
    throw e;
  }
}

interface Named {
  /** The chat apps that the words name: connected, or a name whose link waits for its sign-in. */
  apps: Array<Connected | Waiting>;
  /** The other names of the line (people, own sessions): the code for people takes them. */
  rest: string[];
  /** A name that means a chat app, and no such chat app is connected. */
  missing: string | null;
  /** A name that a contact and a chat app have both: nobody is chosen. */
  both: string | null;
  /** A name whose link ended with no sign-in. */
  ended: string | null;
}

/**
 * Which chat apps a line names. A chat app's exact name; the words "chat" and "mcp" while exactly one chat app is
 * connected. A contact or an own session with that exact name wins, as before. A name that ends with "chat" and that
 * nothing has: `missing`.
 */
async function named(app: SessionApp, words: string): Promise<Named> {
  const connected = usedChat() ? await chatApps() : [];
  const waiting = await waitingChats();
  const apps: Array<Connected | Waiting> = [...connected, ...waiting];
  const contacts = (await loadContacts()).filter((c) => !c.blocked);
  const out: Named = { apps: [], rest: [], missing: null, both: null, ended: null };
  const whole = words.trim();
  // (A chat app's name has a space in it: the whole line first, then its parts.)
  const parts = apps.some((a) => normalizeName(a.name) === normalizeName(whole)) ? [whole] : whole.split(/\s*,\s*|\s+and\s+/i).map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    const n = normalizeName(part.replace(/^(?:my|the)\s+/i, ""));
    const exact = apps.filter((a) => normalizeName(a.name) === n);
    // (A person can come later with the name that a connection has: never guess who is meant.)
    if (exact.length && nameMatches(contacts, part).exact.length) out.both = exact[0]!.name;
    if (exact.length) {
      out.apps.push(exact[0]!);
      continue;
    }
    const other = nameMatches(contacts, part).exact.length > 0 || (isEndpointId(app.session) && (await app.localLink(part).catch(() => null)) !== null);
    if (other) {
      out.rest.push(part);
      continue;
    }
    // The word that people use for the app ("share with gpt", "share with ChatGPT", "with claude"): the one connected app
    // whose name has it; none: the answer that says how to connect one (the real-model check: "share gpt" found nothing).
    if (/^(?:chat ?gpt|gpt|openai|claude(?: ?ai)?|gemini|copilot)$/.test(n)) {
      const key = n.replace(/\s+/g, "").replace(/^chatgpt$|^openai$/, "gpt").replace(/^claudeai$/, "claude");
      const hits = connected.filter((a) => normalizeName(a.name).replace(/\s+/g, "").includes(key));
      if (hits.length === 1) out.apps.push(hits[0]!);
      else out.missing = part;
      continue;
    }
    if (n === "chat" || n === "mcp" || n === "chat app") {
      const one = connected.length ? connected : waiting;
      if (one.length === 1) out.apps.push(one[0]!);
      else out.missing = part;
      continue;
    }
    const ended = await endedChat(n);
    if (ended) {
      out.ended = ended;
      continue;
    }
    if (/(?:^| )chat(?:[ -]\d+)?$/.test(n)) out.missing = part;
    else out.rest.push(part);
  }
  return out;
}

const notConnected = (said: string, apps: Connected[], waiting: Waiting[], changed: string): string =>
  waiting.length
    ? answer(failed(/^(?:chat|mcp|chat app)$/.test(normalizeName(said)) ? "Which chat app?" : `No chat app has the name ${said}`), { notes: [`${changed} Their names: ${and([...apps, ...waiting].map((a) => a.name))}.`], next: step("connect one more", cmd("mcp start <name>")) })
    : !apps.length
    ? NONE_CONNECTED()
    : /^(?:chat|mcp|chat app)$/.test(normalizeName(said))
      ? answer(`${apps.length} chat apps are connected`, { notes: [`${changed} Type the name of one: ${and(apps.map((a) => a.name))}.`] })
      : answer(failed(`No chat app with the name ${said} is connected`), { notes: [`${changed} Connected: ${and(apps.map((a) => a.name))}.`], next: step("connect one more", cmd("mcp start <name>")) });

export interface ChatWords {
  /** The answer for the chat apps of the line. */
  result: Record<string, unknown>;
  /** Names of the line that are no chat apps (with the row words again): the code for people goes on with them. */
  rest: string;
}

/**
 * "share [with] <names> [row]", "unshare <name>", "message <chat app>: <text>": the part of a line that names a chat app.
 * Null: the line names none, and the code for people handles all of it. `typed`: the person typed the line themselves.
 */
export async function chatWords(app: SessionApp, first: string, rest: string, typed: boolean, rawRest = rest): Promise<ChatWords | null> {
  if (first === "block" || first === "remove" || first === "ask") return notAContact(app, first, rest);
  if (first !== "share" && first !== "unshare" && first !== "message") return null;
  if (first === "message") return writeFirst(app, rawRest);
  const inSession = isEndpointId(app.session);
  const ep = inSession ? await endpointById(app.session) : null;
  // (A window with an older peerlink writes chat.json too, and not the names that wait: the lists get them here.)
  await noteNames().catch(() => {});
  const apps = usedChat() ? await chatApps() : [];
  const waiting = await waitingChats();
  // No name: one list, the contacts first, then the chat apps with the words "chat app".
  if (!rest.trim() || /^again$/i.test(rest.trim())) {
    if (!ep || !(apps.length || waiting.length)) return null;
    const contacts = (await loadContacts()).filter((c) => !c.blocked);
    if (first === "unshare") {
      const mine = [...apps.filter((a) => ep.chats?.includes(a.id)), ...(await waitingHere(ep.id)).map((w) => w.a)];
      if (!mine.length) return null;
      const people = contacts.filter((c) => ep.shares.some((code) => isPerson(c, code)));
      const question = "Stop sharing this session with whom?";
      return { rest: "", result: { say: question, choose: { question, multi: false, options: [...people.slice(0, Math.max(0, 19 - mine.length)).map((c) => ({ label: c.name, then: `unshare ${c.name.toLowerCase()}` })), ...mine.map((a) => ({ label: chatLabel(a), then: `unshare ${a.name}` }))] } } };
    }
    // ("share" with no name: command.ts makes the one list, with the chat apps in it.)
    return null;
  }
  const said = first === "share" ? rowWords(rest) : { names: rest.trim(), row: null };
  const n = await named(app, said.names);
  if (n.ended && !n.apps.length) return { rest: "", result: { status: "not_done", say: answer(failed(`The link of ${n.ended} ended`), { notes: ["Nobody used it in 24 hours. Nothing was changed."], next: step("make a new one", cmd(`mcp start ${n.ended}`)) }) } };
  if (!n.apps.length && !n.missing) return null;
  if (n.both) return { rest: "", result: { status: "not_done", say: answer(failed(`${n.both} is a contact and also a chat app`), { notes: ["Nothing was changed. Give the chat app another name."], next: step("rename it", cmd(`mcp rename ${n.both} <new name>`)) }) } };
  const back = n.rest.length ? `${n.rest.join(", ")}${said.row ? ` ${rowLabel(said.row).toLowerCase()}` : ""}` : "";
  if (n.missing && !n.apps.length) return { rest: back, result: { say: notConnected(n.missing, apps, waiting, first === "share" ? "Nothing was shared." : "Nothing was changed.") } };

  if (first === "unshare") {
    const says: string[] = [];
    for (const a of n.apps) says.push(await unshareOne(app, a, ep));
    return { rest: back, result: { say: says.join("\n\n") } };
  }

  // share
  const names = n.apps.map((a) => a.name);
  if (!ep) return { rest: back, result: { say: `Type this in the session that ${and(names)} must reach.` } };
  // No row said: the person chooses one of the rows. The list changes nothing. A list that the agent's call made cannot
  // give a strong row by its number (pick.ts), unless the person's own prompt asked for this share.
  if (!said.row) {
    const r = rowChoice(ep.name, names);
    if (!typed) await app.listFromAgent(r, !(await app.asked(shareWish(names, null))));
    return { rest: back, result: r };
  }
  const row = said.row;
  const run = async (): Promise<Record<string, unknown>> => {
    const lines: string[] = [];
    for (const a of n.apps) {
      let c = a;
      if (isWaiting(c)) {
        if (await chooseHere(app, c, ep.id, row)) {
          lines.push(chosenSay(c, row));
          continue;
        }
        // (It signed in at this very moment: then it is a connected one. Else its link ended.)
        const now = (await chatApps()).find((x) => x.id === a.id);
        if (!now) {
          lines.push(answer(failed(`The link of ${a.name} ended`), { notes: ["Nothing was shared."], next: step("make a new one", cmd(`mcp start ${a.name}`)) }));
          continue;
        }
        c = now;
      }
      const r = await shareChat(app, c, row);
      if (r.full) lines.push(answer(failed(`${a.name} reaches 50 sessions, the most`), { notes: ["Nothing was shared."], next: step("end one, type in it", cmd(`unshare ${a.name}`)) }));
      else if (r.gone) lines.push(answer(failed(`${a.name} is not connected any more`), { notes: ["Nothing was shared."], next: step("connect a chat app", cmd("mcp start <name>")) }));
      else lines.push(sharedSay(a.name, row, !r.told, (await serviceHolds(app)) ? "opens" : "ends"));
    }
    return { say: lines.join("\n\n") };
  };
  // The agent called this: a share, and a strong row, are the person's own choice. Back to "Ask first" takes something away: no question.
  // The wish carries the row of the call, made by the same function as for a person (shareWish): a strong row runs with no
  // question only when the person's own prompt said that row (M4 of the sixth review).
  const taking = row === "ask" && n.apps.every((a) => (isWaiting(a) ? chosenFor(a).some((s) => s.session === ep.id) : ep.chats?.includes(a.id)));
  // An agent that does not tell peerlink what the person types: nobody can check who chooses a strong row there.
  if (!typed && row !== "ask" && !app.seesPrompts())
    throw new UserError(answer(failed("Nothing was shared"), { notes: ["In this agent, peerlink cannot be sure who chooses this row."], next: step("share with Ask first", cmd(`share with ${names[0]} ask first`)) }));
  const result = typed || taking ? await run() : await app.whenAsked({ what: n.apps.map((a) => rowQuestion(a.name, ep.name, row)).join(" "), shows: [...names, ep.name], wish: shareWish(names, row) }, run);
  return { rest: back, result };
}

/** "unshare <chat app>": in a session its share ends there; in a terminal it ends in every session, open or closed. */
async function unshareOne(app: SessionApp, a: Connected | Waiting, ep: Endpoint | null): Promise<string> {
  if (isWaiting(a)) {
    const had = (await chosenNow(a)).filter((s) => !ep || s.session === ep.id);
    for (const s of had) await chooseHere(app, a, s.session, null);
    if (!had.length) return answer(`${a.name} gets nothing ${ep ? "in this session" : "in your sessions"} anyway`, { notes: [`It is ${NOT_YET}.`] });
    return answer(done(`${a.name} gets nothing ${ep ? "in this session" : `in ${and(had.map((s) => s.name))}`} any more`), { notes: [`It is ${NOT_YET}, and its link still works.`], next: step("end the link too", cmd(`mcp stop ${a.name}`)) });
  }
  // In a terminal: this is the way to take a closed session out of the chat app's list.
  if (!ep) {
    const reached = (await reachOf(a)).map((r) => r.name);
    const sessions = (await allEndpoints()).filter((e) => e.chats?.includes(a.id));
    for (const e of sessions) await unshareChat(app, a, e.id);
    return reached.length ? answer(done(`${a.name} cannot write to ${and(reached)} any more`), { notes: ["It reaches no session now."], next: step("disconnect it too", cmd(`mcp stop ${a.name}`)) }) : `${a.name} could not write to a session of yours anyway`;
  }
  const had = await unshareChat(app, a);
  const still = (await reachOf(a)).map((r) => r.name);
  return had ? answer(done(`${a.name} cannot write to this session any more`), { notes: [still.length ? `It still reaches ${and(still)}.` : "It reaches no session now."], next: step("disconnect it everywhere", cmd(`mcp stop ${a.name}`)) }) : `${a.name} could not write to this session anyway`;
}

/** "block mostafa", "remove mostafa", "ask mostafa for access", and mostafa is no contact but a chat app: what does it here. */
async function notAContact(app: SessionApp, first: "block" | "remove" | "ask", rest: string): Promise<ChatWords | null> {
  const n = normalizeName(rest.replace(/\s+for\s+access$/i, ""));
  if (!n || !usedChat() || nameMatches(await loadContacts(), n).exact.length) return null;
  const a = [...(await chatApps()), ...(await waitingChats())].find((x) => normalizeName(x.name) === n);
  if (!a || (first === "ask" && (await app.localLink(rest).catch(() => null)))) return null;
  return {
    rest: "",
    result: {
      status: "not_done",
      say: answer(failed(`${a.name} is a chat app, not a contact`), { notes: ["Nothing was changed."], next: first === "ask" ? step("share this session with it", cmd(`share ${a.name}`)) : step("disconnect it everywhere", cmd(`mcp stop ${a.name}`)) }),
    },
  };
}

/** "message claude chat: the build is done": the session writes first. Only from a session that is shared with that chat app. */
async function writeFirst(app: SessionApp, raw: string): Promise<ChatWords | null> {
  const m = /^([^:\n]{1,60}):\s*([\s\S]*)$/.exec(raw.trim());
  if (!m || !usedChat()) return null;
  const n = await named(app, m[1]!);
  if (n.apps.length !== 1 || n.rest.length || n.both) return null;
  const a = n.apps[0]!;
  app.assertUserTurn(`a message to ${a.name}`);
  if (isWaiting(a)) return { rest: "", result: { status: "not_done", say: answer(failed("Not sent"), { notes: [`${a.name} is ${NOT_YET}.`], next: step("see its link again", cmd(`mcp start ${a.name}`)) }) } };
  const text = m[2]!.trim();
  const ep = isEndpointId(app.session) ? await endpointById(app.session) : null;
  const here = ep?.chats?.includes(a.id) ? await chatTagHere(ep.id, a) : null;
  if (!here) return { rest: "", result: { say: answer(failed("Not sent"), { notes: [`This session is not shared with ${a.name}.`], next: step("share it", cmd(`share with ${a.name}`)) }) } };
  if (!text) return { rest: "", result: { say: `Type the text: ${cmd(`message ${a.name}: <text>`)}` } };
  app.chat.say(a, text, here.tag);
  return { rest: "", result: { status: "sent", to: a.name, say: answer(done(`Kept for ${a.name}`), { notes: ["The chat app gets it when it asks for news."] }) } };
}

/** One row for status: the chat apps of this session, each with its row. */
export async function chatStatusOf(session: string): Promise<string[]> {
  if (!usedChat()) return [];
  const e = await endpointById(session);
  if (!e) return [];
  const apps = await chatApps();
  const open = (e.chats ?? []).flatMap((id) => {
    const a = apps.find((x) => x.id === id);
    return a ? [`${a.name} (${rowLabel(chatRowOf(e, a)).toLowerCase()})`] : [];
  });
  return [...open, ...(await waitingHere(session)).map((w) => `${w.a.name} (${rowLabel(w.row).toLowerCase()}, ${NOT_YET})`)];
}

/** The names of the chat apps that each session is shared with: session id -> names. */
export async function chatsBySession(): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!usedChat()) return out;
  const apps = await chatApps();
  for (const e of await allEndpoints()) {
    const names = [...(e.chats ?? []).flatMap((id) => apps.find((a) => a.id === id)?.name ?? []), ...(await waitingHere(e.id)).map((w) => `${w.a.name} (${NOT_YET})`)];
    if (names.length && !e.parked) out.set(e.id, names);
  }
  return out;
}

/** One line for the start of a session and for "sessions": the chat apps that can write to it; null: none. */
export async function chatLine(session: string): Promise<string | null> {
  const names = await chatStatusOf(session);
  if (!names.length) return null;
  const one = names.length === 1 ? names[0]!.replace(/ \([^)]*\)$/, "") : "<name>";
  return `this session is shared with ${and(names)}. To stop it: ${cmd(`unshare ${one}`)}`;
}

/** A new conversation in a folder: the last one there was shared with these chat apps (their ids), and this one is shared with nobody. */
export async function chatNewsLine(ids: string[], short: boolean): Promise<string[]> {
  const apps = usedChat() ? [...(await chatApps()), ...(await waitingChats())].filter((a) => ids.includes(a.id)) : [];
  if (!apps.length) return [];
  const one = apps[0]!.name;
  return [short ? `new session, shared with nobody. To share it: ${cmd(`share with ${one}`)}` : `This new session is shared with nobody. To share it: ${cmd(`share with ${one}`)}`];
}
