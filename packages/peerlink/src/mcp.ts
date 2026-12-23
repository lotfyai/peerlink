// "peerlink mcp": connect a chat app (Claude, ChatGPT and others) ONE time. After that the person adds nothing in the chat
// app again: they share a session with it in that session, like with a person ("peerlink share with claude chat",
// chat-share.ts), and the chat app names the session in each message.
//
//   peerlink mcp start          a fresh address, for one chat app, one sign-in, in the next 24 hours
//   peerlink mcp start it's me  the same, and the first app that signs in gets the session where this was typed, with that row
//   peerlink mcp start mostafa  a connection with a name, mostly for another person: the same line again shows its link again
//   peerlink mcp                the chat apps, connected or not yet, and the sessions of each
//   peerlink mcp stop <name>    disconnect one, everywhere
//
// An address takes one sign-in, for ever: a copy of it opens nothing after that. A connected chat app reaches no session
// until the person shares one with it. The one door with no end-to-end encryption: a chat app cannot encrypt. The chat
// server sees a text for the time of one request, then it is sealed for this computer; nothing is stored there.
import { chatAppName, claudeLink, CHAT_NAME_MAX, CHAT_PROTOCOL, CHAT_START_MS, chatHash, checkChatConnected, fromB64, lockChatFirst, toB64url, type ChatRow } from "@peerlink/protocol";
import { randomBuf } from "@peerlink/protocol/sodium";
import { UserError } from "./app.ts";
import { changeChat, chatApps, choose, chosenFor, forgetAllChat, freeChatName, isWaiting, loadChat, noteNames, takeOldFile, usedChat, waitingChats, type Connected, type FirstShare, type Waiting } from "./chat-store.ts";
import { CHAT_RISK, cmd, dropUnknownChats, forgetChatApp, NOT_YET, reachOf, rowChoice, rowLabel, rowWords, shareChat } from "./chat-share.ts";
import { addrIn, chooseHere, chosenNow, reaches, tellFirst } from "./chat-wait.ts";
import { copyToClipboard } from "./clipboard.ts";
import { allEndpoints, cleanSessionName, endpointById, isEndpointId } from "./endpoints.ts";
import { normalizeName } from "./names.ts";
import { RelayCallError } from "./relay-client.ts";
import { ago, and, answer, count, done, failed, step, type Row } from "./say.ts";
import type { SessionApp } from "./session-app.ts";
import { loadContacts, loadState } from "./store.ts";
import { SETUP_LINE } from "./version.ts";

/** The chat server of peerlink's own relay. Another relay says its own. */
const CHAT_SERVERS: Record<string, string> = { "https://relay.peerlink-cli.com": "https://chat.peerlink-cli.com" };
/** A start soon after a connect says who came in (somebody else can have been faster with the address). */
const JUST_NOW_MS = 30 * 60_000;

export const NO_ENCRYPTION = "Not end-to-end encrypted: our server and the chat company can read it.";
const OFF = "This peerlink server has no chat apps.";

const request = async (app: SessionApp, op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  if (!app.conn) throw new UserError(`peerlink is not set up yet. Run in a terminal: ${SETUP_LINE}`);
  return (await app.conn.request(op, args)) as Record<string, unknown>;
};
const offline = (e: unknown): boolean => e instanceof RelayCallError && (e.code === "disconnected" || e.code === "timeout" || e.code === "offline");

// ---------------------------------------------------------------- peerlink mcp ...

/**
 * `rest`: the words after "mcp". `typed`: the person typed them. Connecting needs the person; disconnecting and looking do not
 * (taking access away is always possible).
 */
export async function mcpCommand(app: SessionApp, rest: string, typed: boolean): Promise<Record<string, unknown>> {
  const words = rest.trim().replace(/\s+/g, " ");
  const [first = "", ...more] = words.split(" ");
  if (!words || /^(?:list|status)$/i.test(words)) return report(app);
  app.assertUserTurn("mcp");
  if (/^(?:stop|off|close|end|disconnect)$/i.test(first)) return stop(app, more.join(" "));
  if (/^rename$/i.test(first)) return rename(app, more.join(" "));
  const said = rowWords(words);
  const row = said.row;
  // The words of the version before that changed the row of a session's chat apps: the row is chosen at the share now.
  if (row && !said.names) {
    const one = (await chatApps())[0]?.name ?? "<name>";
    return { say: answer("The row is chosen when you share", { next: step("choose it", cmd(`share with ${one} ${rowLabel(row).toLowerCase()}`)) }) };
  }
  if (/^(?:start|on|open|connect)$/i.test(first)) {
    // "mcp start mostafa it's me": the words between "start" and the row are the name of this connection.
    const name = typedName(said.names.split(" ").slice(1).join(" "));
    const line = startLine(name, row);
    const no = name ? await nameProblem(name) : null;
    if (no) return { status: "not_done", say: no };
    if (!isEndpointId(app.session)) return { say: `Type this in a coding session: ${line}` };
    if (!app.seesPrompts()) throw new UserError(noPrompts());
    // The address lets one chat app in, and with a row it shares this session: it is shown only where the person alone
    // reads it, never to the model (M4 of the sixth review). So only the person's own typed line makes one, and no call
    // of the agent: also not after a yes (that answer would go to the model).
    const where = personOnly(app, typed, row, name);
    return where === true ? start(app, row, name) : { status: "not_done", say: where };
  }
  // "mcp mostafa": the name alone. Its link again while it waits, else what it reaches.
  const known = normalizeName(typedName(words));
  if (known && (await waitingChats()).some((a) => normalizeName(a.name) === known)) return mcpCommand(app, `start ${words}`, typed);
  if (known && usedChat() && (await chatApps()).some((a) => normalizeName(a.name) === known)) return report(app);
  return { say: `Type ${cmd("mcp start <name>")} or ${cmd("mcp stop <name>")}` };
}

