// A live timeline for each sent message: sent -> delivered -> queued -> started -> done -> replied,
// and the failures closed, lost, refused, expired. Receipts are end-to-end encrypted; they update
// the sender's timeline and never start a turn there. Only a reply or a failure does.
// The real helpers, a real local relay, and the real plugin hooks (as Claude Code runs them).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { barLine, barModel } from "../../../plugin/hooks/colors.mjs";
import { nextBarNotice, CLI, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { notePlace } from "../src/app.ts";
import type { OutgoingRecord } from "../src/store.ts";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];

async function person(label: string, display: string, session: string): Promise<{ p: Peer; home: string; code: string }> {
  const home = await newHome(label);
  homes.push(home);
  const code = initIdentity(home, relay.url, display);
  const p = await startPeer(home, session);
  peers.push(p);
  return { p, home, code };
}

async function connect(a: { p: Peer }, b: { p: Peer }, name: string): Promise<void> {
  const inv = await a.p.call("create_invite", { name });
  await b.p.call("accept_invite", { link: inv.data.link });
  await nextBarNotice(a.p.home);
}

/** A plugin hook, run as Claude Code runs it (this test process plays Claude Code). */
async function hook(home: string, event: string, input: Record<string, unknown> = {}): Promise<void> {
  const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), event], {
    env: { ...process.env, PEERLINK_HOME: home, CLAUDE_PID: String(process.pid) },
    stdio: ["pipe", "ignore", "ignore"],
  });
  child.stdin.end(JSON.stringify(input));
  await new Promise((r) => child.on("exit", r));
}

const channel = (msgId: string) => `<channel source="peerlink" kind="peer" from_name="Me" session="me-app" msg_id="${msgId}">x</channel>`;
const quiet = (ms = 800) => new Promise((r) => setTimeout(r, ms));

async function timeline(p: Peer, id: string): Promise<Array<{ state: string; at: string }>> {
  return (await p.call("message_status", { message_id: id })).data.messages[0].timeline;
}

/** Wait until the timeline of `id` has `state`. */
async function until(p: Peer, id: string, state: string, ms = 8000): Promise<Array<{ state: string; at: string }>> {
  const end = Date.now() + ms;
  for (;;) {
    const tl = await timeline(p, id);
    if (tl.some((e) => e.state === state)) return tl;
    if (Date.now() > end) throw new Error(`no "${state}" in ${JSON.stringify(tl)}`);
    await quiet(50);
  }
}

const states = (tl: Array<{ state: string }>) => tl.map((e) => e.state);
const inOrder = (tl: Array<{ at: string }>) => tl.every((e, i) => i === 0 || Date.parse(e.at) >= Date.parse(tl[i - 1]!.at));

beforeAll(async () => {
  relay = await startRelay();
});

