import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { OP_CODE } from "./test/operator.ts";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Cheap proof of work in tests; the default (21 bits) is measured in the helper tests.
        bindings: { OPERATOR_CODE: OP_CODE, LIMITS: JSON.stringify({ powBits: 8, newCodesPerIpDay: 6, freeCodesPerIpDay: 2, codesPerExtraPowBit: 2, maxExtraPowBits: 2, maxFileBytes: 12_000_000, filesPerPersonDay: 6, waitingBytesPerSession: 13_000_000, bucketBytes: 40_000_000, newUsernamesPerIpDay: 3, unknownRequestsPerDay: 200, fileBytesPerNetworkDay: 16_000_000 }), PLAN: "free", IP_HASH_KEY: "test-ip-hash-key-0123456789" },
      },
    }),
  ],
  test: {
    // RAM budget on dev machines: one worker.
    maxWorkers: 1,
    testTimeout: 45000,
  },
});
