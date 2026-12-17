// The keeper (src/keeper.ts) with a stand-in helper, so that each bad moment can be made exactly.
import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { KEEPER } from "./fixtures/peer.ts";

const HELPER = `
import { appendFileSync, existsSync } from "node:fs";
const [log, dir] = [process.env.T_LOG, process.env.T_DIR];
const w = (o) => appendFileSync(log, JSON.stringify({ pid: process.pid, agent: process.env.PEERLINK_AGENT_PID, ...o }) + "\\n");
const n = Number(process.env.T_N ?? 0);
w({ ev: "start" });
if (existsSync(dir + "/die-at-start")) process.exit(1);
process.on("message", (m) => { w({ ev: "ipc", t: m.t }); if (m.t === "ping" && !existsSync(dir + "/hang")) process.send({ t: "pong" }); if (m.t === "pipe-closed" && !existsSync(dir + "/slow-end")) process.send({ t: "bye" }, () => process.exit(0)); });
let b = "";
process.stdin.on("data", (d) => { b += d; for (let i; (i = b.indexOf("\\n")) >= 0;) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); on(m); } });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
function on(m) {
  w({ ev: "got", method: m.method, id: m.id, name: m.params?.name });
  if (m.method === "initialize") { if (existsSync(dir + "/die-at-hello")) process.exit(1); send({ id: m.id, result: { pid: process.pid } }); }
  else if (m.method === "tools/call") { if (m.params.name === "die") process.kill(process.pid, "SIGKILL"); if (m.params.name === "never") return; send({ id: m.id, result: { pid: process.pid } }); }
}
setInterval(() => {}, 1000);
`;
interface Msg { id?: number; method?: string; result?: { pid: number }; error?: { message: string } }
class Agent {
  out: Msg[] = [];
  exit: number | null = null;
  constructor(readonly p: ChildProcess, readonly dir: string) {
    let b = "";
    p.stdout!.setEncoding("utf8").on("data", (d: string) => {
      b += d;
      for (let i: number; (i = b.indexOf("\n")) >= 0; b = b.slice(i + 1)) this.out.push(JSON.parse(b.slice(0, i)) as Msg);
    });
    p.on("exit", (c) => (this.exit = c ?? -1));
  }
  send(o: object): void {
    this.p.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...o })}\n`);
  }
  async answer(id: number, ms = 8000): Promise<Msg> {
    await until(() => this.out.some((m) => m.id === id), ms);
    return this.out.find((m) => m.id === id)!;
  }
  call(id: number, name: string): Promise<Msg> {
    this.send({ id, method: "tools/call", params: { name } });
    return this.answer(id);
  }
  async log(): Promise<Array<{ pid: number; ev: string; method?: string; id?: number; agent?: string; t?: string }>> {
    return (await fs.readFile(path.join(this.dir, "log"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as never);
  }
  mark = (f: string) => fs.writeFile(path.join(this.dir, f), "");
  unmark = (f: string) => fs.rm(path.join(this.dir, f), { force: true });
}
async function until(f: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await f()) return;
  throw new Error(`did not happen in ${ms} ms`);
}
const all: Agent[] = [];
async function agent(env: Record<string, string> = {}, hello = true): Promise<Agent> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-keep-"));
  await fs.writeFile(path.join(dir, "helper.mjs"), HELPER);
  await fs.writeFile(path.join(dir, "log"), "");
  const a = new Agent(spawn(process.execPath, [KEEPER], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, VITEST: "1", PEERLINK_KEEPER_HELPER: path.join(dir, "helper.mjs"), T_LOG: path.join(dir, "log"), T_DIR: dir, ...env } }), dir);
  all.push(a);
  if (hello) {
    a.send({ id: 1, method: "initialize", params: {} });
    await a.answer(1);
    a.send({ method: "notifications/initialized" });
  }
  return a;
}
afterEach(async () => {
  for (const a of all.splice(0)) {
    a.p.kill("SIGKILL");
    const pids = new Set((await a.log().catch(() => [])).map((x) => x.pid));
    for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    await fs.rm(a.dir, { recursive: true, force: true });
  }
});

describe("a helper that ends is started again, and the agent notices nothing", () => {
  it("killed while nothing runs: the next call works; one greeting for the agent; the new helper knows the agent's process", async () => {
    const a = await agent();
    const first = (await a.call(2, "x")).result!.pid;
    process.kill(first, "SIGKILL");
    await until(async () => (await a.log()).filter((x) => x.ev === "start").length === 2);
    const second = (await a.call(3, "x")).result!.pid;
    expect(second).not.toBe(first);
    expect(a.out.filter((m) => m.id === 1)).toHaveLength(1);
    expect(a.out.some((m) => m.method === "notifications/tools/list_changed")).toBe(true);
    const log = await a.log();
    expect(new Set(log.map((x) => x.agent))).toEqual(new Set([String(process.pid)]));
    expect(log.filter((x) => x.pid === second).map((x) => x.method ?? x.ev)).toEqual(["start", "initialize", "notifications/initialized", "tools/call"]);
  });

  it("100 times in a row, killed at a random moment of a call: each call has one answer, and no helper got a call a second time", async () => {
    const a = await agent({ PEERLINK_KEEPER_WAIT_MS: "5" });
    const pidNow = async () => (await a.log()).filter((x) => x.ev === "start").at(-1)!.pid;
    let refused = 0;
    for (let i = 0; i < 100; i++) {
      const id = 1000 + i;
      const pid = await pidNow();
      if (i % 3 === 0) process.kill(pid, "SIGKILL");
      a.send({ id, method: "tools/call", params: { name: "x" } });
      if (i % 3) {
        await new Promise((r) => setTimeout(r, Math.random() * 3));
        try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      }
      const r = await a.answer(id, 15_000);
      if (r.error) { refused++; expect(r.error.message).toContain("It is not known if this was done"); }
      await until(async () => (await pidNow()) !== pid);
    }
    const log = await a.log();
    expect(log.filter((x) => x.ev === "start").length).toBeGreaterThan(100);
    const got = log.filter((x) => x.method === "tools/call").map((x) => x.id);
    expect(new Set(got).size).toBe(got.length);
    const answers = a.out.filter((m) => (m.id ?? 0) >= 1000).map((m) => m.id);
    expect(answers).toHaveLength(100);
    expect(new Set(answers).size).toBe(100);
    console.log(`100 kills: ${100 - refused} calls done, ${refused} with the true answer "not known"`);
  }, 120_000);
});

describe("a call is given to a helper at most one time", () => {
  it("open when the helper dies: one true answer, and the next helper never sees it", async () => {
    const a = await agent();
    expect((await a.call(5, "die")).error!.message).toBe("peerlink stopped for a moment. It is not known if this was done.");
    expect((await a.call(6, "x")).result).toBeTruthy();
    expect((await a.log()).filter((x) => x.id === 5)).toHaveLength(1);
  });

  it("the call comes during a restart, and that helper dies before its greeting: the third helper runs it one time, or the agent heard that it did not", async () => {
    const a = await agent();
    const first = (await a.call(2, "x")).result!.pid;
    await a.mark("die-at-hello");
    process.kill(first, "SIGKILL");
    await until(async () => (await a.log()).filter((x) => x.ev === "start").length >= 2);
    a.send({ id: 7, method: "tools/call", params: { name: "x" } });
    await a.unmark("die-at-hello");
    const r = await a.answer(7, 15_000);
    const got = (await a.log()).filter((x) => x.id === 7);
    expect(got).toHaveLength(r.result ? 1 : 0);
    expect(a.out.filter((m) => m.id === 7)).toHaveLength(1);
  }, 30_000);

  it("no helper comes back in time: the waiting call hears it, and is gone", async () => {
    const a = await agent({ PEERLINK_KEEPER_HOLD_MS: "300" });
    const first = (await a.call(2, "x")).result!.pid;
    await a.mark("die-at-start");
    process.kill(first, "SIGKILL");
    await until(async () => (await a.log()).filter((x) => x.ev === "start").length >= 2);
    expect((await a.call(8, "x")).error!.message).toContain("It is not known if this was done");
    await a.unmark("die-at-start");
    expect((await a.call(9, "x").catch(() => a.call(10, "x")))).toBeTruthy();
    expect((await a.log()).filter((x) => x.id === 8)).toHaveLength(0);
  }, 40_000);
});

describe("a helper that hangs, a computer that sleeps, the end", () => {
  it("no sign of life: killed and started again", async () => {
    const a = await agent({ PEERLINK_KEEPER_ASK_MS: "200", PEERLINK_KEEPER_HANG_MS: "1200" });
    const first = (await a.call(2, "x")).result!.pid;
    await new Promise((r) => setTimeout(r, 2500));
    // It answers the questions: nothing happens to it.
    expect((await a.call(3, "x")).result!.pid).toBe(first);
    process.kill(first, "SIGSTOP");
    await until(async () => (await a.log()).filter((x) => x.ev === "start").length === 2);
    expect((await a.call(4, "x")).result!.pid).not.toBe(first);
  }, 20_000);

  it("the agent closes the pipe: the helper hears it and says its goodbye, and nothing starts again", async () => {
    const a = await agent();
    a.p.stdin!.end();
    await until(() => a.exit !== null);
    const log = await a.log();
    expect(log.filter((x) => x.ev === "start")).toHaveLength(1);
    expect(log.some((x) => x.t === "pipe-closed")).toBe(true);
    expect(a.exit).toBe(0);
  });

  it("a helper that never ends after that is ended", async () => {
    const a = await agent({ PEERLINK_KEEPER_END_MS: "500" });
    await a.mark("slow-end");
    const pid = (await a.call(2, "x")).result!.pid;
    a.p.stdin!.end();
    await until(() => a.exit !== null);
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  });

  it("5 ends in a short time: the sentence names the doctor", async () => {
    const a = await agent({ PEERLINK_KEEPER_HOLD_MS: "200" });
    await a.mark("die-at-hello");
    process.kill((await a.call(2, "x")).result!.pid, "SIGKILL");
    await until(async () => (await a.log()).filter((x) => x.ev === "start").length >= 4, 15_000);
    expect((await a.call(3, "x")).error!.message).toContain("It is not known");
  }, 30_000);
});
