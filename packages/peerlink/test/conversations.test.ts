// Access belongs to one conversation, not to a folder (owner decisions, 2026-12-17 and 2026-12-19): a new, empty session
// is shared with nobody, also where an earlier one was shared. A topic (a session with a conversation) keeps its shares and
// their rows as they are, also while it is parked: the same conversation, opened again, has them all.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { carryToNextStart, endpointById, openConversation, sessionOf, updateEndpoint, type Endpoint } from "../src/endpoints.ts";
import { updateState } from "../src/store.ts";
import { windowOf } from "../src/window.ts";
import { namesFrom } from "../../../plugin-anywhere/hooks/complete.mjs";
import { initIdentity, newHome, shareBoth, startPeer, type Peer } from "./fixtures/peer.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";

let relay: LocalRelay;
let me = "";
let saraHome = "";
let sara: Peer;
const peers: Peer[] = [];
const folder = (n: string) => path.join(me, "projects", n);

async function open(n: string, env: Record<string, string> = {}): Promise<Peer> {
  await fs.mkdir(folder(n), { recursive: true });
  const p = await startPeer(me, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: folder(n), ...env }, { cwd: folder(n) });
  peers.push(p);
  return p;
}
/** The same conversation, opened again. */
const again = (n: string, p: Peer) => open(n, { CLAUDE_CODE_SESSION_ID: p.conv });
const cmd = (p: Peer, args: string) => p.call("command", { args });
const statusOf = async (p: Peer) => String((await cmd(p, "status")).data.say);
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
const fromSara = (p: Peer) => p.events.filter((e) => e.meta.from_name === "Sara").map((e) => e.content);
async function bar(n: string, conv: string): Promise<string> {
  const file = path.resolve(import.meta.dirname, "../../../plugin/hooks/status-line.mjs");
  const p = promisify(execFile)(process.execPath, [file], { env: { ...process.env, PEERLINK_HOME: me, NO_COLOR: "1", CLAUDE_CONFIG_DIR: me, CLAUDE_PID: "" } });
  p.child.stdin?.end(JSON.stringify({ session_id: conv, cwd: folder(n), workspace: { project_dir: folder(n), current_dir: folder(n) } }));
  return (await p).stdout;
}
async function inHome<T>(fn: () => Promise<T>, home = me): Promise<T> {
  process.env.PEERLINK_HOME = home;
  try {
    return await fn();
  } finally {
    delete process.env.PEERLINK_HOME;
  }
}

beforeAll(async () => {
  relay = await startRelay();
  me = await newHome("conv-me");
  saraHome = await newHome("conv-sara");
  initIdentity(me, relay.url, "Lotfy");
  initIdentity(saraHome, relay.url, "Sara");
  const dir = path.join(saraHome, "projects", "sara-app");
  await fs.mkdir(dir, { recursive: true });
  sara = await startPeer(saraHome, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
  peers.push(sara);
}, 120_000);
afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of [me, saraHome]) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