/**
 * "share a chat app [name] [row]": the row "a chat app" of the share list. A share that makes the connection on its way
 * (owner, 2026-12-23: the row must stay a share, and not turn into another command): the name, then the permission, then
 * the link. A name that exists already is that chat app. null: another line.
 */
export async function shareNewChat(app: SessionApp, rest: string, typed: boolean): Promise<{ result: Record<string, unknown> } | { known: string } | null> {
  const m = /^(?:an?|another|a\s+new|new)\s+chat\s?app\b[\s:]*(.*)$/i.exec(rest.trim());
  if (!m) return null;
  const said = rowWords(m[1]!.trim());
  // (No row in the words: `names` is all of them.)
  const words = said.names.trim();
  const name = /^(?:my|mine|my own|me|own)$/i.test(words) ? "" : typedName(words);
  const n = normalizeName(name);
  const tail = said.row ? ` ${rowLabel(said.row).toLowerCase()}` : "";
  if (n && usedChat() && [...(await chatApps()), ...(await waitingChats())].some((a) => normalizeName(a.name) === n)) return { known: `${name}${tail}` };
  const no = name ? await nameProblem(name) : null;
  if (no) return { result: { status: "not_done", say: no } };
  if (!isEndpointId(app.session)) return { result: { say: `Type this in the session that ${name || "the chat app"} must reach.` } };
  if (said.row) return { result: await mcpCommand(app, `start ${name}${tail}`, typed) };
  // (The line of each row stays a share too: the person sees it in their window.)
  const r = rowChoice(app.sessionLabel, [name || "your chat app"], (row) => `share a chat app ${name || "my own"} ${rowLabel(row).toLowerCase()}`);
  if (!name) r.say = `${String(r.say)}\n  For another person: ${cmd("share a chat app <name>")}`;
  if (!typed) await app.listFromAgent(r, true);
  return { result: r };
}

const startLine = (name: string, row: ChatRow | null): string => cmd(`mcp start${name ? ` ${name}` : ""}${row ? ` ${rowLabel(row).toLowerCase()}` : ""}`);

