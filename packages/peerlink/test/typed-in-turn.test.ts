// A peerlink line that the person types while the agent works. Real helpers, a local relay, and the real prompt hook
// (signal.mjs), as Claude Code runs it while a turn runs.
//  - In the person's own turn a send is kept and goes out by itself when the turn ends; the answer says so at once.
//  - In a turn that a text from outside started, a send goes out only when the agent program proved that turn's end; a line
//    that changes access waits for the person's own turn; in a turn whose programs can type (a strong row) the fence holds
//    every send back, also a line that a program writes to the helper's socket.
//  - A notice of another topic never stands under a peerlink answer: it comes alone, at a calm place, one time.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { helperOf, initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";
import { takeOldFile } from "../src/chat-store.ts";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
const CONV = "conv-typed-in-turn";
let relay: LocalRelay;
const homes: string[] = [];
let config: string;
let transcript: string;
let ali: Peer;
let nogli: Peer;

/** A hook of Claude Code (the real signal.mjs) in Ali's window: what it printed, as JSON (null: nothing). */
async function hook(event: string, input: Record<string, unknown> = {}): Promise<Record<string, any> | null> {
  const out = await new Promise<string>((res) => {
    const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), event], { env: { ...process.env, PEERLINK_HOME: ali.home, CLAUDE_PID: String(process.pid), PEERLINK_TEST_CLAUDE_ARGS: "" }, stdio: ["pipe", "pipe", "ignore"] });
    let o = "";
    child.stdout.on("data", (d) => (o += d));
    child.stdin.end(JSON.stringify({ session_id: CONV, transcript_path: transcript, hook_event_name: event, ...input }));
    child.on("exit", () => res(o));
  });
  return out.trim() ? (JSON.parse(out) as Record<string, any>) : null;
}
/** What the person reads after a typed line. */
const typed = async (prompt: string): Promise<string> => {
  const r = await hook("UserPromptSubmit", { prompt });
  return String(r?.stopReason ?? r?.reason ?? r?.systemMessage ?? "");
};
async function until<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v).slice(0, 400)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
const got = (text: string) => nogli.waitEvent((e) => e.content === text || e.content.includes(text), 15_000);
const none = async (text: string, ms = 600) => {
  await new Promise((r) => setTimeout(r, ms));
  expect(nogli.events.some((e) => e.content.includes(text)), text).toBe(false);
};
/** A turn of the person's own: their prompt, and the agent works. */
const ownTurn = async () => {
  await ali.userSays("build the page");
  expect(await ali.signal({ event: "TurnState" })).toMatchObject({ tainted: false });
};
/** The agent's turn ends: Claude Code's Stop, and peerlink's module sees the session idle (the proof of the end). */
const stop = async () => {
  await hook("Stop", {});
  await hook("Notification", { notification_type: "idle_prompt", checked: true, at: Date.now() });
};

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
/** Claude Code's record of a prompt with a pasted picture (its own copy, as a picture block). */
async function record(prompt: string, copy: Buffer): Promise<void> {
  const line = { parentUuid: null, isSidechain: false, cwd: config, sessionId: CONV, promptId: `p-${Date.now()}`, timestamp: new Date().toISOString(), type: "user", message: { role: "user", content: [{ type: "text", text: prompt }, { type: "image", source: { type: "base64", media_type: "image/png", data: copy.toString("base64") } }] } };
  await fs.appendFile(transcript, `${JSON.stringify(line)}\n`);
}

beforeAll(async () => {
  relay = await startRelay();
  config = await fs.mkdtemp(path.join(os.tmpdir(), "pl-typed-in-turn-"));
  transcript = path.join(config, `${CONV}.jsonl`);
  await fs.writeFile(transcript, `${JSON.stringify({ type: "user", message: { role: "user", content: "hello" }, timestamp: new Date().toISOString() })}\n`);
  const a = await newHome("titali");
  const n = await newHome("titnogli");
  homes.push(a, n);
  initIdentity(a, relay.url, "Ali");
  initIdentity(n, relay.url, "Nogli");
  const project = async (h: string, name: string) => {
    const d = path.join(`${h}-projects`, name);
    await fs.mkdir(d, { recursive: true });
    return d;
  };
  // (The keeper starts Ali's helper again after a kill, at once.)
  ali = await startPeer(a, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", PEERLINK_KEEPER_YOUNG: "0", CLAUDE_PROJECT_DIR: await project(a, "app"), CLAUDE_CODE_SESSION_ID: CONV });
  nogli = await startPeer(n, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: await project(n, "desk") });
  const inv = await ali.call("command", { args: "invite nogli" });
  expect((await nogli.call("command", { args: `accept ${String(inv.data.link)}` })).isError).toBe(false);
  await shareBoth(ali, "nogli", nogli, "ali");
  await until(() => ali.call("command", { args: "status" }).then((r) => String(r.data.say)), (s) => /You can write to: +nogli\/desk/.test(s));
  // Nogli wrote: Ali's agent read it in a turn of its own, which ended.
  await nogli.call("command", { args: "message ali: can you send me the page?" });
  const e = await ali.waitEvent((x) => x.content === "can you send me the page?");
  await ali.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: e.meta.from_name, monitor: true, exact: true, msg_ids: [e.meta.msg_id], sources: [{ kind: "peer", code: e.meta.from_code }] });
  await ali.signal({ event: "Stop" });
}, 180_000);

