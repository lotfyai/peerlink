// Nobody types a name: the numbered list ("peerlink message", then "peerlink 2: hello"), in a session and in a terminal.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawn } from "node:child_process";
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
    expect(list).toMatch(/^Who gets the message\?\n\n {4}1 {2}sara\/(payments|web)\n {4}2 {2}sara\/(payments|web)\n\n {2}Type its number: peerlink 1: <text>$/);
    const n = /(\d) {2}sara\/web/.exec(list)![1]!;
    // The list keeps its question and the words of each row: Claude Code's module shows them over the input box.
    const saved = Object.values(JSON.parse(await fs.readFile(path.join(ali, "state.json"), "utf8")).picks as Record<string, { then: string[]; labels: string[]; question: string }>).find((p) => p.then.includes("message sara/web:"))!;
    expect(saved.question).toBe("Who gets the message?");
    expect(saved.labels[Number(n) - 1]).toBe("sara/web");
    expect(saved.labels).toHaveLength(saved.then.length);
    expect(await type(app, n)).toBe(`Write your text after the number: peerlink ${n}: <text>\nIt goes to sara/web.`);
    expect(await type(app, "7: hello")).toBe("The list has 2 rows, so nothing was done. Type a number from 1 to 2.");
    const first = await type(app, `${n}: line one\nline two`);
    expect(first).toMatch(/^✓ Sent to /);
    const e = await web.waitEvent((x) => x.content.includes("line two"));
    expect(e.content).toBe("line one\nline two");
    expect(payments.events.filter((x) => x.meta.kind === "peer")).toEqual([]);
  }, 60_000);

  it("two sessions of one person: the text goes whole to the session that this conversation wrote to last (item 7)", async () => {
    expect(await type(app, "message sara: which one\nof you?")).toMatch(/^✓ Sent to sara\/web/);
    expect((await web.waitEvent((x) => x.content.includes("which one"))).content).toBe("which one\nof you?");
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

describe("a number answers only the list that the person saw (SEL-007, SEL-008)", () => {
  const NO_LIST = /^There is no open list in this session, so nothing was done\./;
  const shares = async () => JSON.parse(await fs.readFile(path.join(ali, "endpoints.json"), "utf8"));

  it("the person's list A, then the agent's shell makes list B: the person's 1 runs nothing of B, and the answer gives B's words", async () => {
    expect(await type(app, "message")).toMatch(/Type its number: peerlink 1: <text>$/);
    const b = (await app.signal({ event: "ShellCommand", args: "message" })) as { ok: boolean; say: string };
    // (The agent's list says how to choose it: by its words, not by a number.)
    expect(b.say).toMatch(/To choose one, type its words, for example: peerlink message sara\/\S+:/);
    const r = await type(app, "1: from list A");
    expect(r).toMatch(/^Your agent made the newest list, so a number does not choose a row of it\. Nothing was changed\.\nTo choose one, type its words:\n {4}peerlink message sara\//);
    expect(payments.events.concat(web.events).some((e) => e.content === "from list A")).toBe(false);
  }, 60_000);

  it("the agent's tool call makes the three rows for a share: the person's number opens nothing", async () => {
    const before = JSON.stringify(await shares());
    await type(app, "message");
    // (Three rows and "Not now": ux-owner's fourth row.)
    expect((await app.call("command", { args: "share with sara" })).data.choose.options).toHaveLength(4);
    for (const n of ["1", "2", "3", "4"]) expect(await type(app, n)).toMatch(/^Your agent made the newest list/);
    expect(JSON.stringify(await shares())).toBe(before);
  }, 60_000);

  it("an answer that is no list closes the list: an old list never answers under a newer answer", async () => {
    await type(app, "message");
    expect(await type(app, "sessions")).not.toMatch(/Type its number/);
    expect(await type(app, "1: late")).toMatch(NO_LIST);
    // A refusal of the number itself keeps the list (the person can type the right number).
    await type(app, "message");
    expect(await type(app, "9: x")).toMatch(/^The list has \d rows/);
    expect(await type(app, "1")).toMatch(/^Write your text after the number/);
  }, 60_000);
});

describe("a real terminal: the list is a menu", () => {
  it("peerlink message: arrow keys and Enter choose the session, then the text is asked; the message goes", async () => {
    const env = { ...process.env, PEERLINK_HOME: ali, PEERLINK_TEST_OPEN_ACCESS: "0", TERM: "xterm", NO_COLOR: "1", NODE_OPTIONS: `--import=${new URL("fixtures/tty.mjs", import.meta.url).href}` } as Record<string, string | undefined>;
    delete env.PEERLINK_NAME;
    delete env.PEERLINK_PLAIN;
    const c = spawn(process.execPath, [CLI, "message"], { env: env as NodeJS.ProcessEnv });
    let out = "";
    c.stdout.on("data", (d) => (out += String(d)));
    c.stderr.on("data", (d) => (out += String(d)));
    const seen = async (re: RegExp) => {
      for (const end = Date.now() + 20_000; !re.test(out); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) throw new Error(out);
    };
    await seen(/q or Esc: stop/);
    // No numbered list of the old form: the rows are the menu.
    expect(out).not.toContain("Type its number");
    expect(out).toMatch(/Who gets the message\?/);
    const rows = [...out.matchAll(/^ {2}[❯ ] (\d) {2}(\S+)/gm)].map((m) => m[2]);
    const at = rows.indexOf("sara/web");
    expect(at).toBeGreaterThanOrEqual(0);
    c.stdin.write("\x1b[B".repeat(at));
    c.stdin.write("\r");
    await seen(/Message:/);
    // (A pipe stays open until its end: a terminal's input does not hold the program.)
    c.stdin.end("chosen with the arrow keys\n");
    await new Promise((r) => c.once("close", r));
    // (Each move draws the list again in its place.)
    if (at > 0) expect(out).toMatch(/\x1b\[\d+A\r\x1b\[J/);
    expect(out).toContain("Sent to sara/web");
    expect((await web.waitEvent((x) => x.content === "chosen with the arrow keys")).meta.from_name).toBe("Ali");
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

  it("a real terminal: the rows are a list for the arrow keys; the question is shown once, with no numbers; q stops", async () => {
    const shown: string[] = [];
    const asked: string[] = [];
    const lists: string[][] = [];
    const go = (row: number | null, answers: string[]) =>
      askMissing(choose, "message", async (q) => (asked.push(q), answers.shift() ?? null), (t) => void shown.push(t), async (labels) => (lists.push(labels), row));
    expect(await go(1, ["hello"])).toBe("message omar/api: hello");
    expect(shown).toEqual(["Who gets the message?"]);
    expect(lists).toEqual([["sara/web", "omar/api"]]);
    expect(asked).toEqual(["Message:"]);
    expect(await go(null, [])).toBe("");
    const three = { say: 'How can sara use "shop"?', choose: { options: [{ label: "Ask first: ...", then: "share sara ask first" }, { label: "Always allow: ...", then: "share sara always allow" }, { label: "It's me: ...", then: "share sara it's me" }] } };
    // (Its rows all do something: a first row "Not now" comes before them.)
    expect(await askMissing(three, "share sara", async () => null, () => {}, async () => 2)).toBe("share sara always allow");
    expect(await askMissing(three, "share sara", async () => null, () => {}, async () => 0)).toBe("not now");
  });

  it("SEL-024 in a terminal: a list that kept the text sends it with the chosen row, and asks no \"Message:\"", async () => {
    const kept = { ...choose, keep: "the kept text, with 'signs' & more" };
    expect(await run(kept, "message", ["3"])).toEqual({ next: "message omar/api: the kept text, with 'signs' & more", asked: ["Number:"], shown: ["Who gets the message?\n  1  Not now\n  2  sara/web\n  3  omar/api"] });
    const asked: string[] = [];
    expect(await askMissing(kept, "message", async (q) => (asked.push(q), null), () => {}, async () => 1)).toBe("message sara/web: the kept text, with 'signs' & more");
    expect(asked).toEqual([]);
  });

  it("a wrong number asks again; Enter alone or Ctrl+C stops; a name with no text asks only for the text", async () => {
    expect((await run(choose, "message", ["7", "1", "hi"])).next).toBe("message sara/web: hi");
    expect((await run(choose, "message", [""])).next).toBe("");
    expect((await run(choose, "message", ["1", null])).next).toBe("");
    expect(await run({ ask: "What should I send to Sara?" }, "message sara:", ["it's done"])).toMatchObject({ next: "message sara: it's done", asked: ["Message:"] });
    expect((await run({ say: "Sent." }, "message sara: hi", [])).next).toBeNull();
  });
});
