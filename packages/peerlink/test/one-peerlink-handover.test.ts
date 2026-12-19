// "peerlink update" hands over to the newest peerlink: never to an OLDER version on npm (6cc67571, the tour of
// 2026-12-19). A fake npm (the global fetch) and a fake npx (PEERLINK_NPX: a script that writes down its words); the
// tests' own switch (VITEST) that turns npm's question off is lifted inside each test.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { handOver } from "../src/one-peerlink.ts";
import { VERSION, npmTag } from "../src/version.ts";

const dir = mkdtempSync(path.join(os.tmpdir(), "handover-"));
// (This copy counts as the one that setup installed: PEERLINK_HOME/app is the folder that holds this package.)
symlinkSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."), path.join(dir, "app"));
const npx = path.join(dir, "npx");
const said = path.join(dir, "said.txt");
writeFileSync(npx, `#!/bin/sh\nprintf '%s ' "$@" > "${said}"\nexit 0\n`, { mode: 0o755 });
const saved = { ...process.env };
const realFetch = globalThis.fetch;
const npm = (tags: Record<string, string> | null) => {
  globalThis.fetch = (async () => {
    if (!tags) throw new Error("no network");
    return new Response(JSON.stringify(tags), { status: 200 });
  }) as typeof fetch;
};
const [maj, min, pat] = VERSION.split(/[.-]/).map(Number) as [number, number, number];

beforeEach(() => {
  rmSync(said, { force: true });
  rmSync(path.join(dir, "update-check.json"), { force: true });
  process.env.PEERLINK_HOME = dir;
  process.env.PEERLINK_NPX = npx;
  process.env.PATH = path.join(dir, "empty-bin"); // (no other peerlink on PATH)
  delete process.env.VITEST;
  delete process.env.PEERLINK_NO_UPDATE_CHECK;
  delete process.env.PEERLINK_HANDED_OVER;
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  globalThis.fetch = realFetch;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("peerlink update: the hand-over", () => {
  it("npm's newest is older than this version, or the same: this copy does it (no hand-over)", async () => {
    npm({ latest: `${maj}.${min}.${Math.max(0, pat - 1)}`, next: `${maj}.${min}.${Math.max(0, pat - 1)}-rc.1` });
    expect(await handOver("update", [])).toBe(false);
    npm({ latest: VERSION, next: VERSION });
    expect(await handOver("update", [])).toBe(false);
    expect(existsSync(said)).toBe(false);
  });

  it("a newer version on npm: npx with exactly that version, and the other words go with it", async () => {
    const newer = `${maj}.${min}.${pat + 1}`;
    npm({ latest: newer });
    expect(await handOver("update", ["--relay", "http://x"])).toBe(true);
    expect(readFileSync(said, "utf8").trim()).toBe(`-y peerlink-cli@${newer} setup --relay http://x`);
  });

  it("npm does not answer: npx with the tag, as before", async () => {
    npm(null);
    expect(await handOver("update", [])).toBe(true);
    expect(readFileSync(said, "utf8").trim()).toBe(`-y peerlink-cli@${npmTag()} setup`);
  });
});
