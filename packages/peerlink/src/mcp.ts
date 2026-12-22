// "peerlink mcp": connect a chat app (Claude, ChatGPT and others) ONE time. After that the person adds nothing in the chat
// app again: they share a session with it in that session, like with a person ("peerlink share with claude chat",
// chat-share.ts), and the chat app names the session in each message.
//
//   peerlink mcp start          a fresh address, for one chat app, one sign-in, in the next 24 hours
//   peerlink mcp start it's me  the same, and the first app that signs in gets the session where this was typed, with that row
//   peerlink mcp                the chat apps that are connected, and the sessions of each
//   peerlink mcp stop <name>    disconnect one, everywhere
//
// An address takes one sign-in, for ever: a copy of it opens nothing after that. A connected chat app reaches no session
// until the person shares one with it. The one door with no end-to-end encryption: a chat app cannot encrypt. The chat
// server sees a text for the time of one request, then it is sealed for this computer; nothing is stored there.
import { CHAT_PROTOCOL, CHAT_START_MS, chatHash, checkChatConnected, fromB64, lockChatFirst, toB64url, type ChatRow } from "@peerlink/protocol";
import { randomBuf } from "@peerlink/protocol/sodium";
import { UserError } from "./app.ts";
import { changeChat, chatApps, forgetAllChat, freeChatName, loadChat, takeOldFile, usedChat, type Connected } from "./chat-store.ts";
import { cmd, dropUnknownChats, forgetChatApp, reachOf, rowLabel, rowWords, shareChat } from "./chat-share.ts";
import { copyToClipboard } from "./clipboard.ts";
import { allEndpoints, isEndpointId } from "./endpoints.ts";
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
  const said = rowWords(words);
  const row = said.row && /^(?:start|on|open|connect)?$/i.test(said.names) ? said.row : null;
  // The words of the version before that changed the row of a session's chat apps: the row is chosen at the share now.
  if (row && !said.names) {
    const one = (await chatApps())[0]?.name ?? "<name>";
    return { say: answer("The row is chosen when you share", { next: step("choose it", cmd(`share with ${one} ${rowLabel(row).toLowerCase()}`)) }) };
  }
  if (/^(?:start|on|open|connect)$/i.test(first) && (more.length === 0 || row)) {
    const line = cmd(`mcp start${row ? ` ${rowLabel(row).toLowerCase()}` : ""}`);
    if (!isEndpointId(app.session)) return { say: `Type this in a coding session: ${line}` };
    if (!app.seesPrompts()) throw new UserError(noPrompts());
    // The address lets one chat app in, and with a row it shares this session: it is shown only where the person alone
    // reads it, never to the model (M4 of the sixth review). So only the person's own typed line makes one, and no call
    // of the agent: also not after a yes (that answer would go to the model).
    const where = personOnly(app, typed, row);
    return where === true ? start(app, row) : { status: "not_done", say: where };
  }
  return { say: `Type ${cmd("mcp start")} or ${cmd("mcp stop <name>")}` };
}

const noPrompts = (): string => answer(failed("Nothing was opened"), { notes: ["Connect a chat app in Claude Code, Codex, Antigravity or OpenCode."] });

/**
 * Where the answer of "mcp start" goes, by the place (root.mjs: what each place can show). true: only the person reads it;
 * else the answer that says what the person types, and where. The answer of a line that a hook took from the person's own
 * prompt (Claude Code, Codex, Antigravity: app.promptRun) is shown to the person and never to the model. OpenCode has no
 * such place: every answer of peerlink goes to its model, also of a line that the person typed. There the person's own line
 * makes an address with no row (as a copy that somebody else is faster with: the app is in, with no session, and the
 * person sees who came in); a row needs a place that only the person reads.
 */
function personOnly(app: SessionApp, typed: boolean, row: ChatRow | null): true | string {
  const line = cmd(`mcp start${row ? ` ${rowLabel(row).toLowerCase()}` : ""}`);
  if (typed && app.promptRun) return true;
  if (typed && app.agentOfNow === "opencode") {
    if (!row) return true;
    return answer(failed("Nothing was opened"), {
      notes: ["In OpenCode the agent reads the address, so it comes with no row."],
      next: step("connect it, then share with a row", cmd("mcp start")),
    });
  }
  return answer(failed("Nothing was opened"), {
    notes: [typed ? "Type the line alone, as the first thing of a prompt." : "The address shows only to the user, never to an agent."],
    next: step("do it, the user types", line),
  });
}

