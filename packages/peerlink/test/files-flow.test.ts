// Files end to end: real helpers and a local relay. A file goes with a message ("message sara: @notes.md"). It goes live:
// the sender's helper keeps it encrypted on its computer, and the receiver's helper takes it at once, in pieces, through
// the two open connections; the server keeps nothing of it. Ali sends; Sara receives in the session she shared with Ali;
// her private session must stay untouched.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, promises as fs, statSync } from "node:fs";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];
interface Person { home: string; code: string }

async function person(label: string, display: string, r = relay): Promise<Person> {
  const home = await newHome(label);
  homes.push(home);
  return { home, code: initIdentity(home, r.url, display) };
}
// Projects live outside the peerlink home (the guard treats that home as secret, as it holds keys).
const projectOf = (who: Person, project: string) => path.join(`${who.home}-projects`, project);
async function session(who: Person, project: string, env: Record<string, string> = {}): Promise<Peer> {
  const dir = projectOf(who, project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(who.home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, ...env });
  peers.push(p);
  return p;
}
const cmd = async (p: Peer, args: string) => p.call("command", { args });
/** Run a command; when it waits for the user's yes, say yes in a new prompt and confirm. */
async function yes(p: Peer, args: string) {
  const r = await cmd(p, args);
  if (r.data?.status !== "needs_confirmation") return r;
  await p.userSays();
  return p.call("confirm_send", { confirm_id: r.data.confirm_id });
}
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v).slice(0, 400)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
const peerText = (p: Peer) => p.events.filter((e) => e.meta.kind === "peer").map((e) => e.content).join("\n");
const sysText = (p: Peer) => p.events.filter((e) => e.meta.kind === "system").map((e) => e.content).join("\n");
const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
/** A line that the person types in the session (the real hook, as Claude Code runs it): what the hook says back. */
async function typed(p: Peer, prompt: string): Promise<string> {
  await p.signal({ event: "Stop" });
  const out = await new Promise<string>((res) => {
    const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "UserPromptSubmit"], { env: { ...process.env, PEERLINK_HOME: p.home, CLAUDE_PID: String(process.pid), PEERLINK_TEST_CLAUDE_ARGS: "" }, stdio: ["pipe", "pipe", "ignore"] });
    let o = "";
    child.stdout.on("data", (d) => (o += d));
    child.stdin.end(JSON.stringify({ session_id: "s", hook_event_name: "UserPromptSubmit", prompt }));
    child.on("exit", () => res(o));
  });
  if (!out.trim()) return "";
  const o = JSON.parse(out) as { stopReason?: string; systemMessage?: string; reason?: string };
  return o.stopReason ?? o.systemMessage ?? o.reason ?? "";
}

let ali: Person, sara: Person, omar: Person;
let aliApp: Peer, payments: Peer, private_: Peer, omarApp: Peer;

beforeAll(async () => {
  relay = await startRelay({ limits: { filesPerPersonDay: 9 } });
  ali = await person("fali", "Ali");
  sara = await person("fsara", "Sara");
  omar = await person("fomar", "Omar");
  // Ali's helper leaves out the first piece of its first file once: Sara's helper hears nothing for a moment, asks again
  // from that piece, and the file arrives whole.
  aliApp = await session(ali, "ali-app", { PEERLINK_TEST_SKIP_PIECE: "0" });
  payments = await session(sara, "payments", { PEERLINK_TEST_PIECE_WAIT_MS: "1500" });
  private_ = await session(sara, "secret-project");
  omarApp = await session(omar, "omar-app");
  const inv = await cmd(aliApp, "add sara");
  await cmd(payments, `accept ${String(inv.data.link)}`);
  await shareBoth(aliApp, "sara", payments, "ali");
  await until(() => cmd(aliApp, "status").then((r) => String(r.data.say)), (s) => /You can write to: +sara\/payments/.test(s));
  const dir = projectOf(ali, "ali-app");
  await fs.writeFile(path.join(dir, "notes.md"), "# Release notes\nAll payment tests are green.\n");
  // A JPEG with an Exif block that names a GPS position, a colour profile (ICC, APP2) and a second picture list (MPF, APP2).
  const jfif = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const exif = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, 0x22]), Buffer.from("Exif\0\0GPSLatitude=30.04N;GPSLon=31.2")]);
  const app2 = (body: Buffer) => Buffer.concat([Buffer.from([0xff, 0xe2, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
  const icc = app2(Buffer.concat([Buffer.from("ICC_PROFILE\0"), Buffer.from([1, 1]), Buffer.alloc(40, 7)]));
  const mpf = app2(Buffer.concat([Buffer.from("MPF\0"), Buffer.from("MM\0*\0\0\0\x08"), Buffer.alloc(24, 3)]));
  await fs.writeFile(path.join(dir, "photo.jpg"), Buffer.concat([Buffer.from([0xff, 0xd8]), jfif, exif.subarray(0, 0x24), icc, mpf, Buffer.from([0xff, 0xda, 0x00, 0x02, 1, 2, 3, 0xff, 0xd9])]));
}, 180_000);

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) {
    await fs.rm(h, { recursive: true, force: true });
    await fs.rm(`${h}-projects`, { recursive: true, force: true });
  }
});

