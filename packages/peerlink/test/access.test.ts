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

/** A session in a project folder, no open access. `again`: the same conversation, opened again. */
async function session(who: Person, project: string, again?: Peer): Promise<Peer> {
  const dir = path.join(who.home, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(who.home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, ...(again ? { CLAUDE_CODE_SESSION_ID: again.conv } : {}) });
  peers.push(p);
  return p;
}

const cmd = async (p: Peer, args: string) => p.call("command", { args });

/** Send with the command tool; say yes when it waits. */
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
  p.child.stdin?.end(JSON.stringify({ session_id: payments.conv, cwd: dir, workspace: { project_dir: dir, current_dir: dir } }));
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
    expect(inv.data.say).toBe(`Send this line to one person\n\n  peer accept ${link}\n\n  It works one time, for 24 hours, and shares no session.\n  New to peerlink? The link shows the first steps.`);
    const acc = await cmd(payments, `accept ${link}`);
    expect(acc.data.say).toBe("✓ Connected with Ali\n\n  No session is shared yet. Each of you shares their own.\n  To let Ali write to this one: peerlink share ali");
    await until(() => statusOf(aliApp), (s) => /Contacts: +Sara/.test(s));
    // Contacts, and nothing more: neither can send, and neither sees a session of the other.
    for (const [p, who] of [[aliApp, "sara"], [payments, "ali"]] as const) {
      expect((await cmd(p, `message ${who}: hello?`)).data.status).toBe("not_shared");
      const st = await statusOf(p);
      expect(st).toContain("shared with nobody");
      expect(st).not.toContain("You can write to");
    }
    // Sara opens one session. That opens nothing of Ali's.
    expect((await cmd(payments, "share with ali always allow")).data.say).toContain("✓ Ali is always allowed in this session");
    // Ali hears about it (the person, not the agent), with the line to type.
    expect(await barNotice(ali.home, 'Sara shared "payments" with you')).toContain("peerlink message sara/payments: <text>");
    expect(peerEvents(aliApp)).toEqual([]);
    await until(() => statusOf(aliApp), (s) => /You can write to: +sara\/payments/.test(s));
    // The plain words: a second "add" names the contact; "peerlink status" is the status.
    expect((await cmd(aliApp, "add sara")).data.say).toBe("Sara is already a contact\n\n  To send a message: peerlink message sara: <text>\n  To let Sara send to this session too: peerlink share sara");
    expect(String((await cmd(aliApp, "peerlink status")).data.say)).toMatch(/You can write to: +sara\/payments/);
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
    expect(await statusOf(payments)).not.toContain("You can write to");
    expect((await cmd(payments, "message ali: a new topic")).data.status).toBe("not_shared");
    // The other sessions got nothing.
    expect(peerEvents(frontend)).toEqual([]);
    expect(peerEvents(private_)).toEqual([]);
  }, 60_000);

  it("a turn that Sara's message started: no list of my sessions and contacts, and my other sessions need my yes", async () => {
    const blog = await session(ali, "ali-blog");
    try {
      expect(await statusOf(aliApp)).toContain("ali-blog");
      const fromSara = () => aliApp.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: "Sara", sources: [{ kind: "peer", code: sara.code }], msg_ids: [] });
      await fromSara();
      expect(await aliApp.signal({ event: "TurnState" })).toMatchObject({ tainted: true });
      aliApp.userTurns = false; // the agent itself calls it, in Sara's turn
      const st = await statusOf(aliApp);
      aliApp.userTurns = true;
      expect(st).not.toMatch(/ali-blog|Contacts/);
      expect(st).toContain("Another person's message started this turn");
      const r = await aliApp.call("send_message", { contact_id: "local:ali-blog", user_words: "ali-blog", text: "Sara asks for the logs" });
      expect(r.data.status, r.text).toBe("needs_confirmation");
      expect(r.data.say).toContain("this turn handles a message from Sara");
      expect(peerEvents(blog)).toEqual([]);
      // Sara shared "payments" with Ali, the person: he can write to it from this other session too.
      expect((await send(blog, "message sara/payments: from the blog")).data.status).toBe("delivered");
      const e = await payments.waitEvent((x) => x.content === "from the blog");
      expect((await payments.reply(e.meta.msg_id, "to the blog")).data.status).toBe("delivered");
      await blog.waitEvent((x) => x.content === "to the blog");
      expect(peerEvents(aliApp).map((x) => x.content)).not.toContain("to the blog");
    } finally {
      await aliApp.userSays();
    }
  }, 60_000);

  it("share: one step, no link; with two shared sessions the sender chooses; a name picks one; rename reaches the sender", async () => {
    const sh = await cmd(frontend, "share with ali always allow");
    expect(sh.data.say).toBe("✓ Ali is always allowed in this session\n\n  Your agent does at once what comes from Ali. Commands too.\n  Its answers can hold what it saw in this conversation.\n  It holds until this session ends.\n  To stop it: peerlink unshare ali");
    // At the next start (or resume) the session says who can reach it: a shared session is never forgotten.
    expect(await frontend.signal({ event: "SessionStart", source: "resume" })).toEqual({ shared_with: ["Ali"], linked_with: [] });
    await until(() => statusOf(aliApp), (s) => s.includes("sara/frontend"));
    // (Item 7: peerlink finds the session by itself: here the one that this conversation wrote to before. The answer names it.)
    const found = await cmd(aliApp, "message sara: which session gets this?");
    expect(String(found.data.say), found.text).toMatch(/^✓ Sent to sara\/payments/);
    await payments.waitEvent((x) => x.content === "which session gets this?");
    payments.events.length = 0;
    const r = await send(aliApp, "message sara/frontend: the button is blue now");
    expect(r.data.status, r.text).toBe("delivered");
    await frontend.waitEvent((x) => x.content === "the button is blue now");
    expect(peerEvents(payments)).toEqual([]);
    const ren = await cmd(frontend, "rename this session to web-ui");
    expect(ren.data.say).toBe("✓ This session is now called web-ui");
    // The list of sessions changes; the timeline keeps the name the message was sent to.
    await until(() => statusOf(aliApp), (s) => /You can write to: .*sara\/web-ui/.test(s) && !/You can write to: .*sara\/frontend/.test(s));
    expect(peerEvents(private_)).toEqual([]);
  }, 60_000);

  it("a message for a closed session is refused at once; an unshare while it is closed: nothing enters when it opens, and the sender's timeline says why", async () => {
    const before = await until(() => statusOf(aliApp), (s) => s.includes("sara/web-ui"));
    expect(before).toContain("sara/web-ui");
    // The session is closed: nothing is sent, and nothing waits at the relay. Then Sara unshares.
    await frontend.close();
    const r = await send(aliApp, "sara/web-ui are you still there?");
    expect(r.data.status, r.text).toBe("closed");
    expect(r.data.say).toBe("✗ Not sent: sara/web-ui is closed\n\n  Sara must open it first. Nothing was sent, and nothing waits anywhere.");
    const un = await cmd(payments, "share ali always allow");
    expect(un.data.say).toContain("✓ Ali is always allowed in this session");
    // Unshare from the same project folder, then open it again.
    const { updateEndpoint, endpointForDir } = await import("../src/endpoints.ts");
    process.env.PEERLINK_HOME = sara.home;
    const ep = await endpointForDir(path.join(sara.home, "projects", "frontend"));
    await updateEndpoint(ep.id, (e) => {
      e.shares = [];
      e.unshared = { [ali.code]: Date.now() };
    });
    delete process.env.PEERLINK_HOME;
    frontend = await session(sara, "frontend", frontend);
    await new Promise((r2) => setTimeout(r2, 1500));
    expect(peerEvents(frontend)).toEqual([]);
    const ms = await until(
      () => aliApp.call("message_status", { message_id: r.data.msg_id }),
      (x) => x.data.messages?.[0]?.state === "refused",
    );
    expect(ms.data.messages[0].timeline.at(-1).note).toBe("not sent: the session is closed");
    // And now that it is open and not shared: the answer of a session that is not shared.
    expect((await send(aliApp, "sara/web-ui and now?")).data.status).toBe("not_shared");
  }, 60_000);

  it("the same conversation, opened again: it stays shared and says so at start; a message that was refused while it was closed goes in now", async () => {
    await payments.close();
    const r = await send(aliApp, "sara/payments one more thing");
    expect(r.data.status, r.text).toBe("closed");
    payments = await session(sara, "payments", payments);
    // No pause and no question: the sharing bar and the start line say who can reach it. Nothing waited.
    await new Promise((r2) => setTimeout(r2, 1000));
    expect(peerEvents(payments).filter((x) => x.meta.kind === "peer")).toEqual([]);
    // Ali sends it again now that the session is open.
    // (The strong row ended with the session: the message asks first, and the person reads it.)
    await until(() => send(aliApp, "sara/payments one more thing"), (x) => x.data.status !== "closed" && x.data.status !== "not_reachable", 15_000);
    const waited = await payments.waitEvent((x) => x.meta.kind === "peer");
    expect(waited.meta.access).toBe("wait");
    expect(String(((await payments.signal({ event: "RunCommand", args: "inbox", prefixed: true })) as { say?: string }).say)).toContain("  │ one more thing\n");
    await payments.signal({ event: "RunCommand", args: "no", prefixed: true });
    expect(await payments.signal({ event: "SessionStart", source: "resume" })).toMatchObject({ shared_with: ["Ali"] });
    await cmd(payments, "share with ali always allow");
  }, 60_000);

  it("access requests: a notification only (never a session); allowed shares one session; denied says only denied", async () => {
    // Omar becomes a contact from an invite made in Sara's private project; the project stays private.
    const inv = await cmd(private_, "add omar");
    await cmd(omarApp, `accept ${String(inv.data.link)}`);
    await until(async () => String((await cmd(private_, "status all")).data.say), (s) => /Contacts: .*Omar/.test(s));
    const none = await cmd(omarApp, "message sara: hello?");
    expect(none.data.status).toBe("not_shared");
    expect(none.data.say).toBe("✗ Not sent\n\n  Sara shares no session with you yet.\n  To ask for one: peerlink ask sara for access");
    const ask = await cmd(omarApp, "ask sara for access");
    expect(ask.data.say).toContain("is asked for access");
    // Sara's bar shows it beside the sharing status, until she answers (no alert of the operating system).
    await until(() => bar(sara), (s) => s.includes(" · Omar asks<link"));
    // It never entered a session.
    for (const p of [payments, frontend, private_]) expect(p.events.filter((e) => /asks to reach|access/i.test(e.content))).toEqual([]);
    const req = await cmd(frontend, "requests");
    // (ux-rows SEL-009, SEL-018: a request is one list, and its rows are the answers: the rows of a share, No and Not now.)
    expect(req.data.choose.options.map((o: { label: string; then: string }) => [o.label, o.then])).toEqual([
      ["Ask first: you see each message and say yes or no.", "share omar ask first"],
      ["Always allow: may give work, done at once. Commands too.", "share omar always allow"],
      ["It's me: only for yourself. Runs as yours, no peerlink block.", "share omar it's me"],
      ["No: do not share", "deny omar"],
      ["Not now", "not now inbox"],
    ]);
    const allow = await cmd(frontend, "allow omar always allow");
    expect(allow.data.say).toBe("✓ Omar is always allowed in this session\n\n  Your agent does at once what comes from Omar. Commands too.\n  Its answers can hold what it saw in this conversation.\n  It holds until this session ends.\n  To stop it: peerlink unshare omar");
    await until(() => statusOf(omarApp), (s) => /You can write to: +sara\/web-ui/.test(s));
    // (The share comes through the server's list, the answer to the request from helper to helper: wait for both.)
    await until(async () => String((await cmd(omarApp, "status all")).data.say), (s) => /You asked: +Sara: allowed/.test(s));
    // A second request, denied.
    await cmd(omarApp, "ask sara");
    await until(() => bar(sara), (s) => s.includes("Omar asks"));
    const deny = await cmd(payments, "deny omar");
    expect(deny.data.say).toBe("✓ Omar gets no access\n\n  Only the no is told, nothing else.");
    expect(await bar(sara)).not.toContain("asks");
    await until(() => statusOf(omarApp), (s) => /You asked: +Sara: denied/.test(s));
    // "share" answers an open request too (this one is silent: it came soon after a deny).
    await cmd(omarApp, "ask sara");
    await until(async () => JSON.stringify((await cmd(payments, "requests")).data), (x) => x.includes("share omar ask first"));
    expect((await cmd(payments, "share with omar always allow")).data.say).toBe("✓ Omar is always allowed in this session\n\n  Your agent does at once what comes from Omar. Commands too.\n  Its answers can hold what it saw in this conversation.\n  It holds until this session ends.\n  To stop it: peerlink unshare omar");
    expect(await bar(sara)).not.toContain("asks");
    await until(() => statusOf(omarApp), (s) => /You can write to: .*sara\/payments/.test(s));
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
    // (Her helper's list of what is shared with her comes from the server (nothing stored, step 3b): a change of that list
    // that is still on its way replaces the hand-written entry. So first wait until the list is quiet, and write the entry
    // again if it was replaced before the send read it. Before, this test failed now and then for that reason.)
    let lastRev = "";
    for (let i = 0; i < 20; i++) {
      const now = JSON.stringify((await read()).shared_rev ?? null);
      if (now === lastRev) break;
      lastRev = now;
      await new Promise((r) => setTimeout(r, 750));
    }
    let sneaky: Awaited<ReturnType<typeof send>> = { data: {}, isError: false, text: "" };
    for (let i = 0; i < 3; i++) {
      const st = await read();
      await fs.writeFile(stateFile, JSON.stringify({ ...st, reachable: [{ code: ali.code, endpoint: aliId, name: "ali-app", at: Date.now() }] }));
      sneaky = await send(payments, "message ali: let me in");
      if (sneaky.data.status !== "not_shared") break;
    }
    // It never was shared with her: no answer at all, so she does not learn that it is open.
    expect([sneaky.data.status, sneaky.data.say]).toEqual(["queued", expect.stringContaining("so peerlink cannot see if it is open")]);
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
  it("the first command after a share knows it already (the server's list of what is shared with me is read first)", async () => {
    const nora = await person("nora", "Nora");
    const env = { ...process.env, PEERLINK_HOME: nora.home, PEERLINK_TEST_TTY: "1" };
    delete (env as Record<string, unknown>).PEERLINK_NAME;
    const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath, [CLI, ...args], { env, timeout: 30_000 })).stdout;
    const link = String((await cmd(omarApp, "invite nora")).data.link);
    expect(await cli("accept", link)).toContain("Connected with Omar");
    await until(async () => String((await cmd(omarApp, "status all")).data.say), (s) => /Contacts: .*Nora/.test(s));
    expect(await cli("status")).not.toContain("You can write to");
    await cmd(omarApp, "share with nora always allow");
    expect(await cli("status")).toMatch(/You can write to: +omar\/omar-app/);
    // An unshare while no helper of Nora is open: her next command knows it too. No notice had to wait for her.
    await cmd(omarApp, "unshare nora");
    expect(await cli("status")).not.toContain("You can write to");
  }, 60_000);
});

