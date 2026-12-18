// dist/service.js: the background service of peerlink (WAKE). The computer's own service manager starts it at log on
// (service-install.ts), only on a computer where a session has a strong row. It is small on purpose: no MCP server, no
// command line, only the connection, the keys and the start of an agent (service-core.ts, wake.ts).
import { readFileSync } from "node:fs";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { randomInstanceId } from "@peerlink/protocol";
import { sodiumReady } from "@peerlink/protocol/sodium";
import { fullHomePath, homeFile } from "./fsutil.ts";
import { Identity, loadIdentity, type IdentityFile } from "./identity.ts";
import type { KeyStore, Secrets } from "./keystore.ts";
import { RelayConnection, RelayHttp } from "./relay-client.ts";
import { WakeService } from "./service-core.ts";
import { checkChatMessage } from "./chat-desk.ts";
import { chatKeyMark } from "./chat-share.ts";
import { loadContacts } from "./store.ts";
import { processesBelow, startRun } from "./wake.ts";
import { loadWake, serviceInfo } from "./wake-store.ts";

/** This version: the package.json next to dist/ (setup copies the whole package). */
function version(): string {
  try {
    return String((JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown }).version ?? "?");
  } catch {
    return "?";
  }
}

/**
 * The keys. A key FILE (no system keychain: some Linux computers, containers, tests) is opened with Argon2id, which grows
 * libsodium's memory by 64 MB, and that memory never shrinks. So the service opens it in a short worker thread: its memory
 * goes with it. (The system keychain needs no such step.)
 */
async function keys(): Promise<Identity | null> {
  // (This thread signs and opens messages: libsodium must be ready here too, whichever way the keys come.)
  await sodiumReady();
  let kind: unknown = null;
  try {
    kind = (JSON.parse(readFileSync(homeFile("identity.json"), "utf8")) as { keystore?: unknown }).keystore;
  } catch {
    return null;
  }
  if (kind !== "file" && process.env.PEERLINK_KEYSTORE !== "file") return loadIdentity().catch(() => null);
  const got = await new Promise<{ file: IdentityFile; secrets: Secrets } | null>((resolve) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { peerlinkKeys: true } });
    w.once("message", (m: { file: IdentityFile; secrets: Secrets } | null) => resolve(m));
    w.once("error", () => resolve(null));
    w.once("exit", () => resolve(null));
  });
  if (!got) return null;
  // (The service never writes a key: a store that refuses it.)
  const store: KeyStore = { kind: "file", load: async () => got.secrets, save: async () => void 0, remove: async () => void 0 };
  return new Identity(got.file, got.secrets, store);
}

async function main(): Promise<void> {
  if (!isMainThread && (workerData as { peerlinkKeys?: boolean } | null)?.peerlinkKeys) {
    const id = await loadIdentity().catch(() => null);
    parentPort?.postMessage(id ? { file: id.file, secrets: id.secrets } : null);
    return;
  }
  fullHomePath();
  // One for the whole computer. And nothing to do: no account, or the person turned the background work off.
  if (serviceInfo()) return;
  if ((await loadWake()).off) return;
  const identity = await keys();
  if (!identity?.relay) return;
  const quiet = process.env.PEERLINK_SERVICE_LOG !== "1";
  const svc = new WakeService({
    identity,
    contacts: loadContacts,
    connect: (wakeId) => new RelayConnection(identity.relay!, identity, wakeId, randomInstanceId(), { machine: "", folder: "" }, () => 0) as never,
    post: async (relay, env) => void (await new RelayHttp(relay, identity).postSigned("/send", { env })),
    startRun,
    below: processesBelow,
    // (No message text ever reaches this line: service-core.ts logs events and error names only.)
    log: (m) => void (quiet ? undefined : process.stderr.write(`[peerlink service] ${m}\n`)),
    now: () => Date.now(),
    version: version(),
    // A chat app's message to a closed session: the ONE check of chat-desk.ts, with the grant of the service's record (a
    // strong row chosen before the message). Its key is read in chat.json there; nothing of it is copied.
    checkChat: async (session, env, grant) => {
      const c = await checkChatMessage(session, env, { keys: identity.boxKeyPairs, grant: (app, at) => grant(app, at) });
      return { app: { id: c.app.id, name: c.app.name }, at: c.plain.at };
    },
    chatKeyMark,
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
