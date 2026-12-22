// The places where a person chooses: each one is a list of rows, a row does exactly what its words say, the first row is
// the safe one, and nobody types again what they typed before (audit SELECT-places, SEL-006 .. SEL-024). Played on the
// real prompt hook (signal.mjs, as Claude Code runs it). Three accounts: anna (session "shop"), sara (sessions "web" and
// "api", both shared with anna) and sarah (session "desk").
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
  return (o.stopReason ?? o.systemMessage ?? o.reason ?? "").replace(/(?:\npeerlink: [^\n]*)+$/, "");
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
/** The lines of a list: "    1  sara" and so on. */
// (A row of an open session ends with "● open" (ux-busy's session choice): the row's name is the part before it.)
const rows = (screen: string): string[] => screen.split("\n").filter((l) => /^ +\d{1,2} {2}/.test(l)).map((l) => l.replace(/^ +\d+ {2}/, "").replace(/ {2,}● open$/, ""));
const NONE = "✓ Nothing changed";
const HINT = /\n\n {2}(?:Type its number: (?:peerlink|\/peer) \d{1,2}(?:: <text>)?|[^\n]*\b(?:arrow|list)\b[^\n]*)$/;

let anna: Peer, web: Peer, api: Peer, desk: Peer;
let annaHome: string, saraHome: string, sarahHome: string;
const json = async (home: string, name: string): Promise<any> => JSON.parse(await fs.readFile(path.join(home, name), "utf8"));

async function open(home: string, folder: string): Promise<Peer> {
  const dir = path.join(`${home}-projects`, folder);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
  peers.push(p);
  return p;
}

beforeAll(async () => {
  relay = await startRelay();
  [annaHome, saraHome, sarahHome] = [await newHome("rowsAnna"), await newHome("rowsSara"), await newHome("rowsSarah")];
  homes.push(annaHome, saraHome, sarahHome);
  initIdentity(annaHome, relay.url, "anna");
  initIdentity(saraHome, relay.url, "sara");
  initIdentity(sarahHome, relay.url, "sarah");
  anna = await open(annaHome, "shop");
  web = await open(saraHome, "web");
  api = await open(saraHome, "api");
  desk = await open(sarahHome, "desk");
  for (const other of [web, desk]) {
    const inv = await cmd(anna, "invite");
    expect((await cmd(other, `accept ${String(inv.data.link)}`)).isError).toBe(false);
  }
  await until(() => json(annaHome, "contacts.json"), (f) => f.contacts.length === 2);
  // sara shares both of her sessions with anna.
  // (Two windows of one person: the line goes to each helper, as the hook hands it over.)
  for (const s of [web, api]) expect(String(((await s.signal({ event: "RunCommand", args: "share anna ask first", prefixed: true })) as { say?: string }).say)).toMatch(/^✓ anna can write to this session/);
  await until(() => json(annaHome, "state.json"), (s) => (s.reachable ?? []).length === 2);
}, 180_000);

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) {
    await fs.rm(h, { recursive: true, force: true });
    await fs.rm(`${h}-projects`, { recursive: true, force: true });
  }
});

