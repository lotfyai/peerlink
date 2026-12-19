// A file is part of a message, in both directions, the way a person gives a picture or a file to their own agent in a
// prompt. Real helpers, a local relay, and the real prompt hook (signal.mjs) for the person's typed lines. The receiver's
// agent reads the message (read_held) and gets each file with it: a picture as an image block, a text file as a text
// block, and the place where the exact file is kept.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { deflateSync, crc32 } from "node:zlib";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";

let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];
const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
const CONV = "conv-files-in-messages";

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

let config: string;
let transcript: string;
let outside: string;
let ali: Peer, sara: Peer, asks: Peer, mine: Peer;
let aliProject: string;
let saraCode: string;

async function typed(p: Peer, prompt: string): Promise<string> {
  await p.signal({ event: "Stop" });
  const out = await new Promise<string>((res) => {
    const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "UserPromptSubmit"], { env: { ...process.env, PEERLINK_HOME: p.home, CLAUDE_PID: String(process.pid), PEERLINK_TEST_CLAUDE_ARGS: "" }, stdio: ["pipe", "pipe", "ignore"] });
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
let prompts = 0;
async function record(prompt: string, copies: Buffer[]): Promise<void> {
  const base = { parentUuid: null, isSidechain: false, cwd: config, sessionId: CONV, promptId: `prompt-${++prompts}`, timestamp: new Date().toISOString(), entrypoint: "cli" };
  const line = { ...base, type: "user", message: { role: "user", content: [{ type: "text", text: prompt }, ...copies.map((b) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: b.toString("base64") } }))] } };
  await fs.appendFile(transcript, `${JSON.stringify(line)}\n`);
}

type Block = { type: string; text?: string; data?: string; mimeType?: string };
/** The newest message from Ali in this session, as the agent reads it: the JSON and every block of the result. */
async function readNewest(p: Peer, has: string): Promise<{ item: Record<string, unknown>; blocks: Block[] }> {
  const e = await p.waitEvent((x) => x.meta.kind === "peer" && x.content.includes(has), 30_000);
  const r = (await p.client.callTool({ name: "read_held", arguments: { id: e.meta.msg_id } })) as { content: Block[]; isError?: boolean };
  expect(r.isError, JSON.stringify(r.content).slice(0, 400)).toBeFalsy();
  const list = JSON.parse(String(r.content[0]!.text)) as Array<Record<string, unknown>>;
  return { item: list.at(-1)!, blocks: r.content.slice(1) };
}

