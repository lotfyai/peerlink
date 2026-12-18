// What still passes between two helpers and has no home at the server (a request for access and its answer, a receipt)
// arrives when both are online at the same time: the server keeps only the small mark "X has something for Y" (two codes
// and a time), and at Y's login X's open helper sends it again from X's own computer (DESIGN-no-data.md section 13).
// The real helpers behind the keeper, a real local relay.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, nextBarNotice, shareBoth, startPeer, type Peer } from "./fixtures/peer.ts";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];

interface Person {
  home: string;
  code: string;
}
async function person(label: string, display: string): Promise<Person> {
  const home = await newHome(label);
  homes.push(home);
  return { home, code: initIdentity(home, relay.url, display) };
}
async function open(who: Person, session: string, env: Record<string, string> = {}): Promise<Peer> {
  const p = await startPeer(who.home, session, env);
  peers.push(p);
  return p;
}
/** A session in a project folder (it can be shared), with no open access. */
async function project(who: Person, name: string): Promise<Peer> {
  const dir = path.join(who.home, "projects", name);
  await fs.mkdir(dir, { recursive: true });
  return open(who, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
}
const cmd = async (p: Peer, args: string) => p.call("command", { args });

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v).slice(0, 600)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** A plugin hook, run as Claude Code runs it (this test process plays Claude Code). */
async function hook(home: string, event: string, input: Record<string, unknown> = {}): Promise<void> {
  const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), event], { env: { ...process.env, PEERLINK_HOME: home, CLAUDE_PID: String(process.pid) }, stdio: ["pipe", "ignore", "ignore"] });
  child.stdin.end(JSON.stringify(input));
  await new Promise((r) => child.on("exit", r));
}