describe("SEL-006: the share list", () => {
  it("one choice; the chat app row says that it connects one first; a webhook", async () => {
    const screen = await typed(anna, "/peer share");
    // (Its rows all do something: "Not now" first, the marked one.)
    expect(screen.replace(HINT, "")).toBe('Share "shop" with whom?\n\n    1  Not now\n    2  sara\n    3  sarah\n    4  A chat app (Claude, ChatGPT): connect one first\n    5  A webhook (GitHub, Stripe, a script)');
    // The contact's row is the share with that person: the three rows next.
    expect(await typed(anna, "/peer 2")).toMatch(/^How can sara use "shop"\?\n/);
  }, 60_000);

  it("more people than fit: the chat app and service rows stay inside the 20, and a row 'More people' shows the rest", async () => {
    const file = path.join(annaHome, "contacts.json");
    const before = await fs.readFile(file, "utf8");
    const f = JSON.parse(before) as { contacts: Array<Record<string, unknown>> };
    const real = f.contacts[0]!;
    // 22 more people (only their names and codes are read for the list).
    for (let i = 0; i < 22; i++) f.contacts.push({ ...real, name: `friend${String(i).padStart(2, "0")}`, code: `pl-zz${String(i).padStart(2, "0")}-zzzz`.toUpperCase().replace(/^PL/, "pl") });
    await fs.writeFile(file, JSON.stringify(f));
    try {
      const all = rows(await typed(anna, "/peer share"));
      // (20 rows, and "Not now" before them.)
      expect(all).toHaveLength(21);
      expect(all[0]).toBe("Not now");
      expect(all.slice(-3)).toEqual(["More people (7 more)", "A chat app (Claude, ChatGPT): connect one first", "A webhook (GitHub, Stripe, a script)"]);
      const next = rows(await typed(anna, "/peer 19"));
      expect(next).toEqual(["Not now", "friend15", "friend16", "friend17", "friend18", "friend19", "friend20", "friend21", "A chat app (Claude, ChatGPT): connect one first", "A webhook (GitHub, Stripe, a script)"]);
    } finally {
      await fs.writeFile(file, before);
    }
  }, 60_000);
});

describe("SEL-024: a text too big for one message, to a person with two sessions", () => {
  it("the row's number sends the kept text: nobody pastes it again", async () => {
    const big = `${"x".repeat(70)}\n`.repeat(1000);
    const screen = await typed(anna, `/peer message sara: ${big}`);
    expect(screen).not.toContain("paste");
    expect(rows(screen)[0]).toBe("Not now");
    expect(rows(screen).slice(1).sort()).toEqual(["sara/api", "sara/web"]);
    expect(screen).toMatch(/Type its number: (?:peerlink|\/peer) 2$/);
    const sent = await typed(anna, "/peer 2");
    expect(sent).toMatch(/^✓ /);
    expect(sent).not.toMatch(/paste|Write your text/);
  }, 60_000);
});

describe("SEL-020: words that can mean more than one contact", () => {
  it("rows with the name and the code; the chosen row runs the same line, the text is not typed again", async () => {
    const contacts = (await json(annaHome, "contacts.json")).contacts as Array<{ name: string; code: string }>;
    const code = (n: string) => contacts.find((c) => c.name === n)!.code;
    const screen = await typed(anna, "/peer message sar: hello there");
    expect(screen.replace(HINT, "")).toBe(`"sar" could mean more than one contact. Which one?\n\n    1  None of them\n    2  sara   ${code("sara")}, shares web, api\n    3  sarah   ${code("sarah")}`.replace("shares web, api", rows(screen)[1]!.includes("api, web") ? "shares api, web" : "shares web, api"));
    // sara has two sessions, and this conversation wrote to one of them before (SEL-024 above): peerlink sends there by
    // itself (ux-owner item 7). The row ran the same line: the text is not typed again.
    const which = await typed(anna, "/peer 2");
    expect(which).toMatch(/^✓ Sent to sara\/(?:api|web)/);
    // The first row does nothing (the one order of every list).
    await typed(anna, "/peer block sar");
    expect(await typed(anna, "/peer 1")).toBe(NONE);
    // A row of block: the line runs with that one.
    expect(await typed(anna, "/peer block sar")).toMatch(/\n {4}3 {2}sarah {3}/);
    expect(await typed(anna, "/peer 3")).toMatch(/^✓ sarah is blocked/);
    expect((await json(annaHome, "contacts.json")).contacts.find((c: { name: string }) => c.name === "sarah").blocked).toBe(true);
    expect(await typed(anna, "/peer unblock sarah")).toMatch(/sarah is not blocked any more/);
  }, 60_000);
});

