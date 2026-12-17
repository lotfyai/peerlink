// The keeper: the agent starts this small process, and it starts the real helper (cli.js serve) behind the same pipes. Claude
// Code and Codex never start a helper again that ended, and OpenCode and Antigravity only with the next call of a tool. So the
// keeper does it: it repeats the agent's greeting to the new helper, and the agent notices nothing.
//
// It must never fail itself, so it does nothing else: no network, no keys, no file. (Only Node's own modules, and one file.)
// It holds one note of the helper (which conversation and turn it serves) and gives it to the next one, without reading it.
//
// The one promise about calls: a call is given to a helper at most one time. A call that was open when a helper ended gets one
// true answer, "it is not known if this was done", and no later helper ever sees it.
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Keeper and helper say their version. A helper works with every keeper from 1 on. */
export const KEEPER_VERSION = 1;
const ms = (name: string, normal: number): number => (process.env.VITEST ? Number(process.env[name]) || normal : normal);
/** Waits before a new start: the 1st end, the 2nd in a row, ... */
const FAST = ms("PEERLINK_KEEPER_WAIT_MS", 0);
const WAITS = FAST ? Array<number>(5).fill(FAST) : [50, 1000, 5000, 15_000, 60_000];
const WINDOW_MS = 10 * 60_000;
const ASK_MS = ms("PEERLINK_KEEPER_ASK_MS", 20_000);
const HANG_MS = ms("PEERLINK_KEEPER_HANG_MS", 60_000);
/** A call that no helper saw yet waits this long for the next one. */
const HOLD_MS = ms("PEERLINK_KEEPER_HOLD_MS", 10_000);
/** After the agent closed the pipe, the helper finds out if the window is closed (session end) or was only loaded again. */
const END_MS = ms("PEERLINK_KEEPER_END_MS", 35_000);

export const NOT_KNOWN = "peerlink stopped for a moment. It is not known if this was done.";
const AGAIN = "peerlink stops again and again. Run in a terminal: peerlink doctor";

type Id = string | number;
interface Line {
  id?: Id;
  method?: string;
  [k: string]: unknown;
}
const isCall = (m: Line): m is Line & { id: Id } => m.id !== undefined && m.id !== null && typeof m.method === "string";

const helper = process.env.PEERLINK_KEEPER_HELPER ?? fileURLToPath(new URL("./cli.js", import.meta.url));
let child: ChildProcess | null = null;
/** Did this child answer the greeting? Before that, nothing else goes to it. */
let ready = false;
let hello: (Line & { id: Id }) | null = null;
let initialized: string | null = null;
/** The id of the greeting that this keeper repeated: its answer stays here. */
let repeated: Id | null = null;
/** Calls that the present helper got and did not answer. */
const open = new Set<Id>();
/** Lines that no helper saw yet. */
let waiting: Array<{ m: Line; line: string; until: number }> = [];
const ends: number[] = [];
let closed = false;
const past = (globalThis as Record<symbol, unknown>)[Symbol.for("peerlink.keeper.start")] as { hello: string | null; lines: string[]; note: unknown } | undefined;
let note: unknown = past?.note ?? null;
let starts = 0;
let sound = Date.now();
let beat = Date.now();

const toAgent = (line: string): void => void process.stdout.write(`${line}\n`);
const refuse = (id: Id): void => toAgent(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: ends.length >= WAITS.length ? `${NOT_KNOWN} ${AGAIN}` : NOT_KNOWN } }));

function give(m: Line, line: string): void {
  if (isCall(m)) open.add(m.id);
  child!.stdin!.write(`${line}\n`);
}