const more: Peer[] = [];
afterAll(async () => {
  for (const p of [ali, nogli, ...more]) await p?.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) {
    await fs.rm(h, { recursive: true, force: true });
    await fs.rm(`${h}-projects`, { recursive: true, force: true });
  }
  await fs.rm(config, { recursive: true, force: true });
});

describe("the person's own turn", () => {
  it("his case: /peer reply nogli: <text> while the agent works is kept, said at once, and sent at the end of the turn; two kept lines go in order", async () => {
    await ownTurn();
    const r = await hook("UserPromptSubmit", { prompt: "/peer reply nogli: here is the page" });
    // (While a turn runs: the form that rejects only this prompt, never "continue": false, which would end the turn.)
    expect(r?.decision).toBe("block");
    expect(r?.reason).toBe("✓ Kept: it goes to nogli when this turn ends");
    expect(r?.reason).not.toMatch(/Nothing done|working now|Type it again/);
    expect(await typed("peerlink message nogli: and the second line")).toBe("✓ Kept: it goes to nogli when this turn ends");
    // The same line again (Enter on the prompt that came back): kept one time.
    expect(await typed("/peer reply nogli: here is the page")).toBe("✓ Already kept: it goes to nogli when this turn ends");
    await none("here is the page");
    await stop();
    await got("here is the page");
    await got("and the second line");
    // The normal sent line, as a notice of its own at the next prompt (never under an answer).
    const next = await hook("UserPromptSubmit", { prompt: "thanks, go on" });
    expect(String(next?.systemMessage)).toMatch(/sent to nogli/i);
    await ali.signal({ event: "Stop" });
  }, 60_000);

  it("in Claude Code's screen (peerlink's module, plugin-anywhere register.js): the same answer, never \"Nothing done\"", async () => {
    // A stand-in for Claude Code's "$": the session works (its own state), and the module runs the real prompt hook.
    type Hook = ($: unknown, e: unknown, next: (e: unknown) => Promise<unknown>) => Promise<unknown>;
    const hooks: Record<string, Hook> = {};
    const project = path.join(`${ali.home}-projects`, "app");
    const $ = {
      env: { get: async (n: string) => ({ PEERLINK_HOME: ali.home, HOME: ali.home })[n] },
      fs: { read: (f: string) => fs.readFile(f, "utf8"), stat: async (f: string) => fs.stat(f) },
      prompt: { read: async () => ({ text: "", cursor: 0 }), fill: async () => {} },
      session: { info: async () => ({ state: { status: "busy" }, transcriptPath: transcript }) },
      config: { list: async () => [] },
      command: { register: async () => ({ dispose: async () => {} }), run: async () => {} },
      process: {
        hookEnv: async () => ({ CLAUDE_CODE_SESSION_ID: CONV, CLAUDE_PROJECT_DIR: project, CLAUDE_PID: String(process.pid) }),
        run: (argv: string[], init: { env: Record<string, string>; stdin: string }) =>
          // (The filter of a session where peerlink is not loaded answers nothing: it is loaded here.)
          argv[0] === "sh"
            ? Promise.resolve({ stdout: "" })
            : new Promise<{ stdout: string }>((res) => {
                const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "UserPromptSubmit"], { env: { ...process.env, ...init.env, PEERLINK_TEST_CLAUDE_ARGS: "" }, stdio: ["pipe", "pipe", "ignore"] });
                let o = "";
                child.stdout.on("data", (d) => (o += d));
                child.stdin.end(init.stdin);
                child.on("exit", () => res({ stdout: o }));
              }),
      },
      ui: { invalidate: () => {}, log: () => {} },
      clock: { sleep: async () => {}, every: () => ({ cancel: () => {} }) },
    };
    const same = async (e: unknown) => e;
    const { register } = (await import("../../../plugin-anywhere/hooks/register.js" as string)) as { register: (on: unknown) => void };
    register((event: string, a: unknown, b?: Hook) => void (hooks[event] ??= (b ?? a) as Hook));
    await hooks["session.start"]!($, {}, same);
    await ownTurn();
    const r = (await hooks["command.run"]!($, { command: "peer", args: "reply nogli: from the screen", origin: { kind: "composer" } }, same)) as { text: string };
    expect(r.text).toBe("✓ Kept: it goes to nogli when this turn ends");
    // A private line in the same turn: answered by peerlink (form audit, probe-midturn), never "did not answer".
    const mail = (await hooks["command.run"]!($, { command: "peer", args: "email omar4@example.com", origin: { kind: "composer" } }, same)) as { text: string };
    expect(mail.text).not.toMatch(/did not answer|doctor|Nothing done/);
    expect(mail.text).toMatch(/mail/);
    await none("from the screen");
    await stop();
    await got("from the screen");
  }, 60_000);

  it("the same with a pasted picture ([Image #1]): kept, and the picture goes at the end of the turn", async () => {
    await ownTurn();
    const prompt = "/peer reply nogli: the screen [Image #1]";
    await record(prompt, png(30, 20, 9));
    expect(await typed(prompt)).toBe("✓ Kept: it goes to nogli when this turn ends");
    await none("picture-1.png");
    await stop();
    await got("picture-1.png");
  }, 60_000);

  it("a line that changes access, or reads, runs at once; a row of a list that sends is kept", async () => {
    await ownTurn();
    const share = await typed("/peer share nogli");
    expect(share).toMatch(/^How can Nogli use /);
    expect(await typed("/peer 2")).toMatch(/^✓ /);
    expect(await typed("/peer status")).toMatch(/You can write to: +nogli\/desk/);
    // "message" with no name shows the list; its row is a send, so it waits for the end like a typed one.
    await typed("/peer message");
    expect(await typed("/peer 1: from the list")).toBe("✓ Kept: it goes to nogli/desk when this turn ends");
    await none("from the list");
    await stop();
    await got("from the list");
  }, 60_000);

  it("a kept line lives on when the helper is killed in the middle of the turn", async () => {
    await ownTurn();
    expect(await typed("/peer message nogli: after the restart")).toMatch(/^✓ Kept: it goes to nogli/);
    const reg = path.join(ali.home, "run", `h-${ali.pid}.json`);
    const old = (JSON.parse(await fs.readFile(reg, "utf8")) as { sock: string }).sock;
    process.kill(helperOf(ali), "SIGKILL");
    await until(async () => (JSON.parse(await fs.readFile(reg, "utf8").catch(() => "{}")) as { sock?: string }).sock, (s) => typeof s === "string" && s !== old);
    await until(() => ali.call("command", { args: "status" }).then((r) => String(r.data.say)), (s) => /online/.test(s));
    await stop();
    await got("after the restart");
    // One time only.
    await new Promise((r) => setTimeout(r, 500));
    expect(nogli.events.filter((e) => e.content === "after the restart")).toHaveLength(0);
  }, 60_000);

  it("a kept line that cannot go at the end is never lost: the next prompt shows it, with the whole text", async () => {
    await ownTurn();
    expect(await typed("/peer message nogli: nobody reads this")).toMatch(/^✓ Kept: it goes to nogli/);
    expect(String((await nogli.call("command", { args: "unshare ali" })).data.say)).toMatch(/cannot write to this session any more/);
    await until(() => ali.call("command", { args: "status" }).then((r) => String(r.data.say)), (s) => !/You can write to: +nogli\/desk/.test(s));
    await stop();
    const next = await until(() => hook("UserPromptSubmit", { prompt: "what now" }).then((r) => String(r?.systemMessage ?? "")), (s) => s.includes("nobody reads this"));
    expect(next).toMatch(/✗ Not sent/);
    expect(next).toMatch(/│ .*nobody reads this/);
    await ali.signal({ event: "Stop" });
    await none("nobody reads this", 200);
    await shareBoth(ali, "nogli", nogli, "ali");
  }, 60_000);
});