describe("SEL-021: commands with no name", () => {
  it("block and remove: the contacts as rows, the first row does nothing", async () => {
    expect((await typed(anna, "/peer block")).replace(HINT, "")).toBe("Block whom?\n\n    1  Nobody: block nobody\n    2  sara\n    3  sarah");
    expect(await typed(anna, "/peer 1")).toBe(NONE);
    expect((await typed(anna, "/peer remove")).replace(HINT, "")).toBe("Remove which contact?\n\n    1  Nobody: remove nobody\n    2  sara\n    3  sarah");
    expect(await typed(anna, "/peer 1")).toBe(NONE);
    expect((await json(annaHome, "contacts.json")).contacts).toHaveLength(2);
  }, 60_000);

  it("allow and deny when nobody asks: a true sentence", async () => {
    expect(await typed(anna, "/peer allow")).toBe("Nobody asks for access now");
    expect(await typed(anna, "/peer deny")).toBe("Nobody asks for access now");
  }, 60_000);
});

describe("SEL-009, SEL-018: a person who asks for access", () => {
  const SCREEN = 'sarah asks for access. Share "shop" with sarah?\n\n    1  Not now\n    2  Ask first: you say yes or no to each message.\n    3  Read only: answers from this project, and changes nothing.\n    4  Always allow: work and commands at once, in this project only.\n    5  It\'s me: runs as your own prompt, on the whole computer.\n    6  No: do not share';
  const asks = async () => {
    expect(await typed(desk, "/peer ask anna for access")).toMatch(/anna is asked for access/);
    await until(() => json(annaHome, "state.json"), (s) => (s.requests_in ?? []).some((r: { state: string }) => r.state === "pending"));
  };

  it("one list, and its rows are the answers; no line between the question and its rows", async () => {
    await asks();
    expect((await typed(anna, "/peer inbox")).replace(HINT, "")).toBe(SCREEN);
    expect(await typed(anna, "/peer 1")).toBe("Nothing was changed\n\n  The request still waits for your answer.\n  To answer it later: peerlink inbox");
    // The old word: the same list, and no "New name" line between it and its rows.
    expect((await typed(anna, "/peer requests")).replace(HINT, "")).toBe(SCREEN);
    // "allow" with no name and one person who asks: the same rows at once.
    expect((await typed(anna, "/peer allow")).replace(HINT, "")).toBe(SCREEN);
    expect((await typed(anna, "/peer deny")).replace(HINT, "")).toBe("Say no to whom?\n\n    1  Nobody: change nothing\n    2  sarah: do not share");
    // The row "It's me" is the person's own choice: it is done, with no second question.
    await typed(anna, "/peer inbox");
    expect(await typed(anna, "/peer 5")).toMatch(/^✓ sarah is you in this session\n/);
    expect((await json(annaHome, "state.json")).requests_in.at(-1).state).toBe("allowed");
    await typed(anna, "/peer unshare sarah");
  }, 60_000);

  it("the agent's own call: the same rows, and a strong row from the agent asks the person first", async () => {
    await asks();
    const r = await cmd(anna, "requests");
    expect(String(r.data.say ?? r.text)).toMatch(/^sarah asks for access\.?\s+Share "shop" with sarah\?/);
    expect(JSON.stringify(r.data.choose?.options ?? [])).toContain('"then":"share sarah always allow"');
    anna.userTurns = false;
    try {
      await anna.userSays("answer the request of sarah");
      const strong = await cmd(anna, "share sarah always allow");
      expect(strong.data).toMatchObject({ status: "needs_confirmation", say: expect.stringMatching(/^Always allow sarah in this session \("shop"\)\?/) });
      await anna.signal({ event: "Stop" });
      expect(await typed(anna, "/peer no")).toMatch(/Nothing changed/);
      await anna.userSays("answer the request of sarah");
      const me = await cmd(anna, "share sarah it's me");
      expect(me.text).toMatch(/Is sarah you\?/);
      await anna.signal({ event: "Stop" });
      expect(await typed(anna, "/peer no")).toMatch(/Nothing changed/);
    } finally {
      anna.userTurns = true;
      await anna.signal({ event: "Stop" });
    }
    const ep = Object.values((await json(annaHome, "endpoints.json")).byDir).find((e: any) => e.name === "shop") as { shares: string[]; rows?: Record<string, unknown> };
    expect(Object.keys(ep.rows ?? {})).toEqual([]);
    // The person's "No" row.
    await typed(anna, "/peer inbox");
    expect(await typed(anna, "/peer 6")).toMatch(/^✓ sarah gets no access/);
  }, 60_000);
});
