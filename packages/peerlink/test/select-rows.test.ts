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
const rows = (screen: string): string[] => screen.split("\n").filter((l) => /^ +\d{1,2} {2}/.test(l)).map((l) => l.replace(/^ +\d+ {2}/, ""));
const NONE = "Nothing was done\n\n  You chose to change nothing.";
const HINT = /\n\n {2}(?:Type the number: (?:peerlink|\/peer) 1|[^\n]*\b(?:arrow|list)\b[^\n]*)$/;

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
  it("one choice; the chat app row says that it connects one first; a service", async () => {
    const screen = await typed(anna, "/peer share");
    expect(screen.replace(HINT, "")).toBe('Share "shop" with whom?\n\n    1  sara\n    2  sarah\n    3  A chat app (Claude, ChatGPT): connect one first\n    4  A service (GitHub, Stripe, a script)');
    // The contact's row is the share with that person: the three rows next.
    expect(await typed(anna, "/peer 1")).toMatch(/^How can sara use "shop"\?\n/);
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
      expect(all).toHaveLength(20);
      expect(all.slice(-3)).toEqual(["More people (7 more)", "A chat app (Claude, ChatGPT): connect one first", "A service (GitHub, Stripe, a script)"]);
      const next = rows(await typed(anna, "/peer 18"));
      expect(next).toEqual(["friend15", "friend16", "friend17", "friend18", "friend19", "friend20", "friend21", "A chat app (Claude, ChatGPT): connect one first", "A service (GitHub, Stripe, a script)"]);
    } finally {
      await fs.writeFile(file, before);
    }
  }, 60_000);
});

