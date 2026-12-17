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
    // The first message to Sara waits for a yes: done here, so each test sees only its own question.
    const first = await fast(ali, "message sara/payments: hello");
    if (first.say?.includes("Send it?")) await fast(ali, "yes");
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
    expect(r.say).toMatch(/^Sent\./);
    const e = await payments.waitEvent((x) => x.content.startsWith("line 0001"));
    expect(e.content).toBe(text);
  }, 30_000);

  it("400 lines (31 KB): one message after one question that names the size and never repeats the text", async () => {
    const text = lines(400);
    const r = await fast(ali, `message sara/payments: ${wrap(text)}`);
    expect(r.handled).toBe(true);
    expect(r.say).toContain("it is long: 31 KB, 400 lines");
    expect(r.say!.length).toBeLessThan(800);
    expect((await fast(ali, "yes")).say).toMatch(/^Sent\./);
    const e = await payments.waitEvent((x) => x.content.startsWith("line 0001") && x.content.includes("line 0400"));
    expect(sha(e.content)).toBe(sha(text));
  }, 30_000);

  it("1,028 lines (80 KB): one file that is the message, after one question; Sara reads it with no file question", async () => {
    const text = lines(1028);
    const r = await fast(ali, `message sara/payments: ${wrap(text)}`);
    expect(r.handled).toBe(true);
    expect(r.say).toMatch(/^This text is 80 KB, 1,028 lines, more than one message can carry \(64 KB\)\. Send it to Sara as one file, long-message-[a-z0-9]{6}\.txt\?\n> line 0001/);
    const name = /(long-message-[a-z0-9]{6}\.txt)/.exec(r.say!)![1]!;
    const sent = await fast(ali, "yes");
    expect(sent.say).toContain(`got your text as one message with the file ${name}`);
    const e = await payments.waitEvent((x) => x.content.includes(name));
    expect(e.content).toBe(`Ali sent a long message (80 KB), as the file ${name}. To read it, type: peerlink read ${name}`);
    // It downloads at once (no "get", no first-file question), and reads like a message.
    const summary = await cmd(payments, `read ${name}`);
    expect(summary.data.say).toContain("is longer than 64 KB, so peerlink made a summary first");
    expect(String(summary.data.content)).toContain("1028 lines");
    const read = await cmd(payments, `read ${name} fully`);
    expect(read.isError).toBe(false);
    const content = String(read.data.content);
    expect(content).toContain("line 0001: the payment tests are green");
    expect(content).toContain("line 1028: the payment tests are green");
    const state = JSON.parse(await fs.readFile(path.join(homes[1]!, "state.json"), "utf8")) as { files_in: Array<{ name: string; path: string; long_text?: boolean }>; files_ok?: string[] };
    const f = state.files_in.find((x) => x.name === name)!;
    expect(f.long_text).toBe(true);
    expect(sha(await fs.readFile(f.path))).toBe(sha(text));
    // A long message is not a file permission: a real file from Ali still asks once.
    expect(state.files_ok ?? []).toEqual([]);
  }, 60_000);

  it("Arabic, 49,415 letters but 85 KB: a file, because bytes decide", async () => {
    const r = await fast(ali, `message sara/payments: ${wrap(arabic)}`);
    expect(r.say).toMatch(/^This text is 85 KB, 1,028 lines, more than one message can carry/);
    await fast(ali, "no");
  }, 30_000);

  it("1.2 MB: the hook hands it over in a private file (deleted after); one file question", async () => {
    const huge = Array.from({ length: 15 }, () => lines(1028)).join("\n");
    const r = await fastFile(ali, aliHome, `message sara/payments: ${wrap(huge)}`);
    expect(r.handled).toBe(true);
    expect(r.say).toMatch(/^This text is 1\.2 MB, 15,420 lines/);
    expect(existsSync(r.file)).toBe(false);
    await fast(ali, "no");
    // A name that is not peerlink's pattern is never read.
    expect(((await ali.signal({ event: "RunCommand", args_file: "../state.json" })) as { handled: boolean }).handled).toBe(false);
  }, 60_000);

  it("over 10 MB: nothing is sent, and the answer says why", async () => {
    const r = await fastFile(ali, aliHome, `message sara/payments: ${wrap("x".repeat(10_000_001))}`);
    expect(r.handled).toBe(true);
    expect(r.say).toBe("This text is 10 MB, 1 line. The most is 10 MB. Nothing was sent.");
  }, 60_000);

  it("a pasted message never goes to the model: an unknown name or a running turn gets a plain answer", async () => {
    const r = await fast(ali, `message nobody: ${wrap(lines(5))}`);
    expect(r).toEqual({ handled: true, say: "Nobody is not a contact yet. To connect with a person, type: peerlink invite" });
    await ali.signal({ event: "UserPromptSubmit", user_typed: true }); // a turn runs
    const busy = (await ali.signal({ event: "RunCommand", args: `message sara/payments: ${wrap(lines(5))}` })) as { handled: boolean; say?: string };
    expect(busy).toEqual({ handled: true, say: "A turn is running, so nothing was sent. When it ends, press Enter again (your text is still in the input box)." });
  }, 30_000);

  it("line breaks: typed ones go to the model (a coding request may follow); after the word peerlink they are the message's", async () => {
    expect((await fast(ali, "message sara/payments: hi\nalso fix the build")).handled).toBe(false);
    // Codex gives a paste as raw text: "peerlink message sara: ..." (the hook says the word peerlink was typed).
    const r = await fast(ali, `message sara/payments: ${lines(3)}`, true);
    expect(r.handled).toBe(true);
    expect(r.say).toMatch(/^Sent\./);
    const e = await payments.waitEvent((x) => x.content === lines(3));
    expect(e.content).toBe(lines(3));
  }, 30_000);

  it("the model path (every agent): over 64 KB the command tool offers one file too", async () => {
    await ali.signal({ event: "Stop" });
    await ali.signal({ event: "UserPromptSubmit", user_typed: true });
    const r = await cmd(ali, `message sara/payments: ${lines(1028)}`);
    expect(r.data.status).toBe("needs_confirmation");
    expect(String(r.data.say)).toMatch(/^This text is 80 KB, 1,028 lines, more than one message can carry/);
  }, 30_000);
});
