// A pasted or dragged picture ("[Image #N]" in the line) goes with the message: the person's own file when Claude Code's
// record names it, else the clipboard when it holds the same picture, else Claude Code's own copy. The answer says which
// one went. Real helpers, a local relay, and the real prompt hook (signal.mjs), as Claude Code runs it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { deflateSync, crc32 } from "node:zlib";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";
import { pictureSize, samePicture } from "../src/pictures.ts";

let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];
const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
/** Claude Code's conversation id in these tests. */
const CONV = "conv-pictures";

/** A real PNG of w x h pixels, one colour. */
function png(w: number, h: number, shade: number): Buffer {
  const chunk = (kind: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(kind, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, shade)]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

let config: string;
/** Claude Code's record of the conversation (the hook's transcript_path). */
let transcript: string;
let clipboard: string;
let ali: Peer, sara: Peer;
let aliHome: string;

/** A line that the person types (the real hook, as Claude Code runs it): what the hook says back. */
async function typed(p: Peer, prompt: string): Promise<string> {
  await p.signal({ event: "Stop" });
  const out = await new Promise<string>((res) => {
    const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "UserPromptSubmit"], { env: { ...process.env, PEERLINK_HOME: p.home, CLAUDE_PID: String(process.pid), PEERLINK_TEST_CLAUDE_ARGS: ""}, stdio: ["pipe", "pipe", "ignore"] });
    let o = "";
    child.stdout.on("data", (d) => (o += d));
    child.stdin.end(JSON.stringify({ session_id: CONV, transcript_path: transcript, hook_event_name: "UserPromptSubmit", prompt }));
    child.on("exit", () => res(o));
  });
  if (!out.trim()) return "";
  const o = JSON.parse(out) as { stopReason?: string; systemMessage?: string; reason?: string };
  return o.stopReason ?? o.systemMessage ?? o.reason ?? "";
}
const cmd = async (p: Peer, args: string) => p.call("command", { args });
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v).slice(0, 400)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
/** Sara's session hears of the file, her helper takes it with the message, and the test gives back its bytes. */
async function arrives(name: string, before = 0): Promise<Buffer> {
  await until(async () => sara.events.map((e) => e.content).join("\n"), (t) => t.includes(`Ali sent ${name}`));
  const kept = await until(async () => (await keptAs(name)), (l) => l.length > before && l.at(-1)!.state === "downloaded", 20_000);
  return fs.readFile(String(kept.at(-1)!.path));
}
/** Sara's received files with this name, oldest first. */
const keptAs = async (name: string): Promise<Array<{ name: string; state: string; path?: string }>> => ((JSON.parse(await fs.readFile(path.join(sara.home, "state.json"), "utf8")) as { files_in?: Array<{ name: string; state: string; path?: string }> }).files_in ?? []).filter((f) => f.name === name);
let prompts = 0;
/**
 * The entries that Claude Code writes for one prompt with pictures, in its own form: the prompt with a picture block for
 * each picture (`copies`), and an entry of its own (isMeta) for each picture from a file (`sources`). `later`: written that
 * many ms after now (Claude Code writes its record a moment after the hook started).
 */
async function record(prompt: string, copies: Buffer[], sources: string[] = [], later = 0, extra: Record<string, unknown> = {}): Promise<void> {
  const promptId = `prompt-${++prompts}`;
  const base = { parentUuid: null, isSidechain: false, cwd: config, sessionId: CONV, promptId, timestamp: new Date().toISOString(), entrypoint: "cli", gitBranch: "main" };
  const lines = [
    { ...base, type: "user", ...extra, message: { role: "user", content: [{ type: "text", text: prompt }, ...copies.map((b) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: b.toString("base64") } }))] } },
    ...sources.map((x) => ({ ...base, type: "user", isMeta: true, ...extra, message: { role: "user", content: [{ type: "text", text: `[Image: source: ${x}]` }] } })),
  ];
  const write = () => fs.appendFile(transcript, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  if (later) setTimeout(() => void write(), later);
  else await write();
}