/** "peerlink mcp": who is connected, which sessions each one reaches, and when it was used. */
async function report(app: SessionApp): Promise<Record<string, unknown>> {
  if (app.outsideTurn) return { say: answer("Your chat apps are not shown here", { notes: ["A message from outside started this turn."] }) };
  const apps = usedChat() ? await chatApps() : [];
  const waits = Object.values((await loadChat()).apps).find((a) => !a.key && a.until > Date.now());
  const waiting = waits ? `One chat app can connect until ${clock(waits.until)}, with the address of your last start.` : null;
  if (!apps.length) return { say: answer("No chat app is connected", { notes: [waiting], next: step("connect one", cmd("mcp start")) }) };
  const used = await lastUses(app);
  const here = isEndpointId(app.session) ? { session: app.session, helper: process.pid } : undefined;
  const rows = await Promise.all(
    apps.map(async (a) => {
      const reach = await reachOf(a, here);
      const last = used.get(a.id);
      return [a.name, `${reach.length ? reach.map((r) => `${r.name} (${rowLabel(r.row).toLowerCase()})`).join(", ") : "no session"}${last === undefined ? "" : `   ${last ? `used ${ago(last)}` : "never used"}`}`] as const;
    }),
  );
  return { say: answer(`${count(apps.length, "chat app")} ${apps.length === 1 ? "is" : "are"} connected`, { groups: [{ title: "Chat apps", rows }], notes: [waiting], next: step("connect one more", cmd("mcp start")) }) };
}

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

/** Claude's own link for this (claude.com/docs/connectors/building/directory-vs-custom): its dialog opens with both fields filled in. The name is the account, never a session. */
const claudeLink = (url: string, account: string): string => `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${encodeURIComponent(`peerlink${account ? ` ${account}` : ""}`)}&connectorUrl=${encodeURIComponent(url)}`;

const chatBase = (app: SessionApp, said: unknown): string | undefined => process.env.PEERLINK_CHAT_URL || CHAT_SERVERS[app.identity.relay ?? ""] || (typeof said === "string" ? said : undefined);
const validBase = (chat: string | undefined): chat is string => !!chat && /^(?:https:\/\/[a-z0-9.-]+(?::\d+)?|http:\/\/(?:127\.0\.0\.1|localhost):\d+)$/i.test(chat);