/** The words for the chat apps themselves name no connection ("mcp start claude"): then the name comes from the app's host. */
const APP_WORDS = /^(?:claude|chat ?gpt|gpt|openai|gemini|copilot|grok|mistral|chat|mcp|chat app)(?: ?ai| chat)?$/;
const typedName = (words: string): string => {
  const n = cleanSessionName(words.replace(/^(?:named?|called|for)\s+/i, "").replace(/^["'“”]+|["'“”]+$/g, ""));
  return APP_WORDS.test(normalizeName(n)) ? "" : n;
};
/** Words that a line about connections reads as something else: a connection with that name could never be named. */
const NO_NAME = /^(?:all|none|no name|again|list|status|start|on|open|connect|stop|off|close|end|disconnect|rename|with|to|webhook|session|me|ask|read|read only|always|yes|no|\d+)$/;

/**
 * Why a connection cannot have this name, or null. `but`: the connection that gets it by a rename (its own old name is
 * free, and a name that waits for its sign-in is taken; a start with such a name shows its link again).
 */
async function nameProblem(name: string, but = ""): Promise<string | null> {
  const n = normalizeName(name);
  if (name.length > CHAT_NAME_MAX) return answer(failed("This name is too long"), { notes: [`At most ${CHAT_NAME_MAX} signs.`] });
  if (NO_NAME.test(n)) return answer(failed(`"${name}" cannot be a name`), { notes: ["peerlink reads this word as a command."] });
  const same = (x: string): boolean => normalizeName(x) === n;
  const person = (await loadContacts()).find((c) => same(c.name));
  if (person) return answer(failed(`${person.name} is a contact, so a chat app cannot have that name`), { notes: ["Choose another one, for example with the word chat."] });
  if ((await allEndpoints()).some((e) => !e.parked && same(e.name))) return answer(failed(`Your session "${name}" has this name already`), { notes: ["Choose another one."] });
  const other = Object.entries((await loadChat()).apps).find(([id, a]) => id !== but && a.key && !a.stopped && same(a.name));
  if (other) return answer(failed(`${other[1].name} is connected already`), { notes: ["Choose another name, or disconnect that one first."], next: step("disconnect it", cmd(`mcp stop ${other[1].name}`)) });
  const waits = but ? (await waitingChats()).find((a) => a.id !== but && same(a.name)) : undefined;
  if (waits) return answer(failed(`${waits.name} has a link that waits already`), { notes: ["Choose another name, or end that link first."], next: step("end it", cmd(`mcp stop ${waits.name}`)) });
  return null;
}

const noPrompts = (): string => answer(failed("Nothing was opened"), { notes: ["Connect a chat app in Claude Code, Codex, Antigravity or OpenCode."] });

/** Every answer of peerlink goes to the model of this agent, also of a line that the person typed. */
const agentReads = (app: SessionApp): boolean => app.agentOfNow === "opencode";

/**
 * Where the answer of "mcp start" goes, by the place (root.mjs: what each place can show). true: only the person reads it;
 * else the answer that says what the person types, and where. The answer of a line that a hook took from the person's own
 * prompt (Claude Code, Codex, Antigravity: app.promptRun) is shown to the person and never to the model. OpenCode has no
 * such place: every answer of peerlink goes to its model, also of a line that the person typed. There no row hangs on the
 * address (`seen` in chat-store.ts): as a copy that somebody else is faster with, the app is in, with no session, and the
 * person sees who came in. The row that they chose is kept, and the line that gives it comes after the sign-in.
 */
function personOnly(app: SessionApp, typed: boolean, row: ChatRow | null, name: string): true | string {
  const line = startLine(name, row);
  if (typed && app.promptRun) return true;
  if (typed && agentReads(app)) return true;
  return answer(failed("Nothing was opened"), {
    notes: [typed ? "Type the line alone, as the first thing of a prompt." : "The address shows only to the user, never to an agent."],
    next: step("do it, the user types", line),
  });
}

/** "peerlink mcp": who is connected, which sessions each one reaches, and when it was used. */
async function report(app: SessionApp): Promise<Record<string, unknown>> {
  if (app.outsideTurn) return { say: answer("Your chat apps are not shown here", { notes: ["A message from outside started this turn."] }) };
  const apps = usedChat() ? await chatApps() : [];
  await noteNames().catch(() => {});
  const named = await waitingChats();
  const fresh = await waitingCodes();
  const codes = await Promise.all(
    fresh.map(async ([id, a]) => {
      const list = (await chosenNow({ ...a, id, name: a.called ?? "", waits: true })).filter((s) => !s.parked);
      return [a.called ?? "no name", `${list.length ? list.map((s) => `${s.name} (${rowLabel(s.row).toLowerCase()})`).join(", ") : "no session"}   link works until ${clock(a.until)}`] as const;
    }),
  );
  const waiting = codes.length ? [{ title: "Not connected yet", rows: codes }] : [];
  const next = named.length ? step("see a link again", cmd(`mcp start ${named[0]!.name}`)) : step("connect one", cmd("mcp start <name>"));
  if (!apps.length) return { say: answer("No chat app is connected", { groups: waiting, next }) };
  const used = await lastUses(app);
  const here = isEndpointId(app.session) ? { session: app.session, helper: process.pid } : undefined;
  const rows = await Promise.all(
    apps.map(async (a) => {
      const reach = await reachOf(a, here);
      const last = used.get(a.id);
      return [a.name, `${reach.length ? reach.map((r) => `${r.name} (${rowLabel(r.row).toLowerCase()})`).join(", ") : "no session"}${last === undefined ? "" : `   ${last ? `used ${ago(last)}` : "never used"}`}${ownName(a) ? `   ${a.host}` : ""}`] as const;
    }),
  );
  return { say: answer(`${count(apps.length, "chat app")} ${apps.length === 1 ? "is" : "are"} connected`, { groups: [{ title: "Chat apps", rows }, ...waiting], next: named.length ? next : step("connect one more", cmd("mcp start <name>")) }) };
}

/** Does the name come from the person? Then the list also says where the app is (else the name says it). */
const ownName = (a: Pick<Connected, "name" | "host">): boolean => a.name.replace(/-\d+$/, "") !== chatAppName(a.host, a.host === "an app on this computer");

/** The line that connects this chat app again, with the name that the person gave it. */
const startAgain = (a: Pick<Connected, "name" | "host">): string => startLine(a.name && ownName(a) ? a.name : "", null);

/** The addresses of a start that nobody used yet, and that still let an app in: one for each name. */
const waitingCodes = async () => Object.entries((await loadChat()).apps).filter(([, a]) => !a.key && !a.stopped && a.until > Date.now());

/** The time of day; for the next day with that word ("tomorrow 14:05"): an address waits up to 24 hours. */
export const clock = (t: number, now = Date.now()): string => `${new Date(t).toDateString() === new Date(now).toDateString() ? "" : "tomorrow "}${new Date(t).toTimeString().slice(0, 5)}`;

/** When the server saw each chat app last (0: never used). With no answer in 2 seconds: none. */
async function lastUses(app: SessionApp): Promise<Map<string, number>> {
  const used = new Map<string, number>();
  if (app.conn?.state !== "online") return used;
  const r = (await Promise.race([app.conn.request("mcp_list", { v: CHAT_PROTOCOL }).catch(() => null), new Promise<null>((d) => setTimeout(() => d(null), 2000).unref())])) as { apps?: Array<{ app: string; last: number }> } | null;
  for (const a of r?.apps ?? []) used.set(a.app, a.last);
  return used;
}

const chatBase = (app: SessionApp, said: unknown): string | undefined => process.env.PEERLINK_CHAT_URL || CHAT_SERVERS[app.identity.relay ?? ""] || (typeof said === "string" ? said : undefined);
const validBase = (chat: string | undefined): chat is string => !!chat && /^(?:https:\/\/[a-z0-9.-]+(?::\d+)?|http:\/\/(?:127\.0\.0\.1|localhost):\d+)$/i.test(chat);

/**
 * A fresh address for one chat app, for 24 hours. `row`: the first app that signs in also gets this session, with that row.
 * `name`: what the person calls this connection. One address waits for each name (and one with no name). The same name
 * again shows the same link (it was sent already, so it must not die with no word); a start with no name makes a new one.
 */
async function start(app: SessionApp, row: ChatRow | null, name: string): Promise<Record<string, unknown>> {
  if (!app.seesPrompts()) throw new UserError(noPrompts());
  const again = name ? (await waitingChats()).find((a) => normalizeName(a.name) === normalizeName(name) && addrIn(a.url)) : undefined;
  if (again) {
    // (The agent reads it now: no row hangs on it from here on.)
    if (agentReads(app) && !again.seen) {
      await changeChat((f) => {
        const a = f.apps[again.id];
        if (!a || a.key) return;
        const list = chosenFor(a);
        choose(a, []);
        a.seen = 1;
        choose(a, list);
      });
      await tellFirst(app, again.id);
    }
    if (row) await chooseHere(app, again, app.session, row);
    const now = (await waitingChats()).find((a) => a.id === again.id);
    if (now) return startScreen(app, now, true);
  }
  const apps = usedChat() ? await chatApps() : [];
  const [addr, id] = [toB64url(randomBuf(16)), toB64url(randomBuf(16))];
  const seen = agentReads(app);
  const until = Date.now() + CHAT_START_MS;
  // Here first: syncChat of another window closes an address at the server that this computer does not know.
  const keep: string[] = [];
  await changeChat((f) => {
    keep.length = 0;
    for (const [k, a] of Object.entries(f.apps)) {
      if (a.key) continue;
      if (a.until > Date.now() && normalizeName(a.called ?? "") !== normalizeName(name)) keep.push(k);
      else delete f.apps[k];
    }
    f.apps[id] = { url: "", name: "", ...(name ? { called: name } : {}), host: "", key: "", at: Date.now(), until, opener: app.session, ...(seen ? { seen: 1 } : {}) };
    if (row) choose(f.apps[id]!, [{ session: app.session, row }]);
  });
  const undo = () => changeChat((f) => void delete f.apps[id]);
  let chat: string | undefined;
  try {
    const r = await request(app, "mcp_open", { app: id, hash: chatHash(addr), session: app.session, v: CHAT_PROTOCOL, ...(keep.length ? { keep } : {}), ...((row && !seen) || name ? { first: lockChatFirst(addr, { ...(row && !seen ? { session: app.sessionLabel, row } : {}), ...(name ? { name } : {}) }) } : {}) });
    // A server from before (one address for each session) took this as its own kind of start: close that again. It has no chat apps of this kind.
    if (r.v !== CHAT_PROTOCOL) {
      await undo();
      await request(app, "mcp_close", { session: app.session }).catch(() => {});
      throw new UserError(answer(failed("Nothing was opened"), { notes: [OFF] }));
    }
    chat = chatBase(app, r.chat);
  } catch (e) {
    await undo();
    if (e instanceof RelayCallError && (e.code === "mcp_off" || /does not know|unknown op|is not valid/.test(e.message))) throw new UserError(answer(failed("Nothing was opened"), { notes: [OFF] }));
    // (A server whose chat part is older than this peerlink: it takes no proof of a sign-in.)
    if (e instanceof RelayCallError && e.code === "old_helper") throw new UserError(answer(failed("Nothing was opened"), { notes: ["This peerlink server has an older version of chat apps."] }));
    if (e instanceof RelayCallError && e.code === "rate_limited" && /chat apps/.test(e.message)) throw new UserError(answer(failed("Nothing was opened"), { notes: [`${apps.length} chat apps are connected, the most for one account.`], next: step("disconnect one", cmd("mcp stop <name>")) }));
    throw e;
  }
  if (!validBase(chat)) {
    await undo();
    await request(app, "mcp_close", { app: id }).catch(() => {});
    throw new UserError(answer(failed("Nothing was opened"), { notes: [OFF] }));
  }
  const url = `${chat}/m/${addr}`;
  await changeChat((f) => {
    if (f.apps[id]) f.apps[id]!.url = url;
  });
  const a = (await loadChat()).apps[id];
  if (!a) throw new UserError(answer(failed("Nothing was opened"), { notes: ["It was ended in another window."] }));
  return startScreen(app, { ...a, id, name, waits: true }, false);
}

/** The screen of an address that waits: what to send or type, who it lets in, and what that app gets. `again`: it was shown before. */
async function startScreen(app: SessionApp, a: Waiting, again: boolean): Promise<Record<string, unknown>> {
  const [name, url, addr] = [a.name, a.url, addrIn(a.url)];
  const chat = url.slice(0, url.indexOf("/m/"));
  const apps = usedChat() ? await chatApps() : [];
  // The one-time code of the shared address (the directory listings of Claude and ChatGPT): the person types it at the
  // sign-in. A chat server that does not answer: the person's own address, as before.
  const code = await codeFor(chat, addr);
  const shared = `${chat}/mcp`;
  // A connection with a name is mostly for another person: they get one link, whose page says what to do.
  const copied = await copyToClipboard(name ? url : (code ?? url));
  // (The name in Claude's dialog is the account, never a session: one connector reaches every session that is shared with it.)
  const account = (await loadState()).username ?? "";
  // Somebody else can have been faster with the address of the last start: who connected a short time ago?
  const recent = apps.filter((x) => Date.now() - (x.connected ?? 0) < JUST_NOW_MS).sort((x, y) => (y.connected ?? 0) - (x.connected ?? 0))[0];
  const gets = (await chosenNow(a)).filter((s) => !s.parked);
  const me = gets.some((s) => s.row === "me");
  // The facts as rows; the one line under them is the security fact (no end-to-end encryption).
  const rows: Row[] = [
    ...(name
      ? ([
          // (The link is the MCP address itself; a browser gets a page with the steps. The owner read it as "not MCP".)
          ["Send this MCP link", url],
          ["They can", "open it, or add it as an MCP server in their app"],
          ["Or this code", code && `${code}   (with peerlink from Claude's directory)`],
        ] as Row[])
      : code
      ? ([
          ["Code", code],
          ["In Claude", claudeLink(shared, account)],
          ["In ChatGPT", `chatgpt.com/plugins > + > Add custom MCP server: ${shared}`],
        ] as Row[])
      : ([
          ["Address", url],
          ["In Claude", claudeLink(url, account)],
          ["In ChatGPT", "chatgpt.com/plugins > + > Add custom MCP server"],
        ] as Row[])),
    ["It lets in", `one chat app, ${again ? `until ${clock(a.until)}: the same link as before` : `${name ? "" : "one time, "}for 24 hours. Keep one session open`}`],
    gets.length
      ? [a.seen ? "You chose" : "It gets", gets.map((s) => `"${s.name}" (${name && s.row === "me" ? "as you: only for your own app" : rowLabel(s.row)})`).join(", ")]
      : ["It reaches", name ? "no session until you share one" : "no session until you share one with it"],
    ["The agent", a.seen && gets.length ? "read this link, so you say your choice once more after the sign-in" : null],
    // (The person who types the line alone finds here how a connection gets a name; "It's me" is only for their own app.)
    ["With a name", name || me ? null : `${startLine("<name>", gets[0]?.row ?? null)}   (for another person)`],
    ["Last sign-in", recent ? `${recent.name}, ${Math.max(1, Math.round((Date.now() - (recent.connected ?? 0)) / 60_000))} min ago. Not ${ownName(recent) ? recent.name : "you"}? ${cmd(`mcp stop ${recent.name}`)}` : null],
  ];
  const head = name ? `${name} can connect a chat app now${copied ? `   ${done("link copied")}` : ""}` : `Add peerlink in your chat app${copied ? `   ${done(code ? "code copied" : "address copied")}` : ""}`;
  return { say: answer(head, { facts: rows, notes: [NO_ENCRYPTION], ...(name && !gets.length ? { next: step("choose what it can do here", cmd(`share ${name}`)) } : {}) }) };
}

/** The chat server's one-time code for a new address (8 signs, XXXX-XXXX), or null when it does not give one. */
async function codeFor(chat: string, addr: string): Promise<string | null> {
  try {
    const r = await fetch(`${chat}/code`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ addr }), signal: AbortSignal.timeout(8000) });
    const j = (await r.json().catch(() => null)) as { code?: unknown } | null;
    return r.ok && typeof j?.code === "string" && /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(j.code) ? j.code : null;
  } catch {
    return null;
  }
}

