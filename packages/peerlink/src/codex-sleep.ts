// Codex: the sleeping helper as a Node.js process (see codex-sleeper.ts). Two cases:
// - Windows: there is no sh, and no signal that can wake a process. It listens on a named pipe.
// - The conversation of this window has an awake helper, but another window's loop became it (one Codex process can have
//   several windows, and a hook does not say which window's helper is its own). This one gives its calls to that helper.
// It loads nothing more than it needs: one such process runs in every Codex window on Windows.
import { randomBytes } from "node:crypto";
import { promises as fs, realpathSync, unlinkSync } from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { CODEX_TOOLS, callElsewhere, runFile, takeWake } from "./codex-sleeper.ts";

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
  if (buf.length) process.stdin.unshift(buf);
  await fs.writeFile(runFile(`i-${me}`), `${init}\n`, { mode: 0o600 });
  process.argv = [process.execPath, fileURLToPath(new URL("./cli.js", import.meta.url)), "serve"];
  await import(/* @vite-ignore */ new URL("./cli.js", import.meta.url).href);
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
await fs.writeFile(`${z}.new`, `${process.ppid}\n${realpathSync.native(process.cwd())}\n${sock}\n`, { mode: 0o600 });
await fs.rename(`${z}.new`, z);
