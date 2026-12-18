// dist/service.js: the background service of peerlink (WAKE). The computer's own service manager starts it at log on
// (service-install.ts), only on a computer where a session has a strong row. It is small on purpose: no MCP server, no
// command line, only the connection, the keys and the start of an agent (service-core.ts, wake.ts).
import { readFileSync } from "node:fs";
import { randomInstanceId } from "@peerlink/protocol";
import { fullHomePath } from "./fsutil.ts";
import { loadIdentity } from "./identity.ts";
import { RelayConnection, RelayHttp } from "./relay-client.ts";
import { WakeService } from "./service-core.ts";
import { loadContacts } from "./store.ts";
import { startRun } from "./wake.ts";
import { loadWake, serviceInfo } from "./wake-store.ts";

/** This version: the package.json next to dist/ (setup copies the whole package). */
function version(): string {
  try {
    return String((JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown }).version ?? "?");
  } catch {
    return "?";
  }
}

async function main(): Promise<void> {
  fullHomePath();
  // One for the whole computer. And nothing to do: no account, or the person turned the background work off.
  if (serviceInfo()) return;
  if ((await loadWake()).off) return;
  const identity = await loadIdentity().catch(() => null);
  if (!identity?.relay) return;
  const quiet = process.env.PEERLINK_SERVICE_LOG !== "1";
  const svc = new WakeService({
    identity,
    contacts: loadContacts,
    connect: (wakeId) => new RelayConnection(identity.relay!, identity, wakeId, randomInstanceId(), { machine: "", folder: "" }, () => 0) as never,
    post: async (relay, env) => void (await new RelayHttp(relay, identity).postSigned("/send", { env })),
    startRun,
    // (No message text ever reaches this line: service-core.ts logs events and error names only.)
    log: (m) => void (quiet ? undefined : process.stderr.write(`[peerlink service] ${m}\n`)),
    now: () => Date.now(),
    version: version(),
  });
  let over = false;
  const end = (): void => {
    if (over) return;
    over = true;
    void svc.stop().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref();
  };
  svc.onStopped = () => process.exit(0);
  process.on("SIGTERM", end);
  process.on("SIGINT", end);
  process.on("SIGHUP", end);
  await svc.start();
}

main().catch((e) => {
  process.stderr.write(`[peerlink service] ${(e as Error).message}\n`);
  // Not a crash loop: the service manager starts it again only after a real failure, and not faster than each 30 s.
  process.exit(1);
});
