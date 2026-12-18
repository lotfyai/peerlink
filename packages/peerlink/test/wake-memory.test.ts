// WAKE: the memory of the background service (the step "helper memory"). The real service program, a real local server,
// a test folder. It fails when the service holds more than its goal.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SERVICE_MEMORY_GOAL_MB, LIMITS } from "../src/service-core.ts";
import { askService, newWakeId, updateWake } from "../src/wake-store.ts";
import { helperOf, initIdentity, newHome, startPeer } from "./fixtures/peer.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";

const SERVICE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/service.js");
const rss = (pid: number): number => Math.round(Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()) / 1024);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let relay: LocalRelay;
let home: string;
let service: ChildProcess | null = null;

beforeAll(async () => {
  relay = await startRelay();
  home = await newHome("wmem");
  initIdentity(home, relay.url, "Bob");
});
afterAll(async () => {
  service?.kill("SIGKILL");
  await relay?.dispose();
  await fs.rm(home, { recursive: true, force: true });
});

// (ps: macOS and Linux. The Windows number is read by hand: docs/WAKE.md.)
describe.skipIf(process.platform === "win32")("wake: memory", () => {
  it(`memory: the service with ${LIMITS.held} sessions connected holds less than ${SERVICE_MEMORY_GOAL_MB} MB`, async () => {
    // A helper of a window: it signs this account up at the server, and it is the number to compare with.
    const peer = await startPeer(home, "main");
    await sleep(1500);
    const helper = rss(helperOf(peer));
    await peer.close();
    process.env.PEERLINK_HOME = home;
    try {
      await updateWake((f) => {
        for (let i = 0; i < LIMITS.held; i++) {
          const endpoint = `ememory${String(i).padStart(13, "0")}`;
          f.sessions[endpoint] = { endpoint, name: `s${i}`, conv: `conv-${i}`, dir: home, agent: "claude-code", wake: newWakeId(), grants: { "pl-nobody": { row: "always", since: 1, key: "0".repeat(16) } }, held: Date.now() };
        }
      });
      service = spawn(process.execPath, [SERVICE], { env: { ...process.env, PEERLINK_HOME: home }, stdio: "ignore" });
      let st: Record<string, unknown> | null = null;
      for (const end = Date.now() + 20_000; Date.now() < end; await sleep(150)) {
        st = await askService({ event: "State" });
        if ((st?.sessions as Array<{ online: boolean }> | undefined)?.filter((s) => s.online).length === LIMITS.held) break;
      }
      expect((st?.sessions as Array<{ online: boolean }>).filter((s) => s.online).length).toBe(LIMITS.held);
      // After the start: what it holds when it only waits.
      await sleep(4000);
      const mb = rss(service.pid!);
      console.log(`memory: a window's helper ${helper} MB; the background service with ${LIMITS.held} sessions ${mb} MB (its own count: ${String((await askService({ event: "State" }))?.rss_mb)} MB); goal ${SERVICE_MEMORY_GOAL_MB} MB`);
      expect(mb).toBeLessThan(SERVICE_MEMORY_GOAL_MB);
    } finally {
      delete process.env.PEERLINK_HOME;
    }
  }, 90_000);
});
