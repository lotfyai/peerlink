// The real helper is killed (kill -9) behind its keeper at the bad moments of a turn. The agent, the person and the sender
// notice nothing: the message is read one time, its sender hears it, and the guard of the turn stays.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, promises as fs, readFileSync } from "node:fs";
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
    /** The answer of each call that said "delivered" or "queued", for the message of a failure. */
    const said: Record<number, string> = {};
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
        said[i] = r.content[0]!.text.slice(0, 400);
        sure.push(i);
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
    // (Bob's budget is 20 messages of one sender an hour: when more of these 30 reach him, as under load, where the next
    // helper takes more of the killed calls, he keeps the rest and says "N messages are kept; ask me to read them". read_held
    // gives them back: as the list itself when messages wait, and as { say, messages: [] } when none do.)
    const got = (await bob.call("read_held", {})).data as Array<{ text?: string }> | { messages?: Array<{ text?: string }> };
    const held = (Array.isArray(got) ? got : (got.messages ?? [])).map((m) => String(m.text));
    const times = (i: number) => [...bob.events.map((e) => e.content), ...held].filter((t) => t.includes(`kill-run-${i}.`)).length;
    const arrived = Array.from({ length: 30 }, (_, i) => times(i));
    // Never two times. A call that was answered "delivered" arrived, and one that was refused did not.
    expect(Math.max(...arrived)).toBeLessThanOrEqual(1);
    // (On a failure the message names the answer and what both helpers logged about that id: a lost message is a fault of
    // peerlink until the log shows otherwise.)
    const about = (i: number): string => {
      const id = /"msg_id":\s*"([^"]+)"/.exec(said[i] ?? "")?.[1] ?? "?";
      const lines = (t: string) => t.split("\n").filter((l) => id !== "?" && l.includes(id.slice(-8))).slice(-6).join(" | ");
      return `answer ${said[i]}; Bob: ${lines(bob.stderr)}; Alice: ${lines(alice.stderr)}; Bob's last lines: ${bob.stderr.split("\n").slice(-12).join(" | ")}`;
    };
    for (const i of sure) expect(arrived[i], `message ${i}: ${arrived[i] === 1 ? "" : about(i)}`).toBe(1);
    for (const i of refused) expect(arrived[i], `message ${i}`).toBe(0);
    expect(sure.length + refused.length + unknown).toBe(30);
    const also = arrived.filter((n, i) => n === 1 && !sure.includes(i)).length;
    console.log(`30 messages, each call with a kill: ${sure.length} answered "delivered" or "queued" (all arrived one time), ${unknown} answered "not known" (${also} of these arrived, one time), ${refused.length} refused (the question was lost with the helper; none arrived), 0 arrived two times`);
  }, 240_000);
});

