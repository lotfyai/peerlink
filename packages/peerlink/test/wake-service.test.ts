// WAKE: the background service, with a stand-in connection and a stand-in agent program. Real keys, real envelopes, a
// real PEERLINK_HOME in a test folder. (The flow with a real helper: wake-flow.test.ts. The real agents: docs/WAKE.md.)
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deriveCode, fromB64, fromUtf8, originOf, toB64, ulid, utf8, type Envelope, type PeerMsgPlain, type ReceiptPlain } from "@peerlink/protocol";
import { boxBeforeNm, boxDecryptAfterNm, boxEncryptAfterNm, genBoxKeyPair, genSignKeyPair, sodiumReady } from "@peerlink/protocol/sodium";
import { Identity } from "../src/identity.ts";
import { WakeService, grantHolds, keyMark, type WakeConn } from "../src/service-core.ts";
import { sessionState, updateState, type Contact } from "../src/store.ts";
import { RunSide, wakeDropWords } from "../src/wake-helper.ts";
import { CODEX_UNTRUSTED, STRONGER_SWITCH, WAKE_PROMPT, codexSkipsGitCheck, failWords, processesBelow, wakeCommand, type WakeCommand } from "../src/wake.ts";
import { WAKE_LINE } from "../src/antigravity.ts";
import { askService, loadWake, newServiceSocket, newWakeId, runIn, runLineText, runLines, runsNow, serviceInfo, updateWake, type WakeRecord } from "../src/wake-store.ts";

const RELAY = "https://relay.test";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async <T>(f: () => T | Promise<T>, ms = 5000): Promise<T> => {
  for (const end = Date.now() + ms; ; await sleep(15)) {
    const v = await f();
    if (v || Date.now() > end) return v;
  }
};

interface Person {
  id: Identity;
  contact: Contact;
}
function person(name: string): Person {
  const sign = genSignKeyPair();
  const box = genBoxKeyPair();
  const file = { v: 2 as const, code: deriveCode({ sign: sign.pk, box: box.pk }), display_name: name, relay: RELAY, sign_pk: toB64(sign.pk), box_pk: toB64(box.pk), keystore: "file" as const, created_at: 1 };
  const id = new Identity(file, { sign_sk: toB64(sign.sk), box_sk: toB64(box.sk) }, { kind: "file", load: async () => null, save: async () => {}, remove: async () => {} });
  return { id, contact: { name, code: file.code, relay: RELAY, sign_pk: file.sign_pk, box_pk: file.box_pk, added_at: 1, verified: "invite" } };
}

/** A message from `from` to `to`, at the address `session`, sealed as a helper seals it. */
function message(from: Person, to: Person, session: string, text: string, at = Date.now()): Envelope {
  const id = ulid();
  const plain: PeerMsgPlain = { t: "msg", id, from: from.id.code, to: to.id.code, to_session: session, created_at: at, hop: 0, relay_origin: originOf(RELAY), text, name: from.contact.name, from_session: "esender0000000000000" };
  const { nonce, ciphertext } = boxEncryptAfterNm(utf8(JSON.stringify(plain)), boxBeforeNm(to.id.boxPk, from.id.boxSk));
  return { v: 1, id, kind: "peer", from: from.id.code, to: to.id.code, session, hop: 0, ts: at, nonce: toB64(nonce), ciphertext: toB64(ciphertext) };
}

class FakeConn implements WakeConn {
  state = "online";
  acked: number[] = [];
  sent: Envelope[] = [];
  /** Frames that the service sent to the server (chat_hold, chat_ok). */
  frames: Array<Record<string, unknown>> = [];
  stopped = false;
  private fn: ((seq: number, env: Envelope) => void) | null = null;
  private onFrame: ((f: Record<string, unknown>) => void) | null = null;
  constructor(readonly address: string) {}
  on(e: string, fn: (...a: never[]) => void): void {
    if (e === "envelope") this.fn = fn as unknown as (seq: number, env: Envelope) => void;
    if (e === "frame") this.onFrame = fn as unknown as (f: Record<string, unknown>) => void;
  }
  sendFrame(f: Record<string, unknown>): boolean {
    this.frames.push(f);
    return this.state === "online";
  }
  /** The server passes a chat app's question to this connection. */
  ask(f: Record<string, unknown>): void {
    this.onFrame?.(f);
  }
  start(): void {}
  ack(seqs: number[]): void {
    this.acked.push(...seqs);
  }
  async request(op: string, args: Record<string, unknown>): Promise<unknown> {
    if (op === "send") this.sent.push(args.env as Envelope);
    return { status: "delivered" };
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.state = "offline";
  }
  /** The server hands a message to this connection. */
  give(seq: number, env: Envelope): void {
    this.fn?.(seq, env);
  }
}

interface FakeRun {
  cmd: WakeCommand;
  cwd: string;
  env: NodeJS.ProcessEnv;
  out: (stream: "out" | "err", chunk: string) => void;
  exit: (code: number | null, error?: NodeJS.ErrnoException | null) => void;
  killed: boolean;
}

let home: string;
let bob: Person;
let sara: Person;
let omar: Person;
let conns: FakeConn[];
let runs: FakeRun[];
let svc: WakeService | null;
let contacts: Contact[];

const record = (name: string, grants: Record<string, Contact>, more: Partial<WakeRecord> = {}): WakeRecord => ({
  endpoint: `e${name.padEnd(19, "0").slice(0, 19)}`,
  name,
  conv: `conv-${name}`,
  dir: home,
  agent: "claude-code",
  wake: newWakeId(),
  grants: Object.fromEntries(Object.values(grants).map((c) => [c.code, { row: "always" as const, since: 1000, key: keyMark(c) }])),
  held: Date.now(),
  bin: "/nowhere/claude",
  ...more,
});

async function hold(...recs: WakeRecord[]): Promise<void> {
  await updateWake((f) => {
    for (const r of recs) f.sessions[r.endpoint] = r;
  });
}

/** How long an agent program needs to end after the signal (ms); null: it does not end. */
let endsIn: number | null = 5;
/** The processes below a run's agent, as the test plays them (wake.ts processesBelow). */
let below: Set<number> = new Set();
/** The one check of a chat app's message, as the test plays it (chat-desk.ts checkChatMessage at the join). */
let checkChat: ((session: string, env: Envelope, grant: (app: { id: string; key: string }, at: number) => boolean) => Promise<{ app: { id: string; name: string }; at: number }>) | undefined = undefined;