beforeAll(async () => {
  relay = await startRelay();
  config = await fs.mkdtemp(path.join(os.tmpdir(), "pl-pictures-claude-"));
  transcript = path.join(config, `${CONV}.jsonl`);
  await fs.writeFile(transcript, `${JSON.stringify({ type: "user", message: { role: "user", content: "hello" }, timestamp: new Date().toISOString() })}\n`);
  // (Outside Claude Code's folder: a file there is never sent.)
  clipboard = await fs.mkdtemp(path.join(os.tmpdir(), "pl-pictures-clipboard-"));
  aliHome = await newHome("pcali");
  const saraHome = await newHome("pcsara");
  homes.push(aliHome, saraHome);
  initIdentity(aliHome, relay.url, "Ali");
  initIdentity(saraHome, relay.url, "Sara");
  const project = async (h: string, name: string) => {
    const d = path.join(`${h}-projects`, name);
    await fs.mkdir(d, { recursive: true });
    return d;
  };
  // The fake clipboard: a copied file (clipboard/file/<name>) or picture data (clipboard/data.png), when the test puts one there.
  await fs.mkdir(clipboard, { recursive: true });
  ali = await startPeer(aliHome, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: await project(aliHome, "ali-app"), CLAUDE_CODE_SESSION_ID: CONV, PEERLINK_TEST_CLIPBOARD: JSON.stringify({ dir: clipboard }) });
  sara = await startPeer(saraHome, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: await project(saraHome, "payments") });
  peers.push(ali, sara);
  const inv = await cmd(ali, "invite sara");
  expect((await cmd(sara, `accept ${String(inv.data.link)}`)).isError).toBe(false);
  await shareBoth(ali, "sara", sara, "ali");
  await until(() => cmd(ali, "status").then((r) => String(r.data.say)), (s) => /You can write to: +sara\/payments/.test(s));
}, 180_000);

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) {
    await fs.rm(h, { recursive: true, force: true });
    await fs.rm(`${h}-projects`, { recursive: true, force: true });
  }
  await fs.rm(config, { recursive: true, force: true });
  await fs.rm(clipboard, { recursive: true, force: true });
});

describe("the size of a picture, to tell whether two are the same picture", () => {
  it("reads PNG sizes, and a smaller copy of the same shape is the same picture", () => {
    expect(pictureSize(png(40, 20, 1))).toEqual({ w: 40, h: 20 });
    expect(samePicture({ w: 4000, h: 2000 }, { w: 2000, h: 1000 })).toBe(true);
    expect(samePicture({ w: 4000, h: 2000 }, { w: 2000, h: 1001 })).toBe(true);
    expect(samePicture({ w: 4000, h: 2000 }, { w: 2000, h: 1500 })).toBe(false);
    expect(samePicture({ w: 100, h: 100 }, { w: 200, h: 200 })).toBe(false);
    expect(samePicture(null, { w: 1, h: 1 })).toBe(false);
  });
});

