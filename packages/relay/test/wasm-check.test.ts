// Records whether libsodium's WASM build can start inside workerd (the Workers runtime).
import { expect, it } from "vitest";

it("libsodium-wrappers (WASM compiled at run time) inside workerd", async () => {
  let result = "ok";
  try {
    const mod = (await import("libsodium-wrappers-sumo")).default;
    await Promise.race([mod.ready, new Promise((_, r) => setTimeout(() => r(new Error("ready timeout")), 5000))]);
    mod.crypto_box_seal(new Uint8Array(4), mod.crypto_box_keypair().publicKey);
  } catch (e) {
    result = `fails: ${(e as Error).message.slice(0, 160)}`;
  }
  console.log(`[wasm-check] ${result}`);
  // If this starts to pass, Workers began to allow run-time WASM compilation: libsodium's WASM build could then run in the relay.
  expect(result).toContain("Wasm code generation disallowed");
});
