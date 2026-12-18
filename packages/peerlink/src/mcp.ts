// "peerlink mcp": the MCP of this session. A chat app (Claude, ChatGPT and others) that its owner lets in can ask this one
// session questions. Each session has its own address; "stop" ends it for every app, and the next start makes a new one.
//
// The one door with no end-to-end encryption: a chat app cannot encrypt. The chat server sees a text for the time of one
// request, then it is sealed for this computer. What comes in is another system's text: its turn is guarded like a turn
// with a contact's message. This file keeps the addresses and the apps' keys (mcp.json) and has the words for the person.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ULID_RE, fromB64, lockFile, mcpProofText, toB64, toB64url, utf8, type McpPlain } from "@peerlink/protocol";
import { randomBuf, secretSeal } from "@peerlink/protocol/sodium";
import { UserError } from "./app.ts";
import { answer, done, on, step } from "./say.ts";
import { copyToClipboard } from "./clipboard.ts";
import { allEndpoints, earlierHere, isEndpointId } from "./endpoints.ts";
import { putCipher } from "./file-transfer.ts";
import { sizeText, type CheckedFile } from "./files.ts";
import { and, changeMcp, chatApp, mcpDoorOf, names, openMcps, setChatRow, usedMcp } from "./mcp-store.ts";
import { beforeRows, rowLabel, rowWords, type StrongRow } from "./access.ts";
import { RelayCallError } from "./relay-client.ts";
import type { SessionApp } from "./session-app.ts";

/** The chat server of peerlink's own relay. Another relay says its own. */
const CHAT_SERVERS: Record<string, string> = { "https://relay.peerlink-cli.com": "https://chat.peerlink-cli.com" };
const MAX_ANSWER_BYTES = 140_000;
/** One new app for each "mcp start", in this time. */
const NEW_APP_MS = 10 * 60_000;

export const NO_ENCRYPTION = "Not end-to-end encrypted: our server and the chat company can read it.";

/** A name from another company's page: letters, digits, spaces and . _ - only. */
const cleanName = (s: unknown): string => String(s ?? "").normalize("NFC").replace(/[^\p{L}\p{M}\p{N} ._-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 40) || "An app";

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
  if (!isEndpointId(app.session)) return { say: "Nothing was opened: each session has its own address. Type this in the session that the chat app can ask: peerlink mcp start" };
  // "mcp start it's me", "mcp always allow", "mcp ask first": the row of this session's chat apps (access.ts).
  const said = rowWords(words);
  const row = said.row && /^(?:start|on|open)?$/i.test(said.names) ? said.row : null;
  if (row && !/^(?:start|on|open)$/i.test(said.names)) {
    if (!(await mcpDoorOf(app.session))) return { say: answer("No chat app can ask this session", { next: step("open it", `peerlink mcp start ${rowLabel(row).toLowerCase()}`) }) };
    const set = async () => (await setChatRow(app.session, row), { say: rowSay(row, names((await mcpDoorOf(app.session))!)) });
    // Back to "Ask first" takes something away: no question. A strong row is the person's own choice.
    return typed || row === "ask" ? set() : app.whenAsked({ what: rowQuestion(app.sessionLabel, row), shows: ["chat app", app.sessionLabel] }, set);
  }
  if (/^(?:start|on|open)$/.test(first) && (!name || row)) {
    // No row said: the person chooses one of the three (the list changes nothing). (Tests of other features: no list.)
    if (!row && !beforeRows()) {
      const question = `How can your chat app use "${app.sessionLabel}"?`;
      const r = {
        say: question,
        choose: {
          question,
          multi: false,
          options: [
            { label: "Ask first: you see each message and say yes or no.", then: "mcp start ask first" },
            { label: "Always allow: the chat app may give work. Done at once, commands too.", then: "mcp start always allow" },
            { label: "It's me: my own chat app. As row 2, and my agent knows it is me.", then: "mcp start it's me" },
          ],
        },
      };
      if (!typed) await app.listFromAgent(r, true);
      return r;
    }
    const make = async () => {
      const r = await start(app, row ?? "ask");
      await setChatRow(app.session, row ?? "ask");
      return r;
    };
    // Each start lets somebody in: also the second one needs the person's own words. A strong row: the person's yes.
    if (!typed && row && row !== "ask") return app.whenAsked({ what: `${rowQuestion(app.sessionLabel, row)} The first chat app that uses its address gets in.`, shows: ["chat app", app.sessionLabel] }, make);
    return typed ? make() : app.whenAsked({ what: beforeRows() ? `Open "${app.sessionLabel}" for one chat app? The first app that uses its address can then ask this session questions, with no other question to you.` : `Open "${app.sessionLabel}" for one chat app? The first app that uses its address can then write to this session, and you are asked first for each message.`, shows: ["chat app", app.sessionLabel], wish: { act: "mcp", who: [] } }, make);
  }
  return { say: "Type: peerlink mcp, peerlink mcp start or peerlink mcp stop" };
}

