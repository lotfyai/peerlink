// The keeper in Node.js: the same as keeper-sh.ts, for Windows, and for a start that does not go through setup's files
// ("npx peerlink-cli serve", an older setup). Read keeper-sh.ts first: this file must do exactly that, and nothing else.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KEEPER_LOOP_S, KEEPER_WAITS_S, KEEPER_YOUNG_S, START_AGAIN } from "./keeper-sh.ts";
import { TEST_BUILD } from "./test-build.ts";

// (PEERLINK_KEEPER_HELPER, PEERLINK_KEEPER_YOUNG and PEERLINK_KEEPER_TICK: switches of the tests, only in their build.)
const cli = (TEST_BUILD ? process.env.PEERLINK_KEEPER_HELPER : undefined) ?? fileURLToPath(new URL("./cli.js", import.meta.url));
const run = path.join(process.env.PEERLINK_HOME || path.join(os.homedir(), ".peerlink"), "run");
const k = path.join(run, `k-${process.pid}`);
// (Whatever has this keeper's number is of a keeper that is gone: removed first. Then its own mark: see keeper-sh.ts.)
for (const f of [`${k}.q`, `${k}.json`, `${k}.at`, `${k}.ref`, `${k}.eof`, `${k}.f`, `${k}.id`, path.join(run, `h-${process.pid}.json`)]) rmSync(f, { force: true, recursive: true });
mkdirSync(`${k}.q`, { recursive: true, mode: 0o700 });
const kid = `${process.pid}-${Math.floor(Date.now() / 1000)}-${randomBytes(8).toString("hex")}`;
writeFileSync(`${k}.id`, `${kid}\n`, { mode: 0o600 });

let child: ChildProcess | null = null;
let n = 0;
const YOUNG_MS = 1000 * Number((TEST_BUILD ? process.env.PEERLINK_KEEPER_YOUNG : undefined) ?? KEEPER_YOUNG_S);
let over = false;
let closed = false;
/** Numbered lines that no helper could take yet (none lives at this moment). Their copies are in the files. */
let waiting: string[] = [];

/** The agent that started this keeper: when its process is gone, no helper is started again. */
const agentPid = Number(process.env.PEERLINK_KEEPER_AGENT_PID ?? process.ppid);
const agentAlive = (): boolean => {
  try {
    process.kill(agentPid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

function start(): void {
  if (over) return;
  // The agent is gone and the helper cannot start: nobody is left to keep it for.
  if (closed && n >= 2) return end();
  // (The agent's process is gone, or peerlink's run folder is: no helper is started again.)
  if (!agentAlive() || statSync(run, { throwIfNoEntry: false }) === undefined) return end();
  const born = Date.now();
  const c = spawn(process.execPath, [cli, "serve", ...process.argv.slice(3)], {
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
    env: { ...process.env, PEERLINK_WINDOW_PID: String(process.pid), PEERLINK_AGENT_PID: process.env.PEERLINK_KEEPER_AGENT_PID ?? String(process.ppid), PEERLINK_KEEP_FILE: `${k}.json`, PEERLINK_KEEPER: "node", PEERLINK_KEEP_ENDS: String(n), PEERLINK_KEEP_ID: kid },
  });
  child = c;
  c.stdin!.on("error", () => {});
  for (const l of waiting.splice(0)) c.stdin!.write(l);
  if (closed) c.stdin!.end();
  // Complete lines only (see keeper-sh.ts): each ends with a tab.
  let buf = "";
  c.stdout!.setEncoding("utf8").on("data", (d: string) => {
    buf += d;
    for (let i: number; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) if (buf[i - 1] === "\t") process.stdout.write(`${buf.slice(0, i - 1)}\n`);
  });
  c.on("error", () => {});
  c.on("exit", (code) => {
    if (c !== child) return;
    child = null;
    if (code === 0) return end();
    try {
      writeFileSync(`${k}.at`, `${Math.floor(Date.now() / 1000)}\n`, { mode: 0o600 });
    } catch {
      /* the helper then knows nothing about the gap */
    }
    if (code === START_AGAIN) return start();
    if (Date.now() - born >= YOUNG_MS) n = 0;
    n += 1;
    setTimeout(start, 1000 * (KEEPER_WAITS_S[n - 1] ?? KEEPER_LOOP_S));
  });
}

function end(): void {
  over = true;
  for (const f of [`${k}.json`, `${k}.at`, `${k}.ref`, `${k}.eof`, `${k}.f`, `${k}.id`, `${k}.q`]) rmSync(f, { force: true, recursive: true });
  process.exit(0);
}

// The agent's lines: a number and a copy for each, then to the helper.
let line = 0;
let rest = Buffer.alloc(0);
process.stdin.on("data", (d: Buffer) => {
  rest = Buffer.concat([rest, d]);
  for (let i: number; (i = rest.indexOf(10)) >= 0; rest = rest.subarray(i + 1)) {
    const l = rest.subarray(0, i);
    line += 1;
    try {
      writeFileSync(path.join(`${k}.q`, String(line)), Buffer.concat([l, Buffer.from("\n")]), { mode: 0o600 });
    } catch {
      /* a full disk: this line has no copy */
    }
    const numbered = Buffer.concat([Buffer.from(`${line}\t`), l, Buffer.from("\n")]);
    if (child?.stdin?.writable) child.stdin.write(numbered);
    else waiting.push(numbered.toString("utf8"));
  }
});
process.stdin.on("end", () => {
  closed = true;
  child?.stdin?.end();
});
// (A sleeping server that became this keeper paused its input: codex-sleep.ts, antigravity-sleep.ts.)
process.stdin.resume();

// A helper that hangs: it touches its file every 20 seconds.
const TICK_MS = 1000 * ((TEST_BUILD && Number(process.env.PEERLINK_KEEPER_TICK)) || 45);
let stale = 0;
let seen = Date.now();
setInterval(() => {
  if (!child) return;
  const at = statSync(`${k}.json`, { throwIfNoEntry: false })?.mtimeMs;
  stale = at !== undefined && at <= seen ? stale + 1 : 0;
  seen = Date.now();
  if (stale >= 2) child.kill("SIGKILL");
}, TICK_MS);

// TERM: the agent ends its server. The helper finds out alone what it means, and outlives this process.
process.on("SIGTERM", () => {
  over = true;
  child?.unref();
  process.exit(0);
});
for (const s of ["SIGINT", "SIGHUP"] as const) process.on(s, () => {});
process.stdout.on("error", () => {});

start();
