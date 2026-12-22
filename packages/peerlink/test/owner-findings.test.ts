// The owner's own findings of 2026-12-18, replayed with his own words, names and file name on the real prompt hook
// (signal.mjs, as Claude Code runs it). Two accounts: lotfy (on a Mac) and nogli (on Windows). nogli has three sessions
// that he shares with lotfy: nogli/session, nogli/session-codex, nogli/nogli.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];
const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/**
 * What the person types in the session's input box, through the real hook: what the hook shows back. (nogli's three
 * sessions run in one test process, where the hook cannot tell their windows apart: there the line goes to the helper of
 * that session, as the hook hands it over.)
 */
async function typed(p: Peer, prompt: string): Promise<string> {
  if (p !== lotfy) {
    await p.signal({ event: "Stop" });
    const r = (await p.signal({ event: "RunCommand", args: prompt.replace(/^\/peer\s+/, ""), prefixed: true })) as { say?: string } | null;
    return String(r?.say ?? "");
  }
  await p.signal({ event: "Stop" });
  const out = await new Promise<string>((res) => {
    const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "UserPromptSubmit"], { env: { ...process.env, PEERLINK_HOME: p.home, CLAUDE_PID: String(process.pid), PEERLINK_TEST_CLAUDE_ARGS: "" }, stdio: ["pipe", "pipe", "ignore"] });
    let o = "";
    child.stdout.on("data", (d) => (o += d));
    child.stdin.end(JSON.stringify({ session_id: p.conv, hook_event_name: "UserPromptSubmit", prompt }));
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

let lotfyHome: string, nogliHome: string;
let lotfy: Peer, session: Peer, sessionCodex: Peer, nogli: Peer;

async function open(home: string, folder: string, env: Record<string, string> = {}): Promise<Peer> {
  const dir = path.join(`${home}-projects`, folder);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, ...env });
  peers.push(p);
  return p;
}

beforeAll(async () => {
  relay = await startRelay();
  lotfyHome = await newHome("ofLotfy");
  nogliHome = await newHome("ofNogli");
  homes.push(lotfyHome, nogliHome);
  initIdentity(lotfyHome, relay.url, "lotfy");
  initIdentity(nogliHome, relay.url, "nogli");
  // lotfy's home folder is /Users/lotfy in his screen: here a folder of the test with that name.
  const users = path.join(`${lotfyHome}-projects`, "Users");
  await fs.mkdir(path.join(users, "lotfy", "Downloads"), { recursive: true });
  lotfy = await open(lotfyHome, "web", { HOME: path.join(users, "lotfy"), USERPROFILE: path.join(users, "lotfy") });
  session = await open(nogliHome, "session");
  sessionCodex = await open(nogliHome, "session-codex");
  nogli = await open(nogliHome, "nogli");
  const inv = await cmd(nogli, "invite lotfy");
  expect((await cmd(lotfy, `accept ${String(inv.data.link)}`)).isError).toBe(false);
}, 180_000);

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) {
    await fs.rm(h, { recursive: true, force: true });
    await fs.rm(`${h}-projects`, { recursive: true, force: true });
  }
});

