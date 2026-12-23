// A name for each connection of a chat app (owner, 2026-12-22: "start mcp and add a name ... so I can share and cancel it by
// name"): real helpers, the real relay and the real chat Worker in one local server, and chat apps that sign in as Claude does.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { CHATGPT, CLAUDE, ChatApp, askSession, listSessions } from "./fixtures/chat-app.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

let relay: LocalRelay;
let home = "";
let shop: Peer;
const peers: Peer[] = [];
type App = { url: string; name: string; called?: string; key: string; until: number };
const typed = async (args: string): Promise<string> => String(((await shop.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string }).say);
const apps = async (): Promise<App[]> => Object.values((JSON.parse(await fs.readFile(path.join(home, "chat.json"), "utf8").catch(() => '{"apps":{}}')) as { apps: Record<string, App> }).apps);
const code = async (called?: string): Promise<App | undefined> => (await apps()).find((a) => !a.key && a.called === called);
const names = async (): Promise<string[]> => (await apps()).filter((a) => a.key).map((a) => a.name).sort();
async function until(ok: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${what} did not happen in 10 s: ${JSON.stringify(await apps())}`);
}
/** The chat app signs in at the waiting address of this name. The page after "Connect". */
async function signIn(called: string | undefined, redirect = CLAUDE): Promise<{ app: ChatApp }> {
  const app = new ChatApp((await code(called))!.url, redirect);
  const before = (await names()).length;
  expect(await app.connect()).toBe(true);
  await until(async () => (await names()).length === before + 1, "the connection");
  return { app };
}

beforeAll(async () => {
  relay = await startRelay({ chat: true });
  home = await newHome("cnames");
  initIdentity(home, relay.url, "Omar");
  const dir = path.join(home, "projects", "shop");
  await fs.mkdir(dir, { recursive: true });
  shop = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_CHAT_URL: relay.url, PEERLINK_NO_CLIPBOARD: "1" });
  shop.userTurns = false;
  peers.push(shop);
}, 90_000);
afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

describe("a name for each connection", () => {
  it("two names: two codes wait at the same time, each connects under its own name, and the list shows them", async () => {
    const said = await typed("mcp start mostafa");
    if (process.env.SHOW) console.log(said);
    // One link to send, the code beside it, and the next step with the name.
    expect(said).toMatch(/^mostafa can connect a chat app now\n\n {2}Send this MCP link: +http\S+\/m\/[\w-]{22}\n {2}They can: +open it, or add it as an MCP server in their app\n {2}Or this code: +[0-9A-Z]{4}-[0-9A-Z]{4} [^\n]*\n/);
    expect(said).toMatch(/\n {2}To choose what it can do here: \S+ share mostafa$/);
    expect(await typed("mcp start muse")).toMatch(/^muse can connect a chat app now\n/);
    expect(await typed("mcp")).toMatch(/^No chat app is connected\n\n {2}Not connected yet:\n {4}mostafa {3}no session {3}link works until (?:tomorrow )?\d\d:\d\d\n {4}muse {6}no session {3}link works until (?:tomorrow )?\d\d:\d\d\n\n {2}To see a link again: \S+ mcp start mostafa$/);
    // The first code still works after the second start.
    const { app } = await signIn("mostafa");
    expect(await names()).toEqual(["mostafa"]);
    await signIn("muse", CHATGPT);
    expect(await names()).toEqual(["mostafa", "muse"]);
    // (Behind a name of the person's own, the list says where the app is.)
    expect(await typed("mcp")).toMatch(/^2 chat apps are connected\n\n {2}Chat apps:\n {4}mostafa {3}no session[^\n]* claude\.ai\n {4}muse {6}no session[^\n]* chatgpt\.com\n/);
    expect((await listSessions(app)).status).toBe(200);
  }, 60_000);

  it("share, message, unshare by that name; another connection is not touched", async () => {
    expect(await typed("share with mostafa always allow")).toMatch(/^✓ mostafa /i);
    const app = new ChatApp((await apps()).find((a) => a.name === "mostafa")!.url, CLAUDE);
    void app; // (The address opens nothing any more: the app of the test before has the token.)
    expect(await typed("mcp")).toMatch(/mostafa {3}shop \(always allow\)/);
    expect(await typed("mcp")).toMatch(/muse {6}no session/);
    expect(await typed("unshare mostafa")).toMatch(/^✓ mostafa cannot write to this session any more/);
  }, 60_000);

  it("a message of a named connection comes from that name, and from the host's name nowhere", async () => {
    await typed("mcp start phone it's me");
    const { app } = await signIn("phone");
    const asked = askSession(app, "shop", "are the tests green?");
    const e = await shop.waitEvent((x) => x.meta.chat_app === "true");
    expect([e.meta.from_name, JSON.stringify(e).includes("claude chat")]).toEqual(["phone", false]);
    await shop.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, exact: true, from: e.meta.from_name, msg_ids: [e.meta.msg_id] });
    await shop.call("reply", { msg_id: e.meta.msg_id, text: "yes, all" });
    expect((await asked).answer).toContain("yes, all");
    await shop.signal({ event: "Stop" });
  }, 60_000);

  it("the page after the sign-in names the connection, and the command with that name", async () => {
    await typed("mcp start tablet");
    const app = new ChatApp((await code("tablet"))!.url, CLAUDE);
    expect(await app.connect()).toBe(true);
    const html = app.page;
    expect(html).toContain("<h1>Claude is connected</h1>");
    // The reader can be another person: the page says who shares, and never "you share" or "your session".
    const text = html.replace(/<style[\s\S]*?<\/style>|<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(text).toContain("It reaches no coding session yet. The owner shares each session with it. The owner sees it with the name tablet .");
    expect(text).toContain("Next, the owner types this in the coding session that it may reach: /peer share tablet");
    expect(text).not.toMatch(/\byour(?: own)? (?:coding )?session|\byou share\b/i);
    await until(async () => (await names()).includes("tablet"), "tablet");
  }, 60_000);

  it("stop by name: a connection; a code that nobody used; a name that nothing has", async () => {
    const url = (await apps()).find((a) => a.name === "muse")!.url;
    expect(await typed("mcp stop muse")).toMatch(/^✓ muse is disconnected/);
    expect((await names()).includes("muse")).toBe(false);
    void url;
    await typed("mcp start guest");
    const guest = (await code("guest"))!.url;
    await typed("mcp start other");
    expect(await typed("mcp stop guest")).toBe("✓ The link of guest does not work any more");
    expect((await new ChatApp(guest, CLAUDE).begin()).status).toBe(404);
    // The other code still waits, and no connection was touched.
    expect((await new ChatApp((await code("other"))!.url, CLAUDE).begin()).status).toBe(200);
    expect(await names()).toEqual(["mostafa", "phone", "tablet"]);
    expect(await typed("mcp stop nobody")).toMatch(/^No chat app has the name nobody\n\n {2}Nothing was changed\. Their names: mostafa, phone, tablet and 1 more\.$/);
    await typed("mcp stop other");
  }, 60_000);

  it("the same name again: the same link, it was sent already; a start with no name ends only the code with no name", async () => {
    await typed("mcp start guest");
    const first = (await code("guest"))!.url;
    const again = await typed("mcp start guest");
    expect(again).toContain(first);
    expect(again).toMatch(/\n {2}It lets in: +one chat app, until (?:tomorrow )?\d\d:\d\d: the same link as before\n/);
    expect((await new ChatApp(first, CLAUDE).begin()).status).toBe(200);
    await typed("mcp start");
    const bare = (await code())!.url;
    await typed("mcp start");
    expect((await new ChatApp(bare, CLAUDE).begin()).status).toBe(404);
    expect((await new ChatApp((await code("guest"))!.url, CLAUDE).begin()).status).toBe(200);
    // With no name the connection is called as before.
    await signIn(undefined);
    expect(await names()).toContain("claude chat");
    await typed("mcp stop guest");
  }, 60_000);

  it("rename: a connection that exists gets another name, and its sessions and rows stay", async () => {
    await typed("share with claude chat always allow");
    expect(await typed("mcp rename claude chat laptop")).toMatch(/^✓ claude chat is called laptop now/);
    expect(await names()).toEqual(["laptop", "mostafa", "phone", "tablet"]);
    expect(await typed("mcp")).toMatch(/laptop {4}shop \(always allow\)/);
    expect(await typed("mcp rename nobody x")).toMatch(/^Which chat app gets the new name\?/);
    expect(await typed("mcp rename laptop phone")).toMatch(/^✗ phone is connected already/);
    expect(await names()).toEqual(["laptop", "mostafa", "phone", "tablet"]);
  }, 60_000);

  it("a name that would be read as something else opens nothing: a command word, a contact, a session, a long one", async () => {
    const before = (await apps()).length;
    for (const [line, says] of [
      ["mcp start all", /^✗ "all" cannot be a name/],
      ["mcp start 12", /^✗ "12" cannot be a name/],
      ["mcp start shop", /^✗ Your session "shop" has this name already/],
      ["mcp start mostafa", /^✗ mostafa is connected already/],
      [`mcp start ${"a".repeat(31)}`, /^✗ This name is too long/],
    ] as Array<[string, RegExp]>) expect(await typed(line), line).toMatch(says);
    await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ v: 1, contacts: [{ code: "pl-AAAA-AAAA", name: "Sara", relay: relay.url, sign_pk: "x", box_pk: "y", added_at: 1, verified: "invite" }] }));
    expect(await typed("mcp start sara")).toMatch(/^✗ Sara is a contact/);
    expect((await apps()).length).toBe(before);
    // The app's own word is no name: the name comes from its host, as before.
    expect(await typed("mcp start chatgpt")).toMatch(/^Add peerlink in your chat app/);
    await typed("mcp start");
  }, 60_000);

  it("a contact that comes later with the same name: nobody is chosen, and the step is a new name", async () => {
    await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ v: 1, contacts: [{ code: "pl-AAAA-AAAA", name: "Mostafa", relay: relay.url, sign_pk: "x", box_pk: "y", added_at: 1, verified: "invite" }] }));
    expect(await typed("share with mostafa it's me")).toMatch(/^✗ mostafa is a contact and also a chat app\n\n {2}Nothing was changed\.[^\n]*\n {2}To rename it: \S+ mcp rename mostafa <new name>$/);
    expect(await typed("mcp")).toMatch(/mostafa {3}no session/);
  }, 60_000);

  it("the agent cannot make a named code by itself", async () => {
    const r = await shop.call("command", { args: "mcp start evil" });
    expect(String(r.data?.say ?? r.text)).toContain("Nothing was opened");
    expect((await apps()).some((a) => a.called === "evil")).toBe(false);
  });

  it("the link of a named start is a page for the other person: a button for Claude, the address for ChatGPT, nothing used up", async () => {
    await typed("mcp start nour");
    const url = (await code("nour"))!.url;
    const r = await fetch(url, { headers: { accept: "text/html" } });
    const html = await r.text();
    expect([r.status, html.includes("<h1>Connect your chat app</h1>"), html.includes("of the person who sent it to you")]).toEqual([200, true, true]);
    expect(html).toContain(`href="https://claude.ai/customize/connectors?modal=add-custom-connector&#38;connectorName=peerlink&#38;connectorUrl=${encodeURIComponent(url)}"`);
    // Opened in a browser (or by a link preview), it still lets the chat app in.
    await signIn("nour");
    expect(await names()).toContain("nour");
    await typed("mcp stop nour");
  }, 60_000);

  it("the other person signs in later: the session of the start is closed, and another open session on this computer takes it", async () => {
    const dir = path.join(home, "projects", "docs");
    await fs.mkdir(dir, { recursive: true });
    const docs = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_CHAT_URL: relay.url, PEERLINK_NO_CLIPBOARD: "1" });
    docs.userTurns = false;
    expect(String(((await docs.signal({ event: "RunCommand", args: "mcp start salma", prefixed: true })) as { say?: string }).say)).toMatch(/^salma can connect/);
    await docs.close();
    const { app } = await signIn("salma");
    expect(await names()).toContain("salma");
    // It reaches nothing until the owner shares a session, and then its name only: no folder.
    expect((await listSessions(app)).sessions ?? []).toEqual([]);
    await typed("share with salma ask first");
    await until(async () => ((await listSessions(app)).sessions ?? []).length === 1, "the share");
    expect((await listSessions(app)).sessions).toEqual([{ session: "shop", state: "open" }]);
    await typed("mcp stop salma");
  }, 60_000);

  it("webhooks have names too: start, see and stop by name", async () => {
    expect(await typed("webhook start muse")).toMatch(/muse/);
    expect(await typed("webhook")).toMatch(/\n {4}muse {3}/);
    expect(await typed("webhook stop muse")).toMatch(/muse/);
    expect(await typed("webhook")).toMatch(/^No webhook wakes this session/);
  }, 60_000);
});
