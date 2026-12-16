// Two sessions of the same person (one peerlink account): an invite link made in one session and accepted
// in the other links them, with no server step. Then they send messages, replies and receipts both ways.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { addLooksLikeName } from "../src/session-app.ts";

let relay: LocalRelay;
let home: string;
let otherHome: string;
const peers: Peer[] = [];

async function session(h: string, project: string, agent = "claude-code", env: Record<string, string> = {}): Promise<Peer> {
  const dir = path.join(h, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(h, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_AGENT: agent, ...env });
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

beforeAll(async () => {
  relay = await startRelay();
  home = await newHome("me");
  otherHome = await newHome("sara");
  initIdentity(home, relay.url, "Lotfy");
  initIdentity(otherHome, relay.url, "Sara");
}, 60_000);

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of [home, otherHome]) if (h) await fs.rm(h, { recursive: true, force: true });
});

describe("links between two sessions of one person", () => {
  it("accepting my own link in my other session links them; messages, replies and receipts flow both ways", async () => {
    // Claude Code and Codex in the same folder: two sessions, not one.
    const claude = await session(home, "app", "claude-code");
    // Codex reads a message with read_held after a one-line notice queued into its thread.
    const codexLog = path.join(home, "fake-codex.log");
    const fake = path.join(home, "fake-codex.sh");
    await fs.writeFile(fake, `#!/bin/sh\necho "$@" >> '${codexLog}'\n`, { mode: 0o755 });
    const codex = await session(home, "app", "codex", { PEERLINK_CODEX_BIN: fake, PEERLINK_DELIVERY: "" });
    await codex.signal({ event: "UserPromptSubmit", session_id: "thread-1", user_typed: true, msg_ids: [] });
    const inv = await cmd(claude, "add lotfy_codex");
    const link = String(inv.data.link);
    expect(link).toMatch(/^https:\/\/peerlink-cli\.com\/i\//);

    const acc = await cmd(codex, `accept ${link}`);
    expect(acc.isError, acc.text).toBe(false);
    expect(acc.data.say).toBe(
      'Connected to your Claude Code session "claude". To send it a message, type: message claude: <text>\nIt sends messages to this session with: message lotfy_codex: <text>',
    );
    // The session that made the link hears about it.
    const note = await claude.waitEvent((e) => e.meta.event === "linked");
    expect(note.content).toBe('Your Codex session accepted your invite link: it is "lotfy_codex" now. To send it a message, type: message lotfy_codex: <text>');

    // No yes needed between my own sessions: it goes at once.
    const r = await cmd(claude, "message lotfy_codex: are the tests green?");
    expect(r.data.status, r.text).toBe("delivered");
    const log = await until(() => fs.readFile(codexLog, "utf8").catch(() => ""), (x) => x.includes("queue"));
    expect(log.trim()).toMatch(/^queue --thread thread-1 --message peerlink: new message from claude · app \(#[0-9A-Z]{8}\)$/);
    const id = /\(#([0-9A-Z]{8})\)/.exec(log)![1]!;
    await codex.signal({ event: "UserPromptSubmit", session_id: "thread-1", user_typed: false, msg_ids: [] });
    const read = await codex.call("read_held", { id });
    expect(read.data, read.text).toEqual([expect.objectContaining({ from: "claude", kind: "peer", text: "are the tests green?" })]);
    // The reply goes back to the Claude session, named by the link.
    const back = await codex.reply(String(read.data[0].msg_id), "yes, all green");
    expect(back.data.status, back.text).toBe("delivered");
    const got = await claude.waitEvent((x) => x.content === "yes, all green");
    expect(got.meta.from_name).toBe("lotfy_codex");
    // The other way, by the name the Codex session uses.
    expect((await cmd(codex, "message claude: thanks")).data.status).toBe("delivered");
    await claude.waitEvent((x) => x.content === "thanks");
    // Receipts reach the sender's timeline; status lists the linked session.
    const st = await until(async () => String((await cmd(claude, "status")).data.say), (s) => /To lotfy_codex, .*\. (lotfy_codex replied|Done|Read)/i.test(s));
    expect(st).toContain("Your other sessions: lotfy_codex (Codex). To send one a message, type: message <name>: <text>");
    // "add" for a linked session says so, and makes no new link.
    expect((await cmd(claude, "add lotfy_codex")).data.say).toBe("lotfy_codex is your other session, connected already. To send it a message, type: message lotfy_codex: <text>");
    // The same link again: already connected.
    expect((await cmd(codex, `accept ${link}`)).data.say).toBe("You already accepted this link: this session and claude are connected. To send a message, type: message claude: <text>");
  }, 60_000);

  it("a session that is not linked takes no message from my other sessions; my link used here gives a stranger nothing", async () => {
    const one = await session(home, "one");
    const two = await session(home, "two");
    const inv = await cmd(one, "add helper");
    // The link in the session that made it: a clear refusal.
    const same = await cmd(one, `accept ${String(inv.data.link)}`);
    expect(same.isError).toBe(true);
    expect(same.text).toContain("This invite link was made in this session");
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
