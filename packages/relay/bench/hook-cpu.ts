// CPU cost of the relay's hook path (signature check, parse, summary, seal),
// measured in Node with the same code the Worker runs. Run:
//   node --experimental-strip-types bench/hook-cpu.ts
import { createHmac, randomBytes } from "node:crypto";
import { _setX25519Backend, utf8 } from "@peerlink/protocol";
import { sealBox } from "@peerlink/protocol";
import { deliveryId, eventType, summarizePayload, tryParseJson, verifyHookSignature } from "../src/hooks.ts";

const secret = ["bench", "secret", "0123456789", "abcdef"].join("-"); // fake; split so secret scanners skip it
const commits = Array.from({ length: 20 }, (_, i) => ({ id: randomBytes(20).toString("hex"), message: `commit ${i}\n\n${"x".repeat(400)}`, author: { name: "dev" } }));
const payload = JSON.stringify({ ref: "refs/heads/main", repository: { full_name: "acme/shop", html_url: "https://github.com/acme/shop" }, sender: { login: "dev" }, compare: "https://github.com/acme/shop/compare/a...b", commits, padding: "y".repeat(12000) });
const body = utf8(payload);
const headers = { "x-github-event": "push", "x-github-delivery": "d", "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}` };
const recipient = randomBytes(32);

async function once(): Promise<void> {
  const bad = await verifyHookSignature({ kind: "github", secret, header: null }, headers, body, Date.now());
  if (bad) throw new Error(bad);
  const parsed = tryParseJson(body);
  const ev = eventType(headers, parsed);
  await deliveryId(headers, parsed, body);
  const { summary } = summarizePayload(ev, parsed, body, 8192, { allowText: true, extraFields: [] });
  await sealBox(utf8(JSON.stringify({ t: "hook", summary })), recipient);
}

for (const backend of ["webcrypto", "noble"] as const) {
  _setX25519Backend(backend);
  for (let i = 0; i < 50; i++) await once(); // warm up
  const n = 500;
  const t0 = process.cpuUsage();
  const w0 = performance.now();
  for (let i = 0; i < n; i++) await once();
  const cpu = process.cpuUsage(t0);
  const wall = performance.now() - w0;
  console.log(`${backend.padEnd(9)} payload ${(body.length / 1024).toFixed(1)} KB: ${((cpu.user + cpu.system) / 1000 / n).toFixed(3)} ms CPU per event, ${(wall / n).toFixed(3)} ms wall`);
}
