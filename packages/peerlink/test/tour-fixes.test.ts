// The tour's findings of 2026-12-19, each with real helpers and a local relay:
//  - d73f1cf4: "Is X you?" (the question before "It's me" for a contact) takes the person's plain yes when the agent showed
//    the question, as the other questions do; not when the agent did not show it.
//  - 7c901382: a shared session takes its conversation's title (Claude Code's session_title, passed by the prompt hook) as
//    its name, so the other side sees what it is about. Never a name that the person chose, never a session shared with
//    nobody, at most 40 signs.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];

async function person(label: string, display: string): Promise<{ home: string; code: string }> {
  const home = await newHome(label);
  homes.push(home);
  return { home, code: initIdentity(home, relay.url, display) };
}
async function session(who: { home: string }, project: string): Promise<Peer> {
  const dir = path.join(who.home, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(who.home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
  peers.push(p);
  p.userTurns = false;
  return p;
}
const tool = (p: Peer, args: string) => p.call("command", { args });
const types = async (p: Peer, args: string): Promise<string> => {
  const r = (await p.signal({ event: "RunCommand", args, prefixed: true })) as Record<string, unknown> | null;
  if (r?.handled !== true) throw new Error(`not taken by the fast path: ${args} -> ${JSON.stringify(r)}`);
  return String(r.say);
};
const says = (p: Peer, said: string) => p.signal({ event: "UserPromptSubmit", user_typed: true, said, exact: true, msg_ids: [] });
const stop = (p: Peer) => p.signal({ event: "Stop" });
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v).slice(0, 400)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
/** The session of a project folder, as endpoints.json has it. */
const endpoint = async (who: { home: string }, project: string): Promise<{ name: string; rows?: Record<string, { row: string }> }> => {
  const all = JSON.parse(await fs.readFile(path.join(who.home, "endpoints.json"), "utf8")) as { byDir: Record<string, { name: string; dir: string; rows?: Record<string, { row: string }> }> };
  return Object.values(all.byDir).find((e) => path.basename(e.dir) === project)!;
};
/** The real prompt hook of Claude Code (signal.mjs) in a session's window, with Claude Code's own input. */
async function hook(p: Peer, event: string, input: Record<string, unknown>): Promise<void> {
  await new Promise<void>((res) => {
    const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), event], { env: { ...process.env, PEERLINK_HOME: p.home, CLAUDE_PID: String(process.pid), PEERLINK_TEST_CLAUDE_ARGS: "" }, stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.end(JSON.stringify({ session_id: p.conv, hook_event_name: event, ...input }));
    child.on("exit", () => res());
  });
}

let omar: { home: string; code: string }, sara: { home: string; code: string }, laptop: { home: string; code: string };
let shop: Peer, saraApp: Peer, laptopApp: Peer;

beforeAll(async () => {
  relay = await startRelay();
  omar = await person("tf-omar", "Omar");
  sara = await person("tf-sara", "Sara");
  laptop = await person("tf-laptop", "laptop");
  shop = await session(omar, "shop");
  saraApp = await session(sara, "payments");
  laptopApp = await session(laptop, "desk");
  for (const other of [saraApp, laptopApp]) {
    for (const p of [shop, other]) p.userTurns = true;
    const link = String((await tool(shop, "invite")).data.link);
    expect((await tool(other, `accept ${link}`)).data.say).toContain("Connected with Omar");
    for (const p of [shop, other]) p.userTurns = false;
  }
  await until(() => tool(shop, "status all"), (r) => /Contacts: +(Sara, laptop|laptop, Sara)/.test(String(r.data.say)));
  for (const p of [shop, saraApp, laptopApp]) await stop(p);
}, 120_000);

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("d73f1cf4: Is X you?", () => {
  it("the person's plain yes counts when the agent showed the question; not when it did not", async () => {
    // The agent asks, and does not show the question: the yes answers nothing, and nothing is shared.
    await says(shop, "let my other laptop in, it is me");
    const q = await tool(shop, "share laptop it's me");
    expect(q.data.status, q.text).toBe("needs_confirmation");
    expect(String(q.data.say)).toMatch(/^Is laptop you\?/);
    await shop.signal({ event: "Stop", last: "I will share this session now." });
    await shop.signal({ event: "UserPromptSubmit", user_typed: true, said: "yes", tells_last: true, exact: true, msg_ids: [] });
    expect((await shop.call("confirm_send", { confirm_id: q.data.confirm_id })).isError).toBe(true);
    expect((await endpoint(omar, "shop")).rows?.[laptop.code]).toBeUndefined();
    await stop(shop);
    // Asked again, and the agent shows it: the plain yes counts (the tour, AGENT-001: before, it answered nothing).
    await says(shop, "let my other laptop in, it is me");
    const q2 = await tool(shop, "share laptop it's me");
    expect(q2.data.status, q2.text).toBe("needs_confirmation");
    await shop.signal({ event: "Stop", last: String(q2.data.say) });
    await shop.signal({ event: "UserPromptSubmit", user_typed: true, said: "yes", tells_last: true, exact: true, msg_ids: [] });
    const ok = await shop.call("confirm_send", { confirm_id: q2.data.confirm_id });
    expect(ok.isError, ok.text).toBeFalsy();
    expect(String(ok.data?.say ?? ok.text)).toMatch(/^✓ laptop is you in this session/);
    expect((await endpoint(omar, "shop")).rows?.[laptop.code]).toMatchObject({ row: "me" });
    await stop(shop);
    await types(shop, "unshare laptop");
  }, 90_000);
});