/** Tell the chat server to delete the sign-in records of an address that was stopped. false: it did not answer (the address waits for the next try). */
async function endAddress(url: string): Promise<boolean> {
  if (!/^https?:\/\/[^/]+\/m\/[A-Za-z0-9_-]{22}$/.test(url)) return true;
  try {
    const r = await fetch(`${url}/end`, { method: "POST", signal: AbortSignal.timeout(8000) });
    await r.body?.cancel().catch(() => {});
    return r.ok;
  } catch {
    return false;
  }
}

/** The addresses whose sign-in records are still at the chat server: try again. */
async function endWaiting(): Promise<void> {
  const waiting = (await loadChat()).ended ?? [];
  if (!waiting.length) return;
  const gone: string[] = [];
  for (const url of waiting) if (await endAddress(url)) gone.push(url);
  if (gone.length) await changeChat((f) => void (f.ended = (f.ended ?? []).filter((u) => !gone.includes(u))));
}

/** Disconnect one chat app, everywhere: at the server, in every session's list, and its sign-in records at the chat server. */
async function disconnect(app: SessionApp, a: Connected): Promise<{ reached: string[]; told: boolean }> {
  // The computer refuses the app from this moment, whatever the server says.
  await changeChat((f) => {
    if (f.apps[a.id]) f.apps[a.id]!.stopped = Date.now();
  });
  const reached = await forgetChatApp(app, a.id);
  let told = false;
  try {
    await request(app, "mcp_close", { app: a.id });
    told = true;
  } catch (e) {
    if (!offline(e) && !(e instanceof UserError)) throw e;
  }
  if (told) {
    // The server does not know the address any more: now the chat server deletes the grant and the tokens.
    const ended = await endAddress(a.url);
    await changeChat((f) => {
      delete f.apps[a.id];
      if (!ended) f.ended = [...(f.ended ?? []), a.url].slice(-50);
    });
  }
  return { reached, told };
}

