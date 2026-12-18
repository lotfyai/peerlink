// Big messages (pasted text). Claude Code gives the hooks a paste wrapped in <pasted_content id="N">
// tags (seen live in 2.1.350); Codex gives it raw. Size decides in UTF-8 bytes: up to 64 KB one message,
// over 64 KB one file that is the message (never several parts), over 10 MB nothing.
// The real helpers, a real local relay, and the hook fast path (RunCommand), as Claude Code runs it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";
import { textSize, unwrapPastes } from "../src/paste.ts";

/** The exact shape Claude Code 2.1.350 gave the hook for "message sara: " + a paste. */
const wrap = (t: string, id = "8590") => `\n\n<pasted_content id="${id}">\n${t}\n</pasted_content id="${id}">\n`;
const line = (i: number) => `line ${String(i).padStart(4, "0")}: the payment tests are green, and the build finished in ${i % 60} seconds.`;
const lines = (n: number) => Array.from({ length: n }, (_, i) => line(i + 1)).join("\n");
const arabic = Array.from({ length: 1028 }, (_, i) => `السطر ${String(i + 1).padStart(4, "0")}: اختبارات الدفع ناجحة والبناء انتهى.`).join("\n");
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

describe("unwrapPastes", () => {
  it("takes Claude Code's wrapper out; keeps the typed words apart; leaves other text as it is", () => {
    const u = unwrapPastes(`message sara: ${wrap("a\nb\n\nc")}`);
    expect(u).toEqual({ text: "message sara:\n\na\nb\n\nc", pastes: 1, typed: "message sara:  ".replace(/ {2,}/g, " ") });
    // Typed words before and after; two pastes.
    const two = unwrapPastes(`message sara: here are the logs ${wrap("L1\nL2")} and ${wrap("X", "8590")} thanks`);
    expect(two.text).toBe("message sara: here are the logs\n\nL1\nL2\n\nand\n\nX\n\nthanks");
    expect(two.pastes).toBe(2);
    expect(two.typed.includes("\n")).toBe(false);
    // A closing tag with another id inside the paste is text.
    const fake = unwrapPastes(`message sara: ${wrap('a\n</pasted_content id="9999">\nb')}`);
    expect(fake.text).toBe('message sara:\n\na\n</pasted_content id="9999">\nb');
    // No wrapper (a short paste, or Codex): the same text.
    expect(unwrapPastes("message sara: hello from a short paste")).toEqual({ text: "message sara: hello from a short paste", pastes: 0, typed: "message sara: hello from a short paste" });
    // A line break the person typed stays in the typed part.
    expect(unwrapPastes(`message sara: hi\nfix the build ${wrap("x")}`).typed).toContain("\n");
  });

  it("textSize: bytes decide (Arabic is 2 bytes a letter), lines help to picture it", () => {
    expect(textSize(lines(1028))).toBe("80 KB, 1,028 lines");
    expect(textSize(arabic)).toBe("85 KB, 1,028 lines");
    expect(arabic.length).toBeLessThan(64 * 1024);
  });
});

