// What the user-story audit of the three rows found (FINDINGS-access.md), each as a test that fails when the fault is
// back: a line that changes access is never answered from the 30-second memory; a line that the person typed while the
// agent worked never goes missing with no word; a text from outside never joins the person's own running turn. The
// person's typed lines go through the real hook (plugin/hooks/signal.mjs, started as the agent starts it).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI, barNotice, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];

async function person(label: string, display: string): Promise<{ home: string; code: string }> {
  const home = await newHome(label);
  homes.push(home);
  return { home, code: initIdentity(home, relay.url, display) };
}
/** A project folder of that person (outside peerlink's home: a file there is peerlink's own, never sent). */
const projectOf = (who: { home: string }, project: string): string => path.join(`${who.home}-projects`, project);
async function session(who: { home: string }, project: string): Promise<Peer> {
  const dir = projectOf(who, project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(who.home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
  peers.push(p);
  p.userTurns = false;
  return p;
}
const tool = (p: Peer, args: string) => p.call("command", { args });
const run = (p: Peer, args: string) => p.signal({ event: "RunCommand", args, prefixed: true }) as Promise<Record<string, any>>;
/** A line that the person types after the word peerlink: the hook takes it, and its answer is for the person alone. */
const types = async (p: Peer, args: string): Promise<string> => {
  const r = await run(p, args);
  if (r?.handled !== true) throw new Error(`not taken by the fast path: ${args} -> ${JSON.stringify(r)}`);
  return String(r.say);
};
const says = (p: Peer, said: string) => p.signal({ event: "UserPromptSubmit", user_typed: true, said, exact: true, msg_ids: [] }) as Promise<Record<string, any>>;
const stop = (p: Peer) => p.signal({ event: "Stop" });
const turn = (p: Peer) => p.signal({ event: "TurnState" }) as Promise<Record<string, any>>;
const json = async (who: { home: string }, file: string): Promise<Record<string, any>> => JSON.parse(await fs.readFile(path.join(who.home, file), "utf8"));
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v).slice(0, 600)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
const starts = (p: Peer, e: { meta: Record<string, string> }) => p.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: e.meta.from_name, monitor: true, exact: true, msg_ids: [e.meta.msg_id], sources: [{ kind: "peer", code: e.meta.from_code }] }) as Promise<Record<string, any>>;
const peerEvents = (p: Peer) => p.events.filter((e) => e.meta.kind === "peer");
/** The hook of the agent for one event, with no Stop before it (a turn can run): its JSON answer, or null. */
async function hook(p: Peer, event: string, input: Record<string, unknown>): Promise<Record<string, any> | null> {
  const out = await new Promise<string>((res) => {
    const child = spawn(process.execPath, [path.join(HOOKS, "signal.mjs"), event], { env: { ...process.env, PEERLINK_HOME: p.home, CLAUDE_PID: String(process.pid), PEERLINK_TEST_CLAUDE_ARGS: "" }, stdio: ["pipe", "pipe", "ignore"] });
    let o = "";
    child.stdout.on("data", (d) => (o += d));
    // (The conversation of that window: another id would be another conversation, with a session of its own.)
    child.stdin.end(JSON.stringify({ session_id: p.conv, hook_event_name: event, ...input }));
    child.on("exit", () => res(o));
  });
  return out.trim() ? (JSON.parse(out.trim().split("\n")[0]!) as Record<string, any>) : null;
}
/** What the person types, as Claude Code hands it to the hook. */
const typed = (p: Peer, prompt: string) => hook(p, "UserPromptSubmit", { prompt });

let omar: { home: string; code: string }, sara: { home: string; code: string }, eve: { home: string; code: string };
let shop: Peer, saraApp: Peer, eveApp: Peer;
/** Omar's own terminal (a real terminal, no agent around it). */
const terminal = (...args: string[]): Promise<string> =>
  promisify(execFile)(process.execPath, [CLI, ...args], { cwd: omar.home, timeout: 60_000, env: { ...process.env, PEERLINK_HOME: omar.home, CLAUDE_CONFIG_DIR: path.join(omar.home, "cc"), CODEX_HOME: path.join(omar.home, "cx"), PEERLINK_TEST_TTY: "1", PEERLINK_TEST_OPEN_ACCESS: "0", PEERLINK_TEST_SHELL: "" } }).then(
    (r) => r.stdout + r.stderr,
    (x: { stdout: string; stderr: string }) => x.stdout + x.stderr,
  );
