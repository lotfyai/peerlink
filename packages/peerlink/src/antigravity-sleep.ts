// Antigravity CLI on Windows: peerlink's server in an agy window, asleep until the person types a peerlink command there.
// (macOS and Linux: a shell loop does the same with about 2 MB, antigravity-plugin.ts sleepSh.)
//
// Asleep it only answers agy's questions about the tools. It reads no key, opens no connection and shares nothing, so
// nobody can reach the window. Only peerlink's hook wakes it (antigravity-hook.ts): for a typed peerlink command, or for the
// first prompt in a conversation that the person shared before and opened again.
// Then this process becomes the helper: it loads cli.js, which goes on with the same pipe to agy.
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGY_SLEPT, agyAbove, callFile, sleepFile } from "./antigravity.ts";
import { privateSockDir } from "./bridge.ts";
import { ASLEEP, CODEX_TOOLS } from "./codex-sleeper.ts";
import { homeFile } from "./fsutil.ts";

const WINDOWS = process.platform === "win32";
const agy = agyAbove();
const mark = sleepFile(process.pid);
const sock = WINDOWS ? `\\\\.\\pipe\\peerlink-${randomBytes(16).toString("hex")}` : privateSock();

/** A socket path that no other user can open. (A long one does not work: then in a private folder of the temp folder.) */
function privateSock(): string | null {
  const name = `agysleep-${process.pid}.sock`;
  try {
    mkdirSync(homeFile("run"), { recursive: true, mode: 0o700 });
    const near = path.join(homeFile("run"), name);
    if (Buffer.byteLength(near) < 100) return near;
    const dir = privateSockDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    return st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o077) === 0 ? path.join(dir, name) : null;
  } catch {
    return null;
  }
}

// A Claude Code session that started the terminal of this agy: its names are not this window's.
for (const k of Object.keys(process.env)) if (/^CLAUDE/.test(k)) delete process.env[k];

let hello = "";
let buf = Buffer.alloc(0);
let waking = false;
const write = (o: unknown): void => void process.stdout.write(`${JSON.stringify(o)}\n`);
const answer = (id: unknown, result: unknown): void => write({ jsonrpc: "2.0", id, result });

function onLine(line: string): void {
  let m: { id?: unknown; method?: unknown; params?: Record<string, unknown> };
  try {
    m = JSON.parse(line) as typeof m;
  } catch {
    return;
  }
  if (m?.id === undefined || typeof m.method !== "string") return;
  if (m.method === "initialize") {
    hello = line;
    answer(m.id, { protocolVersion: m.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "peerlink", version: "asleep" } });
  } else if (m.method === "tools/list") answer(m.id, { tools: CODEX_TOOLS });
  else if (m.method === "tools/call") answer(m.id, { isError: true, content: [{ type: "text", text: ASLEEP }] });
  else if (m.method === "ping") answer(m.id, {});
  else write({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
}

function onData(d: Buffer): void {
  buf = Buffer.concat([buf, d]);
  for (let i: number; !waking && (i = buf.indexOf(10)) >= 0; ) {
    const line = buf.subarray(0, i).toString("utf8");
    buf = buf.subarray(i + 1);
    onLine(line);
  }
}
const onEnd = (): never => process.exit(0);

function gone(): void {
  for (const f of [mark, ...(WINDOWS || !sock ? [] : [sock])])
    try {
      unlinkSync(f);
    } catch {
      /* gone */
    }
}

const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** This process becomes the helper of the window. */
async function wake(m: { cwd?: unknown; conversation?: unknown; data_dir?: unknown; again?: unknown }): Promise<void> {
  if (waking || !agy || !hello) return;
  const cwd = text(m.cwd);
  try {
    if (!cwd || !path.isAbsolute(cwd) || !statSync(cwd).isDirectory()) return;
    process.chdir(cwd);
  } catch {
    return;
  }
  waking = true;
  process.stdin.off("data", onData);
  process.stdin.off("end", onEnd);
  process.stdin.pause();
  server.close();
  gone();
  // This process becomes the keeper (keeper.ts), and the helper is its child: it gets what agy said through the same files
  // as from the shell loop. (What came after it goes back into the input, for the keeper.)
  if (buf.length) process.stdin.unshift(buf);
  writeFileSync(path.join(homeFile("run"), `i-${process.pid}`), `${hello}\n`, { mode: 0o600 });
  writeFileSync(callFile(process.pid), JSON.stringify({ cwd, conversation: text(m.conversation), data_dir: text(m.data_dir), again: m.again === true }), { mode: 0o600 });
  process.env[AGY_SLEPT] = "1";
  process.env.PEERLINK_KEEPER_AGENT_PID = String(agy.pid);
  process.env.PEERLINK_AGENT = "antigravity";
  const cli = new URL("./cli.js", import.meta.url);
  process.argv = [process.execPath, fileURLToPath(cli), "serve"];
  await import(/* @vite-ignore */ cli.href);
}

// One line {cwd, conversation, data_dir} from the hook of a typed command; "ok" when this process wakes.
const server = net.createServer((c) => {
  let got = "";
  c.setEncoding("utf8");
  c.on("error", () => {});
  c.on("data", (d: string) => {
    got += d;
    const i = got.indexOf("\n");
    if (i < 0) return;
    try {
      const m = JSON.parse(got.slice(0, i)) as Record<string, unknown>;
      void wake(m);
    } catch {
      /* not a line of the hook */
    }
    c.end(waking ? "ok\n" : "no\n");
  });
});

process.stdin.on("data", onData);
process.stdin.on("end", onEnd);
process.once("exit", gone);
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(s, () => !waking && process.exit(0));

if (agy && sock) {
  const mask = WINDOWS ? null : process.umask(0o077);
  server.listen(sock, () => {
    if (mask !== null) process.umask(mask);
    if (waking) return;
    // (On a new computer nothing made this folder yet.)
    mkdirSync(homeFile("run"), { recursive: true, mode: 0o700 });
    writeFileSync(`${mark}.new`, JSON.stringify({ pid: process.pid, agy: agy.pid, sock, app: path.dirname(path.dirname(fileURLToPath(import.meta.url))) }), { mode: 0o600 });
    renameSync(`${mark}.new`, mark);
  });
  server.on("error", () => {});
  server.unref();
}