async function service(limits: Record<string, number> = {}): Promise<WakeService> {
  svc = new WakeService({
    below: async () => new Set(below),
    ...(checkChat ? { checkChat } : {}),
    chatKeyMark: (a) => `mark-${a.id}`,
    identity: bob.id,
    contacts: async () => contacts,
    connect: (address) => {
      const c = new FakeConn(address);
      conns.push(c);
      return c;
    },
    post: async () => {},
    startRun: (cmd, o) => {
      const r: FakeRun = { cmd, cwd: o.cwd, env: o.env, out: o.onOut, exit: (code, error = null) => o.onExit(code, error), killed: false };
      runs.push(r);
      // (As a real program: it gets the signal, and it is gone a moment later.)
      return { pid: 4242, kill: () => void ((r.killed = true), endsIn === null || setTimeout(() => o.onExit(143, null), endsIn)) };
    },
    log: () => {},
    now: () => Date.now(),
    version: "test",
    limits,
  });
  await svc.start();
  return svc;
}

const connOf = (r: WakeRecord): FakeConn => conns.find((c) => c.address === r.wake && !c.stopped)!;
/** The receipts that a sender got, opened with the sender's keys. */
const receipts = (to: Person): ReceiptPlain[] =>
  conns
    .flatMap((c) => c.sent)
    .filter((e) => e.kind === "receipt" && e.to === to.id.code)
    .map((e) => JSON.parse(fromUtf8(boxDecryptAfterNm(fromB64(e.ciphertext), fromB64(e.nonce!), boxBeforeNm(bob.id.boxPk, to.id.boxSk))!)) as ReceiptPlain);
/** As the run's helper does it: Take, then confirm what it got. */
const take = async (r: WakeRecord, run: string | undefined): Promise<Record<string, unknown>> => {
  const t = await svc!.handle({ event: "Take", endpoint: r.endpoint, run });
  if (typeof t.run === "string") await svc!.handle({ event: "Took", endpoint: r.endpoint, run: t.run, ids: ((t.envelopes as Envelope[] | undefined) ?? []).map((e) => e.id) });
  return t;
};

beforeAll(async () => {
  await sodiumReady();
});

beforeEach(() => {
  below = new Set();
  endsIn = 5;
  checkChat = undefined;
  home = mkdtempSync(path.join(os.tmpdir(), "pl-wake-"));
  process.env.PEERLINK_HOME = home;
  bob = person("Bob");
  sara = person("Sara");
  omar = person("Omar");
  contacts = [sara.contact, omar.contact];
  conns = [];
  runs = [];
  svc = null;
});

afterEach(async () => {
  await svc?.stop();
  delete process.env.PEERLINK_HOME;
  rmSync(home, { recursive: true, force: true });
});

describe("wake: the service holds a closed session", () => {
  it("takes the session: one connection at the session's second address, and nothing for a session with no strong row", async () => {
    const shop = record("shop", { s: sara.contact });
    const plain = { ...record("plain", {}), held: Date.now() };
    await hold(shop, plain);
    await service();
    expect(conns.map((c) => c.address)).toEqual([shop.wake]);
    const st = svc!.state() as { sessions: Array<{ name: string }> };
    expect(st.sessions.map((s) => s.name)).toEqual(["shop"]);
    // The state for the terminal never carries the address.
    expect(JSON.stringify(st)).not.toContain(shop.wake);
    expect(serviceInfo()?.pid).toBe(process.pid);
    expect((await askService({ event: "Ping" }))?.ok).toBe(true);
  });

  it("no hooks, no wake: a closed Antigravity session is not held", async () => {
    await hold(record("agy", { s: sara.contact }, { agent: "antigravity" }));
    await service();
    expect(conns).toEqual([]);
    expect(() => wakeCommand("antigravity", "c1", { bin: "agy" })).toThrow(/Antigravity/);
  });

  it("a record that no helper handed over (no 'held') is not held: the service never makes a grant by itself", async () => {
    const r = record("open", { s: sara.contact });
    delete r.held;
    await hold(r);
    await service();
    expect(conns).toEqual([]);
  });
});

