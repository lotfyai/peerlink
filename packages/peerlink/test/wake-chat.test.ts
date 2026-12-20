// The join of two parts (WAKE and the one chat connector): a chat app with a strong row writes to a session whose window is
// closed, and the background service opens it. Real local server with the chat Worker, a real chat app sign-in (the
// fixture), Bob's real helpers behind the real keeper and hooks, and the real background service in this test's process
// (as in wake-flow.test.ts: the test plays the agent that the service starts). Its service manager is a stand-in: no
// real login service is ever made.
import { execFile } from "node:child_process";
import { promises as fs, readFileSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomInstanceId } from "@peerlink/protocol";
import { checkChatMessage } from "../src/chat-desk.ts";
import { chatKeyMark } from "../src/chat-share.ts";
import { loadIdentity } from "../src/identity.ts";
import { RelayConnection, RelayHttp } from "../src/relay-client.ts";
import { WakeService } from "../src/service-core.ts";
import { WAKE_PROMPT } from "../src/wake.ts";
import { loadWake } from "../src/wake-store.ts";
import { CHATGPT, CLAUDE, ChatApp, askSession, getAnswer, listSessions } from "./fixtures/chat-app.ts";
import { initIdentity, lastChatUrl, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async <T>(f: () => T | Promise<T>, ms = 20_000): Promise<T> => {
  for (const end = Date.now() + ms; ; await sleep(80)) {
    const v = await f();
    if (v || Date.now() > end) return v;
  }
};

let relay: LocalRelay;
let home: string;
let dir: string;
let mgr: string;
let bob: Peer | null = null;
let svc: WakeService | null = null;
let conv = "";
let shop = "";
let claude: ChatApp;
let claudeId = "";
const runs: Array<{ context: string }> = [];
const QUESTION = "WAKECHAT-QUESTION are the tests green";
const ANSWER = "WAKECHAT-ANSWER all 48 green";

const env = (more: Record<string, string> = {}) => ({ PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_SERVICE_HOST: `fake-files:${mgr}`, PEERLINK_SERVICE_PLATFORM: "darwin", PEERLINK_CHAT_URL: relay.url, PEERLINK_NO_CLIPBOARD: "1", ...more });
const typed = async (p: Peer, args: string): Promise<string> => String(((await p.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string } | null)?.say);
const json = <T>(name: string, empty: T): T => {
  try {
    return JSON.parse(readFileSync(path.join(home, name), "utf8")) as T;
  } catch {
    return empty;
  }
};
const chatIds = (): string[] => Object.entries(json<{ apps: Record<string, { key?: string }> }>("chat.json", { apps: {} }).apps).filter(([, a]) => a.key).map(([id]) => id);
/** As Claude Code closes a window: its end hook runs (the real script), and the helper ends in the same moment. */
const hook = (event: string, input: object): Promise<string> =>
  new Promise((done) => {
    const c = execFile(process.execPath, [path.resolve(here, "../../../plugin/hooks/signal.mjs"), event], { env: { ...process.env, PEERLINK_HOME: home, CLAUDE_PID: String(process.pid), PEERLINK_WAKE_RUN: "" } }, (_e, out) => done(out.trim() || "{}"));
    c.stdin!.end(JSON.stringify(input));
  });
const closeWindow = async (p: Peer): Promise<void> => {
  await hook("SessionEnd", { session_id: conv, reason: "prompt_input_exit" });
  await p.close();
};
/** Every file of peerlink on Bob's computer that holds this text (an atomic write's temporary file can go away meanwhile). */
const filesWith = (text: string): string[] => {
  const safe = <T>(f: () => T, or: T): T => {
    try {
      return f();
    } catch {
      return or;
    }
  };
  const all = (d: string): string[] => safe(() => readdirSync(d, { withFileTypes: true }), []).flatMap((f) => (f.isDirectory() ? (f.name === "app" ? [] : all(path.join(d, f.name))) : f.name !== "allowed.log" && safe(() => statSync(path.join(d, f.name)).isFile(), false) ? [path.join(d, f.name)] : []));
  return all(home).filter((f) => safe(() => readFileSync(f, "utf8").includes(text), false));
};

/** Bob's background service, with an agent that this test plays: it reads the message through its hook and answers it. */
async function startService(): Promise<void> {
  process.env.PEERLINK_HOME = home;
  const identity = (await loadIdentity())!;
  const { loadContacts } = await import("../src/store.ts");
  svc = new WakeService({
    identity,
    contacts: loadContacts,
    connect: (address) => new RelayConnection(identity.relay!, identity, address, randomInstanceId(), { machine: "", folder: "" }, () => 0) as never,
    post: async (r, e) => void (await new RelayHttp(r, identity).postSigned("/send", { env: e })),
    // The wiring of the join (service.ts): the ONE check of chat-desk.ts, with the grant of the service's record.
    checkChat: async (session, e, grant) => {
      const c = await checkChatMessage(session, e, { keys: identity.boxKeyPairs, grant: (app, at) => grant(app, at) });
      return { app: { id: c.app.id, name: c.app.name }, at: c.plain.at };
    },
    chatKeyMark,
    startRun: (cmd, o) => {
      let over = false;
      const end = (code: number): void => {
        if (over) return;
        over = true;
        o.onExit(code, null);
      };
      void (async () => {
        o.onOut("out", '{"type":"system","subtype":"init"}\n');
        const peer = await startPeer(home, "", env({ CLAUDE_CODE_SESSION_ID: String(o.env.PEERLINK_WAKE_CONV), PEERLINK_WAKE_RUN: String(o.env.PEERLINK_WAKE_RUN), PEERLINK_WAKE_CONV: String(o.env.PEERLINK_WAKE_CONV), PEERLINK_TEST_CLAUDE_ARGS: "claude -p --resume x" }));
        const h = (await peer.signal({ event: "UserPromptSubmit", session_id: o.env.PEERLINK_WAKE_CONV, user_typed: true, said: cmd.args.find((a) => a === WAKE_PROMPT), wake: true, tainted: false, msg_ids: [] })) as { context?: string } | null;
        const context = String(h?.context ?? "");
        runs.push({ context });
        // The agent answers the chat app's question with peerlink's reply tool (the msg_id of the event).
        const id = /msg_id="([0-9A-Z]{26})"/.exec(context)?.[1];
        const replied = id ? await peer.call("reply", { msg_id: id, text: ANSWER }) : null;
        if (process.env.WAKECHAT_DEBUG) await fs.writeFile(process.env.WAKECHAT_DEBUG, JSON.stringify({ context, id, replied }, null, 1));
        await peer.signal({ event: "Stop", session_id: o.env.PEERLINK_WAKE_CONV }).catch(() => null);
        await closeWindow(peer);
        end(0);
      })().catch(() => end(1));
      return { pid: 1, kill: () => end(143) };
    },
    log: () => {},
    now: () => Date.now(),
    version: "test",
    limits: { tickMs: 100 },
  });
  await svc.start();
}

beforeAll(async () => {
  relay = await startRelay({ chat: true, usernames: true, chatWaitMs: 8000 });
  home = await newHome("wcbob");
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-wcshop-"));
  mgr = await fs.mkdtemp(path.join(os.tmpdir(), "pl-wcmgr-"));
  initIdentity(home, relay.url, "Bob");
  bob = await startPeer(home, "", env());
  conv = bob.conv;
  // A chat app's sign-in page names the account by its username.
  if (/To answer: peerlink yes/.test(await typed(bob, "username wcbob"))) await typed(bob, "yes");
  // 1. Connect Claude one time, and share this session with it: "It's me".
  const started = await typed(bob, "mcp start");
  expect(started).toContain("Add peerlink in your chat app");
  const url = await lastChatUrl(home);
  claude = new ChatApp(url, CLAUDE);
  expect(await claude.connect()).toBe(true);
  claudeId = (await until(() => chatIds()[0] ?? ""))!;
  expect(await typed(bob, "share claude chat it's me")).toMatch(/claude chat is you in this session/);
  shop = Object.values(json<{ byDir: Record<string, { id: string; name: string; chats?: string[] }> }>("endpoints.json", { byDir: {} }).byDir).find((e) => e.chats?.includes(claudeId))!.name;
}, 180_000);

afterAll(async () => {
  await svc?.stop().catch(() => {});
  delete process.env.PEERLINK_HOME;
  await bob?.close().catch(() => {});
  await relay?.dispose();
  for (const d of [home, dir, mgr]) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

describe("wake meets the chat app (the join of nd-chat and wake)", () => {
  it("1. the strong row of a chat app is in the service's record, and the service is installed (stand-in manager)", async () => {
    process.env.PEERLINK_HOME = home;
    const rec = await until(async () => Object.values((await loadWake()).sessions).find((r) => Object.hasOwn(r.grants, `mcp:${claudeId}`)));
    expect(rec?.grants[`mcp:${claudeId}`]).toMatchObject({ row: "me" });
    // (The stand-in wrote the service's file in its own folder: no real login service.)
    expect(readdirSync(mgr).length).toBeGreaterThan(0);
  });

  it("2. the window closes: the service holds the session for that app, and the chat app reads that it opens when it writes", async () => {
    await closeWindow(bob!);
    bob = null;
    await startService();
    const list = await until(async () => {
      const r = await listSessions(claude);
      return r.sessions?.find((s) => s.session === shop && /opens/.test(s.state)) ? r : null;
    });
    expect(list?.sessions?.find((s) => s.session === shop)?.state).toBe("opens");
    expect(list?.text).toMatch(/closed, opens when you write/);
  }, 60_000);

  it("3 and 4. the chat app asks: a run opens the session, the agent answers, and the answer is read after the run, with no id", async () => {
    const asked = await askSession(claude, shop, QUESTION);
    expect(asked.status, asked.text).toBe(200);
    await until(() => runs.length > 0, 40_000);
    expect(runs[0]!.context).toContain(QUESTION);
    // After the run: the newest answer, with no message id.
    const got = await until(async () => {
      const r = await getAnswer(claude);
      return r.answer === ANSWER ? r : null;
    }, 40_000);
    expect(got).toMatchObject({ answer: ANSWER, session: shop });
  }, 120_000);

  it("5. an app that is asked first gets no run: the closed session is closed for it", async () => {
    // A second chat app, connected in a new window of the same conversation and shared "Ask first"; then the window closes.
    bob = await startPeer(home, "", env({ CLAUDE_CODE_SESSION_ID: conv }));
    await typed(bob, "mcp start");
    const url = await lastChatUrl(home);
    const gpt = new ChatApp(url, CHATGPT);
    expect(await gpt.connect()).toBe(true);
    await until(() => chatIds().length === 2);
    expect(await typed(bob, "share chatgpt chat ask first")).toMatch(/chatgpt chat can write to this session/);
    await closeWindow(bob);
    bob = null;
    const before = runs.length;
    const r = await gpt.tool("peerlink_ask_session", { session: shop, message: "WAKECHAT-ASKFIRST hello" });
    expect(r.text).toMatch(/is closed/);
    await sleep(2000);
    expect(runs.length).toBe(before);
  }, 120_000);

  it("6. no file of peerlink on Bob's computer holds the question or the answer", async () => {
    expect(filesWith("WAKECHAT-QUESTION")).toEqual([]);
    expect(filesWith("WAKECHAT-ANSWER")).toEqual([]);
  });
});