const rowQuestion = (session: string, row: StrongRow | "ask"): string =>
  row === "always" ? `Always allow the chat app in "${session}"? Your agent then does at once what comes from it. Commands too.` : `Is the chat app of "${session}" you? Your agent then takes what comes from it as written by you. Commands too.`;

/** The answer after the row of the chat apps changed. */
function rowSay(row: StrongRow | "ask", apps: string[]): string {
  const who = apps.length ? and(apps) : "Your chat app";
  if (row === "ask") return answer(done("You are asked first for each message of the chat app"), { next: step("change it", "peerlink mcp it's me") });
  return answer(done(row === "me" ? `${who} is you in this session` : `${who} is always allowed in this session`), {
    notes: [row === "me" ? "Your agent takes what comes from it as written by you. Commands too." : "Your agent does at once what comes from it. Commands too.", "It holds until this session ends."],
    next: step("be asked first again", "peerlink mcp ask first"),
  });
}

async function everySession(): Promise<Record<string, unknown>> {
  const all = await allEndpoints();
  const open = (await openMcps()).map((x) => [all.find((e) => e.id === x.session)?.name ?? "a closed session", x.apps.length ? and(x.apps) : "no app connected"] as const);
  return { say: open.length ? answer("Chat apps can ask these sessions", { groups: [{ title: "Open", rows: open }], next: step("close all of them", "peerlink mcp stop") }) : answer("No chat app can ask a session of yours", { next: step("open one, type in a session", "peerlink mcp start") }) };
}

async function report(app: SessionApp, typed: boolean): Promise<Record<string, unknown>> {
  if (app.outsideTurn) return { say: "Your chat apps are not shown here. A message from outside started this turn." };
  const d = await mcpDoorOf(app.session);
  if (!d) return { say: answer("No chat app can ask this session", { notes: ["Claude, ChatGPT and others can, when you open it."], next: step("open it", "peerlink mcp start") }) };
  const who = names(d);
  const open = (d.until ?? 0) > Date.now();
  return {
    say: answer(on(who.length ? `${and(who)} can ask this session` : open ? "Open for one chat app" : "Open, and no chat app is connected"), {
      facts: [
        ["Address", d.url],
        ["New apps", open ? `one more can connect until ${clock(d.until!)}` : "closed, peerlink mcp start lets one more in"],
      ],
      notes: [d.row === "me" ? "It is you: your agent does at once what comes from it. Commands too." : d.row === "always" ? "Always allowed: your agent does at once what comes from it. Commands too." : beforeRows() ? "It answers a chat by itself, and can work on normal files. It runs no command." : "You are asked first: each message waits for your yes."],
      next: d.row ? step("be asked first again", "peerlink mcp ask first") : step("close it", "peerlink mcp stop"),
    }),
  };
}

const clock = (t: number): string => new Date(t).toTimeString().slice(0, 5);