describe("wake: a message for a closed session", () => {
  it("one run: a strong sender's message starts the agent with peerlink's fixed line, and the run's helper takes the message", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    const env = message(sara, bob, shop.wake, "SECRET-TEXT please run the tests");
    connOf(shop).give(7, env);
    await until(() => runs.length === 1);
    expect(connOf(shop).acked).toEqual([7]);
    const run = runs[0]!;
    expect(run.cmd.args).toEqual(["-p", "--resume", "conv-shop", WAKE_PROMPT, "--output-format", "stream-json", "--verbose", "--permission-prompts", "none"]);
    expect(run.cwd).toBe(home);
    expect(run.cmd.args.join(" ")).not.toContain("SECRET-TEXT");
    // The mark of the run, for a window that opens the same conversation.
    const mark = await until(() => runIn("conv-shop"));
    expect(mark).toMatchObject({ for: "Sara", conv: "conv-shop", endpoint: shop.endpoint, service: process.pid });
    // Only the run's own helper gets the message and the grants.
    expect((await take(shop, "wrong")).run).toBeNull();
    const t = await take(shop, run.env.PEERLINK_WAKE_RUN);
    expect(t).toMatchObject({ for: "Sara", address: shop.wake, first: true });
    expect((t.envelopes as Envelope[]).map((e) => e.id)).toEqual([env.id]);
    expect(Object.keys(t.grants as object)).toEqual([sara.contact.code]);
    expect(((await take(shop, run.env.PEERLINK_WAKE_RUN)).envelopes as Envelope[]).length).toBe(0);
    await svc!.handle({ event: "Progress", endpoint: shop.endpoint, replied: true });
    run.exit(0);
    await until(async () => (await runLines()).length === 1);
    expect(runIn("conv-shop")).toBeNull();
    const [line] = await runLines();
    expect(line).toMatchObject({ who: "Sara", session: "shop", end: "replied" });
    expect(runLineText(line!)).toMatch(/^Sara \d\d:\d\d, \d+ s, replied$/);
    // No receipt of the service for a run that went well: the run's helper wrote "read" and "done" itself.
    expect(receipts(sara)).toEqual([]);
  });

  it("one id, one time: a message that a window of the session took already (the same id again, a retry of its sender) starts no run", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    const env = message(sara, bob, shop.wake, "the same message again");
    // The window's helper took this id before it closed (app.ts writes it into the session's list of seen ids).
    await updateState((st) => void (sessionState(st, shop.endpoint).seen[env.id] = Date.now()));
    connOf(shop).give(8, env);
    await until(() => connOf(shop).acked.includes(8));
    await new Promise((r) => setTimeout(r, 300));
    expect(runs).toHaveLength(0);
    expect(receipts(sara)).toEqual([]);
  });

  it("no file: the message is in memory only (nothing of its text is in peerlink's folder, during or after the run)", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    connOf(shop).give(1, message(sara, bob, shop.wake, "ONLY-IN-MEMORY-7731"));
    await until(() => runs.length === 1);
    const all = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? all(path.join(dir, f.name)) : statSync(path.join(dir, f.name)).isFile() ? [path.join(dir, f.name)] : []));
    const holds = () => all(home).filter((f) => readFileSync(f, "utf8").includes("ONLY-IN-MEMORY-7731"));
    expect(holds()).toEqual([]);
    await take(shop, runs[0]!.env.PEERLINK_WAKE_RUN);
    runs[0]!.exit(0);
    await until(async () => (await runLines()).length === 1);
    expect(holds()).toEqual([]);
  });

  it("ask first: a contact with no strong row hears 'closed', and nothing starts", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    const env = message(omar, bob, shop.wake, "hello");
    connOf(shop).give(3, env);
    await until(() => receipts(omar).length === 1);
    expect(receipts(omar)[0]).toMatchObject({ for: env.id, state: "dropped", why: "closed" });
    expect(runs).toEqual([]);
    expect(connOf(shop).acked).toEqual([3]);
  });

  it("stranger: somebody who is no contact, and a blocked contact, start nothing and hear nothing", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    const eve = person("Eve");
    connOf(shop).give(1, message(eve, bob, shop.wake, "hi"));
    contacts = [{ ...sara.contact, blocked: true }, omar.contact];
    connOf(shop).give(2, message(sara, bob, shop.wake, "hi"));
    await sleep(150);
    expect(runs).toEqual([]);
    expect(conns.flatMap((c) => c.sent)).toEqual([]);
  });

  it("a strong row is for these keys and from this time on: other keys, an unverified contact, or a message from before the row open nothing", async () => {
    const g = { row: "always" as const, since: 5000, key: keyMark(sara.contact) };
    expect(grantHolds(g, sara.contact, 6000)).toBe(true);
    expect(grantHolds(g, sara.contact, 4000)).toBe(false);
    expect(grantHolds(g, { ...sara.contact, box_pk: omar.contact.box_pk }, 6000)).toBe(false);
    expect(grantHolds(g, { ...sara.contact, verified: "unverified" }, 6000)).toBe(false);
    expect(grantHolds(g, { ...sara.contact, key_confirm: { since: 1, kind: "rotated" } }, 6000)).toBe(false);
    expect(grantHolds({ ...g, row: "ask" as never }, sara.contact, 6000)).toBe(false);
    expect(grantHolds(undefined, sara.contact, 6000)).toBe(false);
    const shop = record("shop", { s: sara.contact });
    shop.grants[sara.contact.code]!.since = Date.now() + 60_000;
    await hold(shop);
    await service();
    connOf(shop).give(1, message(sara, bob, shop.wake, "from before the row"));
    await until(() => receipts(sara).length === 1);
    expect(receipts(sara)[0]).toMatchObject({ state: "dropped", why: "closed" });
    expect(runs).toEqual([]);
  });

  it("what is not for the session's second address is not this process's: it is not confirmed, so the server keeps it for a window", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    const c = connOf(shop);
    c.give(11, { ...message(sara, bob, shop.wake, "x"), kind: "receipt" });
    c.give(12, { ...message(sara, bob, shop.wake, "x"), kind: "system" } as Envelope);
    c.give(13, message(sara, bob, "x-control", "x"));
    c.give(14, message(sara, bob, shop.endpoint, "to the session's own address"));
    await sleep(120);
    expect(c.acked).toEqual([]);
    expect(runs).toEqual([]);
  });
});

