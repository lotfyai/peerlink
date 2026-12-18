// The helper's side of the keeper (src/keep.ts), with the real helper behind the real keeper and a raw agent: the helper is
// killed at the bad moments of the agent's own protocol. The agent must never wait for an answer that cannot come, never get
// two answers, and no call may be worked on by two helpers.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI, KEEPER, initIdentity, newHome } from "./fixtures/peer.ts";

let relay: LocalRelay;
let home: string;
beforeAll(async () => {
  relay = await startRelay();
  home = await newHome("keep");
  initIdentity(home, relay.url, "Kira");
}, 60_000);
afterAll(async () => {
  await relay?.dispose();
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5 });
});

interface Msg { id?: number; method?: string; result?: Record<string, unknown>; error?: { message: string } }
class Agent {
  out: Msg[] = [];
  bad: string[] = [];
  err = "";
  constructor(readonly p: ChildProcess) {
    p.stderr?.setEncoding("utf8").on("data", (d: string) => (this.err += d));
    let b = "";
    p.stdout!.setEncoding("utf8").on("data", (d: string) => {
      b += d;
      for (let i: number; (i = b.indexOf("\n")) >= 0; b = b.slice(i + 1)) {
        const l = b.slice(0, i);
        if (!l) continue;
        try {
          this.out.push(JSON.parse(l) as Msg);
        } catch {
          this.bad.push(l);
        }
      }
    });
  }
  raw = (text: string) => void this.p.stdin!.write(text);
  send = (o: object) => this.raw(`${JSON.stringify({ jsonrpc: "2.0", ...o })}\n`);
  async answer(id: number, ms = 20_000): Promise<Msg> {
    await until(() => this.out.some((m) => m.id === id && m.method === undefined), ms);
    return this.out.find((m) => m.id === id && m.method === undefined)!;
  }
  answers = (id: number) => this.out.filter((m) => m.id === id && m.method === undefined);
  reg = (): { helper: number; sock: string } | null => {
    try {
      return JSON.parse(readFileSync(path.join(home, "run", `h-${this.p.pid}.json`), "utf8")) as { helper: number; sock: string };
    } catch {
      return null;
    }
  };
  async hello(id = 1): Promise<void> {
    this.send({ id, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude-code", version: "1.0.0" } } });
    await this.answer(id);
    this.send({ method: "notifications/initialized" });
  }
  /** Kills the helper, and waits for the next one of this window. */
  async kill(): Promise<void> {
    const old = this.reg()!;
    process.kill(old.helper, "SIGKILL");
    await until(() => (this.reg()?.helper ?? old.helper) !== old.helper);
  }
}
async function until(f: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) if (await f()) return;
  throw new Error(`did not happen in ${ms} ms`);
}
const all: Agent[] = [];
function agent(session: string): Agent {
  // (The test kills helpers right after their start, again and again: for the keeper they all lived well.)
  const a = new Agent(spawn("/bin/sh", [KEEPER, process.execPath, CLI], { stdio: ["pipe", "pipe", "pipe"], detached: true, env: { ...process.env, PEERLINK_KEEPER_YOUNG: "0", PEERLINK_HOME: home, PEERLINK_NAME: session, PEERLINK_AGENT: "claude-code", PEERLINK_DELIVERY: "channel", PEERLINK_TEST_CLAUDE_ARGS: "" } }));
  all.push(a);
  return a;
}
afterEach(async () => {
  for (const a of all.splice(0)) {
    try {
      process.kill(-a.p.pid!, "SIGKILL");
    } catch {
      /* all of it ended */
    }
  }
  await new Promise((r) => setTimeout(r, 200));
});
const tool = (id: number, name: string, args: object = {}) => ({ id, method: "tools/call", params: { name, arguments: args } });

describe.skipIf(process.platform === "win32")("a helper that dies, and the agent's own protocol", () => {
  it("killed while nothing runs: the agent hears one greeting in its life, and the next call works", async () => {
    const a = agent("k1");
    await a.hello();
    await until(() => a.reg() !== null);
    await a.kill();
    a.send(tool(5, "command", { args: "status" }));
    expect((await a.answer(5)).result).toBeTruthy();
    expect(a.answers(1)).toHaveLength(1);
    expect(a.out.some((m) => m.method === "notifications/tools/list_changed")).toBe(true);
    expect(a.bad).toEqual([]);
  }, 60_000);

  it("killed before it answered the greeting: the next helper answers it, one time", async () => {
    for (let round = 0; round < 6; round++) {
      const a = agent(`k2-${round}`);
      a.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude-code", version: "1.0.0" } } });
      // At a different moment each round: before the helper read it, while it starts, after the answer.
      await new Promise((r) => setTimeout(r, round * 130));
      const h = await fs.readFile(path.join(home, "run", `k-${a.p.pid}.json`), "utf8").then((t) => (JSON.parse(t) as { pid?: number }).pid ?? 0, () => 0);
      // (No helper wrote yet: this round has no kill.)
      if (h) try { process.kill(h, "SIGKILL"); } catch { /* gone */ }
      expect((await a.answer(1)).result).toBeTruthy();
      await new Promise((r) => setTimeout(r, 1500));
      expect(a.answers(1), `round ${round}`).toHaveLength(1);
      expect(a.bad).toEqual([]);
    }
  }, 120_000);

  it("a call with a kill, 40 times: each gets its answer, the result or one true sentence, and never two results", async () => {
    const a = agent("k3");
    await a.hello();
    await until(() => a.reg() !== null);
    let known = 0;
    let done = 0;
    for (let i = 0; i < 40; i++) {
      const id = 100 + i;
      const h = a.reg()!.helper;
      a.send(tool(id, "command", { args: "status" }));
      await new Promise((r) => setTimeout(r, Math.random() * 12));
      try { process.kill(h, "SIGKILL"); } catch { /* gone */ }
      const r = await a.answer(id);
      if (r.error) {
        expect(r.error.message).toBe("peerlink stopped for a moment. It is not known if this was done.");
        known++;
      } else done++;
      await until(() => { const now = a.reg(); return now !== null && now.helper !== h; });
    }
    await new Promise((r) => setTimeout(r, 500));
    // One answer for each call. A helper can die in the moment between its answer and its note of it (a part of a
    // millisecond): then the next helper says "not known" for a call that has its result. Never two results, and the agents
    // drop a second answer for the same call (seen in the four real agents: proofs-no-data/c-keeper).
    let second = 0;
    for (let i = 0; i < 40; i++) {
      const all = a.answers(100 + i);
      if (all.length === 1) continue;
      expect(all, `call ${100 + i}`).toHaveLength(2);
      expect(all[0]!.result).toBeTruthy();
      expect(all[1]!.error?.message).toBe("peerlink stopped for a moment. It is not known if this was done.");
      second++;
    }
    expect(known + done).toBe(40);
    expect(a.answers(1)).toHaveLength(1);
    expect(a.bad).toEqual([]);
    console.log(`40 calls, each with a kill: ${done} got their result, ${known} got "not known", 0 got none, 0 got two results, ${second} got "not known" after their result`);
  }, 180_000);

  it("a line that came in two parts, with a kill between: it is answered one time", async () => {
    const a = agent("k4");
    await a.hello();
    await until(() => a.reg() !== null);
    const line = JSON.stringify({ jsonrpc: "2.0", ...tool(7, "command", { args: "status" }) });
    a.raw(line.slice(0, 40));
    await new Promise((r) => setTimeout(r, 300));
    await a.kill();
    a.raw(`${line.slice(40)}\n`);
    expect((await a.answer(7)).result).toBeTruthy();
    expect(a.answers(7)).toHaveLength(1);
    expect(a.bad).toEqual([]);
  }, 60_000);

  it.each(["SIGHUP", "SIGTERM", "SIGINT"] as const)("%s at the helper (a closed terminal sends HUP to all of it): a goodbye and a clean end, not a death", async (signal) => {
    const a = agent(`sig-${signal.toLowerCase()}`);
    await a.hello();
    await until(() => a.reg() !== null);
    process.kill(a.reg()!.helper, signal);
    // The helper looked (in the tests nobody comes back, and the look is short), said goodbye and ended with 0: the keeper
    // ends too, and starts no second helper.
    await until(() => a.p.exitCode !== null, 20_000).catch((e) => {
      throw new Error(`${(e as Error).message}\nERR ${a.err}`);
    });
    expect(a.p.exitCode).toBe(0);
    expect(a.err).toContain("[peerlink] shutting down (nobody came back)");
    expect(a.err.match(/relay connecting/g)?.length).toBe(1);
    expect((await fs.readdir(path.join(home, "run"))).filter((f) => f.includes(String(a.p.pid)))).toEqual([]);
  }, 60_000);

  it("the keeper is killed and the agent lives: the helper sees it, says goodbye and ends", async () => {
    const a = agent("k8");
    await a.hello();
    await until(() => a.reg() !== null);
    const helper = a.reg()!.helper;
    process.kill(a.p.pid!, "SIGKILL");
    await until(() => {
      try {
        process.kill(helper, 0);
        return false;
      } catch {
        return true;
      }
    }, 20_000);
    // (The agent closes the pipes of a server that ended, so the helper can see the closed pipe first.)
    expect(a.err).toMatch(/\[peerlink\] shutting down \((the keeper of this window is gone|nobody came back)\)/);
  }, 60_000);

  it("files of a keeper that is gone without its own cleaning are removed by the next helper that starts", async () => {
    const run = path.join(home, "run");
    // (No process has this number.)
    const dead = `k-99999999`;
    await fs.mkdir(path.join(run, `${dead}.q`), { recursive: true });
    for (const f of [`${dead}.json`, `${dead}.at`, `${dead}.ref`, `${dead}.eof`, `${dead}.q/3`]) await fs.writeFile(path.join(run, f), "x");
    const a = agent("k9");
    await a.hello();
    await until(() => a.reg() !== null);
    expect((await fs.readdir(run)).filter((f) => f.startsWith(dead))).toEqual([]);
    // (Its own files stay.)
    expect((await fs.readdir(run)).filter((f) => f.startsWith(`k-${a.p.pid}.`)).sort()).toContain(`k-${a.p.pid}.json`);
  }, 60_000);

  it("the window's files: one for the keeper while it lives, none after a goodbye", async () => {
    const a = agent("k5");
    await a.hello();
    await until(() => a.reg() !== null);
    expect((await fs.readdir(path.join(home, "run"))).filter((f) => f.startsWith(`k-${a.p.pid}`))).toContain(`k-${a.p.pid}.json`);
    a.p.stdin!.end();
    await until(() => a.p.exitCode !== null, 20_000);
    expect((await fs.readdir(path.join(home, "run"))).filter((f) => f.includes(String(a.p.pid)))).toEqual([]);
  }, 60_000);
});
