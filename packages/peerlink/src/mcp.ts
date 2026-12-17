// "peerlink mcp": the MCP of this session. A chat app (Claude, ChatGPT and others) that its owner lets in can ask this one
// session questions. Each session has its own address; "stop" ends it for every app, and the next start makes a new one.
//
// The one door with no end-to-end encryption: a chat app cannot encrypt. The chat server sees a text for the time of one
// request, then it is sealed for this computer. What comes in is another system's text: its turn is guarded like a turn
// with a contact's message. This file keeps the addresses and the apps' keys (mcp.json) and has the words for the person.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ULID_RE, fromB64, lockFile, mcpProofText, toB64, toB64url, utf8, type McpPlain } from "@peerlink/protocol";
import { randomBuf, seal, secretSeal } from "@peerlink/protocol/sodium";
import { UserError } from "./app.ts";
import { copyToClipboard } from "./clipboard.ts";
import { allEndpoints, earlierHere, isEndpointId } from "./endpoints.ts";
import { putCipher } from "./file-transfer.ts";
import { sizeText, type CheckedFile } from "./files.ts";
import { and, changeMcp, chatApp, mcpDoorOf, names, openMcps, usedMcp, type McpAsk, type McpDoor } from "./mcp-store.ts";
import { RelayCallError } from "./relay-client.ts";
import type { SessionApp } from "./session-app.ts";

/** The chat server of peerlink's own relay. Another relay says its own. */
const CHAT_SERVERS: Record<string, string> = { "https://relay.peerlink-cli.com": "https://chat.peerlink-cli.com" };
const MAX_ANSWER_BYTES = 140_000;

export const NO_ENCRYPTION =
  "A chat app cannot encrypt. The peerlink server sees these messages for a moment, and the company of the chat app (for example Anthropic or OpenAI) keeps them as part of your chat. Messages between peerlink users stay encrypted from end to end.";