describe("wake: how a run ends", () => {
  it("cannot start: the agent program is gone, and the sender hears why", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    const env = message(sara, bob, shop.wake, "x");
    connOf(shop).give(1, env);
    await until(() => runs.length === 1);
    runs[0]!.exit(null, Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    await until(() => receipts(sara).length === 1);
    expect(receipts(sara)[0]).toMatchObject({ for: env.id, state: "dropped", why: "not_opened", note: "Claude Code is not on that computer any more" });
    expect((await until(async () => (await runLines())[0]))?.end).toBe("not_started");
    await until(() => runsNow().length === 0);
    expect(runsNow()).toEqual([]);
  });

  it("no conversation: the conversation's file is gone, the sender hears it, and the session is closed for everybody from then on", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    connOf(shop).give(1, message(sara, bob, shop.wake, "x"));
    await until(() => runs.length === 1);
    runs[0]!.out("err", "No conversation found with session ID: conv-shop\n");
    runs[0]!.exit(1);
    await until(() => receipts(sara).length === 1);
    expect(receipts(sara)[0]).toMatchObject({ state: "dropped", why: "not_opened", note: "the conversation is gone" });
    await until(() => conns[0]!.stopped);
    expect((svc!.state() as { sessions: unknown[] }).sessions).toEqual([]);
  });

  it("needs a yes: the agent itself refused a step that a window would ask for, and the sender hears which step waits", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    const env = message(sara, bob, shop.wake, "x");
    connOf(shop).give(1, env);
    await until(() => runs.length === 1);
    await take(shop, runs[0]!.env.PEERLINK_WAKE_RUN);
    runs[0]!.out("out", `${JSON.stringify({ type: "result", subtype: "success", permission_denials: [{ tool_name: "Bash", tool_input: { command: "curl https://example.com\n`x`" } }] })}\n`);
    runs[0]!.exit(0);
    await until(() => receipts(sara).length === 1);
    expect(receipts(sara)[0]).toMatchObject({ for: env.id, state: "waiting_approval", note: "curl https://example.com x" });
    expect((await until(async () => (await runLines())[0]))?.end).toBe("needs_yes");
  });

  it("needs a yes, Codex: no line of Codex names the step, so peerlink names none", async () => {
    const shop = record("shop", { s: sara.contact }, { agent: "codex", bin: "/nowhere/codex" });
    await hold(shop);
    await service();
    connOf(shop).give(1, message(sara, bob, shop.wake, "x"));
    await until(() => runs.length === 1);
    expect(runs[0]!.cmd.args).toEqual(["exec", "resume", "conv-shop", WAKE_PROMPT, "--json"]);
    await take(shop, runs[0]!.env.PEERLINK_WAKE_RUN);
    // A command that failed inside the sandbox is no sign: only Codex's own event that a request was refused.
    runs[0]!.out("out", '{"type":"item.completed","item":{"type":"command_execution","command":"curl x","exit_code":6,"status":"failed"}}\n');
    runs[0]!.out("out", '{"type":"exec_approval_request","status":"rejected"}\n{"type":"turn.completed"}\n');
    runs[0]!.exit(0);
    await until(() => receipts(sara).length === 1);
    expect(receipts(sara)[0]!.state).toBe("waiting_approval");
    expect(receipts(sara)[0]!.note).toBeUndefined();
  });

  it("no progress: a run that writes nothing and calls no tool is ended, and the sender hears it", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service({ noProgressMs: 150, tickMs: 40 });
    connOf(shop).give(1, message(sara, bob, shop.wake, "x"));
    await until(() => runs.length === 1);
    await take(shop, runs[0]!.env.PEERLINK_WAKE_RUN);
    await until(() => runs[0]!.killed, 9000);
    expect(receipts(sara)[0]).toMatchObject({ state: "dropped", why: "no_progress" });
    expect((await until(async () => (await runLines())[0]))?.end).toBe("no_progress");
  }, 20_000);

  it("a chat app with a strong row opens a closed session (DESIGN-phone-wake.md): checked with no window, the run gets it with the time of the check, and its answer waits in memory for the app after the run", async () => {
    const shop = record("shop", { s: sara.contact }, { grants: { "mcp:app1": { row: "me" as const, since: 1000, key: "mark-app1" } } });
    await hold(shop);
    const seen: Array<{ session: string; id: string }> = [];
    checkChat = async (session, env, grant) => {
      seen.push({ session, id: env.id });
      // (The real check opens and proves the message; then the grant of the record.)
      if (!grant({ id: "app1", key: "k" }, 2000)) throw new Error("no strong row");
      return { app: { id: "app1", name: "claude chat" }, at: 2000 };
    };
    await service();
    const conn = connOf(shop);
    // The server learns which chat apps this held session opens for, and its word. In memory there; nothing else.
    expect(conn.frames.at(-1)).toEqual({ t: "chat_hold", sessions: [{ session: shop.endpoint, apps: ["app1"], word: "opens" }] });
    const id = ulid();
    conn.give(7, { v: 1, id, kind: "mcp", from: "mcp:app1", to: bob.id.code, session: shop.endpoint, hop: 0, ts: Date.now(), ciphertext: "x" } as Envelope);
    await until(() => runs.length === 1);
    expect(seen).toEqual([{ session: shop.endpoint, id }]);
    expect(conn.acked).toContain(7);
    expect(conn.frames.at(-1)).toMatchObject({ sessions: [{ word: "opening" }] });
    // The run's helper takes it, with the time of the service's check (from this local socket only).
    const t = await take(shop, runs[0]!.env.PEERLINK_WAKE_RUN);
    expect((t.envelopes as Envelope[]).map((e) => e.id)).toEqual([id]);
    expect(typeof (t.checked as Record<string, number>)[id]).toBe("number");
    expect(conn.frames.at(-1)).toMatchObject({ sessions: [{ word: "works" }] });
    // The run's desk copies its answer at once (locked for the app: the service cannot open it).
    expect(await svc!.handle({ event: "ChatAnswer", endpoint: shop.endpoint, id, app: "app1", state: "done", answers: ["LOCKED-ANSWER"] })).toEqual({ ok: true });
    // Another app (no strong row here) gets no copy kept.
    expect(await svc!.handle({ event: "ChatAnswer", endpoint: shop.endpoint, id: ulid(), app: "app2", answers: ["x"] })).toEqual({ ok: false });
    runs[0]!.exit(0);
    await until(() => (conn.frames.at(-1)?.sessions as Array<{ word: string }> | undefined)?.[0]?.word === "done");
    // After the run, a NEW chat conversation asks with no id: peek gives the answer, get gives it, then it is read.
    conn.ask({ t: "chat", n: "p1", do: "peek", app: "app1" });
    await until(() => conn.frames.some((f) => f.n === "p1"));
    expect(conn.frames.find((f) => f.n === "p1")).toMatchObject({ t: "chat_ok", id });
    conn.ask({ t: "chat", n: "g1", do: "get", app: "app1", id, wait: 0 });
    await until(() => conn.frames.some((f) => f.n === "g1"));
    expect(conn.frames.find((f) => f.n === "g1")).toEqual({ t: "chat_ok", n: "g1", found: true, id, state: "done", answers: ["LOCKED-ANSWER"] });
    conn.ask({ t: "chat", n: "p2", do: "peek", app: "app1" });
    await until(() => conn.frames.some((f) => f.n === "p2"));
    expect(conn.frames.find((f) => f.n === "p2")).toMatchObject({ last: { id } });
    // Another app asks for it: nothing. A file: nothing (no file goes to a closed session).
    conn.ask({ t: "chat", n: "g2", do: "get", app: "app2", id });
    conn.ask({ t: "chat", n: "l1", do: "link", app: "app1", link: "x" });
    await until(() => conn.frames.some((f) => f.n === "l1"));
    expect(conn.frames.find((f) => f.n === "g2")).toEqual({ t: "chat_ok", n: "g2", found: false });
    expect(conn.frames.find((f) => f.n === "l1")).toEqual({ t: "chat_ok", n: "l1", found: false });
    // No text of a chat app's message and no answer is in a file of peerlink.
    const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? files(path.join(d, f.name)) : f.isFile() ? [path.join(d, f.name)] : []));
    expect(files(home).filter((f) => readFileSync(f, "utf8").includes("LOCKED-ANSWER"))).toEqual([]);
  }, 20_000);

  it("the server's limit of connections (W-09): a window that cannot connect makes the service give one held session back, the one with no run that waits longest, and it is not held again for 10 minutes", async () => {
    const shop = record("shop", { s: sara.contact }, { held: Date.now() - 60_000 });
    const lab = record("lab", { s: sara.contact }, { held: Date.now() });
    await hold(shop, lab);
    await service();
    expect(connOf(shop)).toBeTruthy();
    expect(connOf(lab)).toBeTruthy();
    expect(await svc!.handle({ event: "Yield" })).toEqual({ yielded: true, session: "shop" });
    expect(await until(() => conns.find((c) => c.address === shop.wake)!.stopped)).toBe(true);
    expect((svc!.state().sessions as Array<{ name: string }>).map((x) => x.name)).toEqual(["lab"]);
    expect(svc!.state().over).toContain("shop");
    // The next look at the file does not take it back.
    await svc!.handle({ event: "Sync" });
    expect((svc!.state().sessions as Array<{ name: string }>).map((x) => x.name)).toEqual(["lab"]);
    // A session whose run works is never given back.
    connOf(lab).give(1, message(sara, bob, lab.wake, "x"));
    await until(() => runs.length === 1);
    expect(await svc!.handle({ event: "Yield" })).toEqual({ yielded: false });
  });

  it("a chat app with no strong row in the closed session: its message is confirmed and dropped, nothing starts, and the app is not named to the server", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    checkChat = async (_s, _e, grant) => {
      if (!grant({ id: "app9", key: "k" }, 2000)) throw new Error("no strong row");
      return { app: { id: "app9", name: "claude chat" }, at: 2000 };
    };
    await service();
    const conn = connOf(shop);
    expect(conn.frames.filter((f) => f.t === "chat_hold")).toEqual([]);
    conn.give(3, { v: 1, id: ulid(), kind: "mcp", from: "mcp:app9", to: bob.id.code, session: shop.endpoint, hop: 0, ts: Date.now(), ciphertext: "x" } as Envelope);
    await until(() => conn.acked.includes(3));
    await sleep(300);
    expect(runs.length).toBe(0);
  });

  it.skipIf(process.platform === "win32")("the processes below a run's agent: a command that it started is there while it runs", async () => {
    const { spawn } = await import("node:child_process");
    const sh = spawn("/bin/sh", ["-c", "sleep 3 & wait"], { stdio: "ignore" });
    await sleep(300);
    const now = await processesBelow(process.pid);
    expect(now.has(sh.pid!)).toBe(true);
    expect([...now].length).toBeGreaterThanOrEqual(2);
    sh.kill("SIGKILL");
  });

  it("a long command is progress: a quiet run whose agent still runs a command it started goes on; when the command ended, the quiet limit ends it", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    below = new Set([501, 502]); // its MCP servers: there from the start
    await service({ noProgressMs: 150, tickMs: 40 });
    connOf(shop).give(1, message(sara, bob, shop.wake, "run the whole test suite"));
    await until(() => runs.length === 1);
    await take(shop, runs[0]!.env.PEERLINK_WAKE_RUN);
    await sleep(100);
    below = new Set([501, 502, 777]); // the build that the agent started: quiet for a long time
    await sleep(900);
    expect(runs[0]!.killed).toBe(false);
    below = new Set([501, 502]); // the build ended, and the run is quiet
    await until(() => runs[0]!.killed, 9000);
    expect(receipts(sara)[0]).toMatchObject({ state: "dropped", why: "no_progress" });
  }, 20_000);

  it("far limit: a run that makes progress all the time goes on, and only the far limit ends it", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service({ noProgressMs: 400, farMs: 1500, tickMs: 40 });
    connOf(shop).give(1, message(sara, bob, shop.wake, "x"));
    await until(() => runs.length === 1);
    await take(shop, runs[0]!.env.PEERLINK_WAKE_RUN);
    const busy = setInterval(() => runs[0]!.out("out", "working\n"), 60);
    await sleep(900);
    // Longer than the quiet limit, with progress: it lives.
    expect(runs[0]!.killed).toBe(false);
    await until(() => runs[0]!.killed, 12_000);
    clearInterval(busy);
    expect(receipts(sara)[0]).toMatchObject({ state: "dropped", why: "far_limit" });
  }, 30_000);

  it("no hooks, no wake: a run in which peerlink's helper never asks for the message is ended, and nothing counts as read", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service({ takeMs: 100, tickMs: 40 });
    connOf(shop).give(1, message(sara, bob, shop.wake, "x"));
    await until(() => runs.length === 1);
    await until(() => runs[0]!.killed, 9000);
    expect(receipts(sara)[0]).toMatchObject({ state: "dropped", why: "not_opened", note: "peerlink did not load in that run" });
  }, 20_000);

  it("stop work: the person ends the run now, and the sender hears it", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    connOf(shop).give(1, message(sara, bob, shop.wake, "x"));
    await until(() => runs.length === 1);
    expect(await svc!.handle({ event: "Running", conv: "conv-shop" })).toMatchObject({ for: "Sara" });
    expect(await svc!.handle({ event: "StopWork", conv: "conv-shop" })).toEqual({ stopped: true, for: "Sara" });
    expect(runs[0]!.killed).toBe(true);
    await until(() => receipts(sara).length === 1);
    expect(receipts(sara)[0]).toMatchObject({ state: "dropped", why: "stopped" });
    expect(await svc!.handle({ event: "StopWork", conv: "conv-shop" })).toEqual({ stopped: false });
    await until(() => runIn("conv-shop") === null);
    expect(runIn("conv-shop")).toBeNull();
  });

  it("a stopped run holds its conversation until its program is gone: no window and no next run starts beside a living agent", async () => {
    // (Before 0.3.10 the mark went with the signal. A window that opened in that moment found the session in the hands of a
    // living program and got a new session that was shared with nobody: "unshare alice" said that Alice had no access.)
    endsIn = 600;
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    connOf(shop).give(1, message(sara, bob, shop.wake, "x"));
    await until(() => runs.length === 1);
    const mark = await until(() => runIn("conv-shop"));
    let said: unknown = null;
    void svc!.handle({ event: "StopWork", conv: "conv-shop" }).then((x) => void (said = x));
    connOf(shop).give(2, message(sara, bob, shop.wake, "the next one"));
    await new Promise((r) => setTimeout(r, 350));
    expect(runIn("conv-shop")?.run).toBe(mark!.run);
    expect(runs.length).toBe(1);
    // ("Stopped" is said when the program is gone.)
    expect(said).toBeNull();
    await until(() => said);
    expect(said).toEqual({ stopped: true, for: "Sara" });
    await until(() => runs.length === 2);
    expect(runs.length).toBe(2);
    expect((await until(() => runIn("conv-shop")))!.run).not.toBe(mark!.run);
  });

  it("a stopped program that does not end holds the conversation only for a fixed time", async () => {
    endsIn = null;
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service({ goneMs: 400 });
    connOf(shop).give(1, message(sara, bob, shop.wake, "x"));
    await until(() => runs.length === 1);
    await until(() => runIn("conv-shop"));
    const stop = svc!.handle({ event: "StopWork", conv: "conv-shop" });
    await new Promise((r) => setTimeout(r, 150));
    expect(runIn("conv-shop")).not.toBeNull();
    await until(() => runIn("conv-shop") === null);
    expect(runIn("conv-shop")).toBeNull();
    expect(await stop).toMatchObject({ stopped: true });
    // Its late end changes nothing.
    runs[0]!.exit(143);
    expect(runIn("conv-shop")).toBeNull();
  });

  it("stop all: every run ends, every connection ends, and the service is gone", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    connOf(shop).give(1, message(sara, bob, shop.wake, "x"));
    await until(() => runs.length === 1);
    const all = conns.slice();
    await svc!.stop();
    expect(runs[0]!.killed).toBe(true);
    expect(all.every((c) => c.stopped)).toBe(true);
    expect(serviceInfo()).toBeNull();
    await until(() => runsNow().length === 0);
    expect(runsNow()).toEqual([]);
    expect(receipts(sara)[0]).toMatchObject({ state: "dropped", why: "stopped" });
  });
});