describe("7c901382: a shared session is named after its conversation", () => {
  it("shared with nobody: the title changes nothing; shared: the title is its name (at most 40 signs), and the other side sees it", async () => {
    const docs = await session(omar, "docs");
    await stop(docs);
    // (Claude Code gives the title to every hook as session_title: the prompt hook passes it on.)
    await hook(docs, "Stop", { session_title: "Write the API docs" });
    await new Promise((r) => setTimeout(r, 700));
    expect((await endpoint(omar, "docs")).name).toBe("docs");
    await types(docs, "share with sara ask first");
    await hook(docs, "Stop", { session_title: "Fix the login page: the token expires too early, and more" });
    const want = "Fix the login page the token expires to";
    await until(() => endpoint(omar, "docs"), (e) => e.name === want);
    // Sara, with whom it is shared, sees the new name.
    await until(async () => String((await tool(saraApp, "status all")).data.say), (s) => s.includes(`omar/${want}`), 20_000);
    // The person's own name wins: after a rename, a new title changes nothing.
    expect(await types(docs, "rename api-docs")).toMatch(/api-docs/);
    await hook(docs, "Stop", { session_title: "Another title" });
    await new Promise((r) => setTimeout(r, 700));
    expect((await endpoint(omar, "docs")).name).toBe("api-docs");
    await types(docs, "unshare sara");
  }, 90_000);

  it("in a turn that a text from outside started, a new title changes nothing; it waits for the person's own next prompt (aa923a8d)", async () => {
    const web = await session(omar, "web");
    await stop(web);
    await types(web, "share with sara always allow");
    await until(() => tool(saraApp, "status all"), (r) => String(r.data.say).includes("omar/web"), 20_000);
    expect(await types(saraApp, "message omar/web: please look at the page")).toMatch(/^✓ Sent to /);
    const e = await web.waitEvent((x) => x.meta.kind === "peer" && x.content === "please look at the page");
    await web.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: e.meta.from_name, monitor: true, exact: true, msg_ids: [e.meta.msg_id], sources: [{ kind: "peer", code: e.meta.from_code }] });
    expect(await web.signal({ event: "TurnState" })).toMatchObject({ tainted: true });
    await hook(web, "Notification", { session_title: "A name from Sara's text", notification_type: "permission_prompt" });
    await new Promise((r) => setTimeout(r, 1000));
    expect((await endpoint(omar, "web")).name).toBe("web");
    // Sara's turn ends (the agent program proved it: peerlink's module saw the session idle). The person's own next turn
    // (Claude Code gives the title to each of its hooks): now the title is the name.
    await hook(web, "Stop", {});
    await hook(web, "Notification", { notification_type: "idle_prompt", checked: true, at: Date.now() });
    await says(web, "thanks, that was all");
    expect(await web.signal({ event: "TurnState" }), "the person's own turn").toMatchObject({ tainted: false });
    await hook(web, "Stop", { session_title: "A name from Sara's text" });
    await until(() => endpoint(omar, "web"), (x) => x.name === "A name from Sara s text");
    await stop(web);
    await types(web, "unshare sara");
  }, 90_000);
});
