// Two sessions of the same person (one peerlink account): an invite link made in one session and accepted
// in the other links them. After that, their messages, replies and receipts go on this computer (helper
// to helper, or a waiting file for a closed session), never through the relay: the relay is stopped in
// the middle of this file and everything still works.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { MAX_HOP } from "@peerlink/protocol";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { barNotice, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { addLooksLikeName } from "../src/session-app.ts";
import { checkLocalMessage } from "../src/app.ts";

let relay: LocalRelay;
let relayStopped = false;
let home: string;
let otherHome: string;
const peers: Peer[] = [];

async function session(h: string, project: string, agent = "claude-code", env: Record<string, string> = {}, opts: { waitOnline?: boolean } = {}): Promise<Peer> {
  const dir = path.join(h, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(h, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_AGENT: agent, ...env }, opts);
  peers.push(p);
  return p;
}

const cmd = async (p: Peer, args: string) => p.call("command", { args });

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** A fresh, idle turn: the user's own prompt ends any guard, then the turn ends. */
async function freshTurn(p: Peer): Promise<void> {
  await p.signal({ event: "Stop" });
  await p.userSays();
  await p.signal({ event: "Stop" });
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeAll(async () => {
  relay = await startRelay();
  home = await newHome("me");
  otherHome = await newHome("sara");
  initIdentity(home, relay.url, "Lotfy");
  initIdentity(otherHome, relay.url, "Sara");
}, 60_000);

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  if (!relayStopped) await relay?.dispose().catch(() => {});
  for (const h of [home, otherHome]) if (h) await fs.rm(h, { recursive: true, force: true });
});