function start(): void {
  const c = fork(helper, ["serve"], { stdio: ["pipe", "pipe", "inherit", "ipc"], env: { ...process.env, PEERLINK_AGENT_PID: String(process.ppid), PEERLINK_KEEPER: String(KEEPER_VERSION), ...(starts++ || note ? { PEERLINK_AGAIN: JSON.stringify(note) } : {}) }, execArgv: [] });
  child = c;
  ready = hello === null;
  sound = Date.now();
  c.stdin!.on("error", () => {});
  let buf = "";
  c.stdout!.setEncoding("utf8").on("data", (d: string) => {
    buf += d;
    for (let i: number; (i = buf.indexOf("\n")) >= 0; ) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) fromHelper(c, line);
    }
  });
  c.on("message", (m: { t?: string; note?: unknown }) => {
    sound = Date.now();
    if (m?.t === "note") note = m.note;
    // It said its goodbye: the window is closed, and nothing must start again.
    if (m?.t === "bye") process.exit(0);
  });
  c.on("error", () => {});
  c.on("exit", () => c === child && ended());
  if (hello) {
    repeated = hello.id;
    c.stdin!.write(`${JSON.stringify(hello)}\n`);
  }
}

function fromHelper(c: ChildProcess, line: string): void {
  if (c !== child) return;
  sound = Date.now();
  let m: Line;
  try {
    m = JSON.parse(line) as Line;
  } catch {
    return; // (Nothing but JSON lines may reach the agent.)
  }
  if (m.method === undefined && m.id !== undefined) {
    if (!ready && m.id === repeated) {
      repeated = null;
      ready = true;
      if (initialized) c.stdin!.write(`${initialized}\n`);
      // Another version of peerlink can have other tools. (Not every agent asks again: old names keep working.)
      if (initialized) toAgent(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
      const now = waiting;
      waiting = [];
      for (const w of now) give(w.m, w.line);
      return;
    }
    // An answer to something that this keeper refused already: the agent must not hear two.
    if (!open.delete(m.id)) return;
  }
  toAgent(line);
}

function ended(): void {
  child = null;
  ready = false;
  // In one step: the agent hears it, and the call is gone from here. No later helper runs it.
  for (const id of open) refuse(id);
  open.clear();
  if (closed) process.exit(0);
  const now = Date.now();
  while (ends.length && now - ends[0]! > WINDOW_MS) ends.shift();
  ends.push(now);
  setTimeout(() => void (child || closed || start()), WAITS[Math.min(ends.length, WAITS.length) - 1]);
}

let inn = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d: string) => {
  inn += d;
  for (let i: number; (i = inn.indexOf("\n")) >= 0; ) {
    const line = inn.slice(0, i).trim();
    inn = inn.slice(i + 1);
    if (line) fromAgent(line);
  }
});
function fromAgent(line: string): void {
  let m: Line;
  try {
    m = JSON.parse(line) as Line;
  } catch {
    return;
  }
  if (m.method === "initialize" && isCall(m)) {
    hello = m;
    if (child) return give(m, line);
    return; // (The next start greets with it. The agent waits.)
  }
  if (m.method === "notifications/initialized") initialized = line;
  if (child && ready) return give(m, line);
  if (m.method === "notifications/initialized") return;
  waiting.push({ m, line, until: Date.now() + HOLD_MS });
}

function pipeClosed(): void {
  if (closed) return;
  closed = true;
  if (!child) process.exit(0);
  child.send?.({ t: "pipe-closed" });
  setTimeout(() => {
    child?.kill("SIGKILL");
    process.exit(0);
  }, END_MS);
}
process.stdin.on("end", pipeClosed);
process.stdin.on("close", pipeClosed);
process.stdout.on("error", pipeClosed);
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(s, pipeClosed);
// Whatever happens here, the helper must not stay alone.
process.on("exit", () => child?.kill());

setInterval(() => {
  const now = Date.now();
  // The computer slept: the helper had no time to answer.
  if (now - beat > 3 * 1000 + 2000) sound = now;
  beat = now;
  for (const w of waiting.filter((x) => x.until < now)) if (isCall(w.m)) refuse(w.m.id);
  waiting = waiting.filter((x) => x.until >= now);
  if (!child) return;
  if (now - sound > HANG_MS) return void child.kill("SIGKILL");
  if (now - sound > ASK_MS && child.connected) child.send({ t: "ping" });
}, Math.min(1000, ASK_MS));

// Peerlink slept in this window and wakes now: the agent has its answer to the hello already.
if (past?.hello) {
  hello = JSON.parse(past.hello) as Line & { id: Id };
  initialized = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
}
start();
for (const l of past?.lines ?? []) fromAgent(l);
process.stdin.resume();
