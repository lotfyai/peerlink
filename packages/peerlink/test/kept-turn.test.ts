// The real helper is killed (kill -9) behind its keeper at the bad moments of a turn. The agent, the person and the sender
// notice nothing: the message is read one time, its sender hears it, and the guard of the turn stays.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { NOT_KNOWN } from "../src/keep.ts";
import { helperOf, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

const HOOKS = path.resolve(import.meta.dirname, "../../../plugin/hooks");
const KEPT = { PEERLINK_KEPT_WAIT_MS: "9000" };
let relay: LocalRelay;
let alice: Peer;
let bob: Peer;
const homes: string[] = [];
beforeAll(async () => {
  relay = await startRelay();
  for (const n of ["kalice", "kbob"]) homes.push(await newHome(n));
  initIdentity(homes[0]!, relay.url, "Alice");
  initIdentity(homes[1]!, relay.url, "Bob");
  // (A test here kills Alice's helper right after its start, again and again: for the keeper they all lived well.)
  alice = await startPeer(homes[0]!, "main", { PEERLINK_KEEPER_YOUNG: "0" });
  // (Bob's helper waits some seconds for a new helper of its window when its pipe closes, as outside the tests.)
  bob = await startPeer(homes[1]!, "work", KEPT);
  await bob.call("accept_invite", { link: (await alice.call("create_invite", { name: "Bob" })).data.link });
  await alice.waitEvent((e) => /accepted/.test(e.content)).catch(() => {});
}, 60_000);
afterAll(async () => {
  for (const p of [alice, bob]) await p?.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 });
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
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

// (The risky call: a secret file. The guard refuses it in every turn that a message started, with a strong row too.)
describe("the helper is killed in a turn that reads a message", () => {
  it("the guard stays, the sender hears 'read' at the end, and nothing is shown two times", async () => {
    const s = await alice.send("Bob", "please look at the build");
    const id = s.data.msg_id as string;
    await hook(bob, "signal.mjs", ["UserPromptSubmit"], { prompt: line(id, "please look at the build") });
    await new Promise((r) => setTimeout(r, 400));
    const risky = () => hook(bob, "guard.mjs", [], { tool_name: "Bash", tool_input: { command: "cat .env" } });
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

describe("the agent loads peerlink again (/reload-plugins, /mcp reconnect)", () => {
  it("also with a slow start of the new helper: nobody hears 'closed', the turn and its guard stay, the old helper ends", async () => {
    const s = await alice.send("Bob", "a message before the reload");
    const id = s.data.msg_id as string;
    await hook(bob, "signal.mjs", ["UserPromptSubmit"], { prompt: line(id, "a message before the reload") });
    await new Promise((r) => setTimeout(r, 400));
    const risky = () => hook(bob, "guard.mjs", [], { tool_name: "Bash", tool_input: { command: "cat .env" } });
    expect((await risky()).out).toMatch(/peerlink guard/);
    const closedBefore = alice.events.filter((e) => /closed|not reachable/.test(e.content)).length;
    // The agent ends its server as the MCP library does: it closes the pipe, 2 seconds later TERM, 2 seconds later KILL.
    const old = bob;
    const [oldKeeper, oldHelper] = [old.pid!, helperOf(old)];
    const ending = old.close().catch(() => {});
    // The new server starts late: after the old keeper is gone.
    await new Promise((r) => setTimeout(r, 3000));
    // (The same conversation of the agent: only peerlink was loaded again.)
    bob = await startPeer(homes[1]!, "work", { ...KEPT, CLAUDE_CODE_SESSION_ID: old.conv });
    await ending;
    // The old helper gave what it knew and ended without a word.
    await until(() => !alive(oldHelper));
    expect(old.stderr).toContain("another helper of this window took over");
    await until(() => bob.stderr.includes("the helper before this one gave what it knew"));
    expect(alive(oldKeeper)).toBe(false);
    await until(async () => (await fs.readdir(path.join(bob.home, "run"))).filter((f) => f.includes(String(oldKeeper))).length === 0);
    // The guard of the turn is in the new helper, and the end of the turn says "read" to the sender.
    expect((await risky()).out).toMatch(/peerlink guard/);
    await hook(bob, "signal.mjs", ["Stop"], {});
    await until(async () => (await states(id)).some((x) => x === "done" || x === "replied"));
    expect(alice.events.filter((e) => /closed|not reachable/.test(e.content)).length).toBe(closedBefore);
    const next = await alice.send("Bob", "and one after it");
    expect(next.data.status).toBe("delivered");
    await hook(bob, "signal.mjs", ["UserPromptSubmit"], { prompt: line(next.data.msg_id as string, "and one after it") });
    await hook(bob, "signal.mjs", ["Stop"], {});
    await until(async () => (await states(next.data.msg_id as string)).includes("done"));
  }, 90_000);
});

describe("a call of the agent, and a kill before its answer", () => {
  it("30 messages, each call with a kill: every call gets one answer, and no message arrives two times", async () => {
    const to = await alice.contactId("Bob");
    const sure: number[] = [];
    const refused: number[] = [];
    let unknown = 0;
    type Result = { content: Array<{ text: string }>; isError?: boolean };
    /** One call of the agent, and a kill of the helper some milliseconds after it. */
    const killed = async (name: string, args: Record<string, unknown>): Promise<Result | Error> => {
      const h = helperOf(alice);
      const call = alice.client.callTool({ name, arguments: args }).then((r) => r as Result, (e: Error) => e);
      await new Promise((r) => setTimeout(r, Math.random() * 60));
      try {
        process.kill(h, "SIGKILL");
      } catch {
        /* gone */
      }
      const r = await call;
      await until(() => helperOf(alice) !== h);
      await until(async () => /online/.test(String((await alice.call("command", { args: "status" })).data.say)));
      return r;
    };
    for (let i = 0; i < 30; i++) {
      let r = await killed("send_message", { contact_id: to, user_words: "Bob", text: `kill-run-${i}.` });
      // peerlink asked first (an agent that follows the rules: the person says yes): the call that sends gets a kill too.
      const asked = r instanceof Error || r.isError ? null : (JSON.parse(r.content[0]!.text) as { status: string; confirm_id?: string });
      if (asked?.status === "needs_confirmation") {
        await alice.userSays();
        r = await killed("confirm_send", { confirm_id: asked.confirm_id });
      }
      if (r instanceof Error) {
        expect(r.message).toContain(NOT_KNOWN);
        unknown++;
      } else if (r.isError) refused.push(i);
      else {
        // ("queued": Bob's helper has it and gives it at the end of Bob's turn.)
        expect(["delivered", "queued"]).toContain((JSON.parse(r.content[0]!.text) as { status: string }).status);
        sure.push(i);
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
    const held = (((await bob.call("read_held", {})).data.messages ?? []) as Array<{ text?: string }>).map((m) => String(m.text));
    const times = (i: number) => [...bob.events.map((e) => e.content), ...held].filter((t) => t.includes(`kill-run-${i}.`)).length;
    const arrived = Array.from({ length: 30 }, (_, i) => times(i));
    // Never two times. A call that was answered "delivered" arrived, and one that was refused did not.
    expect(Math.max(...arrived)).toBeLessThanOrEqual(1);
    for (const i of sure) expect(arrived[i], `message ${i}`).toBe(1);
    for (const i of refused) expect(arrived[i], `message ${i}`).toBe(0);
    expect(sure.length + refused.length + unknown).toBe(30);
    const also = arrived.filter((n, i) => n === 1 && !sure.includes(i)).length;
    console.log(`30 messages, each call with a kill: ${sure.length} answered "delivered" or "queued" (all arrived one time), ${unknown} answered "not known" (${also} of these arrived, one time), ${refused.length} refused (the question was lost with the helper; none arrived), 0 arrived two times`);
  }, 240_000);
});
