import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { OP_CODE } from "./test/operator.ts";
import { outside } from "./test/outside.ts";

/** The month started 10 days ago, on every day on which the tests run. */
const MONTH_START = String(new Date(Date.now() - 10 * 86_400_000).getUTCDate());

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Nothing in a test reaches the internet: the mail company and the DNS are in this process (test/outside.ts).
        outboundService: outside,
        // For the chat Worker in chat-one.test.ts and day-storage.test.ts (packages/chat).
        kvNamespaces: ["OAUTH_KV"],
        // No Cloudflare mail binding in the tests: the tests' sender (login@relay.test) is not one that the binding allows, so
        // every mail logged its refusal before it went to the stand-in of the mail company. The binding's own path is tested
        // with a binding of the test (email.test.ts).
        email: { send_email: [] },
        // Cheap proof of work in tests; the default (21 bits) is measured in the helper tests.
        // confirmMs: how long the relay waits for a session's helper (3 seconds in real life). 150 was shorter than a pause of a
        // busy computer (GitHub, 2026-12-22): an open session read as closed.
        bindings: { OPERATOR_CODE: OP_CODE, LIMITS: JSON.stringify({ powBits: 8, confirmMs: 600, newCodesPerIpDay: 6, freeCodesPerIpDay: 2, codesPerExtraPowBit: 2, maxExtraPowBits: 2, maxFileBytes: 12_000_000, filesPerPersonDay: 6, waitingBytesPerSession: 13_000_000, bucketBytes: 40_000_000, newUsernamesPerIpDay: 3, maxUsernamesPerIpDay: 6, usernamesPerExtraPowBit: 1, mailPowBits: 4, mailsPerDay: 2000, unknownRequestsPerDay: 200, fileBytesPerNetworkDay: 16_000_000 }), BUDGET: "paid-included", BILLING_DAY: MONTH_START, EXTRA_USD: "0", STATS_EVERY: "1000000000", DIRECTORY_MIRROR: "on", IP_HASH_KEY: "test-ip-hash-key-0123456789", RESEND_API_KEY: "test-mail", EMAIL_KEY: "test-email-key-0123456789-0123456789", MAIL_FROM: "login@relay.test" },
      },
    }),
  ],
  test: {
    // RAM budget on dev machines: one worker.
    maxWorkers: 1,
    testTimeout: 45000,
  },
});
