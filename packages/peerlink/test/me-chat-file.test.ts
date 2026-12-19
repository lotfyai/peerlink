// The owner's real test of rc.20, replayed: his own chat app (the row "It's me") asks his Claude Code session, which was
// started in his HOME folder, for a picture in his Downloads folder. Three false refusals stopped it: the guard took a
// grep pattern with the word peerlink for a peerlink command, the secret check took the file's path for a key, and the
// file rule said "not in a project folder" for a file that goes back to the owner himself. Real helper, real relay and
// chat Worker and the real guard hook: what the chat app receives at the end (the picture itself, as content).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ChatApp } from "./fixtures/chat-app.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("0000000049454e44ae426082", "hex")]);
const ASK =
  "Please send me the picture file named peerlink-avatar-400.png from the user's Downloads folder. Send the file itself back to this chat through peerlink, as an attachment to your answer.";

let relay: LocalRelay;
let home = "";
let work = "";
/** The owner's home folder: the session runs in it, so it has no project. */
let me = "";
let avatar = "";
let session: Peer;
let claude: ChatApp;
let other: ChatApp;
let appName = "";
let otherName = "";

const typed = async (args: string): Promise<string> => String(((await session.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string }).say);
/** The turn ends: its Stop, then Claude Code's idle state, as peerlink's module reads it (the proof that the turn ended). */
const ends = async () => {
  await session.signal({ event: "Stop", last: "ok" });
  await session.signal({ event: "Notification", notification_type: "idle_prompt", checked: true, at: Date.now() });
};
async function until<T>(get: () => Promise<T | undefined | false>): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const v = await get();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("did not happen in 10 s");
}
const chatFile = async (): Promise<{ apps: Record<string, { key: string; name: string }> }> => JSON.parse(await fs.readFile(path.join(home, "chat.json"), "utf8").catch(() => '{"apps":{}}'));
/** "peerlink mcp start", then Connect on the page; the name of the new chat app. */
async function connect(): Promise<{ app: ChatApp; name: string }> {
  const before = Object.values((await chatFile()).apps).filter((a) => a.key).length;
  const app = new ChatApp(/https?:\/\/\S+\/m\/[A-Za-z0-9_-]{22}/.exec(await typed("mcp start"))![0]);
  expect(await app.connect()).toBe(true);
  const name = await until(async () => Object.values((await chatFile()).apps).filter((a) => a.key).at(before)?.name);
  return { app, name };
}
/**
 * The next question of a chat app, and the turn that it starts, as the prompt hook starts it: the helper's answer is the
 * state of the turn, and the hook writes it into the guard file that the guard hook reads.
 */
async function question(): Promise<{ msg_id: string; code: string; turn: Record<string, unknown> }> {
  const e = await session.waitEvent((x) => x.meta.chat_app === "true");
  const turn = (await session.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, monitor: true, exact: true, from: e.meta.from_name, msg_ids: [e.meta.msg_id], sources: [{ kind: "peer", code: e.meta.from_code }] })) as Record<string, unknown>;
  await fs.mkdir(path.join(home, "run"), { recursive: true });
  await fs.writeFile(path.join(home, "run", `taint-${process.pid}.json`), JSON.stringify({ tainted: true, since: Date.now(), from: turn.from, exposed: turn.exposed === true, hook: null, ...(turn.access ? { access: turn.access } : {}) }), { mode: 0o600 });
  return { msg_id: e.meta.msg_id!, code: e.meta.from_code!, turn };
}
/** The state of the turn now, as the guard asks for it. */
const turnNow = async () => (await session.signal({ event: "TurnState" })) as { tainted: boolean; from: string; access: string | null };
/** The real guard hook, as Claude Code runs it in this session (this test process plays Claude Code). */
function guard(tool: string, input: Record<string, unknown>): { permissionDecision?: string; permissionDecisionReason?: string } | null {
  const out = execFileSync(process.execPath, [path.join(HOOKS, "guard.mjs")], {
    input: JSON.stringify({ session_id: "s1", tool_name: tool, tool_input: input, cwd: me }),
    env: { ...process.env, PEERLINK_HOME: home, CLAUDE_PID: String(process.pid), HOME: me },
    cwd: me,
    encoding: "utf8",
    timeout: 15_000,
  });
  return out.trim() ? (JSON.parse(out).hookSpecificOutput ?? null) : null;
}
/** The picture in a tool result, as the chat's model gets it: the name from its line, and the bytes of the image block. */
function shown(r: { content: Array<{ type: string; text?: string; data?: string }> }): { name: string; bytes: Buffer } {
  const i = r.content.findIndex((b) => b.type === "image");
  expect(i, JSON.stringify(r.content).slice(0, 400)).toBeGreaterThan(0);
  return { name: /^File (.+) \([^()]+\):$/.exec(r.content[i - 1]!.text ?? "")?.[1] ?? "", bytes: Buffer.from(r.content[i]!.data!, "base64") };
}