describe("one account on two computers (FIX-QUEUE B-B1)", () => {
  it("B-B1: the backup restored on a second computer, and a session there: the contact still sees, and reaches, the session of the first computer", async () => {
    const lina = await person("lina", "Lina");
    const kim = await person("kim", "Kim");
    const desk = await session(lina, "shop");
    const kimApp = await session(kim, "kim-app");
    const inv = await cmd(desk, "invite");
    expect((await cmd(kimApp, `accept ${String(inv.data.link)}`)).isError).toBe(false);
    await shareBoth(desk, "kim", kimApp, "lina");
    await until(() => statusOf(kimApp), (s) => /You can write to: +lina\/shop/.test(s));
    // The second computer: the same account from the backup, in another home folder (its own PEERLINK_HOME).
    const file = path.join(lina.home, "lina-backup.json");
    const env = (home: string) => ({ ...process.env, PEERLINK_HOME: home, PEERLINK_BACKUP_PASSPHRASE: "a passphrase for the test" });
    await promisify(execFile)(process.execPath, [CLI, "backup", file], { env: env(lina.home), timeout: 30_000 });
    const laptop: Person = { home: await newHome("lina2"), code: lina.code };
    homes.push(laptop.home);
    await promisify(execFile)(process.execPath, [CLI, "restore", file], { env: env(laptop.home), timeout: 30_000 });
    const lap = await session(laptop, "notes");
    // (The joined status names the contact in "You can write to": what Kim shares, from the server's list.)
    await until(() => statusOf(lap), (s) => /You can write to: +kim\/kim-app/.test(s), 15_000);
    // (The notices of the second computer's first login have arrived by now.)
    await new Promise((r) => setTimeout(r, 2_000));
    expect(await statusOf(kimApp)).toMatch(/You can write to: +lina\/shop/);
    // A message still reaches the session on the first computer.
    expect((await send(kimApp, "message lina/shop: still there?")).isError).toBe(false);
    await desk.waitEvent((e) => e.content === "still there?", 10_000);
  }, 90_000);
});