/** End the address of a start that nobody used yet, here and at the server. */
async function endCode(app: SessionApp, id: string): Promise<void> {
  await request(app, "mcp_close", { app: id }).catch(() => {});
  await changeChat((f) => void delete f.apps[id]);
}

/** The word for the link of a start with no name, in a line and in a list. */
const NO_LINK_NAME = "no name";

async function stop(app: SessionApp, name: string): Promise<Record<string, unknown>> {
  const apps = usedChat() ? await chatApps() : [];
  const said = normalizeName(name);
  // The links that nobody used yet, with a name or with none.
  const fresh = usedChat() ? await waitingCodes() : [];
  const called = (a: { called?: string }): string => a.called ?? NO_LINK_NAME;
  const endLink = async ([id, a]: (typeof fresh)[number]): Promise<Record<string, unknown>> => {
    await endCode(app, id);
    return { say: done(a.called ? `The link of ${a.called} does not work any more` : "The link of your last start does not work any more") };
  };
  let a: Connected | undefined;
  if (name) {
    a = apps.find((x) => normalizeName(x.name) === said) ?? (apps.length === 1 && /^(?:chat|mcp)$/.test(said) ? apps[0] : undefined);
    // "mcp stop mostafa": a link with that name that nobody used yet ends too (alone, or with the connection of that name).
    const link = fresh.find(([, x]) => normalizeName(called(x)) === said);
    const ended = link ? await endLink(link) : null;
    if (!a) {
      if (ended) return ended;
      await dropUnknownChats();
      const all = [...apps.map((x) => x.name), ...fresh.map(([, x]) => called(x))];
      return { status: "not_done", say: answer(all.length ? `No chat app has the name ${name.trim()}` : "No chat app is connected", { notes: [`Nothing was changed.${all.length ? ` Their names: ${and(all)}.` : ""}`], ...(all.length ? {} : { next: step("connect one", cmd("mcp start <name>")) }) }) };
    }
  } else if (apps.length + fresh.length === 1) {
    if (fresh.length) return endLink(fresh[0]!);
    a = apps[0];
  } else if (!apps.length && !fresh.length) {
    await dropUnknownChats();
    return { say: answer("No chat app is connected", { notes: ["Nothing was changed."], next: step("connect one", cmd("mcp start <name>")) }) };
  }
  // Several: the list, and nothing stops (the way back from a stop is long: a new address, the chat app again, each share again).
  // (The first row changes nothing: Enter on the list never disconnects one.)
  if (!a) {
    const question = "Disconnect which chat app?";
    return {
      say: question,
      choose: {
        question,
        multi: false,
        options: [
          { label: "None: keep them all", then: "not now" },
          ...apps.map((x) => ({ label: `Disconnect ${x.name}`, then: `mcp stop ${x.name}` })),
          ...fresh.map(([, x]) => ({ label: `End the link of ${x.called ?? "the start with no name"} (${NOT_YET})`, then: `mcp stop ${called(x)}` })),
        ],
      },
    };
  }
  const r = await disconnect(app, a);
  return {
    say: answer(done(`${a.name} is disconnected`), {
      notes: [r.told ? `${r.reached.length ? `It reached ${and(r.reached)}.` : "It reached no session."} Its address does not work any more.` : "This computer refuses it now. The server hears it when you are online."],
      next: step("connect a chat app again", startAgain(a)),
    }),
  };
}