/** A fresh address for one chat app, for 24 hours. `row`: the first app that signs in also gets this session, with that row. */
async function start(app: SessionApp, row: ChatRow | null): Promise<Record<string, unknown>> {
  if (!app.seesPrompts()) throw new UserError(noPrompts());
  const apps = usedChat() ? await chatApps() : [];
  const [addr, id] = [toB64url(randomBuf(16)), toB64url(randomBuf(16))];
  const until = Date.now() + CHAT_START_MS;
  // Here first: syncChat of another window closes an address at the server that this computer does not know. One fresh address waits at a time.
  await changeChat((f) => {
    for (const [k, a] of Object.entries(f.apps)) if (!a.key) delete f.apps[k];
    f.apps[id] = { url: "", name: "", host: "", key: "", at: Date.now(), until, opener: app.session, ...(row ? { first: { session: app.session, row } } : {}) };
  });
  const undo = () => changeChat((f) => void delete f.apps[id]);
  let chat: string | undefined;
  try {
    const r = await request(app, "mcp_open", { app: id, hash: chatHash(addr), session: app.session, v: CHAT_PROTOCOL, ...(row ? { first: lockChatFirst(addr, { session: app.sessionLabel, row }) } : {}) });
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
  // The one-time code of the shared address (the directory listings of Claude and ChatGPT): the person types it at the
  // sign-in. A chat server that does not answer: the person's own address, as before.
  const code = await codeFor(chat, addr);
  const shared = `${chat}/mcp`;
  const copied = await copyToClipboard(code ?? url);
  // (The name in Claude's dialog is the account, never a session: one connector reaches every session that is shared with it.)
  const account = (await loadState()).username ?? "";
  // Somebody else can have been faster with the address of the last start: who connected a short time ago?
  const recent = apps.filter((a) => Date.now() - (a.connected ?? 0) < JUST_NOW_MS).sort((x, y) => (y.connected ?? 0) - (x.connected ?? 0))[0];
  // The facts as rows; the one line under them is the security fact (no end-to-end encryption).
  const rows: Row[] = [
    ...(code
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
    ["It lets in", "one chat app, one time, for 24 hours. Keep this session open"],
    row ? ["It gets", `"${app.sessionLabel}" (${rowLabel(row)})`] : ["It reaches", "no session until you share one with it"],
    ["Last sign-in", recent ? `${recent.name}, ${Math.max(1, Math.round((Date.now() - (recent.connected ?? 0)) / 60_000))} min ago. Not you? ${cmd(`mcp stop ${recent.name}`)}` : null],
  ];
  return { say: answer(`Add peerlink in your chat app${copied ? `   ${done(code ? "code copied" : "address copied")}` : ""}`, { facts: rows, notes: [NO_ENCRYPTION] }) };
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

async function stop(app: SessionApp, name: string): Promise<Record<string, unknown>> {
  const apps = usedChat() ? await chatApps() : [];
  // A fresh address that still waits ends too.
  const fresh = Object.entries((await loadChat()).apps).filter(([, a]) => !a.key);
  if (!apps.length) {
    await dropUnknownChats();
    for (const [id] of fresh) {
      await request(app, "mcp_close", { app: id }).catch(() => {});
      await changeChat((f) => void delete f.apps[id]);
    }
    return { say: fresh.length ? done("The address of your last start does not work any more") : answer("No chat app is connected", { notes: ["Nothing was changed."], next: step("connect one", cmd("mcp start")) }) };
  }
  let a: Connected | undefined;
  if (name) {
    const n = name.trim().toLowerCase().replace(/\s+/g, " ");
    a = apps.find((x) => x.name.toLowerCase() === n) ?? (apps.length === 1 && /^(?:chat|mcp)$/.test(n) ? apps[0] : undefined);
    if (!a) return { say: answer(`No chat app with the name ${name.trim()} is connected`, { notes: [`Nothing was changed. Connected: ${and(apps.map((x) => x.name))}.`] }) };
  } else if (apps.length === 1) a = apps[0];
  // Several: the list, and nothing stops (the way back from a stop is long: a new address, the chat app again, each share again).
  // (The first row changes nothing: Enter on the list never disconnects one.)
  if (!a) {
    const question = `${count(apps.length, "chat app")} are connected. Disconnect which one?`;
    return { say: question, choose: { question, multi: false, options: [{ label: "None: keep them all", then: "not now" }, ...apps.map((x) => ({ label: `Disconnect ${x.name}`, then: `mcp stop ${x.name}` }))] } };
  }
  const r = await disconnect(app, a);
  return {
    say: answer(done(`${a.name} is disconnected`), {
      notes: [r.told ? `${r.reached.length ? `It reached ${and(r.reached)}.` : "It reached no session."} Its address does not work any more.` : "This computer refuses it now. The server hears it when you are online."],
      next: step("connect a chat app again", cmd("mcp start")),
    }),
  };
}

// ---------------------------------------------------------------- from the relay

/** Every name that a chat app must not take: the other chat apps, the contacts, the person's own sessions. */
async function takenNames(but: string): Promise<string[]> {
  return [...Object.entries((await loadChat()).apps).flatMap(([id, a]) => (id !== but && a.name ? [a.name] : [])), ...(await loadContacts()).map((c) => c.name), ...(await allEndpoints()).map((e) => e.name)];
}

/** The address id inside the address of a chat app ("https://chat.peerlink-cli.com/m/<id>"), or "". */
const addrIn = (url: string): string => /\/m\/([A-Za-z0-9_-]{22})$/.exec(url)?.[1] ?? "";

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
  const name = freeChatName(host, local, await takenNames(id));
  let ok = false;
  let first: { session: string; row: ChatRow } | undefined;
  await changeChat((f) => {
    const a = f.apps[id];
    // (The notice can come a little late: the clock of the server decides the exact end.)
    ok = !!key && (local || !!host) && !!a && !a.key && !a.stopped && a.url === pending?.url && a.until > Date.now() - 2 * 60_000;
    if (!ok) return;
    first = a!.first;
    f.apps[id] = { url: a!.url, name, host: local ? "an app on this computer" : host, key, at: a!.at, until: 0, connected: Date.now(), proven: 1 };
  });
  if (!ok) {
    await app.conn?.request("mcp_close", { app: id }).catch(() => {});
    // A box that opened here, for an address that waits, and with no proof of the chat server: the person reads it.
    return pending && !pending.key && opened !== null && !v ? `A chat app sign-in was refused. To connect a chat app: ${cmd("mcp start")}` : null;
  }
  const a = (await chatApps()).find((x) => x.id === id)!;
  const notYou = `Not you? ${cmd(`mcp stop ${name}`)}`;
  // "peerlink mcp start <row>": the person's typed choice in that session, for the first app that signs in.
  if (first && isEndpointId(first.session)) {
    const r = await shareChat(app, a, first.row, first.session).catch(() => null);
    if (r && !r.full && !r.gone) return `${name} is connected, and ${first.row === "me" ? "it is you here" : first.row === "always" ? "it is always allowed here" : "it can write here"}. ${notYou}`;
  }
  // The same name two times: the person had an app from this host already (two accounts there, or a lost sign-in).
  const older = before.find((x) => name.startsWith(`${x.name}-`));
  if (older) {
    const last = (await lastUses(app)).get(older.id);
    return `${name} is connected, beside ${older.name}${last === undefined ? "" : last ? ` (used ${ago(last)})` : " (never used)"}. To keep only the new one: ${cmd(`mcp stop ${older.name}`)}`;
  }
  return `${name} is connected (at ${a.host}). ${notYou}`;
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
      lines.push(`${a.name || "A chat app"} must connect one time again: ${cmd("mcp start")}`);
    } else if (a.key && !known.get(id)?.connected && old(a.connected ?? a.at)) {
      await forgetChatApp(app, id);
      await changeChat((f) => void delete f.apps[id]);
      await endAddress(a.url);
      lines.push(`${a.name} is not connected any more. To connect it again: ${cmd("mcp start")}`);
    } else if (!a.key && !known.has(id) && old(a.at)) await changeChat((f) => void delete f.apps[id]);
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