type FileRow = { name: string; msg_id: string; session: string; state: string; path?: string; note?: string };
const filesIn = async (who: Person): Promise<FileRow[]> => (JSON.parse(await fs.readFile(path.join(who.home, "state.json"), "utf8")) as { files_in?: FileRow[] }).files_in ?? [];
const sentState = async (who: Person, name: string): Promise<string | undefined> => ((JSON.parse(await fs.readFile(path.join(who.home, "state.json"), "utf8")) as { files_sent?: Array<{ name: string; state: string }> }).files_sent ?? []).filter((f) => f.name === name).at(-1)?.state;

describe("files between contacts", () => {
  it("a file goes with its message: one line, taken at once (with resume), kept with no executable bit, the sender's timeline", async () => {
    const sent = await cmd(aliApp, "message sara: the notes @notes.md");
    expect(sent.data.say, sent.text).toMatch(/^✓ Sent to sara\/payments\n\n  With notes\.md \(45 bytes\)\./);
    expect(aliApp.stderr).toMatch(/progress: Preparing 1 of 1: notes\.md/);
    await until(async () => peerText(payments), (t) => t.includes("Ali sent notes.md ("));
    expect(peerText(payments)).toMatch(/the notes\nAli sent notes\.md \(45 bytes, text\)\.$/m);
    const row = await until(async () => (await filesIn(sara)).find((f) => f.name === "notes.md"), (f) => f?.state === "downloaded");
    expect(payments.stderr).toContain("notes.md: no piece for a moment; asked again from piece 1");
    const saved = String(row!.path);
    expect(saved.startsWith(sara.home)).toBe(false);
    expect(await fs.readFile(saved, "utf8")).toBe("# Release notes\nAll payment tests are green.\n");
    expect(statSync(saved).mode & 0o111).toBe(0);
    await until(() => sentState(ali, "notes.md"), (s) => s === "downloaded");
    expect(private_.events.filter((e) => e.meta.kind === "peer")).toEqual([]);
  }, 90_000);

  it("a photo arrives byte for byte, with its camera data (rotation and HDR data are in there), and the sender is told", async () => {
    const r = await yes(aliApp, "message sara: @photo.jpg");
    expect(r.data.say).toContain("photo.jpg keeps its camera data, which can hold the place of the photo: it goes exactly as it is.");
    const row = await until(async () => (await filesIn(sara)).find((f) => f.name === "photo.jpg"), (f) => f?.state === "downloaded");
    const bytes = await fs.readFile(String(row!.path));
    const original = await fs.readFile(path.join(projectOf(ali, "ali-app"), "photo.jpg"));
    // Byte for byte: Exif, ICC and MPF are all there, and the SHA-256 is the sender's.
    expect(bytes.equals(original)).toBe(true);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(createHash("sha256").update(original).digest("hex"));
    for (const mark of ["Exif", "ICC_PROFILE", "MPF"]) expect(bytes.includes(mark), mark).toBe(true);
    expect(bytes.includes("GPS")).toBe(true);
  }, 60_000);

  it("a changed byte: the receiver refuses the file, the agent reads why, and the sender's timeline says why", async () => {
    const flipper = await session(sara, "flipper", { PEERLINK_TEST_FLIP_BYTE: "1" });
    await cmd(flipper, "share with ali always allow");
    await until(() => cmd(aliApp, "status").then((r) => String(r.data.say)), (s) => s.includes("sara/flipper"));
    await yes(aliApp, "message sara/flipper: @notes.md");
    const e = await flipper.waitEvent((x) => x.meta.kind === "peer" && x.content.includes("Ali sent notes.md"), 30_000);
    await until(async () => (await filesIn(sara)).find((f) => f.msg_id === e.meta.msg_id), (f) => f?.state === "refused");
    const read = await flipper.call("read_held", { id: e.meta.msg_id });
    expect(read.text).toContain("notes.md is not here: the downloaded file was changed");
    // The sender sees one of peerlink's fixed sentences, never the other side's own text (rule 17).
    await until(async () => sysText(aliApp), (t) => t.includes("refused notes.md: the file was changed on the way"));
  }, 60_000);

  it("a session that is not shared, and a non-contact, are refused", async () => {
    const notShared = await cmd(aliApp, "message sara/secret-project: @notes.md");
    expect(JSON.stringify(notShared)).toMatch(/not shared|cannot reach|no session/i);
    await fs.writeFile(path.join(projectOf(omar, "omar-app"), "notes.md"), "# notes\n");
    const stranger = await cmd(omarApp, "message sara: @notes.md");
    expect(stranger.text).toMatch(/sara is not a contact yet|No contact is named|You have no contacts/);
    expect(private_.events.filter((e) => e.meta.kind === "peer")).toEqual([]);
  }, 60_000);

  it("text over 64 KB goes as one file that is the message", async () => {
    const r = await cmd(aliApp, `message sara/payments: ${"x".repeat(65 * 1024)}`);
    expect(r.text).toMatch(/Sent to sara\/payments, .*It is long, so it went as one file/s);
  });

  it("the receiver's session is closed: nothing is sent and nothing waits; open again with Ask first, nothing is taken before the yes", async () => {
    const later = await session(sara, "later");
    await cmd(later, "share with ali always allow");
    await until(() => cmd(aliApp, "status").then((r) => String(r.data.say)), (s) => s.includes("sara/later"));
    await later.close();
    const refused = await yes(aliApp, "message sara/later: @notes.md");
    expect(refused.data.status, refused.text).toBe("closed");
    expect(refused.data.say).toContain("✗ Not sent: sara/later is closed");
    await new Promise((r) => setTimeout(r, 1500));
    const back = await session(sara, "later", { CLAUDE_CODE_SESSION_ID: later.conv });
    await new Promise((r) => setTimeout(r, 1000));
    expect(peerText(back)).not.toContain("notes.md");
    await until(() => yes(aliApp, "message sara/later: @notes.md"), (x) => x.data.status !== "closed" && x.data.status !== "not_reachable", 15_000);
    // Its strong row ended with the session, so the message with the file asks first: the person sees the file's name and
    // size on the screen. Nothing of the file is taken.
    const e = await back.waitEvent((x) => x.meta.kind === "peer" && x.meta.access === "wait", 30_000);
    expect(String(((await back.signal({ event: "RunCommand", args: "inbox", prefixed: true })) as { say?: string }).say)).toContain("  │ File: notes.md (45 bytes, text). Taken only after your yes.");
    expect((await filesIn(sara)).filter((f) => f.msg_id === e.meta.msg_id)).toEqual([]);
    // After the yes the file is taken, as the file of every message.
    back.events.length = 0;
    await back.signal({ event: "RunCommand", args: "yes", prefixed: true });
    expect((await back.waitEvent((x) => x.meta.access === "yes", 15_000)).content).toBe("Ali sent notes.md (45 bytes, text).");
    await until(async () => (await filesIn(sara)).find((f) => f.msg_id === e.meta.msg_id), (f) => f?.state === "downloaded");
  }, 60_000);

  it("the same send line again within 30 s: the answer from a moment ago only for the exact same file; a changed file goes as new", async () => {
    const f = path.join(projectOf(ali, "ali-app"), "same.md");
    await fs.writeFile(f, "version one\n");
    expect(await typed(aliApp, "peerlink message sara/payments: @same.md")).toContain("With same.md (12 bytes).");
    const again = await typed(aliApp, "peerlink message sara/payments: @same.md");
    expect(again).toMatch(/^✗ Not sent again/);
    expect(again).toContain("Nothing new was sent.");
    await fs.writeFile(f, "version two\n");
    expect(await typed(aliApp, "peerlink message sara/payments: @same.md")).toContain("With same.md (12 bytes).");
    await until(async () => peerText(payments), (t) => (t.match(/Ali sent same\.md/g) ?? []).length === 2);
    const last = await until(async () => (await filesIn(sara)).filter((x) => x.name === "same.md").at(-1), (x) => x?.state === "downloaded");
    expect(await fs.readFile(String(last!.path), "utf8")).toBe("version two\n");
  }, 90_000);

  it("a text over 10 MB to the command tool gets its refusal at once; a long text arrives exactly as typed, also its spaces and line breaks", async () => {
    const t0 = Date.now();
    const big = await cmd(aliApp, `message sara/payments: ${"x".repeat(12_000_000)}`);
    expect(big.text).toMatch(/This text is 12 MB\b[\s\S]*The most is 10 MB/);
    expect(Date.now() - t0).toBeLessThan(15_000);
    const text = `\tindented first line\n${"line of a log  \n".repeat(5000)}last line with a space \n\n`;
    const before = (await filesIn(sara)).filter((x) => /^long-message-/.test(x.name)).length;
    await yes(aliApp, `message sara/payments:\n${text}\n`);
    const saved = await until(async () => (await filesIn(sara)).filter((x) => /^long-message-/.test(x.name)), (l) => l.length > before && l.at(-1)!.state === "downloaded", 30_000);
    expect(await fs.readFile(String(saved.at(-1)!.path), "utf8")).toBe(text);
  }, 120_000);

  it("the daily limit per person: the next file is refused with the limit and the reset time", async () => {
    // The test relay allows 9 files a day: send until one is refused.
    let r = await yes(aliApp, "message sara/payments: @notes.md");
    for (let i = 0; i < 9 && !r.isError; i++) r = await yes(aliApp, "message sara/payments: @notes.md");
    expect(r.text).toMatch(/You sent the most files for today\. The count starts again at \d{4}-\d\d-\d\dT00:00:00\.000Z/);
    expect(private_.events.filter((e) => e.meta.kind === "peer")).toEqual([]);
  }, 90_000);
});