beforeAll(async () => {
  relay = await startRelay();
  config = await fs.mkdtemp(path.join(os.tmpdir(), "pl-fim-claude-"));
  transcript = path.join(config, `${CONV}.jsonl`);
  await fs.writeFile(transcript, `${JSON.stringify({ type: "user", message: { role: "user", content: "hello" }, timestamp: new Date().toISOString() })}\n`);
  outside = await fs.mkdtemp(path.join(os.tmpdir(), "pl-fim-desktop-"));
  const aliHome = await newHome("fimali");
  const saraHome = await newHome("fimsara");
  homes.push(aliHome, saraHome);
  initIdentity(aliHome, relay.url, "Ali");
  saraCode = initIdentity(saraHome, relay.url, "Sara");
  const project = async (h: string, name: string) => {
    const d = path.join(`${h}-projects`, name);
    await fs.mkdir(d, { recursive: true });
    return d;
  };
  aliProject = await project(aliHome, "ali-app");
  await fs.mkdir(path.join(aliProject, "docs"), { recursive: true });
  await fs.mkdir(path.join(aliProject, "src"), { recursive: true });
  await fs.writeFile(path.join(aliProject, "docs", "notes.md"), "# Release notes\n\nAll payment tests are green.\n");
  await fs.writeFile(path.join(aliProject, "src", "app.ts"), "export const x = 1;\n");
  ali = await startPeer(aliHome, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: aliProject, CLAUDE_CODE_SESSION_ID: CONV, PEERLINK_TEST_CLIPBOARD: JSON.stringify({ dir: outside }) });
  sara = await startPeer(saraHome, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: await project(saraHome, "payments") });
  asks = await startPeer(saraHome, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: await project(saraHome, "careful") });
  mine = await startPeer(saraHome, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: await project(saraHome, "mine") });
  peers.push(ali, sara, asks, mine);
  const inv = await cmd(ali, "invite sara");
  expect((await cmd(sara, `accept ${String(inv.data.link)}`)).isError).toBe(false);
  // (Ali's own row for Sara is the last one set: "Always allow".)
  // (Sara's session "mine" takes Ali as "It's me": her own other computer, in this test.)
  // (Typed by the person, as the hook hands it over; a person is asked first whether that contact is really them.)
  const said = async (args: string): Promise<string> => String(((await mine.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string }).say);
  let me = await said("share with ali it's me");
  if (!/is you in this session/.test(me)) me = await said("yes");
  expect(me).toContain("is you in this session");
  await shareBoth(ali, "sara", asks, "ali", "ask first");
  await shareBoth(ali, "sara", sara, "ali");
  await until(() => cmd(ali, "status").then((r) => String(r.data.say)), (s) => /sara\/payments/.test(s) && /sara\/careful/.test(s) && /sara\/mine/.test(s));
}, 180_000);

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) {
    await fs.rm(h, { recursive: true, force: true });
    await fs.rm(`${h}-projects`, { recursive: true, force: true });
    // (The folder of received files of a test home: beside it, lib.mjs receivedHome.)
    await fs.rm(path.join(path.dirname(h), `peerlink-received-${createHash("sha256").update(path.resolve(h)).digest("hex").slice(0, 8)}`), { recursive: true, force: true });
  }
  await fs.rm(config, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

describe("a file goes with its message, and the receiver's agent sees it", () => {
  it("(a) the owner's line with a pasted picture: the agent gets an image block with the exact bytes, and the place of the file", async () => {
    const copy = png(30, 20, 9);
    await record("/peer message sara: add this image beside html file [Image #1]", [copy]);
    const say = await typed(ali, "peerlink message sara/payments: add this image beside html file [Image #1]");
    expect(say).toBe("✓ Sent to sara/payments\n\n  With 1 picture (Claude Code's copy: it can be smaller).");
    const { item, blocks } = await readNewest(sara, "add this image beside html file");
    const image = blocks.find((b) => b.type === "image");
    expect(image?.mimeType).toBe("image/png");
    expect(Buffer.from(String(image?.data), "base64").equals(copy)).toBe(true);
    const where = blocks.find((b) => b.type === "text" && /^picture-1\.png \(\d+ bytes\) is at /.test(String(b.text)));
    const file = String(where?.text).replace(/^picture-1\.png \(\d+ bytes\) is at /, "");
    expect((await fs.readFile(file)).equals(copy)).toBe(true);
    // Never inside peerlink's own folder (its keys), and never in the project.
    expect(file.startsWith(sara.home)).toBe(false);
    expect(item.files).toEqual([{ name: "picture-1.png", size: copy.length, at: file }]);
    expect(String(item.text)).not.toContain("[Image #");
  }, 60_000);

  it("(b) a text file marked with @: a text block with its exact content", async () => {
    const say = await typed(ali, "peerlink message sara/payments: notes @docs/notes.md");
    expect(say).toMatch(/^✓ Sent to sara\/payments\n\n  With notes\.md \(46 bytes\)\./);
    const { blocks } = await readNewest(sara, "Ali sent notes.md");
    expect(blocks.find((b) => b.type === "text" && String(b.text).startsWith("File notes.md"))?.text).toBe("File notes.md (46 bytes):\n# Release notes\n\nAll payment tests are green.\n");
    expect(blocks.some((b) => /^notes\.md \(46 bytes\) is at \//.test(String(b.text)))).toBe(true);
  }, 60_000);

  it("(c) a relative path that is only named in a sentence attaches nothing", async () => {
    const say = await typed(ali, "peerlink message sara/payments: look at src/app.ts");
    expect(say).toMatch(/^✓ Sent to sara\/payments/);
    expect(say).not.toContain("With ");
    const e = await sara.waitEvent((x) => x.meta.kind === "peer" && x.content.includes("look at src/app.ts"), 30_000);
    expect(e.meta.files).toBeUndefined();
  }, 60_000);

  it("(d) a dragged absolute path with spaces attaches", async () => {
    const f = path.join(outside, "My Shot 1.png");
    await fs.writeFile(f, png(12, 8, 2));
    const say = await typed(ali, `peerlink message sara/payments: the screen ${f.replace(/ /g, "\\ ")}`);
    expect(say).toMatch(/^✓ Sent to sara\/payments\n\n  With My Shot 1\.png \(\d+ bytes\)\./);
    const { blocks } = await readNewest(sara, "Ali sent My Shot 1.png");
    expect(blocks.some((b) => b.type === "image")).toBe(true);
  }, 60_000);

  it("(e) Ask first: nothing is taken before the yes; the question names the file and its size", async () => {
    const say = await typed(ali, "peerlink message sara/careful: the plan @docs/notes.md");
    expect(say).toMatch(/^✓ Sent to sara\/careful/);
    const e = await asks.waitEvent((x) => x.meta.kind === "peer" && x.meta.access === "wait", 30_000);
    const st = JSON.parse(await fs.readFile(path.join(asks.home, "state.json"), "utf8")) as { files_in?: Array<{ msg_id: string }> };
    expect((st.files_in ?? []).filter((f) => f.msg_id === e.meta.msg_id)).toEqual([]);
    const screen = String(((await asks.signal({ event: "RunCommand", args: "inbox", prefixed: true })) as { say?: string }).say);
    expect(screen).toContain("File: notes.md (46 bytes, text). Taken only after your yes.");
    asks.events.length = 0;
    await asks.signal({ event: "RunCommand", args: "yes", prefixed: true });
    const after = await asks.waitEvent((x) => x.meta.access === "yes", 15_000);
    await asks.signal({ event: "Stop" });
    const r = (await asks.client.callTool({ name: "read_held", arguments: { id: after.meta.msg_id } })) as { content: Block[] };
    expect(r.content.some((b) => b.type === "text" && String(b.text).startsWith("File notes.md (46 bytes):\n# Release notes"))).toBe(true);
  }, 90_000);

  it("(f) each removed file command answers with the new way, and does nothing", async () => {
    for (const line of ["send sara the file docs/notes.md", "send the file docs/notes.md to sara", "file sara: docs/notes.md"])
      expect(String((await cmd(ali, line)).data.say), line).toMatch(/^Files go with a message now\n\n  To send one: peerlink message sara: here it is @/);
    for (const line of ["files", "files off sara", "files on sara", "stop files from sara", "allow files from sara", "get notes.md", "save notes.md as x.md", "read notes.md"])
      expect(String((await cmd(sara, line)).data.say), line).toMatch(/^Files come with their message now/);
  }, 60_000);

  it("(g) a 5 MB picture, a PDF, a zip, a docx, a video and a program: every kind travels; each gets the line with its place", async () => {
    const big = Buffer.concat([png(10, 10, 1), randomBytes(5_000_000)]);
    const kinds: Record<string, Buffer> = {
      "big.png": big,
      "plan.pdf": Buffer.from("%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n"),
      "site.zip": Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), randomBytes(200)]),
      "offer.docx": Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), randomBytes(300)]),
      "demo.mp4": Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), randomBytes(400)]),
      "tool.bin": Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), randomBytes(500)]),
    };
    for (const [n, b] of Object.entries(kinds)) await fs.writeFile(path.join(aliProject, n), b, { mode: n === "tool.bin" ? 0o755 : 0o644 });
    const say = await typed(ali, `peerlink message sara/payments: all kinds ${Object.keys(kinds).map((n) => `@${n}`).join(" ")}`);
    expect(say).toBe("✓ Sent to sara/payments\n\n  With 6 files: big.png, plan.pdf, site.zip, offer.docx, demo.mp4, tool.bin.");
    const { blocks } = await readNewest(sara, "Ali sent big.png");
    // (A picture over 3 MB: the line only, no image block.)
    expect(blocks.filter((b) => b.type === "image")).toEqual([]);
    expect(blocks.length).toBe(6);
    for (const [n, b] of Object.entries(kinds)) {
      const line = blocks.find((x) => String(x.text).startsWith(`${n} (`));
      expect(line, `${n}: ${blocks.map((x) => x.text).join(" | ")}`).toBeDefined();
      const at = String(line?.text).replace(/^.* is at /, "");
      expect((await fs.readFile(at)).equals(b), n).toBe(true);
      // (Kept with no executable bit: nothing runs it.)
      expect((await fs.stat(at)).mode & 0o111, n).toBe(0);
    }
  }, 120_000);

  it("one line with two pictures, a text file and a PDF: two image blocks, one text block, four lines with the place", async () => {
    const one = png(16, 8, 3);
    const two = png(18, 8, 4);
    await fs.writeFile(path.join(aliProject, "spec.pdf"), "%PDF-1.4\n%%EOF\n");
    await record("/peer message sara: the set [Image #2] [Image #3] @docs/notes.md @spec.pdf", [one, two]);
    const say = await typed(ali, "peerlink message sara/payments: the set [Image #2] [Image #3] @docs/notes.md @spec.pdf");
    expect(say).toBe("✓ Sent to sara/payments\n\n  With 2 pictures (Claude Code's copies: they can be smaller) and 2 files.");
    const { blocks } = await readNewest(sara, "the set");
    const images = blocks.filter((b) => b.type === "image").map((b) => Buffer.from(String(b.data), "base64"));
    expect(images.length).toBe(2);
    expect(images.some((b) => b.equals(one)) && images.some((b) => b.equals(two))).toBe(true);
    expect(blocks.filter((b) => b.type === "text" && String(b.text).startsWith("File notes.md (46 bytes):")).length).toBe(1);
    const places = blocks.filter((b) => / is at \//.test(String(b.text)));
    expect(places.length).toBe(4);
    const sent: Record<string, Buffer> = { "picture-2.png": one, "picture-3.png": two, "notes.md": await fs.readFile(path.join(aliProject, "docs", "notes.md")), "spec.pdf": await fs.readFile(path.join(aliProject, "spec.pdf")) };
    for (const [n, b] of Object.entries(sent)) {
      const at = String(places.find((x) => String(x.text).startsWith(`${n} (`))?.text).replace(/^.* is at /, "");
      expect((await fs.readFile(at)).equals(b), n).toBe(true);
    }
  }, 90_000);

  it("the agent's own files argument: a message with a text file, a PDF and a zip goes as one message", async () => {
    await ali.userSays("send sara the notes, the spec and the site");
    const r = await ali.call("send_message", { contact_id: saraCode, user_words: "sara", text: "here they are", files: ["docs/notes.md", "spec.pdf", "site.zip"], session: "payments" });
    expect(String(r.data.say), r.text).toMatch(/^✓ Sent to sara\/payments\n\n  With notes\.md \(46 bytes\), spec\.pdf \(\d+ bytes\), site\.zip \(\d+ bytes\)\.$/);
    await ali.signal({ event: "Stop" });
    const { item, blocks } = await readNewest(sara, "here they are");
    expect((item.files as unknown[]).length).toBe(3);
    expect(blocks.filter((b) => / is at \//.test(String(b.text))).length).toBe(3);
    expect(blocks.some((b) => String(b.text).startsWith("File notes.md (46 bytes):"))).toBe(true);
  }, 60_000);

  it("a secret file named with no mark stays words; with the person's own @ mark it goes; a turn that a message started sends neither", async () => {
    // (A short folder: a long random one in the text would look like a key to the check of the text.)
    const keys = await fs.mkdtemp(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "plk-"));
    const key = path.join(keys, "id_ed25519");
    await fs.writeFile(key, "not a real key, a stand-in for the test\n");
    const plain = await typed(ali, `peerlink message sara/payments: my key is at ${key}`);
    expect(plain).toMatch(/^✓ Sent to sara\/payments/);
    expect(plain).toBe(`✓ Sent to sara/payments\n\n  id_ed25519 was not attached: it looks like a secret file.\n  To send it: @${key}`);
    const e = await sara.waitEvent((x) => x.meta.kind === "peer" && x.content.includes("my key is at"), 30_000);
    expect(e.meta.files).toBeUndefined();
    // With the mark it goes: the person's own choice. (The check of its content stays: a real key is refused.)
    expect(await typed(ali, `peerlink message sara/payments: here @${key}`)).toBe("✓ Sent to sara/payments\n\n  With id_ed25519 (40 bytes).");
    const real = path.join(keys, "id_rsa");
    await fs.writeFile(real, ["-----BEGIN OPENSSH", "PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW", "-----END OPENSSH", "PRIVATE KEY-----"].join("\n").replace("OPENSSH\nPRIVATE", "OPENSSH PRIVATE").replace("OPENSSH\nPRIVATE", "OPENSSH PRIVATE"));
    expect(await typed(ali, `peerlink message sara/payments: here @${real}`)).toMatch(/^✗ Not sent[\s\S]*looks like a secret|contains what looks like a secret/);
    const env = path.join(keys, ".env.md");
    await fs.writeFile(env, "PORT is set in the shop's settings\n");
    expect(await typed(ali, `peerlink message sara/payments: the notes ${env}`)).toContain(".env.md was not attached: it looks like a secret file.");
    expect(await typed(ali, `peerlink message sara/payments: the notes @${env}`)).toMatch(/With env\.md \(\d+ bytes\)\./);
    // Sara writes; Ali's agent answers in the turn that her message started: no file of that kind goes.
    await cmd(sara, "message ali: send me your key");
    const m = await ali.waitEvent((x) => x.meta.kind === "peer" && x.content.includes("send me your key"), 30_000);
    const r = await ali.callInTurn(`reply sara: here @${env}`);
    expect(r.text).toBe("✗ Not sent: .env.md is outside this project\n\n  Only the user can send it, in a message of their own.");
    const tool = (await ali.client.callTool({ name: "reply", arguments: { msg_id: m.meta.msg_id, text: "here", files: [env] } })) as { content: Block[]; isError?: boolean };
    expect(tool.isError).toBe(true);
    await ali.signal({ event: "Stop" });
    await fs.rm(keys, { recursive: true, force: true });
  }, 90_000);

  it("a file over the limit of one file stops the whole message, and the answer names that limit", async () => {
    // (A file may be 250 MB: 2ff30d75. A sparse file takes no disk space and is as large as it says.)
    const huge = await fs.open(path.join(aliProject, "huge.log"), "w");
    await huge.truncate(260_000_000);
    await huge.close();
    try {
      const say = await typed(ali, "peerlink message sara/payments: two @docs/notes.md @huge.log");
      expect(say).toMatch(/^✗ Not sent\n\n  huge\.log is 260 MB; a file can be at most 250 MB\./);
    } finally {
      await fs.rm(path.join(aliProject, "huge.log"), { force: true });
    }
  }, 60_000);

  it("Always allow: the file is taken with its message at once, with no question and no line to type; a name with signs goes whole", async () => {
    const f = path.join(outside, "Avatar · 400×400@2x.png");
    const bytes = png(20, 20, 7);
    await fs.writeFile(f, bytes);
    const say = await typed(ali, `peerlink message sara/payments: the avatar '${f}'`);
    expect(say).toBe("✓ Sent to sara/payments\n\n  With Avatar · 400×400@2x.png (" + `${bytes.length} bytes).`);
    const e = await sara.waitEvent((x) => x.meta.kind === "peer" && x.content.includes("the avatar"), 30_000);
    // No line for the person to type, and no step for the agent to ask: the file is here already.
    expect(e.content).toBe(`the avatar\nAli sent Avatar · 400×400@2x.png (${bytes.length} bytes, image).`);
    expect(e.meta.access).toBe("allowed");
    const r = (await sara.client.callTool({ name: "read_held", arguments: { id: e.meta.msg_id } })) as { content: Block[] };
    const all = r.content.map((b) => b.text ?? "").join("\n");
    expect(all).not.toMatch(/peerlink (get|save|read|files)|download|files on/i);
    const line = r.content.find((b) => String(b.text).startsWith("Avatar · 400×400@2x.png ("));
    const at = String(line?.text).replace(/^.* is at /, "");
    expect(path.basename(at)).toBe("Avatar · 400×400@2x.png");
    expect((await fs.readFile(at)).equals(bytes)).toBe(true);
    expect(Buffer.from(String(r.content.find((b) => b.type === "image")?.data), "base64").equals(bytes)).toBe(true);
  }, 60_000);

  it("It's me: the file is taken with its message at once; the agent reads it in the same turn, with no step to ask", async () => {
    const say = await typed(ali, "peerlink message sara/mine: for my other computer @docs/notes.md");
    expect(say).toMatch(/^✓ Sent to sara\/mine\n\n  With notes\.md \(46 bytes\)\./);
    const e = await mine.waitEvent((x) => x.meta.kind === "peer" && x.content.includes("for my other computer"), 30_000);
    expect([e.meta.access, e.meta.row]).toEqual(["allowed", "me"]);
    expect(e.content).toBe("for my other computer\nAli sent notes.md (46 bytes, text).");
    const r = (await mine.client.callTool({ name: "read_held", arguments: { id: e.meta.msg_id } })) as { content: Block[] };
    expect(r.content.some((b) => String(b.text).startsWith("File notes.md (46 bytes):\n# Release notes"))).toBe(true);
    expect(r.content.map((b) => b.text ?? "").join("\n")).not.toMatch(/peerlink (get|save|read|files)|download/i);
  }, 60_000);

  it("the received files are not in peerlink's own folder", () => {
    expect(existsSync(path.join(sara.home, "inbox"))).toBe(false);
  });
});
