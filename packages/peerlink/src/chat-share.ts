// A chat app as a sender in a session's share list. A connected chat app reaches no session; the person shares a session
// with it in that session, by the same line as for a person ("peerlink share with claude chat"), with one of the three rows:
//
//   Ask first      each message of the chat app waits for the person's yes
//   Always allow   the chat app may give work: done at once
//   It's me        the person's own chat app: as "Always allow", and the agent knows that its user writes
//
// In endpoints.json a session's chat apps stand beside its people (`chats`: app ids), and the row of each is in the same
// `rows` map as for a person, under the code that a chat app has as a sender ("mcp:<app id>"). The grant has the form of
// access.ts (branch access-rows): { row, since, key, by }. `key` is a mark of the app's key, so a new connection (a new
// key) gets no row; `by` is the helper that the person gave it in, so a strong row ends with the session.
//
// One hard rule: nothing from a chat app changes who has access. Only the person does, by a line that they type.
import { createHash } from "node:crypto";
import { chatKeyHash, chatNameTag, fromB64, lockChatName, type ChatRow } from "@peerlink/protocol";
import { UserError, nameMatches } from "./app.ts";
import { chatApps, chatCode, usedChat, type Connected } from "./chat-store.ts";
import { allEndpoints, endpointById, folderGone, isEndpointId, updateEndpoint, type Endpoint } from "./endpoints.ts";
import { normalizeName } from "./names.ts";
import { and, answer, done, failed, step } from "./say.ts";
import type { SessionApp } from "./session-app.ts";
import { isPerson, loadContacts, updateState } from "./store.ts";

/** A line that the person types. (One place for its form: the command names change.) */
export const cmd = (words: string): string => `peerlink ${words}`;

/** A grant of a strong row, in the form of access.ts. */
export interface ChatGrant {
  row: "always" | "me";
  /** When it was given: a message from before it asks first. */
  since: number;
  /** A mark of the app's key then: another key ends the grant. */
  key: string;
  /** The helper process that the person gave it in: a helper that starts later for the session does not have it. */
  by?: number;
}

/**
 * A chat app in the form of a sender with keys, for the code of the three rows: `grantOf(endpoint, chatKeys(app))` of
 * access.ts gives the same answer as chatGrantOf() here, when the endpoint's `shares` hold the codes of its `chats`.
 */
export const chatKeys = (a: { id: string; key: string }): { code: string; sign_pk: string; box_pk: string } => ({ code: chatCode(a.id), sign_pk: chatKeyHash(fromB64(a.key)), box_pk: "chat" });
/** (The formula of access.ts keyMark.) */
export const chatKeyMark = (a: { id: string; key: string }): string => {
  const k = chatKeys(a);
  return createHash("sha256").update(`${k.sign_pk}|${k.box_pk}`).digest("hex").slice(0, 16);
};

type Shared = Pick<Endpoint, "chats" | "rows" | "parked">;

/**
 * The grant that holds for this chat app in this session now, or null (Ask first). Fail closed: a session that is not
 * shared with it, a value this version does not know, a grant for another key, a grant of another helper.
 */
export function chatGrantOf(e: Shared | null | undefined, a: Connected, helper?: number): ChatGrant | null {
  const code = chatCode(a.id);
  const raw = e?.rows && Object.hasOwn(e.rows, code) ? (e.rows[code] as Partial<ChatGrant> | null) : null;
  if (!e || e.parked || !raw || typeof raw !== "object" || !e.chats?.includes(a.id)) return null;
  if ((raw.row !== "always" && raw.row !== "me") || typeof raw.since !== "number" || raw.key !== chatKeyMark(a)) return null;
  if (helper !== undefined && raw.by !== helper) return null;
  return { row: raw.row, since: raw.since, key: raw.key, ...(typeof raw.by === "number" ? { by: raw.by } : {}) };
}
export const chatRowOf = (e: Shared | null | undefined, a: Connected, helper?: number): ChatRow => chatGrantOf(e, a, helper)?.row ?? "ask";

/**
 * THE JOIN with the code of the three rows: the grant of the sender "mcp:<app>" in this session now, or null (asked
 * first). `helper`: the session's helper that asks (process.pid).
 */
export async function chatGrant(session: string, code: string, helper?: number): Promise<ChatGrant | null> {
  const a = (await chatApps()).find((x) => chatCode(x.id) === code);
  return a ? chatGrantOf(await endpointById(session), a, helper) : null;
}