const saraRow = async (): Promise<string | null> => {
  const ep = Object.values((await json(omar, "endpoints.json")).byDir ?? {}).find((e: any) => e.name === "shop") as { shares: string[]; rows?: Record<string, { row: string }> } | undefined;
  return ep?.shares.includes(sara.code) ? (ep.rows?.[sara.code]?.row ?? "ask") : null;
};

beforeAll(async () => {
  relay = await startRelay();
  omar = await person("au-omar", "Omar");
  sara = await person("au-sara", "Sara");
  eve = await person("au-eve", "Eve");
  shop = await session(omar, "shop");
  saraApp = await session(sara, "payments");
  eveApp = await session(eve, "eve-app");
  for (const other of [saraApp, eveApp]) {
    other.userTurns = true;
    shop.userTurns = true;
    const link = String((await tool(shop, "invite")).data.link);
    expect((await tool(other, `accept ${link}`)).data.say).toContain("Connected with Omar");
    other.userTurns = false;
  }
  shop.userTurns = false;
  await until(() => tool(shop, "status all"), (r) => /Contacts: +(Sara, Eve|Eve, Sara)/.test(String(r.data.say)));
  for (const p of [shop, saraApp, eveApp]) await stop(p);
  await types(shop, "share with sara always allow");
  // (Omar can write to Sara's session; Eve shares nothing with Omar.)
  await types(saraApp, "share with omar always allow");
  await until(() => json(omar, "state.json"), (s) => (s.reachable ?? []).some((r: { code: string }) => r.code === sara.code));
}, 120_000);

beforeEach(async () => {
  for (const p of [shop, saraApp, eveApp]) await stop(p).catch(() => null);
});

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) for (const d of [h, `${h}-projects`]) await fs.rm(d, { recursive: true, force: true });
});

