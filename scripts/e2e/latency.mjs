// Latency and usage: send N messages between two real helpers through a local relay.
// Prints p50/p95 latency (send_message call -> channel notification at the
// recipient) and the relay's own counters per message from /stats.
// Usage: node scripts/e2e/latency.mjs [count]
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLI, startPeer } from "./client.mjs";

const N = Number(process.argv[2] ?? 50);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(path.join(root, "packages/relay/package.json"));
const { unstable_dev } = require("wrangler");
const tmp = mkdtempSync(path.join(os.tmpdir(), "pl-lat-"));
const env = { ...process.env, PEERLINK_KEYSTORE: "file", PEERLINK_PASSPHRASE: "latency test pass", PEERLINK_TEST_FAST_KDF: "1", PEERLINK_BUDGET_HOUR: "100000", PEERLINK_BUDGET_DAY: "100000" };
process.env.PEERLINK_KEYSTORE = env.PEERLINK_KEYSTORE;
process.env.PEERLINK_PASSPHRASE = env.PEERLINK_PASSPHRASE;
process.env.PEERLINK_TEST_FAST_KDF = "1";
const homeA = path.join(tmp, "a");
const homeB = path.join(tmp, "b");

// Alice's code is the operator code, so she can read /stats.
execFileSync(process.execPath, [CLI, "init", "--name", "Alice"], { env: { ...env, PEERLINK_HOME: homeA } });
const aliceCode = JSON.parse(readFileSync(path.join(homeA, "identity.json"), "utf8")).code;
const worker = await unstable_dev(path.join(root, "packages/relay/src/index.ts"), {
  config: path.join(root, "packages/relay/wrangler.jsonc"),
  ip: "127.0.0.1",
  port: 0,
  inspectorPort: 0,
  persist: false,
  logLevel: "error",
  vars: { IP_HASH_KEY: `local-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`, OPERATOR_CODE: aliceCode, LIMITS: JSON.stringify({ newCodesPerIpDay: 100, powBits: 12, peerPerMinute: 1000, peerPerDayPair: 10000 }) },
  experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
});
const relay = `http://127.0.0.1:${worker.port}`;
const run = promisify(execFile);
// Never block this process while the local relay runs: Wrangler's dev proxy lives here too.
await fetch(`${relay}/`);
const peers = [];
try {
  await run(process.execPath, [CLI, "init", "--relay", relay], { env: { ...env, PEERLINK_HOME: homeA } });
  await run(process.execPath, [CLI, "init", "--relay", relay, "--name", "Bob"], { env: { ...env, PEERLINK_HOME: homeB } });
  const a = await startPeer(homeA, "alice", env);
  const b = await startPeer(homeB, "bob", env);
  peers.push(a, b);
  if (process.env.DEBUG_LAT) {
    console.log("A:", JSON.stringify((await a.call("my_code")).data), "\nB:", JSON.stringify((await b.call("my_code")).data));
    console.log("A stderr:", a.stderr, "\nB stderr:", b.stderr);
  }
  const inv = await a.call("create_invite", { name: "Bob" });
  await b.call("accept_invite", { link: inv.data.link });
  await a.waitEvent((e) => e.meta.event === "invite_accepted");

  const lat = [];
  for (let i = 0; i < N; i++) {
    const t0 = performance.now();
    const r = await a.call("send_message", { contact_or_code: "Bob", text: `latency ${i}` });
    if (r.data.status !== "delivered") throw new Error(r.text);
    await b.waitEvent((e) => e.content === `latency ${i}`, 10000);
    lat.push(performance.now() - t0);
  }
  lat.sort((x, y) => x - y);
  const pct = (p) => lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))];
  console.log(`latency over ${N} messages: p50 ${pct(50).toFixed(1)} ms, p95 ${pct(95).toFixed(1)} ms, max ${lat[lat.length - 1].toFixed(1)} ms`);

  // Usage: Mailboxes flush 5 s after activity; the Worker isolate every 100 requests or a minute.
  console.log("waiting 62 s for the usage counters to flush ...");
  await new Promise((r) => setTimeout(r, 62_000));
  await fetch(`${relay}/`); // the Worker isolate flushes on its next request
  await new Promise((r) => setTimeout(r, 1500));
  const stats = JSON.parse((await run(process.execPath, [CLI, "stats"], { env: { ...env, PEERLINK_HOME: homeA } })).stdout);
  const c = stats.counters;
  console.log("relay counters:", JSON.stringify(c));
  const per = (k) => ((c[k] ?? 0) / N).toFixed(2);
  console.log(`per message (all setup included): worker requests ${per("worker_requests")}, DO requests ${per("do_requests")}, WebSocket messages ${per("ws_messages")}, rows written ${per("rows_written")}`);
} finally {
  for (const p of peers) await p.close();
  await worker.stop();
  rmSync(tmp, { recursive: true, force: true });
}
