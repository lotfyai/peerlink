// HOOKTEST-001, the command: "peerlink webhook test <name> [event]" (and "webhook <name> test [event]") sends a signed
// sample event of the webhook's own service to its real URL, through the local relay, and the session gets it as an event
// of that webhook. The screen names the event, never the URL or the secret. Real helper, real relay.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

let relay: LocalRelay;
let home = "";
let shop: Peer;
const typed = async (args: string): Promise<string> => String(((await shop.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string }).say);
const hooks = async (): Promise<Record<string, { url?: string; signing_secret?: string }>> => (JSON.parse(await fs.readFile(path.join(home, "hooks.json"), "utf8")) as { hooks: Record<string, { url?: string; signing_secret?: string }> }).hooks;

beforeAll(async () => {
  relay = await startRelay();
  home = await newHome("hooktest");
  initIdentity(home, relay.url, "Omar");
  const dir = path.join(`${home}-projects`, "shop");
  await fs.mkdir(dir, { recursive: true });
  shop = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
  shop.userTurns = true;
  for (const [name, provider, extra] of [["ci", "hmac-sha256", {}], ["pay", "stripe", { signing_secret: `whsec_${"a1b2c3d4".repeat(4)}` }]] as const) {
    const r = await shop.call("create_hook", { name, provider, instruction: "Tell me what happened.", ...extra });
    expect(r.isError, r.text).toBe(false);
  }
  shop.userTurns = false;
  await shop.signal({ event: "Stop" });
}, 120_000);
afterAll(async () => {
  await shop?.close().catch(() => {});
  await relay?.dispose();
  for (const d of [home, `${home}-projects`]) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

describe("peerlink webhook test", () => {
  it("the person's line sends a signed sample event; the session gets it; the screen names the event, never the URL or the secret", async () => {
    shop.events.length = 0;
    const say = await typed("webhook test ci");
    expect(say).toBe("✓ Test event sent to ci: test\n\n  Your agent gets it as an event of this webhook. Watch what it does.");
    const e = await shop.waitEvent((x) => x.meta.kind === "hook" && x.meta.hook_name === "ci", 15_000);
    expect(e.content).toContain("Tell me what happened.");
    const h = (await hooks()).ci!;
    for (const secret of [h.url!, h.signing_secret!]) expect(say).not.toContain(secret);
    await shop.signal({ event: "Stop" });
  });

  it("the other order of the words, and a service's own event", async () => {
    shop.events.length = 0;
    expect(await typed("webhook pay test invoice.paid")).toBe("✓ Test event sent to pay: invoice.paid\n\n  Your agent gets it as an event of this webhook. Watch what it does.");
    await shop.waitEvent((x) => x.meta.kind === "hook" && x.meta.hook_name === "pay", 15_000);
    await shop.signal({ event: "Stop" });
  });

  it("an event that the service does not send names the test events; no name names the webhooks here; an unknown name says so", async () => {
    expect(await typed("webhook test pay push")).toMatch(/^✗ No test event push\n\n {2}Test events of pay: +payment_intent\.payment_failed, invoice\.paid, charge\.refunded$/);
    expect(await typed("webhook test")).toMatch(/^✗ Name the webhook to test\n\n {2}Here: (ci, pay|pay, ci)\.\n {2}To test one: peerlink webhook test <name>$/);
    expect(await typed("webhook test nope")).toMatch(/^✗ No webhook nope on this computer\n/);
  });

  it("in a turn that a message from outside started: no test event (the line waits for the person's own turn)", async () => {
    await shop.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: "Eve", sources: [{ kind: "unknown" }], hook: null, msg_ids: [], exact: true });
    try {
      expect(await typed("webhook test ci")).toBe("✗ Not done\n\n  Your agent works on a message from Eve. This needs your own turn.\n  To do it when this turn ends: peerlink webhook test ci");
    } finally {
      await shop.signal({ event: "Stop" });
      await shop.signal({ event: "Notification", notification_type: "idle_prompt", checked: true });
    }
  });

  it("the agent's own call sends the test event at once: a test opens nothing, so it needs no yes (4bd09d87)", async () => {
    // The person's own turn, with other words: the agent sends a test event of a webhook that exists.
    await shop.signal({ event: "UserPromptSubmit", user_typed: true, said: "how does my agent handle a webhook event?", exact: true, msg_ids: [] });
    const r = await shop.call("command", { args: "webhook test ci" });
    expect(r.data?.status, r.text).not.toBe("needs_confirmation");
    expect(String(r.data?.say ?? r.text)).toMatch(/^✓ Test event sent to ci/);
    await shop.signal({ event: "Stop" });
  });

  it("a known word with more words than it takes, through the command tool: the one answer (00eebe9d)", async () => {
    for (const [args, word] of [["status xyz", "status"], ["doctor now", "doctor"], ["requests x", "requests"]]) {
      const r = await shop.call("command", { args });
      expect(String(r.data?.say ?? r.text), args).toBe(`✗ peerlink ${word} takes no more words\n\n  To do it: peerlink ${word}`);
    }
  });
});