describe("the user-story audit of the three rows", () => {
  it("BLOCKER-1, MAJOR-7: a line that changes access runs again each time, also within 30 seconds, and says what is true now", async () => {
    // ACC-012: Omar blocks Sara; in his terminal he unblocks her, and his agent shares the session on his own words.
    expect(await types(shop, "block sara")).toMatch(/^✓ Sara is blocked/);
    expect(await terminal("unblock", "sara")).toMatch(/Sara is not blocked any more/);
    await says(shop, "share this session with sara, always allow");
    expect(String((await tool(shop, "share with sara always allow")).data.say)).toContain("Sara is always allowed in this session");
    await stop(shop);
    expect(await saraRow()).toBe("always");
    // The same block line, within 30 seconds of the first one: it blocks her now.
    const again = await types(shop, "block sara");
    expect(again).not.toContain("a moment ago");
    expect(again).toMatch(/^✓ Sara is blocked/);
    expect((await json(omar, "contacts.json")).contacts.find((c: { code: string }) => c.code === sara.code).blocked).toBe(true);
    expect(await saraRow()).toBe(null);
    // And the other way (MAJOR-7): a share, an unshare in the terminal, the same share again: she is shared now.
    expect(await terminal("unblock", "sara")).toMatch(/Sara is not blocked any more/);
    expect(await types(shop, "share with sara always allow")).toContain("Sara is always allowed in this session");
    expect(await terminal("unshare", "sara")).toMatch(/Sara cannot write to "shop" any more/);
    expect(await saraRow()).toBe(null);
    const share = await types(shop, "share with sara always allow");
    expect(share).not.toContain("a moment ago");
    expect(await saraRow()).toBe("always");
    // The same unshare two times: the second one says what is true now.
    expect(await types(shop, "unshare sara")).toMatch(/^✓ Sara cannot write to this session any more/);
    expect(await types(shop, "unshare sara")).toBe("Sara could not write to this session anyway");
    expect(await types(shop, "share with sara always allow")).toContain("Sara is always allowed in this session");
    await until(() => json(sara, "state.json"), (s) => (s.reachable ?? []).some((r: { code: string; access?: string }) => r.code === omar.code && r.access === "always"));
  }, 90_000);

  it("MINOR-1, F-J1: an invite typed again is a new link; a send typed again says plainly that nothing new was sent, and a changed file is sent again", async () => {
    const one = await types(shop, "invite");
    const two = await types(shop, "invite");
    const link = (s: string) => /peerlink accept (\S+)/.exec(s)?.[1];
    expect(link(one)).toBeTruthy();
    expect(link(two)).not.toBe(link(one));
    expect(two).not.toContain("a moment ago");
    const file = path.join(projectOf(omar, "shop"), "same.md");
    await fs.writeFile(file, "version one\n");
    expect(await types(shop, "send sara the file same.md")).toMatch(/^✓ /);
    // The same line, the same file: nothing new goes out, and the answer says so first.
    const twice = await types(shop, "send sara the file same.md");
    expect(twice).toMatch(/^✗ Not sent again/);
    expect(twice).toContain("Nothing new was sent.");
    // The file changed: the same line sends the new version.
    await fs.writeFile(file, "version two\n");
    expect(await types(shop, "send sara the file same.md")).toMatch(/^✓ /);
  }, 60_000);

  it("BLOCKER-2: a line typed while the agent works that cannot go out is said at once when that is clear; else at the next prompt, each one with all of its text, for the person alone", async () => {
    await says(shop, "refactor the cart module and run the tests");
    // Eve shares no session with Omar: the answer says it now (as with no turn), and the text stays in the input box.
    const eveLine = await typed(shop, "peerlink message eve: please review my PR");
    expect(eveLine?.decision).toBe("block");
    expect(String(eveLine?.reason)).toContain("Eve shares no session with you yet.");
    expect(String(eveLine?.reason)).toContain("Your text is still in the input box.");
    // Two lines to Sara, who stops sharing her session with Omar before the turn ends.
    expect(String((await typed(shop, "peerlink message sara: the cart is done"))?.stopReason)).toContain("It goes out when this turn ends");
    expect(String((await typed(shop, "peerlink message sara: and the tests are green"))?.stopReason)).toContain("It goes out when this turn ends");
    expect(await types(saraApp, "unshare omar")).toContain("Omar cannot write to this session any more");
    await until(() => json(omar, "state.json"), (s) => !(s.reachable ?? []).some((r: { code: string }) => r.code === sara.code));
    expect(await turn(shop)).toMatchObject({ tainted: false });
    await stop(shop);
    await barNotice(omar.home, "see your next prompt");
    // The next prompt: both lines, each with its whole text, in the hook's place for the person, never for the model.
    const next = await typed(shop, "go on with the tests");
    const lines = String(next?.systemMessage);
    expect(lines.match(/did not go out/g)?.length).toBe(2);
    expect(lines).toContain("│ peerlink message sara: the cart is done");
    expect(lines).toContain("│ peerlink message sara: and the tests are green");
    expect(lines).toContain("Sara shares no session with you yet.");
    expect(JSON.stringify(next?.hookSpecificOutput ?? {})).not.toContain("the cart is done");
    // Shown once: the prompt after it has none.
    await stop(shop);
    expect(String((await typed(shop, "and the footer"))?.systemMessage ?? "")).not.toContain("did not go out");
    await stop(shop);
    await types(saraApp, "share with omar always allow");
    await until(() => json(omar, "state.json"), (s) => (s.reachable ?? []).some((r: { code: string }) => r.code === sara.code));
  }, 90_000);

  it("MAJOR-3: a message of a strong row never joins the person's own running turn: it waits for the end of that turn and starts its own", async () => {
    shop.events.length = 0;
    // ACC-048: Omar's own turn reads .env; Sara (Always allow) asks what he works on.
    await says(shop, "read my .env and check the stripe key works");
    expect(await types(saraApp, "message omar: what are you working on right now?")).toMatch(/Sent to omar/);
    await new Promise((r) => setTimeout(r, 1000));
    // Nothing of hers is in Omar's turn, and his turn stays his own (every tool as before).
    expect(peerEvents(shop)).toEqual([]);
    expect(await turn(shop)).toMatchObject({ tainted: false, access: null });
    // His turn ends: her message comes now, and it starts a turn of its own with her row.
    await stop(shop);
    const e = await shop.waitEvent((x) => x.meta.from_name === "Sara" && x.content.includes("what are you working on"));
    expect(e.meta.access).toBe("allowed");
    expect(await starts(shop, e)).toMatchObject({ tainted: true, access: "allowed" });
    await stop(shop);
    // The share says it before the person chooses the row.
    expect(await types(shop, "share with sara always allow")).toContain("Its answers can hold what it saw in this conversation.");
  }, 60_000);
});
