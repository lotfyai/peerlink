// One connection for a chat app, then the person shares sessions with it (CASES.md, section CHATONE): the relay with the
// real chat Worker in front of it, a chat app with the real sign-in, and the helper of each session on a WebSocket
// (chat-helper.ts). The server keeps no question, no answer and no file: every test here that reads the storage checks it.
import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { CHAT_PROTOCOL, chatHash, chatKeyHash, chatNameTag, chatProof, lockChatFirst, lockChatName, openChatName, lockCheckedFile, lockForPage, randomBytes, sealBox, sealCheckedFile, toB64, toB64url, toHex, ulid, unlockCheckedFile, utf8, type ChatPlain, type Limits } from "@peerlink/protocol";
import { sha256 } from "@noble/hashes/sha2.js";
import { ChatApp, ISSUER } from "../../chat/test/client.ts";
import { keys as addresses } from "../src/shards.ts";
import type { Mailbox } from "../src/presence.ts";
import { Account, CHATGPT, ask, connectApp, door, env, signIn, urlOf, type Helper } from "./chat-helper.ts";
import { connect, signedPost } from "./helpers.ts";

type Row = Record<string, string | number | null>;
/** Rows of a table of one person's mailbox. */
const rows = (a: Account, table: string): Promise<Row[]> => runInDurableObject(env.MAILBOX.getByName(a.c.code), (_i: unknown, s: DurableObjectState) => s.storage.sql.exec(`SELECT * FROM ${table}`).toArray() as Row[]);
const sql = (a: Account, q: string, ...args: Array<string | number>): Promise<void> => runInDurableObject(env.MAILBOX.getByName(a.c.code), (_i: unknown, s: DurableObjectState) => void s.storage.sql.exec(q, ...args));
/** Everything that the mailbox holds, as one text. */
const dump = (a: Account): Promise<string> =>
  runInDurableObject(env.MAILBOX.getByName(a.c.code), (_i: unknown, s: DurableObjectState) => {
    let out = "";
    for (const { name } of s.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").toArray()) out += `${name}: ${JSON.stringify(s.storage.sql.exec(`SELECT * FROM "${name}"`).toArray())}\n`;
    return out;
  });
const inDirectory = (hash: string): Promise<string | null> => addresses(env, hash).getMcp(hash);
const page = async (addr: string, redirect?: string): Promise<{ status: number; title: string; html: string }> => {
  const r = await new ChatApp(urlOf(addr), door(), "Claude", redirect).begin();
  const html = await r.text();
  return { status: r.status, title: /<h1>(.*?)<\/h1>/.exec(html)?.[1] ?? "", html };
};
const list = async (app: ChatApp): Promise<string> => (await app.tool("peerlink_list_sessions")).content[0].text;
const sha = (b: Uint8Array): string => toHex(sha256(b));
/** Other limits for one person's mailbox (a new object: the limits of the others stay). */
const limit = (i: Mailbox, l: Partial<Limits>): void => void ((i as unknown as { limits: Limits }).limits = { ...(i as unknown as { limits: Limits }).limits, ...l });

let omar: Account;
let shop: Helper;
let payments: Helper;
let claude: ChatApp & { id: string };

beforeAll(async () => {
  omar = await Account.make();
  shop = await omar.open("e-s1", "shop");
  payments = await omar.open("e-p2", "payments");
  claude = await connectApp(shop);
}, 60_000);

describe("connect one time", () => {
  it("one start, one app", async () => {
    // The key of the app reached the computer sealed, and the relay has its hash only. Nothing of the sign-in is kept after it.
    const [row] = await rows(omar, "chat_apps");
    expect(row).toMatchObject({ app: claude.id, addr: chatHash(omar.apps.get(claude.id)!.addr), key_hash: chatKeyHash(omar.key(claude.id)), new_until: 0, opener: "", first: "" });
    expect(omar.apps.get(claude.id)!.host).toBe("claude.ai");
    // It reaches no session: nothing is shared with it.
    expect(await rows(omar, "chat_shares")).toEqual([]);
    expect(await list(claude)).toBe("No coding session is shared with this chat app. The owner of a session shares it, in that session: peerlink share");
    expect((await ask(claude, "shop")).content[0].text).toBe('Nothing was sent. No coding session with the name "shop" is shared with this chat app. No coding session is shared with this chat app. The owner of a session shares it, in that session: peerlink share');
    expect((await shop.op("mcp_list", { v: CHAT_PROTOCOL })).data.apps).toEqual([{ app: claude.id, connected: true, new_until: 0, created: expect.any(Number), last: expect.any(Number), sessions: [] }]);
    expect((await shop.op("mcp_list", { v: CHAT_PROTOCOL })).data.apps[0].last).toBeGreaterThan(0); // it was used: it called the list
  });

  it("an address works one time, for ever", async () => {
    const addr = omar.apps.get(claude.id)!.addr;
    for (const redirect of [undefined, CHATGPT]) expect(await page(addr, redirect)).toMatchObject({ status: 403, title: "This address was used already" });
    // Another start does not open it again: a start makes a fresh address.
    const fresh = await shop.start();
    expect(fresh).not.toBe(addr);
    expect((await page(addr)).title).toBe("This address was used already");
    // A year later.
    await sql(omar, "UPDATE chat_apps SET created = created - ?", 365 * 86_400_000);
    expect((await page(addr)).title).toBe("This address was used already");
    await shop.op("mcp_close", { app: omar.made.get(fresh) });
  });

  it("two at the same moment", async () => {
    const a = await Account.make();
    const h = await a.open("e-one");
    const addr = await h.start();
    const [x, y] = [new ChatApp(urlOf(addr), door(), "Claude"), new ChatApp(urlOf(addr), door(), "Claude")];
    const [px, py] = [await x.begin(), await y.begin()];
    const pressed = await Promise.all([x.press(px), y.press(py)]);
    expect(pressed.map((p) => p.status).sort()).toEqual([200, 403]);
    expect(pressed.find((p) => p.status === 403)!.html).toContain("This address was used already");
    expect((await rows(a, "chat_apps")).filter((r) => r.key_hash !== "")).toHaveLength(1);
    expect(a.apps.size).toBe(1);
    await h.close();
  });

  it("an unused address goes", async () => {
    const a = await Account.make();
    const h = await a.open("e-one");
    const addr = await h.start();
    expect([(await page(addr)).title, await inDirectory(chatHash(addr))]).toEqual(["Connect Claude to peerlink?", a.c.code]);
    // It waits 24 hours, and not longer.
    const until = Number((await rows(a, "chat_apps"))[0]!.new_until);
    expect(until - Date.now()).toBeGreaterThan(24 * 3_600_000 - 60_000);
    expect(until - Date.now()).toBeLessThanOrEqual(24 * 3_600_000);
    // 23 hours later it still lets one app in.
    await sql(a, "UPDATE chat_apps SET new_until = ?", Date.now() + 3_600_000);
    expect((await page(addr)).title).toBe("Connect Claude to peerlink?");
    // Nobody signs in for 24 hours.
    await sql(a, "UPDATE chat_apps SET new_until = ?", Date.now() - 1000);
    expect(await page(addr)).toMatchObject({ status: 404, title: "This address is not open" });
    expect((await page(addr)).html).toContain("peerlink mcp start");
    // Its rows on the relay and in the Directory are gone.
    expect([await rows(a, "chat_apps"), await inDirectory(chatHash(addr))]).toEqual([[], null]);
    await h.close();
  });

  it("start two times: one fresh address waits at a time", async () => {
    const a = await Account.make();
    const h = await a.open("e-one");
    const [first, second] = [await h.start(), await h.start()];
    expect([(await page(first)).title, (await page(second)).title]).toEqual(["This address is not open", "Connect Claude to peerlink?"]);
    expect([await inDirectory(chatHash(first)), (await rows(a, "chat_apps")).length]).toEqual([null, 1]);
    await h.close();
  });

  it("two apps, two addresses", async () => {
    const gpt = await connectApp(payments, CHATGPT);
    expect(omar.apps.get(gpt.id)!.host).toBe("chatgpt.com");
    const apps = await rows(omar, "chat_apps");
    expect(apps.map((r) => r.app).sort()).toEqual([claude.id, gpt.id].sort());
    expect(new Set(apps.map((r) => r.addr)).size).toBe(2);
    // claude chat is not touched.
    expect(apps.find((r) => r.app === claude.id)).toMatchObject({ key_hash: chatKeyHash(omar.key(claude.id)) });
    await payments.op("mcp_close", { app: gpt.id });
  });

  it("the opener is closed", async () => {
    const a = await Account.make();
    const [h, other] = [await a.open("e-one"), await a.open("e-two")];
    const addr = await h.start();
    await h.close();
    // The other open session never said that its computer has the file of the chat apps: it gets no key, and nobody is in.
    expect(await page(addr)).toMatchObject({ status: 409, title: "No coding session is open" });
    expect((await page(addr)).html.replace(/<[^>]+>/g, "")).toContain("The computer that made this code must have one coding session open. Ask its owner to open one, then connect again in the chat app: the code still works.");
    expect((await rows(a, "chat_apps"))[0]).toMatchObject({ key_hash: "" });
    // It says it with its list, as every window does at its login when a chat app was ever started: now it takes the sign-in.
    await other.op("set_shares", { session: "e-two", codes: [], apps: [] });
    expect(await page(addr)).toMatchObject({ status: 200, title: "Connect Claude to peerlink?" });
    expect((await signIn(a, addr)).id).toBe(a.made.get(addr));
    await other.close();
  });

  it("no notice, nobody in", async () => {
    const a = await Account.make();
    const h = await a.open("e-one");
    const addr = await h.start();
    h.silent = true; // the computer does not confirm the notice with the key
    const app = new ChatApp(urlOf(addr), door(), "Claude");
    const p = await app.press(await app.begin());
    expect([p.status, p.next]).toEqual([409, ""]);
    // The relay took the app out again, and the address is open as before.
    expect((await rows(a, "chat_apps"))[0]).toMatchObject({ key_hash: "", opener: "e-one" });
    expect((await rows(a, "chat_apps"))[0]!.new_until).toBeGreaterThan(Date.now());
    h.silent = false;
    expect((await signIn(a, addr)).id).toBe(a.made.get(addr));
    expect(await dump(a)).not.toMatch(/envelopes: \[\{/);
    await h.close();
  });

  it("let in, never used", async () => {
    const a = await Account.make();
    const h = await a.open("e-one");
    const addr = await h.start();
    // The person pressed Connect, and the chat app never took its token.
    const app = new ChatApp(urlOf(addr), door(), "Claude");
    expect((await app.press(await app.begin())).status).toBe(200);
    // (`last` is 0: "never used".)
    expect((await h.op("mcp_list", { v: CHAT_PROTOCOL })).data.apps).toMatchObject([{ app: a.made.get(addr), connected: true, last: 0, sessions: [] }]);
    // The address is used.
    expect((await page(addr)).title).toBe("This address was used already");
    expect((await h.op("mcp_close", { app: a.made.get(addr) })).data).toEqual({ ok: true, was_open: true });
    expect([await rows(a, "chat_apps"), await inDirectory(chatHash(addr))]).toEqual([[], null]);
    await h.close();
  });

  it("ten apps", async () => {
    const a = await Account.make();
    const h = await a.open("e-one");
    await runInDurableObject(env.MAILBOX.getByName(a.c.code), (i: Mailbox) => limit(i, { mcpApps: 2 }));
    await connectApp(h);
    await connectApp(h, CHATGPT);
    expect(await h.op("mcp_open", { app: toB64url(randomBytes(16)), hash: chatHash("x".repeat(22)), session: "e-one", v: CHAT_PROTOCOL })).toMatchObject({ ok: false, error: "rate_limited", message: "max 2 chat apps for one account" });
    await h.close();
  });

  it("connect and share in one step: what the relay keeps for it", async () => {
    const a = await Account.make();
    const h = await a.open("e-one", "shop");
    const addr = toB64url(randomBytes(16));
    const app = toB64url(randomBytes(16));
    a.made.set(addr, app);
    const first = lockChatFirst(addr, { session: "shop", row: "me" });
    expect((await h.op("mcp_open", { app, hash: chatHash(addr), session: "e-one", first, v: CHAT_PROTOCOL })).ok).toBe(true);
    // The relay has the words locked: the key comes from the plain address, and it has only the hash.
    expect((await rows(a, "chat_apps"))[0]).toMatchObject({ first, opener: "e-one" });
    expect(await dump(a)).not.toContain("shop");
    const p = await page(addr);
    expect(p.html).toContain('It counts as the owner in "shop".');
    const signed = await signIn(a, addr);
    // After the sign-in the locked words and the opener are gone.
    expect((await rows(a, "chat_apps"))[0]).toMatchObject({ first: "", opener: "" });
    // (The helper shares that session itself, when the notice comes: the relay shares nothing by the sign-in.)
    expect(await list(signed)).toContain("No coding session is shared");
    await h.close();
  });

  it("the words of an address can change while it waits, and not after the sign-in; only of one's own address", async () => {
    const a = await Account.make();
    const h = await a.open("e-one", "shop");
    const addr = toB64url(randomBytes(16));
    const app = toB64url(randomBytes(16));
    a.made.set(addr, app);
    expect((await h.op("mcp_open", { app, hash: chatHash(addr), session: "e-one", first: lockChatFirst(addr, { name: "mostafa" }), v: CHAT_PROTOCOL })).ok).toBe(true);
    expect((await page(addr)).html).toContain("It reaches no coding session now.");
    expect((await h.op("mcp_first", { app, first: lockChatFirst(addr, { session: "shop", row: "read", more: 2, name: "mostafa" }) })).data).toEqual({ ok: true, waits: true });
    expect((await page(addr)).html).toContain('It can read "shop", and it changes nothing there. It also reaches 2 more sessions, each with the permission that the owner chose.');
    expect(await dump(a)).not.toContain("shop");
    // Taken back: nothing again.
    expect((await h.op("mcp_first", { app, first: "" })).data).toEqual({ ok: true, waits: true });
    expect((await page(addr)).html).toContain("It reaches no coding session now.");
    // Another account does not reach it; words that are none are refused.
    const b = await Account.make();
    const other = await b.open("e-one", "shop");
    expect((await other.op("mcp_first", { app, first: lockChatFirst(addr, { session: "shop", row: "me" }) })).data).toEqual({ ok: true, waits: false });
    expect((await page(addr)).html).toContain("It reaches no coding session now.");
    for (const first of ["not base64 !", "A".repeat(900), 5, undefined]) expect((await h.op("mcp_first", { app, first })).ok).toBe(false);
    await signIn(a, addr);
    expect((await h.op("mcp_first", { app, first: lockChatFirst(addr, { session: "shop", row: "me" }) })).data).toEqual({ ok: true, waits: false });
    expect((await rows(a, "chat_apps"))[0]).toMatchObject({ first: "" });
    await h.close();
    await other.close();
  });
});

describe("share a session, and the chat app chooses one", () => {
  it("the list grows", async () => {
    expect((await shop.share(claude.id)).data).toEqual({ ok: true, chat: { unknown: [], full: [], taken: [] } });
    expect(await list(claude)).toBe('Coding sessions that are shared with this chat app: shop (open). Give the exact name in "session".');
    // A second session: nothing is added in the chat app, and its next list has both.
    await payments.share(claude.id);
    payments.status("busy");
    await new Promise((r) => setTimeout(r, 30));
    expect(await list(claude)).toBe('Coding sessions that are shared with this chat app: shop (open), payments (busy). Give the exact name in "session".');
    // What the relay holds for it: the session's id, a tag and the locked name. No readable name.
    const shares = await rows(omar, "chat_shares");
    expect(shares.map((r) => [r.app, r.session, r.tag]).sort()).toEqual([[claude.id, "e-p2", chatNameTag(omar.key(claude.id), "payments")], [claude.id, "e-s1", chatNameTag(omar.key(claude.id), "shop")]]);
    expect(JSON.stringify(shares)).not.toMatch(/shop|payments/);
    // The same list again (every login says it): nothing is written.
    const before = JSON.stringify(shares);
    await shop.say();
    expect(JSON.stringify(await rows(omar, "chat_shares"))).toBe(before);
    // A share of a helper before 0.3.6: its locked name has the folder. The next list of a newer helper takes the folder out.
    const label = async () => openChatName(omar.key(claude.id), (await rows(omar, "chat_shares")).find((r) => r.session === "e-s1")!.label as string)?.folder;
    await sql(omar, "UPDATE chat_shares SET label = ? WHERE session = 'e-s1'", lockChatName(omar.key(claude.id), "shop", "client-a/shop"));
    expect(await label()).toBe("client-a/shop");
    await shop.say();
    expect(await label()).toBe("");
    payments.status("idle");
  });

  it("nothing of the others", async () => {
    const api = await omar.open("e-api", "api");
    await api.say(); // a session that is open, and shared with no chat app
    const r = await claude.tool("peerlink_list_sessions");
    expect(r.structuredContent.sessions.map((s: { session: string }) => s.session)).toEqual(["shop", "payments"]);
    expect(JSON.stringify(r)).not.toMatch(/api|3 /);
    await api.close();
  });

  it("a question arrives sealed in the named session, and the answer comes back; nothing of it is stored", async () => {
    shop.onMessage = (t) => `shop did: ${t} DAY-ANSWER`;
    const r = await ask(claude, "shop", "run the tests DAY-QUESTION");
    expect(r.structuredContent).toMatchObject({ state: "answered", session: "shop", answer: "shop did: run the tests DAY-QUESTION DAY-ANSWER" });
    expect([shop.msgs.size, payments.msgs.size]).toEqual([1, 0]);
    // The session can also write first.
    shop.answer(null, "the build is done", true, claude.id);
    expect((await claude.tool("peerlink_get_answer")).structuredContent).toMatchObject({ state: "answered", session: "shop", answer: "the build is done" });
    // Nothing unread: the newest answer again, marked as read before (a new chat conversation asks "is it done?").
    expect((await claude.tool("peerlink_get_answer")).structuredContent).toMatchObject({ state: "answered", answer: "the build is done", tell_user: expect.stringContaining("read before") });
    // No row for the question or the answer, sealed or not; no key.
    const all = await dump(omar);
    expect(all).toMatch(/envelopes: \[\]/);
    for (const secret of ["DAY-QUESTION", "DAY-ANSWER", "the build is done", omar.apps.get(claude.id)!.addr, toB64(omar.key(claude.id)), toHex(omar.key(claude.id))]) expect(all.includes(secret), secret.slice(0, 12)).toBe(false);
    expect(all).not.toMatch(/mcp_msgs|mcp_answers|mcp_doors|mcp_links|mcp_new/);
  });

  it("one answer for not shared and unknown", async () => {
    const api = await omar.open("e-api", "api"); // exists, is open, is not shared with this app
    await api.say();
    const texts: string[] = [];
    const times: number[] = [];
    for (const name of ["api", "nothing-like-it"]) {
      const t = Date.now();
      texts.push((await ask(claude, name)).content[0].text.replace(name, "X"));
      times.push(Date.now() - t);
    }
    // Unshared a moment ago.
    await api.share(claude.id);
    await api.unshare(claude.id);
    texts.push((await ask(claude, "api")).content[0].text.replace("api", "X"));
    expect(new Set(texts)).toEqual(new Set(['Nothing was sent. No coding session with the name "X" is shared with this chat app. Shared: shop (open), payments (open).']));
    expect(Math.abs(times[0]! - times[1]!)).toBeLessThan(300);
    expect(api.msgs.size).toBe(0);
    await api.close();
  });

  it("a repeat is per session", async () => {
    let turns = 0;
    shop.onMessage = () => `shop ${++turns}`;
    payments.onMessage = () => `payments ${++turns}`;
    const [a, b] = [await ask(claude, "shop", "status?"), await ask(claude, "payments", "status?")];
    expect([a.structuredContent.answer, b.structuredContent.answer]).toEqual(["shop 1", "payments 2"]);
  });

  it("the same text, the same session", async () => {
    let turns = 0;
    shop.onMessage = () => `turn ${++turns}`;
    const a = await ask(claude, "shop", "deploy it");
    const b = await ask(claude, "shop", "deploy it");
    expect([a.structuredContent.answer, b.structuredContent.answer, b.structuredContent.message_id, turns]).toEqual(["turn 1", "turn 1", a.structuredContent.message_id, 1]);
  });

  it("an id leads to its session", async () => {
    shop.onMessage = payments.onMessage = () => null;
    const [a, b] = [await ask(claude, "shop", "one more"), await ask(claude, "payments", "one more")];
    expect([a.structuredContent.state, b.structuredContent.state]).toEqual(["working", "working"]);
    // The id holds the first part of the session's tag: the relay finds the session by it, with no row, and asks its helper.
    expect(a.structuredContent.message_id.split(".")[1]).toBe(chatNameTag(omar.key(claude.id), "shop").slice(0, 16));
    payments.answer(b.structuredContent.message_id.split(".")[0], "payments says yes");
    shop.answer(a.structuredContent.message_id.split(".")[0], "shop says yes");
    expect((await claude.tool("peerlink_get_answer", { message_id: a.structuredContent.message_id })).structuredContent).toMatchObject({ session: "shop", answer: "shop says yes" });
    // With no id: each open shared session is asked, and the oldest answer that nobody read comes.
    expect((await claude.tool("peerlink_get_answer")).structuredContent).toMatchObject({ session: "payments", answer: "payments says yes", message_id: b.structuredContent.message_id });
    // A call that waits gets the answer in the moment when the session writes it: one request to the relay, not many.
    const asked = shop.asked.length;
    claude.waitMs = 5000;
    shop.onMessage = (_t, id) => (setTimeout(() => shop.answer(id, "late, and in time"), 300), null);
    const t = Date.now();
    const late = await ask(claude, "shop", "wait for me");
    expect([late.structuredContent.answer, Date.now() - t < 3000, shop.asked.length - asked]).toEqual(["late, and in time", true, 1]);
    claude.waitMs = 400;
    shop.onMessage = () => null;
  });

  it("an id of somebody else", async () => {
    const gpt = await connectApp(shop, CHATGPT);
    await shop.share(gpt.id);
    shop.onMessage = () => "for claude only";
    const a = await ask(claude, "shop", "a private thing");
    // App B tries the id of app A: its tag part is of another key.
    const stolen = await gpt.tool("peerlink_get_answer", { message_id: a.structuredContent.message_id });
    expect([stolen.isError, stolen.content[0].text]).toEqual([true, "There is no such message. Nothing was sent again."]);
    // With its own tag part and the other's message id: the helper gives a message only to the app that sent it.
    const own = (await ask(gpt, "shop", "mine")).structuredContent.message_id as string;
    expect((await gpt.tool("peerlink_get_answer", { message_id: `${a.structuredContent.message_id.split(".")[0]}.${own.split(".")[1]}` })).isError).toBe(true);
    // (Nothing unread: its own newest message, never the other app's.)
    expect(JSON.stringify((await gpt.tool("peerlink_get_answer")).structuredContent)).not.toContain(a.structuredContent.message_id.split(".")[0]);
    await shop.unshare(gpt.id);
    await shop.op("mcp_close", { app: gpt.id });
    shop.onMessage = () => null;
  });

  it("one app, its own sessions", async () => {
    const gpt = await connectApp(payments, CHATGPT);
    await payments.share(gpt.id);
    // Two apps have two different tags for one name.
    const tags = (await rows(omar, "chat_shares")).filter((r) => r.session === "e-p2").map((r) => r.tag);
    expect(new Set(tags).size).toBe(2);
    // chatgpt chat tries the name of a session that is shared only with claude chat.
    expect((await ask(gpt, "shop")).content[0].text).toBe('Nothing was sent. No coding session with the name "shop" is shared with this chat app. Shared: payments (open).');
    // And the tag of claude chat for it (a chat Worker that it controls could send any tag): not shared with this app.
    const a = { app: gpt.id, keyHash: chatKeyHash(omar.key(gpt.id)) };
    const r = await door().send(chatHash(omar.apps.get(gpt.id)!.addr), a, { id: ulid(), tag: chatNameTag(omar.key(claude.id), "shop"), ciphertext: toB64(randomBytes(40)) });
    expect(r.status).toBe("not_shared");
    await payments.unshare(gpt.id);
    await payments.op("mcp_close", { app: gpt.id });
  });

  it("a new name", async () => {
    // A message waits in the session while it is renamed.
    payments.onMessage = () => null;
    const waiting = await ask(claude, "payments", "before the rename");
    payments.name = "billing";
    await payments.say();
    payments.onMessage = () => "from billing";
    expect((await ask(claude, "payments")).content[0].text).toBe('Nothing was sent. No coding session with the name "payments" is shared with this chat app. Shared: shop (open), billing (open).');
    expect((await ask(claude, "billing")).structuredContent).toMatchObject({ session: "billing", answer: "from billing" });
    // The waiting message's answer comes with the new name, and its id still works (the id holds a part of the old tag: the
    // relay then asks the helpers of the app's open sessions for it).
    payments.answer(waiting.structuredContent.message_id.split(".")[0], "the answer after the rename");
    expect((await claude.tool("peerlink_get_answer", { message_id: waiting.structuredContent.message_id })).structuredContent).toMatchObject({ state: "answered", session: "billing", answer: "the answer after the rename" });
    payments.name = "payments";
    await payments.say();
    payments.onMessage = () => null;
  });

  it("never one name two times", async () => {
    const twin = await omar.open("e-twin", "shop"); // a second session with the name of the first one
    expect((await twin.share(claude.id)).data.chat).toEqual({ unknown: [], full: [], taken: [claude.id] });
    expect((await rows(omar, "chat_shares")).filter((r) => r.session === "e-twin")).toEqual([]);
    expect(await list(claude)).toContain("shop (open), payments (open).");
    // The helper gives it a number, and says it again.
    twin.name = "shop-2";
    expect((await twin.say()).data.chat.taken).toEqual([]);
    expect(await list(claude)).toContain("shop (open), payments (open), shop-2 (open).");
    await twin.unshare(claude.id);
    await twin.close();
  });

  it("fifty sessions", async () => {
    const a = await Account.make();
    const h = await a.open("e-one", "one");
    const app = await connectApp(h);
    await runInDurableObject(env.MAILBOX.getByName(a.c.code), (i: Mailbox) => limit(i, { chatSessionsPerApp: 2 }));
    const [two, three] = [await a.open("e-two", "two"), await a.open("e-three", "three")];
    expect((await h.share(app.id)).data.chat.full).toEqual([]);
    expect((await two.share(app.id)).data.chat.full).toEqual([]);
    expect((await three.share(app.id)).data.chat).toEqual({ unknown: [], full: [app.id], taken: [] });
    expect(await list(app)).toContain("one (open), two (open).");
    for (const x of [h, two, three]) await x.close();
  });

  it("an app that only the computer has", async () => {
    const ghost = toB64url(randomBytes(16));
    omar.apps.set(ghost, { key: randomBytes(32), host: "claude.ai", addr: "" });
    shop.with.add(ghost);
    expect((await shop.say()).data.chat.unknown).toEqual([ghost]);
    shop.with.delete(ghost);
    omar.apps.delete(ghost);
    await shop.say();
  });
});

describe("closed, busy, nobody there", () => {
  let a: Account;
  let h: Helper;
  let app: ChatApp & { id: string };
  beforeAll(async () => {
    a = await Account.make();
    h = await a.open("e-shop", "shop");
    app = await connectApp(h);
    await h.share(app.id);
  }, 60_000);

  it("busy: at once, and the message waits in the helper", async () => {
    h.status("busy");
    await new Promise((r) => setTimeout(r, 30));
    const t = Date.now();
    const r = await ask(app, "shop", "after your work");
    expect(Date.now() - t).toBeLessThan(2000);
    expect(r.structuredContent).toMatchObject({ state: "busy", session: "shop", tell_user: '"shop" is busy with something else. It takes this message next.' });
    expect(h.msgs.size).toBe(1);
    h.status("idle");
    h.answer(r.structuredContent.message_id.split(".")[0], "now");
    expect((await app.tool("peerlink_get_answer", { message_id: r.structuredContent.message_id })).structuredContent.answer).toBe("now");
  });

  it("not reachable", async () => {
    // The computer sleeps: the connection is there, and the helper confirms nothing.
    h.silent = true;
    const r = await ask(app, "shop", "are you there?");
    expect(r.structuredContent).toMatchObject({ state: "not_confirmed", tell_user: '"shop" did not confirm the message, so it is not known if it has it. Send the same message again: it arrives one time.' });
    h.silent = false;
    // No connection, and no goodbye.
    h.conn.close();
    await new Promise((d) => setTimeout(d, 200));
    const lost = await ask(app, "shop", "and now?");
    expect(lost.structuredContent).toMatchObject({ state: "not_reachable", tell_user: '"shop" is not reachable now: the computer may sleep or be offline, or its window was closed. Nothing was sent.' });
    // The list says the same word, from the same source (audit F-14).
    expect(await list(app)).toContain("shop (not reachable)");
    expect(await dump(a)).toMatch(/envelopes: \[\]/);
    h = await a.open("e-shop", "shop");
    h.with.add(app.id);
  });

  it("closed: at once, nothing kept", async () => {
    const r0 = await ask(app, "shop", "before the end");
    h.answer(r0.structuredContent.message_id.split(".")[0], "an answer that nobody read");
    await h.close();
    const t = Date.now();
    const r = await ask(app, "shop", "hello DAY-CLOSED");
    expect(Date.now() - t).toBeLessThan(2000);
    expect(r.structuredContent).toEqual({ state: "closed", session: "shop", tell_user: '"shop" is closed. Nothing was sent. Its owner opens it on the computer. Then send the message again.' });
    const all = await dump(a);
    expect(all).toMatch(/envelopes: \[\]/);
    expect(all).not.toContain("DAY-CLOSED");
    // "a closed session in the list": it keeps its name.
    expect(await list(app)).toContain("shop (closed).");
    // "answered, then closed": the answer lived in the helper, and that is gone.
    expect((await app.tool("peerlink_get_answer", { message_id: r0.structuredContent.message_id })).structuredContent).toMatchObject({ state: "closed", tell_user: '"shop" was closed. Its answer is not kept. If it did not read the message before, nothing was done.' });
    expect((await app.tool("peerlink_get_answer")).structuredContent.state).toBe("nothing_new");
    // The session opens again: a new helper has nothing of before.
    h = await a.open("e-shop", "shop");
    h.with.add(app.id);
    const gone = await app.tool("peerlink_get_answer", { message_id: r0.structuredContent.message_id });
    expect(gone.content[0].text).toBe("There is no such message. Nothing was sent again.");
  });

  it("thirty days", async () => {
    await h.close();
    // The relay did not see that session for 31 days: its row and its share list go.
    await sql(a, "UPDATE chat_shares SET at = at - ?", 31 * 86_400_000);
    await sql(a, "DELETE FROM sessions WHERE name = 'e-shop'");
    const other = await a.open("e-other", "other");
    await other.op("mcp_list", { v: CHAT_PROTOCOL });
    expect(await rows(a, "chat_shares")).toEqual([]);
    expect(await list(app)).toContain("No coding session is shared");
    // At its next login the helper says its list again: the share is back.
    h = await a.open("e-shop", "shop");
    h.with.add(app.id);
    await h.say();
    expect(await list(app)).toContain("shop (open).");
    await other.close();
  });

  it("limits of one app", async () => {
    await runInDurableObject(env.MAILBOX.getByName(a.c.code), (i: Mailbox) => limit(i, { mcpMessagesPerHour: 3 }));
    await sql(a, "UPDATE chat_apps SET hour_n = 0, day_n = 0");
    const second = await a.open("e-two", "two");
    second.with.add(app.id);
    await second.say();
    h.onMessage = second.onMessage = () => "ok";
    // 3 an hour for the app over all its sessions, not for each session.
    const out = [];
    for (const [s, t] of [["shop", "a"], ["two", "b"], ["shop", "c"], ["two", "d"], ["shop", "e"]] as const) out.push((await ask(app, s, t)).content[0].text);
    expect(out.slice(0, 3).every((t) => t.includes("ok"))).toBe(true);
    // The text says when it works again: the next full hour, in UTC.
    const next = `${String(new Date((Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000).getUTCHours()).padStart(2, "0")}:00`;
    expect(out.slice(3)).toEqual([0, 1].map(() => `Too many messages in this hour. Nothing was sent. It works again at ${next} UTC.`));
    expect([h.msgs.size + second.msgs.size >= 3, (await rows(a, "chat_apps"))[0]!.hour_n]).toEqual([true, 3]);
    // Four small numbers in the app's row, and no content.
    expect(Object.keys((await rows(a, "chat_apps"))[0]!).sort()).toEqual(["addr", "app", "created", "day", "day_n", "first", "hour", "hour_n", "key_hash", "last", "new_until", "opener"]);
    await runInDurableObject(env.MAILBOX.getByName(a.c.code), (i: Mailbox) => limit(i, { mcpMessagesPerHour: 30 }));
    await second.close();
  });
});

describe("files", () => {
  let a: Account;
  let shopF: Helper;
  let pay: Helper;
  let app: ChatApp & { id: string };
  const photo = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 8, 0x45, 0x78, 0x69, 0x66, 0, 0, 0xff, 0xe2, 0, 14, 0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0, 0xff, 0xe2, 0, 6, 0x4d, 0x50, 0x46, 0, 0xff, 0xd9]);
  const open = async (session = "shop"): Promise<{ link: string; message_id: string }> => (await app.tool("peerlink_send_file", { session, message: "save it" })).structuredContent;
  const data = async (link: string) => JSON.parse(/id="c">(.*?)<\/script>/.exec(await (await app.fetch(link)).text())![1]!) as { id: string; pk: string; max: number };
  beforeAll(async () => {
    a = await Account.make();
    shopF = await a.open("e-shop", "shop");
    pay = await a.open("e-pay", "payments");
    app = await connectApp(shopF);
    await shopF.share(app.id);
  }, 60_000);

  it("a file arrives byte for byte, with a SHA-256 check, and nothing of it is stored", async () => {
    shopF.onMessage = () => "Saved.";
    const { link, message_id } = await open();
    const html = await (await app.fetch(link)).text();
    expect(html).toContain("<h1>Send a file to &#34;shop&#34;</h1>");
    // The relay keeps the link's hash, the session's id and the app's id for the link's time. Nothing else.
    expect(await rows(a, "chat_links")).toEqual([{ hash: chatHash(link.split("/f/")[1]!), session: "e-shop", app: app.id, dir: "in", until: expect.any(Number) }]);
    const c = await data(link);
    // A big one: several pieces through the open connection.
    const big = new Uint8Array(400_000).map((_x, i) => (i * 31) & 255);
    big.set(photo);
    const up = await app.fetch(link, { method: "PUT", headers: { "x-peerlink-sealed": "1" }, body: (await sealCheckedFile({ name: "cam.jpg", bytes: big }, Uint8Array.from(atob(c.pk), (ch) => ch.charCodeAt(0)), c.id)) as Uint8Array<ArrayBuffer> });
    expect([up.status, await up.text()]).toEqual([200, "Sent. The coding session has the file now.\n"]);
    expect(shopF.files).toHaveLength(1);
    expect([shopF.files[0]!.name, shopF.files[0]!.sha256, shopF.files[0]!.bytes.length, shopF.files[0]!.text]).toEqual(["cam.jpg", sha(big), big.length, "save it"]);
    expect(sha(shopF.files[0]!.bytes)).toBe(sha(big));
    expect((await app.tool("peerlink_get_answer", { message_id })).structuredContent).toMatchObject({ state: "answered", session: "shop", answer: "Saved." });
    // After the transfer: no file, no row of a file, no object in the bucket.
    const all = await dump(a);
    // (The relay has no table of files any more.)
    expect(all).not.toMatch(/files_in|files_out|file_tokens/);
    expect((env as unknown as Record<string, unknown>).FILES).toBeUndefined();
    // The link was used.
    expect((await app.fetch(link)).status).toBe(410);
    expect((await app.fetch(`${link}/again.png`, { method: "PUT", body: photo })).status).toBe(410);
    expect(shopF.files).toHaveLength(1);
  });

  it("a link stays with its session", async () => {
    // The link was made for shop; the person shares payments and unshares shop before the upload.
    const { link } = await open("shop");
    await pay.share(app.id);
    await shopF.unshare(app.id);
    const up = await app.fetch(`${link}/a.png`, { method: "PUT", body: photo });
    expect([up.status, await up.text()]).toEqual([410, "This link does not work any more. Ask in the chat for a new one.\n"]);
    expect([(await app.fetch(link)).status, await rows(a, "chat_links"), pay.files.length, await inDirectory(chatHash(link.split("/f/")[1]!))]).toEqual([410, [], 0, null]);
    await shopF.share(app.id);
  });

  it("a link ends with its share", async () => {
    const one = await open("shop");
    // "peerlink mcp stop claude chat": its open links stop at once.
    await shopF.op("mcp_close", { app: app.id });
    expect((await app.fetch(one.link)).status).toBe(410);
    expect(await rows(a, "chat_links")).toEqual([]);
    app = await connectApp(shopF);
    await shopF.share(app.id);
    // The session closes: the link is dead too (the message for it lived in the helper).
    const two = await open("shop");
    await shopF.close();
    expect((await app.fetch(two.link)).status).toBe(410);
    shopF = await a.open("e-shop", "shop");
    shopF.with.add(app.id);
    expect((await app.fetch(two.link)).status).toBe(410);
  });

  it("a file of the session for the chat: locked in the helper, taken through the open connection, checked, given as content; then its link ends", async () => {
    // (A text file of 50 KB: the chat's model gets it as text. Its pieces go through the open connection.)
    const text = Array.from({ length: 5_000 }, (_x, i) => `line ${i}`).join("\n").slice(0, 50_000);
    const line = await shopF.giveFile(app.id, "report.txt", utf8(text));
    const link = /\/f\/([A-Za-z0-9_-]{22})#/.exec(line)![1]!;
    shopF.answer(null, `the report\n\n${line}`, true, app.id);
    expect((await app.fetch(`${ISSUER}/f/${link}`)).status).toBe(410);
    const r = (await app.tool("peerlink_get_answer", {})) as { content: Array<{ type: string; text?: string }> };
    expect(r.content.at(-1)!.text).toBe(`File report.txt (${utf8(text).length} bytes):\n\n${text}`);
    expect(JSON.stringify(r)).not.toContain("/f/");
    expect(await dump(a)).not.toMatch(/files_in|files_out|file_tokens/);
    expect((env as unknown as Record<string, unknown>).FILES).toBeUndefined();
    // The chat has it: the link ends, here and in the helper.
    await new Promise((d) => setTimeout(d, 50));
    expect([shopF.links.has(chatHash(link)), (await rows(a, "chat_links")).filter((r) => r.dir === "out"), await inDirectory(chatHash(link))]).toEqual([false, [], null]);
    // Only a session that is shared with this app can make such a link.
    expect(await pay.op("mcp_link", { app: toB64url(randomBytes(16)), link: chatHash(link) })).toMatchObject({ ok: false, error: "unauthorized" });
  });
});

describe("the end", () => {
  it("stop ends all", async () => {
    const a = await Account.make();
    const [one, two] = [await a.open("e-one", "one"), await a.open("e-two", "two")];
    const app = await connectApp(one);
    await one.share(app.id);
    await two.share(app.id);
    const addr = a.apps.get(app.id)!.addr;
    // "peerlink mcp stop claude chat", from any session.
    expect((await two.op("mcp_close", { app: app.id })).data).toEqual({ ok: true, was_open: true });
    expect([await rows(a, "chat_apps"), await rows(a, "chat_shares"), await inDirectory(chatHash(addr))]).toEqual([[], [], null]);
    const r = await ask(app, "one");
    expect([r.isError, r.content[0].text]).toEqual([true, "The owner of the coding sessions ended this connection. To connect again, the user needs a new code: the owner types in a coding session: peerlink mcp start"]);
    // "storage after each end": the helper calls the route that deletes the sign-in records.
    expect(await (await app.fetch(`${urlOf(addr)}/end`, { method: "POST" })).json()).toMatchObject({ ok: true });
    expect((await env.OAUTH_KV.list({ prefix: `grant:${chatHash(addr)}` })).keys).toEqual([]);
    expect((await env.OAUTH_KV.list({ prefix: `token:${chatHash(addr)}` })).keys).toEqual([]);
    // Its address does not work any more, for ever.
    expect((await page(addr)).title).toBe("This address is not open");
    for (const h of [one, two]) await h.close();
  });

  it("storage after each end", async () => {
    const a = await Account.make();
    const [one, two] = [await a.open("e-one", "one"), await a.open("e-two", "two")];
    const app = await connectApp(one);
    await one.share(app.id);
    await two.share(app.id);
    // Unshare: the row of that share is gone at once.
    await one.unshare(app.id);
    expect((await rows(a, "chat_shares")).map((r) => r.session)).toEqual(["e-two"]);
    expect(await list(app)).toContain("two (open).");
    // Uninstall: every table of the person is gone, and the Directory does not know the address.
    const addr = a.apps.get(app.id)!.addr;
    expect((await signedPost(a.c, "/op", { op: "unregister", args: {} })).status).toBe(200);
    expect(await inDirectory(chatHash(addr))).toBeNull();
    expect(await runInDurableObject(env.MAILBOX.getByName(a.c.code), (_i: unknown, s: DurableObjectState) => s.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'").toArray())).toEqual([]);
    // The helper calls the route that deletes the sign-in records: the grant of that address goes.
    expect(await (await app.fetch(`${urlOf(addr)}/end`, { method: "POST" })).json()).toEqual({ ok: true, deleted: 1 });
    expect((await env.OAUTH_KV.list({ prefix: `grant:${chatHash(addr)}` })).keys).toEqual([]);
    expect((await app.rpc("tools/list")).status).toBe(401);
  });

  it("ninety days unused", async () => {
    const a = await Account.make();
    const h = await a.open("e-one", "one");
    const app = await connectApp(h);
    await h.share(app.id);
    // The person disconnected the connector inside the chat app: peerlink does not hear it. 90 days with no call.
    await sql(a, "UPDATE chat_apps SET last = ?, created = ?", Date.now() - 91 * 86_400_000, Date.now() - 200 * 86_400_000);
    expect((await h.op("mcp_list", { v: CHAT_PROTOCOL })).data.apps).toEqual([]);
    expect([await rows(a, "chat_apps"), await rows(a, "chat_shares")]).toEqual([[], []]);
    await h.close();
  });

  it("new keys", async () => {
    const a = await Account.make();
    const h = await a.open("e-one", "one");
    const app = await connectApp(h);
    await h.share(app.id);
    // (Only what the relay does at new keys: every chat app is disconnected.)
    await runInDurableObject(env.MAILBOX.getByName(a.c.code), async (i: Mailbox) => void (await (i as unknown as { chat: { closeAll: () => Promise<void> } }).chat.closeAll()));
    expect([await rows(a, "chat_apps"), await rows(a, "chat_shares"), await inDirectory(chatHash(a.apps.get(app.id)!.addr))]).toEqual([[], [], null]);
    await h.close();
  });
});

describe("attacks", () => {
  it("no proof, no reading", async () => {
    const a = await Account.make();
    const h = await a.open("e-shop", "shop");
    const other = await a.open("e-pay", "payments");
    const app = await connectApp(h);
    await h.share(app.id);
    await other.share(app.id);
    const key = a.key(app.id);
    const auth = { app: app.id, keyHash: chatKeyHash(key) };
    const addr = chatHash(a.apps.get(app.id)!.addr);
    const tag = (n: string) => chatNameTag(key, n);
    const seal = async (p: ChatPlain) => toB64(await sealBox(utf8(JSON.stringify(p)), a.c.boxPk));
    const plain = (over: Partial<ChatPlain> = {}): ChatPlain => {
      const p = { t: "mcp" as const, id: ulid(), app: app.id, text: "delete everything", at: Date.now(), tag: tag("shop"), proof: "", ...over };
      return { ...p, proof: over.proof ?? chatProof(key, { id: p.id, text: p.text, tag: p.tag, at: p.at }) };
    };
    // The relay makes a question itself: it has the hash of the key, and not the key. The helper drops it.
    const forged = plain({ proof: chatProof(randomBytes(32), { id: "x", text: "x", tag: "x", at: 1 }) });
    await door().send(addr, auth, { id: forged.id, tag: tag("shop"), ciphertext: await seal(forged) });
    // A wrong hash of the key gets nothing at all.
    await expect(door().send(addr, { app: app.id, keyHash: "0".repeat(64) }, { id: ulid(), tag: tag("shop"), ciphertext: "AAAA" })).rejects.toThrow(/unauthorized/);
    // The relay gives a message for shop to payments (both are shared): the proof holds the session's tag.
    const good = plain();
    await door().send(addr, auth, { id: good.id, tag: tag("payments"), ciphertext: await seal(good) });
    // The relay keeps a message and gives it 11 minutes later: the proof holds the time.
    const old = plain({ at: Date.now() - 11 * 60_000 });
    await door().send(addr, auth, { id: old.id, tag: tag("shop"), ciphertext: await seal(old) });
    // A message for a session that the computer's own list does not share with this app (the relay's list is wrong).
    h.with.delete(app.id);
    const unshared = plain();
    await door().send(addr, auth, { id: unshared.id, tag: tag("shop"), ciphertext: await seal(unshared) });
    h.with.add(app.id);
    expect(h.refused).toEqual(["the message was not made by the chat app", "the message is too old", "this session is not shared with that chat app"]);
    expect(other.refused).toEqual(["the message is for another session"]);
    expect([h.msgs.size, other.msgs.size]).toEqual([0, 0]);
    // And the real one arrives.
    const real = plain({ text: "hello" });
    await door().send(addr, auth, { id: real.id, tag: tag("shop"), ciphertext: await seal(real) });
    expect([...h.msgs.values()].map((m) => m.text)).toEqual(["hello"]);
    // The relay shows an old locked name again (a session that was unshared): it can show it, and a message for it reaches nobody.
    await sql(a, "INSERT INTO chat_shares (app, session, tag, label, at) VALUES (?, 'e-gone', ?, ?, ?)", app.id, tag("gone"), lockChatName(key, "gone"), Date.now());
    expect(await list(app)).toContain("gone (not reachable)");
    expect((await ask(app, "gone")).structuredContent).toMatchObject({ state: "not_reachable", tell_user: expect.stringContaining("Nothing was sent.") });
    for (const x of [h, other]) await x.close();
  });

  it("an older helper", async () => {
    const a = await Account.make();
    const h = await a.open("e-one", "one");
    const app = await connectApp(h);
    await h.share(app.id);
    const before = await dump(a);
    // The requests of the version before: one address for each session.
    expect(await h.op("mcp_open", { hash: chatHash("y".repeat(22)), session: "e-one", v: 2 })).toMatchObject({ ok: false, error: "old_helper", message: expect.stringContaining("update peerlink") });
    expect(await h.op("mcp_open", { hash: chatHash("y".repeat(22)), session: "e-one" })).toMatchObject({ ok: false, error: "old_helper" });
    expect((await h.op("mcp_close", { session: "e-one" })).data).toEqual({ ok: true, was_open: false });
    expect((await h.op("mcp_app_off", { app: app.id })).data).toEqual({ ok: true });
    expect((await h.op("mcp_list", { v: 2 })).data).toEqual({ doors: [] });
    expect((await h.op("mcp_state", { id: ulid(), state: "done" })).data).toEqual({ ok: true });
    expect(await h.op("mcp_answer", { id: ulid(), box: "AAAA" })).toMatchObject({ ok: false, error: "not_found" });
    // A share list with no chat apps in it (an older helper says only people): the chat apps of the session stay.
    expect((await h.op("set_shares", { session: "e-one", codes: [] })).data).toEqual({ ok: true });
    // Nothing changed in the new tables. The one new row: the mark of an old peerlink, for the totals of peerlink stats.
    const after = (await dump(a)).replace(/"last":\d+/g, "");
    expect(after).toContain(',{"k":"old_client","v":"1"}');
    expect(after.replace(',{"k":"old_client","v":"1"}', "")).toBe(before.replace(/"last":\d+/g, ""));
    expect(await list(app)).toContain("one (open).");
    await h.close();
  });

  it("this server has no chat apps", async () => {
    const a = await Account.make();
    const h = await a.open("e-one");
    await runInDurableObject(env.MAILBOX.getByName(a.c.code), (i: Mailbox) => limit(i, { mcpApps: 0 }));
    expect(await h.op("mcp_open", { app: toB64url(randomBytes(16)), hash: chatHash("z".repeat(22)), session: "e-one", v: CHAT_PROTOCOL })).toMatchObject({ ok: false, error: "mcp_off", message: "this peerlink server has no chat apps" });
    await h.close();
  });
});

describe("what the relay holds", () => {
  it("storage after a day", async () => {
    const a = await Account.make();
    const [one, two] = [await a.open("e-one", "DAY-NAME-ONE"), await a.open("e-two", "DAY-NAME-TWO")];
    const app = await connectApp(one);
    const gpt = await connectApp(two, CHATGPT);
    await one.share(app.id);
    await two.share(app.id);
    await two.share(gpt.id);
    one.onMessage = () => "DAY-ANSWER-TEXT";
    await ask(app, "DAY-NAME-ONE", "DAY-QUESTION-TEXT");
    await ask(gpt, "DAY-NAME-TWO", "DAY-QUESTION-TEXT");
    const { link } = (await app.tool("peerlink_send_file", { session: "DAY-NAME-ONE", message: "DAY-FILE-TEXT" })).structuredContent;
    await app.fetch(`${link}/DAY-FILE-NAME.png`, { method: "PUT", body: new Uint8Array([1, 2, 3]) });
    await one.start(); // a fresh address that still waits
    // For each chat app: its random id, the hash of its address, the hash of its key, times, four counts.
    const apps = await rows(a, "chat_apps");
    for (const r of apps.filter((x) => x.key_hash !== "")) {
      expect(r).toMatchObject({ addr: expect.stringMatching(/^[0-9a-f]{64}$/), key_hash: expect.stringMatching(/^[0-9a-f]{64}$/), new_until: 0, opener: "", first: "" });
      expect([typeof r.created, typeof r.last, typeof r.hour, typeof r.hour_n, typeof r.day, typeof r.day_n]).toEqual(Array(6).fill("number"));
    }
    // A fresh address also has its end time and the session that typed the start, until the sign-in or the 24 hours.
    expect(apps.filter((x) => x.key_hash === "")).toMatchObject([{ opener: "e-one", first: "" }]);
    // For each share: the session's id, the name tag, the locked name, a time.
    const shares = await rows(a, "chat_shares");
    expect(shares).toHaveLength(3);
    for (const r of shares) expect(r).toMatchObject({ session: expect.stringMatching(/^e-(one|two)$/), tag: expect.stringMatching(/^[0-9a-f]{64}$/), label: expect.stringMatching(/^[A-Za-z0-9+/=]{60,120}$/), at: expect.any(Number) });
    // No plain address, no readable name, no message, no answer, no file, no key.
    const all = `${await dump(a)}\n${JSON.stringify(await runInDurableObject(addresses(env, chatHash(a.apps.get(app.id)!.addr)) as unknown as DurableObjectStub, (_i: unknown, s: DurableObjectState) => s.storage.sql.exec("SELECT * FROM mcp").toArray()))}`;
    for (const secret of ["DAY-NAME", "DAY-QUESTION", "DAY-ANSWER", "DAY-FILE", a.apps.get(app.id)!.addr, a.apps.get(gpt.id)!.addr, link.split("/f/")[1]!, toB64(a.key(app.id)), toHex(a.key(app.id))]) expect(all.includes(secret), secret.slice(0, 14)).toBe(false);
    expect(all).toMatch(/envelopes: \[\]/);
    for (const h of [one, two]) await h.close();
  });
});

describe("a person with no chat app", () => {
  const tables = (a: Account): Promise<string[]> =>
    runInDurableObject(env.MAILBOX.getByName(a.c.code), (_i: unknown, s: DurableObjectState) => s.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'chat_%' OR name LIKE 'mcp_%') ORDER BY name").toArray().map((x) => x.name));

  it("no chat app, no table", async () => {
    const a = await Account.make();
    const h = await a.open("e-none");
    // Every login says the share list of its session: with no chat app in it, nothing is made for chat apps.
    expect(await h.say()).toMatchObject({ ok: true });
    expect(await tables(a)).toEqual([]);
    // The first start makes the three tables.
    await h.start();
    expect(await tables(a)).toEqual(["chat_apps", "chat_links", "chat_shares"]);
    await h.close();
  });

  it("an address that another person has is never taken over", async () => {
    const [a, b] = [await Account.make(), await Account.make()];
    const [ha, hb] = [await a.open("e-mine"), await b.open("e-theirs")];
    const addr = await ha.start();
    const r = await hb.op("mcp_open", { app: toB64url(randomBytes(16)), hash: chatHash(addr), session: hb.id, v: CHAT_PROTOCOL });
    expect(r).toMatchObject({ ok: false, error: "conflict" });
    expect(await inDirectory(chatHash(addr))).toBe(a.c.code);
    expect(await tables(b)).toEqual(["chat_apps", "chat_links", "chat_shares"]);
    expect(await rows(b, "chat_apps")).toEqual([]);
    // The owner's address still works.
    const app = await signIn(a, addr);
    expect(app.id).toBe(a.made.get(addr));
    for (const h of [ha, hb]) await h.close();
  });
});

describe("a closed session that the background service holds", () => {
  it("chat_hold: the relay routes a strong app's message to the service's connection, in memory only", async () => {
    const a = await Account.make();
    let h = await a.open("e-shop", "shop");
    const app = await connectApp(h);
    await h.share(app.id);
    const other = await signIn(a, await h.start(), CHATGPT);
    await h.share(other.id);
    await h.close();
    const shares = (await rows(a, "chat_shares")).map((x) => [x.app, x.session, x.tag, x.label]);
    // The service's own connection (the session's second address) holds "shop" for one app only.
    const service = await a.open("w-shop", "shop");
    service.with.add(app.id);
    service.hold([{ session: "e-shop", apps: [app.id], word: "opens" }, { session: "bad id!", apps: [app.id], word: "opens" }, { session: "e-x", apps: [app.id], word: "admin" }]);
    await new Promise((d) => setTimeout(d, 100));
    expect(await list(app)).toContain("shop (closed, opens when you write)");
    // The other app was not named: for it the session is closed, as before.
    expect(await list(other)).toContain("shop (closed)");
    expect((await ask(other, "shop", "hi")).structuredContent.state).toBe("closed");
    // The message goes to the service, which answers like the session's helper.
    service.onMessage = (t) => `done: ${t}`;
    const r = await ask(app, "shop", "run the tests");
    expect(r.structuredContent).toMatchObject({ state: "answered", session: "shop", answer: "done: run the tests" });
    expect(service.msgs.size).toBe(1);
    // "Is it done?" in a new chat conversation (no id): the newest answer, read before, from the service.
    const again = await app.tool("peerlink_get_answer");
    expect(again.structuredContent).toMatchObject({ state: "answered", session: "shop", answer: "done: run the tests" });
    expect(again.structuredContent.tell_user).toContain("read before");
    // A run that works, then answers that wait.
    service.hold([{ session: "e-shop", apps: [app.id], word: "works" }]);
    await new Promise((d) => setTimeout(d, 50));
    expect(await list(app)).toContain("shop (works)");
    // No file goes to a closed session.
    const f = await app.tool("peerlink_send_file", { session: "shop", message: "save it" });
    expect(f.structuredContent).toMatchObject({ state: "closed", tell_user: '"shop" is closed: a file can go to it while it is open. Nothing was sent.' });
    // Nothing of it is stored: no envelope, no text, and the same chat rows as before the service came.
    const after = await dump(a);
    expect(after).toMatch(/envelopes: \[\]/);
    for (const t of ["run the tests", "done:", "works", "opens"]) expect(after).not.toContain(t);
    expect((await rows(a, "chat_shares")).map((x) => [x.app, x.session, x.tag, x.label])).toEqual(shares);
    // The service's connection ends: the relay forgets the hold at once.
    await service.close();
    expect(await list(app)).toMatch(/shop \((closed|not reachable)\)/);
    expect((await ask(app, "shop", "and now?")).structuredContent.state).toMatch(/^(closed|not_reachable)$/);
    // The window opens again: its own connection comes first.
    h = await a.open("e-shop", "shop");
    h.with.add(app.id);
    h.onMessage = () => "from the window";
    expect((await ask(app, "shop", "who?")).structuredContent.answer).toBe("from the window");
    await h.close();
  });
});

describe("the day of a chat app, and addresses that nobody opened (MCP-016, MCP-017; the old relay mcp-door.test.ts in the form of the one connector)", () => {
  it("MCP-016: 200 a day for one app over all its sessions; questions of chat apps use at most half of the owner's day", async () => {
    const a = await Account.make();
    const h = await a.open("e-shop", "shop");
    const two = await a.open("e-two", "two");
    const app = await connectApp(h);
    await h.share(app.id);
    await two.share(app.id);
    h.onMessage = two.onMessage = () => "ok";
    // The app's own day (200; 3 here), over all its sessions, and not for each session.
    await runInDurableObject(env.MAILBOX.getByName(a.c.code), (i: Mailbox) => limit(i, { mcpMessagesPerDay: 3, mcpMessagesPerHour: 100 }));
    const out: string[] = [];
    for (const [s, t] of [["shop", "a"], ["two", "b"], ["shop", "c"], ["two", "d"]] as const) out.push((await ask(app, s, t)).content[0].text);
    expect(out.slice(0, 3).every((t) => t.includes("ok"))).toBe(true);
    expect(out[3]).toBe("Too many messages from this chat app today. Nothing was sent. It works again at 00:00 UTC.");
    expect((await rows(a, "chat_apps"))[0]).toMatchObject({ day_n: 3 });
    // The owner's day: questions of chat apps take at most half of it (people can always write). 8 a day: 4 for the chat apps.
    await sql(a, "UPDATE chat_apps SET day_n = 0, hour_n = 0");
    const used = (): Promise<number> => runInDurableObject(env.MAILBOX.getByName(a.c.code), (i: Mailbox) => (i as unknown as { day: { n: { messages?: number } } | null }).day?.n.messages ?? 0);
    const before = await used();
    await runInDurableObject(env.MAILBOX.getByName(a.c.code), (i: Mailbox) => limit(i, { mcpMessagesPerDay: 200, messagesPerDay: 2 * (before + 2) }));
    const day: string[] = [];
    for (const t of ["e", "f", "g"]) day.push((await ask(app, "shop", t)).content[0].text);
    expect(day.slice(0, 2).every((t) => t.includes("ok"))).toBe(true);
    expect(day[2]).toBe("Too many requests for today. Nothing was sent. It works again at 00:00 UTC.");
    expect(await used()).toBe(before + 2);
    // The refused one was not counted for the app either, and nothing of it is stored.
    expect((await rows(a, "chat_apps"))[0]).toMatchObject({ day_n: 2 });
    expect(await dump(a)).toMatch(/envelopes: \[\]/);
    for (const x of [h, two]) await x.close();
  });

  it("MCP-017: guessed addresses: the page is 404, every call is not_found, and no mailbox starts for them (only the Directory is asked)", async () => {
    const { listDurableObjectIds } = await import("cloudflare:test");
    const count = async (): Promise<number> => (await listDurableObjectIds(env.MAILBOX)).length;
    const before = await count();
    for (let i = 0; i < 5; i++) {
      const addr = toB64url(randomBytes(16));
      const hash = chatHash(addr);
      const auth = { app: ulid(), keyHash: "0".repeat(64) };
      expect((await page(addr)).status).toBe(404);
      expect(await door().look(hash)).toBeNull();
      expect(await inDirectory(hash)).toBeNull();
      await expect(door().send(hash, auth, { id: ulid(), tag: "0".repeat(64), ciphertext: "AAAA" })).rejects.toThrow(/not_found/);
      await expect(door().letIn(hash, { keyHash: "0".repeat(64), host: "x", known: false, box: "AAAA" })).rejects.toThrow(/not_found/);
      await expect(door().read(hash, auth, null, 0)).rejects.toThrow(/not_found/);
      expect(await door().fileInfo(hash)).toBeNull();
    }
    expect(await count()).toBe(before);
  });
});

// (Keeps a second connection of the same session from being counted as a session of its own in a later file.)
describe("a second window of one session", () => {
  it("the newest connection of the session answers", async () => {
    const a = await Account.make();
    const h = await a.open("e-one", "one");
    const app = await connectApp(h);
    await h.share(app.id);
    const again = await connect(a.c, "e-one");
    again.close();
    await new Promise((d) => setTimeout(d, 100));
    h.onMessage = () => "still here";
    expect((await ask(app, "one")).structuredContent.answer).toBe("still here");
    await h.close();
  });
});