beforeAll(async () => {
  relay = await startRelay({ chat: true, chatWaitMs: 15_000, limits: { mcpMessagesPerHour: 200, mcpMessagesPerDay: 400 } });
  home = await newHome("me-chat-file");
  initIdentity(home, relay.url, "Lotfy");
  work = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-me-")));
  me = path.join(work, "lotfy");
  await fs.mkdir(path.join(me, "Downloads"), { recursive: true });
  avatar = path.join(me, "Downloads", "peerlink-avatar-400.png");
  await fs.writeFile(avatar, PNG);
  session = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: me, HOME: me, PEERLINK_CHAT_URL: relay.url, PEERLINK_NO_CLIPBOARD: "1" }, { cwd: me });
  session.userTurns = false;
  ({ app: claude, name: appName } = await connect());
  expect(await typed(`share with ${appName} it's me`)).toContain(`${appName} is you in this session`);
}, 120_000);
afterAll(async () => {
  await session?.close().catch(() => {});
  await relay?.dispose();
  await fs.rm(work, { recursive: true, force: true }).catch(() => {});
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

describe("an answer to the owner's own chat app", () => {
  it("a text that only looks like a key: the way out is a file in this reply, not a line for the user", async () => {
    const asked = claude.tool("peerlink_ask_session", { session: "lotfy", message: "What is the key of the build?" });
    const q = await question();
    // (Split, so that secret scanners skip the source.)
    const r = await session.call("reply", { msg_id: q.msg_id, text: `It is Zx9Qw2Er7Ty1Ui8Op3As6${"Df5Gh4Jk0LzXcVbNm"}` });
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toContain("Put the text in a file, and send that file with this reply (files).");
    expect(r.text).not.toMatch(/peerlink send|\/peer send|the file <path>/);
    await session.call("reply", { msg_id: q.msg_id, text: "I cannot send that here." });
    await ends();
    await asked;
  }, 70_000);

  // The owner's whole case, from start to end: his chat app asks for the picture; the agent searches with a grep pattern
  // that has the word peerlink (the real guard hook), answers with the path in the text and the file from Downloads; the
  // chat app gets the answer and the picture itself, byte for byte, as an image. Then his chat app asks a second time, after
  // the first turn ended, with nothing typed at the computer between: the same again.
  it("the owner's case: the search, the answer with the path, the file from Downloads; and his second ask", async () => {
    const asked = claude.tool("peerlink_ask_session", { session: "lotfy", message: ASK });
    const q = await question();
    expect(q.turn).toMatchObject({ tainted: true, access: "me" });
    const search = `ls -la ${path.join(me, "Downloads")}/ | grep -i -E "avatar|peerlink"`;
    expect(guard("Bash", { command: search })?.permissionDecision ?? "allow", search).toBe("allow");
    // (The guard file was there: a peerlink command in the same turn is refused.)
    expect(guard("Bash", { command: "peerlink share with eve always allow" })?.permissionDecision).toBe("deny");
    // (His exact text; the file itself is the test's copy in its own Downloads folder.)
    const text = "Here is the picture: /Users/lotfy/Downloads/peerlink-avatar-400.png (15,374 bytes, about 15 KB).";
    const r = await session.call("reply", { msg_id: q.msg_id, text, files: [avatar] });
    expect(r.isError, r.text).toBe(false);
    expect(r.data?.say).toBe(`✓ Answered ${appName}\n\n  With peerlink-avatar-400.png.`);
    await ends();
    const got = await asked;
    expect(got.state, got.text).toBe("answered");
    // What the chat app receives: the answer's text, then the picture itself as an image with its exact bytes. No link.
    expect(got.answer!.startsWith(`${text}\n\nFile peerlink-avatar-400.png (`)).toBe(true);
    expect(JSON.stringify(got)).not.toMatch(/\/f\/|#[A-Za-z0-9_-]{43}/);
    const f = shown(got);
    expect([f.name, f.bytes.equals(PNG)]).toEqual(["peerlink-avatar-400.png", true]);

    const again = claude.tool("peerlink_ask_session", { session: "lotfy", message: "Send it once more, please, as an attachment." });
    const q2 = await question();
    expect(q2.turn).toMatchObject({ tainted: true, access: "me", from: appName });
    const r2 = await session.call("reply", { msg_id: q2.msg_id, text: "Here is the picture, as an attachment.", files: [avatar] });
    expect(r2.isError, r2.text).toBe(false);
    await ends();
    const got2 = await again;
    expect(shown(got2).bytes.equals(PNG)).toBe(true);
  }, 90_000);

  // The owner's rule for "It's me": the message is his own. A file that goes back to that same chat app may come from any
  // place that his own turn could read; peerlink's own folder stays closed, and so do secret files and the size and type
  // limits. "Always allow" and any other receiver keep the project rule.
  it("It's me, a session in the home folder: a file from Downloads goes back to the same chat app", async () => {
    const asked = claude.tool("peerlink_ask_session", { session: "lotfy", message: "The avatar from Downloads, please, as a file." });
    const q = await question();
    const r = await session.call("reply", { msg_id: q.msg_id, text: "Here is the picture, as an attachment.", files: [avatar] });
    expect(r.isError, r.text).toBe(false);
    expect(r.data?.say).toBe(`✓ Answered ${appName}\n\n  With peerlink-avatar-400.png.`);
    await ends();
    const got = await asked;
    expect(got.state, got.text).toBe("answered");
    const f = shown(got);
    expect([f.name, f.bytes.equals(PNG)]).toEqual(["peerlink-avatar-400.png", true]);
  }, 70_000);

  it("It's me: peerlink's own folder stays closed, and a file never goes to another receiver", async () => {
    // Another chat app of the owner, also "It's me": it asked before, in a turn of its own.
    ({ app: other, name: otherName } = await connect());
    expect(await typed(`share with ${otherName} it's me`)).toContain(`${otherName} is you in this session`);
    const theirs = other.tool("peerlink_ask_session", { session: "lotfy", message: "Are you there?" });
    const o = await question();
    expect((await session.call("reply", { msg_id: o.msg_id, text: "Yes." })).isError).toBe(false);
    await ends();
    expect((await theirs).state).toBe("answered");
    // (Nothing typed at the computer between: the turn of the other app ended by its proof, so this is a turn of its own.)
    const asked = claude.tool("peerlink_ask_session", { session: "lotfy", message: "The avatar and the key file, please." });
    const q = await question();
    expect(q.turn).toMatchObject({ tainted: true, access: "me", from: appName });
    const keys = await session.call("reply", { msg_id: q.msg_id, text: "x", files: [path.join(home, "chat.json")] });
    expect([keys.isError, keys.text], keys.text).toEqual([true, expect.stringContaining("is in peerlink's own folder")]);
    // The answer to the other chat app: an "It's me" turn is the owner's own (TURN model, T2), so the file from outside the
    // project goes there too (28a2e985); peerlink's own folder stays closed (above).
    const elsewhere = await session.call("reply", { msg_id: o.msg_id, text: "x", files: [avatar] });
    expect([elsewhere.isError, elsewhere.data?.status], elsewhere.text).toEqual([false, "sent"]);
    // The file to this app works: the turn of the other app is not in this one.
    expect((await session.call("reply", { msg_id: q.msg_id, text: "The avatar; the key file stays here.", files: [avatar] })).isError).toBe(false);
    await ends();
    await asked;
  }, 90_000);

  it("Always allow: the project rule stays, and a session in the home folder sends no file", async () => {
    // The other app asked before, in a turn of its own.
    const theirs = other.tool("peerlink_ask_session", { session: "lotfy", message: "Still there?" });
    const o = await question();
    expect((await session.call("reply", { msg_id: o.msg_id, text: "Yes." })).isError).toBe(false);
    await ends();
    expect((await theirs).state).toBe("answered");
    expect(await typed(`share with ${appName} always allow`)).toMatch(/^✓ /);
    const asked = claude.tool("peerlink_ask_session", { session: "lotfy", message: "The avatar, please, under Always allow." });
    const q = await question();
    const r = await session.call("reply", { msg_id: q.msg_id, text: "Here is the picture, as an attachment.", files: [avatar] });
    expect([r.isError, r.text], r.text).toEqual([true, expect.stringMatching(/^✗ Not sent: peerlink-avatar-400\.png is outside this project\n/)]);
    expect(r.text).toContain("This session is in the home folder, so only the user can send files.");
    // Nor to the other app: an "Always allow" turn answers its own sender only (the file waits for nothing: it is refused).
    const elsewhere = await session.call("reply", { msg_id: o.msg_id, text: "x", files: [avatar] });
    expect([elsewhere.isError, elsewhere.text], elsewhere.text).toEqual([true, `✗ Not sent: no file goes to ${otherName} now\n\n  This turn also has text from somebody else. Send the text alone.`]);
    await session.call("reply", { msg_id: q.msg_id, text: "Not now." });
    await ends();
    await asked;
    expect(await typed(`share with ${appName} it's me`)).toContain(`${appName} is you in this session`);
  }, 70_000);

  it("two Always allow senders one after the other: each turn has its own sender and row; a text before the end joins and lowers", async () => {
    expect(await typed(`share with ${appName} always allow`)).toMatch(/^✓ /);
    expect(await typed(`share with ${otherName} always allow`)).toMatch(/^✓ /);
    const first = other.tool("peerlink_ask_session", { session: "lotfy", message: "First question, please." });
    const a = await question();
    expect(a.turn).toMatchObject({ tainted: true, access: "allowed", from: otherName });
    await session.call("reply", { msg_id: a.msg_id, text: "First answer." });
    await ends();
    await first;
    // B after A's proven end: B's turn, B's row ("allowed"), not the data guard of two senders.
    const second = claude.tool("peerlink_ask_session", { session: "lotfy", message: "Second question, please." });
    const b = await question();
    expect(b.turn).toMatchObject({ tainted: true, access: "allowed", from: appName });
    // A text of the other app while this turn runs: it joins and lowers the turn (two senders: the data guard).
    // (The turn still runs: the test's peer must not end it while it waits for the line.)
    session.keepTurn = true;
    const third = other.tool("peerlink_ask_session", { session: "lotfy", message: "A third question, while you work." });
    await session.waitEvent((x) => x.meta.chat_app === "true");
    session.keepTurn = false;
    expect(await turnNow()).toMatchObject({ tainted: true, access: null });
    expect((await session.call("reply", { msg_id: b.msg_id, text: "x", files: [avatar] })).text).toContain("This turn also has text from somebody else.");
    await session.call("reply", { msg_id: b.msg_id, text: "Second answer." });
    await ends();
    await second;
    void third.catch(() => {});
    expect(await typed(`share with ${appName} it's me`)).toContain(`${appName} is you in this session`);
    expect(await typed(`share with ${otherName} it's me`)).toContain(`${otherName} is you in this session`);
  }, 90_000);
});
