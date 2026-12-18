// Nobody types a name: the numbered list ("peerlink message", then "peerlink 2: hello"), in a session and in a terminal.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { askMissing } from "../src/pick.ts";

let relay: LocalRelay;
let ali = "";
let sara = "";
const peers: Peer[] = [];

async function session(home: string, project: string): Promise<Peer> {
  const dir = path.join(home, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_AGENT: "claude-code" });
  peers.push(p);
  return p;
}
/** A line that the person typed after the word peerlink: what the hook shows. */
const type = async (p: Peer, args: string): Promise<string> => {
  const r = (await p.signal({ event: "RunCommand", args, prefixed: true })) as { handled?: boolean; say?: string } | null;
  expect(r?.handled, args).toBe(true);
  return String(r!.say);
};
const until = async (fn: () => Promise<string>, ok: RegExp): Promise<string> => {
  for (const end = Date.now() + 10_000; ; ) {
    const v = await fn();
    if (ok.test(v)) return v;
    if (Date.now() > end) throw new Error(v);
    await new Promise((r) => setTimeout(r, 150));
  }
};

let app: Peer, payments: Peer, web: Peer;
beforeAll(async () => {
  relay = await startRelay();
  ali = await newHome("pick-ali");
  sara = await newHome("pick-sara");
  initIdentity(ali, relay.url, "Ali");
  initIdentity(sara, relay.url, "Sara");
  app = await session(ali, "app");
  payments = await session(sara, "payments");
  web = await session(sara, "web");
  await payments.call("command", { args: `accept ${String((await app.call("command", { args: "invite sara" })).data.link)}` });
}, 120_000);
afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of [ali, sara]) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

describe("a numbered list instead of names", () => {
  it("nobody to write to: the next step; then one row for each shared session; a number with the text sends it", async () => {
    await until(() => type(app, "message"), /^No contact shared a session with you yet\. To ask for one: peerlink ask <name> for access$/);
    expect(await app.signal({ event: "RunCommand", args: "1: hello", prefixed: true })).toMatchObject({ handled: true, say: "There is no open list in this session, so nothing was done.\nTo see who you can write to: peerlink message" });
    for (const p of [payments, web]) await p.call("command", { args: "share with ali always allow" });
    const list = await until(() => type(app, "message"), /sara\/web[\s\S]*Type|sara\/payments[\s\S]*sara\/web/);
    expect(list).toMatch(/^Who gets the message\?\n\n {4}1 {2}sara\/(payments|web)\n {4}2 {2}sara\/(payments|web)\n\n {2}Type the number: peerlink 1: <text>$/);
    const n = /(\d) {2}sara\/web/.exec(list)![1]!;
    expect(await type(app, n)).toBe(`Write your text after the number: peerlink ${n}: <text>\nIt goes to sara/web.`);
    expect(await type(app, "7: hello")).toBe("The list has 2 rows, so nothing was done. Type a number from 1 to 2.");
    const first = await type(app, `${n}: line one\nline two`);
    expect(first).toMatch(/^✓ Sent to /);
    const e = await web.waitEvent((x) => x.content.includes("line two"));
    expect(e.content).toBe("line one\nline two");
    expect(payments.events.filter((x) => x.meta.kind === "peer")).toEqual([]);
  }, 60_000);

  it("two sessions of one person: the choice keeps the whole text; a number alone sends it", async () => {
    const list = await type(app, "message sara: which one\nof you?");
    expect(list).toMatch(/sara\/payments[\s\S]*Type the number: peerlink 1$/);
    const n = /(\d) {2}sara\/payments/.exec(list)![1]!;
    expect(await type(app, n)).toMatch(/^✓ Sent to /);
    expect((await payments.waitEvent((x) => x.meta.kind === "peer")).content).toBe("which one\nof you?");
  }, 60_000);

  it("peerlink sessions: every session that is shared with me, with its state, and who can write to mine", async () => {
    const say = await type(app, "sessions");
    expect(say).toMatch(/^Sessions\n\n {2}Shared with you:\n {4}sara\/(payments|web) +[●○] \w+, you are always allowed\n {4}sara\/(payments|web) +[●○] \w+, you are always allowed\n\n {2}Your sessions:\n[\s\S]*\n\n {2}To write to one: peerlink message$/);
    expect(await type(payments, "sessions")).toMatch(/Your sessions:\n {4}payments +this session, Ali always allowed\n {4}web +Claude Code/);
  }, 60_000);

  it("the terminal has its own list", async () => {
    const env = { ...process.env, PEERLINK_HOME: ali, PEERLINK_TEST_TTY: "1", PEERLINK_TEST_OPEN_ACCESS: "0" } as Record<string, string | undefined>;
    delete env.PEERLINK_NAME;
    const cli = async (...args: string[]) => {
      const r = await promisify(execFile)(process.execPath, [CLI, ...args], { env: env as NodeJS.ProcessEnv, timeout: 30_000 }).catch((e: { stdout: string; stderr: string }) => e);
      return `${r.stdout}${r.stderr}`;
    };
    const list = await cli("message");
    expect(list).toMatch(/Who gets the message\?\n\n {4}1 {2}sara\//);
    const n = /(\d) {2}sara\/web/.exec(list)![1]!;
    expect(await cli(`${n}:`, "from", "the", "terminal")).toContain("Sent to ");
    expect((await web.waitEvent((x) => x.content === "from the terminal")).meta.from_name).toBe("Ali");
  }, 60_000);
});

describe("what is missing is asked in the terminal", () => {
  const run = async (r: Record<string, unknown>, words: string, answers: Array<string | null>) => {
    const asked: string[] = [];
    const shown: string[] = [];
    const next = await askMissing(r, words, async (q) => (asked.push(q), answers.shift() ?? null), (t) => void shown.push(t));
    return { next, asked, shown };
  };
  const choose = { say: "Who gets the message?", choose: { options: [{ label: "sara/web", then: "message sara/web:" }, { label: "omar/api", then: "message omar/api:" }] } };

  it("the row, then the text: an apostrophe and every other sign stay as they are", async () => {
    const r = await run(choose, "message", ["2", `i'm fine & "you"? $5 100%`]);
    expect(r).toEqual({ next: `message omar/api: i'm fine & "you"? $5 100%`, asked: ["Number:", "Message:"], shown: ["Who gets the message?\n  1  sara/web\n  2  omar/api"] });
  });

  it("a wrong number asks again; Enter alone or Ctrl+C stops; a name with no text asks only for the text", async () => {
    expect((await run(choose, "message", ["7", "1", "hi"])).next).toBe("message sara/web: hi");
    expect((await run(choose, "message", [""])).next).toBe("");
    expect((await run(choose, "message", ["1", null])).next).toBe("");
    expect(await run({ ask: "What should I send to Sara?" }, "message sara:", ["it's done"])).toMatchObject({ next: "message sara: it's done", asked: ["Message:"] });
    expect((await run({ ask: "What is the task for Sara?" }, "task sara", ["run the tests"])).next).toBe("task sara: run the tests");
    expect((await run({ say: "Sent." }, "message sara: hi", [])).next).toBeNull();
  });
});