describe("one time, also after a kill (the release gate's group D)", () => {
  // (People of their own: these tests kill helpers again and again.)
  let ann: Peer;
  let ben: Peer;
  const dHomes: string[] = [];
  beforeAll(async () => {
    for (const n of ["dann", "dben"]) dHomes.push(await newHome(n));
    initIdentity(dHomes[0]!, relay.url, "Ann");
    initIdentity(dHomes[1]!, relay.url, "Ben");
    ann = await startPeer(dHomes[0]!, "main");
    ben = await startPeer(dHomes[1]!, "work", KEPT);
    await ben.call("accept_invite", { link: (await ann.call("create_invite", { name: "Ben" })).data.link });
    await ann.waitEvent((e) => /accepted/.test(e.content)).catch(() => {});
  }, 60_000);
  afterAll(async () => {
    for (const p of [ann, ben]) await p?.close().catch(() => {});
    for (const h of dHomes) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 });
  });
  const annStates = async (id: string): Promise<string[]> => ((await ann.call("message_status", { message_id: id })).data.messages[0].timeline as Array<{ state: string }>).map((x) => x.state);
  it("NODATA-101: the helper is killed after the server handed it the message and before its line: the sender's same id goes again, the next helper gives it, one turn", async () => {
    const bob2 = await startPeer(dHomes[1]!, "work2", { ...KEPT, PEERLINK_TEST_DIE_BEFORE_LINE: "1" });
    try {
      const s = await ann.send("Ben", "saved, then a kill", { session: "work2" });
      const id = s.data.msg_id as string;
      // The helper died before the line; the keeper started the next one, and the sender's helper sent the same id again.
      expect(["delivered", "unknown"], s.text).toContain(s.data.status);
      await until(async () => existsSync(path.join(dHomes[1]!, "run", "died-before-line")));
      // The next helper took it (its id is in the list of this window), and shows it one time: as an event at once, or
      // kept for the agent's next prompt (a helper that just started waits for the channel).
      const seenIds = () => Object.keys((JSON.parse(readFileSync(path.join(dHomes[1]!, "state.json"), "utf8")) as { sessions?: Record<string, { seen?: Record<string, number> }> }).sessions?.work2?.seen ?? {});
      await until(async () => seenIds().includes(id), 20_000);
      const prompt = await hook(bob2, "signal.mjs", ["UserPromptSubmit"], { prompt: "what came?" });
      await hook(bob2, "signal.mjs", ["Stop"], {});
      // (Kept until the end of that turn, it comes a moment after the Stop. The agent's turn starts from the line, so the
      // test waits for the line too: a prompt with this id before it is a turn that no message started.)
      const shown = () => bob2.events.filter((e) => e.content === "saved, then a kill").length + (prompt.out.includes("saved, then a kill") ? 1 : 0);
      await until(async () => shown() > 0);
      await hook(bob2, "signal.mjs", ["UserPromptSubmit"], { prompt: line(id, "saved, then a kill") });
      await hook(bob2, "signal.mjs", ["Stop"], {});
      await until(async () => (await annStates(id)).includes("done"));
      expect((await annStates(id)).filter((x) => x === "done")).toHaveLength(1);
      expect(shown()).toBe(1);
    } finally {
      await bob2.close().catch(() => {});
    }
  }, 90_000);

  it("RETRY-031 (smaller): 40 messages while the receiver's helper is killed every few messages: each arrives at most one time, and each 'delivered' one arrived", async () => {
    const texts: string[] = [];
    const answers: string[] = [];
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      const t = `chaos ${i}`;
      texts.push(t);
      if (i % 7 === 3)
        try {
          process.kill(helperOf(ben), "SIGKILL");
        } catch {
          /* the helper of a kill before has not written its file yet */
        }
      const r = await ann.send("Ben", t);
      answers.push(String(r.data.status));
      ids.push(String(r.data.msg_id ?? ""));
    }
    await until(async () => /online/.test(String((await ben.call("command", { args: "status" })).data.say)), 30_000);
    await new Promise((r) => setTimeout(r, 3000));
    // (Each id is taken one time by the window's list; a helper that just started keeps a line for the next prompt.)
    const seen = new Set(Object.values((JSON.parse(readFileSync(path.join(dHomes[1]!, "state.json"), "utf8")) as { sessions?: Record<string, { seen?: Record<string, number> }> }).sessions ?? {}).flatMap((x) => Object.keys(x.seen ?? {})));
    for (const [i, t] of texts.entries()) {
      expect(ben.events.filter((e) => e.content === t).length, t).toBeLessThanOrEqual(1);
      if (answers[i] === "delivered") expect(seen.has(ids[i]!), `${t} was delivered`).toBe(true);
    }
  }, 180_000);

  // NODATA-102, 152, 153 need the turn number of access-rows (turnNumber): `SessionApp.turnNumber()` (beside
  // guardedTurnRuns()), and "turn" in the helper's answer to the prompt hook and in the guard file (run/taint-*.json,
  // written by signal.mjs); it grows by one at each prompt that starts a new turn. The helper then saves "started by turn
  // X" before it says "go", and a second line with that id gets "drop". The integrator turns these on after the join.
  it.skip("NODATA-102 (needs the turn number of access-rows (turnNumber)): killed between 'line written' and 'marked as given', 100 times: one turn for each message", () => {});
  it.skip("NODATA-152 (needs the turn number of access-rows (turnNumber)): a promise 'I do not know this id' refuses the copy that comes later", () => {});
  it.skip("NODATA-153 (needs the turn number of access-rows (turnNumber)): a line written two times starts one turn; the second gets 'drop'", () => {});
});

// The budget of one sender (20 messages an hour; here 3). A sender whom the owner trusts here ("Always allow", "It's me")
// is never counted (16773bbe), so the sender here asks first: what is over the budget is kept, and it still waits for the
// owner's yes, one time.
describe("messages over the budget of one sender", () => {
  it("are kept, the person is told one time, no text reaches the agent, and each one still waits for the yes, one time", async () => {
    const bHomes = [await newHome("bcara"), await newHome("bdev")];
    initIdentity(bHomes[0]!, relay.url, "Cara");
    initIdentity(bHomes[1]!, relay.url, "Dev");
    const cara = await startPeer(bHomes[0]!, "main");
    const dev = await startPeer(bHomes[1]!, "work", { PEERLINK_BUDGET_HOUR: "3", PEERLINK_TEST_OPEN_ACCESS: "ask" });
    try {
      await dev.call("accept_invite", { link: (await cara.call("create_invite", { name: "Dev" })).data.link });
      await cara.waitEvent((e) => /accepted/.test(e.content)).catch(() => {});
      for (let i = 0; i < 5; i++) expect(["delivered", "queued"]).toContain((await cara.send("Dev", `budget-${i}.`)).data.status);
      await until(async () => dev.events.some((e) => /sent more messages than the limit/.test(e.content)));
      await new Promise((r) => setTimeout(r, 800));
      expect(dev.events.filter((e) => /sent more messages than the limit/.test(e.content))).toHaveLength(1);
      // (acc0ad09: the notice says that they wait for the yes, and where.)
      expect(dev.events.find((e) => /sent more messages than the limit/.test(e.content))!.content).toMatch(/Their messages wait for your yes: peerlink inbox\.$/);
      // A message that asks first brings no text to the agent, also over the budget.
      expect(JSON.stringify(dev.events)).not.toMatch(/budget-\d\./);
      // Each one waits for the owner, one time, in the order they came: the owner says no to each.
      const typed = async (args: string) => String(((await dev.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string }).say);
      for (let i = 0; i < 5; i++) {
        expect(await typed("inbox"), `budget-${i}.`).toMatch(new RegExp(`│ budget-${i}\\.\\n`));
        expect(await typed("no"), `budget-${i}.`).toMatch(/^✓ You said no to Cara/);
      }
      expect(await typed("inbox")).toBe("Nothing waits for you");
    } finally {
      for (const p of [cara, dev]) await p.close().catch(() => {});
      for (const h of bHomes) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 60_000);
});