/** What one message of a chat app may start: "allowed" under a strong row that was chosen before it, else "wait" (access.ts accessOfMessage). */
export async function chatAccess(session: string, code: string, at: number, helper?: number): Promise<{ access: "wait" | "allowed"; row?: "always" | "me" }> {
  const g = await chatGrant(session, code, helper);
  return g && at > g.since ? { access: "allowed", row: g.row } : { access: "wait" };
}

export const rowLabel = (r: ChatRow): string => (r === "always" ? "Always allow" : r === "me" ? "It's me" : "Ask first");

const ROW_TAIL = /(?:[\s,]+|^)(?:(?:with|as|for|and)\s+)?(ask(?:\s+(?:me\s+)?first)?|always(?:\s+allow(?:ed)?)?|(?:it'?s|it\s+is|that'?s|this\s+is)\s+me)(?:[\s,]+please)?[.!]*$/i;

/** "claude chat it's me", "sara and claude chat always allow": the names, and the row that the last words say (the words of access.ts rowWords). */
export function rowWords(rest: string): { names: string; row: ChatRow | null } {
  const m = ROW_TAIL.exec(rest.trim());
  if (!m) return { names: rest.trim(), row: null };
  if (/(?:^|\s)(?:not|never|no|without|don'?t|مش|بدون)$/i.test(rest.trim().slice(0, m.index).trim())) return { names: rest.trim(), row: null };
  const w = m[1]!.toLowerCase();
  return { names: rest.trim().slice(0, m.index).trim(), row: w.startsWith("ask") ? "ask" : w.startsWith("always") ? "always" : "me" };
}

// ---------------------------------------------------------------- the name that a chat app has for a session

/**
 * The names of all sessions that one chat app reaches. Two sessions never have one name for one chat app (the client does
 * not promise different names for all sessions): the later one gets a number.
 */
function namesFor(app: string, all: Endpoint[]): Map<string, string> {
  const out = new Map<string, string>();
  const taken = new Set<string>();
  for (const e of all.filter((x) => !x.parked && x.chats?.includes(app)).sort((x, y) => x.created_at - y.created_at || x.id.localeCompare(y.id))) {
    let name = e.name;
    for (let n = 2; taken.has(normalizeName(name)); n++) name = `${e.name.slice(0, 36)}-${n}`;
    taken.add(normalizeName(name));
    out.set(e.id, name);
  }
  return out;
}
/** The name of this session for one chat app. */
export const chatNameOf = (e: Endpoint, app: string, all: Endpoint[]): string => namesFor(app, all).get(e.id) ?? e.name;

/**
 * What the relay hears for one session, in the same request as its people ("set_shares"): the chat apps that it is shared
 * with, each with the name tag and the locked name. Both are made with the app's key, which the relay does not have.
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
    const [key, name] = [fromB64(a.key), chatNameOf(e, id, all)];
    return [{ app: id, tag: chatNameTag(key, name), label: lockChatName(key, name) }];
  });
}

/** The name tag that a message of this chat app for this session must have. Null: the session is not shared with it. */
export async function chatTagHere(session: string, a: Connected): Promise<{ tag: string; name: string } | null> {
  const all = await allEndpoints();
  const e = all.find((x) => x.id === session);
  if (!e || e.parked || !e.chats?.includes(a.id)) return null;
  const name = chatNameOf(e, a.id, all);
  return { tag: chatNameTag(fromB64(a.key), name), name };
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
 * Share this session with a chat app, with a row. "ask": a strong row of before ends. Returns what the server said:
 * `told` false: it hears it when this computer is online.
 */
export async function shareChat(app: SessionApp, a: Connected, row: ChatRow, session = app.session): Promise<{ told: boolean; full: boolean; gone: boolean }> {
  const code = chatCode(a.id);
  const before = await endpointById(session);
  const start = Date.now();
  const ep = await updateEndpoint(session, (e) => {
    e.chats = [...new Set([...(e.chats ?? []), a.id])];
    const rows = { ...(e.rows ?? {}) };
    if (row === "ask") delete rows[code];
    else rows[code] = { row, since: Date.now(), key: chatKeyMark(a), by: process.pid } satisfies ChatGrant;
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

/** A helper starts for a session: the strong rows of its chat apps ended with the helper of before. Their senders stay, and are asked first. */
export async function endChatRows(session: string): Promise<void> {
  const e = await endpointById(session);
  if (!e?.rows || !Object.entries(e.rows).some(([k, v]) => k.startsWith("mcp:") && (v as ChatGrant | null)?.by !== process.pid)) return;
  await updateEndpoint(session, (x) => {
    for (const [k, v] of Object.entries(x.rows ?? {})) if (k.startsWith("mcp:") && (v as ChatGrant | null)?.by !== process.pid) delete x.rows![k];
    if (x.rows && !Object.keys(x.rows).length) delete x.rows;
  });
}

// ---------------------------------------------------------------- the words

/** The answer after a share, by its row. `later`: the server did not hear it yet. */
export function sharedSay(name: string, row: ChatRow, later = false): string {
  const stop = step("stop it", cmd(`unshare ${name}`));
  const offline = later ? "It is told to the server when this computer is online." : null;
  if (row === "always") return answer(done(`${name} is always allowed in this session`), { notes: [`Your agent does at once what comes from ${name}. Commands too.`, offline ?? "It holds until this session ends."], next: stop });
  if (row === "me") return answer(done(`${name} is you in this session`), { notes: [`Your agent takes what comes from ${name} as written by you. Commands too.`, offline ?? "It holds until this session ends."], next: stop });
  return answer(done(`${name} can write to this session`), { notes: ["Ask first: each message waits for your yes.", offline], next: stop });
}

/** The three rows as one list, with the words for a chat app: the person chooses (a row number, or the list of the agent). */
export function rowChoice(session: string, names: string[]): Record<string, unknown> {
  const question = `How can ${and(names)} use "${session}"?`;
  const who = names.join(", ");
  return {
    say: question,
    choose: {
      question,
      multi: false,
      options: [
        { label: "Ask first: you see each message and say yes or no.", then: `share ${who} ask first` },
        { label: "Always allow: the chat app may give work. Done at once, commands too.", then: `share ${who} always allow` },
        { label: "It's me: my own chat app. As row 2, and my agent knows it is me.", then: `share ${who} it's me` },
      ],
    },
  };
}

const rowQuestion = (name: string, session: string, row: ChatRow): string =>
  row === "always"
    ? `Always allow ${name} in "${session}"? Your agent then does at once what comes from it. Commands too.`
    : row === "me"
      ? `Is ${name} you in "${session}"? Your agent then takes what comes from it as written by you. Commands too.`
      : `Share "${session}" with ${name}? It can then write to this session, and you are asked first for each message.`;

export const NONE_CONNECTED = (): string => answer(failed("No chat app is connected yet"), { notes: ["You connect a chat app one time. Then you share any session with it."], next: step("connect one", cmd("mcp start")) });

/** The words of an agent that mean the person's own other session of that agent ("claude" alone is never the chat app). */
const AGENT_WORDS = ["claude", "codex", "opencode", "antigravity"];

/** One line under an answer about an own session: the chat app with a name like it is another thing. */
export async function chatHint(names: string): Promise<string | null> {
  if (!usedChat()) return null;
  const word = AGENT_WORDS.find((w) => normalizeName(rowWords(names).names) === w);
  const a = word ? (await chatApps()).find((x) => normalizeName(x.name).startsWith(`${word} chat`)) : undefined;
  return a ? `For your chat app: ${cmd(`share with ${a.name}`)}` : null;
}

interface Named {
  /** The chat apps that the words name. */
  apps: Connected[];
  /** The other names of the line (people, own sessions): the code for people takes them. */
  rest: string[];
  /** A name that means a chat app, and no such chat app is connected. */
  missing: string | null;
}

/**
 * Which chat apps a line names. A chat app's exact name; the words "chat" and "mcp" while exactly one chat app is
 * connected. A contact or an own session with that exact name wins, as before. A name that ends with "chat" and that
 * nothing has: `missing`.
 */
async function named(app: SessionApp, words: string): Promise<Named> {
  const apps = usedChat() ? await chatApps() : [];
  const contacts = (await loadContacts()).filter((c) => !c.blocked);
  const out: Named = { apps: [], rest: [], missing: null };
  const whole = words.trim();
  // (A chat app's name has a space in it: the whole line first, then its parts.)
  const parts = apps.some((a) => normalizeName(a.name) === normalizeName(whole)) ? [whole] : whole.split(/\s*,\s*|\s+and\s+/i).map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    const n = normalizeName(part.replace(/^(?:my|the)\s+/i, ""));
    const exact = apps.filter((a) => normalizeName(a.name) === n);
    if (exact.length === 1) {
      out.apps.push(exact[0]!);
      continue;
    }
    const other = nameMatches(contacts, part).exact.length > 0 || (isEndpointId(app.session) && (await app.localLink(part).catch(() => null)) !== null);
    if (other) {
      out.rest.push(part);
      continue;
    }
    if (n === "chat" || n === "mcp" || n === "chat app") {
      if (apps.length === 1) out.apps.push(apps[0]!);
      else out.missing = part;
      continue;
    }
    if (/(?:^| )chat(?:[ -]\d+)?$/.test(n)) out.missing = part;
    else out.rest.push(part);
  }
  return out;
}

const notConnected = (said: string, apps: Connected[], changed: string): string =>
  !apps.length
    ? NONE_CONNECTED()
    : /^(?:chat|mcp|chat app)$/.test(normalizeName(said))
      ? answer(`${apps.length} chat apps are connected`, { notes: [`${changed} Type the name of one: ${and(apps.map((a) => a.name))}.`] })
      : answer(failed(`No chat app with the name ${said} is connected`), { notes: [`${changed} Connected: ${and(apps.map((a) => a.name))}.`], next: step("connect one more", cmd("mcp start")) });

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
  if (first !== "share" && first !== "unshare" && first !== "message") return null;
  if (first === "message") return writeFirst(app, rawRest);
  const inSession = isEndpointId(app.session);
  const ep = inSession ? await endpointById(app.session) : null;
  const apps = usedChat() ? await chatApps() : [];
  // No name: one list, the contacts first, then the chat apps with the words "chat app".
  if (!rest.trim() || /^again$/i.test(rest.trim())) {
    if (!ep || !apps.length) return null;
    const contacts = (await loadContacts()).filter((c) => !c.blocked);
    if (first === "unshare") {
      const mine = apps.filter((a) => ep.chats?.includes(a.id));
      if (!mine.length) return null;
      const people = contacts.filter((c) => ep.shares.some((code) => isPerson(c, code)));
      const question = "Stop sharing this session with whom?";
      return { rest: "", result: { say: question, choose: { question, multi: false, options: [...people.slice(0, 14).map((c) => ({ label: c.name, then: `unshare ${c.name.toLowerCase()}` })), ...mine.map((a) => ({ label: `${a.name}   chat app`, then: `unshare ${a.name}` }))] } } };
    }
    const open = [...contacts.filter((c) => !ep.shares.includes(c.code)).slice(0, 14).map((c) => ({ label: c.name, then: `share ${c.name.toLowerCase()}` })), ...apps.filter((a) => !ep.chats?.includes(a.id)).map((a) => ({ label: `${a.name}   chat app`, then: `share ${a.name}` }))];
    if (!open.length) return null;
    const question = `Share "${ep.name}" with whom?`;
    return { rest: "", result: { say: question, choose: { question, multi: true, options: open } } };
  }
  const said = first === "share" ? rowWords(rest) : { names: rest.trim(), row: null };
  const n = await named(app, said.names);
  if (!n.apps.length && !n.missing) return null;
  const back = n.rest.length ? `${n.rest.join(", ")}${said.row ? ` ${rowLabel(said.row).toLowerCase()}` : ""}` : "";
  if (n.missing && !n.apps.length) return { rest: back, result: { say: notConnected(n.missing, apps, first === "share" ? "Nothing was shared." : "Nothing was changed.") } };

  if (first === "unshare") {
    const a = n.apps[0]!;
    // In a terminal: the share ends in every session, open or closed. This is the way to take a closed session out of the chat app's list.
    if (!ep) {
      const reached = (await reachOf(a)).map((r) => r.name);
      const sessions = (await allEndpoints()).filter((e) => e.chats?.includes(a.id));
      for (const e of sessions) await unshareChat(app, a, e.id);
      return { rest: back, result: { say: reached.length ? answer(done(`${a.name} cannot write to ${and(reached)} any more`), { notes: ["It reaches no session now."], next: step("disconnect it too", cmd(`mcp stop ${a.name}`)) }) : `${a.name} could not write to a session of yours anyway` } };
    }
    const had = await unshareChat(app, a);
    const still = (await reachOf(a)).map((r) => r.name);
    return {
      rest: back,
      result: {
        say: had ? answer(done(`${a.name} cannot write to this session any more`), { notes: [still.length ? `It still reaches ${and(still)}.` : "It reaches no session now."], next: step("disconnect it everywhere", cmd(`mcp stop ${a.name}`)) }) : `${a.name} could not write to this session anyway`,
      },
    };
  }

  // share
  const names = n.apps.map((a) => a.name);
  if (!ep) return { rest: back, result: { say: `Type this in the session that ${and(names)} must reach.` } };
  // No row said: the person chooses one of the three. The list changes nothing.
  if (!said.row) return { rest: back, result: rowChoice(ep.name, names) };
  const row = said.row;
  const run = async (): Promise<Record<string, unknown>> => {
    const lines: string[] = [];
    for (const a of n.apps) {
      const r = await shareChat(app, a, row);
      if (r.full) lines.push(answer(failed(`${a.name} reaches 50 sessions, the most`), { notes: ["Nothing was shared."], next: step("end one, type in it", cmd(`unshare ${a.name}`)) }));
      else if (r.gone) lines.push(answer(failed(`${a.name} is not connected any more`), { notes: ["Nothing was shared."], next: step("connect a chat app", cmd("mcp start")) }));
      else lines.push(sharedSay(a.name, row, !r.told));
    }
    return { say: lines.join("\n\n") };
  };
  // The agent called this: a share, and a strong row, are the person's own choice. Back to "Ask first" takes something away: no question.
  const taking = row === "ask" && n.apps.every((a) => ep.chats?.includes(a.id));
  // An agent that does not tell peerlink what the person types: nobody can check who chooses a strong row there.
  if (!typed && row !== "ask" && !app.seesPrompts())
    throw new UserError(`This agent does not tell peerlink what you type, so peerlink cannot be sure who chooses this row. Nothing was shared. To share with Ask first: ${cmd(`share with ${names[0]} ask first`)}`);
  const result = typed || taking ? await run() : await app.whenAsked({ what: n.apps.map((a) => rowQuestion(a.name, ep.name, row)).join(" "), shows: [...names, ep.name], wish: { act: "open", who: names } }, run);
  return { rest: back, result };
}

/** "message claude chat: the build is done": the session writes first. Only from a session that is shared with that chat app. */
async function writeFirst(app: SessionApp, raw: string): Promise<ChatWords | null> {
  const m = /^([^:\n]{1,60}):\s*([\s\S]*)$/.exec(raw.trim());
  if (!m || !usedChat()) return null;
  const n = await named(app, m[1]!);
  if (n.apps.length !== 1 || n.rest.length) return null;
  const a = n.apps[0]!;
  app.assertUserTurn(`a message to ${a.name}`);
  const text = m[2]!.trim();
  const ep = isEndpointId(app.session) ? await endpointById(app.session) : null;
  if (!ep?.chats?.includes(a.id)) return { rest: "", result: { say: answer(failed("Not sent"), { notes: [`This session is not shared with ${a.name}.`], next: step("share it", cmd(`share with ${a.name}`)) }) } };
  if (!text) return { rest: "", result: { say: `Type the text: ${cmd(`message ${a.name}: <text>`)}` } };
  app.chat.say(a, text);
  return { rest: "", result: { status: "sent", to: a.name, say: answer(done(`Kept for ${a.name}`), { notes: ["The chat app gets it when it asks for news. It is gone when this session ends."] }) } };
}

/** One row for status: the chat apps of this session, each with its row. */
export async function chatStatusOf(session: string): Promise<string[]> {
  if (!usedChat()) return [];
  const e = await endpointById(session);
  if (!e?.chats?.length) return [];
  const apps = await chatApps();
  return e.chats.flatMap((id) => {
    const a = apps.find((x) => x.id === id);
    return a ? [`${a.name} (${rowLabel(chatRowOf(e, a)).toLowerCase()})`] : [];
  });
}

/** The names of the chat apps that each session is shared with: session id -> names. */
export async function chatsBySession(): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!usedChat()) return out;
  const apps = await chatApps();
  for (const e of await allEndpoints()) {
    const names = (e.chats ?? []).flatMap((id) => apps.find((a) => a.id === id)?.name ?? []);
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
  const apps = usedChat() ? (await chatApps()).filter((a) => ids.includes(a.id)) : [];
  if (!apps.length) return [];
  const [who, one] = [and(apps.map((a) => a.name)), apps[0]!.name];
  return [short ? `new session, shared with nobody. To share it: ${cmd(`share with ${one}`)}` : `The last session here was shared with ${who}. This one is shared with nobody. To share it: ${cmd(`share with ${one}`)}`];
}
