// Start the relay in a local workerd for manual and end-to-end tests.
// Usage: node scripts/local-relay.mjs [port]   (stops on SIGINT / SIGTERM / stdin close)
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const relayDir = path.join(root, "packages/relay");
const require = createRequire(path.join(relayDir, "package.json"));
const { unstable_dev } = require("wrangler");

const port = Number(process.argv[2] ?? 8788);
const vars = { OPERATOR_CODE: process.env.OPERATOR_CODE ?? "", LIMITS: process.env.LIMITS ?? "" };
const worker = await unstable_dev(path.join(relayDir, "src/index.ts"), {
  config: path.join(relayDir, "wrangler.jsonc"),
  ip: "127.0.0.1",
  port,
  inspectorPort: 0,
  persist: false,
  logLevel: process.env.RELAY_LOG ?? "warn",
  vars: { ...vars, IP_HASH_KEY: `local-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}` },
  experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
});
console.log(`relay ready http://127.0.0.1:${worker.port}`);
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await worker.stop();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