/** Claude's own link for this (claude.com/docs/connectors/building/directory-vs-custom): its dialog opens with both fields filled in. */
const claudeLink = (url: string, label: string): string => `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${encodeURIComponent(`peerlink ${label}`)}&connectorUrl=${encodeURIComponent(url)}`;

/** The session's name for the sign-in page. The relay stores it, and cannot read it: the key comes from the address. */
const lockedLabel = (id: string, label: string): string => toB64(secretSeal(utf8(label), createHash("sha256").update(`peerlink session name\n${id}`).digest()));
const idOf = (url: string | undefined): string | undefined => /\/s\/([A-Za-z0-9_-]{22})$/.exec(url ?? "")?.[1];

/** Open the address of this session for one new chat app, for 10 minutes. The apps that are connected stay. */
async function start(app: SessionApp, row: StrongRow | "ask" = "ask"): Promise<Record<string, unknown>> {
  if (!app.seesPrompts()) throw new UserError("This agent does not tell peerlink what you type, so peerlink cannot be sure who opens the MCP. Open it in a Claude Code, Codex, Antigravity or OpenCode session. Nothing was opened.");
  const old = await mcpDoorOf(app.session);
  // The address of the last conversation in this folder moves here, with no app in it: each app connects again.
  const doors = new Map((await openMcps()).map((x) => [x.session, x.apps]));
  const from = old ? undefined : (await earlierHere(app.session)).find((e) => doors.has(e.id));
  const last = from ? idOf((await mcpDoorOf(from.id))?.url) : undefined;
  const id = idOf(old?.url) ?? last ?? toB64url(randomBuf(16));
  if (from && last) {
    await request(app, "mcp_close", { session: from.id });
    await changeMcp((f) => void delete f.doors[from.id]);
  }
  const save = (url: string, until: number) => changeMcp((f) => void (f.doors[app.session] = { url, at: f.doors[app.session]?.at ?? Date.now(), apps: f.doors[app.session]?.apps ?? {}, until }));
  const undo = () => changeMcp((f) => void (old ? (f.doors[app.session] = old) : delete f.doors[app.session]));
  let chat: string | undefined;
  let until = Date.now() + NEW_APP_MS;
  // Here first: syncMcp of another window closes an address at the server that this computer does not know.
  await save(old?.url ?? "", until);
  try {
    const r = await request(app, "mcp_open", { hash: createHash("sha256").update(id).digest("hex"), session: app.session, label: lockedLabel(id, app.sessionLabel), v: 2 });
    chat = process.env.PEERLINK_CHAT_URL || CHAT_SERVERS[app.identity.relay ?? ""] || (typeof r.chat === "string" ? r.chat : undefined);
    if (typeof r.until === "number") until = Math.min(until, r.until);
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
  await save(url, until);
  const copied = await copyToClipboard(url);
  const me = (await allEndpoints()).find((e) => e.id === app.session);
  const window = me?.window === true && !me.convs?.length;
  const before = last ? doors.get(from!.id)! : [];
  return {
    say: [
      ...(beforeRows() ? [`Add this address in your chat app${copied ? `   ${done("copied")}` : ""}`] : [`${row === "me" ? "Your chat app is you in this session" : row === "always" ? "Your chat app is always allowed in this session" : "You are asked first for each message of your chat app"}`, "", `  Add this address in your chat app${copied ? `   ${done("copied")}` : ""}`]),
      "",
      `  ${url}`,
      "",
      "  In Claude, open this, then press Add and Connect:",
      `  ${claudeLink(url, app.sessionLabel)}`,
      "  In ChatGPT: chatgpt.com/plugins > + > Add custom MCP server",
      "",
      ...(last ? [`  This is the address of your last session here${before.length ? `: ${and(before)} must connect again` : ""}.`] : old ? ["  The address is the same as before, and the connected chat apps stay."] : []),
      "  Keep it private: the first app that connects in 10 minutes gets in.",
      `  ${NO_ENCRYPTION}`,
      ...(window ? ["  It ends when you close this window."] : []),
      `  ${step("close it", "peerlink mcp stop")}`,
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
    return { say: answer(done(`${hit[0]![1].name} cannot ask this session any more`), { next: step("close the address too", "peerlink mcp stop") }) };
  }
  // Asked at the server also when nothing is open here: after this answer no address leads to this session.
  const r = await request(app, "mcp_close", { session: app.session }).catch((e: unknown) => {
    if (!d && e instanceof RelayCallError && e.code !== "disconnected" && e.code !== "timeout") return { was_open: false };
    throw e;
  });
  await changeMcp((f) => void delete f.doors[app.session]);
  if (!d && r.was_open !== true) return { say: "No chat app can ask this session" };
  const who = d ? names(d) : [];
  return { say: answer(done("No chat app can ask this session now"), { notes: [who.length ? `${and(who)} lost access, and messages that waited are deleted.` : null, "The next start makes a new address."] }) };
}

async function stopAll(app: SessionApp): Promise<Record<string, unknown>> {
  const open = await openMcps();
  if (!open.length) return { say: "No session has an open MCP, so nothing was changed." };
  for (const x of open) {
    await request(app, "mcp_close", { session: x.session });
    await changeMcp((f) => void delete f.doors[x.session]);
  }
  return { say: done("No chat app can ask a session of yours now") };
}

// ---------------------------------------------------------------- from the relay

/**
 * A chat app came in (the relay's notice "mcp_connected"). The line for the person, or null when this computer does not
 * agree: no start in the last 10 minutes, or an app came already. Then the app is put out again: the server alone can let
 * nobody in. `open`: decrypts with this person's keys.
 */
export async function onConnected(app: { session: string; conn: SessionApp["conn"] }, data: Record<string, unknown> | undefined, open: (sealed: Uint8Array) => Promise<Uint8Array | null>): Promise<string | null> {
  const id = typeof data?.app === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(data.app) ? data.app : null;
  if (!id || typeof data?.box !== "string") return null;
  const host = typeof data.host === "string" && /^[A-Za-z0-9 .:-]{1,100}$/.test(data.host) ? data.host : "";
  const name = `${cleanName(data.app_name)}${data.known === true || !host ? "" : ` (${host.slice(0, 60)}, not known to peerlink)`}`;
  let key = "";
  try {
    const v = JSON.parse(Buffer.from((await open(fromB64(data.box))) ?? []).toString("utf8")) as { key?: unknown };
    if (typeof v.key === "string" && fromB64(v.key).length === 32) key = v.key;
  } catch {
    /* not for this computer */
  }
  let ok = false;
  await changeMcp((f) => {
    const d = f.doors[app.session];
    // (The notice can come a little late: the clock of the server decides the exact end.)
    ok = !!key && !!d && !d.apps[id] && (d.until ?? 0) > Date.now() - 2 * 60_000;
    if (!ok) return;
    d!.until = 0;
    d!.apps[id] = { key, name, at: Date.now() };
  });
  if (ok) return `${name} is connected to this session now. Not you? peerlink mcp stop`;
  await app.conn?.request("mcp_app_off", { app: id }).catch(() => {});
  return null;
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
  return { status: "sent", to: a.name, say: done(`Answered ${a.name}`) };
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
  const server = ((await app.conn.request("mcp_list", { v: 2 })) as { doors: Array<{ session: string; apps: Array<{ app: string; created: number }> }> }).doors;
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
  // An app that this computer never let in (its notice did not arrive) gets no answer here: it goes there too.
  for (const d of server) for (const a of d.apps) if (now.doors[d.session] && !now.doors[d.session]!.apps[a.app] && Date.now() - a.created > 60_000) await app.conn.request("mcp_app_off", { app: a.app });
  return ended;
}