describe("big messages through the fast path", () => {
  let relay: LocalRelay;
  const homes: string[] = [];
  const peers: Peer[] = [];
  let ali: Peer;
  let payments: Peer;
  let aliHome: string;

  async function session(label: string, display: string, project: string): Promise<{ p: Peer; home: string }> {
    const home = await newHome(label);
    homes.push(home);
    initIdentity(home, relay.url, display);
    const dir = path.join(`${home}-projects`, project);
    await fs.mkdir(dir, { recursive: true });
    const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
    peers.push(p);
    return { p, home };
  }
  const cmd = (p: Peer, args: string) => p.call("command", { args });
  /** The hook fast path between turns. */
  async function fast(p: Peer, args: string, prefixed = false): Promise<{ handled: boolean; say?: string }> {
    await p.signal({ event: "Stop" });
    return (await p.signal({ event: "RunCommand", args, prefixed })) as { handled: boolean; say?: string };
  }
  /** What the hook does with a big paste: the words go in a private file in the run folder. */
  async function fastFile(p: Peer, home: string, args: string): Promise<{ handled: boolean; say?: string; file: string }> {
    await p.signal({ event: "Stop" });
    const name = `in-${randomBytes(16).toString("hex")}.txt`;
    const file = path.join(home, "run", name);
    await fs.writeFile(file, args, { mode: 0o600 });
    const r = (await p.signal({ event: "RunCommand", args_file: name })) as { handled: boolean; say?: string };
    return { ...r, file };
  }

  beforeAll(async () => {
    relay = await startRelay();
    const a = await session("big-ali", "Ali", "ali-app");
    const s = await session("big-sara", "Sara", "payments");
    ali = a.p;
    aliHome = a.home;
    payments = s.p;
    const inv = await cmd(ali, "invite sara");
    expect((await cmd(payments, `accept ${String(inv.data.link)}`)).isError).toBe(false);
    await shareBoth(ali, "sara", payments, "ali");
    for (let i = 0; i < 100 && !String((await cmd(ali, "status")).data.say).includes("sara/payments"); i++) await new Promise((r) => setTimeout(r, 100));
    await fast(ali, "message sara/payments: hello");
    await payments.waitEvent((e) => e.content === "hello");
    await payments.signal({ event: "Stop" }); // a hook reached Sara's helper: it may read messages
  }, 120_000);

  afterAll(async () => {
    for (const p of peers) await p.close();
    await relay?.dispose();
    for (const h of homes) await fs.rm(h, { recursive: true, force: true });
  });

  it("a short paste (5 lines): sent as it was pasted, with no tags", async () => {
    const text = lines(5);
    const r = await fast(ali, `message sara/payments: ${wrap(text)}`);
    expect(r.handled).toBe(true);
    expect(r.say).toMatch(/^✓ Sent to /);
    const e = await payments.waitEvent((x) => x.content.startsWith("line 0001"));
    expect(e.content).toBe(text);
  }, 30_000);

  it("400 lines (31 KB): one message at once, and the answer never repeats the text", async () => {
    const text = lines(400);
    const r = await fast(ali, `message sara/payments: ${wrap(text)}`);
    expect(r.handled).toBe(true);
    expect(r.say!.length).toBeLessThan(800);
    expect(r.say).toMatch(/^✓ Sent to /);
    const e = await payments.waitEvent((x) => x.content.startsWith("line 0001") && x.content.includes("line 0400"));
    expect(sha(e.content)).toBe(sha(text));
  }, 30_000);

  it("1,028 lines (80 KB): one file that is the message, at once; Sara reads it with no file question", async () => {
    const text = lines(1028);
    const r = await fast(ali, `message sara/payments: ${wrap(text)}`);
    expect(r.handled).toBe(true);
    expect(r.say).toMatch(/^✓ Sent to sara\/\S+, 80 KB\n\n {2}It is long, so it went as one file\./);
    const e = await payments.waitEvent((x) => /long-message-[a-z0-9]{6}\.txt/.test(x.content));
    const name = /long-message-[a-z0-9]{6}\.txt/.exec(e.content)![0];
    expect(e.content).toBe(`Ali sent a long message (80 KB), as the file ${name}. To read it: peerlink read ${name}`);
    // It downloads at once (no "get", no first-file question), and reads like a message.
    const summary = await cmd(payments, `read ${name}`);
    expect(summary.data.say).toContain("It is longer than 64 KB, so code made a summary first");
    expect(String(summary.data.content)).toContain("1028 lines");
    const read = await cmd(payments, `read ${name} fully`);
    expect(read.isError).toBe(false);
    const content = String(read.data.content);
    expect(content).toContain("line 0001: the payment tests are green");
    expect(content).toContain("line 1028: the payment tests are green");
    const state = JSON.parse(await fs.readFile(path.join(homes[1]!, "state.json"), "utf8")) as { files_in: Array<{ name: string; path: string; long_text?: boolean }> };
    const f = state.files_in.find((x) => x.name === name)!;
    expect(f.long_text).toBe(true);
    expect(sha(await fs.readFile(f.path))).toBe(sha(text));
  }, 60_000);

  it("Arabic, 49,415 letters but 85 KB: a file, because bytes decide", async () => {
    const r = await fast(ali, `message sara/payments: ${wrap(arabic)}`);
    expect(r.say).toMatch(/^✓ Sent to .*, 85 KB\n/);
  }, 30_000);

  it("1.2 MB: the hook hands it over in a private file (deleted after); one file goes out", async () => {
    const huge = Array.from({ length: 15 }, () => lines(1028)).join("\n");
    const r = await fastFile(ali, aliHome, `message sara/payments: ${wrap(huge)}`);
    expect(r.handled).toBe(true);
    expect(r.say).toMatch(/^✓ Sent to .*, 1\.2 MB\n/);
    expect(existsSync(r.file)).toBe(false);
    // A name that is not peerlink's pattern is never read.
    expect(((await ali.signal({ event: "RunCommand", args_file: "../state.json" })) as { handled: boolean }).handled).toBe(false);
  }, 60_000);

  it("over 10 MB: nothing is sent, and the answer says why", async () => {
    const r = await fastFile(ali, aliHome, `message sara/payments: ${wrap("x".repeat(10_000_001))}`);
    expect(r.handled).toBe(true);
    expect(r.say).toBe("This text is 10 MB, 1 line. The most is 10 MB. Nothing was sent.");
  }, 60_000);

  it("a pasted message never goes to the model: an unknown name gets a plain answer; in a running turn it waits and goes out when the turn ends", async () => {
    const r = await fast(ali, `message nobody: ${wrap(lines(5))}`);
    expect(r).toEqual({ handled: true, say: "nobody is not a contact yet. To connect with a person: peerlink invite" });
    await ali.signal({ event: "UserPromptSubmit", user_typed: true }); // a turn runs
    // (Another text than a moment ago: the same line again within 30 seconds is taken as a second Enter.)
    const busy = (await ali.signal({ event: "RunCommand", args: `message sara/payments: ${wrap(lines(7))}` })) as { handled: boolean; say?: string };
    expect(busy).toEqual({ handled: true, mid: true, say: "✓ It goes out when this turn ends\n\n  Then it goes to sara/payments. Nothing more to do." });
    await new Promise((r) => setTimeout(r, 300));
    expect(payments.events.some((x) => x.content === lines(7))).toBe(false);
    await ali.signal({ event: "Stop" });
    expect((await payments.waitEvent((x) => x.content === lines(7))).content).toBe(lines(7));
  }, 30_000);

  it("line breaks: typed ones go to the model (a coding request may follow); after the word peerlink they are the message's", async () => {
    expect((await fast(ali, "message sara/payments: hi\nalso fix the build")).handled).toBe(false);
    // Codex gives a paste as raw text: "peerlink message sara: ..." (the hook says the word peerlink was typed).
    const r = await fast(ali, `message sara/payments: ${lines(3)}`, true);
    expect(r.handled).toBe(true);
    expect(r.say).toMatch(/^✓ Sent to /);
    const e = await payments.waitEvent((x) => x.content === lines(3));
    expect(e.content).toBe(lines(3));
  }, 30_000);

  it("the model path (every agent): over 64 KB the command tool sends one file too; in a turn that somebody else started it waits", async () => {
    await ali.signal({ event: "Stop" });
    await ali.signal({ event: "UserPromptSubmit", user_typed: true });
    const r = await cmd(ali, `message sara/payments: ${lines(1028)}`);
    expect(String(r.data.say), r.text).toMatch(/^✓ Sent to sara\/\S+, /);
    await ali.peerTurn("a received file");
    const held = await ali.callInTurn(`message sara/payments: x${lines(1028)}`);
    expect(held.data.status).toBe("needs_confirmation");
    expect(String(held.data.say)).toMatch(/^Send this message to Sara\?[\s\S]*80 KB, 1,028 lines, as one file\. It starts with:\n> xline 0001/);
    expect(String(held.data.say).length).toBeLessThan(600);
    await ali.userSays();
    expect(String((await ali.call("confirm_send", { confirm_id: held.data.confirm_id })).data.say)).toContain("it went as one file");
  }, 30_000);
});
