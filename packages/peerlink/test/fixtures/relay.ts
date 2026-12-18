// A real relay (the Worker in packages/relay) in a local workerd, started with
// Wrangler's programmatic API for one test file and stopped in afterAll.
import { unstable_dev } from "wrangler";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const RELAY = path.resolve(here, "../../../relay");

export interface LocalRelay {
  url: string;
  dispose: () => Promise<void>;
}

export async function startRelay(opts: { limits?: Record<string, number>; operator?: string; /** Off by default: the client then works as with a server from before usernames. */ usernames?: boolean; /** Also the chat Worker (packages/chat), at the same address. */ chat?: boolean; /** Mail is on, with a mail company and a DNS in the relay's own memory (packages/relay/test/with-mail.ts): no real mail. The mails of an address: GET /__test/?to=<address>. */ mail?: boolean; /** How long a call of a chat app waits for an answer there (the real time is 45 seconds). */ chatWaitMs?: number } = {}): Promise<LocalRelay> {
  const start = unstable_dev(path.join(RELAY, opts.chat ? "test/with-chat.ts" : opts.mail ? "test/with-mail.ts" : "src/index.ts"), {
    ...(opts.chat ? { kv: [{ binding: "OAUTH_KV", id: "test" }] } : {}),
    config: path.join(RELAY, "wrangler.jsonc"),
    ip: "127.0.0.1",
    port: 0,
    inspectorPort: 0,
    persist: false,
    // The test relay refuses things on purpose (limits, bad signatures); its "Uncaught Error" lines are noise.
    // PEERLINK_RELAY_LOG=warn shows them when a test needs debugging.
    logLevel: (process.env.PEERLINK_RELAY_LOG as "warn" | "none" | undefined) ?? "none",
    // Tests create many identities from 127.0.0.1: lift the per-network limit, keep a small proof of work.
    vars: { IP_HASH_KEY: `local-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`, OPERATOR_CODE: opts.operator ?? "", ...(opts.chatWaitMs ? { CHAT_WAIT_MS: String(opts.chatWaitMs) } : {}), ...(opts.mail ? { RESEND_API_KEY: "test-mail", EMAIL_KEY: "local-test-email-key-0123456789-0123456789", MAIL_FROM: "login@relay.test" } : {}), LIMITS: JSON.stringify({ ...(opts.mail ? { mailPowBits: 4, mailsPerIpDay: 1000, orgMailsPerIpDay: 1000, orgOpenMailsPerIpDay: 1000 } : {}), newCodesPerIpDay: 1000, powBits: 12, newUsernamesPerIpDay: opts.usernames ? 1000 : 0, usernameTriesPerIpDay: 1000, maxUsernamesPerIpDay: 100_000, requestsPerNetworkDay: 1000, networkRequestsPerDay: 0, unknownRequestsPerDay: 100_000, ...(opts.limits ?? {}) }) },
    experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
  });
  // unstable_dev can wait forever when the runtime fails to start: fail the test instead.
  const worker = await Promise.race([
    start,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("local relay did not start in 60 s")), 60_000)),
  ]);
  const probe = await fetch(`http://127.0.0.1:${worker.port}/`).catch((e: Error) => e);
  if (probe instanceof Error || !probe.ok) {
    await worker.stop();
    throw new Error(`local relay is not answering: ${probe instanceof Error ? probe.message : probe.status}`);
  }
  return { url: `http://127.0.0.1:${worker.port}`, dispose: () => worker.stop() };
}