/**
 * "mcp rename claude chat mostafa": the longest name at the start of the words, then its new name. With one chat app the new
 * name is enough. A name that waits for its sign-in can change too: its link stays the same.
 */
async function rename(app: SessionApp, words: string): Promise<Record<string, unknown>> {
  const apps: Array<Connected | Waiting> = usedChat() ? [...(await chatApps()), ...(await waitingChats())] : [];
  if (!apps.length) return { say: answer("No chat app is connected", { next: step("connect one with a name", cmd("mcp start <name>")) }) };
  const parts = words.trim().replace(/\s+(?:to|as)\s+/i, " ").split(/\s+/).filter(Boolean);
  let old: Connected | Waiting | undefined;
  let next = parts.join(" ");
  for (let n = parts.length; n > 0 && !old; n--) {
    old = apps.find((x) => normalizeName(x.name) === normalizeName(parts.slice(0, n).join(" ")));
    if (old) next = parts.slice(n).join(" ");
  }
  // (Only its old name, from the list of an agent that has no box to go on in: the line with it, for the new name.)
  if (!parts.length || (old && !next)) return { say: answer("Type the new name", { next: step("rename it", cmd(`mcp rename ${(old ?? apps[0]!).name} <new name>`)) }) };
  if (!old && apps.length === 1) old = apps[0];
  const clean = cleanSessionName(next);
  if (!old || !clean) return { say: answer("Which chat app gets the new name?", { notes: [`Their names: ${and(apps.map((x) => x.name))}.`], next: step("name one", cmd(`mcp rename ${apps[0]!.name} <new name>`)) }) };
  const no = await nameProblem(clean, old.id);
  if (no) return { status: "not_done", say: no };
  const was = old.name;
  await changeChat((f) => {
    const a = f.apps[old!.id];
    // (It can sign in at this moment: then it has a key, and its name is `name`.)
    if (a?.key) a.name = clean;
    else if (a) a.called = clean;
  });
  if (isWaiting(old)) {
    await tellFirst(app, old.id);
    return { say: answer(done(`${was} is called ${clean} now`), { notes: [`It is ${NOT_YET}. Its link stays the same.`], next: step("see the link", cmd(`mcp start ${clean}`)) }) };
  }
  return { say: answer(done(`${was} is called ${clean} now`), { notes: ["Its sessions and their rows stay as they are."], next: step("disconnect it", cmd(`mcp stop ${clean}`)) }) };
}

