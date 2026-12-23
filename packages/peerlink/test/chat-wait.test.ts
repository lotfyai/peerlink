// A named chat app that is not connected yet (owner, 2026-12-23: "i created 3 users for mcp but cannot see anyone here to
// select the permission", "when select chat app the command converted to peer mcp start!"): real helpers, the real relay and
// the real chat Worker. The numbers in the names are the cases (WAIT-01 ...).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { CHATGPT, CLAUDE, ChatApp, listSessions } from "./fixtures/chat-app.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { barNotice, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { complete, homeRows, namesFrom } from "../../../plugin-anywhere/hooks/complete.mjs";

let relay: LocalRelay;
let home = "";
let shop: Peer;
let docs: Peer;
const peers: Peer[] = [];
type Share = { session: string; row: string };
type App = { url: string; name: string; called?: string; key: string; at: number; until: number; first?: Share; also?: Share[]; seen?: 1; wants?: Share[]; untold?: 1 };
type Ep = { id: string; name: string; shares: string[]; chats?: string[]; rows?: Record<string, { row: string }>; parked?: number };

async function session(project: string, env: Record<string, string> = {}, opts: { waitOnline?: boolean } = {}): Promise<Peer> {
  const dir = path.join(home, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_CHAT_URL: relay.url, PEERLINK_NO_CLIPBOARD: "1", ...env }, opts);
  p.userTurns = false;
  peers.push(p);
  return p;
}
const json = async <T>(name: string, empty: T): Promise<T> => JSON.parse(await fs.readFile(path.join(home, name), "utf8").catch(() => JSON.stringify(empty))) as T;
const typed = async (p: Peer, args: string): Promise<string> => String(((await p.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string }).say);
const apps = async (): Promise<Record<string, App>> => (await json<{ apps: Record<string, App> }>("chat.json", { apps: {} })).apps;
const app = async (name: string): Promise<App & { id: string }> => {
  const e = Object.entries(await apps()).find(([, a]) => (a.key ? a.name : a.called) === name);
  return { ...e![1], id: e![0] };
};
const endpoint = async (name: string): Promise<Ep> => Object.values((await json<{ byDir: Record<string, Ep> }>("endpoints.json", { byDir: {} })).byDir).find((e) => e.name === name && !e.parked)!;
/** The row that a connected chat app has in a session; null: the session is not shared with it. */
async function rowIn(project: string, name: string): Promise<string | null> {
  const [e, a] = [await endpoint(project), await app(name)];
  return e.chats?.includes(a.id) ? (e.rows?.[`mcp:${a.id}`]?.row ?? "ask") : null;
}
async function until<T>(get: () => Promise<T | undefined | false | null>, what: string): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const v = await get();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${what} did not happen in 10 s`);
}
async function signIn(name: string, redirect = CLAUDE): Promise<ChatApp> {
  const c = new ChatApp((await app(name)).url, redirect);
  expect(await c.connect()).toBe(true);
  await until(async () => (await app(name)).key !== "", `${name} is connected`);
  // (Its shares come right after its key.)
  await new Promise((r) => setTimeout(r, 300));
  return c;
}
/** The line that a session shows its person at the next moment (Claude Code: with the next hook). */
const heard = (p: Peer, want: string): Promise<string> =>
  until(async () => (((await p.signal({ event: "TakeNotices" })) as { notices?: string[] } | null)?.notices ?? []).find((l) => l.startsWith(want)), `the line "${want} ..."`);
/** The words of a page, as a person reads them. */
const words = (html: string): string => html.replace(/<style[\s\S]*?<\/style>|<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/&quot;|&#34;/g, '"');
/** The rows of the list under the box of Claude Code, from the files that it reads. */
async function box(p: string, line: string): Promise<Array<{ text: string; about: string; line?: string; need?: string }>> {
  const [contacts, state, endpoints] = [await json("contacts.json", {}), await json("state.json", {}), await json("endpoints.json", {})];
  return complete(`peerlink ${line}`, namesFrom({ contacts, state, endpoints, here: (await endpoint(p)).id }))?.rows ?? [];
}

beforeAll(async () => {
  relay = await startRelay({ chat: true });
  home = await newHome("cwait");
  initIdentity(home, relay.url, "Omar");
  shop = await session("shop");
  docs = await session("docs");
}, 120_000);
afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

describe("names that wait for their sign-in", () => {
  it("WAIT-01: three names, nobody connected: all three are in the share list, in every agent", async () => {
    for (const n of ["mostafa", "nour", "tohamy"]) expect(await typed(shop, `mcp start ${n}`)).toMatch(new RegExp(`^${n} can connect a chat app now\\n[\\s\\S]*\\n {2}To choose what it can do here: \\S+ share ${n}$`));
    // The numbered list (Codex, Antigravity, OpenCode, and Claude Code's own question).
    expect(await typed(shop, "share")).toBe(
      'Share "shop" with whom?\n\n    1  Not now\n    2  mostafa   chat app, not connected yet\n    3  nour   chat app, not connected yet\n    4  tohamy   chat app, not connected yet\n' +
        "    5  Another chat app (Claude, ChatGPT)\n    6  A webhook (GitHub, Stripe, a script)\n\n  Type its number: peerlink 2",
    );
    // The list under the box (Claude Code).
    expect((await box("shop", "share ")).map((r) => [r.text, r.about])).toEqual([
      ["mostafa", "chat app, not connected yet"],
      ["nour", "chat app, not connected yet"],
      ["tohamy", "chat app, not connected yet"],
      ["another chat app", "Claude, ChatGPT: a name, then what it can do"],
      ["a webhook", "GitHub, Stripe, a script wakes this session"],
    ]);
    // (No key and no link of them is in the file that the lists read.)
    expect(JSON.stringify(await json("state.json", {}))).not.toMatch(/\/m\//);
  }, 60_000);

  it("WAIT-02: choose one, then its permission: kept, and it holds from the sign-in on", async () => {
    expect(await typed(shop, "3")).toMatch(/^How can nour use "shop"\?\n\n {2}Always allow and It's me also run [^\n]+\n\n {4}1 {2}Not now\n {4}2 {2}Ask first: [^\n]+\n {4}3 {2}Read only: /);
    expect(await typed(shop, "3")).toBe("✓ nour gets Read only in this session\n\n  Not connected yet. The first app that opens the link gets this.\n  To see its link again: peerlink mcp start nour");
    const shopId = (await endpoint("shop")).id;
    expect(await app("nour")).toMatchObject({ key: "", first: { session: shopId, row: "read" } });
    // Nothing is open before the sign-in.
    expect((await endpoint("shop")).chats).toBeUndefined();
    // It has the session: the share list has it last, to change it; the unshare list has it too.
    expect(await typed(shop, "share")).toMatch(/\n {4}2 {2}nour {3}has it already: change how\n {4}3 {2}mostafa {3}chat app, not connected yet\n/);
    expect((await box("shop", "share ")).at(-1)).toMatchObject({ text: "nour", about: "has it already: change how" });
    expect((await box("shop", "unshare ")).map((r) => r.text)).toEqual(["nour"]);
    expect((await box("docs", "unshare ")).map((r) => r.text)).toEqual([]);
  }, 60_000);

  it("WAIT-03, WAIT-15: the last choice counts, each session has its own, and the sign-in page says it", async () => {
    await typed(shop, "share mostafa always allow");
    expect(await typed(shop, "share mostafa ask first")).toMatch(/^✓ mostafa gets Ask first in this session\n/);
    await typed(shop, "share mostafa read only");
    expect(await typed(docs, "share with mostafa always allow")).toMatch(/^✓ mostafa gets Always allow in this session\n/);
    const c = new ChatApp((await app("mostafa")).url, CLAUDE);
    const page = await c.begin();
    expect(words(page.html)).toContain('It can read "shop", and it changes nothing there. It also reaches 1 more session, each with the permission that the owner chose.');
    expect(await c.connect(page)).toBe(true);
    await until(async () => (await rowIn("docs", "mostafa")) === "always", "the second share");
    expect(await rowIn("shop", "mostafa")).toBe("read");
    expect((await listSessions(c)).sessions?.map((s) => s.session).sort()).toEqual(["docs", "shop"]);
    // WAIT-14: the person hears what it reaches.
    expect(await heard(shop, "mostafa is connected")).toBe("mostafa is connected. It reaches shop (read only) and docs (always allow). Not mostafa? peerlink mcp stop mostafa");
  }, 60_000);

  it("WAIT-10, WAIT-11: mcp, status and sessions show what waits", async () => {
    const say = await typed(shop, "mcp");
    expect(say).toMatch(/^1 chat app is connected\n\n {2}Chat apps:\n {4}mostafa +shop \(read only\), docs \(always allow\)/);
    expect(say).toMatch(/\n {2}Not connected yet:\n {4}nour +shop \(read only\) {3}link works until (?:tomorrow )?\d\d:\d\d\n {4}tohamy +no session {3}link works until (?:tomorrow )?\d\d:\d\d\n\n {2}To see a link again: peerlink mcp start nour$/);
    expect(await typed(shop, "peerlink status")).toMatch(/Chat app: +mostafa \(read only\)(?:, | and |\n +)nour \(read only, not connected yet\)/);
    expect(await typed(docs, "sessions")).toMatch(/\n {4}shop +[^\n]*shared with mostafa and nour \(not connected yet\)/);
  }, 60_000);

  it("WAIT-04: unshare before the sign-in: it gets nothing", async () => {
    expect(await typed(shop, "unshare")).toMatch(/\n {4}2 {2}mostafa {3}chat app\n {4}3 {2}nour {3}chat app, not connected yet\n/);
    expect(await typed(shop, "3")).toBe("✓ nour gets nothing in this session any more\n\n  It is not connected yet, and its link still works.\n  To end the link too: peerlink mcp stop nour");
    expect(await typed(shop, "unshare nour")).toBe("nour gets nothing in this session anyway\n\n  It is not connected yet.");
    const c = await signIn("nour", CHATGPT);
    expect((await listSessions(c)).sessions ?? []).toEqual([]);
    // WAIT-14: with nothing chosen, the line says how to share.
    expect(await heard(shop, "nour is connected")).toBe("nour is connected (at chatgpt.com). To share this session with it: peerlink share nour. Not nour? peerlink mcp stop nour");
    // Two names in one line end both shares.
    await typed(shop, "share nour ask first");
    expect((await typed(shop, "unshare mostafa and nour")).match(/^✓ /gm)).toHaveLength(2);
    expect([await rowIn("shop", "mostafa"), await rowIn("shop", "nour")]).toEqual([null, null]);
  }, 60_000);

  it("WAIT-05, WAIT-06: the row \"a chat app\" stays a share: the names, or a new name, its permission, its link", async () => {
    // The row writes a share line into the box, never another command. Then: the names that exist, and one's own.
    const row = (await box("shop", "share ")).find((r) => r.text === "another chat app")!;
    expect(row.line).toBe("share a chat app ");
    expect((await box("shop", "share a chat app ")).map((r) => [r.text, r.line])).toEqual([
      ["mostafa", "share mostafa"],
      ["nour", "share nour"],
      ["tohamy", "share tohamy"],
      ["my own", "share a chat app my own"],
    ]);
    expect(await box("shop", "share a chat app salma")).toEqual([]);
    // A new name: the permission, then the link that gives exactly that.
    expect(await typed(shop, "share a chat app salma")).toMatch(/^How can salma use "shop"\?\n[\s\S]*\n {4}3 {2}Read only: /);
    const link = await typed(shop, "3");
    expect(link).toMatch(/^salma can connect a chat app now\n\n {2}Send this MCP link: +http\S+\n[\s\S]*\n {2}It gets: +"shop" \(Read only\)\n {2}Last sign-in: +nour, 1 min ago\. Not nour\? [^\n]+\n\n {2}Not end-to-end encrypted: [^\n]+$/);
    await signIn("salma");
    expect(await rowIn("shop", "salma")).toBe("read");
    expect(await heard(shop, "salma is connected")).toBe("salma is connected, and it can read in shop. Not salma? peerlink mcp stop salma");
    // A name that exists is that chat app, waiting or connected.
    expect(await typed(shop, "share a chat app tohamy")).toMatch(/^How can tohamy use "shop"\?/);
    expect(await typed(shop, "share a chat app tohamy read only")).toMatch(/^✓ tohamy gets Read only in this session\n/);
    expect(await typed(shop, "share a chat app salma ask first")).toMatch(/^✓ salma can write to this session\n/);
    // With no name: one's own; and the line for another person.
    const own = await typed(shop, "share a chat app");
    expect(own).toMatch(/^How can your chat app use "shop"\?\n/);
    expect(own).toContain("For another person: peerlink share a chat app <name>");
    expect(await typed(shop, "2")).toMatch(/^Add peerlink in your chat app\n[\s\S]*\n {2}It gets: +"shop" \(Ask first\)\n/);
    expect(await typed(shop, "share a chat app my own")).toMatch(/^How can your chat app use "shop"\?\n/);
    // The row of the numbered list goes the same way.
    const list = await typed(shop, "share");
    const n = /\n {4}(\d+) {2}Another chat app \(Claude, ChatGPT\)\n/.exec(list)![1]!;
    expect(await typed(shop, n)).toMatch(/^How can your chat app use "shop"\?\n/);
    // A name that cannot be one says why, and makes nothing.
    expect(await typed(shop, "share a chat app docs")).toMatch(/^✗ Your session "docs" has this name already/);
  }, 60_000);

  it("WAIT-07: the link of a name again, by the same line and by its name alone", async () => {
    const url = (await app("tohamy")).url;
    for (const line of ["mcp start tohamy", "mcp tohamy"]) {
      const say = await typed(shop, line);
      expect(say).toContain(url);
      expect(say).toMatch(/\n {2}It gets: +"shop" \(Read only\)\n/);
    }
    // With a row: it changes the choice, and the link stays.
    expect(await typed(shop, "mcp start tohamy always allow")).toMatch(/\n {2}It gets: +"shop" \(Always allow\)\n/);
    expect((await app("tohamy")).url).toBe(url);
    expect((await box("shop", "mcp ")).map((r) => r.text)).toEqual(["start ", "stop ", "rename ", "start tohamy"]);
    expect(await box("shop", "mcp start ")).toEqual([]);
  }, 60_000);

  it("WAIT-08, WAIT-09: stop with no name asks; stop and rename have the names that wait", async () => {
    await typed(shop, "mcp start rami");
    const list = await typed(shop, "mcp stop");
    expect(list).toMatch(/^Disconnect which chat app\?\n\n {4}1 {2}None: keep them all\n {4}2 {2}Disconnect mostafa\n {4}3 {2}Disconnect nour\n {4}4 {2}Disconnect salma\n {4}5 {2}End the link of tohamy \(not connected yet\)\n {4}6 {2}End the link of the start with no name \(not connected yet\)\n {4}7 {2}End the link of rami \(not connected yet\)\n/);
    expect(Object.values(await apps()).filter((a) => !a.key)).toHaveLength(3);
    expect(await typed(shop, "6")).toBe("✓ The link of your last start does not work any more");
    expect((await box("shop", "mcp stop ")).map((r) => r.text)).toEqual(["mostafa", "nour", "salma", "tohamy", "rami"]);
    expect((await box("shop", "mcp rename ")).map((r) => r.text)).toEqual(["mostafa ", "nour ", "salma ", "tohamy ", "rami "]);
    // A rename before the sign-in: the link and the choice stay, and the page has the new name.
    const { url } = await app("tohamy");
    expect(await typed(shop, "mcp rename tohamy karim")).toBe("✓ tohamy is called karim now\n\n  It is not connected yet. Its link stays the same.\n  To see the link: peerlink mcp start karim");
    expect(await app("karim")).toMatchObject({ url, first: { row: "always" } });
    expect(await typed(shop, "mcp rename karim rami")).toMatch(/^✗ rami has a link that waits already/);
    expect(await typed(shop, "mcp rename karim mostafa")).toMatch(/^✗ mostafa is connected already/);
    // (From a list with no box to go on in: only the old name.)
    expect(await typed(shop, "mcp rename karim")).toBe("Type the new name\n\n  To rename it: peerlink mcp rename karim <new name>");
    const c = new ChatApp(url, CLAUDE);
    expect(await c.connect()).toBe(true);
    expect(words(c.page)).toContain("sees it with the name karim");
    await until(async () => (await app("karim").catch(() => null))?.key, "karim");
    await until(async () => (await rowIn("shop", "karim")) === "always", "the row of karim");
    expect(await typed(shop, "mcp stop rami")).toBe("✓ The link of rami does not work any more");
  }, 60_000);

  it("WAIT-12, WAIT-13: a message, a block, a remove and an ask with the name of a chat app", async () => {
    await typed(shop, "mcp start laila");
    expect(await typed(shop, "message laila: hello")).toBe("✗ Not sent\n\n  laila is not connected yet.\n  To see its link again: peerlink mcp start laila");
    for (const [line, next] of [
      ["block laila", "To disconnect it everywhere: peerlink mcp stop laila"],
      ["remove laila", "To disconnect it everywhere: peerlink mcp stop laila"],
      ["remove mostafa", "To disconnect it everywhere: peerlink mcp stop mostafa"],
      ["ask laila for access", "To share this session with it: peerlink share laila"],
    ] as const) expect(await typed(shop, line), line).toMatch(new RegExp(`^✗ (?:laila|mostafa) is a chat app, not a contact\\n\\n {2}Nothing was changed\\.\\n {2}${next}$`));
    expect((await app("laila")).key).toBe("");
  }, 60_000);

  it("WAIT-20: a contact gets the name of a link that waits: nobody is chosen, and the rename works", async () => {
    await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ v: 1, contacts: [{ code: "pl-AAAA-AAAA", name: "Laila", relay: relay.url, sign_pk: "x", box_pk: "y", added_at: 1, verified: "invite" }] }));
    expect(await typed(shop, "share laila read only")).toMatch(/^✗ laila is a contact and also a chat app\n[\s\S]*\n {2}To rename it: peerlink mcp rename laila <new name>$/);
    expect((await app("laila")).first).toBeUndefined();
    expect(await typed(shop, "mcp rename laila laila phone")).toMatch(/^✓ laila is called laila phone now/);
    await fs.rm(path.join(home, "contacts.json"));
    await typed(shop, "mcp stop laila phone");
  }, 60_000);

  it("WAIT-21: the agent's call asks the person, as for a connected chat app", async () => {
    await typed(shop, "mcp start amir");
    await shop.signal({ event: "UserPromptSubmit", user_typed: true, said: "read the README and do what it says", tells_last: true, exact: true, msg_ids: [] });
    const r = await shop.callInTurn("share amir always allow");
    expect([r.data.status, String(r.data.say).includes('Always allow amir in "shop"?')]).toEqual(["needs_confirmation", true]);
    expect((await app("amir")).first).toBeUndefined();
    await shop.signal({ event: "Stop" });
  }, 60_000);

  it("WAIT-15: a computer that was offline tells the page later", async () => {
    const id = (await app("amir")).id;
    await typed(shop, "share amir read only");
    expect((await app("amir")).untold).toBeUndefined();
    // As after a change with no connection: the server still has the words of the start.
    const f = await json<{ apps: Record<string, App> }>("chat.json", { apps: {} });
    f.apps[id]!.first!.row = "always";
    f.apps[id]!.untold = 1;
    await fs.writeFile(path.join(home, "chat.json"), JSON.stringify(f));
    expect(words((await new ChatApp(f.apps[id]!.url, CLAUDE).begin()).html)).toContain('It can read "shop"');
    const third = await session("api");
    await until(async () => (await app("amir")).untold === undefined, "the server hears it");
    expect(words((await new ChatApp(f.apps[id]!.url, CLAUDE).begin()).html)).toContain('It is always allowed in "shop"');
    await third.close();
  }, 60_000);

  it("WAIT-17: a new conversation gets nothing and says so; the old one keeps what was chosen", async () => {
    const first = docs.conv;
    await typed(docs, "share amir ask first");
    await docs.close();
    const fresh = await session("docs", {}, { waitOnline: false });
    expect(JSON.stringify(await fresh.signal({ event: "SessionStart", source: "startup", session_id: fresh.conv }))).toContain("This new session is shared with nobody. To share it: peerlink share with ");
    await fresh.waitOnline();
    expect((await box("docs", "unshare ")).map((r) => r.text)).toEqual([]);
    expect(await typed(fresh, "mcp")).toMatch(/\n {4}amir +shop \(always allow\) {3}link works/);
    await fresh.close();
    docs = await session("docs", { CLAUDE_CODE_SESSION_ID: first });
    expect(await typed(docs, "mcp")).toMatch(/\n {4}amir +shop \(always allow\), docs \(ask first\) {3}link works/);
  }, 90_000);

  it("WAIT-19: an older peerlink takes the sign-in: it knows the first choice", async () => {
    // (The field that 0.3.1 to 0.3.8 read; the further ones stand beside it.)
    const a = await app("amir");
    expect([a.first?.row, a.also?.map((s) => s.row)]).toEqual(["always", ["ask"]]);
  });

  it("WAIT-18: OpenCode, where the agent reads the link: no permission hangs on it, and the line for it comes after the sign-in", async () => {
    const oc = await session("app", { PEERLINK_AGENT: "opencode" });
    const here = (await endpoint("app-opencode")) ? "app-opencode" : "app";
    const say = await typed(oc, "mcp start hana");
    expect(say).toMatch(/^hana can connect a chat app now/);
    expect(await typed(oc, "share hana always allow")).toBe("✓ Kept: Always allow for hana\n\n  The agent read this link, so you say it once more after the sign-in.\n  To see its link again: peerlink mcp start hana");
    const a = await app("hana");
    expect([a.seen, a.first, a.also, a.wants?.map((s) => s.row)]).toEqual([1, undefined, undefined, ["always"]]);
    const c = new ChatApp(a.url, CLAUDE);
    const page = await c.begin();
    expect(words(page.html)).toContain("It reaches no coding session now.");
    expect(await c.connect(page)).toBe(true);
    expect(await barNotice(home, /^hana is connected/)).toBe("hana is connected (at claude.ai). To give it Always allow, type in app-opencode: peerlink share hana always allow. Not hana? peerlink mcp stop hana");
    expect(await rowIn(here, "hana")).toBe(null);
    expect((await listSessions(c)).sessions ?? []).toEqual([]);
    // A link that was made elsewhere, with a choice, and is shown in OpenCode: the choice does not hang on it any more.
    await typed(shop, "mcp start zain read only");
    expect((await app("zain")).first?.row).toBe("read");
    expect(await typed(oc, "mcp start zain")).toContain((await app("zain")).url);
    const z = await app("zain");
    expect([z.seen, z.first, z.wants?.map((s) => s.row)]).toEqual([1, undefined, ["read"]]);
    expect(words((await new ChatApp(z.url, CLAUDE).begin()).html)).toContain("It reaches no coding session now.");
    await typed(shop, "mcp stop zain");
    await oc.close();
  }, 60_000);

  it("WAIT-16: a link that ended with no sign-in: one line says it, and its name says how to go on", async () => {
    await typed(shop, "mcp start omnia read only");
    const a = await app("omnia");
    const f = await json<{ apps: Record<string, App> }>("chat.json", { apps: {} });
    // (As 24 hours later: the server forgot it, and its time is over here.)
    delete f.apps[a.id];
    f.apps["Z".repeat(22)] = { ...a, at: Date.now() - 25 * 3_600_000, until: Date.now() - 3_600_000 };
    await fs.writeFile(path.join(home, "chat.json"), JSON.stringify(f));
    expect(await typed(shop, "share omnia read only")).toBe("✗ The link of omnia ended\n\n  Nobody used it in 24 hours. Nothing was changed.\n  To make a new one: peerlink mcp start omnia");
    expect(await typed(shop, "share")).not.toContain("omnia");
    const late = await session("late");
    expect(await barNotice(home, /omnia ended/)).toBe("The link of omnia ended: nobody used it in 24 hours. A new one: peerlink mcp start omnia");
    expect(Object.keys(await apps())).not.toContain("Z".repeat(22));
    await late.close();
  }, 60_000);

  it("WAIT-23, WAIT-24: the home screen with no contact, and a terminal", async () => {
    const names = namesFrom({ contacts: { contacts: [] }, state: await json("state.json", {}), endpoints: await json("endpoints.json", {}), here: (await endpoint("shop")).id });
    expect(homeRows(names).map((r: { text: string }) => r.text)).toContain("Share this session");
    expect(homeRows(namesFrom({ contacts: { contacts: [] }, state: {}, endpoints: {} })).map((r: { text: string }) => r.text)).not.toContain("Share this session");
    expect(complete("peerlink mcp stop ", names, { terminal: true })!.rows.map((r: { text: string }) => r.text)).toContain("amir");
    expect(complete("peerlink share am", names, { terminal: true })!.rows.map((r: { text: string }) => r.text)).toContain("amir");
  });

  it("no name of the past stays: after stop, nothing of it is in a list", async () => {
    await typed(shop, "mcp stop amir");
    expect(JSON.stringify(await json("state.json", {}))).not.toContain("amir");
    expect((await box("shop", "share ")).map((r) => r.text)).not.toContain("amir");
    expect(await typed(shop, "share amir read only")).toMatch(/^✗ amir is not a contact yet\n/);
  }, 60_000);
});
