// WAKE, the whole way: a real local server, real helpers of two people behind the real keeper, the real hook answers, and
// the real background service (in this test's process, so that the test can play the agent that it starts). The agent
// program itself is the test: it starts peerlink's helper as an agent does, gives it the prompt hook, and replies.
// (The real agent programs: docs/WAKE.md.)
import { execFile } from "node:child_process";
import { promises as fs, readFileSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomInstanceId } from "@peerlink/protocol";
import { loadIdentity } from "../src/identity.ts";
import { RelayConnection, RelayHttp } from "../src/relay-client.ts";
import { WakeService, type Deps } from "../src/service-core.ts";
import { WAKE_PROMPT as HOOK_PROMPT } from "../../../plugin/hooks/lib.mjs";
import { WAKE_PROMPT, type WakeCommand } from "../src/wake.ts";
import { isHeld, loadWake, runIn, runLines, runsNow } from "../src/wake-store.ts";
import { helperOf, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async <T>(f: () => T | Promise<T>, ms = 15_000): Promise<T> => {
  for (const end = Date.now() + ms; ; await sleep(60)) {
    const v = await f();
    if (v || Date.now() > end) return v;
  }
};

let relay: LocalRelay;
let homeA: string;
let homeB: string;
let dirB: string;
let mgr: string;
let alice: Peer;
let bob: Peer | null = null;
let svc: WakeService | null = null;
let conv = "";
let session = "";
/** What the agent of a run does after the hook gave it the message (the test of each case sets it). */
let script: (run: { peer: Peer; context: string; hook: Record<string, unknown> | null; out: (stream: "out" | "err", chunk: string) => void }) => Promise<void> = async () => {};
const runs: Array<{ cmd: WakeCommand; context: string; hook: Record<string, unknown> | null; peer: Peer; out: (stream: "out" | "err", chunk: string) => void }> = [];
let agentEnds: Array<() => void> = [];
/** The agent of a run never starts peerlink's helper (as when the background service dies with the message). */
let silent = false;

const env = (more: Record<string, string> = {}) => ({ PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dirB, PEERLINK_SERVICE_HOST: `fake-files:${mgr}`, PEERLINK_SERVICE_PLATFORM: "darwin", ...more });
const openBob = async (): Promise<Peer> => startPeer(homeB, "", env(conv ? { CLAUDE_CODE_SESSION_ID: conv } : {}));
/** As Claude Code closes a window: its end hook runs (the real script), and the helper is ended in the same moment. */
const closeWindow = async (p: Peer): Promise<void> => {
  await hook("SessionEnd", { session_id: conv, reason: "prompt_input_exit" });
  await p.close();
};
const say = async (p: Peer, args: string): Promise<string> => {
  const r = await p.call("command", { args });
  return String(r.data?.say ?? r.text);
};
const states = async (id: string): Promise<string[]> => {
  await alice.call("command", { args: "status" });
  const o = (JSON.parse(readFileSync(path.join(homeA, "state.json"), "utf8")) as { outgoing?: Array<{ id: string; timeline?: Array<{ state: string; note?: string }> }> }).outgoing?.find((x) => x.id === id);
  return (o?.timeline ?? []).map((e) => (e.note ? `${e.state}: ${e.note}` : e.state));
};
const filesWith = (dir: string, text: string): string[] => {
  // (A file can go away between the list and the read: an atomic write's temporary file. Such a file is not counted.)
  const safe = <T>(f: () => T, or: T): T => {
    try {
      return f();
    } catch {
      return or;
    }
  };
  // (allowed.log: the three rows' own record for the owner of each message that a strong row let in, written as in a
  // window when the session takes the message; DESIGN-access-kinds. Not a store of the run.)
  const all = (d: string): string[] => safe(() => readdirSync(d, { withFileTypes: true }), []).flatMap((f) => (f.isDirectory() ? (f.name === "app" ? [] : all(path.join(d, f.name))) : f.name !== "allowed.log" && safe(() => statSync(path.join(d, f.name)).isFile(), false) ? [path.join(d, f.name)] : []));
  return all(dir).filter((f) => safe(() => readFileSync(f, "utf8").includes(text), false));
};

/** A hook of Claude Code in Bob's window, as Claude Code runs it; gives back what it printed. */
const hook = (event: string, input: object, codex = false): Promise<string> =>
  new Promise((done) => {
    const c = execFile(process.execPath, [path.resolve(here, "../../../plugin/hooks/signal.mjs"), event, ...(codex ? ["--codex"] : [])], { env: { ...process.env, PEERLINK_HOME: homeB, CLAUDE_PID: String(process.pid), PEERLINK_WAKE_RUN: "" } }, (_e, out) => done(out.trim() || "{}"));
    c.stdin!.end(JSON.stringify(input));
  });

/** The background service of Bob's computer, with an agent that this test plays. */
async function startService(limits: Deps["limits"] = {}): Promise<void> {
  process.env.PEERLINK_HOME = homeB;
  const identity = (await loadIdentity())!;
  const { loadContacts } = await import("../src/store.ts");
  svc = new WakeService({
    identity,
    contacts: loadContacts,
    connect: (address) => new RelayConnection(identity.relay!, identity, address, randomInstanceId(), { machine: "", folder: "" }, () => 0) as never,
    post: async (r, e) => void (await new RelayHttp(r, identity).postSigned("/send", { env: e })),
    startRun: (cmd, o) => {
      let peer: Peer | null = null;
      let over = false;
      if (silent) return { pid: 1, kill: () => void (over || ((over = true), o.onExit(143, null))) };
      const end = (code: number): void => {
        if (over) return;
        over = true;
        o.onExit(code, null);
      };
      void (async () => {
        o.onOut("out", '{"type":"system","subtype":"init"}\n');
        // As the agent does it: peerlink's helper is its child, with the variables that the service gave to the agent.
        peer = await startPeer(homeB, "", env({ CLAUDE_CODE_SESSION_ID: String(o.env.PEERLINK_WAKE_CONV), PEERLINK_WAKE_RUN: String(o.env.PEERLINK_WAKE_RUN), PEERLINK_WAKE_CONV: String(o.env.PEERLINK_WAKE_CONV), PEERLINK_TEST_CLAUDE_ARGS: "claude -p --resume x" }));
        // (The run was ended while its agent still started: as the real process group, its helper ends too.)
        if (over) return void (await peer.close().catch(() => {}));
        // The prompt hook of the agent, with the one prompt of the run.
        const hook = await peer.signal({ event: "UserPromptSubmit", session_id: o.env.PEERLINK_WAKE_CONV, user_typed: true, said: cmd.args.find((a) => a === WAKE_PROMPT), wake: true, tainted: false, msg_ids: [] });
        if (process.env.WAKE_DEBUG) console.log("HOOK", JSON.stringify(hook), "\nSTDERR", peer.stderr.slice(-1800));
        const run = { cmd, context: String(hook?.context ?? ""), hook, peer, out: o.onOut };
        runs.push(run);
        await new Promise<void>((done) => {
          agentEnds.push(done);
          void script(run).then(done, done);
        });
        await peer.signal({ event: "Stop", session_id: o.env.PEERLINK_WAKE_CONV }).catch(() => null);
        await closeWindow(peer);
        end(0);
      })().catch(() => end(1));
      return {
        pid: 1,
        kill: () => {
          // (As a real program: the run is over when the agent and its helper are gone, not when the signal is sent.)
          for (const f of agentEnds.splice(0)) f();
          void Promise.resolve(peer?.close())
            .catch(() => {})
            .then(() => end(143));
        },
      };
    },
    log: () => {},
    now: () => Date.now(),
    version: "test",
    limits: { tickMs: 100, ...limits },
  });
  if (process.env.WAKE_DEBUG) {
    const h = svc.handle.bind(svc);
    svc.handle = async (m) => (console.log("SVC", JSON.stringify(m).slice(0, 160)), h(m));
  }
  await svc.start();
}

beforeAll(async () => {
  relay = await startRelay();
  homeA = await newHome("walice");
  homeB = await newHome("wbob");
  dirB = await fs.mkdtemp(path.join(os.tmpdir(), "pl-wshop-"));
  mgr = await fs.mkdtemp(path.join(os.tmpdir(), "pl-wmgr-"));
  initIdentity(homeA, relay.url, "Alice");
  initIdentity(homeB, relay.url, "Bob");
  alice = await startPeer(homeA, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", PEERLINK_WAKE_NOT_KNOWN_MS: "20000", CLAUDE_PROJECT_DIR: await fs.mkdtemp(path.join(os.tmpdir(), "pl-wa-")) });
  bob = await openBob();
  conv = bob.conv;
  await bob.call("accept_invite", { link: (await alice.call("create_invite", { name: "Bob" })).data.link });
  await until(async () => /Bob/.test(await say(alice, "status")));
  expect(await say(bob, "share with Alice ask first")).toMatch(/Alice can write to this session/);
  const eps = Object.values((JSON.parse(readFileSync(path.join(homeB, "endpoints.json"), "utf8")) as { byDir: Record<string, { id: string; shares: string[] }> }).byDir);
  session = eps.find((e) => e.shares.length)!.id;
  await until(() => ((JSON.parse(readFileSync(path.join(homeA, "state.json"), "utf8")) as { reachable?: unknown[] }).reachable ?? []).length > 0);
}, 120_000);

afterEach(() => {
  script = async () => {};
  silent = false;
});

afterAll(async () => {
  await svc?.stop().catch(() => {});
  delete process.env.PEERLINK_HOME;
  await bob?.close().catch(() => {});
  await alice?.close().catch(() => {});
  await relay?.dispose();
  for (const d of [homeA, homeB, dirB, mgr]) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

/** The helper of a run that a test stopped ends a moment later: until then it is the session's own connection. */
const afterStoppedRun = async (): Promise<void> => {
  await until(() => readdirSync(path.join(homeB, "run")).filter((f) => /^h-\d+\.json$/.test(f)).length === 0);
  await sleep(1500);
};

/** The service holds Bob's closed session and is connected at its second address (a moment after the window closed). */
const heldOnline = (): Promise<boolean> => until(() => ((svc?.state() as { sessions?: Array<{ online: boolean }> } | undefined)?.sessions ?? []).some((x) => x.online), 15_000);

/** Alice gets "Always allow" in Bob's session: the person's own typed line, as the rows take it (fast path). */
async function giveStrongRow(p: Peer): Promise<void> {
  const r = await p.signal({ event: "RunCommand", args: "share with Alice always allow", prefixed: true });
  expect(String(r?.say)).toMatch(/Alice is always allowed in this session/);
  // The share list carries the session's second address, sealed for Alice only.
  await until(() => Object.keys((JSON.parse(readFileSync(path.join(homeA, "state.json"), "utf8")) as { wake_to?: Record<string, string> }).wake_to ?? {}).length === 1);
}

describe("wake: the whole way with real helpers", () => {
  it("the hook's fixed prompt is the same line as the one that the service starts an agent with", () => {
    expect(HOOK_PROMPT).toBe(WAKE_PROMPT);
  });

  it("ask first: with no strong row the closed session is closed, at once, and no background service is installed", async () => {
    await closeWindow(bob!);
    bob = null;
    const r = await alice.send("Bob", "are you there");
    expect(String(r.data?.say ?? r.text)).toMatch(/Not sent: .* is closed|is not reachable/);
    expect(Object.values((await (async () => (process.env.PEERLINK_HOME = homeB, loadWake()))()).sessions).filter((x) => isHeld(x))).toEqual([]);
    expect(await fs.readdir(mgr).catch(() => [])).toEqual([]);
  });

  it("installed with the first strong row, kept at a keeper restart, and handed over when the window closes in the normal way", async () => {
    bob = await openBob();
    // (Claude Code's SessionStart hook names its own process: here the test is the agent.)
    await bob.signal({ event: "SessionStart", source: "startup", session_id: conv, claude_pid: process.pid });
    await giveStrongRow(bob);
    process.env.PEERLINK_HOME = homeB;
    expect((await loadWake()).sessions[session]).toMatchObject({ holder: helperOf(bob), keeper: bob.pid, agent_pid: process.pid });
    // The keeper starts the helper again inside the open window: the strong row does not end.
    const old = helperOf(bob);
    process.kill(old, "SIGKILL");
    await until(() => {
      try {
        return helperOf(bob!) !== old;
      } catch {
        return false;
      }
    });
    const now = helperOf(bob);
    const rows = async () => Object.values((JSON.parse(readFileSync(path.join(homeB, "endpoints.json"), "utf8")) as { byDir: Record<string, { id: string; rows?: Record<string, { by?: number }> }> }).byDir).find((e) => e.id === session)?.rows ?? {};
    expect(await until(async () => Object.values(await rows())[0]?.by === now)).toBe(true);
    expect((await loadWake()).sessions[session]).toMatchObject({ holder: now, keeper: bob.pid, agent_pid: process.pid });
    expect(Object.keys((await loadWake()).sessions[session]!.grants).length).toBe(1);
    // The address is Alice's only: it is in no answer for a person.
    const address = Object.values((JSON.parse(readFileSync(path.join(homeA, "state.json"), "utf8")) as { wake_to: Record<string, string> }).wake_to)[0]!;
    expect(await say(alice, "status all")).not.toContain(address);
    expect(await say(alice, "sessions")).not.toContain(address);
    expect(await say(bob, "status all")).not.toContain(address);
    await closeWindow(bob);
    bob = null;
    process.env.PEERLINK_HOME = homeB;
    const rec = await until(async () => Object.values((await loadWake()).sessions).find((x) => isHeld(x)));
    expect(rec).toMatchObject({ endpoint: session, conv, agent: "claude-code", wake: address });
    expect(Object.keys(rec!.grants).length).toBe(1);
    // The first strong row put the service's file on the computer (the stand-in manager's folder).
    expect(readFileSync(path.join(mgr, "Library", "LaunchAgents", "com.peerlink-cli.service.plist"), "utf8")).toContain("service.js");
  });

  it("one run: a strong sender writes to the closed session; the agent starts in the same conversation, reads the message through its hook, and replies", async () => {
    await startService();
    script = async ({ peer, context }) => {
      const id = /msg_id="([0-9A-Z]{26})"/.exec(context)?.[1] ?? /#([0-9A-Z]{8})\b/.exec(context)?.[1];
      await peer.call("reply", id ? { msg_id: id, text: "done: the tests pass" } : { name: "Alice", text: "done: the tests pass" });
    };
    expect(await heldOnline()).toBe(true);
    const r = await alice.send("Bob", "ONE-RUN-4471 please run the tests");
    const said = String(r.data?.say ?? r.text);
    expect(said).toMatch(/^\S+ Sent to bob\//i);
    expect(said).toContain("Its window is closed: the session is opening for you on Bob's computer.");
    const id = String(r.data.msg_id);
    await until(() => runs.length === 1);
    const run = runs[0]!;
    // The agent was started in that conversation with peerlink's fixed line only.
    expect(run.cmd.args.slice(0, 4)).toEqual(["-p", "--resume", conv, WAKE_PROMPT]);
    expect(run.cmd.args.join(" ")).not.toContain("ONE-RUN-4471");
    // The message came through the hook, and the turn is guarded as a turn that another person's message started.
    expect(run.context).toContain("ONE-RUN-4471 please run the tests");
    expect(run.hook).toMatchObject({ tainted: true, from: "Alice" });
    const reply = await alice.waitEvent((e) => /done: the tests pass/.test(e.content), 20_000);
    expect(reply.meta.from_name ?? reply.content).toMatch(/Bob/);
    await until(async () => (await states(id)).includes("replied"));
    // ("read" comes as the reply itself: a quick answer needs no line of its own before it.)
    const st = await states(id);
    expect(st[0]).toBe("sent");
    expect(st).toContain("delivered");
    expect(st.at(-1)).toBe("replied");
    await until(async () => (await runLines()).length === 1);
    expect((await runLines())[0]).toMatchObject({ who: "Alice", end: "replied" });
    expect(runIn(conv)).toBeNull();
    // After the run the session is held again, with the same row.
    expect(isHeld((await loadWake()).sessions[session])).toBe(true);
    expect(await say(alice, "status")).toMatch(/Bob/);
  }, 90_000);

  it("no file: nothing of the message's text is in a file of peerlink on the receiver's computer, during the run or after it", async () => {
    let during: string[] = ["not looked"];
    script = async () => {
      during = filesWith(homeB, "NO-FILE-9913");
    };
    const before = { runs: runs.length, lines: (await runLines()).length };
    expect(await heldOnline()).toBe(true);
    const dbg = await alice.send("Bob", "NO-FILE-9913 a text that stays in memory");
    if (process.env.WAKE_DEBUG) console.log("NOFILE-SEND", JSON.stringify(dbg.data ?? dbg.text).slice(0, 400), JSON.stringify((JSON.parse(readFileSync(path.join(homeA, "state.json"), "utf8")) as { wake_to?: unknown }).wake_to), JSON.stringify((await loadWake()).sessions[session]).slice(0, 300), JSON.stringify(svc!.state()).slice(0, 300));
    await until(() => runs.length === before.runs + 1);
    await until(async () => (await runLines()).length === before.lines + 1);
    if (process.env.WAKE_DEBUG) console.log("NOFILE", JSON.stringify(before), runs.length, JSON.stringify(await runLines()));
    expect(runs[1]!.context).toContain("NO-FILE-9913");
    expect(during).toEqual([]);
    expect(filesWith(homeB, "NO-FILE-9913")).toEqual([]);
  }, 60_000);

  it("needs a yes: a step that the agent refused because nobody could say yes is named to the sender, on the line of the done message", async () => {
    script = async ({ out }) => {
      // Claude Code's last line of a run: the step that it refused (--permission-prompts none).
      out("out", `${JSON.stringify({ type: "result", subtype: "success", permission_denials: [{ tool_name: "Bash", tool_input: { command: "npm publish" } }] })}\n`);
    };
    expect(await heldOnline()).toBe(true);
    const r = await alice.send("Bob", "please publish the package");
    const id = String(r.data.msg_id);
    await until(() => runs.length === 3);
    await until(async () => (await states(id)).some((x) => /needed Bob's yes/.test(x)), 20_000);
    expect(await states(id)).toContain("done: `npm publish` needed Bob's yes, so it was not done");
    expect(await states(id)).not.toContain("waiting_approval");
    await until(async () => (await runLines()).length === 3);
    expect((await runLines())[2]).toMatchObject({ end: "needs_yes" });
  }, 60_000);

  it("two writers: a window that opens the conversation while a run works says so, its helper starts after the run, and the hook holds the person's prompt until then", async () => {
    let release = (): void => {};
    script = () => new Promise<void>((r) => (release = r));
    expect(await heldOnline()).toBe(true);
    await alice.send("Bob", "a long job");
    await until(() => runs.length === 4);
    expect(runIn(conv)).toMatchObject({ for: "Alice" });
    // The window opens: Claude Code runs the start hook, and starts peerlink's helper.
    const start = await hook("SessionStart", { session_id: conv, source: "resume" });
    expect(JSON.parse(start).systemMessage).toMatch(/^peerlink works here for Alice since \d\d:\d\d\n  To end it now: peerlink stop work$/);
    const win = await startPeer(homeB, "", env({ CLAUDE_CODE_SESSION_ID: conv }), { waitOnline: false });
    await sleep(1500);
    // No second helper for the session while the run works.
    expect(await fs.access(path.join(homeB, "run", `h-${win.pid}.json`)).then(() => true, () => false)).toBe(false);
    const held = JSON.parse(await hook("UserPromptSubmit", { session_id: conv, prompt: "go on with my work" }));
    expect(held.decision).toBe("block");
    expect(held.reason).toMatch(/^✗ Not started: peerlink works here for Alice\n/);
    expect(held.reason).toContain("To end the work now: peerlink stop work");
    // Codex: the run goes through Codex's own background program, which serves the window too: its prompt is held the same way.
    const heldCodex = JSON.parse(await hook("UserPromptSubmit", { session_id: conv, prompt: "go on with my work" }, true));
    // (Codex: a stopped prompt, "Hook stopped": Codex keeps a stopped prompt out of the turn as it does a blocked one. FORM-009.)
    expect(heldCodex.continue).toBe(false);
    expect(heldCodex.stopReason).toMatch(/^✗ Not started: peerlink works here for Alice/);
    // (The run's own prompt is never held: it is peerlink's fixed line.)
    expect(await hook("UserPromptSubmit", { session_id: conv, prompt: HOOK_PROMPT }, true)).not.toContain('"block"');
    release();
    await until(async () => (await runLines()).length === 4);
    // After the run the window's helper is the session's helper: the same session, with its row taken back.
    await until(async () => (await win.call("my_code").catch(() => null))?.data?.connection === "online", 15_000);
    expect(await say(win, "status")).toMatch(/Alice always allowed/);
    expect(isHeld((await loadWake()).sessions[session])).toBe(false);
    // The window read the conversation before the run's end: the hook asks the person to read it again first.
    const old = JSON.parse(await hook("UserPromptSubmit", { session_id: conv, prompt: "go on with my work" }));
    expect(old.decision).toBe("block");
    expect(old.reason).toMatch(/^✗ Not started: peerlink worked here for Alice\n\n  This window does not show it yet\./);
    await hook("SessionStart", { session_id: conv, source: "resume" });
    expect(await hook("UserPromptSubmit", { session_id: conv, prompt: "go on with my work" })).not.toContain('"block"');
    await win.signal({ event: "Stop", session_id: conv });
    await closeWindow(win);
    await until(async () => isHeld((await loadWake()).sessions[session]));
  }, 90_000);

  it("stop work: the person ends the run with one line in the window beside it, and the sender reads that it was stopped", async () => {
    script = () => new Promise<void>(() => {});
    expect(await heldOnline()).toBe(true);
    const r = await alice.send("Bob", "a job that is stopped");
    const id = String(r.data.msg_id);
    await until(() => runs.length === 5);
    await until(() => runsNow().length === 1);
    const said = JSON.parse(await hook("UserPromptSubmit", { session_id: conv, prompt: "peerlink stop work" }));
    expect(said.stopReason ?? said.reason).toMatch(/^✓ Stopped the work for Alice/);
    await until(async () => (await states(id)).some((x) => /Bob stopped the work/.test(x)));
    expect((await until(async () => (await runLines())[4]))?.end).toBe("stopped");
    expect(runsNow()).toEqual([]);
    await hook("SessionStart", { session_id: conv, source: "resume" });
  }, 60_000);

  it("stop work, Codex: the person ends the run with `$peerlink stop work` in a Codex window, and the sender reads that it was stopped", async () => {
    script = () => new Promise<void>(() => {});
    await hook("SessionStart", { session_id: conv, source: "resume" });
    await afterStoppedRun();
    expect(await heldOnline()).toBe(true);
    const r = await alice.send("Bob", "a job that is stopped from Codex");
    const id = String(r.data.msg_id);
    await until(() => runsNow().length === 1);
    const said = JSON.parse(await hook("UserPromptSubmit", { session_id: conv, prompt: "$peerlink stop work" }, true));
    expect(said.stopReason ?? said.reason).toMatch(/^✓ Stopped the work for Alice/);
    expect(said.stopReason ?? said.reason).not.toContain("/resume");
    await until(async () => (await states(id)).some((x) => /Bob stopped the work/.test(x)));
    expect(runsNow()).toEqual([]);
  }, 60_000);

  it("service killed (WAKE-006): the background service took the message and then nothing came: the sender reads that it is not known if it was read", async () => {
    silent = true;
    await afterStoppedRun();
    expect(await heldOnline()).toBe(true);
    const r = await alice.send("Bob", "SILENT-5521 the service dies with this in its memory");
    const id = String(r.data.msg_id);
    await until(async () => (await states(id)).includes("delivered"));
    // (The test's time: 20 s; the product's: 5 minutes. A run says "started" or why not within about two minutes.)
    await sleep(21_000);
    expect(await states(id)).toContain("delivered: It is not known if Bob read it.");
    await svc!.handle({ event: "StopWork", all: true });
    await until(() => runsNow().length === 0);
  }, 60_000);

  it("the capture of rc.20 (WAKE-006 red under load): the run's Take finds nothing, and the strong sender's next message reaches the run's helper through the session's own address: it never asks first, and it goes back to the service for the next run", async () => {
    script = () => new Promise<void>(() => {});
    await afterStoppedRun();
    expect(await heldOnline()).toBe(true);
    // The service answers the run's Take with no run: as when the run was stopped before its helper asked, or the answer
    // was lost under load.
    const real = svc!.handle.bind(svc!);
    let noRun = true;
    svc!.handle = async (m) => (noRun && m.event === "Take" ? { run: null } : real(m));
    try {
      const before = runs.length;
      await alice.send("Bob", "ORDER-1 the first message of the run");
      await until(() => runs.length === before + 1);
      expect(runs.at(-1)!.context).toBe("");
      // The next message: the session's own address is the run's helper now.
      const r2 = await alice.send("Bob", "ORDER-2 the next message");
      const id2 = String(r2.data.msg_id);
      await until(async () => (await states(id2)).length > 2);
      await sleep(1500);
      expect((await states(id2)).join(" | ")).not.toMatch(/yes/);
      // It waits at the service, with its grant, for the next run.
      await until(() => ((svc!.state() as { sessions: Array<{ waiting: number }> }).sessions[0]?.waiting ?? 0) === 1);
      noRun = false;
      await svc!.handle({ event: "StopWork", all: true });
      await until(() => runs.length === before + 2, 30_000);
      expect(runs.at(-1)!.context).toContain("ORDER-2 the next message");
    } finally {
      svc!.handle = real;
      noRun = false;
      await svc!.handle({ event: "StopWork", all: true });
      await until(() => runsNow().length === 0);
    }
  }, 90_000);

  it("unshare while the window is closed: the session is dropped at once, the address is new, and the next message is 'closed'", async () => {
    const before = (await loadWake()).sessions[session]!.wake;
    const win = await openBob();
    // (The window took the row back; the unshare is the person's own line there.)
    expect(String((await win.signal({ event: "RunCommand", args: "unshare Alice", prefixed: true }))?.say)).toMatch(/Alice cannot write to this session any more/);
    await closeWindow(win);
    process.env.PEERLINK_HOME = homeB;
    const rec = (await loadWake()).sessions[session];
    expect(rec && isHeld(rec)).toBeFalsy();
    if (rec) expect(rec.wake).not.toBe(before);
    await until(() => ((svc!.state() as { sessions: unknown[] }).sessions ?? []).length === 0, 8000);
    const n = runs.length;
    const r = await alice.send("Bob", "after the unshare").catch((e: Error) => ({ data: { say: e.message }, text: e.message }));
    expect(String((r as { data?: { say?: string }; text: string }).data?.say ?? (r as { text: string }).text)).not.toMatch(/is opening for you/);
    await sleep(800);
    expect(runs.length).toBe(n);
  }, 60_000);

  it("READ-032: a sender with Read only opens the closed session too, and the turn of that run is read only", async () => {
    const win = await openBob();
    expect(String((await win.signal({ event: "RunCommand", args: "share with Alice read only", prefixed: true }))?.say)).toMatch(/^✓ Alice can read in this session/);
    // (With no grant left, the unshare before stopped the service: this row installs it again, as the first one did.)
    expect(readFileSync(path.join(mgr, "Library", "LaunchAgents", "com.peerlink-cli.service.plist"), "utf8")).toContain("service.js");
    await until(() => Object.keys((JSON.parse(readFileSync(path.join(homeA, "state.json"), "utf8")) as { wake_to?: Record<string, string> }).wake_to ?? {}).length === 1);
    await closeWindow(win);
    await startService();
    expect(Object.values((await loadWake()).sessions[session]!.grants).map((g) => g.row)).toEqual(["read"]);
    expect(await heldOnline()).toBe(true);
    let turn: unknown = null;
    script = async ({ peer }) => {
      turn = await peer.signal({ event: "TurnState" });
    };
    const n = runs.length;
    const r = await alice.send("Bob", "READ-ONLY-5520 which tests are there?");
    expect(String(r.data?.say ?? r.text)).toContain("the session is opening for you on Bob's computer.");
    await until(() => runs.length === n + 1);
    await until(() => turn !== null);
    expect(runs.at(-1)!.context).toContain("READ-ONLY-5520 which tests are there?");
    expect(runs.at(-1)!.context).toContain('has "Read only" here');
    expect(turn).toMatchObject({ tainted: true, access: "read" });
    await until(() => runsNow().length === 0);
  }, 60_000);

  it("stop all: `peerlink service stop` ends the service; a closed session opens for nobody", async () => {
    const { serviceStop } = await import("../src/wake-helper.ts");
    const { serviceHost } = await import("../src/service-install.ts");
    const said = await serviceStop(serviceHost({ PEERLINK_SERVICE_HOST: `fake-files:${mgr}`, PEERLINK_SERVICE_PLATFORM: "darwin", PEERLINK_HOME: homeB }));
    expect(said).toContain("Background work: off");
    await until(() => (svc!.state() as { sessions: unknown[] }).sessions.length === 0 && true, 6000);
    expect((await loadWake()).off).toBe(true);
    expect(await fs.readdir(path.join(mgr, "Library", "LaunchAgents")).catch(() => [])).toEqual([]);
  }, 30_000);
});