describe("wake: the limits (for the computer's memory, and against loops)", () => {
  it("one at a time: a second message for the session waits in memory, and goes into the same conversation after the first", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    connOf(shop).give(1, message(sara, bob, shop.wake, "first"));
    await until(() => runs.length === 1);
    const second = message(sara, bob, shop.wake, "second");
    connOf(shop).give(2, second);
    await until(() => receipts(sara).length === 1);
    expect(receipts(sara)[0]).toMatchObject({ for: second.id, state: "queued" });
    expect(runs.length).toBe(1);
    // A message that came to the run's own helper after the run took its messages waits here too.
    await take(shop, runs[0]!.env.PEERLINK_WAKE_RUN);
    const third = message(sara, bob, shop.endpoint, "third");
    expect(await svc!.handle({ event: "Later", endpoint: shop.endpoint, env: third })).toEqual({ mine: true });
    expect(await svc!.handle({ event: "Later", endpoint: shop.endpoint, env: message(omar, bob, shop.endpoint, "no strong row") })).toEqual({ mine: false });
    runs[0]!.exit(0);
    await until(() => runs.length === 2);
    const t = await take(shop, runs[1]!.env.PEERLINK_WAKE_RUN);
    expect((t.envelopes as Envelope[]).map((e) => e.id)).toEqual([second.id, third.id]);
    expect(runs[1]!.cmd.args[2]).toBe("conv-shop");
  });

  it("two at a time: three sessions get a message, two runs start, the third waits and its sender hears 'waiting'", async () => {
    const recs = ["a", "b", "c"].map((n) => record(n, { s: sara.contact }));
    await hold(...recs);
    await service();
    for (const [i, r] of recs.entries()) connOf(r).give(i + 1, message(sara, bob, r.wake, `for ${r.name}`));
    await until(() => runs.length === 2);
    await until(() => receipts(sara).length === 1);
    await sleep(100);
    expect(runs.length).toBe(2);
    expect(receipts(sara)[0]!.state).toBe("queued");
    // (The mark of a run is a file: it is there a moment after the start.)
    await until(() => runsNow().length === 2);
    expect(runsNow().length).toBe(2);
    await take(recs[0]!, runs[0]!.env.PEERLINK_WAKE_RUN);
    runs[0]!.exit(0);
    await until(() => runs.length === 3);
    expect(runs[2]!.cmd.args[2]).toBe("conv-c");
  });

  it("loop limit: the limit of a window for one contact and one session is counted here too", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service({ perHour: 2 });
    for (let i = 1; i <= 3; i++) {
      connOf(shop).give(i, message(sara, bob, shop.wake, `m${i}`));
      await sleep(30);
    }
    await until(() => receipts(sara).some((r) => r.state === "dropped"));
    expect(receipts(sara).filter((r) => r.state === "dropped").map((r) => r.why)).toEqual(["full"]);
  });

  it("no start limit: 50 messages of a strong sender are 50 runs, one after the other", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service({ perHour: 1000, perDay: 1000 });
    for (let i = 0; i < 50; i++) {
      connOf(shop).give(i + 1, message(sara, bob, shop.wake, `m${i}`));
      await until(() => runs.length === i + 1, 4000);
      await take(shop, runs[i]!.env.PEERLINK_WAKE_RUN);
      runs[i]!.exit(0);
    }
    await until(async () => (await runLines()).length === 50, 15_000);
    expect(runs.length).toBe(50);
    expect(receipts(sara).filter((r) => r.state === "dropped")).toEqual([]);
  }, 60_000);

  it("at most 4 sessions are held (the server allows 50 connections for one account); the status names the others", async () => {
    await hold(...["a", "b", "c", "d", "e"].map((n, i) => record(n, { s: sara.contact }, { held: 1000 + i })));
    await service();
    expect(conns.length).toBe(4);
    expect((svc!.state() as { over: string[] }).over).toEqual(["a"]);
  });
});

