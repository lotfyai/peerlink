// HOOKTEST-001: "peerlink webhook test <name> [event]" sends a sample event signed the way each service signs it. Each
// sample passes the same check that a real event passes (hook-check.ts verifyHookSignature), and has the ids that drop a
// repeat (eventIds). GitHub Actions takes only GitHub's own proof of a run: it answers a sentence.
import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { SAMPLE_EVENTS, signedSample } from "../src/hook-sample.ts";
import { eventIds, verifyHookSignature } from "../src/hook-check.ts";
import type { LocalHook, Provider } from "../src/hook-local.ts";

const now = Date.now();
const check = async (h: LocalHook, event: string): Promise<{ why: string | null; ids: string[] }> => {
  const r = signedSample(h, event, now);
  if (typeof r === "string") throw new Error(`${h.provider} ${event}: ${r}`);
  const bytes = new TextEncoder().encode(r.body);
  const why = await verifyHookSignature({ kind: h.provider, secret: h.signing_secret, header: h.header ?? null, tsHeader: h.ts_header ?? null }, r.headers, bytes, now);
  const ids = await eventIds(h.provider, r.headers, JSON.parse(r.body), bytes, h.ts_header ?? null);
  return { why, ids };
};

describe("HOOKTEST-001: a signed sample event of each service passes the real check", () => {
  const secret = randomBytes(32).toString("hex");
  for (const provider of ["github", "stripe", "slack", "linear", "sentry"] as Provider[])
    for (const event of SAMPLE_EVENTS[provider])
      it(`${provider}: ${event}`, async () => {
        const { why, ids } = await check({ provider, signing_secret: secret }, event);
        expect(why).toBeNull();
        expect(ids.length).toBeGreaterThan(0);
      });

  it("gitlab, with the signing token (whsec_) and with the old secret token: pipeline, merge_request, push", async () => {
    const signing = `whsec_${randomBytes(32).toString("base64")}`;
    for (const token of [signing, "an-old-secret-token"])
      for (const event of SAMPLE_EVENTS.gitlab) {
        const { why, ids } = await check({ provider: "gitlab", signing_secret: token }, event);
        expect(why, `${token.slice(0, 6)} ${event}`).toBeNull();
        expect(ids.length, `${token.slice(0, 6)} ${event}`).toBeGreaterThan(0);
      }
  });

  it("hmac-sha256 with the webhook's own header names", async () => {
    const h = { provider: "hmac-sha256" as Provider, signing_secret: secret, header: "X-My-Signature", ts_header: "X-My-Time" } as LocalHook & { header: string; ts_header: string };
    const r = signedSample(h, "test", now);
    expect(typeof r).toBe("object");
    expect(Object.keys((r as { headers: Record<string, string> }).headers)).toEqual(expect.arrayContaining(["x-my-signature", "x-my-time"]));
    const { why, ids } = await check(h, "test");
    expect(why).toBeNull();
    expect(ids.length).toBeGreaterThan(0);
  });

  it("a sample signed with another secret fails the check (the sample is a real proof, not a pass)", async () => {
    const r = signedSample({ provider: "github", signing_secret: secret }, "push", now) as { headers: Record<string, string>; body: string };
    const why = await verifyHookSignature({ kind: "github", secret: randomBytes(32).toString("hex"), header: null }, r.headers, new TextEncoder().encode(r.body), now);
    expect(why).not.toBeNull();
  });

  it("github-actions: only a real run can test it", () => {
    expect(signedSample({ provider: "github-actions", signing_secret: null }, "workflow_run", now)).toBe("A GitHub Actions webhook takes only GitHub's own proof of a run. To test it, start the workflow.");
  });
});