describe("a picture in a message is sent", () => {
  it("only Claude Code's copy is in the record (a picture pasted as data): it goes, and the answer says that it is the copy", async () => {
    const copy = png(30, 20, 9);
    await record("/peer message sara: add this image beside the html file [Image #1]", [copy]);
    const say = await typed(ali, "peerlink message sara: add this image beside the html file [Image #1]");
    expect(say).toBe("✓ Sent to sara/payments\n\n  With 1 picture.\n  The picture went as Claude Code's copy: it can be smaller.");
    expect(sha(await arrives("picture-1.png"))).toBe(sha(copy));
    // The text goes with it, without the mark of the picture.
    const line = sara.events.map((e) => e.content).find((t) => t.includes("Ali sent picture-1.png")) ?? "";
    expect(line).toContain("add this image beside the html file");
    expect(line).not.toContain("[Image #");
  }, 60_000);

  it("Claude Code's record names the dragged file ([Image: source: <path>]): that file goes byte for byte, with its own name", async () => {
    const original = png(800, 400, 3);
    const file = path.join(clipboard, "Avatar · 400×400@2x.png");
    await fs.writeFile(file, original);
    await record("/peer message sara: [Image #5]", [png(400, 200, 3)], [file]);
    const say = await typed(ali, "peerlink message sara: [Image #5]");
    expect(say).toBe("✓ Sent to sara/payments\n\n  With 1 picture.");
    expect(sha(await arrives("Avatar · 400×400@2x.png"))).toBe(sha(original));
  }, 60_000);

  it("the record is written a moment after the hook started: peerlink waits for it", async () => {
    const original = png(64, 32, 2);
    const file = path.join(clipboard, "late.png");
    await fs.writeFile(file, original);
    await record("/peer message sara: [Image #6]", [], [file], 500);
    expect(await typed(ali, "peerlink message sara: [Image #6]")).toBe("✓ Sent to sara/payments\n\n  With 1 picture.");
    expect(sha(await arrives("late.png"))).toBe(sha(original));
  }, 60_000);

  it("the clipboard holds the copied file of the same picture: that file goes; a file of another shape does not", async () => {
    const original = png(1200, 600, 5);
    await fs.mkdir(path.join(clipboard, "file"), { recursive: true });
    await fs.writeFile(path.join(clipboard, "file", "holiday.png"), original);
    await record("/peer message sara: the holiday photo [Image #7]", [png(600, 300, 5)]);
    expect(await typed(ali, "peerlink message sara: the holiday photo [Image #7]")).toBe("✓ Sent to sara/payments\n\n  With 1 picture.");
    expect(sha(await arrives("holiday.png"))).toBe(sha(original));
    // Another picture on the clipboard (another shape): Claude Code's copy goes, never the wrong picture.
    await fs.rm(path.join(clipboard, "file", "holiday.png"));
    await fs.writeFile(path.join(clipboard, "file", "other.png"), png(500, 500, 6));
    await record("/peer message sara: and this [Image #8]", [png(60, 20, 7)]);
    expect(await typed(ali, "peerlink message sara: and this [Image #8]")).toContain("The picture went as Claude Code's copy: it can be smaller.");
    await fs.rm(path.join(clipboard, "file", "other.png"));
  }, 60_000);

  it("the clipboard holds picture data of the same size (a screenshot): it goes as PNG at full size", async () => {
    const shot = png(2400, 1200, 8);
    await fs.writeFile(path.join(clipboard, "data.png"), shot);
    await record("/peer message sara: [Image #9]", [png(1200, 600, 8)]);
    expect(await typed(ali, "peerlink message sara: [Image #9]")).toBe("✓ Sent to sara/payments\n\n  With 1 picture.");
    expect(sha(await arrives("picture-9.png"))).toBe(sha(shot));
    await fs.rm(path.join(clipboard, "data.png"));
  }, 60_000);

  it("two pictures in one line: both go in one message, each with its line", async () => {
    await record("/peer message sara: the two logos [Image #10] [Image #11]", [png(10, 10, 1), png(12, 10, 2)]);
    const say = await typed(ali, "peerlink message sara: the two logos [Image #10] [Image #11]");
    expect(say).toBe("✓ Sent to sara/payments\n\n  With 2 pictures.\n  The pictures went as Claude Code's copy: it can be smaller.");
  }, 60_000);

  it("the agent's own call with the number of a picture of the person's prompt sends it too", async () => {
    await record("send this picture to sara [Image #12]", [png(14, 10, 4)]);
    await ali.signal({ event: "Stop", transcript });
    await ali.userSays("send this picture to sara [Image #12]");
    const r = await cmd(ali, "message sara: [Image #12]");
    expect(String(r.data.say), r.text).toMatch(/^✓ Sent to sara\/payments\n\n  With 1 picture\./);
    await ali.signal({ event: "Stop" });
  }, 60_000);

  it("a picture that a tool's result wrote into the record is never the person's picture: nothing is sent", async () => {
    const secretish = path.join(clipboard, "from-a-tool.png");
    await fs.writeFile(secretish, png(20, 20, 1));
    await record("[Image #13]", [png(20, 20, 1)], [secretish], 0, { toolUseResult: { type: "image" }, sourceToolUseID: "toolu_1" });
    expect(await typed(ali, "peerlink message sara: [Image #13]")).toBe("○ Sending with the picture\n\n  The result shows at your next prompt.");
    // (Its wait ends before the next test: a waiting line never takes the picture of a later line.)
    await until(() => typed(ali, "peerlink status"), (t) => t.includes("[Image #13] is not in this session"), 30_000);
  }, 30_000);

  it("no picture with that number in the record: nothing is sent, and the answer names the way by path", async () => {
    await fs.appendFile(transcript, `${JSON.stringify({ type: "user", message: { role: "user", content: "plain words" }, timestamp: new Date().toISOString() })}\n`);
    expect(await typed(ali, "peerlink message sara: [Image #99]")).toBe("○ Sending with the picture\n\n  The result shows at your next prompt.");
    // (Its wait ends before the next test: a waiting line never takes the picture of a later line.)
    await until(() => typed(ali, "peerlink status"), (t) => t.includes("[Image #99] is not in this session"), 30_000);
  }, 30_000);

  /** Claude Code's record of a slash command of its module: the command's own entry, and the picture's entry of its own. */
  async function slashRecord(command: string, args: string, source: string | null, copies: Buffer[] = []): Promise<void> {
    const base = { parentUuid: null, isSidechain: false, cwd: config, sessionId: CONV, timestamp: new Date().toISOString(), entrypoint: "cli" };
    const lines: Array<Record<string, unknown>> = [
      { ...base, promptId: `slash-${++prompts}`, type: "user", message: { role: "user", content: `<command-name>/${command}</command-name>\n<command-message>${command}</command-message>\n<command-args>${args}</command-args>` } },
      { ...base, type: "system", subtype: "local_command", content: "<local-command-stdout>…</local-command-stdout>" },
      ...(source ? [{ ...base, promptId: `slash-meta-${prompts}`, type: "user", isMeta: true, message: { role: "user", content: [{ type: "text", text: `[Image: source: ${source}]` }] } }] : []),
      ...(copies.length ? [{ ...base, promptId: `slash-copy-${prompts}`, type: "user", isMeta: true, message: { role: "user", content: copies.map((b) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: b.toString("base64") } })) } }] : []),
    ];
    await fs.appendFile(transcript, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  }

  it("the module's slash command: the picture's entry comes 800 ms after the command started; peerlink waits for it", async () => {
    const original = png(70, 30, 3);
    const file = path.join(clipboard, "Avatar · late.png");
    await fs.writeFile(file, original);
    setTimeout(() => void slashRecord("peer-message", "sara: the avatar [Image #20]", file), 800);
    expect(await typed(ali, "peerlink message sara: the avatar [Image #20]")).toBe("✓ Sent to sara/payments\n\n  With 1 picture.");
    expect(sha(await arrives("Avatar · late.png"))).toBe(sha(original));
  }, 60_000);

  it("the owner's line, a reply: Claude Code writes the picture only after the command answered; it goes then, and the result waits for the next prompt", async () => {
    await cmd(sara, "message ali: can you make the landing page?");
    await ali.waitEvent((e) => e.meta.kind === "peer" && e.content.includes("landing page"), 30_000);
    await ali.signal({ event: "Stop" });
    const original = png(400, 400, 6);
    const file = path.join(clipboard, "Avatar · 400×400@2x.png");
    await fs.writeFile(file, original);
    const line = "peerlink reply sara: i wanna you build simple landing page with this avatar [Image #2]";
    const before = (await keptAs("Avatar · 400×400@2x.png")).length;
    const said = await typed(ali, line);
    expect(said).toBe("○ Sending with the picture\n\n  The result shows at your next prompt.");
    // (Now Claude Code writes the record of the command, and then the picture's entry.)
    await slashRecord("peer-reply", "sara: i wanna you build simple landing page with this avatar [Image #2]", file);
    expect(sha(await arrives("Avatar · 400×400@2x.png", before))).toBe(sha(original));
    const text = [...sara.events.map((e) => e.content)].reverse().find((t: string) => t.includes("Ali sent Avatar · 400×400@2x.png")) ?? "";
    expect(text).toContain("i wanna you build simple landing page with this avatar");
    await until(() => typed(ali, "peerlink status"), (t) => t.includes("✓ Sent to sara/payments"), 15_000);
  }, 60_000);

  it("a picture that never comes: the answer at the next prompt names the picture and the new way", async () => {
    const said = await typed(ali, "peerlink message sara: this one [Image #31]");
    expect(said).toBe("○ Sending with the picture\n\n  The result shows at your next prompt.");
    const st = await until(() => typed(ali, "peerlink status"), (t) => t.includes("[Image #31]"), 30_000);
    // (A line taken back from the history of another session: this session never had that picture.)
    expect(st).toContain("✗ Not sent\n\n    [Image #31] is not in this session. Paste the picture again.");
    expect(st).not.toMatch(/send .* the file|@<path>/);
  }, 60_000);

  it("a screenshot: its name holds a narrow no-break space, ' · ', '×' and '@2x'; the path is read exactly, and its bytes are taken at once", async () => {
    const shot = png(90, 45, 2);
    const name = "Screenshot 2026-12-18 at 9.57.16\u202fPM · 400×400@2x.png";
    const file = path.join(clipboard, "TemporaryItems", "NSIRD_screencaptureui_test", name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, shot);
    const before = (await keptAs(name)).length;
    expect(await typed(ali, "peerlink message sara: the screen [Image #1]")).toBe("○ Sending with the picture\n\n  The result shows at your next prompt.");
    await slashRecord("peer-message", "sara: the screen [Image #1]", file);
    expect(sha(await arrives(name, before))).toBe(sha(shot));
  }, 60_000);

  it("two pictures in one line and one of them is not in the record: nothing is sent, and the answer names the pictures", async () => {
    await record("/peer message sara: both [Image #40] [Image #41]", [png(11, 11, 1)]);
    const said = await typed(ali, "peerlink message sara: both [Image #40] [Image #41]");
    expect(said).toBe("○ Sending with the picture\n\n  The result shows at your next prompt.");
    const st = await until(() => typed(ali, "peerlink status"), (t) => t.includes("[Image #41]"), 30_000);
    expect(st).toContain("not in this session. Paste the pictures again.");
    expect(sara.events.map((e) => e.content).join("\n")).not.toContain("both");
  }, 60_000);
});
