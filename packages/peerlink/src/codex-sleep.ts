// Codex: the sleeping helper as a Node.js process (see codex-sleeper.ts). Two cases:
// - Windows: there is no sh, and no signal that can wake a process. It listens on a named pipe.
// - The conversation of this window has an awake helper, but another window's loop became it (one Codex process can have
//   several windows, and a hook does not say which window's helper is its own). This one gives its calls to that helper.
// It loads nothing more than it needs: one such process runs in every Codex window on Windows.
import { agentPpid } from "./parent.ts";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, promises as fs, readFileSync, realpathSync, unlinkSync } from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { processesSoon } from "../../../plugin/hooks/windows.mjs";
import { CODEX_TOOLS, callElsewhere, runFile, takeWake } from "./codex-sleeper.ts";
import { homeFile } from "./fsutil.ts";

const WINDOWS = process.platform === "win32";
const me = process.pid;
const z = runFile(`z-${me}`);
const sock = WINDOWS ? `\\\\.\\pipe\\peerlink-${randomBytes(16).toString("hex")}` : runFile(`z-${me}.sock`);

let init = "";
let buf = Buffer.alloc(0);
const say = (id: unknown, body: Record<string, unknown>): void => void process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`);

function onLine(line: string): void {
  let m: { id?: unknown; method?: unknown; params?: Record<string, unknown> };
  try {
    m = JSON.parse(line) as typeof m;
  } catch {
    return;
  }
  if (m?.id === undefined || typeof m.method !== "string") return;
  if (m.method === "initialize") {
    init = line;
    say(m.id, {
      result: {
        protocolVersion: m.params?.protocolVersion,
        capabilities: { tools: {}, experimental: { "codex/tool-catalog-cache": { cacheable: false } } },
        serverInfo: { name: "peerlink", version: "asleep" },
      },
    });
  } else if (m.method === "tools/list") say(m.id, { result: { tools: CODEX_TOOLS } });
  else if (m.method === "tools/call") {
    void callElsewhere(m.params).then((result) => say(m.id, { result }));
  } else if (m.method === "server/discover") say(m.id, { error: { code: -32601, message: "Method not found" } });
  else say(m.id, { result: {} });
}

function onData(d: Buffer): void {
  buf = Buffer.concat([buf, d]);
  for (let i: number; (i = buf.indexOf(10)) >= 0; ) {
    const line = buf.subarray(0, i).toString("utf8");
    buf = buf.subarray(i + 1);
    onLine(line);
  }
}
const onEnd = (): never => process.exit(0);

const gone = (): void => {
  for (const f of WINDOWS ? [z] : [z, sock])
    try {
      unlinkSync(f);
    } catch {
      /* gone */
    }
};
process.once("exit", gone);
process.once("SIGTERM", onEnd);

const pipe = net.createServer((c) => {
  c.on("error", () => {});
  c.end("ok\n");
  void wake();
});
let waking = false;
/** A typed command woke it: this process becomes the helper. */
async function wake(): Promise<void> {
  if (waking) return;
  waking = true;
  process.stdin.off("data", onData);
  process.stdin.off("end", onEnd);
  process.stdin.pause();
  pipe.close();
  gone();
  // (This process becomes the keeper, keeper.ts: what came after the hello goes back into the input, for the keeper.)
  if (buf.length) process.stdin.unshift(buf);
  await fs.writeFile(runFile(`i-${me}`), `${init}\n`, { mode: 0o600 });
  process.argv = [process.execPath, fileURLToPath(new URL("./cli.js", import.meta.url)), "serve"];
  await import(/* @vite-ignore */ new URL("./cli.js", import.meta.url).href);
}

/**
 * Windows: "codex resume <conversation>", and somebody can reach that conversation, because the person shared it before:
 * awake from the start. (The shell loop does the same. Codex runs no hook before the first prompt.)
 */
async function wakeResumed(): Promise<void> {
  const known = readFileSync(homeFile("endpoints.json"), "utf8");
  // (Listing the processes takes a moment: only for a person who shared something.)
  if (!/"shares":\s*\[\s*"/.test(known)) return;
  const all = await processesSoon();
  const id = /\sresume\s+(?:-\S+\s+)*([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?=\s|$)/i.exec(all.get(agentPpid())?.args ?? "")?.[1];
  if (!id || !known.includes(`"${id}"`)) return;
  // Its helper is awake in another window? A closed terminal ends a helper at once: then its file stays, and Windows gives
  // the number to another program soon.
  const mark = runFile(`t-${id}`);
  if (existsSync(mark) && /peerlink/.test(all.get(Number(readFileSync(mark, "utf8")))?.args ?? "")) return;
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  if (!(await new Promise<boolean>((r) => execFile(process.execPath, [cli, "codex-wake", id, "--only-ask", "--codex"], { windowsHide: true }, (e) => r(!e))))) return;
  // (A typed command was faster.)
  if (waking || !(await fs.rm(z).then(() => true, () => false))) return;
  await fs.writeFile(runFile(`w-${me}`), `${id}\n`, { mode: 0o600 });
  await fs.writeFile(runFile(`t-${id}`), `${me}\n`, { mode: 0o600 });
  await wake();
}

// What the shell loop left (no typed command woke it).
const before = takeWake();
for (const l of before?.lines ?? []) {
  if (/"method":"initialize"/.test(l)) init = l;
  else onLine(l);
}
process.stdin.on("data", onData);
process.stdin.on("end", onEnd);
await new Promise<void>((r) => pipe.listen(sock, r));
await fs.writeFile(`${z}.new`, `${agentPpid()}\n${realpathSync.native(process.cwd())}\n${sock}\n`, { mode: 0o600 });
await fs.rename(`${z}.new`, z);
if (WINDOWS && !before) void wakeResumed().catch(() => {});
