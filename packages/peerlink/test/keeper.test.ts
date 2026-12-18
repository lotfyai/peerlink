// The two keepers (src/keeper-sh.ts for macOS and Linux, src/keeper.ts for Windows and old start commands) do the same small
// thing. Each test here runs with both, and with a stand-in helper, so that each moment can be made exactly.
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLI, KEEPER } from "./fixtures/peer.ts";

const NODE_KEEPER = path.join(path.dirname(CLI), "keeper.js");
/** The stand-in helper: it writes what happens, and does what a file in its folder tells. */
const HELPER = `
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
const dir = process.env.T_DIR, log = dir + "/log";
const w = (o) => appendFileSync(log, JSON.stringify({ pid: process.pid, ...o }) + "\\n");
w({ ev: "start", window: process.env.PEERLINK_WINDOW_PID, agent: process.env.PEERLINK_AGENT_PID, file: process.env.PEERLINK_KEEP_FILE, ends: process.env.PEERLINK_KEEP_ENDS, id: process.env.PEERLINK_KEEP_ID, args: process.argv.slice(2) });
const f = process.env.PEERLINK_KEEP_FILE;
writeFileSync(f, "{}");
if (existsSync(dir + "/beat")) setInterval(() => { const t = new Date(); utimesSync(f, t, t); }, 200);
if (existsSync(dir + "/exit")) { const c = Number(readFileSync(dir + "/exit", "utf8")); w({ ev: "exit", c }); process.exit(c); }
process.on("SIGINT", () => w({ ev: "INT" })); process.on("SIGHUP", () => w({ ev: "HUP" }));
// As the real helper (src/keep.ts): the number of the last line that a helper took is written down, the keeper's copies of
// lines that no helper took come first, and a line with a number that was taken is dropped.
const q = f.replace(".json", ".q");
let seen = existsSync(dir + "/seen") ? Number(readFileSync(dir + "/seen", "utf8")) : 0;
const take = (n, l) => {
  if (n <= seen) return;
  seen = n;
  writeFileSync(dir + "/seen", String(n));
  w({ ev: "in", n, l });
  if (existsSync(dir + "/take")) rmSync(q + "/" + n);
  if (l === "half") process.stdout.write('{"half":'), process.kill(process.pid, "SIGKILL");
  else if (l === "nomark") process.stdout.write('{"no":"mark"}\\n');
  else process.stdout.write(JSON.stringify({ echo: l, pid: process.pid }) + "\\t\\n");
};
for (const n of readdirSync(q).map(Number).sort((a, b) => a - b)) take(n, readFileSync(q + "/" + n, "utf8").replace(/\\n$/, ""));
process.stdin.on("data", (d) => { for (const numbered of String(d).split("\\n").filter(Boolean)) {
  const [n, l] = numbered.split("\\t");
  take(Number(n), l);
} });
process.stdin.on("end", () => { w({ ev: "end" }); if (!existsSync(dir + "/stay")) process.exit(0); });
setInterval(() => {}, 1000);
`;
interface Row { pid: number; ev: string; l?: string; n?: number; window?: string; agent?: string; file?: string; ends?: string; id?: string; c?: number; args?: string[] }
class Keeper {
  out: string[] = [];
  raw = "";
  exit: number | null = null;
  constructor(readonly p: ChildProcess, readonly dir: string) {
    p.stdout!.setEncoding("utf8").on("data", (d: string) => {
      this.raw += d;
      const lines = this.raw.split("\n");
      this.raw = lines.pop() ?? "";
      this.out.push(...lines);
    });
    p.on("exit", (c) => (this.exit = c ?? -1));
  }
  say = (l: string) => void this.p.stdin!.write(`${l}\n`);
  async log(): Promise<Row[]> {
    return (await fs.readFile(path.join(this.dir, "log"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
  }
  starts = async () => (await this.log()).filter((x) => x.ev === "start");
  helper = async () => (await this.starts()).at(-1)!.pid;
  mark = (f: string, text = "") => fs.writeFile(path.join(this.dir, f), text);
  unmark = (f: string) => fs.rm(path.join(this.dir, f), { force: true });
  files = async () => (await fs.readdir(path.join(this.dir, "home", "run")).catch(() => [])).sort();
}
async function until(f: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await f()) return;
  throw new Error(`did not happen in ${ms} ms`);
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const all: Keeper[] = [];
async function keeper(kind: "sh" | "node", env: Record<string, string> = {}, marks: string[] = []): Promise<Keeper> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-keep-")));
  await fs.writeFile(path.join(dir, "helper.mjs"), HELPER);
  for (const m of marks) await fs.writeFile(path.join(dir, m), "");
  const e = { ...process.env, PEERLINK_HOME: path.join(dir, "home"), T_DIR: dir, ...env };
  // (Its own process group: the end of a test ends all of it.)
  const p = kind === "sh" ? spawn("/bin/sh", [KEEPER, process.execPath, path.join(dir, "helper.mjs")], { stdio: ["pipe", "pipe", "ignore"], env: e, detached: true }) : spawn(process.execPath, [NODE_KEEPER], { stdio: ["pipe", "pipe", "ignore"], env: { ...e, PEERLINK_KEEPER_HELPER: path.join(dir, "helper.mjs") }, detached: true });
  const k = new Keeper(p, dir);
  all.push(k);
  await until(async () => (await k.starts()).length === 1);
  return k;
}
/**
 * The keeper started by a stand-in agent (a process of its own, as Claude Code or Codex is), so that a test can end the agent.
 * Every process of it stays in the agent's process group, also after the agent is gone: the test counts them there.
 */
const AGENT = `
import { spawn } from "node:child_process";
const [kind, keeper, node, helper] = process.argv.slice(2);
const k = kind === "sh" ? spawn("/bin/sh", [keeper, node, helper], { stdio: ["pipe", "pipe", "ignore"] }) : spawn(node, [keeper], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, PEERLINK_KEEPER_HELPER: helper } });
process.stdout.write(String(k.pid) + "\\n");
setInterval(() => {}, 1000);
`;
interface Agent { pid: number; dir: string; starts: () => Promise<Row[]>; left: () => number[] }
const agents: Agent[] = [];
async function agentWithKeeper(kind: "sh" | "node", marks: string[] = []): Promise<Agent> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-keep-")));
  await fs.writeFile(path.join(dir, "helper.mjs"), HELPER);
  await fs.writeFile(path.join(dir, "agent.mjs"), AGENT);
  for (const m of marks) await fs.writeFile(path.join(dir, m), "");
  const a = spawn(process.execPath, [path.join(dir, "agent.mjs"), kind, kind === "sh" ? KEEPER : NODE_KEEPER, process.execPath, path.join(dir, "helper.mjs")], { stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, PEERLINK_HOME: path.join(dir, "home"), T_DIR: dir }, detached: true });
  const log = async () => (await fs.readFile(path.join(dir, "log"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
  const agent: Agent = {
    pid: a.pid!,
    dir,
    starts: async () => (await log()).filter((x) => x.ev === "start"),
    // (Every process of the agent's group but the agent itself: the keeper's parts and its helper.)
    left: () =>
      execFileSync("ps", ["-eo", "pid=,pgid="], { encoding: "utf8" })
        .split("\n")
        .map((l) => l.trim().split(/\s+/).map(Number))
        .filter(([p, g]) => g === a.pid && p !== a.pid)
        .map(([p]) => p!),
  };
  agents.push(agent);
  await until(async () => (await agent.starts()).length === 1);
  return agent;
}

afterEach(async () => {
  for (const a of agents.splice(0)) {
    try {
      process.kill(-a.pid, "SIGKILL");
    } catch {
      /* all of it ended */
    }
    await fs.rm(a.dir, { recursive: true, force: true });
  }
  for (const k of all.splice(0)) {
    try {
      process.kill(-k.p.pid!, "SIGKILL");
    } catch {
      /* all of it ended */
    }
    await fs.rm(k.dir, { recursive: true, force: true });
  }
});

// (Windows has no sh: there only the Node.js keeper exists.)
describe.each(process.platform === "win32" ? (["node"] as const) : (["sh", "node"] as const))("the keeper in %s", (kind) => {
  it("starts the helper, says who the window and the agent are, and gives it the agent's lines with a number", async () => {
    const k = await keeper(kind);
    const s = (await k.starts())[0]!;
    expect(s).toMatchObject({ window: String(k.p.pid), agent: String(process.pid), ends: "0", args: ["serve"] });
    expect(s.file).toBe(path.join(k.dir, "home", "run", `k-${k.p.pid}.json`));
    k.say("one");
    await until(() => k.out.length === 1);
    expect(JSON.parse(k.out[0]!)).toEqual({ echo: "one", pid: s.pid });
    k.say("two");
    await until(() => k.out.length === 2);
    expect((await k.log()).filter((x) => x.ev === "in").map((x) => [x.n, x.l])).toEqual([[1, "one"], [2, "two"]]);
  });

  it("keeps a copy of each line until a helper removes it: a helper that dies with a line in its hands loses nothing", async () => {
    const k = await keeper(kind, { PEERLINK_KEEPER_YOUNG: "0" });
    const q = path.join(k.dir, "home", "run", `k-${k.p.pid}.q`);
    k.say('{"a":"with \\\\ and  two  spaces and %s"}');
    k.say("-n second");
    await until(() => k.out.length === 2);
    expect(await fs.readFile(path.join(q, "1"), "utf8")).toBe('{"a":"with \\\\ and  two  spaces and %s"}\n');
    expect(await fs.readFile(path.join(q, "2"), "utf8")).toBe("-n second\n");
    // A helper that takes its lines leaves no copy.
    await k.mark("take");
    k.say("third");
    await until(() => k.out.length === 3);
    expect((await fs.readdir(q)).sort()).toEqual(["1", "2"]);
    // No helper lives (it dies at each start): the lines wait, and none is lost.
    await k.mark("exit", "1");
    process.kill(await k.helper(), "SIGKILL");
    await until(async () => (await k.starts()).length >= 3);
    k.say("fourth");
    k.say("fifth");
    await until(async () => (await fs.readdir(q)).length === 4);
    await k.unmark("exit");
    await until(() => k.out.length === 5);
    expect(k.out.slice(3).map((l) => JSON.parse(l).echo)).toEqual(["fourth", "fifth"]);
  }, 60_000);

  it("a helper that is killed is started again; what the agent says next reaches the new one", async () => {
    const k = await keeper(kind);
    const first = await k.helper();
    process.kill(first, "SIGKILL");
    await until(async () => (await k.starts()).length === 2);
    k.say("after");
    await until(() => k.out.length === 1);
    expect(JSON.parse(k.out[0]!).pid).not.toBe(first);
    expect((await k.starts())[1]).toMatchObject({ ends: "1", window: String(k.p.pid) });
    // When the last one ended: the next helper reads it (a hook can be lost in a long gap).
    expect(Number(await fs.readFile(path.join(k.dir, "home", "run", `k-${k.p.pid}.at`), "utf8"))).toBeGreaterThan(Date.now() / 1000 - 10);
  });

  it("half a line never reaches the agent, also when the next helper writes right after it", async () => {
    const k = await keeper(kind);
    k.say("half");
    await until(async () => (await k.starts()).length === 2);
    k.say("nomark");
    k.say("whole");
    await until(() => k.out.length === 1);
    await new Promise((r) => setTimeout(r, 200));
    expect(k.out.map((l) => JSON.parse(l).echo)).toEqual(["whole"]);
    expect(k.raw).toBe("");
  });

  it("the helper ends with 0: the keeper ends, and its files are gone", async () => {
    const k = await keeper(kind);
    k.p.stdin!.end();
    await until(() => k.exit !== null);
    expect(k.exit).toBe(0);
    expect((await k.starts()).length).toBe(1);
    expect(await k.files()).toEqual([]);
  });

  it("the helper ends with 75 (an update): started again at once, and it does not count as a death", async () => {
    const k = await keeper(kind, {}, []);
    await k.mark("exit", "75");
    process.kill(await k.helper(), "SIGKILL");
    await until(async () => (await k.starts()).length >= 4, 5000);
    await k.unmark("exit");
    await until(async () => alive(await k.helper()));
    const s = await k.starts();
    expect(new Set(s.slice(1).map((x) => x.ends))).toEqual(new Set(["1"]));
  });

  it("a helper that lived well and dies is back after 0.05 s, every time", async () => {
    const k = await keeper(kind, { PEERLINK_KEEPER_YOUNG: "0" });
    const t0 = Date.now();
    for (let i = 1; i <= 8; i++) {
      process.kill(await k.helper(), "SIGKILL");
      await until(async () => (await k.starts()).length === i + 1);
    }
    expect(Date.now() - t0).toBeLessThan(4000);
    expect((await k.starts()).at(-1)!.ends).toBe("1");
  });

  it("helpers that die right after their start: 0.05 s, 0.3 s, 1 s, 1 s, and then 30 s", async () => {
    const k = await keeper(kind);
    await k.mark("exit", "1");
    process.kill(await k.helper(), "SIGKILL");
    const t0 = Date.now();
    await until(async () => (await k.starts()).length === 5, 8000);
    expect(Date.now() - t0).toBeGreaterThan(2300);
    await new Promise((r) => setTimeout(r, 2500));
    // The 6th start waits 30 seconds.
    expect((await k.starts()).length).toBe(5);
    expect((await k.starts()).map((x) => x.ends)).toEqual(["0", "1", "2", "3", "4"]);
  }, 20_000);

  it("TERM (the agent ends its server): the keeper ends at once and leaves the helper alone", async () => {
    const k = await keeper(kind, {}, ["stay"]);
    const h = await k.helper();
    k.p.kill("SIGTERM");
    await until(() => k.exit !== null);
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(h)).toBe(true);
    // And nothing starts another helper when this one ends later.
    process.kill(h, "SIGKILL");
    await new Promise((r) => setTimeout(r, 600));
    expect((await k.starts()).length).toBe(1);
  });

  it("the agent is gone and the helper cannot start: the keeper ends, and leaves no file", async () => {
    const k = await keeper(kind, {}, ["stay"]);
    await k.mark("exit", "1");
    k.p.stdin!.end();
    process.kill(await k.helper(), "SIGKILL");
    await until(() => k.exit !== null, 8000);
    expect((await k.starts()).length).toBeLessThanOrEqual(3);
    expect(await k.files()).toEqual([]);
  });

  it("the agent's process is gone (killed, crashed) and its helper dies later: no helper is started again, and nothing of the window is left", async () => {
    // (A helper that does not end at the end of its input: only the keeper's own rule can end the window's processes.)
    const a = await agentWithKeeper(kind, ["stay"]);
    const h = (await a.starts())[0]!.pid;
    process.kill(a.pid, "SIGKILL");
    await new Promise((r) => setTimeout(r, 500));
    process.kill(h, "SIGKILL");
    await until(() => a.left().length === 0, 8000);
    expect((await a.starts()).length).toBe(1);
  }, 15_000);

  it("peerlink's run folder is gone (an uninstall, a test that removed its folder) and the agent goes: the keeper ends; it does not start a helper every 30 seconds for ever", async () => {
    const a = await agentWithKeeper(kind, ["stay"]);
    await fs.writeFile(path.join(a.dir, "exit"), "1");
    await fs.rm(path.join(a.dir, "home", "run"), { recursive: true, force: true });
    process.kill(a.pid, "SIGKILL");
    process.kill((await a.starts())[0]!.pid, "SIGKILL");
    await until(() => a.left().length === 0, 8000);
    expect((await a.starts()).length).toBeLessThanOrEqual(3);
  }, 15_000);

  it("INT and HUP end nothing", async () => {
    const k = await keeper(kind);
    const h = await k.helper();
    for (const s of ["SIGINT", "SIGHUP"] as const) k.p.kill(s);
    await new Promise((r) => setTimeout(r, 400));
    expect(k.exit).toBeNull();
    expect(alive(h)).toBe(true);
    k.say("still");
    await until(() => k.out.length === 1);
  });

  it("a helper that hangs (it does not touch its file) is killed and started again; one that touches it lives", async () => {
    // (Two looks, 2 seconds apart: the shell compares the file's time in whole seconds.)
    const quiet = await keeper(kind, { PEERLINK_KEEPER_TICK: "2" });
    const busy = await keeper(kind, { PEERLINK_KEEPER_TICK: "2" }, ["beat"]);
    await until(async () => (await quiet.starts()).length === 2, 12_000);
    await new Promise((r) => setTimeout(r, 2500));
    expect((await busy.starts()).length).toBe(1);
  }, 20_000);
});

describe.skipIf(process.platform === "win32")("the script itself", () => {
  it("is plain POSIX sh, and the built file is the text in the source", async () => {
    const { KEEPER_SH, keeperSh } = await import("../src/keeper-sh.ts");
    // (The tests' build: its two times can be set by the tests. A published build has fixed times and no switch.)
    expect(await fs.readFile(KEEPER, "utf8")).toBe(keeperSh(true));
    expect(KEEPER_SH).toBe(keeperSh(false));
    expect(KEEPER_SH).not.toMatch(/PEERLINK_KEEPER_(?:TICK|YOUNG)/);
    expect(KEEPER_SH).toMatch(/^tick=45$/m);
    expect(KEEPER_SH).toMatch(/^young=5$/m);
    for (const sh of ["/bin/sh", "/bin/dash", "/bin/bash"].filter((x) => existsSync(x))) {
      const c = spawn(sh, ["-n", KEEPER], { stdio: "ignore" });
      expect(await new Promise((r) => c.on("exit", r)), sh).toBe(0);
    }
    for (const text of [KEEPER_SH, keeperSh(true)]) expect(text).not.toMatch(/\[\[|local |function |<<<|\$\{[a-z]+:[0-9]|==/);
  });
});

// Attacker audit S2: a keeper that gets the process number of a keeper that is gone takes over nothing of that window.
describe.each(["sh", "node"] as const)("a new keeper with the number of one that is gone (%s keeper)", (kind) => {
  it("removes what has its number first and gives its helper its own mark: the old window's lines, note and registry are not taken", async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-keep-")));
    const helper = path.join(dir, "helper.mjs");
    await fs.writeFile(helper, HELPER);
    const home = path.join(dir, "home");
    const run = path.join(home, "run");
    // The shell before `exec` has the number that the keeper then has: the files of "the keeper that was gone" first.
    const stale = [
      `mkdir -p "$H/run/k-$$.q"`,
      `printf '%s\\n' 'message sara: a line of the old window' > "$H/run/k-$$.q/58"`,
      `printf '%s' '{"v":1,"keeper":"old","taken":57,"open":[5],"cwd":"/"}' > "$H/run/k-$$.json"`,
      `printf 'old\\n' > "$H/run/k-$$.id"`,
      `printf '%s' '{"pid":1}' > "$H/run/h-$$.json"`,
    ].join(" && ");
    const exec = kind === "sh" ? `exec /bin/sh "${KEEPER}" "${process.execPath}" "${helper}"` : `exec "${process.execPath}" "${NODE_KEEPER}"`;
    const p = spawn("/bin/sh", ["-c", `${stale} && ${exec}`], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, H: home, PEERLINK_HOME: home, T_DIR: dir, PEERLINK_KEEPER_HELPER: helper },
      detached: true,
    });
    const k = new Keeper(p, dir);
    all.push(k);
    await until(async () => (await k.starts()).length === 1);
    const [s] = (await k.starts()) as Array<Row & { id?: string }>;
    expect(Number(s!.window)).toBe(p.pid);
    expect(s!.id).toMatch(new RegExp(`^${p.pid}-\\d+-[0-9a-f]{16}$`));
    expect((await fs.readFile(path.join(run, `k-${p.pid}.id`), "utf8")).trim()).toBe(s!.id);
    await new Promise((r) => setTimeout(r, 300));
    // The old window's line never reached the new helper; its registry is gone.
    expect((await k.log()).filter((x) => x.ev === "in")).toEqual([]);
    expect(existsSync(path.join(run, `k-${p.pid}.q`, "58"))).toBe(false);
    expect(existsSync(path.join(run, `h-${p.pid}.json`))).toBe(false);
  });
});

describe("the helper's side: a note with another keeper's mark", () => {
  /** Loads the real keep.ts as a helper behind keeper `mark` would, with the files that `files` writes first. */
  async function helperSees(mark: string, files: { json?: string; id?: string }): Promise<{ before: unknown; cwd: string; json: string | null; wrote: boolean }> {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-keep-")));
    const run = path.join(dir, "run");
    await fs.mkdir(path.join(run, "k-4242.q"), { recursive: true });
    if (files.json !== undefined) await fs.writeFile(path.join(run, "k-4242.json"), files.json);
    if (files.id !== undefined) await fs.writeFile(path.join(run, "k-4242.id"), `${files.id}\n`);
    const keep = path.resolve(import.meta.dirname, "../src/keep.ts");
    const script = `const k = await import(${JSON.stringify(keep)}); k.note({ any: 1 }); await new Promise((r) => setTimeout(r, 200)); const fs = await import("node:fs"); const j = fs.existsSync(${JSON.stringify(path.join(run, "k-4242.json"))}) ? fs.readFileSync(${JSON.stringify(path.join(run, "k-4242.json"))}, "utf8") : null; process.stdout.write(JSON.stringify({ before: k.before, cwd: process.cwd(), json: j }));`;
    const out = await new Promise<string>((done) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", script], {
        cwd: dir,
        env: { ...process.env, PEERLINK_HOME: dir, PEERLINK_KEEP_FILE: path.join(run, "k-4242.json"), PEERLINK_WINDOW_PID: "4242", PEERLINK_AGENT_PID: String(process.pid), PEERLINK_KEEPER: "sh", PEERLINK_KEEP_ID: mark },
        stdio: ["ignore", "pipe", "ignore"],
      });
      let o = "";
      c.stdout!.on("data", (d) => (o += d));
      c.on("exit", () => done(o));
    });
    await fs.rm(dir, { recursive: true, force: true });
    const r = JSON.parse(out) as { before: unknown; cwd: string; json: string | null };
    return { ...r, wrote: r.json !== null && r.json.includes('"any":1') };
  }

  it("a note of another keeper (a helper of the old one wrote it late) is removed and not read; the new note carries the mark", async () => {
    const r = await helperSees("4242-1-new", { id: "4242-1-new", json: JSON.stringify({ v: 1, keeper: "4242-0-old", taken: 57, open: [5], cwd: "/", note: { turn: "guarded" } }) });
    expect(r.before).toBeNull();
    expect(r.cwd).not.toBe("/");
    expect(r.wrote).toBe(true);
    expect(JSON.parse(r.json!)).toMatchObject({ keeper: "4242-1-new", taken: 0, open: [] });
  });

  it("a helper whose keeper is gone (the window's mark is another keeper's now) takes nothing over and writes nothing", async () => {
    const r = await helperSees("4242-0-old", { id: "4242-1-new", json: JSON.stringify({ v: 1, keeper: "4242-1-new", taken: 3, open: [], note: null }) });
    expect(r.before).toBeNull();
    expect(r.wrote).toBe(false);
  });
});