// ---------------------------------------------------------------- from the relay

/** Every name that a chat app must not take: the other chat apps, the contacts, the person's own sessions. */
async function takenNames(but: string): Promise<string[]> {
  return [...Object.entries((await loadChat()).apps).flatMap(([id, a]) => (id !== but && a.name ? [a.name] : [])), ...(await loadContacts()).map((c) => c.name), ...(await allEndpoints()).map((e) => e.name)];
}

/**
 * A chat app signed in (the relay's notice "mcp_connected"). The line for the person, or null when this computer does not
 * agree: no start in the last 24 hours for this id, or an app came already. Then the app is put out again: the server
 * alone can let nobody in. `open`: decrypts with this person's keys. The app's key and the host that the sign-in checked
 * come sealed by the chat server for this computer, with its proof (protocol checkChatConnected): an HMAC with a key from
 * this app's own address, which the relay never gets. So the relay can change nothing in it, make none of its own (M5 of the
 * sixth review), and give no real one of another address (another start) again.
 */
export async function onConnected(app: SessionApp, data: Record<string, unknown> | undefined, open: (sealed: Uint8Array) => Promise<Uint8Array | null>): Promise<string | null> {
  const id = typeof data?.app === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(data.app) ? data.app : null;
  if (!id || typeof data?.box !== "string") return null;
  let opened: unknown = null;
  try {
    opened = JSON.parse(Buffer.from((await open(fromB64(data.box))) ?? []).toString("utf8"));
  } catch {
    /* not for this computer */
  }
  // The address of THIS pending app: the proof holds only for it.
  const pending = (await loadChat()).apps[id];
  const v = pending && !pending.key ? checkChatConnected(addrIn(pending.url), opened) : null;
  const key = v && /^[A-Za-z0-9+/]{43}=$/.test(v.key) && fromB64(v.key).length === 32 ? v.key : "";
  const host = v && /^[A-Za-z0-9.-]{1,100}$/.test(v.host) ? v.host.toLowerCase() : "";
  const local = v?.local === true;
  const before = await chatApps();
  const name = freeChatName(host, local, await takenNames(id), pending?.called);
  let ok = false;
  let called = pending?.called;
  let gets: FirstShare[] = [];
  let wants: FirstShare[] = [];
  await changeChat((f) => {
    const a = f.apps[id];
    // (The notice can come a little late: the clock of the server decides the exact end.)
    ok = !!key && (local || !!host) && !!a && !a.key && !a.stopped && a.url === pending?.url && a.until > Date.now() - 2 * 60_000;
    if (!ok) return;
    // (From the file of this moment: the person can have changed the choice while the sign-in ran.)
    if (a!.seen) wants = chosenFor(a!);
    else gets = chosenFor(a!);
    called = a!.called;
    f.apps[id] = { url: a!.url, name, host: local ? "an app on this computer" : host, key, at: a!.at, until: 0, connected: Date.now(), proven: 1 };
  });
  if (!ok) {
    await app.conn?.request("mcp_close", { app: id }).catch(() => {});
    // A box that opened here, for an address that waits, and with no proof of the chat server: the person reads it.
    return pending && !pending.key && opened !== null && !v ? `A chat app sign-in was refused. To connect a chat app: ${cmd("mcp start")}` : null;
  }
  const a = (await chatApps()).find((x) => x.id === id)!;
  // (A name of the person's own is mostly another person: "Not mostafa?", never "Not you?".)
  const notYou = `Not ${name === called ? name : "you"}? ${cmd(`mcp stop ${name}`)}`;
  // What the person chose for it, at the start or while the link waited: the first app that signs in gets it now.
  const failedIn: string[] = [];
  for (const s of gets) {
    if (!isEndpointId(s.session)) continue;
    const r = await shareChat(app, a, s.row, s.session).catch(() => null);
    const e = r && !r.full && !r.gone ? null : await endpointById(s.session);
    if (e && !e.parked) failedIn.push(e.name);
  }
  const reach = await reachOf(a);
  const again = failedIn.length ? ` Not shared with it: ${and(failedIn)}. Type there: ${cmd(`share ${name}`)}.` : "";
  if (reach.length === 1) {
    const [s] = reach;
    const can = s!.row === "me" ? "it is you" : s!.row === "always" ? "it is always allowed" : s!.row === "read" ? "it can read" : "it can write";
    return `${name} is connected, and ${can} in ${s!.name}.${again} ${notYou}`;
  }
  if (reach.length) return `${name} is connected. It reaches ${reaches(reach)}.${again} ${notYou}`;
  // (The agent read the link, OpenCode: the choice was only kept. The person says it once more, now that the app is known.)
  const want = (await Promise.all(wants.map(async (s) => ({ ...s, e: await endpointById(s.session) })))).find((s) => s.e && !s.e.parked);
  if (want) return `${name} is connected (at ${a.host}). To give it ${rowLabel(want.row)}, type in ${want.e!.name}: ${cmd(`share ${name} ${rowLabel(want.row).toLowerCase()}`)}. ${notYou}`;
  // The same name two times: the person had an app from this host already (two accounts there, or a lost sign-in).
  const older = name === called ? undefined : before.find((x) => name.startsWith(`${x.name}-`));
  if (older) {
    const last = (await lastUses(app)).get(older.id);
    return `${name} is connected, beside ${older.name}${last === undefined ? "" : last ? ` (used ${ago(last)})` : " (never used)"}. To keep only the new one: ${cmd(`mcp stop ${older.name}`)}`;
  }
  return `${name} is connected (at ${a.host}).${again} To share this session with it: ${cmd(`share ${name}`)}. ${notYou}`;
}