/** A name from another company's page: letters, digits, spaces and . _ - only. */
const cleanName = (s: unknown): string => String(s ?? "").normalize("NFC").replace(/[^\p{L}\p{M}\p{N} ._-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 40) || "An app";
const keyHash = (key: string): string => createHash("sha256").update(fromB64(key)).digest("hex");

// ---------------------------------------------------------------- peerlink mcp ...

const OFF = "this peerlink server has no MCP for chat apps";
const request = async (app: SessionApp, op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  if (!app.conn) throw new UserError("peerlink is not set up yet. Run in a terminal: npx -y peerlink-cli setup");
  return (await app.conn.request(op, args)) as Record<string, unknown>;
};

/**
 * `rest`: the words after "mcp". `typed`: the person typed them. Opening and a number need the person;
 * closing and looking do not.
 */
export async function mcpCommand(app: SessionApp, rest: string, typed: boolean): Promise<Record<string, unknown>> {
  const words = rest.trim().replace(/\s+/g, " ");
  const [first = "", ...more] = words.toLowerCase().split(" ");
  const name = more.join(" ");
  if (!words || /^(?:list|status)$/.test(words.toLowerCase())) return isEndpointId(app.session) ? report(app, typed) : everySession();
  app.assertUserTurn("mcp");
  if (/^(?:stop|off|close|end)$/.test(first)) return isEndpointId(app.session) ? stop(app, name) : stopAll(app);
  if (!isEndpointId(app.session)) return { say: "Each session has its own MCP. Type this in the session that the chat app can ask, for example in Claude Code: peerlink mcp start" };
  if (/^(?:start|on|open)$/.test(first) && !name) {
    const make = () => start(app);
    return typed || (await mcpDoorOf(app.session)) ? make() : app.whenAsked({ what: `Open the MCP of this session ("${app.sessionLabel}")? A chat app that you let in can then ask this session questions.`, shows: ["MCP", app.sessionLabel], wish: { act: "mcp", who: [] } }, make);
  }
  if (/^(?:none|no)$/.test(first) && !name) return answerAsk(app, null, typed);
  if (/^\d{1,3}$/.test(words)) return answerAsk(app, Number(words), typed);
  return { say: "Type: peerlink mcp, peerlink mcp start or peerlink mcp stop" };
}

async function everySession(): Promise<Record<string, unknown>> {
  const all = await allEndpoints();
  const open = (await openMcps()).map((x) => `  ${all.find((e) => e.id === x.session)?.name ?? "a closed session"}: ${x.apps.length ? and(x.apps) : "no chat app connected"}`);
  return { say: open.length ? ["Sessions with an open MCP:", ...open, "To close all of them, type: peerlink mcp stop"].join("\n") : "No session has an open MCP. To open one, type in a session: peerlink mcp start" };
}

const openAsks = (d: McpDoor): McpAsk[] => (d.asks ?? []).filter((a) => a.until > Date.now());

async function report(app: SessionApp, typed: boolean): Promise<Record<string, unknown>> {
  if (app.outsideTurn) return { say: "This turn handles a message from outside, so peerlink does not show your MCP in it." };
  const d = await mcpDoorOf(app.session);
  if (!d) {
    const say = `The MCP of this session ("${app.sessionLabel}") is off. With it, a chat app (Claude, ChatGPT and others) can ask this session questions. To open it, type: peerlink mcp start`;
    return { say, choose: { question: "Open the MCP of this session?", multi: false, options: [{ label: "Open it", then: "mcp start" }] } };
  }
  const ask = openAsks(d)[0];
  if (ask) {
    const question = `${ask.name} wants to connect to this session ("${app.sessionLabel}"). Which number does its page show?`;
    // The person answers it, never the agent.
    if (!typed) return { say: `${question} Type it here: peerlink mcp <number>\nIf it was not you, type: peerlink mcp none` };
    return { say: question, choose: { question, multi: false, options: [...ask.numbers.map((n) => ({ label: `The page shows ${n}`, then: `mcp ${n}` })), { label: "None of them, or it was not me", then: "mcp none" }] } };
  }
  const who = names(d);
  return {
    say: [`The MCP of this session ("${app.sessionLabel}") is open: ${d.url}`, who.length ? `Connected: ${and(who)}.` : "No chat app is connected yet. Add this address in the chat app as a connector (MCP server).", "This session answers it by itself, and can make and change normal files in its folder for it. It runs no command for a chat."].join("\n"),
    choose: {
      question: "What do you want to do?",
      multi: false,
      options: [{ label: who.length ? `Close it for ${and(who)}` : "Close it", then: "mcp stop" }, ...(who.length > 1 ? who.map((n) => ({ label: `Disconnect only ${n}`, then: `mcp stop ${n}` })) : [])],
    },
  };
}

async function start(app: SessionApp): Promise<Record<string, unknown>> {
  if (!app.seesPrompts()) throw new UserError("This agent does not tell peerlink what you type, so peerlink cannot be sure who answers a chat app. Open the MCP in a Claude Code, Codex, OpenCode or Gemini CLI session. Nothing was opened.");
  const old = await mcpDoorOf(app.session);
  if (old) return { say: `The MCP of this session is open already: ${old.url}\nFor a new address, type: peerlink mcp stop and then: peerlink mcp start` };
  // The address of the last conversation in this folder moves here, with no app in it: each app shows its number again.
  const doors = new Map((await openMcps()).map((x) => [x.session, x.apps]));
  const from = (await earlierHere(app.session)).find((e) => doors.has(e.id));
  const last = from ? /\/s\/([A-Za-z0-9_-]{16,64})$/.exec((await mcpDoorOf(from.id))?.url ?? "")?.[1] : undefined;
  const id = last ?? toB64url(randomBuf(16));
  if (from && last) {
    await request(app, "mcp_close", { session: from.id });
    await changeMcp((f) => void delete f.doors[from.id]);
  }
  const save = (url: string) => changeMcp((f) => void (f.doors[app.session] = { url, at: Date.now(), apps: {} }));
  const undo = () => changeMcp((f) => void delete f.doors[app.session]);
  let chat: string | undefined;
  // Here first: syncMcp of another window closes an address at the server that this computer does not know.
  await save("");
  try {
    const r = await request(app, "mcp_open", { hash: createHash("sha256").update(id).digest("hex"), session: app.session, files: true });
    chat = process.env.PEERLINK_CHAT_URL || CHAT_SERVERS[app.identity.relay ?? ""] || (typeof r.chat === "string" ? r.chat : undefined);
  } catch (e) {
    await undo();
    if (e instanceof RelayCallError && (e.code === "mcp_off" || /does not know|unknown op/.test(e.message))) throw new UserError(`Nothing was opened: ${OFF} yet.`);
    if (e instanceof RelayCallError && e.code === "rate_limited") throw new UserError("You have an open MCP in 20 sessions, the most for one person. Nothing was opened. To close one, type in its session: peerlink mcp stop");
    throw e;
  }
  if (!chat || !/^(?:https:\/\/[a-z0-9.-]+(?::\d+)?|http:\/\/(?:127\.0\.0\.1|localhost):\d+)$/i.test(chat)) {
    await undo();
    await request(app, "mcp_close", { session: app.session }).catch(() => {});
    throw new UserError(`Nothing was opened: ${OFF}.`);
  }
  const url = `${chat}/s/${id}`;
  await save(url);
  const copied = await copyToClipboard(url);
  const me = (await allEndpoints()).find((e) => e.id === app.session);
  const window = me?.window === true && !me.convs?.length;
  return {
    say: [
      `The MCP of this session ("${app.sessionLabel}") is open. Its address${copied ? " (copied)" : ""}:`,
      url,
      ...(last ? [`It is the address of your last session here${doors.get(from!.id)!.length ? `, so ${and(doors.get(from!.id)!)} must connect again and show a number` : ""}.`] : []),
      "1. Add the address in the chat app. In Claude: Settings > Connectors > Add custom connector. In another chat app: the place for connectors or MCP servers.",
      "2. The chat app opens a page with a number. Type that number here: peerlink mcp <number>",
      NO_ENCRYPTION,
      window ? "This is a further window in this folder: its MCP ends when you close the window." : "It stays open when this session closes: messages then wait until you open this conversation again.",
      "To close it, type: peerlink mcp stop (the next start makes a new address)",
    ].join("\n"),
  };
}

async function stop(app: SessionApp, name: string): Promise<Record<string, unknown>> {
  const d = await mcpDoorOf(app.session);
  if (name) {
    const hit = Object.entries(d?.apps ?? {}).filter(([, a]) => a.name.toLowerCase() === name);
    if (!hit.length) throw new UserError(`No chat app with the name "${name}" is connected to this session. Nothing was changed.${d && names(d).length ? ` Connected: ${and(names(d))}.` : ""}`);
    for (const [id] of hit) await request(app, "mcp_app_off", { app: id });
    await changeMcp((f) => hit.forEach(([id]) => delete f.doors[app.session]?.apps[id]));
    return { say: `${hit[0]![1].name} is disconnected from this session. The address stays open${names((await mcpDoorOf(app.session)) ?? d!).length ? "" : ", with no chat app connected"}. To close it too, type: peerlink mcp stop` };
  }
  // Asked at the server also when nothing is open here: after this answer no address leads to this session.
  const r = await request(app, "mcp_close", { session: app.session }).catch((e: unknown) => {
    if (!d && e instanceof RelayCallError && e.code !== "disconnected" && e.code !== "timeout") return { was_open: false };
    throw e;
  });
  await changeMcp((f) => void delete f.doors[app.session]);
  if (!d && r.was_open !== true) return { say: `The MCP of this session ("${app.sessionLabel}") is off already.` };
  const who = d ? names(d) : [];
  return { say: `The MCP of this session ("${app.sessionLabel}") is closed${who.length ? `. ${and(who)} cannot reach it any more, and messages that waited are deleted` : ""}. The next start makes a new address: then add the new one in the chat app. To start it, type: peerlink mcp start` };
}

async function stopAll(app: SessionApp): Promise<Record<string, unknown>> {
  const open = await openMcps();
  if (!open.length) return { say: "No session has an open MCP, so nothing was changed." };
  for (const x of open) {
    await request(app, "mcp_close", { session: x.session });
    await changeMcp((f) => void delete f.doors[x.session]);
  }
  return { say: `The MCP of ${open.length === 1 ? "1 session is" : `${open.length} sessions is`} closed. No chat app can reach a session of yours now.` };
}

/** Does a page of a chat app wait for an answer now? Then the same number again is an answer to a new page, not a second Enter. */
export async function pageWaits(session: string): Promise<boolean> {
  const d = await mcpDoorOf(session);
  return !!d && openAsks(d).length > 0;
}

/** The number on the chat app's page, typed by the person; null: none of them. The agent can never answer this. */
async function answerAsk(app: SessionApp, number: number | null, typed: boolean): Promise<Record<string, unknown>> {
  if (!typed || !app.seesPrompts()) throw new UserError("Only the user can answer this, and you cannot do it for them. Ask the user to type in this session: peerlink mcp <the number on the page of the chat app>. Nothing was done.");
  const d = await mcpDoorOf(app.session);
  if (!d) return { say: "The MCP of this session is off, so no chat app can connect. To open it, type: peerlink mcp start" };
  const asks = openAsks(d);
  if (!asks.length) return { say: "No chat app waits for a number now (a page waits 5 minutes). In the chat app, connect again. Then type the number of the new page: peerlink mcp <number>" };
  const forget = (pairs: McpAsk[]) => changeMcp((f) => {
    const x = f.doors[app.session];
    if (x) x.asks = openAsks(x).filter((a) => !pairs.some((p) => p.pair === a.pair));
  });
  if (number === null) {
    for (const a of asks) await request(app, "mcp_pair_answer", { pair: a.pair });
    await forget(asks);
    return { say: `${and([...new Set(asks.map((a) => a.name))])} was not connected. If you did not try to connect it, somebody has the address: type: peerlink mcp stop` };
  }
  const hit = asks.filter((a) => a.numbers.includes(number));
  if (hit.length !== 1)
    return { say: hit.length ? "Two pages wait with this number, so nothing was done. Type: peerlink mcp none, then connect again in the chat app." : `${number} is not a number of the page that waits. Nothing was done. Look at the page again, then type: peerlink mcp <number>` };
  const ask = hit[0]!;
  const id = toB64url(randomBuf(16));
  const key = toB64(randomBuf(32));
  // Saved first: a message can come in at once. (The relay does not know this id before its answer.)
  await changeMcp((f) => {
    const x = f.doors[app.session];
    if (x) x.apps[id] = { key, name: ask.name, at: Date.now() };
  });
  let ok = false;
  try {
    ok = (await request(app, "mcp_pair_answer", { pair: ask.pair, number, app: id, key_hash: keyHash(key), box: toB64(seal(utf8(JSON.stringify({ key, label: app.sessionLabel })), fromB64(ask.page_pk))) })).ok === true;
  } finally {
    await forget([ask]);
    if (!ok) await changeMcp((f) => void delete f.doors[app.session]?.apps[id]);
  }
  if (!ok) return { say: `${number} is not the number on the page, so ${ask.name} was not connected. In the chat app, connect again. (After 3 wrong numbers in an hour the MCP takes no new app: then type peerlink mcp stop and peerlink mcp start.)` };
  return { say: `${ask.name} is connected to this session ("${app.sessionLabel}"). In the chat, ask for example: ask my coding session if the tests are green.\nThis session answers by itself, and can make and change normal files in its folder for this chat. It runs no command for a chat.\nTo stop it, type: peerlink mcp stop` };
}

// ---------------------------------------------------------------- from the relay

/** A chat app wants in (the relay's notice "mcp_pair"). The line for the person, or null when it is not valid. */
export async function onAsk(session: string, data: Record<string, unknown> | undefined): Promise<string | null> {
  const numbers = String(data?.numbers ?? "").split(",").map(Number);
  const ok = typeof data?.pair === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(data.pair) && typeof data.page_pk === "string" && numbers.length === 3 && numbers.every((n) => Number.isInteger(n) && n >= 10 && n <= 99);
  if (!ok || fromB64(data!.page_pk as string).length !== 32) return null;
  const host = typeof data!.host === "string" && /^[A-Za-z0-9.:-]{1,100}$/.test(data!.host) ? data!.host : "";
  const name = `${cleanName(data!.app_name)}${data!.known === true || !host ? "" : ` (${host.slice(0, 60)}, not known to peerlink)`}`;
  let open = false;
  await changeMcp((f) => {
    const d = f.doors[session];
    if (!d) return;
    open = true;
    d.asks = [...openAsks(d), { pair: data!.pair as string, name, numbers, page_pk: data!.page_pk as string, until: Math.min(Number(data!.until) || 0, Date.now() + 5 * 60_000) }].slice(-3);
  });
  return open ? `${name} wants to connect to this session. Type the number that its page shows: peerlink mcp <number>` : null;
}

/** A question of a chat app, opened. Only an app of this session, with its own proof, gets in. */
export async function checkQuestion(session: string, env: { id: string; from: string }, raw: string): Promise<{ text: string; name: string; file?: string }> {
  const p = JSON.parse(raw) as Partial<McpPlain>;
  if (p.t !== "mcp" || p.id !== env.id || `mcp:${p.app}` !== env.from || typeof p.text !== "string" || !p.text.trim() || typeof p.proof !== "string" || (p.file !== undefined && (typeof p.file !== "string" || !ULID_RE.test(p.file)))) throw new Error("bad message of a chat app");
  const a = await chatApp(session, env.from);
  if (!a) throw new Error("a chat app that is not connected to this session");
  const want = createHmac("sha256", fromB64(a.key)).update(mcpProofText(p.id, p.text, p.file)).digest();
  const got = Buffer.from(p.proof, "hex");
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new Error("the message was not made by the chat app");
  return { text: p.text, name: a.name, ...(p.file ? { file: p.file } : {}) };
}

/** Send an answer. Only this app's own token opens it. */
export async function sendAnswer(app: SessionApp | { session: string; conn: SessionApp["conn"] }, code: string, msgId: string, text: string): Promise<Record<string, unknown>> {
  const a = await chatApp(app.session, code);
  if (!a || !app.conn) throw new UserError("This chat app is not connected to this session any more, so nothing was sent.");
  const bytes = utf8(text);
  if (bytes.length > MAX_ANSWER_BYTES) throw new UserError(`This answer is too long for a chat (${Math.round(bytes.length / 1000)} KB, the most is ${MAX_ANSWER_BYTES / 1000} KB). Nothing was sent. Send a shorter one.`);
  try {
    await app.conn.request("mcp_answer", { id: msgId, box: toB64(secretSeal(bytes, fromB64(a.key))) });
  } catch (e) {
    if (e instanceof RelayCallError && e.code === "not_found") throw new UserError("This message is not open any more (messages of a chat stay for 7 days). Nothing was sent.");
    throw e;
  }
  return { status: "sent", to: a.name, say: `Answered ${a.name}.` };
}

/**
 * A file for the person of a chat: it is locked here with a fresh key, and the key stands only in the link. Returns the
 * line for the answer. (The answer goes through the chat: its company can read the link.)
 */
export async function fileForChat(app: { session: string; conn: SessionApp["conn"] }, code: string, f: CheckedFile, origin: string): Promise<string> {
  const base = /^(https?:\/\/[^/]+)\/s\//.exec((await mcpDoorOf(app.session))?.url ?? "")?.[1];
  if (!base || !app.conn) throw new UserError("This chat app is not connected to this session any more, so nothing was sent.");
  const [key, link] = [randomBuf(32), toB64url(randomBuf(16))];
  const conn = app.conn;
  try {
    await putCipher(await lockFile({ name: f.name, bytes: f.bytes }, key), {
      request: (op, args) => conn.request(op, args, 60_000),
      origin,
      to: code,
      toSession: app.session,
      onBytes: () => {},
      done: { link: createHash("sha256").update(link).digest("hex") },
    });
  } catch (e) {
    // (An older server takes only codes of people there.)
    if (e instanceof RelayCallError && e.code === "bad_request") throw new UserError("This peerlink server cannot give files to a chat app yet. Nothing was sent.");
    throw new UserError(`${f.name} was not sent: ${(e as Error).message.replace(/^\w+: /, "")}. Nothing was sent.`);
  }
  return `File ${f.name} (${sizeText(f.bytes.length)}). The user opens this link to save it (it works until the file is saved, at most 24 hours): ${base}/f/${link}#${toB64url(key)}`;
}

/**
 * Connected: both sides must agree. An address at the server that this computer does not have is closed (a window that
 * ended, a restored identity); an address here that the server closed (new keys) is forgotten.
 */
export async function syncMcp(app: { conn: SessionApp["conn"] }): Promise<string[]> {
  if (!usedMcp() || app.conn?.state !== "online") return [];
  const server = ((await app.conn.request("mcp_list", { files: true })) as { doors: Array<{ session: string; apps: Array<{ app: string }> }> }).doors;
  const known = new Map(server.map((d) => [d.session, new Set(d.apps.map((a) => a.app))]));
  const ended: string[] = [];
  const now = await changeMcp((f) => {
    for (const [session, d] of Object.entries(f.doors)) {
      // (Another window can be between its two steps right now.)
      const apps = known.get(session);
      if (!apps) {
        if (Date.now() - d.at > 60_000) {
          delete f.doors[session];
          ended.push(session);
        }
        continue;
      }
      for (const [id, a] of Object.entries(d.apps)) if (!apps.has(id) && Date.now() - a.at > 60_000) delete d.apps[id];
    }
  });
  for (const session of known.keys()) if (!now.doors[session]) await app.conn.request("mcp_close", { session });
  return ended;
}
