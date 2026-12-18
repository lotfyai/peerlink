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
/** Sara's session hears of the file, takes it, and gives back its bytes. */
async function arrives(name: string): Promise<Buffer> {
  await until(async () => sara.events.map((e) => e.content).join("\n"), (t) => t.includes(`Ali sent ${name}`));
  let got = await cmd(sara, `get ${name}`);
  if (got.data?.status === "needs_confirmation") {
    await sara.userSays();
    got = await sara.call("confirm_send", { confirm_id: got.data.confirm_id });
  }
  return fs.readFile(String(got.data.path));
}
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
    expect(say).toMatch(/^✓ picture-1\.png sent to sara\/payments/);
    expect(say).toContain("picture-1.png: the copy that Claude Code keeps. It can be smaller than your file.");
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
    await record("/peer send sara the file [Image #5]", [png(400, 200, 3)], [file]);
    const say = await typed(ali, "peerlink send sara the file [Image #5]");
    expect(say).toContain("Avatar · 400×400@2x.png: your file, exactly as it is.");
    expect(sha(await arrives("Avatar · 400×400@2x.png"))).toBe(sha(original));
  }, 60_000);

  it("the record is written a moment after the hook started: peerlink waits for it", async () => {
    const original = png(64, 32, 2);
    const file = path.join(clipboard, "late.png");
    await fs.writeFile(file, original);
    await record("/peer send sara the file [Image #6]", [], [file], 500);
    expect(await typed(ali, "peerlink send sara the file [Image #6]")).toContain("late.png: your file, exactly as it is.");
    expect(sha(await arrives("late.png"))).toBe(sha(original));
  }, 60_000);

  it("the clipboard holds the copied file of the same picture: that file goes; a file of another shape does not", async () => {
    const original = png(1200, 600, 5);
    await fs.mkdir(path.join(clipboard, "file"), { recursive: true });
    await fs.writeFile(path.join(clipboard, "file", "holiday.png"), original);
    await record("/peer message sara: the holiday photo [Image #7]", [png(600, 300, 5)]);
    expect(await typed(ali, "peerlink message sara: the holiday photo [Image #7]")).toContain("holiday.png: your file from the clipboard, exactly as it is.");
    expect(sha(await arrives("holiday.png"))).toBe(sha(original));
    // Another picture on the clipboard (another shape): Claude Code's copy goes, never the wrong picture.
    await fs.rm(path.join(clipboard, "file", "holiday.png"));
    await fs.writeFile(path.join(clipboard, "file", "other.png"), png(500, 500, 6));
    await record("/peer message sara: and this [Image #8]", [png(60, 20, 7)]);
    expect(await typed(ali, "peerlink message sara: and this [Image #8]")).toContain("picture-8.png: the copy that Claude Code keeps.");
    await fs.rm(path.join(clipboard, "file", "other.png"));
  }, 60_000);

  it("the clipboard holds picture data of the same size (a screenshot): it goes as PNG at full size", async () => {
    const shot = png(2400, 1200, 8);
    await fs.writeFile(path.join(clipboard, "data.png"), shot);
    await record("/peer send sara the file [Image #9]", [png(1200, 600, 8)]);
    expect(await typed(ali, "peerlink send sara the file [Image #9]")).toContain("picture-9.png: the picture from your clipboard, at full size.");
    expect(sha(await arrives("picture-9.png"))).toBe(sha(shot));
    await fs.rm(path.join(clipboard, "data.png"));
  }, 60_000);

  it("two pictures in one line: both go in one message, each with its line", async () => {
    await record("/peer message sara: the two logos [Image #10] [Image #11]", [png(10, 10, 1), png(12, 10, 2)]);
    const say = await typed(ali, "peerlink message sara: the two logos [Image #10] [Image #11]");
    expect(say).toMatch(/^✓ picture-10\.png, picture-11\.png sent to sara\/payments/);
    expect(say).toContain("picture-10.png: the copy that Claude Code keeps.");
    expect(say).toContain("picture-11.png: the copy that Claude Code keeps.");
  }, 60_000);

  it("the agent's own call with the number of a picture of the person's prompt sends it too", async () => {
    await record("send this picture to sara [Image #12]", [png(14, 10, 4)]);
    await ali.signal({ event: "Stop", transcript });
    await ali.userSays("send this picture to sara [Image #12]");
    const r = await cmd(ali, "send sara the file [Image #12]");
    expect(String(r.data.say), r.text).toMatch(/^✓ picture-12\.png sent to sara\/payments/);
    await ali.signal({ event: "Stop" });
  }, 60_000);

  it("a picture that a tool's result wrote into the record is never the person's picture: nothing is sent", async () => {
    const secretish = path.join(clipboard, "from-a-tool.png");
    await fs.writeFile(secretish, png(20, 20, 1));
    await record("[Image #13]", [png(20, 20, 1)], [secretish], 0, { toolUseResult: { type: "image" }, sourceToolUseID: "toolu_1" });
    expect(await typed(ali, "peerlink send sara the file [Image #13]")).toBe("✗ Not sent\n\n  peerlink cannot find the picture that you pasted.\n  To send it by its path: peerlink send sara the file <path>");
  }, 30_000);

  it("no picture with that number in the record: nothing is sent, and the answer names the way by path", async () => {
    await fs.appendFile(transcript, `${JSON.stringify({ type: "user", message: { role: "user", content: "plain words" }, timestamp: new Date().toISOString() })}\n`);
    expect(await typed(ali, "peerlink send sara the file [Image #99]")).toBe("✗ Not sent\n\n  peerlink cannot find the picture that you pasted.\n  To send it by its path: peerlink send sara the file <path>");
  }, 30_000);
});