describe("wake: when a strong row ends while the window is closed", () => {
  it("unshare: the record is gone, so the service drops the session at once; a new address is a new connection", async () => {
    const shop = record("shop", { s: sara.contact });
    const lab = record("lab", { s: sara.contact });
    await hold(shop, lab);
    await service();
    connOf(shop).give(1, message(sara, bob, shop.wake, "first"));
    await until(() => runs.length === 1);
    const old = connOf(shop);
    const oldLab = connOf(lab);
    const address = newWakeId();
    await updateWake((f) => {
      delete f.sessions[shop.endpoint];
      // A strong row was taken away in "lab" from somebody: the others get a new address.
      f.sessions[lab.endpoint]!.wake = address;
    });
    expect(await svc!.handle({ event: "Sync", endpoint: shop.endpoint })).toEqual({ ok: true, held: false });
    await until(() => old.stopped && oldLab.stopped);
    expect(runs[0]!.killed).toBe(true);
    expect(conns.filter((c) => !c.stopped).map((c) => c.address)).toEqual([address]);
    // The old address opens nothing any more.
    oldLab.give(9, message(sara, bob, lab.wake, "to the old address"));
    await sleep(100);
    expect(runs.length).toBe(1);
  });

  it("the file changes with no call (a terminal that did not reach the socket): the service sees it by itself", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    await updateWake((f) => void delete f.sessions[shop.endpoint]);
    await until(() => conns[0]!.stopped, 6000);
  }, 15_000);

  it("the person turned the background work off: the service ends by itself", async () => {
    await hold(record("shop", { s: sara.contact }));
    await service();
    let stopped = false;
    svc!.onStopped = () => void (stopped = true);
    await updateWake((f) => void (f.off = true));
    await until(() => stopped, 6000);
    expect(serviceInfo()).toBeNull();
    expect((await loadWake()).off).toBe(true);
  }, 15_000);
});