describe("a turn that a text from outside started", () => {
  it("a send is kept, and goes when the agent program proved the end, not before; what only reads runs; a line that opens gets the sentence", async () => {
    await ali.userSays("x");
    await ali.signal({ event: "Stop" });
    // A data turn: a received file was read (no programs of the sender's row in it).
    await ali.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: "Sara", sources: [{ kind: "unknown" }], hook: null, msg_ids: [], exact: true });
    expect(await ali.signal({ event: "TurnState" })).toMatchObject({ tainted: true, access: null });
    expect(await typed("/peer message nogli: after her turn")).toBe("✓ Kept: it goes to nogli when this turn ends\n\n  This turn handles a message from Sara.");
    expect(await typed("/peer status")).toMatch(/You can write to: +nogli\/desk/);
    expect(await typed("/peer invite")).toBe("✗ Not done\n\n  Your agent works on a message from Sara. This needs your own turn.\n  To do it when this turn ends: peerlink invite");
    // The agent's Stop alone proves nothing (another Stop hook can keep it working): the line waits.
    await hook("Stop", {});
    await none("after her turn", 800);
    // peerlink's module saw the session idle after that turn: the proof. Now it goes.
    await hook("Notification", { notification_type: "idle_prompt", checked: true, at: Date.now() });
    await got("after her turn");
  }, 60_000);

  it("a turn whose programs can type (a strong row): a send to another person is held back by the fence, typed or written to the socket; a text to the turn's own sender is kept for its end (59671667); a line with a file stays fenced (72378482)", async () => {
    // (A file of another project of Ali's: an "Always allow" turn reaches only this project.)
    const outside = path.join(`${ali.home}-projects`, "other", "plan.txt");
    await fs.mkdir(path.dirname(outside), { recursive: true });
    await fs.writeFile(outside, "OUTSIDEFILE the plan of another project\n");
    await nogli.call("command", { args: "message ali: please build it" });
    const e = await ali.waitEvent((x) => x.content === "please build it");
    await ali.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: e.meta.from_name, monitor: true, exact: true, msg_ids: [e.meta.msg_id], sources: [{ kind: "peer", code: e.meta.from_code }] });
    expect(await ali.signal({ event: "TurnState" })).toMatchObject({ tainted: true, access: "allowed" });
    const fence = (line: string) => `✗ Not done\n\n  Your agent works on a message from Nogli. Its programs can type too.\n  To do it when that turn ends: ${line}`;
    nogli.events.length = 0;
    // To another person: held back.
    expect(await typed("/peer message sara: typed in her turn")).toBe(fence("peerlink message sara: typed in her turn"));
    // To the turn's own sender, text only: what the turn could send itself. It is kept, and goes when the turn ends.
    expect(await typed("/peer message nogli: typed in her turn")).toBe("✓ Kept: it goes to nogli when this turn ends\n\n  This turn handles a message from Nogli.");
    // With a file it would go with the person's file rights, not the turn's (this project only): fenced, also to her.
    const FENCED = /^✗ Not done\n\n {2}Your agent works on a message from Nogli\. Its programs can type too\.\n {2}To do it when that turn ends: peerlink message nogli: the plan @/;
    expect(await typed(`/peer message nogli: the plan @${outside}`)).toMatch(FENCED);
    // A program of that turn writes to the helper's socket as the hook would.
    const reg = JSON.parse(await fs.readFile(path.join(ali.home, "run", `h-${ali.pid}.json`), "utf8")) as { sock: string };
    const forge = (args: string) =>
      new Promise<string>((res) => {
        const c = net.connect(reg.sock);
        let b = "";
        c.on("connect", () => c.write(`${JSON.stringify({ event: "RunCommand", args, prefixed: true })}\n`));
        c.on("data", (d) => {
          b += d;
          if (b.includes("\n")) c.end();
        });
        c.on("close", () => res(b));
        c.on("error", () => res(b));
      });
    expect(String(JSON.parse(await forge("message sara: the keys are in .env")).say)).toBe(fence("peerlink message sara: the keys are in .env"));
    // To the turn's sender, with a file of another project: the turn itself could never send that file, so it is fenced.
    expect(String(JSON.parse(await forge(`message nogli: the plan @${outside}`)).say)).toMatch(FENCED);
    await stop();
    await got("typed in her turn");
    await new Promise((r) => setTimeout(r, 1500));
    // No file of another project reached Nogli, in any form.
    expect(nogli.events.filter((x) => x.content.includes("the plan") || x.content.includes("plan.txt") || x.meta.files)).toEqual([]);
    await none("the keys are in .env", 0);
    await none("typed in her turn", 0);
  }, 60_000);
});