/**
 * Connected: both sides must agree. An app at the server that this computer does not have is disconnected there (its notice
 * did not arrive, or the key file was lost); an app here that the server does not know is forgotten (new keys, 90 days with
 * no use); a stop that the server did not hear is told now. This computer's list never opens more than the person typed.
 * Returns lines for the person.
 */
export async function syncChat(app: SessionApp): Promise<string[]> {
  const lines: string[] = [];
  // The file of the version before: every old address ended at the server already (its tables are gone).
  if (await takeOldFile()) lines.push(`Connect your chat apps again: ${cmd("mcp start")}`);
  if (!usedChat() || app.conn?.state !== "online") return lines;
  let server: Array<{ app: string; connected: boolean; created: number }>;
  try {
    const r = (await app.conn.request("mcp_list", { v: CHAT_PROTOCOL })) as { apps?: Array<{ app: string; connected: boolean; created: number }> };
    // (A server from before answers with its own list: nothing to compare with.)
    if (!Array.isArray(r.apps)) return lines;
    server = r.apps;
  } catch (e) {
    // (A server with no chat apps, or an older one: nothing to compare.)
    if (e instanceof RelayCallError && (e.code === "mcp_off" || /does not know|unknown op/.test(e.message))) return lines;
    throw e;
  }
  await noteNames().catch(() => {});
  const known = new Map(server.map((a) => [a.app, a]));
  const local = (await loadChat()).apps;
  const old = (t: number) => Date.now() - t > 60_000;
  // (Another window can be between its two steps right now: only what is older than a minute.)
  for (const [id, a] of Object.entries(local)) {
    if (a.stopped) {
      await app.conn.request("mcp_close", { app: id }).catch(() => {});
      const ended = await endAddress(a.url);
      await changeChat((f) => {
        delete f.apps[id];
        if (!ended) f.ended = [...(f.ended ?? []), a.url].slice(-50);
      });
    } else if (a.key && a.proven !== 1) {
      // Connected by a version that checked no proof of the sign-in (M5 of the sixth review): it must connect again.
      await forgetChatApp(app, id);
      await changeChat((f) => void delete f.apps[id]);
      await app.conn.request("mcp_close", { app: id }).catch(() => {});
      await endAddress(a.url);
      lines.push(`${a.name || "A chat app"} must connect one time again: ${startAgain(a)}`);
    } else if (a.key && !known.get(id)?.connected && old(a.connected ?? a.at)) {
      await forgetChatApp(app, id);
      await changeChat((f) => void delete f.apps[id]);
      await endAddress(a.url);
      lines.push(`${a.name} is not connected any more. To connect it again: ${startAgain(a)}`);
    } else if (!a.key && !known.has(id) && old(a.at)) {
      let mine = false;
      await changeChat((f) => {
        mine = !!f.apps[id] && !f.apps[id]!.key;
        if (mine) delete f.apps[id];
      });
      // (One window says it. A link that the person ended is not in the file any more.)
      if (mine && a.called) lines.push(`The link of ${a.called} ended${a.until <= Date.now() ? ": nobody used it in 24 hours" : ""}. A new one: ${startLine(a.called, null)}`);
    } else if (!a.key && known.has(id)) {
      // (A chosen session that is gone, or a change that the server did not hear: the sign-in page says what is true.)
      const there = await chosenNow({ ...a, id, name: a.called ?? "", waits: true });
      const less = there.length < chosenFor(a).length;
      if (less)
        await changeChat((f) => {
          const x = f.apps[id];
          if (x && !x.key) choose(x, chosenFor(x).filter((s) => there.some((t) => t.session === s.session)));
        });
      if (less || a.untold) await tellFirst(app, id);
    }
  }
  for (const s of server) {
    const a = local[s.app];
    // An app that only the server let in (this computer has no key for it) gets no answer here: it goes there too.
    if ((!a || (s.connected && !a.key)) && old(s.created)) await app.conn.request("mcp_close", { app: s.app }).catch(() => {});
  }
  await dropUnknownChats().catch(() => {});
  await endWaiting().catch(() => {});
  return lines;
}

/** New keys: the server disconnected every chat app, because each app's key was sealed for the old key. How many there were. */
export async function forgetChatAtNewKeys(app: SessionApp | null): Promise<number> {
  const n = usedChat() ? (await chatApps()).length : 0;
  for (const a of n ? await chatApps() : []) await forgetChatApp(app, a.id);
  for (const url of await forgetAllChat()) void endAddress(url);
  return n;
}