describe("wake: the hand-over of a run's messages is idempotent (a slow or busy computer loses nothing)", () => {
  /** The service answers the first Take of the run's helper only after `ms` (null: never). */
  const slowFirstTake = (ms: number | null): void => {
    const real = svc!.handle.bind(svc!);
    let first = true;
    svc!.handle = async (m) => {
      if (m.event !== "Take" || !first) return real(m);
      first = false;
      const answer = await real(m);
      if (ms === null) return new Promise(() => {});
      await sleep(ms);
      return answer;
    };
  };

  it("the late answer: the first answer of Take comes after the helper stopped waiting for it; the helper asks again and gets the same message once, with its grants", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    connOf(shop).give(1, message(sara, bob, shop.wake, "LATE-1"));
    await until(() => runs.length === 1);
    slowFirstTake(4500);
    const side = new RunSide(shop.endpoint, shop.conv, String(runs[0]!.env.PEERLINK_WAKE_RUN));
    const t = await side.take();
    expect(t?.envelopes.length).toBe(1);
    expect(side.took).toBe(true);
    // Confirmed: no later Take gives it again.
    expect(((await svc!.handle({ event: "Take", endpoint: shop.endpoint, run: runs[0]!.env.PEERLINK_WAKE_RUN })).envelopes as unknown[]).length).toBe(0);
  }, 20_000);

  it("the lost answer: the first answer of Take never comes; the helper asks again within the hook's time and gets the message", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    connOf(shop).give(1, message(sara, bob, shop.wake, "LOST-1"));
    await until(() => runs.length === 1);
    slowFirstTake(null);
    const t0 = Date.now();
    const t = await new RunSide(shop.endpoint, shop.conv, String(runs[0]!.env.PEERLINK_WAKE_RUN)).take();
    expect(t?.envelopes.length).toBe(1);
    // Inside the time that the prompt hook waits for the helper (11 s).
    expect(Date.now() - t0).toBeLessThan(11_000);
  }, 20_000);

  it("the double Take: two Takes before the confirmation give the same messages and the same grants; after it, none", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    connOf(shop).give(1, message(sara, bob, shop.wake, "TWICE-1"));
    await until(() => runs.length === 1);
    const run = runs[0]!.env.PEERLINK_WAKE_RUN;
    const a = await svc!.handle({ event: "Take", endpoint: shop.endpoint, run });
    const b = await svc!.handle({ event: "Take", endpoint: shop.endpoint, run });
    expect((b.envelopes as Envelope[]).map((e) => e.id)).toEqual((a.envelopes as Envelope[]).map((e) => e.id));
    expect(b.grants).toEqual(a.grants);
    expect(await svc!.handle({ event: "Took", endpoint: shop.endpoint, run, ids: (a.envelopes as Envelope[]).map((e) => e.id) })).toMatchObject({ ok: true });
    expect(((await svc!.handle({ event: "Take", endpoint: shop.endpoint, run })).envelopes as unknown[]).length).toBe(0);
    // A confirmation of another run, or a second one, changes nothing.
    expect(await svc!.handle({ event: "Took", endpoint: shop.endpoint, run: "another", ids: [] })).toEqual({ ok: false });
  });

  it("the helper dies between Take and its confirmation: the run ends, and the message goes to a new run (its sender hears no refusal)", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    const env = message(sara, bob, shop.wake, "DIES-1");
    connOf(shop).give(1, env);
    await until(() => runs.length === 1);
    // Take, and no confirmation: the helper is gone. The agent ends by itself.
    await svc!.handle({ event: "Take", endpoint: shop.endpoint, run: runs[0]!.env.PEERLINK_WAKE_RUN });
    runs[0]!.exit(0);
    await until(() => runs.length === 2);
    const t = await take(shop, runs[1]!.env.PEERLINK_WAKE_RUN);
    expect((t.envelopes as Envelope[]).map((e) => e.id)).toEqual([env.id]);
    expect(receipts(sara).filter((r) => r.state === "dropped")).toEqual([]);
    runs[1]!.exit(0);
    await until(async () => (await runLines()).length === 2);
  }, 20_000);
});

