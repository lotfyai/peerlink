// peerlink was updated while a window is open (the owner, 2026-12-22): the helper of that window is still the old one and
// refuses a line that only the new version knows. The person reads why, and how the window gets the new version.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { VERSION } from "../src/version.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";

let relay: LocalRelay;
let home: string;
let p: Peer;
const [maj, min, pat] = VERSION.split(/[.-]/).map(Number) as [number, number, number];
const higher = `${maj}.${min}.${pat + 1}`;
const typed = async (args: string): Promise<string> => String(((await p.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string }).say ?? "");
const installed = (version: string) => fs.writeFile(path.join(home, "install.json"), JSON.stringify({ v: 1, version, app: "/x", launcher: null, agents: ["claude-code"] }));
const line = (v: string) => `\n\n  This window still runs ${VERSION}. For ${v}: /reload-plugins, or open it again.`;

beforeAll(async () => {
  relay = await startRelay();
  home = await newHome("old-window");
  initIdentity(home, relay.url, "Omar");
  p = await startPeer(home, "", { PEERLINK_NAME: "shop", CLAUDE_PROJECT_DIR: home });
}, 60_000);
afterAll(async () => {
  await p?.close();
  await relay?.dispose();
  await fs.rm(home, { recursive: true, force: true });
});

describe("an update while the window is open", () => {
  it("no record, the same version, an older one: no line", async () => {
    for (const v of [null, VERSION, "0.2.0"]) {
      if (v) await installed(v);
      for (const args of ["sessions", "webhook tset"]) {
        const said = await typed(args);
        expect(said, `${v} ${args}`).not.toBe("");
        expect(said, `${v} ${args}`).not.toContain("still runs");
      }
    }
  });

  it("a newer one is installed: the line comes one time, and again under each answer that refuses a line", async () => {
    await installed(higher);
    expect((await typed("sessions")).endsWith(line(higher))).toBe(true);
    expect(await typed("sessions")).not.toContain("still runs");
    expect((await typed("webhook muse")).endsWith(line(higher))).toBe(true);
    expect((await typed("webhook muse")).endsWith(line(higher))).toBe(true);
    // Each line of the answer fits a small terminal.
    for (const l of (await typed("webhook muse")).split("\n")) expect(l.length, l).toBeLessThanOrEqual(80);
    // The next update is news again.
    const next = `${maj}.${min + 1}.0`;
    await installed(next);
    expect((await typed("sessions")).endsWith(line(next))).toBe(true);
  });

  it("a question and a line to complete keep their last line", async () => {
    await installed(`${maj + 1}.0.0`);
    expect(await typed("webhook start")).toMatch(/Type its number: peerlink \d+$/);
    expect(await typed("webhook start stripe")).toMatch(/<the secret>$/);
    // (It comes with the next answer.)
    expect(await typed("sessions")).toContain(`For ${maj + 1}.0.0`);
  });
});
