// The helper's side of the keeper (keeper-sh.ts): everything that makes a restart invisible for the agent.
//
// The keeper gives each line of the agent a number, and keeps a copy in a file until a helper took the line. The helper writes
// down, in one small file of the window (run/k-<window>.json):
//   - the number of the last line that it took, BEFORE it works on the line (then it removes the keeper's copy);
//   - each call of the agent that it took and did not answer yet;
//   - the agent's greeting ("initialize"), and if it was answered;
//   - a note of the session: which conversation and which turn it serves (session-app.ts, noteForNext).
// The next helper of the window reads the file. It hears the greeting again without the agent, answers each open call with
// one true sentence, "it is not known if this was done", works on the lines that no helper took, and goes on. So no line is
// lost, a call is never worked on by two helpers, and the agent never waits for an answer that cannot come.
import { readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough, type Readable } from "node:stream";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { keepEnds, keepFile, keepId, keeperOwns } from "./parent.ts";

export const NOT_KNOWN = "peerlink stopped for a moment. It is not known if this was done.";
/**
 * The longest line of the agent that the helper reads. The MCP library drops a longer one with no answer at all (its own
 * default is 10 MiB), so a text over the 10 MB of a message would get no refusal: with this, peerlink says the size.
 */
export const LINE_MAX = 64 * 1024 * 1024;
const AGAIN = "peerlink stops again and again. Run in a terminal: peerlink doctor";

type Id = string | number;
export interface Kept {
  v: 1;
  /** The agent's "initialize" line. */
  hello: string | null;
  /** The agent has its answer (from a helper, or from the sleeping server of Codex or Antigravity). */
  helloAnswered: boolean;
  /** The agent said "initialized". */
  initialized: boolean;
  /** Calls that a helper took and did not answer. */
  open: Id[];
  /** The number of the last line of the agent that a helper took. */
  taken: number;
  /** The helper that wrote this. */
  pid: number;
  /** The mark of the keeper whose window this is (keeper-sh.ts): a note with another mark is never taken over. */
  keeper?: string;
  /** The folder that the helper works in (Antigravity's sleeping server goes to the project's folder when it wakes). */
  cwd?: string;
  note: unknown;
}

const file = keepFile();
/** The keeper's copies of the agent's lines: one file for each, named by its number. */
const copies = file ? file.replace(/\.json$/, ".q") : null;
const fresh = (): Kept => ({ v: 1, hello: null, helloAnswered: false, initialized: false, open: [], taken: 0, pid: process.pid, ...(keepId() ? { keeper: keepId()! } : {}), note: null });
function load(): Kept | null {
  if (!file) return null;
  try {
    // Not this keeper's window any more (a new keeper has its number): nothing of it is taken.
    if (!keeperOwns()) return null;
    const k = JSON.parse(readFileSync(file, "utf8")) as Kept;
    // A note that a helper of another keeper wrote (one that was gone, with the same number): it goes, and is not read.
    if (keepId() && k?.keeper !== keepId()) {
      rmSync(file, { force: true });
      return null;
    }
    return k?.v === 1 ? { ...fresh(), ...k, open: Array.isArray(k.open) ? k.open : [], taken: Number(k.taken) || 0 } : null;
  } catch {
    return null;
  }
}

/** What the helper before this one left. null: this is the first helper of the window (or there is no keeper). */
export const before: Kept | null = load();
// The same folder as the helper before: the session is the folder's. (Before anything asks where this process is.)
if (before?.cwd)
  try {
    process.chdir(before.cwd);
  } catch {
    /* the folder is gone: the keeper's own folder */
  }
/** Time without any helper in this window before this start (the keeper writes when the last one ended). */
export const gapMs: number = ((): number => {
  if (!file || !before) return 0;
  try {
    return Math.max(0, Date.now() - Number(readFileSync(file.replace(/\.json$/, ".at"), "utf8").trim()) * 1000);
  } catch {
    return 0;
  }
})();

