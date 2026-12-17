import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.test.jsonc" } })],
  test: {
    // RAM budget on dev machines: one worker.
    maxWorkers: 1,
    testTimeout: 30_000,
  },
});
