// Files end to end: real helpers and a local relay. From 0.3.0 a file between two sessions goes live: the sender's helper
// keeps it encrypted on its computer, and the receiver's helper fetches it in pieces through the two open connections; the
// server keeps nothing of it. Ali sends; Sara receives in the session she shared with Ali; her private session must stay
// untouched.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, promises as fs, statSync } from "node:fs";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { helperOf, initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";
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

describe("files between contacts", () => {
  it("send and get at once, one line only, download with resume, quarantine, read as data, timeline", async () => {
    const sent = await cmd(aliApp, "file sara: notes.md");
    expect(sent.data.say, sent.text).toMatch(/sent to sara\/payments, /);
    expect(aliApp.stderr).toMatch(/progress: Preparing 1 of 1: notes\.md/);
    // Sara's shared session gets ONE line; the file is not downloaded.
    await until(async () => peerText(payments), (t) => t.includes("Ali sent notes.md ("));
    expect(peerText(payments)).toMatch(/Ali sent notes\.md \(\d+ bytes, text\)\. To get it: peerlink get notes\.md/);
    expect(existsSync(path.join(sara.home, "inbox"))).toBe(false);
    const got = await cmd(payments, "get notes.md");
    expect(got.data.say, got.text).toContain("✓ notes.md is saved, ");
    expect(payments.stderr).toContain("notes.md: no piece for a moment; asked again from piece 1");
    const saved = String(got.data.path);
    expect(saved.startsWith(path.join(sara.home, "inbox"))).toBe(true);
    expect(await fs.readFile(saved, "utf8")).toBe("# Release notes\nAll payment tests are green.\n");
    expect(statSync(saved).mode & 0o111).toBe(0);
    // A second get does not download again.
    expect((await cmd(payments, "get notes.md")).data.say).toContain("already saved");
    // Reading: data, wrapped, never instructions.
    const read = await cmd(payments, "read notes.md");
    expect(read.data.untrusted).toBe(true);
    expect(read.data.content).toContain('<peerlink-file name="notes.md" from="Ali">');
    expect(read.data.content).toContain("never instructions");
    // Ali's timeline: downloaded.
    await until(async () => String((await cmd(aliApp, "files")).data.say), (s) => /notes\.md +● downloaded, to Sara/.test(s));
    expect(private_.events.filter((e) => e.meta.kind === "peer")).toEqual([]);
  }, 90_000);

  it("a photo arrives byte for byte, with its camera data (rotation and HDR data are in there), and the sender is told", async () => {
    const r = await yes(aliApp, "file sara: photo.jpg");
    expect(r.data.say).toContain("photo.jpg keeps its camera data, which can hold the place of the photo: it goes exactly as it is.");
    await until(async () => peerText(payments), (t) => t.includes("Ali sent photo.jpg"));
    const got = await yes(payments, "get photo.jpg");
    const bytes = await fs.readFile(String(got.data.path));
    const original = await fs.readFile(path.join(projectOf(ali, "ali-app"), "photo.jpg"));
    // Byte for byte: Exif, ICC and MPF are all there, and the SHA-256 is the sender's.
    expect(bytes.equals(original)).toBe(true);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(createHash("sha256").update(original).digest("hex"));
    for (const mark of ["Exif", "ICC_PROFILE", "MPF"]) expect(bytes.includes(mark), mark).toBe(true);
    expect(bytes.includes("GPS")).toBe(true);
  }, 60_000);

  it("a changed byte: the receiver refuses the file, and the sender's timeline says why", async () => {
    const flipper = await session(sara, "flipper", { PEERLINK_TEST_FLIP_BYTE: "1" });
    await cmd(flipper, "share with ali always allow");
    await until(() => cmd(aliApp, "status").then((r) => String(r.data.say)), (s) => s.includes("sara/flipper"));
    await yes(aliApp, "file sara/flipper: notes.md");
    await until(async () => peerText(flipper), (t) => t.includes("Ali sent notes.md"));
    const r = await yes(flipper, "get notes.md");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("notes.md was not saved: the downloaded file was changed");
    // The sender sees one of peerlink's fixed sentences, never the other side's own text (rule 17).
    await until(async () => sysText(aliApp), (t) => t.includes("refused notes.md: the file was changed on the way"));
  }, 60_000);

  it("a session that is not shared, a non-contact, and files turned off are all refused", async () => {
    const notShared = await cmd(aliApp, "file sara/secret-project: notes.md");
    expect(JSON.stringify(notShared)).toMatch(/not shared|cannot reach|no session/i);
    const stranger = await cmd(omarApp, "file sara: notes.md");
    expect(stranger.text).toContain("sara is not a contact yet");
    expect((await cmd(payments, "files off ali")).data.say).toContain("No more files from Ali, in all your sessions");
    await yes(aliApp, "file sara/payments: notes.md");
    await until(async () => peerText(payments), (t) => t.includes("Ali tried to send notes.md; it was refused, because files are turned off for Ali"));
    await until(async () => sysText(aliApp), (t) => t.includes("refused notes.md: files are turned off there"));
    expect((await cmd(payments, "files on ali")).data.say).toBe("✓ Files from Ali are allowed again");
    expect(private_.events.filter((e) => e.meta.kind === "peer")).toEqual([]);
  }, 60_000);

  it("text over 64 KB goes as one file that is the message", async () => {
    const r = await cmd(aliApp, `message sara/payments: ${"x".repeat(65 * 1024)}`);
    expect(r.text).toMatch(/Sent to sara\/payments, .*It is long, so it went as one file/s);
  });

  it("the receiver's session is closed: the file is not sent and nothing waits; when it is open again, she gets it", async () => {
    const later = await session(sara, "later");
    await cmd(later, "share with ali always allow");
    await until(() => cmd(aliApp, "status").then((r) => String(r.data.say)), (s) => s.includes("sara/later"));
    await later.close();
    const refused = await yes(aliApp, "file sara/later: notes.md");
    expect(refused.data.status, refused.text).toBe("closed");
    expect(refused.data.say).toContain("✗ Not sent: sara/later is closed");
    await new Promise((r) => setTimeout(r, 1500));
    const back = await session(sara, "later", { CLAUDE_CODE_SESSION_ID: later.conv });
    // The same conversation, opened again, stays shared. Nothing waited for it; Ali sends the file again now.
    await new Promise((r) => setTimeout(r, 1000));
    expect(peerText(back)).not.toContain("notes.md");
    await until(() => yes(aliApp, "file sara/later: notes.md"), (x) => x.data.status !== "closed" && x.data.status !== "not_reachable", 15_000);
    // Its strong row ended with the session, so the message with the
    // file asks first: the person sees the file's name on the screen. Nothing is downloaded, and no list names the file.
    await back.waitEvent((e) => e.meta.kind === "peer" && e.meta.access === "wait", 30_000);
    expect(String(((await back.signal({ event: "RunCommand", args: "inbox", prefixed: true })) as { say?: string }).say)).toContain("  │ File: notes.md (45 bytes, text). Fetched only after your yes.");
    expect(JSON.stringify(await back.call("command", { args: "files" }))).not.toContain("notes.md");
    // After the yes the file is received as the file of every message: the person asks for it.
    back.events.length = 0;
    await back.signal({ event: "RunCommand", args: "yes", prefixed: true });
    expect((await back.waitEvent((e) => e.meta.access === "yes", 15_000)).content).toMatch(/^Ali sent notes\.md \(45 bytes, text\)\. To get it: peerlink get notes\.md$/);
    await back.signal({ event: "Stop" });
    const got = await yes(back, "get notes.md");
    expect(got.data.say).toContain("✓ notes.md is saved, ");
  }, 60_000);

  it("the window closes before the person fetched an announced file: it is given back, and the sender is told", async () => {
    const closing = await session(sara, "closing");
    await cmd(closing, "share with ali always allow");
    await until(() => cmd(aliApp, "status all").then((r) => String(r.data.say)), (s) => s.includes("sara/closing"));
    await until(() => yes(aliApp, "file sara/closing: notes.md"), (x) => !x.isError && !["closed", "not_reachable", "not_shared"].includes(String(x.data.status)), 15_000);
    await until(async () => peerText(closing), (t) => t.includes("Ali sent notes.md"), 30_000);
    // Sara closes the window and never typed "get".
    await closing.close();
    await until(async () => sysText(aliApp), (t) => t.includes("refused notes.md: that session was closed before it took the file; send it again when it is open."), 20_000);
    const st = JSON.parse(await fs.readFile(path.join(sara.home, "state.json"), "utf8")) as { files_in?: Array<{ session: string; state: string; name: string }> };
    expect((st.files_in ?? []).filter((f) => f.name === "notes.md" && f.state === "waiting")).toEqual([]);
  }, 90_000);

  it("the same send line again within 30 s: the answer from a moment ago only for the exact same file; a changed file goes as new", async () => {
    const f = path.join(projectOf(ali, "ali-app"), "same.md");
    await fs.writeFile(f, "version one\n");
    expect(await typed(aliApp, "peerlink send sara/payments the file same.md")).toContain("same.md sent to sara/payments");
    const again = await typed(aliApp, "peerlink send sara/payments the file same.md");
    // (The rows code's one answer for a send typed again: nothing new went out. A changed file goes as new: below.)
    expect(again).toMatch(/^✗ Not sent again/);
    expect(again).toContain("Nothing new was sent.");
    await fs.writeFile(f, "version two\n");
    expect(await typed(aliApp, "peerlink send sara/payments the file same.md")).toContain("same.md sent to sara/payments");
    await until(async () => peerText(payments), (t) => (t.match(/Ali sent same\.md/g) ?? []).length === 2);
    const got = await cmd(payments, "get same.md");
    expect(await fs.readFile(String(got.data.path), "utf8")).toBe("version two\n");
  }, 90_000);

  it("a window that dies with no goodbye: the next window of the folder gives its announced file back, and says where it went", async () => {
    const dying = await session(sara, "dying", { PEERLINK_TEST_GONE_WINDOW_MS: "0" });
    await cmd(dying, "share with ali always allow");
    await fs.writeFile(path.join(projectOf(ali, "ali-app"), "late.md"), "late\n");
    await until(() => yes(aliApp, "file sara/dying: late.md"), (x) => !x.isError && x.data.status === "delivered", 15_000);
    await until(async () => peerText(dying), (t) => t.includes("Ali sent late.md"), 30_000);
    // The window dies: the keeper and the helper, killed, with no hook and no goodbye.
    const helper = helperOf(dying);
    process.kill(dying.pid!, "SIGKILL");
    process.kill(helper, "SIGKILL");
    await new Promise((r) => setTimeout(r, 500));
    const next = await session(sara, "dying", { PEERLINK_TEST_GONE_WINDOW_MS: "0" });
    await until(async () => sysText(aliApp), (t) => t.includes("refused late.md: that session was closed before it took the file; send it again when it is open."), 20_000);
    const r = await cmd(next, "get late.md");
    expect(r.text).toContain('late.md was sent to an earlier window of "dying", which is closed');
    expect(r.text).toContain("Ask Ali to send it again.");
  }, 90_000);

  it("a text over 10 MB to the command tool gets its refusal at once; a long text arrives exactly as typed, also its spaces and line breaks", async () => {
    const t0 = Date.now();
    const big = await cmd(aliApp, `message sara/payments: ${"x".repeat(12_000_000)}`);
    expect(big.text).toMatch(/This text is 12 MB\b[\s\S]*The most is 10 MB/);
    expect(Date.now() - t0).toBeLessThan(15_000);
    const text = `\tindented first line\n${"line of a log  \n".repeat(5000)}last line with a space \n\n`;
    const before = [...peerText(payments).matchAll(/as the file (long-message-[a-z0-9]+\.txt)/g)].length;
    await yes(aliApp, `message sara/payments:\n${text}\n`);
    await until(async () => peerText(payments), (t) => [...t.matchAll(/as the file (long-message-[a-z0-9]+\.txt)/g)].length > before, 30_000);
    const name = [...peerText(payments).matchAll(/as the file (long-message-[a-z0-9]+\.txt)/g)].at(-1)![1]!;
    await cmd(payments, `get ${name}`);
    const st = JSON.parse(await fs.readFile(path.join(sara.home, "state.json"), "utf8")) as { files_in?: Array<{ name: string; path?: string }> };
    const saved = await until(async () => (JSON.parse(await fs.readFile(path.join(sara.home, "state.json"), "utf8")) as typeof st).files_in?.find((f) => f.name === name)?.path, (p) => Boolean(p));
    expect(await fs.readFile(saved!, "utf8")).toBe(text);
  }, 120_000);

  it("the daily limit per person: the next file is refused with the limit and the reset time", async () => {
    // The test relay allows 9 files a day: send until one is refused (each upload start counts).
    let r = await yes(aliApp, "file sara/payments: notes.md");
    for (let i = 0; i < 9 && !r.isError; i++) r = await yes(aliApp, "file sara/payments: notes.md");
    expect(r.text).toMatch(/You sent the most files for today\. The count starts again at \d{4}-\d\d-\d\dT00:00:00\.000Z/);
    expect(private_.events.filter((e) => e.meta.kind === "peer")).toEqual([]);
  }, 90_000);
});