// (The calls that the dead helper had stay in the file until this one answered them: it can die before that.)
const now: Kept = before ? { ...before, open: [...before.open], pid: process.pid } : fresh();
let dirty = false;
function save(): void {
  if (!file) return;
  dirty = false;
  // (The keeper of this window is gone, and a new one has its number: its files are not this helper's to write.)
  if (!keeperOwns()) return;
  try {
    now.cwd = process.cwd();
    writeFileSync(`${file}.${process.pid}`, JSON.stringify(now), { mode: 0o600 });
    renameSync(`${file}.${process.pid}`, file);
  } catch {
    /* a full disk: the next helper then knows less, and says "not known" for nothing */
  }
}
/** Not urgent (the note changed): written in a moment. */
function saveSoon(): void {
  if (dirty || !file) return;
  dirty = true;
  setTimeout(save, 50).unref();
}

/** The sleeping server of Codex or Antigravity took the greeting and answered it (first start in such a window). */
export function slept(hello: string | null): void {
  if (!file || before || !hello) return;
  Object.assign(now, { hello, helloAnswered: true, initialized: true });
  save();
}

/** The same, written at once: a line that the person typed must not wait 50 ms (session-app.ts keptNoted). */
export function noteNow(n: unknown): void {
  if (!file) return;
  now.note = n;
  save();
}

/** The session's note for the next helper. */
export function note(n: unknown): void {
  if (!file) return;
  if (JSON.stringify(now.note ?? null) === JSON.stringify(n ?? null)) return;
  now.note = n;
  saveSoon();
}

const isCall = (m: { id?: unknown; method?: unknown }): m is { id: Id; method: string } => (typeof m.id === "string" || typeof m.id === "number") && typeof m.method === "string";
const clean = file ? new PassThrough() : null;

/** What the agent says, for the server: its own pipe, or behind a keeper the lines that this helper took. */
export const input = (): Readable => clean ?? process.stdin;

/** These lines are this helper's from now on: written down first, then the keeper's copies go, then the server works. */
function take(lines: { n: number; text: string }[]): void {
  const mine = lines.filter((l) => l.n > now.taken);
  if (!mine.length) return;
  for (const { n, text } of mine) {
    now.taken = n;
    try {
      const m = JSON.parse(text) as { id?: unknown; method?: unknown };
      if (m.method === "initialize") [now.hello, now.helloAnswered] = [text, false];
      else if (m.method === "notifications/initialized") now.initialized = true;
      if (isCall(m) && !now.open.includes(m.id)) now.open.push(m.id);
    } catch {
      /* not a message: the server says so */
    }
  }
  save();
  for (const { n } of mine) rmSync(path.join(copies!, String(n)), { force: true });
  clean!.write(mine.map((l) => `${l.text}\n`).join(""));
}

/**
 * Before the server starts (call this before transport.start). The output gets its end mark for the keeper, which drops half
 * lines. The input waits until afterStart.
 */
export function watch(): void {
  if (!file) return;
  // The helper before this one can have died in the middle of a line: the keeper drops what has no end mark.
  process.stdout.write("\n");
  save();
  sweep();
  const out = process.stdout.write.bind(process.stdout) as (c: unknown, ...a: unknown[]) => boolean;
  process.stdout.write = ((c: unknown, ...a: unknown[]) => out(typeof c === "string" ? c.replace(/\n/g, "\t\n") : c, ...a)) as typeof process.stdout.write;
  process.stdin.pause();
  // (The keeper's side of the output is gone: the agent closed it. Not a crash: the end of the input says what it was.)
  process.stdout.on("error", () => {});
  setInterval(() => {
    try {
      const t = new Date();
      utimesSync(file, t, t);
    } catch {
      save();
    }
  }, 20_000).unref();
  // (A clean end: the keeper removes the file. Here too, for a keeper that is gone.)
  process.once("exit", (code) => {
    if (code === 0) rmSync(file, { force: true });
  });
}

