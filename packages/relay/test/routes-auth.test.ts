// Rule 10: every relay route checks authorization (public keys and the webhook URL secret by design).
import { describe, expect, it } from "vitest";
import { call, newClient, register } from "./helpers.ts";

describe("relay routes without valid authorization", () => {
  it("are refused", async () => {
    const a = newClient();
    await register(a);
    const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
      call(p, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
    expect((await post("/send", { env: {} })).status).toBe(401);
    expect((await post("/op", { op: "whoami" })).status).toBe(401);
    expect((await call("/stats")).status).toBe(401);
    expect((await post("/invite/accept", { token: "x".repeat(22), relay: "https://r", payload: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940" })).status).toBe(401);
    // A signature header that does not verify.
    expect((await post("/op", { op: "whoami" }, { "x-peerlink-code": a.code, "x-peerlink-time": String(Date.now()), "x-peerlink-signature": "AAAA" })).status).toBe(401);
    expect((await call("/ws")).status).toBe(400);
    // No file route any more (the relay stores no file).
    expect((await call(`/f/${a.code}/${"A".repeat(43)}`)).status).toBe(404);
    expect((await call(`/f/${a.code}/${"A".repeat(43)}?part=1`, { method: "PUT", body: "abc", headers: { "content-length": "3" } })).status).toBe(404);
    // A webhook URL that does not exist.
    expect((await call(`/h/${"A".repeat(22)}`, { method: "POST", body: "{}" })).status).toBe(404);
    // Unknown routes never reach a Durable Object.
    expect((await call("/admin")).status).toBe(404);
  });
});
