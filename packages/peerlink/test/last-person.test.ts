// "peerlink message <text>" with no name: the text goes to the one this conversation wrote to last. And a message
// typed while the agent works goes out at once: the turn that runs keeps its state.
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
  const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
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

  it("a short name that is nobody is still a mistake, never a text for the last person", async () => {
    const say = await typed(ali, "message omar: the keys are in the drawer");
    expect(say).toMatch(/omar is not a contact yet/);
    expect(say).not.toMatch(/Sent to/);
  });

  it("typed while the agent works: it goes out at once, and the turn that runs goes on", async () => {
    await ali.userSays("work on the page");
    expect(await typed(ali, "message now add a footer")).toMatch(/^✓ Sent to sara\/payments/);
    await got(sara, "now add a footer");
    // With a name too.
    expect(await typed(ali, "message sara/payments: and a title")).toMatch(/^✓ Sent to sara\/payments/);
    await got(sara, "and a title");
    // The turn still runs: it was not ended by the person's line.
    const states = await Promise.all((await fs.readdir(path.join(ali.home, "run"))).filter((f) => f.startsWith("state-")).map(async (f) => String(JSON.parse(await fs.readFile(path.join(ali.home, "run", f), "utf8")).state)));
    expect(states).toContain("working");
    await ali.signal({ event: "Stop" });
  });

  it("typed while the agent works on another person's text: it goes out at once, and that turn keeps its guard", async () => {
    sara.events.length = 0;
    ali.events.length = 0;
    expect(await typed(sara, "message ali/ali-app: is the page ready?")).toMatch(/^✓ Sent to /);
    const m = await ali.waitEvent((e) => e.content === "is the page ready?", 10_000);
    await ali.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: m.meta.from_name, monitor: true, exact: true, msg_ids: [m.meta.msg_id], sources: [{ kind: "peer", code: m.meta.from_code }] });
    const before = (await ali.signal({ event: "TurnState" })) as Record<string, unknown>;
    expect(before.tainted).toBe(true);
    expect(await typed(ali, "message one more thing: use port 8080")).toMatch(/^✓ Sent to sara\/payments/);
    await got(sara, "one more thing: use port 8080");
    expect(await ali.signal({ event: "TurnState" })).toMatchObject({ tainted: true, access: before.access, from: before.from });
    await ali.signal({ event: "Stop" });
  });

  it("typed while the agent works, with nobody chosen yet: not sent, and the answer says when to send it again", async () => {
    const eve = await session("lpeve", "Eve", "notes");
    await eve.userSays("work");
    expect(await typed(eve, "message is anybody there?")).toBe("✗ Not sent\n\n  A turn is running. When it ends,\n  press Enter again (your text is still in the input box).");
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

  it("a pasted picture is only the agent program's changed copy: it is not sent, and the answer names the exact way", async () => {
    await ali.signal({ event: "Stop" });
    const say = await typed(ali, "message sara/payments: this is the photo [Image #1]");
    expect(say).toBe("✗ Not sent\n\n  A pasted picture is only a changed copy of your file (smaller,\n  other colours). peerlink sends a file exactly as it is.\n  To send it: peerlink send sara the file <path>");
    // With no name: the one this conversation wrote to last.
    expect(await typed(ali, "message [Image #2] and this one")).toMatch(/To send it: peerlink send sara the file <path>$/);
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
