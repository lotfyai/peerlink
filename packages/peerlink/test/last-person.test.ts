// "peerlink message <text>" with no name: the text goes to the one this conversation wrote to last. And a message
// typed while the agent works waits for the end of that turn, then goes out by itself (not in a turn of a strong row:
// fence.ts).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";

let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];

async function session(label: string, display: string, project: string): Promise<Peer> {
  const home = await newHome(label);
  homes.push(home);
  initIdentity(home, relay.url, display);
  const dir = path.join(`${home}-projects`, project);
  await fs.mkdir(dir, { recursive: true });
  // (Claude Code's folder of the test: a picture of a line is looked for there, never in the real one.)
  const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, CLAUDE_CONFIG_DIR: path.join(home, "claude-config") });
  peers.push(p);
  return p;
}
const cmd = async (p: Peer, args: string) => p.call("command", { args });
/** A line that the person typed after the word peerlink (the hook's fast path). */
const typed = async (p: Peer, args: string): Promise<string> => String(((await p.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string } | null)?.say);
const got = (p: Peer, text: string) => p.waitEvent((e) => e.content === text, 10_000);

let ali: Peer, sara: Peer;

beforeAll(async () => {
  relay = await startRelay();
  ali = await session("lpali", "Ali", "ali-app");
  sara = await session("lpsara", "Sara", "payments");
  const inv = await cmd(ali, "invite sara");
  expect((await cmd(sara, `accept ${String(inv.data.link)}`)).isError).toBe(false);
  await shareBoth(ali, "sara", sara, "ali");
  await ali.signal({ event: "Stop" });
}, 120_000);

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("a typed message with no name", () => {
  it("before the first message of this conversation nobody is chosen: nothing goes out", async () => {
    expect(await typed(ali, "message thanks for the page")).not.toMatch(/Sent to/);
  });

  it("after a message to a person, a text with no name goes to that person and session, whole", async () => {
    expect(await typed(ali, "message sara/payments: please build a basic html page")).toMatch(/Sent to sara/i);
    await got(sara, "please build a basic html page");
    expect(await typed(ali, "message good, please serve it to a local port")).toMatch(/Sent to sara/i);
    await got(sara, "good, please serve it to a local port");
    // A colon inside the text is not the end of a name.
    expect(await typed(ali, "message serve it at http://localhost:8080 and send me the address")).toMatch(/Sent to sara/i);
    await got(sara, "serve it at http://localhost:8080 and send me the address");
    // Lines stay as typed.
    expect(await typed(ali, "message two things\n1. a footer\n2. a title")).toMatch(/Sent to sara/i);
    await got(sara, "two things\n1. a footer\n2. a title");
  });

  it("a short name that is nobody is never a text for the last person: the rows, with the last one first (CMD-091)", async () => {
    const say = await typed(ali, "message omar: the keys are in the drawer");
    expect(say).toMatch(/^Who gets "omar: the keys are in the drawer"\?\n\n {2}No contact is named "omar"\.\n\n {4}1 {2}sara\/payments {3}\(the last one\)\n/);
    expect(say).not.toMatch(/Sent to/);
  });

  it("typed while the agent works: it waits, and goes out by itself when the turn ends", async () => {
    await ali.userSays("work on the page");
    const say = await typed(ali, "message now add a footer");
    expect(say).toBe("✓ Kept: it goes to sara/payments when this turn ends\n\n  Nothing more to do.");
    expect(await typed(ali, "message now add a footer")).toBe("✓ Already kept: it goes to sara/payments when this turn ends\n\n  Nothing more to do.");
    // With a name too.
    expect(await typed(ali, "message sara/payments: and a title")).toBe("✓ Kept: it goes to sara/payments when this turn ends\n\n  Nothing more to do.");
    await new Promise((r) => setTimeout(r, 400));
    expect(sara.events.some((e) => /footer|title/.test(e.content))).toBe(false);
    await ali.signal({ event: "Stop" });
    await got(sara, "now add a footer");
    await got(sara, "and a title");
  });

  it("typed while the agent works on another person's text (Always allow): nothing of that turn changes, and the message is held back (the fence)", async () => {
    sara.events.length = 0;
    ali.events.length = 0;
    expect(await typed(sara, "message ali/ali-app: is the page ready?")).toMatch(/^✓ Sent to /);
    const m = await ali.waitEvent((e) => e.content === "is the page ready?", 10_000);
    await ali.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: m.meta.from_name, monitor: true, exact: true, msg_ids: [m.meta.msg_id], sources: [{ kind: "peer", code: m.meta.from_code }] });
    const before = (await ali.signal({ event: "TurnState" })) as Record<string, unknown>;
    expect(before).toMatchObject({ tainted: true, access: "allowed" });
    // Also after a permission prompt: the turn still runs.
    await ali.signal({ event: "Notification", notification_type: "permission_prompt" });
    // A turn that can start programs: a typed line can be keys of a program, so it is not kept for the end (fence.ts).
    expect(await typed(ali, "message one more thing: use port 8080")).toBe("✗ Not done\n\n  Your agent works on a message from Sara, and its programs\n  can type too. Until that turn ends, peerlink sends and opens nothing.\n  When it has ended, type it again: peerlink message one more thing: use port 8080");
    await new Promise((r) => setTimeout(r, 400));
    expect(sara.events.some((e) => e.content.includes("use port 8080"))).toBe(false);
    expect(await ali.signal({ event: "TurnState" })).toMatchObject({ tainted: true, access: before.access, from: before.from });
    await ali.signal({ event: "Stop" });
    await new Promise((r) => setTimeout(r, 600));
    expect(sara.events.some((e) => e.content.includes("use port 8080"))).toBe(false);
  });

  it("typed while the agent works, with nobody chosen yet: not sent, and the answer says when to send it again", async () => {
    const eve = await session("lpeve", "Eve", "notes");
    await eve.userSays("work");
    expect(await typed(eve, "message is anybody there?")).toBe("✗ Not sent\n\n  Your text has no name, and this conversation wrote to nobody yet.\n  To send it: peerlink message <name>: <text>");
    await eve.signal({ event: "Stop" });
  });

  it("the name that peerlink remembers does not choose the row: with Ask first on the other side the text waits there for a yes", async () => {
    await typed(sara, "share with ali ask first");
    sara.events.length = 0;
    expect(await typed(ali, "message this one must wait")).toMatch(/^✓ Sent to sara\/payments/);
    const w = await sara.waitEvent((e) => e.meta.access === "wait", 10_000);
    expect(w.content).not.toContain("this one must wait");
    expect(sara.events.some((e) => e.content.includes("this one must wait"))).toBe(false);
    expect(await typed(sara, "inbox")).toContain("this one must wait");
    expect(await typed(sara, "no")).toMatch(/^✓ /);
    await typed(sara, "share with ali always allow");
  });

  it("a pasted picture that peerlink cannot find: nothing goes out, and the answer names the way by path (pictures.test.ts sends one)", async () => {
    await ali.signal({ event: "Stop" });
    const say = await typed(ali, "message sara/payments: this is the photo [Image #1]");
    expect(say).toBe("✗ Not sent\n\n  peerlink cannot find the picture that you pasted.\n  To send it by its path: peerlink send sara the file <path>");
    // With no name: the one this conversation wrote to last.
    expect(await typed(ali, "message [Image #2] and this one")).toMatch(/To send it by its path: peerlink send sara the file <path>$/);
    await new Promise((r) => setTimeout(r, 300));
    expect(sara.events.some((e) => /Image #/.test(e.content))).toBe(false);
  });

  it("another conversation in the same window starts with nobody chosen", async () => {
    await ali.signal({ event: "SessionStart", source: "clear", session_id: "conversation-two" });
    await ali.signal({ event: "Stop" });
    const say = await typed(ali, "message is the page ready?");
    expect(say).not.toMatch(/Sent to/);
    await new Promise((r) => setTimeout(r, 300));
    expect(sara.events.some((e) => e.content === "is the page ready?")).toBe(false);
  });
});
