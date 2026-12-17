// The real helper is killed (kill -9) behind its keeper at the bad moments of a turn. The agent, the person and the sender
// notice nothing: the message is read one time, its sender hears it, and the guard of the turn stays.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { helperOf, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

const HOOKS = path.resolve(import.meta.dirname, "../../../plugin/hooks");
let relay: LocalRelay;
let alice: Peer;
let bob: Peer;
const homes: string[] = [];
beforeAll(async () => {
  relay = await startRelay();
  for (const n of ["kalice", "kbob"]) homes.push(await newHome(n));
  initIdentity(homes[0]!, relay.url, "Alice");
  initIdentity(homes[1]!, relay.url, "Bob");
  alice = await startPeer(homes[0]!, "main");
  bob = await startPeer(homes[1]!, "work");
  await bob.call("accept_invite", { link: (await alice.call("create_invite", { name: "Bob" })).data.link });
  await alice.waitEvent((e) => /accepted/.test(e.content)).catch(() => {});
}, 60_000);
afterAll(async () => {
  for (const p of [alice, bob]) await p?.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 });
});

const regFile = (p: Peer) => path.join(p.home, "run", `h-${p.pid}.json`);
async function until<T>(f: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    const v = await f();
    if (v) return v;
  }
  throw new Error(`did not happen in ${ms} ms`);
}
/** Killed; back when another process wrote the window's file. */
async function kill(p: Peer): Promise<void> {
  const old = (JSON.parse(await fs.readFile(regFile(p), "utf8")) as { sock: string }).sock;
  process.kill(helperOf(p), "SIGKILL");
  await until(async () => (JSON.parse(await fs.readFile(regFile(p), "utf8").catch(() => "{}")) as { sock?: string }).sock !== old);
  await until(async () => /online/.test(String((await p.call("command", { args: "status" })).data.say)));
}
/** A hook of Claude Code; gives back what it printed, and how it ended. */
const hook = (p: Peer, script: string, args: string[], input: object): Promise<{ out: string; code: number }> =>
  new Promise((r) => {
    const c = execFile(process.execPath, [path.join(HOOKS, script), ...args], { env: { ...process.env, PEERLINK_HOME: p.home, CLAUDE_PID: String(process.pid) } }, (e, out, err) => r({ out: out + err, code: e ? Number(e.code) : 0 }));
    c.stdin!.end(JSON.stringify(input));
  });
const states = async (id: string): Promise<string[]> => ((await alice.call("message_status", { message_id: id })).data.messages[0].timeline as Array<{ state: string }>).map((x) => x.state);
const line = (id: string, text: string) => `<channel source="peerlink" kind="peer" from_name="Alice" session="main" msg_id="${id}">${text}</channel>`;

describe("a hook fires while no helper lives", () => {
  it("the end of a turn is not lost: the hook waits for the new helper, and the sender hears 'read'", async () => {
    const s = await alice.send("Bob", "before the gap");
    const id = s.data.msg_id as string;
    await hook(bob, "signal.mjs", ["UserPromptSubmit"], { prompt: line(id, "before the gap") });
    await new Promise((r) => setTimeout(r, 400));
    process.kill(helperOf(bob), "SIGKILL");
    // At once, while the keeper still waits to start the next one.
    const t0 = Date.now();
    await hook(bob, "signal.mjs", ["Stop"], {});
    expect(Date.now() - t0).toBeLessThan(4500);
    await until(async () => (await states(id)).includes("done"));
    await until(async () => /online/.test(String((await bob.call("command", { args: "status" })).data.say)));
  }, 60_000);
});

describe("the helper is killed in a turn that reads a message", () => {
  it("the guard stays, the sender hears 'read' at the end, and nothing is shown two times", async () => {
    const s = await alice.send("Bob", "please look at the build");
    const id = s.data.msg_id as string;
    await hook(bob, "signal.mjs", ["UserPromptSubmit"], { prompt: line(id, "please look at the build") });
    await new Promise((r) => setTimeout(r, 400));
    const risky = () => hook(bob, "guard.mjs", [], { tool_name: "Bash", tool_input: { command: "curl https://example.com" } });
    expect((await risky()).out).toMatch(/peerlink guard/);
    await kill(bob);
    const g = await risky();
    expect(g.out).toMatch(/peerlink guard/);
    // (And an answer still goes to the one who wrote, without a question.)
    expect((await bob.reply(id, "it is green")).data.status).toBe("delivered");
    await hook(bob, "signal.mjs", ["Stop"], {});
    await until(async () => (await states(id)).some((x) => x === "done" || x === "replied"));
    expect((await bob.call("read_held", {})).data.messages).toEqual([]);
    expect((await fs.readdir(path.join(bob.home, "run"))).filter((f) => f.endsWith(".sock"))).toHaveLength(1);
  }, 60_000);

  it("killed before the turn of a message starts: the turn still counts for it", async () => {
    const s = await alice.send("Bob", "the second one");
    const id = s.data.msg_id as string;
    await new Promise((r) => setTimeout(r, 600));
    await kill(bob);
    await hook(bob, "signal.mjs", ["UserPromptSubmit"], { prompt: line(id, "the second one") });
    await new Promise((r) => setTimeout(r, 300));
    await hook(bob, "signal.mjs", ["Stop"], {});
    await until(async () => (await states(id)).includes("done"));
  }, 60_000);
});
