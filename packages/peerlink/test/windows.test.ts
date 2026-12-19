// Each open window is a session of its own (ACCESS-045): the first window in a folder has the folder's session, a
// further one gets its own, private, as long as it is open. A "window" here is a real process that only waits.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, shareBoth, startPeer, type Peer } from "./fixtures/peer.ts";
import { allEndpoints, openConversation, type Endpoint } from "../src/endpoints.ts";
import { windowOf } from "../src/window.ts";
import { hereIn, namesFrom } from "../../../plugin-anywhere/hooks/complete.mjs";

let relay: LocalRelay;
let me = "";
let saraHome = "";
let sara: Peer;
const peers: Peer[] = [];
const procs: ChildProcess[] = [];
const dir = () => path.join(me, "projects", "shop");

async function openWindow(): Promise<ChildProcess & { pid: number }> {
  const p = spawn("sleep", ["600"], { stdio: "ignore" });
  procs.push(p);
  await new Promise((r) => p.once("spawn", r));
  return p as ChildProcess & { pid: number };
}
const closeWindow = (p: ChildProcess) => new Promise((r) => (p.once("exit", r), p.kill("SIGKILL")));

/** `again`: a helper for the same conversation (a reload, or claude --resume). */
async function peer(home: string, d: string, pid?: number, args = "claude", again?: Peer): Promise<Peer> {
  await fs.mkdir(d, { recursive: true });
  const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: d, PEERLINK_DELIVERY: "channel", ...(again ? { CLAUDE_CODE_SESSION_ID: again.conv } : {}), ...(pid ? { PEERLINK_TEST_AGENT_PID: String(pid), PEERLINK_TEST_CLAUDE_ARGS: args } : {}) });
  peers.push(p);
  return p;
}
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
const mine = async (): Promise<Endpoint[]> => {
  process.env.PEERLINK_HOME = me;
  try {
    return (await allEndpoints()).filter((e) => e.dir === dir() && !e.parked);
  } finally {
    delete process.env.PEERLINK_HOME;
  }
};
async function bar(pid: number): Promise<string> {
  const file = path.resolve(import.meta.dirname, "../../../plugin/hooks/status-line.mjs");
  const p = promisify(execFile)(process.execPath, [file], { env: { ...process.env, PEERLINK_HOME: me, NO_COLOR: "1", CLAUDE_CONFIG_DIR: me, CLAUDE_PID: String(pid) } });
  p.child.stdin?.end(JSON.stringify({ cwd: dir(), workspace: { project_dir: dir(), current_dir: dir() } }));
  return (await p).stdout;
}

beforeAll(async () => {
  relay = await startRelay();
  me = await newHome("win-me");
  saraHome = await newHome("win-sara");
  initIdentity(me, relay.url, "Lotfy");
  initIdentity(saraHome, relay.url, "Sara");
  sara = await peer(saraHome, path.join(saraHome, "projects", "sara-app"));
}, 120_000);
afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  for (const p of procs) p.kill("SIGKILL");
  await relay?.dispose();
  for (const h of [me, saraHome]) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

