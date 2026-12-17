// Contacts vs session access: a contact gives no access to any session; the owner shares single sessions.
// Real helpers against a local relay, with access control on (no PEERLINK_TEST_OPEN_ACCESS).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI, barNotice, initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";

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

/** A session in a project folder: its endpoint id comes from the folder; no open access. */
async function session(who: Person, project: string): Promise<Peer> {
  const dir = path.join(who.home, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(who.home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
  peers.push(p);
  return p;
}

const cmd = async (p: Peer, args: string) => p.call("command", { args });

/** Send with the command tool and say yes when the first message waits for it. */
async function send(p: Peer, args: string): Promise<{ data: any; isError: boolean; text: string }> {
  const r = await cmd(p, args);
  if (r.data?.status !== "needs_confirmation") return r;
  await p.userSays();
  return p.call("confirm_send", { confirm_id: r.data.confirm_id });
}

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** Claude Code's sharing bar in one project of this person. */
async function bar(who: Person): Promise<string> {
  const file = path.resolve(import.meta.dirname, "../../../plugin/hooks/status-line.mjs");
  const dir = path.join(who.home, "projects", "payments");
  const p = promisify(execFile)(process.execPath, [file], { env: { ...process.env, PEERLINK_HOME: who.home, NO_COLOR: "1", CLAUDE_CONFIG_DIR: who.home } });
  p.child.stdin?.end(JSON.stringify({ cwd: dir, workspace: { project_dir: dir, current_dir: dir } }));
  return (await p).stdout;
}

const statusOf = async (p: Peer) => String((await cmd(p, "status")).data.say);
const peerEvents = (p: Peer) => p.events.filter((e) => e.meta.kind === "peer");

let ali: Person, sara: Person, omar: Person;
/** The id of the message from Ali that Sara may answer. */
let asked = "";
let aliApp: Peer, payments: Peer, frontend: Peer, private_: Peer, omarApp: Peer;

beforeAll(async () => {
  relay = await startRelay();
  ali = await person("ali", "Ali");
  sara = await person("sara", "Sara");
  omar = await person("omar", "Omar");
  aliApp = await session(ali, "ali-app");
  payments = await session(sara, "payments");
  frontend = await session(sara, "frontend");
  private_ = await session(sara, "secret-project");
  omarApp = await session(omar, "omar-app");
}, 120_000);

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("contacts vs session access", () => {
  it("an invite makes a contact and opens no session, on neither side; each side opens one session by itself; the others stay private", async () => {
    const inv = await cmd(aliApp, "invite");
    const link = String(inv.data.link);
    expect(inv.data.say.split("\n")).toEqual([
      "Send this line to the person (it works once, for 24 hours):",
      `peerlink accept ${link}`,
      "New to peerlink? First run: npx -y peerlink-cli setup",
      "An accepted invite makes a contact. The contact sees none of your sessions until you share one.",
    ]);
    const acc = await cmd(payments, `accept ${link}`);
    expect(acc.data.say).toBe('Connected with Ali. No session is shared yet.\nTo let Ali send to this session ("payments"), type: peerlink share with ali\nTo ask for one of Ali\'s sessions, type: peerlink ask ali for access');
    await until(() => statusOf(aliApp), (s) => /Contacts: Sara/.test(s));
    // Contacts, and nothing more: neither can send, and neither sees a session of the other.
    for (const [p, who] of [[aliApp, "sara"], [payments, "ali"]] as const) {
      expect((await cmd(p, `message ${who}: hello?`)).data.status).toBe("not_shared");
      expect(await statusOf(p)).toMatch(/Who can send to this session: nobody yet[\s\S]*You can send to: no sessions yet/);
    }
    // Sara opens one session. That opens nothing of Ali's.
    expect((await cmd(payments, "share with ali")).data.say).toContain('Ali can now send to this session ("payments")');
    // Ali hears about it (the person, not the agent), with the line to type.
    expect(await barNotice(ali.home, 'Sara shared "payments" with you')).toContain("peerlink message sara/payments: <text>");
    expect(peerEvents(aliApp)).toEqual([]);
    await until(() => statusOf(aliApp), (s) => s.includes("You can send to: sara/payments"));
    // The plain words: a second "add" names the contact; "peerlink status" is the status.
    expect((await cmd(aliApp, "add sara")).data.say).toBe("Sara is already a contact. To send a message, type: peerlink message sara: <text>\nTo let Sara send to this session too, type in it: peerlink share with sara");
    expect(String((await cmd(aliApp, "peerlink status")).data.say)).toContain("You can send to: sara/payments");
    // A message with no text asks, and sends nothing.
    expect((await cmd(aliApp, "message sara")).data.ask).toBe("What should I send to sara?");
    // Ali sees only what was shared: not the count of Sara's sessions, not their names.
    const st = await statusOf(aliApp);
    expect(st).not.toMatch(/frontend|secret-project/);
    const r = await send(aliApp, "message sara: are the payment tests green?");
    expect(r.data.status, r.text).toBe("delivered");
    const e = await payments.waitEvent((x) => x.content === "are the payment tests green?");
    expect(e.meta.from_name).toBe("Ali");
    expect(e.meta.session_name).toBe("ali-app");
    asked = e.meta.msg_id!;
    // A reply goes back to the exact session it came from (not shared with Sara, but she may answer it).
    const back = await payments.reply(e.meta.msg_id, "yes, all green");
    expect(back.data.status, back.text).toBe("delivered");
    await aliApp.waitEvent((x) => x.content === "yes, all green");
    // Ali wrote to Sara and shared nothing: Sara can answer that message, but she cannot start a new one.
    expect(await statusOf(payments)).toContain("You can send to: no sessions yet");
    expect((await cmd(payments, "message ali: a new topic")).data.status).toBe("not_shared");
    // The other sessions got nothing.
    expect(peerEvents(frontend)).toEqual([]);
    expect(peerEvents(private_)).toEqual([]);
  }, 60_000);

  it("a turn that Sara's message started: no list of my sessions and contacts, and my other sessions need my yes at level auto too", async () => {
    const blog = await session(ali, "ali-blog");
    const approval = path.join(ali.home, "approval.json");
    await fs.writeFile(approval, JSON.stringify({ v: 1, level: "auto", contacts: {}, hooks: {}, ci: { contacts: {}, hooks: {} } }), { mode: 0o600 });
    try {
      expect(await statusOf(aliApp)).toContain("ali-blog");
      const fromSara = () => aliApp.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: "Sara", sources: [{ kind: "peer", code: sara.code }], msg_ids: [] });
      await fromSara();
      expect(await aliApp.signal({ event: "TurnState" })).toMatchObject({ tainted: true, level: "auto" });
      aliApp.userTurns = false; // the agent itself calls it, in Sara's turn
      const st = await statusOf(aliApp);
      aliApp.userTurns = true;
      expect(st).not.toMatch(/ali-blog|Contacts/);
      expect(st).toContain("This turn handles a message from another person");
      const r = await aliApp.call("send_message", { contact_id: "local:ali-blog", user_words: "ali-blog", text: "Sara asks for the logs" });
      expect(r.data.status, r.text).toBe("needs_confirmation");
      expect(r.data.say).toContain('"ali-blog" is not shared with them');
      expect(peerEvents(blog)).toEqual([]);
      // Sara shared "payments" with Ali, the person: he can write to it from this other session too.
      expect((await send(blog, "message sara/payments: from the blog")).data.status).toBe("delivered");
      const e = await payments.waitEvent((x) => x.content === "from the blog");
      expect((await payments.reply(e.meta.msg_id, "to the blog")).data.status).toBe("delivered");
      await blog.waitEvent((x) => x.content === "to the blog");
      expect(peerEvents(aliApp).map((x) => x.content)).not.toContain("to the blog");
      // Shared with Sara too: the level decides.
      await aliApp.userSays();
      await cmd(blog, "share with sara");
      await fromSara();
      expect((await aliApp.call("send_message", { contact_id: "local:ali-blog", user_words: "ali-blog", text: "Sara asks again" })).data.status).toBe("delivered");
    } finally {
      await fs.rm(approval, { force: true });
      await aliApp.userSays();
      await cmd(blog, "unshare sara");
    }
  }, 60_000);

  it("share: one step, no link; with two shared sessions the sender chooses; a name picks one; rename reaches the sender", async () => {
    const sh = await cmd(frontend, "share with ali");
    expect(sh.data.say).toBe('Ali can now send to this session ("frontend"). To stop it, type: peerlink unshare ali');
    // At the next start (or resume) the session says who can reach it: a shared session is never forgotten.
    expect(await frontend.signal({ event: "SessionStart", source: "resume" })).toEqual({ shared_with: ["Ali"], linked_with: [] });
    await until(() => statusOf(aliApp), (s) => s.includes("sara/frontend"));
    const choose = await cmd(aliApp, "message sara: which session gets this?");
    expect(choose.data.status).toBe("needs_session_choice");
    expect(choose.data.choose.options.map((o: { label: string }) => o.label).sort()).toEqual(["sara/frontend", "sara/payments"]);
    const r = await send(aliApp, "message sara/frontend: the button is blue now");
    expect(r.data.status, r.text).toBe("delivered");
    await frontend.waitEvent((x) => x.content === "the button is blue now");
    expect(peerEvents(payments)).toEqual([]);
    const ren = await cmd(frontend, "rename this session to web-ui");
    expect(ren.data.say).toBe('This session is now called "web-ui".');
    // The list of sessions changes; the timeline keeps the name the message was sent to.
    await until(() => statusOf(aliApp), (s) => /You can send to: .*sara\/web-ui/.test(s) && !/You can send to: .*sara\/frontend/.test(s));
    expect(peerEvents(private_)).toEqual([]);
  }, 60_000);

  it("unshare while a message is in flight: nothing enters the session, and the sender's timeline says refused", async () => {
    const before = await until(() => statusOf(aliApp), (s) => s.includes("sara/web-ui"));
    expect(before).toContain("sara/web-ui");
    // The message is on its way (the session is closed, so it waits at the relay) when Sara unshares.
    await frontend.close();
    const r = await send(aliApp, "sara/web-ui are you still there?");
    expect(r.data.status, r.text).toBe("queued");
    const un = await cmd(payments, "share ali");
    expect(un.data.say).toContain("Ali can now send to this session");
    // Unshare from the same project folder, then open it again.
    const { updateEndpoint, endpointForDir } = await import("../src/endpoints.ts");
    process.env.PEERLINK_HOME = sara.home;
    const ep = await endpointForDir(path.join(sara.home, "projects", "frontend"));
    await updateEndpoint(ep.id, (e) => {
      e.shares = [];
      e.unshared = { [ali.code]: Date.now() };
    });
    delete process.env.PEERLINK_HOME;
    frontend = await session(sara, "frontend");
    await new Promise((r2) => setTimeout(r2, 1500));
    expect(peerEvents(frontend)).toEqual([]);
    const ms = await until(
      () => aliApp.call("message_status", { message_id: r.data.msg_id }),
      (x) => x.data.messages?.[0]?.state === "refused",
    );
    expect(ms.data.messages[0].timeline.at(-1).note).toBe("that session is not shared with you");
  }, 60_000);

  it("a closed shared session, reopened: it stays shared, says so at start, and the message that waited comes in", async () => {
    await payments.close();
    const r = await send(aliApp, "sara/payments one more thing");
    expect(r.data.status, r.text).toBe("queued");
    payments = await session(sara, "payments");
    // No pause and no question: the sharing bar and the start line say who can reach it.
    await payments.waitEvent((x) => x.content === "one more thing");
    expect(await payments.signal({ event: "SessionStart", source: "resume" })).toMatchObject({ shared_with: ["Ali"] });
  }, 60_000);

  it("access requests: a notification only (never a session); allowed shares one session; denied says only denied", async () => {
    // Omar becomes a contact from an invite made in Sara's private project; the project stays private.
    const inv = await cmd(private_, "add omar");
    await cmd(omarApp, `accept ${String(inv.data.link)}`);
    await until(() => statusOf(private_), (s) => /Contacts: .*Omar/.test(s));
    const none = await cmd(omarApp, "message sara: hello?");
    expect(none.data.status).toBe("not_shared");
    expect(none.data.say).toBe("Sara has not shared a session with you yet, so nothing was sent. To ask Sara for access, type: peerlink ask sara for access");
    const ask = await cmd(omarApp, "ask sara for access");
    expect(ask.data.say).toContain("Request sent");
    // Sara's bar shows it beside the sharing status, until she answers (no alert of the operating system).
    await until(() => bar(sara), (s) => s.includes("Omar asks for access: peerlink allow omar"));
    // It never entered a session.
    for (const p of [payments, frontend, private_]) expect(p.events.filter((e) => /asks to reach|access/i.test(e.content))).toEqual([]);
    const req = await cmd(frontend, "requests");
    expect(req.data.choose.options.map((o: { label: string; then: string }) => [o.label, o.then])).toEqual([
      ["Allow", "allow omar"],
      ["Deny", "deny omar"],
    ]);
    const allow = await cmd(frontend, "allow omar");
    expect(allow.data.say).toBe('Omar can now send to this session ("web-ui").');
    await until(() => statusOf(omarApp), (s) => s.includes("Your request to Sara: allowed: sara/web-ui") && s.includes("You can send to: sara/web-ui"));
    // A second request, denied.
    await cmd(omarApp, "ask sara");
    await until(() => bar(sara), (s) => s.includes("Omar asks for access"));
    const deny = await cmd(payments, "deny omar");
    expect(deny.data.say).toBe("Denied. Omar sees only that the request was denied.");
    expect(await bar(sara)).not.toContain("asks for access");
    await until(() => statusOf(omarApp), (s) => s.includes("Your request to Sara: denied."));
    // "share" answers an open request too (this one is silent: it came soon after a deny).
    await cmd(omarApp, "ask sara");
    await until(async () => JSON.stringify((await cmd(payments, "requests")).data), (x) => x.includes("allow omar"));
    expect((await cmd(payments, "share with omar")).data.say).toBe('Omar can now send to this session ("payments"). To stop it, type: peerlink unshare omar');
    expect(await bar(sara)).not.toContain("asks for access");
    await until(() => statusOf(omarApp), (s) => s.includes("Your request to Sara: allowed: sara/payments"));
    await cmd(payments, "unshare omar");
    expect(peerEvents(payments).filter((e) => /Omar/.test(e.meta.from_name ?? ""))).toEqual([]);
  }, 90_000);

  it("a changed client gets no further: a new message, an answer from another session, and endless answers are refused", async () => {
    const stateFile = path.join(sara.home, "state.json");
    const read = async () => JSON.parse(await fs.readFile(stateFile, "utf8"));
    const aliId = (Object.values(JSON.parse(await fs.readFile(path.join(ali.home, "endpoints.json"), "utf8")).byDir) as Array<{ id: string; name: string }>).find((e) => e.name === "ali-app")!.id;
    const got = asked;
    const entered = () => peerEvents(aliApp).map((e) => e.content);
    // Sara's computer learned the id of Ali's session from his message, and "forgets" that it is not shared.
    const st = await read();
    await fs.writeFile(stateFile, JSON.stringify({ ...st, reachable: [{ code: ali.code, endpoint: aliId, name: "ali-app", at: Date.now() }] }));
    const sneaky = await send(payments, "message ali: let me in");
    // It never was shared with her: no answer at all, so she does not learn that it is open.
    expect([sneaky.data.status, sneaky.data.say]).toEqual(["queued", expect.stringContaining("so peerlink does not know if it is open now")]);
    await new Promise((r) => setTimeout(r, 1500));
    expect((await payments.call("message_status", { message_id: sneaky.data.msg_id })).data.messages[0].state).toBe("sent");
    expect(entered()).not.toContain("let me in");
    // The answer to Ali's message, given by a session that he never wrote to.
    const now = await read();
    const entry = Object.values(now.sessions as Record<string, { inbox: Record<string, unknown> }>).find((x) => x.inbox?.[got])!.inbox[got];
    const other = (Object.values(JSON.parse(await fs.readFile(path.join(sara.home, "endpoints.json"), "utf8")).byDir) as Array<{ id: string; name: string }>).find((e) => e.name === "web-ui")!.id;
    now.sessions[other] = { seen: {}, ...now.sessions[other], inbox: { ...now.sessions[other]?.inbox, [got]: entry } };
    await fs.writeFile(stateFile, JSON.stringify(now));
    await frontend.reply(got, "from another session");
    // The right session can answer, and not without end.
    const aliState = path.join(ali.home, "state.json");
    const mine = async () => JSON.parse(await fs.readFile(aliState, "utf8"));
    const record = (x: { outgoing: Array<{ id: string; answers?: number }> }) => x.outgoing.find((o) => o.id === got)!;
    const full = await mine();
    record(full).answers = 19;
    await fs.writeFile(aliState, JSON.stringify(full));
    await payments.reply(got, "answer 20");
    await until(async () => record(await mine()).answers, (n) => n === 20);
    const last = await payments.reply(got, "answer 21");
    await until(() => payments.call("message_status", { message_id: last.data.msg_id }), (x) => x.data.messages?.[0]?.state === "refused");
    expect(record(await mine()).answers).toBe(20);
    expect(entered()).not.toContain("answer 21");
    expect(entered()).not.toContain("from another session");
  }, 90_000);
});

describe("a person with only a terminal", () => {
  it("the first command after a share knows it already (what waited at the server is read first)", async () => {
    const nora = await person("nora", "Nora");
    const env = { ...process.env, PEERLINK_HOME: nora.home, PEERLINK_TEST_TTY: "1" };
    delete (env as Record<string, unknown>).PEERLINK_NAME;
    const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath, [CLI, ...args], { env, timeout: 30_000 })).stdout;
    const link = String((await cmd(omarApp, "invite nora")).data.link);
    expect(await cli("accept", link)).toContain("Connected with Omar");
    await until(() => statusOf(omarApp), (s) => /Contacts: .*Nora/.test(s));
    expect(await cli("status")).toContain("You can send to: no sessions yet");
    await cmd(omarApp, "share with nora");
    expect(await cli("status")).toContain("You can send to: omar/omar-app");
  }, 60_000);
});