describe("Claude Code: a session is one conversation", () => {
  let first: Peer, next: Peer;

  it("a new session in a shared folder is shared with nobody: the other person cannot write, and sees no session", async () => {
    first = await open("shop");
    const link = String((await cmd(first, "invite")).data.link);
    await cmd(sara, `accept ${link}`);
    await shareBoth(first, "sara", sara, "lotfy");
    await until(() => statusOf(sara), (s) => /You can write to: +lotfy\/shop/.test(s));
    expect(await bar("shop", first.conv)).toContain("peer>● Sara always");
    await first.close();
    // A closed conversation gets nothing, and nothing waits for it.
    const r = await cmd(sara, "message lotfy/shop: for the old one");
    expect(r.data.status, r.text).toBe("closed");

    // Before the new helper starts, the bar of the new window shows nobody: peerlink does not run in that conversation yet.
    expect(await bar("shop", "a-new-conversation")).toBe("peer>– off<link\n");
    next = await open("shop");
    expect(await statusOf(next)).toMatch(/^shop {3}.*shared with nobody/);
    // (The new helper writes its state when it has logged in: on a busy computer that comes after its first answer. The bar
    // says "off", then "reconnecting", then the state; the test waits for the state it reads.)
    expect(await until(() => bar("shop", next.conv), (b) => b.includes("not shared"), 30_000)).toContain("not shared");
    await until(() => statusOf(sara), (s) => !s.includes("You can write to"));
    expect((await cmd(sara, "message lotfy/shop: hello?")).data.status).toBe("not_shared");
    expect(fromSara(next)).toEqual([]);
    // The sender sees the truth: it was not sent.
    const m = await sara.call("message_status", { message_id: r.data.msg_id });
    expect(m.data.messages[0].state).toBe("refused");
    expect(m.data.messages[0].timeline.at(-1).note).toBe("not sent: the session is closed");
  }, 90_000);

  it("says so one time, with the line to type", async () => {
    await next.close();
    const other = await again("shop", first);
    await until(() => statusOf(sara), (s) => s.includes("lotfy/shop"));
    await other.close();
    await fs.mkdir(folder("shop"), { recursive: true });
    next = await startPeer(me, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: folder("shop") }, { waitOnline: false });
    peers.push(next);
    const start = await next.signal({ event: "SessionStart", source: "startup", session_id: next.conv });
    expect(start).toEqual({ shared_with: [], linked_with: [], news: ["This new session is shared with nobody. To share it: peerlink share sara"] });
    expect(await next.signal({ event: "SessionStart", source: "startup", session_id: next.conv })).toEqual({ shared_with: [], linked_with: [] });
    await next.waitOnline();
  }, 60_000);

  it("the first conversation, opened again, gets its share and its row (and no message: none waited); another open session keeps the name", async () => {
    const back = await again("shop", first);
    // (The owner's rule: a topic keeps its shares and their rows while it is parked; opened again, it has them all.)
    expect(await statusOf(back)).toMatch(/^shop-2 {3}.*Sara always allowed/);
    expect(await statusOf(next)).toMatch(/^shop {3}.*shared with nobody/);
    await until(() => statusOf(sara), (s) => /You can write to: +lotfy\/shop-2/.test(s));
    // The row came back with the share: the next message is done at once, with no question.
    expect((await cmd(sara, "message lotfy/shop-2: are you back?")).data.status).toBe("delivered");
    expect((await back.waitEvent((e) => e.content === "are you back?")).meta.access).toBe("allowed");
    expect(fromSara(next)).toEqual([]);
    first = back;
  }, 60_000);

  it("/clear and compact keep the session; a /resume in the window goes to the other conversation's session", async () => {
    expect(await first.signal({ event: "SessionEnd", reason: "clear", session_id: first.conv })).not.toBeUndefined();
    expect(await first.signal({ event: "SessionStart", source: "clear", session_id: "after-clear" })).toMatchObject({ shared_with: ["Sara"] });
    expect(await first.signal({ event: "SessionStart", source: "compact", session_id: "after-clear" })).toMatchObject({ shared_with: ["Sara"] });
    // The same session: its strong row stays too.
    expect((await cmd(sara, "message lotfy/shop-2: after the clear?")).data.status).toBe("delivered");
    await first.waitEvent((e) => e.content === "after the clear?");
    // Another conversation in the same window.
    expect(await first.signal({ event: "SessionStart", source: "resume", session_id: "another-one" })).toMatchObject({ shared_with: [] });
    expect(await statusOf(first)).toContain("shared with nobody");
    await until(() => statusOf(sara), (s) => !s.includes("You can write to"));
    // And back: also by the id from before the /clear.
    expect(await first.signal({ event: "SessionStart", source: "resume", session_id: first.conv })).toMatchObject({ shared_with: ["Sara"] });
    await until(() => statusOf(sara), (s) => /You can write to: +lotfy\/shop-2/.test(s));
    // The window left that session and came back: the topic kept its share and its row (the owner's rule), so Sara's
    // message is done at once, with no question.
    expect((await cmd(sara, "message lotfy/shop-2: still there?")).data.status).toBe("delivered");
    expect((await first.waitEvent((e) => e.content === "still there?")).meta.access).toBe("allowed");
  }, 60_000);

  // (Found by the release build of 0.3.6: the hook that names the earlier conversation came while the window was on its
  // way to another one. It was taken for "nothing changes", and the window stayed in the wrong conversation.)
  it("to another conversation and back at once: the window ends in the one that was named last, with its share", async () => {
    const away = first.signal({ event: "SessionStart", source: "resume", session_id: "for-a-moment" });
    // (The first change is on its way: it waits for the server.)
    await new Promise((r) => setTimeout(r, 15));
    const back = first.signal({ event: "SessionStart", source: "resume", session_id: first.conv });
    await away;
    expect(await back).toMatchObject({ shared_with: ["Sara"] });
    await until(() => statusOf(sara), (st) => /You can write to: +lotfy\/shop-2/.test(st));
    expect((await cmd(sara, "message lotfy/shop-2: back at once?")).data.status).toBe("delivered");
    await first.waitEvent((e) => e.content === "back at once?");
  }, 60_000);

  it("a second window of the same conversation is a session of its own", async () => {
    const twin = await again("shop", first);
    expect(await statusOf(twin)).toContain("shared with nobody");
    await twin.close();
    expect(await statusOf(first)).toContain("Sara always allowed");
  }, 60_000);

  it("my own sessions follow the folder's name: a message that waited comes to the new session", async () => {
    const a = await open("own-a");
    const b = await open("own-b");
    await b.close();
    expect((await cmd(a, "message own-b: for whoever opens")).data.status).toBe("queued");
    const b2 = await open("own-b");
    await b2.waitEvent((e) => e.content === "for whoever opens");
    expect((await cmd(a, "message own-b: and now")).data.status).toBe("delivered");
  }, 60_000);

  it("a helper that does not know its conversation stays closed until a hook names it", async () => {
    await first.close();
    const p = await startPeer(me, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: folder("shop"), CLAUDE_CODE_SESSION_ID: "" }, { waitOnline: false });
    peers.push(p);
    // Nothing is live before the first hook (next has the folder still open, so this is a further window).
    const all = await until(() => inHome(async () => JSON.parse(await fs.readFile(path.join(me, "endpoints.json"), "utf8")).byDir as Record<string, Endpoint>), (x) => Object.values(x).some((e) => e.pending));
    const pend = Object.values(all).find((e) => e.pending)!;
    expect(pend.shares).toEqual([]);
    // The bar of that window: "connecting" until the conversation is known, never a guess of "not shared" (ab2c5f0c).
    const barState = async (id: string) => JSON.parse(await fs.readFile(path.join(me, "run", `state-${id}.json`), "utf8").catch(() => "{}")) as { state?: string };
    expect((await until(() => barState(pend.id), (x) => Boolean(x.state))).state).toBe("connecting");
    expect(await p.signal({ event: "SessionStart", source: "resume", session_id: first.conv })).toMatchObject({ shared_with: ["Sara"] });
    // As soon as the conversation is known, the bar has the session's own state (65dfec72): no wait for the next change.
    const mine = Object.values(JSON.parse(await fs.readFile(path.join(me, "endpoints.json"), "utf8")).byDir as Record<string, Endpoint>).find((e) => e.convs?.includes(first.conv))!;
    expect((await until(() => barState(mine.id), (x) => x.state !== "connecting", 2000)).state).not.toBe("connecting");
    expect(await statusOf(p)).toContain("Sara always allowed");
    await p.close();
    await next.close();
  }, 60_000);

  it("a window whose agent never names its conversation: \"connecting\" ends after 20 s, the bar shows the normal state (ab2c5f0c)", async () => {
    await fs.mkdir(folder("quiet"), { recursive: true });
    // (A further window of a folder whose first window is open: its conversation is not known until a hook names it.)
    const q1 = await startPeer(me, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: folder("quiet") });
    peers.push(q1);
    const p = await startPeer(me, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: folder("quiet"), CLAUDE_CODE_SESSION_ID: "" }, { waitOnline: false });
    peers.push(p);
    const pend = await until(async () => Object.values(JSON.parse(await fs.readFile(path.join(me, "endpoints.json"), "utf8")).byDir as Record<string, Endpoint>).find((e) => e.pending && path.basename(e.dir) === "quiet") ?? null, (x) => x !== null);
    const barState = async () => JSON.parse(await fs.readFile(path.join(me, "run", `state-${pend!.id}.json`), "utf8").catch(() => "{}")) as { state?: string };
    expect((await until(barState, (x) => Boolean(x.state))).state).toBe("connecting");
    // (No hook comes: after 20 s the bar file says the helper's own state, without any other change.)
    expect((await until(barState, (x) => Boolean(x.state) && x.state !== "connecting", 30_000)).state).toMatch(/^(?:online|lost|failed)$/);
    await p.close();
    await q1.close();
  }, 60_000);

  it("a helper that the keeper started again stays in the session of its conversation, also when the agent names it only later", async () => {
    // (OpenCode and Antigravity CLI say the conversation with a hook, after the helper started.)
    await fs.mkdir(folder("kept"), { recursive: true });
    const p = await startPeer(me, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: folder("kept"), CLAUDE_CODE_SESSION_ID: "", PEERLINK_KEEPER_YOUNG: "0" }, { waitOnline: false, cwd: folder("kept") });
    peers.push(p);
    const conv = "0b6f8a52-3c1d-4e7a-9f20-6d5c4b3a2f1e";
    await p.signal({ event: "SessionStart", source: "startup", session_id: conv });
    const reg = async () => JSON.parse(await fs.readFile(path.join(me, "run", `h-${p.pid}.json`), "utf8")) as { session: string; helper: number; cwd: string };
    const before = await until(reg, (r) => /^e/.test(r.session));
    process.kill(before.helper, "SIGKILL");
    const after = await until(reg, (r) => r.helper !== before.helper);
    expect({ session: after.session, cwd: after.cwd }).toEqual({ session: before.session, cwd: before.cwd });
    // The agent says the conversation again (its next hook): nothing changes, so nothing of the running turn is dropped.
    await p.signal({ event: "UserPromptSubmit", session_id: conv, exact: true, msg_ids: [] });
    await new Promise((r) => setTimeout(r, 500));
    expect((await reg()).session).toBe(before.session);
    await p.close();
  }, 60_000);

  it("an agent that names its new conversation late (Codex): the people of the earlier one hear at once that it is closed", async () => {
    const a = await open("late");
    await cmd(a, "share with sara always allow");
    await until(() => statusOf(sara), (s) => s.includes("lotfy/late"));
    await a.close();
    const p = await startPeer(me, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: folder("late"), CLAUDE_CODE_SESSION_ID: "" }, { waitOnline: false });
    peers.push(p);
    // Its connection is there before the name comes, so no new connection sends the waiting notice.
    await until(async () => p.stderr, (x) => x.includes("relay online"));
    await new Promise((r) => setTimeout(r, 1500));
    expect(await statusOf(sara)).toContain("lotfy/late");
    await p.signal({ event: "SessionStart", source: "startup", session_id: "a-late-conversation" });
    await until(() => statusOf(sara), (s) => !s.includes("lotfy/late"));
    expect((await cmd(sara, "message lotfy/late: hello?")).data.status).not.toBe("delivered");
    await p.close();
  }, 60_000);

  it("the owner's steps: It's me in a topic; Claude Code started again with a new conversation is shared with nobody; the topic opened again has It's me back, with no question", async () => {
    const typed = async (p: Peer, args: string) => String(((await p.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string }).say);
    const nameAt = async (): Promise<string | null> => /lotfy\/(site(?:-\d+)?)/.exec(await statusOf(sara))?.[1] ?? null;
    // A topic: a conversation with the owner's own prompt in it, and Sara is "It's me" there.
    const topic = await open("site");
    await topic.signal({ event: "UserPromptSubmit", user_typed: true, said: "build the landing page", exact: true, msg_ids: [] });
    await topic.signal({ event: "Stop" });
    expect(await typed(topic, "share with sara it's me")).toMatch(/^✓ Sara is you in this session/);
    await until(nameAt, (n) => n !== null);
    await topic.close();
    // Claude Code starts again in the same folder with a NEW conversation: an empty session, shared with nobody.
    const fresh = await open("site");
    expect(await statusOf(fresh)).toMatch(/shared with nobody/);
    await until(nameAt, (n) => n === null);
    expect((await cmd(sara, "message lotfy/site: are you there?")).data.status).not.toBe("delivered");
    expect(fromSara(fresh)).toEqual([]);
    await fresh.close();
    // The topic, opened again (resume): Sara is "It's me" there again, and her next message runs with no question.
    const back = await again("site", topic);
    expect(await statusOf(back)).toMatch(/^site(?:-\d+)? {3}.*Sara is you/);
    const name = await until(nameAt, (n) => n !== null);
    const r = await cmd(sara, `message lotfy/${name}: the topic is back?`);
    expect(r.data.status, r.text).toBe("delivered");
    const e = await back.waitEvent((x) => x.content === "the topic is back?");
    expect([e.meta.access, e.meta.row], JSON.stringify(e.meta)).toEqual(["allowed", "me"]);
    await back.close();
  }, 90_000);
});