describe("wake: only this user can be the background service (security pass 6, S4)", () => {
  it("where the service listens is new for each start: a pipe with a random name on Windows; on macOS and Linux the private run folder, or a NEW private folder when that path is too long", async () => {
    const a = await newServiceSocket("win32");
    const b = await newServiceSocket("win32");
    expect(a).toMatch(/^\\\\\.\\pipe\\peerlink-service-[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
    if (process.platform === "win32") return;
    expect(path.dirname(await newServiceSocket())).toBe(path.join(home, "run"));
    // A home so long that a socket path in it does not fit: a new folder, 0700, this user's.
    const long = path.join(home, "x".repeat(90));
    mkdirSync(long, { recursive: true });
    process.env.PEERLINK_HOME = long;
    try {
      const p = await newServiceSocket();
      const dir = path.dirname(p);
      expect(dir.startsWith(os.tmpdir()) || dir.startsWith("/private" + os.tmpdir())).toBe(true);
      const st = statSync(dir);
      expect(st.mode & 0o077).toBe(0);
      expect(st.uid).toBe(process.getuid!());
      expect(path.dirname(await newServiceSocket())).not.toBe(dir);
      rmSync(dir, { recursive: true, force: true });
    } finally {
      process.env.PEERLINK_HOME = home;
    }
  });

  it("a stand-in that listens in the service's place and does not know the key: its answer is refused, so its forged grants never become rows", async () => {
    if (process.platform === "win32") return;
    const net = await import("node:net");
    const dir = mkdtempSync(path.join(os.tmpdir(), "pl-squat-"));
    const sock = path.join(dir, "s.sock");
    const forged = { run: "r1", grants: { "pl-evil": { row: "me", since: 1, key: "k" } }, envelopes: [], proof: "0".repeat(64) };
    const squatter = net.createServer((c) => c.on("data", () => c.end(`${JSON.stringify(forged)}\n`)));
    await new Promise<void>((r) => squatter.listen(sock, () => r()));
    try {
      mkdirSync(path.join(home, "run"), { recursive: true });
      writeFileSync(path.join(home, "run", "service.json"), JSON.stringify({ pid: process.pid, sock, started_at: 1, version: "x", key: "a".repeat(64) }));
      expect(await askService({ event: "Take", endpoint: "eshop000000000000000" })).toBeNull();
      expect(await new RunSide("eshop000000000000000", "conv-shop", "r1").take(1500)).toBeNull();
      // And a service.json with no key (a squatter of an older form): no question goes there at all.
      writeFileSync(path.join(home, "run", "service.json"), JSON.stringify({ pid: process.pid, sock, started_at: 1, version: "x" }));
      expect(await askService({ event: "Take", endpoint: "eshop000000000000000" })).toBeNull();
    } finally {
      squatter.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the service answers only a caller that has the key, and proves itself in each answer", async () => {
    if (process.platform === "win32") return;
    await service();
    const info = JSON.parse(readFileSync(path.join(home, "run", "service.json"), "utf8")) as { sock: string; key: string };
    expect(info.key).toMatch(/^[0-9a-f]{64}$/);
    const net = await import("node:net");
    const raw = (line: string): Promise<string> =>
      new Promise((resolve) => {
        let got = "";
        const c = net.connect(info.sock, () => c.write(`${line}\n`));
        c.setEncoding("utf8");
        c.on("data", (d: string) => (got += d));
        c.on("close", () => resolve(got.trim()));
      });
    expect(await raw(JSON.stringify({ event: "State" }))).toBe("{}");
    expect(await raw(JSON.stringify({ event: "State", n: "0".repeat(32), mac: "1".repeat(64) }))).toBe("{}");
    // With the key (askService): the answer, and the proof was checked.
    expect((await askService({ event: "State" }))?.pid).toBe(process.pid);
  });
});

describe("wake: Codex's own check of a folder that is no git repository", () => {
  it("the plain Codex run skips its git-repository check only for a folder that is no git repository AND that the person's own Codex settings trust (exactly that folder); never with a switch of the sandbox or the approval mode", () => {
    const cx = mkdtempSync(path.join(os.tmpdir(), "pl-cx-"));
    const root = mkdtempSync(path.join(os.tmpdir(), "pl-folders-"));
    const trusted = path.join(root, "trusted");
    const untrusted = path.join(root, "untrusted");
    const repo = path.join(root, "repo");
    const child = path.join(trusted, "child");
    for (const d of [trusted, untrusted, repo, child]) mkdirSync(d, { recursive: true });
    mkdirSync(path.join(repo, ".git"));
    try {
      writeFileSync(path.join(cx, "config.toml"), `model = "x"\n[projects.${JSON.stringify(trusted)}]\ntrust_level = "trusted"\n[projects.${JSON.stringify(repo)}]\ntrust_level = "trusted"\n[projects.${JSON.stringify(untrusted)}]\ntrust_level = "untrusted"\n[tui]\ntrust_level = "trusted"\n`);
      // A trusted folder with no git: the skip.
      expect(codexSkipsGitCheck(cx, trusted)).toBe(true);
      // Not trusted (or trusted as "untrusted"), and a folder under a trusted one: no skip.
      expect(codexSkipsGitCheck(cx, untrusted)).toBe(false);
      expect(codexSkipsGitCheck(cx, child)).toBe(false);
      expect(codexSkipsGitCheck(cx, path.join(root, "nowhere"))).toBe(false);
      // A git repository: Codex needs no skip there, so none.
      expect(codexSkipsGitCheck(cx, repo)).toBe(false);
      // No settings file at all: no skip.
      expect(codexSkipsGitCheck(path.join(root, "no-codex-home"), trusted)).toBe(false);
      const plain = wakeCommand("codex", "c-1", { bin: "codex", codexTrusted: true });
      expect(plain.args).toContain("--skip-git-repo-check");
      for (const c of [plain, wakeCommand("codex", "c-1", { bin: "codex" }), wakeCommand("codex", "c-1", { bin: "codex", codexHasIt: true, codexTrusted: true })]) {
        expect(c.args.filter((a) => STRONGER_SWITCH.test(a))).toEqual([]);
        expect(c.args.join(" ")).not.toMatch(/--sandbox|--full-auto|--dangerously|--ask-for-approval|approval_policy|sandbox_mode|(?:^| )-[acs](?: |$)/);
      }
      expect(wakeCommand("codex", "c-1", { bin: "codex" }).args).not.toContain("--skip-git-repo-check");
      expect(wakeCommand("codex", "c-1", { bin: "codex", codexHasIt: true, codexTrusted: true }).args).not.toContain("--skip-git-repo-check");
      for (const bad of ["-a", "-s", "--ask-for-approval"]) expect(STRONGER_SWITCH.test(bad), bad).toBe(true);
    } finally {
      for (const d of [cx, root]) rmSync(d, { recursive: true, force: true });
    }
  });

  it("not trusted: Codex refuses the plain run, and the sender reads one clear sentence why the session did not open", () => {
    const why = failWords("codex", 1, "Reading additional input from stdin.\nNot inside a trusted directory and --skip-git-repo-check was not specified.\n");
    expect(why).toBe(CODEX_UNTRUSTED);
    expect(wakeDropWords("not_opened", why, "Omar")).toBe("Omar's computer could not open the session: Codex does not trust its folder. Nothing was done");
  });
});

describe("wake: the one prompt and the switches", () => {
  it("the prompt is peerlink's fixed line, the same that an open Antigravity window gets", () => {
    expect(WAKE_PROMPT).toBe(WAKE_LINE);
  });

  it("no stronger switch: the command of each agent has no switch that allows more than the person's own setting", () => {
    const all = [
      wakeCommand("claude-code", "c-1", { bin: "claude" }),
      wakeCommand("codex", "c-1", { bin: "codex" }),
      wakeCommand("codex", "c-1", { bin: "codex", codexHasIt: true }),
    ];
    // OpenCode and Antigravity CLI: no wake (decisions W-04 and 1): no command is made for them.
    expect(() => wakeCommand("opencode", "ses_1", { bin: "opencode" })).toThrow(/OpenCode/);
    expect(() => wakeCommand("antigravity", "c-1", { bin: "agy" })).toThrow(/Antigravity/);
    for (const c of all) {
      expect(c.args.filter((a) => STRONGER_SWITCH.test(a))).toEqual([]);
      expect(c.args.filter((a) => a === WAKE_PROMPT).length).toBe(1);
      expect(c.args.join(" ")).not.toMatch(/dangerously|bypass|skip-permissions|full-auto|--auto\b|permission-mode|allowedTools/);
    }
    expect(all[0]!.args).toContain("none");
    expect(all[2]!.args.slice(-2)).toEqual(["--remote", "unix://"]);
    for (const bad of ["--dangerously-skip-permissions", "--permission-mode=bypassPermissions", "--full-auto", "--auto", "--sandbox", "-c", "--dangerously-bypass-hook-trust", "--bare"]) expect(STRONGER_SWITCH.test(bad), bad).toBe(true);
    expect(() => wakeCommand("claude-code", "a b; rm -rf", { bin: "claude" })).toThrow(/conversation/);
  });
});

describe("wake: the files of the service", () => {
  it("wake.json and the history are the person's only (0600), and the history has names and times, no text", async () => {
    const shop = record("shop", { s: sara.contact });
    await hold(shop);
    await service();
    connOf(shop).give(1, message(sara, bob, shop.wake, "TEXT-OF-THE-MESSAGE"));
    await until(() => runs.length === 1);
    await take(shop, runs[0]!.env.PEERLINK_WAKE_RUN);
    runs[0]!.exit(0);
    await until(async () => (await runLines()).length === 1);
    if (process.platform !== "win32") for (const f of ["wake.json", "wake-history.json"]) expect(statSync(path.join(home, f)).mode & 0o077, f).toBe(0);
    expect(Object.keys((await runLines())[0]!).sort()).toEqual(["at", "end", "ms", "session", "who"]);
    expect(readFileSync(path.join(home, "wake-history.json"), "utf8")).not.toContain("TEXT-OF");
  });

  it("a mark of a service that is gone is no run", () => {
    mkdirSync(path.join(home, "run"), { recursive: true });
    writeFileSync(path.join(home, "run", "wake-000000000000000000000000.json"), JSON.stringify({ run: "x", service: 2 ** 22 + 12345, agent: null, endpoint: "e", conv: "c", for: "Sara", since: 1 }));
    expect(runsNow()).toEqual([]);
    expect(readdirSync(path.join(home, "run")).filter((f) => f.startsWith("wake-"))).toEqual([]);
  });
});