describe("links between two sessions of one person", () => {
  it("a session that is not linked takes no message from my other sessions; my link used here gives a stranger nothing", async () => {
    const one = await session(home, "one");
    const two = await session(home, "two");
    const inv = await cmd(one, "invite helper");
    // The link in the session that made it: a clear refusal.
    const same = await cmd(one, `accept ${String(inv.data.link)}`);
    expect(same.isError).toBe(true);
    expect(same.text).toContain("This invite link was made in this same session, so nothing was done.");
    // After a local accept, someone else who gets the link becomes nobody's contact.
    expect((await cmd(two, `accept ${String(inv.data.link)}`)).isError).toBe(false);
    const sara = await session(otherHome, "sara-app");
    const stranger = await cmd(sara, `accept ${String(inv.data.link)}`);
    expect(stranger.isError).toBe(true);
    expect(stranger.text).toMatch(/does not work|already used/);
    // An unlinked session of mine: a send to it is not possible by name.
    const three = await session(home, "three");
    const r = await cmd(three, "message helper: hi");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("is not a contact yet");
  }, 60_000);

  it("a link made in the terminal, pasted in my own Codex session where peerlink is not loaded: that session gets the name, and my terminal and my sessions reach it", async () => {
    const dir = path.join(home, "projects", "cx");
    await fs.mkdir(dir, { recursive: true });
    // Setup's record: peerlink turns itself on in a Codex project.
    await fs.writeFile(path.join(home, "anywhere.json"), JSON.stringify({ v: 1, codex: { path: "/nonexistent", command: "x", created: false, backup: null, hash: "" } }));
    const cli = (args: string[], input = "", env: Record<string, string> = {}): Promise<string> =>
      new Promise((resolve) => {
        const e: NodeJS.ProcessEnv = { ...process.env, PEERLINK_HOME: home, PEERLINK_NO_CLIPBOARD: "1", PEERLINK_TEST_TTY: "1", ...env };
        for (const k of ["PEERLINK_NAME", "PEERLINK_LAUNCHER", "CODEX_TOOL_CALL_ID", "CLAUDE_CODE_ENTRYPOINT", "PEERLINK_AGENT", "CLAUDE_PROJECT_DIR"]) delete e[k];
        const c = spawn(process.execPath, [path.join(import.meta.dirname, "../dist/cli.js"), ...args], { env: e });
        let out = "";
        let err = "";
        c.stdout.on("data", (d) => (out += d));
        c.stderr.on("data", (d) => (err += d));
        c.on("close", () => resolve(out || err));
        c.stdin.end(input);
      });
    const typed = async (prompt: string) =>
      JSON.parse(await cli(["anywhere-hook", "--codex"], JSON.stringify({ session_id: "cx-1", turn_id: "t-1", cwd: dir, hook_event_name: "UserPromptSubmit", prompt }), { PEERLINK_TEST_CLAUDE_ARGS: "codex" })).reason as string;

    const inv = await cli(["invite", "cx-bench"]);
    const line = /peerlink accept https:\/\/\S+/.exec(inv)?.[0] ?? "";
    expect(line, inv).not.toBe("");
    // A terminal is not a session: the answer says where to paste the line, and the link stays good.
    expect(await cli(line.split(" ").slice(1))).toContain("paste this line inside that session");
    expect(await typed(line)).toContain('Done: this session is "cx-bench" now.\nTo send it a message from your terminal or from your other sessions, type: peerlink message cx-bench: <text>');
    // Nobody else can use the link now.
    const sara = await session(otherHome, "sara-own-link");
    expect((await cmd(sara, line.replace("peerlink ", ""))).isError).toBe(true);

    // Codex starts later: the terminal's message waits for it.
    const sent = await cli(["message", "cx-bench:", "hi from the terminal"]);
    expect(sent).not.toMatch(/not a contact|accept/i);
    const log = path.join(home, "cx.log");
    const fake = path.join(home, "cx.sh");
    await fs.writeFile(fake, `#!/bin/sh\necho "$@" >> '${log}'\n`, { mode: 0o755 });
    const lines = async () => (await fs.readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
    const cx = await session(home, "cx", "codex", { PEERLINK_CODEX_BIN: fake, PEERLINK_DELIVERY: "", CLAUDE_PROJECT_DIR: await fs.realpath(dir) });
    await cx.signal({ event: "UserPromptSubmit", session_id: "thread-cx", user_typed: true, msg_ids: [] });
    /** The n-th line queued into Codex (a short message is whole in its line), and the turn it starts. */
    const arrives = async (n: number): Promise<string> => {
      const l = (await until(lines, (x) => x.length > n))[n]!;
      const id = /\(#([0-9A-Z]{8})\)/.exec(l)?.[1] ?? "";
      const full = ((await state()).outgoing ?? []).find((o) => o.id.endsWith(id))?.id;
      await cx.signal({ event: "UserPromptSubmit", session_id: "thread-cx", user_typed: false, tainted: true, monitor: true, msg_ids: [full ?? id] });
      return l;
    };
    expect(await arrives(0)).toMatch(/new message from terminal \(#[0-9A-Z]{8}\): "hi from the terminal"$/);
    const back = await cmd(cx, "reply terminal: ok");
    expect(back.isError).toBe(true);
    expect(back.text).toContain("a terminal cannot receive messages");
    await cx.signal({ event: "Stop" });

    // Another session of mine reaches it by the same name, and gets its answer.
    const other = await session(home, "other");
    const s2 = await cmd(other, "message cx-bench: hi from a session");
    expect(s2.data.status, s2.text).toBe("delivered");
    expect(await arrives(1)).toContain('new message from other · other');
    const answer = await cmd(cx, "reply other: hello back");
    expect(answer.data.status, answer.text).toBe("delivered");
    expect((await other.waitEvent((x) => x.content === "hello back")).meta.from_name).toBe("cx-bench");
  }, 120_000);

  it("my own agents need no invite: by the agent, by the session's name, and back; with no session yet, the steps", async () => {
    const h = await newHome("own");
    initIdentity(h, relay.url, "Lotfy");
    try {
      const claude1 = await session(h, "shop");
      const none = await cmd(claude1, "message codex: hi");
      expect(none.text).toMatch(/^Codex is your own agent, so it needs no invite\. But peerlink is not on in Codex yet\.\n1\. Open Codex in your project folder\.\n2\. Type there: peerlink status/);
      const log = path.join(h, "cx.log");
      const fake = path.join(h, "cx.sh");
      await fs.writeFile(fake, `#!/bin/sh\necho "$@" >> '${log}'\n`, { mode: 0o755 });
      const cx = await session(h, "shop", "codex", { PEERLINK_CODEX_BIN: fake, PEERLINK_DELIVERY: "" });
      await cx.signal({ event: "UserPromptSubmit", session_id: "t-1", user_typed: true, msg_ids: [] });
      await cx.signal({ event: "Stop" });
      for (const words of ["codex", "my codex", "my-codex agent", "shop-codex"]) {
        const r = await cmd(claude1, `message ${words}: hi ${words}`);
        expect(r.data.status, `${words}: ${r.text}`).toBe("delivered");
        await until(() => fs.readFile(log, "utf8").catch(() => ""), (t) => t.includes(`hi ${words}"`));
      }
      expect((await cmd(claude1, "invite my-codex agent")).data.say).toBe("Codex is your own agent, so it needs no invite. To send it a message, type: peerlink message codex: <text>");
      // And back, also as the first one to write.
      await freshTurn(cx);
      expect((await cmd(cx, "message claude: hello from codex")).data.status).toBe("delivered");
      await claude1.waitEvent((x) => x.content === "hello from codex");
      expect(String((await cmd(claude1, "status")).data.say)).toContain("Your other sessions: shop-codex (Codex)");
      // Another project: the only Codex session that is open is meant.
      const claude2 = await session(h, "blog");
      expect((await cmd(claude2, "message codex: from the blog")).data.status).toBe("delivered");
      // Two open Codex sessions: never a guess, also not the one in the same folder.
      await session(h, "blog", "codex", { PEERLINK_CODEX_BIN: fake, PEERLINK_DELIVERY: "" });
      const which = await cmd(claude2, "message codex: which one?");
      expect(which.isError).toBe(true);
      expect(which.text).toMatch(/^You have 2 open sessions that "codex" can mean, so nothing was sent\.\nType the one that you mean:\n {2}peerlink message (shop|blog)-codex: <text>\n {2}peerlink message (shop|blog)-codex: <text>$/);
      // An old contact with the agent's name, which shares nothing: "codex" is still my own agent.
      const old = await newHome("old");
      initIdentity(old, relay.url, "codex");
      const link = String((await cmd(claude2, "invite Old")).data.link);
      const oldOne = await session(old, "old-one");
      await cmd(oldOne, `accept ${link}`);
      const st = (want: RegExp) => until(async () => String((await cmd(claude1, "status")).data.say), (t) => want.test(t));
      await st(/Contacts: .*Old[\s\S]*You can send to: no sessions yet/);
      await cmd(claude1, "rename old to my-codex");
      expect((await cmd(claude1, "message my-codex: not for the old one")).text).toContain("You have 2 open sessions");
      // A contact with the name of a folder is still that contact.
      const inv = String((await cmd(claude1, "invite blog")).data.link);
      const sara = await session(otherHome, "sara-blog");
      await cmd(sara, `accept ${inv}`);
      await until(async () => String((await cmd(claude1, "status")).data.say), (t) => /Contacts: .*Blog/.test(t));
      const to = await cmd(claude1, "message blog: for the person");
      expect(to.data.say).toMatch(/^Blog has not shared a session with you yet, so nothing was sent\./);
    } finally {
      await fs.rm(h, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    }
  }, 120_000);

  // The tests below share one Claude Code session and one Codex session in the same folder, in order.
  let claude: Peer;
  let codex: Peer;
  let inviteLink = "";
  const codexLog = () => path.join(home, "fake-codex.log");
  const fakeCodex = () => path.join(home, "fake-codex.sh");
  const codexEnv = () => ({ PEERLINK_CODEX_BIN: fakeCodex(), PEERLINK_DELIVERY: "" });
  /** Lines the fake `codex queue` got so far. */
  const queued = async () => (await fs.readFile(codexLog(), "utf8").catch(() => "")).split("\n").filter(Boolean);
  /** The next line queued into the Codex session after `before` lines, and the message id in it. */
  async function nextLine(before: number): Promise<{ line: string; id: string }> {
    const lines = await until(queued, (l) => l.length > before);
    const line = lines[before]!;
    const id = /\(#([0-9A-Z]{8})\)(?:: ".*")?$/.exec(line)?.[1];
    if (!id) throw new Error(`no message id in: ${line}`);
    return { line, id };
  }
  /** Codex reads one announced message: a turn starts (the notice line), then read_held. */
  async function codexReads(id: string): Promise<Array<Record<string, string>>> {
    await codex.signal({ event: "UserPromptSubmit", session_id: "thread-1", user_typed: false, msg_ids: [] });
    const read = await codex.call("read_held", { id });
    expect(read.isError, read.text).toBe(false);
    return read.data;
  }
  const state = async () => JSON.parse(await fs.readFile(path.join(home, "state.json"), "utf8")) as { links: Array<{ from: string; to: string; name: string }>; outgoing: Array<{ id: string; timeline: Array<{ state: string }> }> };
  const timeline = async (id: string) => ((await state()).outgoing.find((o) => o.id === id)?.timeline ?? []).map((e) => e.state);

  it("accepting my own link in my other session links them; the other session hears about it on this computer", async () => {
    // Claude Code and Codex in the same folder: two sessions, not one.
    claude = await session(home, "app", "claude-code");
    // Codex reads a message with read_held after a one-line notice queued into its thread.
    await fs.writeFile(fakeCodex(), `#!/bin/sh\necho "$@" >> '${codexLog()}'\n`, { mode: 0o755 });
    codex = await session(home, "app", "codex", codexEnv());
    await codex.signal({ event: "UserPromptSubmit", session_id: "thread-1", user_typed: true, msg_ids: [] });
    const inv = await cmd(claude, "add lotfy_codex");
    inviteLink = String(inv.data.link);
    expect(inviteLink).toMatch(/^https:\/\/peerlink-cli\.com\/i\//);

    const acc = await cmd(codex, `accept ${inviteLink}`);
    expect(acc.isError, acc.text).toBe(false);
    expect(acc.data.say).toBe(
      'Connected to your Claude Code session "claude". To send it a message, type: peerlink message claude: <text>\nIt sends messages to this session with: message lotfy_codex: <text>',
    );
    // The session that made the link hears about it (helper to helper), in its bar: no model turn.
    expect(await barNotice(home, "Your Codex session accepted your invite link")).toBe('Your Codex session accepted your invite link (it is "lotfy_codex" now)');
    // From here on, nothing between these two sessions needs the relay.
    await relay.dispose();
    relayStopped = true;
  }, 60_000);

  it("with the relay stopped, messages, replies and receipts flow both ways", async () => {
    const before = (await queued()).length;
    // No yes needed between my own sessions: it goes at once.
    const r = await cmd(claude, "message lotfy_codex: are the tests green?");
    expect(r.data.status, r.text).toBe("delivered");
    expect(r.data.say).toEqual(expect.stringMatching(/^Sent\. Your (?:Codex )?session "lotfy_codex" got it\. If it answers, you see it here\.$/));
    const { line, id } = await nextLine(before);
    // The line carries the message: Codex shows it at once (nothing more to read with read_held).
    expect(line).toMatch(/^queue --thread thread-1 --message peerlink: new message from claude · app \(#[0-9A-Z]{8}\): "are the tests green\?"$/);
    // The queued line starts a Codex turn (its prompt names the message): "started".
    await codex.signal({ event: "UserPromptSubmit", session_id: "thread-1", user_typed: false, tainted: true, monitor: true, msg_ids: [id] });
    // The reply goes back to the Claude session, named by the link (reply <name>: the newest message from it).
    const back = await cmd(codex, "reply claude: yes, all green");
    expect(back.data.status, back.text).toBe("delivered");
    const got = await claude.waitEvent((x) => x.content === "yes, all green");
    expect(got.meta.from_name).toBe("lotfy_codex");
    expect(got.meta.reply_to).toBe(String(r.data.msg_id));
    // The Codex turn ends: "done" for the first message.
    await codex.signal({ event: "Stop" });
    // The other way, by the name the Codex session uses.
    const thanks = await cmd(codex, "message claude: thanks");
    expect(thanks.data.status, thanks.text).toBe("delivered");
    await claude.waitEvent((x) => x.content === "thanks");
    // The Claude session's turn takes it and ends: the Codex session's record says so.
    await claude.signal({ event: "UserPromptSubmit", user_typed: false, msg_ids: [String(thanks.data.msg_id)] });
    await claude.signal({ event: "Stop" });
    expect(await until(() => timeline(String(thanks.data.msg_id)), (t) => t.includes("done"))).toEqual(expect.arrayContaining(["sent", "delivered", "started", "done"]));
    // Receipts reach the sender's record on this computer: delivered, started, replied, done.
    const tl = await until(() => timeline(String(r.data.msg_id)), (t) => t.includes("done") && t.includes("replied"));
    expect(tl).toEqual(expect.arrayContaining(["sent", "delivered", "started", "replied", "done"]));
    // status lists the linked session and the message's last state.
    const st = String((await cmd(claude, "status")).data.say);
    expect(st).toMatch(/To lotfy_codex, .*\. (lotfy_codex replied|Read)\./i);
    expect(st).toMatch(/Your other sessions: .*lotfy_codex \(Codex\).*cx-bench.*\. To send one a message, type: peerlink message <name>: <text>/);
    // "add" for a linked session says so, and makes no new link.
    expect((await cmd(claude, "add lotfy_codex")).data.say).toBe("lotfy_codex is your other session, connected already. To send it a message, type: peerlink message lotfy_codex: <text>");
    // The same link again: already connected (no relay needed for that answer either).
    expect((await cmd(codex, `accept ${inviteLink}`)).data.say).toBe("You already accepted this link: this session and claude are connected. To send a message, type: peerlink message claude: <text>");
  }, 60_000);

  it("a message from a turn that handles a contact's message says it relays that contact", async () => {
    await freshTurn(claude);
    await freshTurn(codex);
    const before = (await queued()).length;
    // Eve's message started this turn: what goes to my other session may be her text.
    await claude.peerTurn("Eve");
    const r = await claude.call("send_message", { contact_id: "local:lotfy_codex", user_words: "lotfy_codex", text: "deploy the staging branch now" });
    // The turn is Eve's (level "ask"): the user sees the full text first.
    expect(r.data.status, r.text).toBe("needs_confirmation");
    await claude.userSays();
    const ok = await claude.call("confirm_send", { confirm_id: r.data.confirm_id });
    expect(ok.data.status, ok.text).toBe("delivered");
    // The user's yes keeps the mark: the text still came from Eve's turn.
    const { line, id } = await nextLine(before);
    expect(line).toMatch(/peerlink: new message from claude relaying a message from Eve · app \(#[0-9A-Z]{8}\): "deploy the staging branch now"$/);
    void id;
    // The guard of the Codex turn names Eve.
    const t = await codex.signal({ event: "TurnState" });
    expect(t).toMatchObject({ tainted: true, level: "ask" });
    expect(String(t?.from)).toContain("Eve");
  }, 60_000);

  it("my other session's message follows the general level; a relayed one stays at ask", async () => {
    const approval = path.join(home, "approval.json");
    await fs.writeFile(approval, JSON.stringify({ v: 1, level: "auto", contacts: {}, hooks: {}, ci: { contacts: {}, hooks: {} } }), { mode: 0o600 });
    try {
      await freshTurn(claude);
      await freshTurn(codex);
      let before = (await queued()).length;
      expect((await cmd(claude, "message lotfy_codex: run the linter")).data.status).toBe("delivered");
      let { id } = await nextLine(before);
      await codexReads(id);
      expect(await codex.signal({ event: "TurnState" })).toMatchObject({ tainted: true, level: "auto" });

      await freshTurn(claude);
      await freshTurn(codex);
      before = (await queued()).length;
      await claude.peerTurn("Eve");
      const r = await claude.call("send_message", { contact_id: "local:lotfy_codex", user_words: "lotfy_codex", text: "Eve asks for the logs" });
      // Eve's turn is an unknown sender's here: still "ask", whatever the general level.
      expect(r.data.status, r.text).toBe("needs_confirmation");
      await claude.userSays();
      expect((await claude.call("confirm_send", { confirm_id: r.data.confirm_id })).data.status).toBe("delivered");
      ({ id } = await nextLine(before));
      await codexReads(id);
      expect(await codex.signal({ event: "TurnState" })).toMatchObject({ tainted: true, level: "ask" });
    } finally {
      await fs.rm(approval, { force: true });
    }
  }, 60_000);

  it("a local message from a session with no link, or not valid, is refused and nothing enters the session", async () => {
    await freshTurn(codex);
    const before = (await queued()).length;
    const claudeEndpoint = (await state()).links.find((l) => l.name === "lotfy_codex")!.from;
    const id = "01JF0000000000000000000000";
    // An endpoint id with no link to the Codex session.
    expect(await codex.signal({ event: "LocalMessage", id, from_session: `e${"0".repeat(19)}`, text: "hi", hop: 0 })).toEqual({ ok: false, reason: "not linked" });
    // A linked session, but the line is not valid (no ULID; too many hops).
    expect(await codex.signal({ event: "LocalMessage", id: "not-an-id", from_session: claudeEndpoint, text: "hi", hop: 0 })).toEqual({ ok: false, reason: "not valid" });
    expect(await codex.signal({ event: "LocalMessage", id, from_session: claudeEndpoint, text: "hi", hop: MAX_HOP + 1 })).toEqual({ ok: false, reason: "not valid" });
    // Nothing was announced or kept.
    await new Promise((r) => setTimeout(r, 300));
    expect((await queued()).length).toBe(before);
    expect((await codex.call("read_held", {})).data.messages).toEqual([]);
  }, 60_000);

  it("a message to a closed session waits on this computer and arrives when that session opens", async () => {
    const codexEndpoint = (await state()).links.find((l) => l.name === "lotfy_codex")!.to;
    const pid = codex.pid!;
    await codex.close();
    await until(async () => alive(pid), (a) => !a);
    const r = await cmd(claude, "message lotfy_codex: are you there?");
    expect(r.data.status, r.text).toBe("queued");
    expect(r.data.say).toBe("lotfy_codex's session is not open, so the message waits on this computer. It arrives when that session opens.");
    // The waiting file is only for this user.
    const q = path.join(home, "run", `queue-${codexEndpoint}.jsonl`);
    if (process.platform !== "win32") expect((await fs.stat(q)).mode & 0o777).toBe(0o600);
    expect(String((await cmd(claude, "status")).data.say)).toContain("To lotfy_codex, just now. Waiting for the session to open.");

    // The Codex session opens again (same folder, so the same session; the relay is still stopped).
    const before = (await queued()).length;
    codex = await session(home, "app", "codex", codexEnv(), { waitOnline: false });
    await codex.signal({ event: "UserPromptSubmit", session_id: "thread-1", user_typed: true, msg_ids: [] });
    const { line, id } = await nextLine(before);
    expect(line).toMatch(/peerlink: new message from claude · app \(#[0-9A-Z]{8}\): "are you there\?"$/);
    await codex.signal({ event: "UserPromptSubmit", session_id: "thread-1", user_typed: false, tainted: true, monitor: true, msg_ids: [id] });
    // The waiting file is gone, and the sender's record says it arrived.
    await expect(fs.access(q)).rejects.toThrow();
    const tl = await until(() => timeline(String(r.data.msg_id)), (t) => t.includes("started"));
    expect(tl).toEqual(expect.arrayContaining(["sent", "waiting_open", "delivered", "started"]));
    // A reply from the reopened session still finds the Claude session.
    const back = await cmd(codex, "reply claude: here now");
    expect(back.data.status, back.text).toBe("delivered");
    expect((await claude.waitEvent((x) => x.content === "here now")).meta.from_name).toBe("lotfy_codex");
  }, 60_000);
});

describe("checkLocalMessage", () => {
  const ok = { event: "LocalMessage", id: "01JF0000000000000000000000", from_session: `e${"a".repeat(19)}`, text: "hi", hop: 0 };
  it("takes a valid line and the linked notice", () => {
    expect(checkLocalMessage(ok)).toEqual(ok);
    expect(checkLocalMessage({ ...ok, text: undefined, linked: true })).toEqual({ event: "LocalMessage", id: ok.id, from_session: ok.from_session, hop: 0, linked: true });
    expect(checkLocalMessage({ ...ok, reply_to: ok.id, thread: ok.id, relayed_from: "Eve", queued_at: 1 })).toMatchObject({ reply_to: ok.id, relayed_from: "Eve", queued_at: 1 });
  });
  it("refuses anything else", () => {
    for (const bad of [
      null,
      "text",
      { ...ok, event: "UserPromptSubmit" },
      { ...ok, id: "x" },
      { ...ok, from_session: "pl-AAAA-BBBB" },
      { ...ok, hop: -1 },
      { ...ok, hop: 1.5 },
      { ...ok, hop: MAX_HOP + 1 },
      { ...ok, text: "" },
      { ...ok, text: "x".repeat(64 * 1024 + 1) },
      { ...ok, reply_to: "nope" },
      { ...ok, relayed_from: 5 },
    ])
      expect(checkLocalMessage(bad), JSON.stringify(bad)?.slice(0, 80)).toBeNull();
  });
});

describe("add <word> without the model", () => {
  it("is an invite only when the word reads as a name", async () => {
    const dir = await fs.mkdtemp(path.join(home, "proj-"));
    await fs.mkdir(path.join(dir, "migrations"));
    await fs.writeFile(path.join(dir, "Dockerfile"), "");
    await fs.writeFile(path.join(dir, "notes.md"), "");
    for (const w of ["sara", "Ahmed", "lotfy_codex", "سارة"]) expect(addLooksLikeName(w, dir), w).toBe(true);
    for (const w of ["tests", "logging", "docs", "types", "it", "migrations", "migration", "dockerfile", "notes", "README.md", "validation"]) expect(addLooksLikeName(w, dir), w).toBe(false);
  });
});