describe("the chat link and the webhooks of an earlier conversation", () => {
  it("a share as the first prompt of a late conversation (Codex) is never overwritten by the closing of the earlier one", async () => {
    for (let i = 1; i <= 5; i++) {
      const n = `first-${i}`;
      const a = await open(n);
      await cmd(a, "share with sara always allow");
      await a.close();
      const p = await startPeer(me, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: folder(n), CLAUDE_CODE_SESSION_ID: "" });
      peers.push(p);
      // The prompt names the conversation, and its command shares it, in the same moment.
      await Promise.all([p.signal({ event: "SessionStart", source: "startup", session_id: `first-conversation-${i}` }), cmd(p, "share with sara always allow")]);
      await until(async () => String((await cmd(sara, "sessions")).data.say), (s) => s.includes(`lotfy/${n}`));
      await new Promise((r) => setTimeout(r, 400));
      const r = await cmd(sara, `message lotfy/${n}: hello ${i}`);
      expect(r.data.status, r.text).toBe("delivered");
      await p.close();
    }
  }, 120_000);

  it("a webhook does not reach a new conversation; one command brings it here with the same URL", async () => {
    const a = await open("hooks");
    const made = await a.call("create_hook", { name: "deploy", provider: "hmac-sha256", instruction: "Say it." });
    expect(made.data.url, made.text).toBeTruthy();
    await a.close();
    const b = await startPeer(me, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: folder("hooks") }, { waitOnline: false });
    peers.push(b);
    expect(((await b.signal({ event: "SessionStart", source: "startup", session_id: b.conv })) as { news: string[] }).news).toEqual(['The webhook "deploy" is off in this new session. To start it: peerlink webhook start deploy']);
    await b.waitOnline();
    const { createHmac } = await import("node:crypto");
    const post = async (n: number) => {
      const body = JSON.stringify({ n });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = createHmac("sha256", String(made.data.signing_secret)).update(`${ts}.${body}`).digest("hex");
      return (await fetch(String(made.data.url), { method: "POST", body, headers: { "content-type": "application/json", "x-timestamp": ts, "x-signature": sig } })).status;
    };
    // The session of the webhook is the closed conversation: nothing is kept for it, and the sender hears 503.
    expect(await post(1)).toBe(503);
    await new Promise((r) => setTimeout(r, 1200));
    expect(b.events.filter((e) => e.meta.kind === "hook")).toEqual([]);
    expect(String((await cmd(b, "webhook start deploy")).data.say)).toMatch(/^✓ The webhook deploy comes to this session now\n\n {2}The URL is the same\./);
    expect(await post(2)).toBeLessThan(300);
    await b.waitEvent((e) => e.meta.kind === "hook");
  }, 90_000);
});