describe("item 2: \"It's me\" chosen by the person: no second question", () => {
  it("nogli types /peer share lotfy, then chooses the row It's me: lotfy is him at once, with one sentence that says what it means", async () => {
    const q = await typed(nogli, "/peer share lotfy");
    // (The one order of every list: Not now first, then the weakest to the strongest.)
    expect(q).toMatch(/^How can lotfy use "nogli"\?\n\n +1 {2}Not now\n +2 {2}Ask first: .*\n +3 {2}Read only: .*\n +4 {2}Always allow: .*\n +5 {2}It's me: .*\n/);
    // SEL-001: every row fits a terminal of 80 columns (his screen wrapped row 3 before).
    for (const l of q.split("\n")) expect(l.length, l).toBeLessThanOrEqual(76);
    const said = await typed(nogli, "/peer 5");
    expect(said).not.toMatch(/Is lotfy you\?/);
    expect(said).toMatch(/^✓ lotfy is you in this session\n\n  Your agent runs lotfy's messages as yours, with no peerlink block\.\n  To stop it: (?:\/peer|peerlink) unshare lotfy$/);
  }, 60_000);

  it("the row Not now changes nothing", async () => {
    await typed(nogli, "/peer unshare lotfy");
    await typed(nogli, "/peer share lotfy");
    expect(await typed(nogli, "/peer 1")).toBe("✓ Nothing changed");
  }, 60_000);

  it("the same in one typed line: /peer share lotfy it's me", async () => {
    await typed(nogli, "/peer unshare lotfy");
    expect(await typed(nogli, "/peer share lotfy it's me")).toMatch(/^✓ lotfy is you in this session\n\n {2}Your agent runs lotfy's messages as yours, with no peerlink block\./);
  }, 60_000);

  it("the agent's own call on the person's words still asks the person first (INV-M2); the plain yes to the shown question counts (d73f1cf4)", async () => {
    await typed(nogli, "/peer unshare lotfy");
    await nogli.userSays("lotfy is me, share this session with him as me");
    nogli.userTurns = false;
    try {
      const r = await cmd(nogli, "share lotfy it's me");
      expect(r.data?.status, r.text).toBe("needs_confirmation");
      expect(String(r.data?.say)).toMatch(/^Is lotfy you\?/);
      // The agent shows the question; the person types a plain yes: it counts.
      await nogli.signal({ event: "Stop", last: String(r.data.say) });
      await nogli.signal({ event: "UserPromptSubmit", user_typed: true, said: "yes", tells_last: true, exact: true, msg_ids: [] });
      const ok = await nogli.call("confirm_send", { confirm_id: r.data.confirm_id });
      expect(String(ok.data?.say ?? ok.text)).toMatch(/^✓ lotfy is you in this session/);
    } finally {
      nogli.userTurns = true;
    }
    await nogli.signal({ event: "Stop" });
  }, 60_000);
});

/** One direction: this session of nogli lets lotfy write to it (Always allow). */
async function shareWithLotfy(p: Peer): Promise<void> {
  let r = await cmd(p, "share with lotfy always allow");
  if (r.data?.opens === true) {
    await p.userSays();
    r = await cmd(p, "yes");
  }
  await p.signal({ event: "Stop" });
}
const AVATAR = "Avatar · 400×400@2x.png";
/** His avatar, as a full path with "@" (its name has spaces: in quotes). */
const atAvatar = (): string => `@"${path.join(`${lotfyHome}-projects`, "Users", "lotfy", "Downloads", AVATAR)}"`;
const arrived = (p: Peer, name: string) => until(async () => p.events.map((e) => e.content).join("\n"), (t) => t.includes(`lotfy sent ${name}`));

describe("item 7: the session is found by itself", () => {
  let avatar: Buffer;
  beforeAll(async () => {
    for (const p of [session, sessionCodex]) await shareWithLotfy(p);
    await until(() => cmd(lotfy, "status").then((r) => String(r.data.say)), (s) => /nogli\/session\b/.test(s) && /nogli\/session-codex/.test(s) && /nogli\/nogli/.test(s));
    // His file, in his Downloads folder, with spaces, "·", "×" and "@2x" in its name.
    avatar = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]);
    await fs.writeFile(path.join(`${lotfyHome}-projects`, "Users", "lotfy", "Downloads", AVATAR), avatar);
  }, 120_000);

  it("nothing tells which session (all three open, no message yet): the list, the open sessions marked", async () => {
    const say = await typed(lotfy, `/peer message nogli: the avatar ${atAvatar()}`);
    expect(say).toMatch(/^Which of nogli's sessions should get it\?\n\n +1 {2}Not now\n +2 {2}nogli\/(session|session-codex|nogli) {3}● open\n +3 {2}nogli\/\S+ {3}● open\n +4 {2}nogli\/\S+ {3}● open/);
  }, 60_000);

  it("a session named once: his line with the whole path goes there, and the next line with no session goes there too", async () => {
    const first = await typed(lotfy, `/peer message nogli/session-codex: the avatar ${atAvatar()}`);
    expect(first).toBe(`✓ Sent to nogli/session-codex\n\n  With ${AVATAR} (48 bytes).`);
    await arrived(sessionCodex, AVATAR);
    const again = await typed(lotfy, `/peer message nogli: again ${atAvatar()}`);
    expect(again).toMatch(/^✓ Sent to nogli\/session-codex\n/);
    // A message with no session goes to the same one.
    expect(await typed(lotfy, "/peer message nogli: did the avatar arrive?")).toMatch(/^✓ Sent to nogli\/session-codex/);
    // Another session named: the memory switches.
    expect(await typed(lotfy, "/peer message nogli/session: and here?")).toMatch(/^✓ Sent to nogli\/session\b/);
    expect(await typed(lotfy, "/peer message nogli: still here?")).toMatch(/^✓ Sent to nogli\/session\b(?!-)/);
  }, 90_000);

  it("a new conversation: the session that wrote to this one last gets it", async () => {
    await lotfy.signal({ event: "SessionStart", source: "clear", session_id: "of-conversation-two" });
    await lotfy.signal({ event: "Stop" });
    await shareWithLotfyBack();
    await until(() => typed(session, "/peer message lotfy: the logo is ready"), (s) => /^✓ /.test(s));
    await lotfy.waitEvent((e) => e.content.includes("the logo is ready"), 15_000);
    expect(await typed(lotfy, `/peer message nogli: ${atAvatar()}`)).toMatch(/^✓ Sent to nogli\/session\n/);
  }, 90_000);

  it("a session of lotfy with no memory and no message yet, and only one of nogli's sessions is open: that one", async () => {
    await nogli.close();
    await session.close();
    await until(async () => String((await cmd(lotfy, "sessions nogli")).data.say), (s) => /session-codex +● online/.test(s) && !/nogli\/session +● online/.test(s), 30_000);
    // (A second window of lotfy: the line goes to its own helper, as the hook hands it over.)
    const fresh = await open(lotfyHome, "web2", { HOME: path.join(`${lotfyHome}-projects`, "Users", "lotfy") });
    await fresh.signal({ event: "Stop" });
    const r = (await fresh.signal({ event: "RunCommand", args: `message nogli: @"~/Downloads/${AVATAR}"`, prefixed: true })) as { say?: string };
    expect(String(r.say)).toMatch(/^✓ Sent to nogli\/session-codex\n/);
  }, 90_000);
});

/** lotfy's session lets nogli write back (so nogli/session can write to it). */
async function shareWithLotfyBack(): Promise<void> {
  let r = await cmd(lotfy, "share with nogli always allow");
  if (r.data?.opens === true) {
    await lotfy.userSays();
    r = await cmd(lotfy, "yes");
  }
  await lotfy.signal({ event: "Stop" });
}

describe("FORM-008: a line with one value missing ends with that line to type", () => {
  it("message with no text, and send with no path: the line as typed, with only the missing part in angle brackets", async () => {
    expect(await typed(lotfy, "/peer message nogli:")).toMatch(/^What should I send to nogli\?\n\n {2}To write it: (?:\/peer|peerlink) message nogli: <your text>$/);
    expect(await typed(lotfy, "/peer message nogli/session-codex:")).toMatch(/^What should I send to nogli · session-codex\?\n\n {2}To write it: (?:\/peer|peerlink) message nogli\/session-codex: <your text>$/);
    // (A file goes with a message: the old form names the line, with only the path missing.)
    expect(await typed(lotfy, "/peer send nogli the file")).toMatch(/^Files go with a message now\n\n {2}To send one: (?:\/peer|peerlink) message nogli: here it is @<path>$/);
  }, 60_000);
});