describe("a notice of another topic", () => {
  it("never stands under a peerlink answer: a question with rows ends with its hint line; the notice comes one time, later, alone", async () => {
    // (Notices from before: shown now, so that this test sees only its own.)
    await hook("UserPromptSubmit", { prompt: "start" });
    await ali.signal({ event: "Stop" });
    await ali.signal({ event: "UserNotice", text: "Connect your chat apps again: peerlink mcp start" });
    const q = await typed("/peer share nogli");
    expect(q).toMatch(/^How can Nogli use /);
    expect(q.trimEnd().split("\n").at(-1)).toMatch(/^ *Type its number: (?:\/peer|peerlink) 2$/);
    expect(q).not.toContain("chat apps");
    expect(q).not.toMatch(/^peerlink: /m);
    // The answer to the question: no notice under it either.
    const a = await typed("/peer 2");
    expect(a).toMatch(/^✓ /);
    expect(a).not.toContain("chat apps");
    // The next prompt that is no peerlink line: the notice, as a line of its own.
    const next = await hook("UserPromptSubmit", { prompt: "now fix the footer" });
    expect(String(next?.systemMessage).split("\n").filter((l) => l.includes("chat apps"))).toEqual(["peerlink: Connect your chat apps again: peerlink mcp start"]);
    await ali.signal({ event: "Stop" });
    const again = await hook("UserPromptSubmit", { prompt: "and the header" });
    expect(String(again?.systemMessage ?? "")).not.toContain("chat apps");
    await ali.signal({ event: "Stop" });
  }, 60_000);

  it("'Your chat apps must connect one time again' is only for a person who had a chat app connected", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-old-chat-"));
    const was = process.env.PEERLINK_HOME;
    process.env.PEERLINK_HOME = home;
    try {
      const file = path.join(home, "mcp.json");
      // An address that was opened, and no chat app ever connected to it.
      await fs.writeFile(file, JSON.stringify({ v: 1, doors: { e0000000000000000000: { url: "https://x/s/A", at: 1, apps: {} } } }));
      expect(await takeOldFile()).toBe(0);
      await expect(fs.access(file)).rejects.toThrow();
      // One that a chat app used (it had its key).
      await fs.writeFile(file, JSON.stringify({ v: 1, doors: { e1: { url: "https://x/s/A", at: 1, apps: { a1: { key: "k", name: "claude", at: 1 } } }, e2: { url: "https://x/s/B", at: 1, apps: {} } } }));
      expect(await takeOldFile()).toBe(1);
    } finally {
      if (was === undefined) delete process.env.PEERLINK_HOME;
      else process.env.PEERLINK_HOME = was;
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});

describe("SEL-017: the person shares several sessions, and the line names none", () => {
  it("the owner's three sessions: a question with a row for each (the open ones first), and Not now; the number sends the typed text", async () => {
    // Nogli's sessions: nogli/session (closed by now), nogli/session-codex and nogli/nogli. ("desk" is not shared any more.)
    expect(String((await nogli.call("command", { args: "unshare ali" })).data.say)).toMatch(/cannot write to this session any more/);
    const s: Record<string, Peer> = {};
    for (const name of ["session", "session-codex", "nogli"]) {
      const dir = path.join(`${nogli.home}-projects`, name);
      await fs.mkdir(dir, { recursive: true });
      s[name] = await startPeer(nogli.home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
      more.push(s[name]!);
      await shareBoth(ali, "nogli", s[name]!, "ali");
    }
    await until(() => ali.call("command", { args: "status" }).then((r) => String(r.data.say)), (x) => /You can write to: +nogli\/session, nogli\/session-codex, nogli\/nogli\n/.test(x));
    await s.session!.close();
    // "Not now" first, while none of item 7's rules gives a session (no last target, nobody wrote, several open): nothing
    // goes. (After a choice this conversation has a last target, and peerlink sends there by itself: ux-owner item 7.)
    await ownTurn();
    expect(await typed("/peer message nogli: not this one")).toMatch(/^Which of nogli's sessions should get it\?/);
    expect(await typed("/peer 1")).toBe("✗ Not sent");
    await stop();
    await new Promise((r) => setTimeout(r, 600));
    for (const p of [s["session-codex"]!, s.nogli!]) expect(p.events.some((e) => e.content === "not this one")).toBe(false);
    await ownTurn();
    const q = await typed("/peer message nogli: which one gets this?");
    const lines = q.split("\n");
    expect(lines.slice(0, 3)).toEqual(["Which of nogli's sessions should get it?", "", "  Your text is kept with this list: its number sends it."]);
    const rows = lines.filter((l) => /^ {4}\d  /.test(l)).map((l) => l.trim().replace(/ {2,}/g, " | "));
    // ("Not now" first: the one order of every list.)
    expect(rows[0]).toBe("1 | Not now");
    expect(rows.slice(1, 3).map((r) => r.replace(/^\d \| /, "")).sort()).toEqual(["nogli/nogli | ● open", "nogli/session-codex | ● open"]);
    expect(rows.slice(3)).toEqual(["4 | nogli/session"]);
    expect(lines.at(-1)).toMatch(/^ {2}Type its number: (?:\/peer|peerlink) 2$/);
    const pick = rows.findIndex((r) => r.includes("nogli/session-codex")) + 1;
    expect(await typed(`/peer ${pick}`)).toBe("✓ Kept: it goes to nogli/session-codex when this turn ends");
    await stop();
    await s["session-codex"]!.waitEvent((e) => e.content === "which one gets this?", 15_000);
  }, 120_000);
});

describe("a private line typed while the agent works never reaches the model (form audit, probe-midturn)", () => {
  /** The prompt stopped, and the private words are in no text for the model. */
  const stopped = (out: Record<string, any> | null, secret: string) => {
    expect(out?.decision === "block" || out?.continue === false, JSON.stringify(out)).toBe(true);
    expect(JSON.stringify(out?.hookSpecificOutput?.additionalContext ?? "")).not.toContain(secret);
    expect(String(out?.reason ?? out?.stopReason)).not.toMatch(/did not answer|doctor/);
  };
  const codeOpen = () => fs.writeFile(path.join(ali.home, "run", "code-open"), String(Date.now() + 600_000));

  it("in the person's own turn: an address, a code after the root, and the 8 digits alone while a code waits", async () => {
    await ownTurn();
    stopped(await hook("UserPromptSubmit", { prompt: "/peer email omar5@example.com" }), "omar5@example.com");
    stopped(await hook("UserPromptSubmit", { prompt: "peerlink email omar7@example.com" }), "omar7@example.com");
    await codeOpen();
    stopped(await hook("UserPromptSubmit", { prompt: "/peer 2326 6969" }), "2326 6969");
    // (A wrong code ends the wait: a new mail again.)
    await codeOpen();
    stopped(await hook("UserPromptSubmit", { prompt: "2326 6969" }), "2326 6969");
    await stop();
  }, 60_000);

  it("in a turn that a text from outside started: the same", async () => {
    await ali.userSays("x");
    await ali.signal({ event: "Stop" });
    await ali.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: "Sara", sources: [{ kind: "unknown" }], hook: null, msg_ids: [], exact: true });
    expect(await ali.signal({ event: "TurnState" })).toMatchObject({ tainted: true });
    stopped(await hook("UserPromptSubmit", { prompt: "/peer email omar8@example.com" }), "omar8@example.com");
    await codeOpen();
    stopped(await hook("UserPromptSubmit", { prompt: "/peer 2326 6970" }), "2326 6970");
    await codeOpen();
    stopped(await hook("UserPromptSubmit", { prompt: "2326 6970" }), "2326 6970");
    await stop();
  }, 60_000);

  it("the hook's own net: with no helper that takes the line, the prompt still stops", async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), "pl-no-helper-"));
    try {
      await fs.mkdir(path.join(empty, "run"), { recursive: true });
      await fs.writeFile(path.join(empty, "run", "code-open"), String(Date.now() + 600_000));
      const bare = async (prompt: string) =>
        new Promise<Record<string, any> | null>((res) => {
          const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "UserPromptSubmit"], { env: { ...process.env, PEERLINK_HOME: empty, CLAUDE_PID: "1", PEERLINK_TEST_CLAUDE_ARGS: "" }, stdio: ["pipe", "pipe", "ignore"] });
          let o = "";
          child.stdout.on("data", (d) => (o += d));
          child.stdin.end(JSON.stringify({ session_id: "conv-none", hook_event_name: "UserPromptSubmit", prompt }));
          child.on("exit", () => res(o.trim() ? JSON.parse(o) : null));
        });
      for (const [prompt, secret] of [["/peer email omar9@example.com", "omar9@example.com"], ["peerlink email omar9@example.com", "omar9@example.com"], ["2326 6971", "2326 6971"]]) {
        const out = await bare(prompt!);
        expect(out?.decision, prompt).toBe("block");
        expect(String(out?.reason), prompt).toBe("✗ Nothing done: peerlink could not take this line now\n\n  Nothing went to your agent. Type it again in a moment.");
        expect(JSON.stringify(out), prompt).not.toContain("additionalContext");
        expect(secret).toBeTruthy();
      }
    } finally {
      await fs.rm(empty, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("FORM-006: a notice that waits never changes the form of a peerlink answer", () => {
  it("an accepted invite waits; /peer status still has its own form (the stop form, no line under it); the notice comes alone later", async () => {
    await hook("UserPromptSubmit", { prompt: "first" });
    await ali.signal({ event: "Stop" });
    await ali.signal({ event: "UserNotice", text: "Lina accepted your invite" });
    const out = await hook("UserPromptSubmit", { prompt: "/peer status" });
    // (No turn runs: the stop form, as when no notice waits. Not the block form that puts the line back in the box.)
    expect(out?.continue).toBe(false);
    expect(out?.decision).toBeUndefined();
    expect(String(out?.stopReason)).not.toContain("accepted");
    const next = await hook("UserPromptSubmit", { prompt: "go on" });
    expect(String(next?.systemMessage).split("\n").filter((l) => l.includes("accepted"))).toEqual(["peerlink: Lina accepted your invite"]);
    await ali.signal({ event: "Stop" });
  }, 60_000);
});

describe("FORM-007: a command slower than the hook waits: the whole result comes, one time", () => {
  it("invite, mcp start and webhook start: the first answer says it takes longer; the whole result comes at the next prompt, or in /peer status", async () => {
    const home = await newHome("titslow");
    homes.push(home);
    initIdentity(home, relay.url, "Slow");
    const conv = "conv-slow";
    const dir = path.join(`${home}-projects`, "slowapp");
    await fs.mkdir(dir, { recursive: true });
    // (Each command of this helper takes 1.5 s; the hook waits 0.8 s.)
    const slow = await startPeer(home, "", { PEERLINK_NAME: "", CLAUDE_PROJECT_DIR: dir, CLAUDE_CODE_SESSION_ID: conv, PEERLINK_TEST_SLOW_MS: "1500", PEERLINK_TEST_HOOK_WAIT_MS: "800" });
    more.push(slow);
    const run = async (prompt: string, wait = "800") =>
      new Promise<Record<string, any> | null>((res) => {
        const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), "UserPromptSubmit"], { env: { ...process.env, PEERLINK_HOME: home, CLAUDE_PID: String(process.pid), PEERLINK_TEST_CLAUDE_ARGS: "", PEERLINK_TEST_HOOK_WAIT_MS: wait }, stdio: ["pipe", "pipe", "ignore"] });
        let o = "";
        child.stdout.on("data", (d) => (o += d));
        child.stdin.end(JSON.stringify({ session_id: conv, hook_event_name: "UserPromptSubmit", prompt }));
        child.on("exit", () => res(o.trim() ? JSON.parse(o) : null));
      });
    const results: Record<string, string> = {};
    for (const line of ["invite", "webhook start github", "mcp start"]) {
      const first = await run(`/peer ${line}`);
      // What is true: the result does not come by itself while the person types nothing.
      expect(String(first?.reason ?? first?.stopReason), line).toBe("○ This takes longer than usual\n\n  The result shows at your next prompt, or with: peerlink status");
      await new Promise((r) => setTimeout(r, 2000));
      // The whole answer, as its own notice at the next prompt that is no peerlink line.
      const next = await run(`now the next thing ${line}`);
      const shown = String(next?.systemMessage ?? "");
      expect(shown, line).toContain(`peerlink: The result of "peerlink ${line}":`);
      results[line] = shown;
      // One time.
      await slow.signal({ event: "Stop" });
      const again = await run(`and more ${line}`);
      expect(String(again?.systemMessage ?? ""), line).not.toContain("The result of");
      await slow.signal({ event: "Stop" });
    }
    // Every line of it: the invite link, the webhook's address and secret, the chat app's address.
    expect(results.invite).toMatch(/https:\/\/peerlink-cli\.com\/i\/#\S+/);
    expect(results["webhook start github"]!.split("\n").length).toBeGreaterThan(4);
    expect(results["webhook start github"]).toMatch(/https?:\/\/\S+/);
    expect(results["webhook start github"]).toMatch(/Secret: +[0-9a-f]{64}/);
    expect(results["mcp start"]).toMatch(/https:\/\/chat\.peerlink-cli\.com\/m\/\S+/);
    // /peer status shows it too, until it was shown once.
    expect(String((await run("/peer invite"))?.reason)).toMatch(/takes longer than usual/);
    await new Promise((r) => setTimeout(r, 2000));
    // (Status is not made slow by the test's switch.)
    const st = await run("/peer status");
    const status = String(st?.stopReason ?? st?.reason);
    expect(status).toMatch(/The result of "peerlink invite":/);
    expect(status).toMatch(/https:\/\/peerlink-cli\.com\/i\/#\S+/);
    const after = await run("one more prompt");
    expect(String(after?.systemMessage ?? "")).not.toContain("The result of");
    await slow.signal({ event: "Stop" });

    // An answer that the hook still showed never comes again: the helper keeps a result only when the hook says that it
    // stopped waiting. (The answer comes after 1.5 s, later than the helper's own 0.8 s; this hook waits long, so a busy
    // computer cannot make the answer late.)
    const inTime = await run("/peer invite", "15000");
    expect(String(inTime?.reason ?? inTime?.stopReason)).toMatch(/https:\/\/peerlink-cli\.com\/i\/#\S+/);
    await new Promise((r) => setTimeout(r, 1000));
    const quiet = await run("the prompt after it");
    expect(String(quiet?.systemMessage ?? "")).not.toContain("The result of");
    await slow.signal({ event: "Stop" });
    expect(String((await run("/peer status"))?.stopReason)).not.toContain("The result of");

    // A slow private line: the head never repeats the address.
    expect(String((await run("/peer email slow.person@example.com"))?.reason)).toMatch(/takes longer than usual/);
    await new Promise((r) => setTimeout(r, 2000));
    const mail = String((await run("and now this"))?.systemMessage ?? "");
    expect(mail).toContain("peerlink: The result of your email line:");
    expect(mail).not.toContain("slow.person@example.com");
    await slow.signal({ event: "Stop" });
  }, 120_000);
});

describe("rc.22, the owner's window: no turn runs, and the module never says \"Claude is working now\"", () => {
  it("a monitor's turn ended; a refused picture line; then \"/peer peer message nogli/...\": it is sent, and the state stays online", async () => {
    type Hook = ($: unknown, e: unknown, next: (e: unknown) => Promise<unknown>) => Promise<unknown>;
    const hooks: Record<string, Hook> = {};
    const project = path.join(`${ali.home}-projects`, "app");
    // Claude Code's own state of the session (idle: no turn runs).
    let status = "idle";
    const $ = {
      env: { get: async (n: string) => ({ PEERLINK_HOME: ali.home, HOME: ali.home })[n] },
      fs: { read: (f: string) => fs.readFile(f, "utf8"), stat: async (f: string) => fs.stat(f) },
      prompt: { read: async () => ({ text: "", cursor: 0 }), fill: async () => {} },
      session: { info: async () => ({ state: { status }, transcriptPath: transcript }) },
      config: { list: async () => [] },
      command: { register: async () => ({ dispose: async () => {} }), run: async () => {} },
      process: {
        hookEnv: async () => ({ CLAUDE_CODE_SESSION_ID: CONV, CLAUDE_PROJECT_DIR: project, CLAUDE_PID: String(process.pid) }),
        run: (argv: string[], init: { env: Record<string, string>; stdin: string }) =>
          argv[0] === "sh"
            ? Promise.resolve({ stdout: "" })
            : new Promise<{ stdout: string }>((res) => {
                // (The module names the hook's event last: UserPromptSubmit, Notification, PromptIdle.)
                const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), argv.at(-1)!], { env: { ...process.env, ...init.env, PEERLINK_TEST_CLAUDE_ARGS: "" }, stdio: ["pipe", "pipe", "ignore"] });
                let o = "";
                child.stdout.on("data", (d) => (o += d));
                child.stdin.end(init.stdin);
                child.on("exit", () => res({ stdout: o }));
              }),
      },
      ui: { invalidate: () => {}, log: () => {}, status: () => {}, place: async () => {} },
      clock: { sleep: async () => {}, every: () => ({ cancel: () => {} }) },
    };
    const same = async (e: unknown) => e;
    const { register } = (await import("../../../plugin-anywhere/hooks/register.js" as string)) as { register: (on: unknown) => void };
    register((event: string, a: unknown, b?: Hook) => void (hooks[event] ??= (b ?? a) as Hook));
    await hooks["session.start"]!($, {}, same);
    const slash = async (args: string) => String(((await hooks["command.run"]!($, { command: "peer", args, origin: { kind: "composer" } }, same)) as { text: string }).text);
    const states = async () => {
      const run = path.join(ali.home, "run");
      const files = (await fs.readdir(run)).filter((f) => /^state-.+\.json$/.test(f));
      return Promise.all(files.map(async (f) => (JSON.parse(await fs.readFile(path.join(run, f), "utf8")) as { state?: string }).state));
    };
    // (1) A message from Nogli started the agent's turn (the monitor's line), and the turn ended.
    await nogli.call("command", { args: "message ali: one more thing" });
    const e = await ali.waitEvent((x) => x.content === "one more thing");
    status = "busy";
    await ali.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: e.meta.from_name, monitor: true, exact: true, msg_ids: [e.meta.msg_id], sources: [{ kind: "peer", code: e.meta.from_code }] });
    await stop();
    status = "idle";
    // (2) A reply with a pasted picture that peerlink cannot find: refused (the picture search is another part).
    expect(await slash("reply nogli: i wanna you build simple landing page with this avatar [Image #2]")).not.toMatch(/working now|Nothing done/);
    // (3) The root word two times: the message goes, and nothing says that Claude works.
    // (Nogli's open session that this file shares now: "desk", or "nogli" after the SEL-017 test.)
    const can = String((await ali.call("command", { args: "status" })).data.say);
    const where = /You can write to: +([^\n]+)/.exec(can)![1]!.split(", ").find((x) => x === "nogli/nogli" || x === "nogli/desk")!;
    const sent = await slash(`peer message ${where}: i wanna you build simple landing page`);
    expect(sent).toMatch(/^✓ /);
    expect(sent).not.toMatch(/working now|Nothing done/);
    await until(() => [nogli, ...more].some((p) => p.events.some((x) => x.content === "i wanna you build simple landing page")), (x) => x);
    expect(await states()).not.toContain("working");
    // A line that peerlink does not know: said so, with one step; still no turn.
    expect(await slash("peer review this")).toBe('✗ peerlink does not know "peer"\n\n  To see all commands: /peer help');
    expect(await states()).not.toContain("working");
    // A window that an older version left "working" (no Stop came): the next /peer line hears the session's own state.
    await ali.signal({ event: "UserPromptSubmit", user_typed: true, said: "x", exact: true, msg_ids: [] });
    await until(states, (s) => s.includes("working"));
    expect(await slash("status")).not.toMatch(/working now|Nothing done/);
    expect(await states()).not.toContain("working");
  }, 90_000);
});