describe("the session of a conversation (endpoints.json)", () => {
  let home = "";
  const dir = () => path.join(home, "p");
  const at = <T>(fn: () => Promise<T>) => inHome(fn, home);
  const win = windowOf(process.pid);
  beforeAll(async () => {
    home = await newHome("conv-unit");
    await fs.mkdir(dir());
  });
  afterAll(() => fs.rm(home, { recursive: true, force: true }));
  const share = (e: Endpoint, ...codes: string[]) => updateEndpoint(e.id, (x) => void (x.shares = codes));
  const close = (e: Endpoint) => updateEndpoint(e.id, (x) => void delete x.holder);

  for (const agent of [null, "codex", "opencode", "antigravity"])
    it(`${agent ?? "Claude Code"}: new, opened again, and not named yet`, () =>
      at(async () => {
        const a = await openConversation(dir(), agent, win, "conv-a");
        await share(a, "pl-SARA-SARA");
        await close(a);
        // Not named yet: closed, beside the folder's own entry, which nobody serves.
        const wait = await openConversation(dir(), agent, win, null);
        expect([wait.pending, wait.shares, wait.id === a.id]).toEqual([true, [], false]);
        // It is the first conversation: its own session, and nothing stays of the waiting one.
        const same = await openConversation(dir(), agent, win, "conv-a", { leave: wait.id });
        expect([same.id, same.shares, same.name]).toEqual([a.id, ["pl-SARA-SARA"], a.name]);
        expect(await endpointById(wait.id)).toBeNull();
        await close(same);
        // It is another one: it gets the folder's name, and the first one is parked.
        const w2 = await openConversation(dir(), agent, win, null);
        const b = await openConversation(dir(), agent, win, "conv-b", { leave: w2.id });
        expect([b.id === a.id, b.shares, b.name, b.news]).toEqual([false, [], a.name, { before: ["pl-SARA-SARA"] }]);
        expect((await sessionOf(dir(), agent, "conv-a"))?.parked).toBeGreaterThan(0);
        await close(b);
        expect((await openConversation(dir(), agent, win, "conv-a")).id).toBe(a.id);
        await close(a);
      }));

  it("a parked conversation is in no list of my sessions", () =>
    at(async () => {
      const endpoints = JSON.parse(await fs.readFile(path.join(home, "endpoints.json"), "utf8"));
      const parked = Object.values(endpoints.byDir as Record<string, Endpoint>).filter((e) => e.parked);
      for (const e of parked) expect(namesFrom({ contacts: null, state: null, endpoints, here: undefined } as never).own.filter((n: string) => n === e.name).length).toBeLessThan(2);
    }));

  it("a share typed before peerlink is loaded goes to the same conversation, or one time to the next start when peerlink asked for a new one", () =>
    at(async () => {
      const typed = await openConversation(dir(), "codex", null, "thread-1", { soft: true });
      await share(typed, "pl-SARA-SARA");
      // codex resume <id>
      const resumed = await openConversation(dir(), "codex", win, "thread-1");
      expect(resumed.id).toBe(typed.id);
      await close(resumed);
      // A plain new start gets nothing.
      const plain = await openConversation(dir(), "codex", win, "thread-2");
      expect(plain.shares).toEqual([]);
      await close(plain);
      // The id of the conversation was not known.
      const blind = await openConversation(dir(), "codex", null, null, { soft: true });
      await share(blind, "pl-SARA-SARA");
      await carryToNextStart(blind.id);
      const next = await openConversation(dir(), "codex", win, null);
      expect([next.id, next.shares, next.news]).toEqual([blind.id, ["pl-SARA-SARA"], { carried: true }]);
      await openConversation(dir(), "codex", win, "thread-3", { leave: next.id });
      await close(next);
      expect((await openConversation(dir(), "codex", win, "thread-4")).shares).toEqual([]);
    }));

  it("too late, or with other people in it: the next start does not get it", () =>
    at(async () => {
      const d = path.join(home, "late");
      await fs.mkdir(d);
      const a = await openConversation(d, "codex", null, null, { soft: true });
      await share(a, "pl-SARA-SARA");
      await carryToNextStart(a.id);
      await share(a, "pl-SARA-SARA", "pl-EVE-EVE");
      // (The carry after an update goes to a start that names no conversation: 69e000e.)
      const b = await openConversation(d, "codex", win, null);
      expect(b.shares).toEqual(["pl-SARA-SARA"]);
      await updateEndpoint(b.id, (e) => void ((e.carry = { until: Date.now() - 1, codes: ["pl-SARA-SARA"] }), delete e.holder));
      expect((await openConversation(d, "codex", win, "t2")).shares).toEqual([]);
    }));

  it("the update from rc.12: a share that belongs to a folder goes to no new conversation, but stays in the window that is open", () =>
    at(async () => {
      const d = path.join(home, "old");
      await fs.mkdir(d);
      const old = await openConversation(d, null, win, "x");
      await updateEndpoint(old.id, (e) => void (delete e.convs, (e.shares = ["pl-SARA-SARA"])));
      const reload = await openConversation(d, null, win, "y");
      expect([reload.id, reload.shares, reload.convs]).toEqual([old.id, ["pl-SARA-SARA"], ["y"]]);
      await updateEndpoint(old.id, (e) => void (delete e.convs, delete e.holder));
      const fresh = await openConversation(d, null, win, "z");
      expect([fresh.shares, fresh.news]).toEqual([[], { before: ["pl-SARA-SARA"] }]);
      expect(await endpointById(old.id)).toBeNull();
    }));

  it("a session that nobody could reach and that wrote to nobody leaves nothing behind", () =>
    at(async () => {
      const d = path.join(home, "quiet");
      await fs.mkdir(d);
      const ids = new Set<string>();
      for (const c of ["q1", "q2", "q3"]) {
        const e = await openConversation(d, null, win, c);
        ids.add(e.id);
        await close(e);
      }
      expect(ids.size).toBe(1);
      // It wrote to a person: an answer must not come to another conversation.
      await updateState((s) => void (s.outgoing = [{ id: "m1", to: "pl-SARA-SARA", name: "Sara", relay: "r", session: null, from: [...ids][0]!, sent_at: 1 }]));
      expect(ids.has((await openConversation(d, null, win, "q4")).id)).toBe(false);
    }));
});