afterAll(async () => {
  for (const p of peers) await p.close();
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("message timeline", () => {
  it("happy path: sent -> delivered -> started -> done -> replied, each with a time, in order", async () => {
    const me = await person("me1", "Me", "me-app");
    const bob = await person("bob1", "Bob", "bob-api");
    await connect(me, bob, "Bob");
    const s = await me.p.send("Bob", "please run the tests");
    expect(s.data.status).toBe("delivered");
    expect(s.data.msg_id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    const e = await bob.p.waitEvent((x) => x.content === "please run the tests");
    await until(me.p, s.data.msg_id, "delivered");
    await hook(bob.home, "UserPromptSubmit", { prompt: channel(e.meta.msg_id!) });
    await until(me.p, s.data.msg_id, "started");
    await hook(bob.home, "Stop");
    await until(me.p, s.data.msg_id, "done");
    expect((await bob.p.reply(e.meta.msg_id, "tests pass")).data.status).toBe("delivered");
    await me.p.waitEvent((x) => x.content === "tests pass");
    const tl = await until(me.p, s.data.msg_id, "replied");
    expect(states(tl)).toEqual(["sent", "delivered", "started", "done", "replied"]);
    expect(inOrder(tl)).toBe(true);
    // The status line shows the last message and its state, from this machine only.
    // (No folder of this test has that session, so the script itself says "off" here; the words come from the real records.)
    const line = execFileSync(process.execPath, [CLI, "status-line"], { env: { ...process.env, PEERLINK_HOME: me.home, CLAUDE_CONFIG_DIR: path.join(me.home, "no-claude"), NO_COLOR: "1" }, encoding: "utf8", input: "" });
    expect(line).toBe("peer>– off<link\n");
    const records = (name: string) => JSON.parse(readFileSync(path.join(me.home, name), "utf8"));
    const sent = records("state.json").outgoing.at(-1);
    expect(barLine(barModel({ ep: { id: sent.from, shares: [] }, contacts: records("contacts.json").contacts, state: records("state.json"), live: { state: "online" } }))).toBe("peer>● not shared · Bob answered<link");
  });

  it("busy receiver: delivered, then queued while its session is in another turn, then started when that turn takes it", async () => {
    const me = await person("me2", "Me", "me-app");
    const bob = await person("bob2", "Bob", "bob-api");
    await connect(me, bob, "Bob");
    await hook(bob.home, "UserPromptSubmit", { prompt: "the user's own long task" });
    const s = await me.p.send("Bob", "when you have a minute");
    await until(me.p, s.data.msg_id, "queued");
    expect((await me.p.call("message_status", { message_id: s.data.msg_id })).data.messages[0].state).toBe("queued");
    // No text from outside joins the person's own running turn (DESIGN-access-kinds 20.3): it comes when that turn ends,
    // and then starts a turn of its own.
    expect(bob.p.events.some((x) => x.content === "when you have a minute")).toBe(false);
    await hook(bob.home, "Stop");
    const e = await bob.p.waitEvent((x) => x.content === "when you have a minute");
    await hook(bob.home, "UserPromptSubmit", { prompt: channel(e.meta.msg_id!) });
    await until(me.p, s.data.msg_id, "started");
    await hook(bob.home, "Stop");
    const tl = await until(me.p, s.data.msg_id, "done");
    expect(states(tl)).toEqual(["sent", "delivered", "queued", "started", "done"]);
    expect(inOrder(tl)).toBe(true);
  });

  it("the receiver closes its session after 'started': the sender sees 'closed', and that failure starts a turn", async () => {
    const me = await person("me3", "Me", "me-app");
    const bob = await person("bob3", "Bob", "bob-api");
    await connect(me, bob, "Bob");
    const s = await me.p.send("Bob", "a long job");
    const e = await bob.p.waitEvent((x) => x.content === "a long job");
    await hook(bob.home, "UserPromptSubmit", { prompt: channel(e.meta.msg_id!) });
    await until(me.p, s.data.msg_id, "started");
    await hook(bob.home, "SessionEnd", { reason: "prompt_input_exit" });
    // (The goodbye of Bob's helper comes when its process ends: on a busy computer later than on a calm one.)
    const n = await me.p.waitEvent((x) => x.meta.event === "peer_closed", 30_000);
    expect(n.content).toBe("Your message to Bob was not finished: Bob closed session bob-api. If no answer comes, send it again.");
    const tl = await until(me.p, s.data.msg_id, "closed");
    expect(states(tl)).toEqual(["sent", "delivered", "started", "closed"]);
    expect(inOrder(tl)).toBe(true);
  });

  it("Esc stops the turn, and no Stop hook comes: the agent's own record tells it, in the bar and for the sender", async () => {
    const me = await person("me-esc", "Me", "me-app");
    const bob = await person("bob-esc", "Bob", "bob-api");
    await connect(me, bob, "Bob");
    const bar = async (): Promise<string[]> =>
      Promise.all((await fs.readdir(path.join(bob.home, "run"))).filter((f) => f.startsWith("state-")).map(async (f) => String(JSON.parse(await fs.readFile(path.join(bob.home, "run", f), "utf8")).state)));
    const becomes = async (want: string): Promise<void> => {
      for (let i = 0; i < 60 && !(await bar()).includes(want); i++) await quiet(50);
      expect(await bar()).toEqual([want]);
    };
    const claude = (at: number) => ({ type: "user", timestamp: new Date(at).toISOString(), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
    const codex = (at: number) => ({ timestamp: new Date(at).toISOString(), type: "event_msg", payload: { type: "turn_aborted", reason: "interrupted" } });
    for (const stop of [claude, codex]) {
      const record = path.join(bob.home, `${stop.name}.jsonl`);
      // The stop of the turn before is still the last line when the next turn starts: it does not end this one.
      await fs.writeFile(record, `${JSON.stringify(stop(Date.now() - 1000))}\n`);
      const s = await me.p.send("Bob", `question for ${stop.name}`);
      const e = await bob.p.waitEvent((x) => x.content === `question for ${stop.name}`);
      await hook(bob.home, "UserPromptSubmit", { prompt: channel(e.meta.msg_id!), transcript_path: record });
      await becomes("working");
      await quiet(500);
      expect(await bar()).toEqual(["working"]);
      await fs.appendFile(record, `${JSON.stringify(stop(Date.now()))}\n`);
      await becomes("online");
      await until(me.p, s.data.msg_id, "done");
    }
  });

  it("a message that was done stays quiet when the receiver closes later", async () => {
    const me = await person("me4", "Me", "me-app");
    const bob = await person("bob4", "Bob", "bob-api");
    await connect(me, bob, "Bob");
    const s = await me.p.send("Bob", "quick one");
    const e = await bob.p.waitEvent((x) => x.content === "quick one");
    await hook(bob.home, "UserPromptSubmit", { prompt: channel(e.meta.msg_id!) });
    await quiet(300); // (a shorter turn sends no "started")
    await hook(bob.home, "Stop");
    await until(me.p, s.data.msg_id, "done");
    await hook(bob.home, "SessionEnd", { reason: "prompt_input_exit" });
    await quiet(1500);
    expect(me.p.events.filter((x) => x.meta.kind === "system")).toHaveLength(0);
    // (A short turn sends no "started": each receipt is a request to the server.)
    expect(states(await timeline(me.p, s.data.msg_id)).filter((x) => x !== "started")).toEqual(["sent", "delivered", "done"]);
  });

  it("invisible receiver: the sender sees only 'delivered' (no queued, started, done, and no closed)", async () => {
    const me = await person("me5", "Me", "me-app");
    const bob = await person("bob5", "Bob", "bob-api");
    await connect(me, bob, "Bob");
    // Turned on in another of Bob's sessions: it counts here at once.
    const other = await startPeer(bob.home, "bob-web");
    expect((await other.call("set_status_sharing", { mode: "invisible" })).data.share_status).toBe("invisible");
    await other.close();
    await hook(bob.home, "UserPromptSubmit", { prompt: "busy with my own work" });
    const s = await me.p.send("Bob", "are you there?");
    await until(me.p, s.data.msg_id, "delivered");
    await hook(bob.home, "Stop"); // (the message waits for the end of Bob's own turn)
    const e = await bob.p.waitEvent((x) => x.content === "are you there?");
    await hook(bob.home, "UserPromptSubmit", { prompt: channel(e.meta.msg_id!) });
    await hook(bob.home, "Notification", { notification_type: "permission_prompt" });
    await hook(bob.home, "Stop");
    await until(me.p, s.data.msg_id, "delivered");
    await hook(bob.home, "SessionEnd", { reason: "prompt_input_exit" });
    await quiet(1500);
    expect(states(await timeline(me.p, s.data.msg_id))).toEqual(["sent", "delivered"]);
    expect(me.p.events.filter((x) => x.meta.kind === "system")).toHaveLength(0);
  });

  it("receipts never start a turn on the sender's side; only a reply and a failure do", async () => {
    const me = await person("me6", "Me", "me-app");
    const bob = await person("bob6", "Bob", "bob-api");
    await connect(me, bob, "Bob");
    me.p.events.length = 0;
    await hook(bob.home, "UserPromptSubmit", { prompt: "the user's own task" });
    const s = await me.p.send("Bob", "first");
    await until(me.p, s.data.msg_id, "queued");
    await hook(bob.home, "Stop"); // (the message waits for the end of Bob's own turn)
    const e = await bob.p.waitEvent((x) => x.content === "first");
    await hook(bob.home, "UserPromptSubmit", { prompt: channel(e.meta.msg_id!) });
    await quiet(300);
    await hook(bob.home, "Notification", { notification_type: "permission_prompt" });
    await hook(bob.home, "Stop");
    const tl = await until(me.p, s.data.msg_id, "done");
    expect(states(tl).filter((x) => x !== "started")).toEqual(["sent", "delivered", "queued", "waiting_approval", "done"]);
    await quiet();
    expect(me.p.events).toHaveLength(0); // five receipts, no turn
    await bob.p.reply(e.meta.msg_id, "answer");
    await me.p.waitEvent((x) => x.content === "answer");
    expect(me.p.events).toHaveLength(0);
    // A failure: a second message is open when Bob's session closes.
    const s2 = await me.p.send("Bob", "second");
    await bob.p.waitEvent((x) => x.content === "second");
    await hook(bob.home, "SessionEnd", { reason: "prompt_input_exit" });
    // (Bob's agent did not read it: nothing of it is kept on Bob's computer, and the sender hears it, one time.)
    // (The goodbye of Bob's helper comes when its process ends: on a busy computer later than on a calm one.)
    const n = await me.p.waitEvent((x) => x.meta.event === "peer_closed", 30_000);
    expect(n.content).toMatch(/^Your message to Bob was not read: Bob closed session \S+\. Send it again when it is open\.$/);
    await quiet();
    expect(me.p.events).toHaveLength(0);
    // Bob's reply (to the one sender of the strong row of his turn) went at once, with no turn of a yes after it (T3,
    // 9429a8e8), so no turn ran there: the second message was not queued first.
    // Receipts can arrive a moment apart (a busy CI machine): wait up to 5 s for all three.
    let st2 = states(await timeline(me.p, s2.data.msg_id));
    for (let i = 0; i < 25 && st2.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 200));
      st2 = states(await timeline(me.p, s2.data.msg_id));
    }
    expect(st2).toEqual(["sent", "delivered", "refused"]);
    expect((await timeline(me.p, s2.data.msg_id)).at(-1)).toMatchObject({ state: "refused", note: "not read: the session was closed before it read your message" });
  });

  it("a list send: each person has their own timeline", async () => {
    const me = await person("me7", "Me", "me-app");
    const sara = await person("sara7", "Sara", "sara-app");
    const dan = await person("dan7", "Dan", "dan-app");
    await connect(me, sara, "Sara");
    await connect(me, dan, "Dan");
    const sent = await me.p.call("send_message", { contact_ids: [sara.code, dan.code], user_words: "Sara and Dan", text: "standup in 5" });
    expect(sent.data.sent_to).toBe(2);
    const atSara = await sara.p.waitEvent((x) => x.content === "standup in 5");
    await dan.p.waitEvent((x) => x.content === "standup in 5");
    await hook(sara.home, "UserPromptSubmit", { prompt: channel(atSara.meta.msg_id!) });
    const [toSara, toDan] = [sent.data.results.find((x: { to: string }) => x.to.startsWith("Sara")), sent.data.results.find((x: { to: string }) => x.to.startsWith("Dan"))];
    await until(me.p, toSara.msg_id, "started");
    await until(me.p, toDan.msg_id, "delivered");
    expect(states(await timeline(me.p, toSara.msg_id))).toEqual(["sent", "delivered", "started"]);
    expect(states(await timeline(me.p, toDan.msg_id))).toEqual(["sent", "delivered"]);
    const byContact = (await me.p.call("message_status", { contact: "Dan" })).data.messages;
    expect(byContact.map((m: { message_id: string }) => m.message_id)).toEqual([toDan.msg_id]);
  });
});

describe("receipts: the place in the queue", () => {
  const rec = (): OutgoingRecord => ({
    id: "01AAAAAAAAAAAAAAAAAAAAAAAA",
    to: "pl-AAAA-AAAA",
    name: "Sara",
    relay: "http://127.0.0.1:1",
    session: null,
    sent_at: 1000,
    timeline: [
      { state: "sent", at: 1000 },
      { state: "delivered", at: 1100 },
      { state: "queued", at: 1200 },
    ],
  });

  it("kept on the newest timeline item when it is the receipt's state; old numbers are dropped", () => {
    const o = rec();
    notePlace(o, "queued", { pos: 2, eta_s: 299.6 });
    expect(o.timeline!.at(-1)).toEqual({ state: "queued", at: 1200, pos: 2, eta_s: 300 });
    // A newer receipt with only the place: the old wait is no longer known.
    notePlace(o, "queued", { pos: 1 });
    expect(o.timeline!.at(-1)).toEqual({ state: "queued", at: 1200, pos: 1 });
    // Not numbers, or out of range: nothing changes.
    notePlace(o, "queued", { pos: -1, eta_s: "soon" });
    notePlace(o, "queued", { pos: 1.5, eta_s: 9e9 });
    expect(o.timeline!.at(-1)).toEqual({ state: "queued", at: 1200, pos: 1 });
    // A later state is known already: a late "queued" receipt's numbers are old news.
    o.timeline!.push({ state: "started", at: 1300 });
    notePlace(o, "queued", { pos: 5, eta_s: 60 });
    expect(o.timeline!.at(-1)).toEqual({ state: "started", at: 1300 });
    expect(o.timeline![2]).toEqual({ state: "queued", at: 1200, pos: 1 });
  });
});