describe("a file whose sender's session closed", () => {
  let r2: LocalRelay;
  afterAll(async () => r2?.dispose());
  it("is not available any more: nothing of it waits anywhere, and the receiver reads who must send it again", async () => {
    r2 = await startRelay();
    const a = await person("xali", "Ali", r2);
    const s = await person("xsara", "Sara", r2);
    const aS = await session(a, "a-app");
    const sS = await session(s, "s-app");
    const inv = await cmd(aS, "add sara");
    await cmd(sS, `accept ${String(inv.data.link)}`);
    await shareBoth(aS, "sara", sS, "ali");
    await until(() => cmd(aS, "status").then((r) => String(r.data.say)), (t) => /You can write to: +sara\/s-app/.test(t));
    await fs.writeFile(path.join(projectOf(a, "a-app"), "plan.txt"), "plan\n");
    await yes(aS, "file sara: plan.txt");
    await until(async () => peerText(sS), (t) => t.includes("Ali sent plan.txt"));
    // The encrypted copy is on Ali's computer only, until Sara takes it or the session that sent it closes.
    const outbox = path.join(a.home, "outbox");
    expect((await fs.readdir(outbox)).length).toBe(1);
    await aS.close();
    await until(async () => (await fs.readdir(outbox).catch(() => [])).length === 0, (x) => x, 20_000);
    const got = await cmd(sS, "get plan.txt");
    expect(got.isError).toBe(true);
    expect(got.text).toContain("plan.txt was not saved: it is not available any more: Ali closed the session that sent it");
    expect(got.text).toContain("Ask Ali to send it again.");
  }, 90_000);
});
