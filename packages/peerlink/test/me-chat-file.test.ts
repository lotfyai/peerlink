// The owner's real test of rc.20, replayed: his own chat app (the row "It's me") asks his Claude Code session, which was
// started in his HOME folder, for a picture in his Downloads folder. Three false refusals stopped it: the guard took a
// grep pattern with the word peerlink for a peerlink command, the secret check took the file's path for a key, and the
// file rule said "not in a project folder" for a file that goes back to the owner himself. Real helper, real relay and
// chat Worker, the real guard hook, and the page's own cryptography: what the chat app receives at the end.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAGE_FORMS } from "../../chat/src/page.ts";
import { ChatApp } from "./fixtures/chat-app.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
const page = new Function(`${PAGE_FORMS};return{seal,unlock}`)() as { unlock: (l: Uint8Array, k: string) => Promise<{ name: string; bytes: Uint8Array }> };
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
/** The next question of a chat app, and the turn that it starts (as the hook starts it). */
async function question(): Promise<{ msg_id: string; code: string }> {
  const e = await session.waitEvent((x) => x.meta.chat_app === "true");
  await session.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, monitor: true, exact: true, from: e.meta.from_name, msg_ids: [e.meta.msg_id], sources: [{ kind: "peer", code: e.meta.from_code }] });
  return { msg_id: e.meta.msg_id!, code: e.meta.from_code! };
}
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
/** The file behind the link of an answer, as the person's browser gets it: the name and the bytes. */
async function saved(answer: string): Promise<{ name: string; bytes: Buffer }> {
  const m = /(https?:\/\/\S+\/f\/[A-Za-z0-9_-]{22})#([A-Za-z0-9_-]{43})/.exec(answer);
  expect(m, answer).not.toBeNull();
  const got = await fetch(`${m![1]}/get`, { method: "POST" });
  const f = await page.unlock(new Uint8Array(await got.arrayBuffer()), m![2]!);
  await fetch(`${m![1]}/done`, { method: "POST" });
  return { name: f.name, bytes: Buffer.from(f.bytes) };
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

  // The owner's rule for "It's me": the message is his own. A file that goes back to that same chat app may come from any
  // place that his own turn could read; peerlink's own folder stays closed, and so do secret files and the size and type
  // limits. "Always allow" and any other receiver keep the project rule.
  it("It's me, a session in the home folder: a file from Downloads goes back to the same chat app", async () => {
    const asked = claude.tool("peerlink_ask_session", { session: "lotfy", message: ASK });
    const q = await question();
    const r = await session.call("reply", { msg_id: q.msg_id, text: "Here is the picture, as an attachment.", files: [avatar] });
    expect(r.isError, r.text).toBe(false);
    expect(r.data?.say).toBe(`✓ Answered ${appName}\n\n  With a link to peerlink-avatar-400.png.`);
    await ends();
    const got = await asked;
    expect(got.state, got.text).toBe("answered");
    const f = await saved(got.answer!);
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
    // The owner types a prompt of his own at the computer. (Without it, the next text of another sender joins the turn
    // that ended: session-app.ts taintTurn, reported, not changed here.)
    await session.signal({ event: "UserPromptSubmit", user_typed: true, said: "thanks", tainted: false });
    await ends();
    // (Another text: the same question again gets its first answer.)
    const asked = claude.tool("peerlink_ask_session", { session: "lotfy", message: `${ASK} Also the key file.` });
    const q = await question();
    const keys = await session.call("reply", { msg_id: q.msg_id, text: "x", files: [path.join(home, "chat.json")] });
    expect([keys.isError, keys.text], keys.text).toEqual([true, expect.stringContaining("is a secret file")]);
    // (The answer to the other chat app is in a turn that it did not start: no file goes there.)
    const elsewhere = await session.call("reply", { msg_id: o.msg_id, text: "x", files: [avatar] });
    expect([elsewhere.isError, elsewhere.text], elsewhere.text).toEqual([true, `Nothing was sent: this turn also has text from somebody else, so no file goes to ${otherName} now. Send the answer without the file.`]);
    await session.call("reply", { msg_id: q.msg_id, text: "Not now." });
    await ends();
    await asked;
  }, 90_000);

  it("Always allow: the project rule stays, and a session in the home folder sends no file", async () => {
    expect(await typed(`share with ${appName} always allow`)).toMatch(/^✓ /);
    const asked = claude.tool("peerlink_ask_session", { session: "lotfy", message: `${ASK} Once more, please.` });
    const q = await question();
    const r = await session.call("reply", { msg_id: q.msg_id, text: "Here is the picture, as an attachment.", files: [avatar] });
    expect([r.isError, r.text], r.text).toEqual([true, expect.stringContaining("is not in a project folder of this session")]);
    expect(r.text).toContain("This session is in the home folder");
    await session.call("reply", { msg_id: q.msg_id, text: "Not now." });
    await ends();
    await asked;
    expect(await typed(`share with ${appName} it's me`)).toContain(`${appName} is you in this session`);
  }, 70_000);
});