/** Wrap the transport's send: an answer closes its call. */
export function answers(t: Transport): void {
  if (!file) return;
  const send = t.send.bind(t);
  t.send = async (m: JSONRPCMessage, ...more: unknown[]): Promise<void> => {
    const id = "id" in m && !("method" in m) ? (m.id as Id) : undefined;
    const sent = (send as (m: JSONRPCMessage, ...a: unknown[]) => Promise<void>)(m, ...more);
    if (id === undefined) return sent;
    // The answer is in the pipe at this point, when the pipe had room (Node.js writes to a pipe at once). Written down in the
    // same step: a helper that dies in the next moment must not leave this call as "open" (a second answer for the agent).
    // With a full pipe the answer is still in this process: then the call stays open until it is out.
    if (process.stdout.writableLength > 0) await sent;
    const i = now.open.indexOf(id);
    if (i >= 0) now.open.splice(i, 1);
    if (now.hello && id === (JSON.parse(now.hello) as { id?: Id }).id) now.helloAnswered = true;
    save();
    await sent;
  };
}

/**
 * After the server started. Behind a helper that died: each call that the dead helper had gets one true answer, and no helper
 * ever works on it again; the agent hears that the tools can be others (another version). Then the agent's lines come: first
 * the ones that the keeper has a copy of and no helper took, then the pipe.
 */
export async function afterStart(t: Transport): Promise<void> {
  if (!file) return;
  if (before) {
    const hello = before.hello ? (JSON.parse(before.hello) as { id?: Id }).id : undefined;
    const message = keepEnds() >= 5 ? `${NOT_KNOWN} ${AGAIN}` : NOT_KNOWN;
    // (The greeting is no such call: this helper hears it again and answers it.)
    for (const id of before.open) if (id !== hello) await t.send({ jsonrpc: "2.0", id, error: { code: -32000, message } } as JSONRPCMessage);
    if (before.initialized) await t.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" } as JSONRPCMessage);
  }
  const left: { n: number; text: string }[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(copies!);
  } catch {
    /* no folder: no copies */
  }
  for (const n of names.filter((f) => /^\d+$/.test(f)).map(Number).sort((a, b) => a - b)) {
    // (A helper took this line and died before it removed the copy.)
    if (n <= now.taken) rmSync(path.join(copies!, String(n)), { force: true });
    else
      try {
        left.push({ n, text: readFileSync(path.join(copies!, String(n)), "utf8").replace(/\n$/, "") });
      } catch {
        /* gone */
      }
  }
  take(left);
  // The pipe from the keeper: "<number><tab><line>". A piece without a number is the rest of a line that the dead helper
  // had half of: its copy was among the files above.
  let rest: Buffer = Buffer.alloc(0);
  process.stdin.on("data", (d: Buffer) => {
    rest = rest.length ? Buffer.concat([rest, d]) : d;
    const got: { n: number; text: string }[] = [];
    for (let i: number; (i = rest.indexOf(10)) >= 0; rest = rest.subarray(i + 1)) {
      const m = /^(\d+)\t([\s\S]*)$/.exec(rest.subarray(0, i).toString("utf8"));
      if (m) got.push({ n: Number(m[1]), text: m[2]!.replace(/\r$/, "") });
    }
    take(got);
  });
  process.stdin.on("end", () => clean!.end());
  process.stdin.on("error", () => clean!.end());
  process.stdin.resume();
}

/**
 * Files of keepers that are gone without their own cleaning (the agent killed all of them at once): removed by the next
 * helper that starts on this computer.
 */
export function sweep(): void {
  if (!file) return;
  const run = path.dirname(file);
  let names: string[] = [];
  try {
    names = readdirSync(run);
  } catch {
    return;
  }
  for (const f of names) {
    const m = /^k-(\d+)\.(?:json|at|ref|eof|f|q)$/.exec(f);
    if (!m || `k-${m[1]}.json` === path.basename(file)) continue;
    try {
      process.kill(Number(m[1]), 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") rmSync(path.join(run, f), { force: true, recursive: true });
    }
  }
}

/** The greeting that this helper must hear again, and if its answer must stay here. */
export const replay = (): { hello: string; swallow: boolean; initialized: boolean } | null => (before?.hello ? { hello: before.hello, swallow: before.helloAnswered, initialized: before.initialized } : null);