describe("two windows of Claude Code in one folder", () => {
  let w1: ChildProcess & { pid: number }, w2: ChildProcess & { pid: number };
  let one: Peer, two: Peer;

  it("are two sessions: each reaches the other by name; a share in one does not open the other", async () => {
    w1 = await openWindow();
    w2 = await openWindow();
    one = await peer(me, dir(), w1.pid);
    two = await peer(me, dir(), w2.pid);
    expect(await statusOf(one)).toMatch(/^shop {3}● online/);
    expect(await statusOf(two)).toMatch(/^shop-2 {3}● online/);
    expect((await cmd(one, "message shop-2: hello two")).data.status).toBe("delivered");
    expect((await two.waitEvent((x) => x.content === "hello two")).meta.from_name).toBe("shop");
    expect((await cmd(two, "message shop: hello one")).data.status).toBe("delivered");
    await one.waitEvent((x) => x.content === "hello one");

    const link = String((await cmd(one, "invite sara")).data.link);
    await cmd(sara, `accept ${link}`);
    await shareBoth(one, "sara", sara, "lotfy");
    expect(await statusOf(two)).toContain("shared with nobody");
    await until(() => statusOf(sara), (s) => s.includes("lotfy/shop"));
    expect(await statusOf(sara)).not.toContain("shop-2");
    const r = await cmd(sara, "message lotfy: for the first window");
    if (r.data.status === "needs_confirmation") {
      await sara.userSays();
      await sara.call("confirm_send", { confirm_id: r.data.confirm_id });
    }
    await one.waitEvent((x) => x.content === "for the first window");
    expect(two.events.filter((e) => e.content === "for the first window")).toEqual([]);
    // Each bar shows its own sharing; a window that has no session yet shows nobody's.
    expect(await bar(w1.pid)).toContain("peer>● Sara always");
    expect(await bar(w2.pid)).not.toContain("Sara");
    const w3 = await openWindow();
    expect(await bar(w3.pid)).not.toContain("Sara");
    expect(await bar(w3.pid)).toMatch(/^peer>(?:● not shared|– off)<link\n$/);
    await closeWindow(w3);
    // The Tab key: the other window's session is offered, not this one's.
    const ends = JSON.parse(await fs.readFile(path.join(me, "endpoints.json"), "utf8"));
    const own = (pid: number) => namesFrom({ contacts: null, state: null, endpoints: ends, here: hereIn(ends, dir(), pid) } as never).own;
    expect(own(w2.pid)).toContain("shop");
    expect(own(w2.pid)).not.toContain("shop-2");
    expect(own(w1.pid)).toContain("shop-2");
  }, 90_000);

  it("a reload (a new helper in the same window, also before the old one ends) keeps the session", async () => {
    // (Sara's message above started a turn in the first window. The reload is in an idle window: the turn has ended. A new
    // helper keeps a guarded turn that has no end yet (fail closed), and its status then names no contacts.)
    await one.signal({ event: "Stop" });
    await two.signal({ event: "Stop" });
    const again = await peer(me, dir(), w2.pid, "claude", two);
    expect(await statusOf(again)).toMatch(/^shop-2 {3}/);
    await two.close();
    two = again;
    const first = await peer(me, dir(), w1.pid, "claude", one);
    // (The window had a turn of Sara's message: a new helper keeps that turn's guard until the agent program proves an end,
    // also when the old helper saw its Stop: "the guard never gets weaker by a restart". The person's own next prompt and
    // its end make the window idle.)
    expect(await statusOf(first)).toMatch(/^shop {3}● /);
    await first.signal({ event: "UserPromptSubmit", user_typed: true, said: "what changed?", exact: true, msg_ids: [] });
    await first.signal({ event: "Stop" });
    // (The share stays, and so does its row: fix-row-kept, a new helper in the same window takes the strong rows over.)
    expect(await until(() => statusOf(first), (st) => /shared with Sara|Sara always allowed/.test(st), 15_000)).toMatch(/^shop {3}.*(?:shared with Sara|Sara always allowed)/);
    await one.close();
    one = first;
    expect(await mine()).toHaveLength(2);
  }, 60_000);

  it("claude -p has a session for its one run, and never takes the folder's name", async () => {
    const p = await openWindow();
    const print = await peer(me, dir(), p.pid, "claude -p hello");
    expect(await statusOf(print)).toMatch(/^shop-3 {3}/);
    await print.signal({ event: "SessionEnd", reason: "other" });
    await print.close();
    await closeWindow(p);
    const other = path.join(me, "projects", "quiet");
    const p2 = await openWindow();
    const w = await openWindow();
    process.env.PEERLINK_HOME = me;
    try {
      await fs.mkdir(other, { recursive: true });
      const a = await openConversation(other, null, windowOf(p2.pid, false), "print");
      const b = await openConversation(other, null, windowOf(w.pid), "window");
      expect([a.name, b.name, b.window]).toEqual(["quiet-2", "quiet", undefined]);
    } finally {
      delete process.env.PEERLINK_HOME;
    }
  }, 60_000);

  it("the second window closes: nobody reaches it, the contact is told; a new second window is private", async () => {
    await cmd(two, "share with sara always allow");
    await until(() => statusOf(sara), (s) => s.includes("lotfy/shop-2"));
    const id = (await mine()).find((e) => e.window)!.id;
    await two.signal({ event: "SessionEnd", reason: "prompt_input_exit" });
    await until(() => statusOf(sara), (s) => !s.includes("shop-2"));
    await until(mine, (l) => l.length === 1);
    await two.close();
    await closeWindow(w2);
    w2 = await openWindow();
    two = await peer(me, dir(), w2.pid);
    const now = (await mine()).find((e) => e.window)!;
    expect([now.name, now.shares, now.id === id]).toEqual(["shop-2", [], false]);
    // Closed hard (no SessionEnd): the next start of any window cleans up and tells the contact.
    await cmd(two, "share with sara always allow");
    await until(() => statusOf(sara), (s) => s.includes("lotfy/shop-2"));
    await two.close();
    await closeWindow(w2);
    expect(await statusOf(one)).not.toMatch(/Your sessions: .*shop-2/);
    expect((await cmd(one, "message shop-2: anyone?")).text).toContain('The window of "shop-2" is closed');
    w2 = await openWindow();
    two = await peer(me, dir(), w2.pid);
    expect(await statusOf(two)).toContain("shared with nobody");
    await until(() => statusOf(sara), (s) => !s.includes("shop-2"));
  }, 90_000);

  it("the first conversation is closed and opened again: the same session, name and shares, also while the second one is open", async () => {
    const before = (await mine()).find((e) => !e.window)!;
    await one.close();
    await closeWindow(w1);
    w1 = await openWindow();
    one = await peer(me, dir(), w1.pid, "claude", one);
    const after = (await mine()).find((e) => !e.window)!;
    expect([after.id, after.name, after.shares]).toEqual([before.id, "shop", before.shares]);
    expect(after.shares).toHaveLength(1);
    expect(await statusOf(two)).toMatch(/^shop-2 {3}/);
  }, 60_000);

  it("a webhook of a further window belongs to its conversation, like in the first one", async () => {
    await two.userSays();
    expect((await cmd(two, "webhook start deploy")).text).toContain("Webhook deploy is ready");
    expect(String((await cmd(one, "webhook stop deploy")).text)).toContain('belongs to your session "shop-2"');
  }, 30_000);
});