beforeAll(async () => {
  relay = await startRelay();
});
afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("a notice for a person who is closed arrives when both are online", () => {
  it("a request for access to a person whose sessions are all closed reaches her when she opens one, while the asker is open", async () => {
    const [ali, sara] = [await person("na-ali", "Ali"), await person("na-sara", "Sara")];
    const no = { PEERLINK_TEST_OPEN_ACCESS: "0" };
    const aliApp = await open(ali, "ali-app", no);
    let payments = await open(sara, "payments", no);
    const inv = await cmd(payments, "add ali");
    await cmd(aliApp, `accept ${String(inv.data.link)}`);
    await until(async () => String((await cmd(payments, "status all")).data.say), (s) => /Contacts: .*Ali/.test(s));
    await payments.close();
    await new Promise((r) => setTimeout(r, 500));
    const ask = await cmd(aliApp, "ask sara for access");
    expect(ask.data.say).toContain("is asked for access");
    // Sara opens a session the next time: the request is there, and it never entered the session.
    payments = await open(sara, "payments", no);
    // (The request's rows are the answers: ux-rows SEL-009, SEL-018.)
    const req = await until(async () => JSON.stringify((await cmd(payments, "requests")).data), (x) => x.includes("share ali ask first"));
    expect(req).toContain("deny ali");
    expect(payments.events.filter((e) => /access/i.test(e.content))).toEqual([]);
    // Her answer goes the same way while Ali is closed: he reads it when both are online.
    await aliApp.close();
    await new Promise((r) => setTimeout(r, 500));
    await cmd(payments, "deny ali");
    const back = await open(ali, "ali-app", no);
    await until(async () => String((await cmd(back, "status all")).data.say), (s) => /You asked: +Sara: denied/.test(s));
  }, 90_000);

  it("'read' reaches a sender who was closed when the other session read the message", async () => {
    const [me, bob] = [await person("na-me", "Me"), await person("na-bob", "Bob")];
    const mine = await open(me, "me-app");
    const bobs = await open(bob, "bob-api");
    const inv = await mine.call("create_invite", { name: "Bob" });
    await bobs.call("accept_invite", { link: inv.data.link });
    await nextBarNotice(me.home);
    const s = await mine.send("Bob", "please run the tests");
    expect(s.data.status).toBe("delivered");
    const e = await bobs.waitEvent((x) => x.content === "please run the tests");
    // The sender's session closes before Bob's agent reads it.
    await mine.close();
    await new Promise((r) => setTimeout(r, 500));
    await hook(bob.home, "UserPromptSubmit", { prompt: `<channel source="peerlink" kind="peer" from_name="Me" session="me-app" msg_id="${e.meta.msg_id}">x</channel>` });
    await new Promise((r) => setTimeout(r, 400));
    await hook(bob.home, "Stop");
    await new Promise((r) => setTimeout(r, 600));
    // The sender opens again: its timeline gets "done" from Bob's open helper.
    const again = await open(me, "me-app");
    const tl = await until(async () => (await again.call("message_status", { message_id: s.data.msg_id })).data.messages[0].timeline as Array<{ state: string }>, (t) => t.some((x) => x.state === "done"));
    expect(tl.map((x) => x.state)).toContain("done");
  }, 90_000);
  it("a share while the other person is closed arrives at her next start in a session, from the server's list (no notice waits anywhere)", async () => {
    const [ali, sara] = [await person("na-ali2", "Ali"), await person("na-sara2", "Sara")];
    const shop = await project(ali, "shop");
    let web = await project(sara, "web");
    const inv = await cmd(web, "add ali");
    await cmd(shop, `accept ${String(inv.data.link)}`);
    await until(async () => String((await cmd(web, "status all")).data.say), (s) => /Contacts: .*Ali/.test(s));
    await web.close();
    await new Promise((r) => setTimeout(r, 500));
    expect((await cmd(shop, "share with sara always allow")).data.say).toContain("Sara is always allowed in this session");
    web = await project(sara, "web");
    await until(async () => String((await cmd(web, "status")).data.say), (s) => /You can write to: +ali\/shop/.test(s));
  }, 90_000);

  it("a send to several people with closed sessions: a closed one is under 'Not sent', never under 'Sent'; all closed: one line that names them", async () => {
    const [me, sara, dan] = [await person("grp-me", "Me"), await person("grp-sara", "Sara"), await person("grp-dan", "Dan")];
    const mine = await project(me, "home");
    const [ss, ds] = [await project(sara, "sara-app"), await project(dan, "dan-app")];
    for (const [p, n] of [[ss, "me"], [ds, "me"]] as const) {
      const inv = await cmd(mine, `add ${p === ss ? "sara" : "dan"}`);
      await cmd(p, `accept ${String(inv.data.link)}`);
      await until(async () => String((await cmd(mine, "status all")).data.say), (t) => new RegExp(p === ss ? "Sara" : "Dan").test(t));
      await shareBoth(p, n, mine, p === ss ? "sara" : "dan");
    }
    await until(async () => String((await cmd(mine, "status all")).data.say), (t) => /sara\/sara-app/.test(t) && /dan\/dan-app/.test(t));
    await ds.close();
    await new Promise((r) => setTimeout(r, 1500));
    const some = await mine.call("send_message", { contact_ids: [sara.code, dan.code], user_words: "Sara and Dan", text: "standup in 10" });
    expect(some.data.sent_to, some.text).toBe(1);
    expect(some.data.say).toMatch(/Sent to 1 of 2/);
    expect(some.data.say).toMatch(/Not sent: +Dan: dan\/dan-app is closed/);
    expect(some.data.say).toMatch(/\n  Sent: +Sara\n/);
    await ss.close();
    await new Promise((r) => setTimeout(r, 1500));
    const none = await mine.call("send_message", { contact_ids: [sara.code, dan.code], user_words: "Sara and Dan", text: "standup in 20" });
    expect(none.data.sent_to).toBe(0);
    expect(String(none.data.say).split("\n")[0]).toBe("✗ Not sent: sara/sara-app and dan/dan-app are closed");
  }, 120_000);
});
