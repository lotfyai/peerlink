// Preload for the helper process: append one line per outgoing fetch() to $PEERLINK_FETCH_LOG.
import { appendFileSync } from "node:fs";
const log = process.env.PEERLINK_FETCH_LOG;
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  if (log) appendFileSync(log, `${Date.now()} ${init?.method ?? "GET"} ${typeof input === "string" ? input : input.url}\n`);
  return real(input, init);
};