describe("the session of a window (no helper)", () => {
  const at = async <T,>(fn: () => Promise<T>): Promise<T> => {
    process.env.PEERLINK_HOME = me;
    try {
      return await fn();
    } finally {
      delete process.env.PEERLINK_HOME;
    }
  };

  it("windows that start in the same moment never get one session", async () => {
    const d = path.join(me, "projects", "race");
    await fs.mkdir(d, { recursive: true });
    const ws = await Promise.all([1, 2, 3, 4, 5].map(openWindow));
    const eps = await at(() => Promise.all(ws.map((w, i) => openConversation(d, null, windowOf(w.pid), `race-${i}`))));
    expect(new Set(eps.map((e) => e.id)).size).toBe(5);
    expect(eps.map((e) => e.name).sort()).toEqual(["race", "race-2", "race-3", "race-4", "race-5"]);
  }, 30_000);

  it("the folder moves with its windows; a process id that another program has now is not the window", async () => {
    const d = path.join(me, "projects", "old-place");
    const d2 = path.join(me, "projects", "new-place");
    await fs.mkdir(d, { recursive: true });
    const [a, b] = [await openWindow(), await openWindow()];
    const [e1, e2] = await at(async () => [await openConversation(d, null, windowOf(a.pid), "a"), await openConversation(d, null, windowOf(b.pid), "b")]);
    await fs.rename(d, d2);
    await at(async () => {
      expect((await openConversation(d2, null, windowOf(a.pid), "a")).id).toBe(e1.id);
      const moved = await openConversation(d2, null, windowOf(b.pid), "b");
      expect([moved.id, moved.dir]).toEqual([e2.id, d2]);
      // The computer started again: the saved id is another program's now.
      const { updateEndpoint } = await import("../src/endpoints.ts");
      await updateEndpoint(e1.id, (e) => void (e.holder = { ...e.holder!, started: "another start" }));
      const c = await openWindow();
      expect((await openConversation(d2, null, windowOf(c.pid), "a")).id).toBe(e1.id);
    });
  }, 30_000);

  it("one typed command before peerlink is loaded: this conversation keeps that session after it loads", async () => {
    const d = path.join(me, "projects", "soft");
    await fs.mkdir(d, { recursive: true });
    const [a, b] = [await openWindow(), await openWindow()];
    await at(async () => {
      const typed = await openConversation(d, null, windowOf(a.pid), "a", { soft: true });
      expect((await openConversation(d, null, windowOf(a.pid), "a")).id).toBe(typed.id);
      expect((await openConversation(d, null, windowOf(b.pid), "b", { soft: true })).name).toBe("soft-2");
    });
  }, 30_000);

  it("OpenCode: its own further window too; Codex: one session for the folder (its windows share one process)", async () => {
    const d = path.join(me, "projects", "oc");
    await fs.mkdir(d, { recursive: true });
    const [a, b] = [await openWindow(), await openWindow()];
    await at(async () => {
      const x = await openConversation(d, "opencode", windowOf(a.pid), "oc-a");
      const y = await openConversation(d, "opencode", windowOf(b.pid), "oc-b");
      expect([x.name, y.name]).toEqual(["oc-opencode", "oc-opencode-2"]);
      expect((await allEndpoints()).find((e) => e.id === y.id)!.agent).toBe("opencode");
      const { thisWindow } = await import("../src/window.ts");
      expect(thisWindow("codex")).toBeNull();
    });
  }, 30_000);
});
