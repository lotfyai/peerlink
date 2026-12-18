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

/** What the person types in the session's input box, through the real hook: what the hook shows back. */
async function typed(p: Peer, prompt: string): Promise<string> {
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
  it("nogli types /peer share lotfy, then chooses row 3: lotfy is him at once, with one sentence that says what it means", async () => {
    const q = await typed(nogli, "/peer share lotfy");
    expect(q).toMatch(/^How can lotfy use "nogli"\?\n\n +1 {2}Ask first: .*\n +2 {2}Always allow: .*\n +3 {2}It's me: /);
    const said = await typed(nogli, "/peer 3");
    expect(said).not.toMatch(/Is lotfy you\?/);
    expect(said).toMatch(/^✓ lotfy is you in this session\n\n  Your agent runs lotfy's messages as yours, with no peerlink block\.\n  It holds until this session ends\.\n  To stop it: (?:\/peer|peerlink) unshare lotfy$/);
  }, 60_000);

  it("the same in one typed line: /peer share lotfy it's me", async () => {
    await typed(nogli, "/peer unshare lotfy");
    expect(await typed(nogli, "/peer share lotfy it's me")).toMatch(/^✓ lotfy is you in this session\n\n {2}Your agent runs lotfy's messages as yours, with no peerlink block\./);
  }, 60_000);

  it("the agent's own call on the person's words still asks the person first (INV-M2)", async () => {
    await typed(nogli, "/peer unshare lotfy");
    await nogli.userSays("lotfy is me, share this session with him as me");
    const r = await cmd(nogli, "share lotfy it's me");
    expect(r.text).toMatch(/^✗ Nothing changed\n\n {2}The user has not said yes to this\. Ask the user in the chat: Is lotfy you\? lotfy is a person in your contacts/);
    await nogli.signal({ event: "Stop" });
    await typed(nogli, "/peer no");
    await typed(nogli, "/peer share lotfy it's me");
  }, 60_000);
});
