// "peerlink update" hands over to the newest peerlink: never to an OLDER version (6cc67571, the tour of 2026-12-19). So does
// the website's setup line when npx starts the old copy that it keeps for that address (the owner's Mac, 2026-12-21: 0.3.1
// again, a day after 0.3.4). A fake website (the global fetch) and a fake npx (PEERLINK_NPX: a script that writes down
// its words); the tests' own switch (VITEST) that turns the question off is lifted inside each test.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { handOver } from "../src/one-peerlink.ts";
import { VERSION, packageOf } from "../src/version.ts";

const dir = mkdtempSync(path.join(os.tmpdir(), "handover-"));
// (This copy counts as the one that setup installed: PEERLINK_HOME/app is the folder that holds this package.)
symlinkSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."), path.join(dir, "app"));
const npx = path.join(dir, "npx");
const said = path.join(dir, "said.txt");
writeFileSync(npx, `#!/bin/sh\nprintf '%s ' "$@" > "${said}"\nexit 0\n`, { mode: 0o755 });
const saved = { ...process.env };
const realFetch = globalThis.fetch;
const site = (tags: Record<string, string> | null) => {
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
  it("the newest is older than this version, or the same: this copy does it (no hand-over)", async () => {
    site({ latest: `${maj}.${min}.${Math.max(0, pat - 1)}`, next: `${maj}.${min}.${Math.max(0, pat - 1)}-rc.1` });
    expect(await handOver("update", [])).toBe(false);
    site({ latest: VERSION, next: VERSION });
    expect(await handOver("update", [])).toBe(false);
    expect(existsSync(said)).toBe(false);
  });

  it("a newer version: npx with the address of exactly that version, and the other words go with it", async () => {
    const newer = `${maj}.${min}.${pat + 1}`;
    site({ latest: newer });
    expect(await handOver("update", ["--relay", "http://x"])).toBe(true);
    expect(readFileSync(said, "utf8").trim()).toBe(`-y https://peerlink-cli.com/dl/peerlink-cli-${newer}.tgz setup --relay http://x`);
  });

  it("no answer: this copy does the setup (never an older one of npm)", async () => {
    site(null);
    expect(await handOver("update", [])).toBe(false);
    expect(existsSync(said)).toBe(false);
  });

  it("the website's setup line: the copy that npx keeps for that address hands over to a newer version; another npx copy is the person's own choice", async () => {
    const newer = `${maj}.${min}.${pat + 1}`;
    site({ latest: newer });
    const copy = (key: string, spec: string) => {
      const root = path.join(dir, "cache", "_npx", key, "node_modules", "peerlink-cli");
      mkdirSync(root, { recursive: true });
      writeFileSync(path.join(dir, "cache", "_npx", key, "package.json"), JSON.stringify({ dependencies: { "peerlink-cli": spec } }));
      return root;
    };
    for (const [i, spec] of ["https://peerlink-cli.com", "https://peerlink-cli.com/latest"].entries()) {
      rmSync(said, { force: true });
      expect(await handOver("setup", ["--agent", "codex"], copy(`a${i}`, spec)), spec).toBe(true);
      expect(readFileSync(said, "utf8").trim()).toBe(`-y ${packageOf(newer)} setup --agent codex`);
    }
    rmSync(said, { force: true });
    for (const [i, spec] of [packageOf("0.3.4"), "^0.3.0-rc.17", "https://peerlink-cli.com.evil.example"].entries()) expect(await handOver("setup", [], copy(`b${i}`, spec)), spec).toBe(false);
    // The copy is the newest one already, or nobody answers: it does the setup itself.
    site({ latest: VERSION });
    expect(await handOver("setup", [], copy("c", "https://peerlink-cli.com"))).toBe(false);
    site(null);
    expect(await handOver("setup", [], copy("d", "https://peerlink-cli.com"))).toBe(false);
    // The setup that a hand-over started never hands over again.
    site({ latest: newer });
    process.env.PEERLINK_HANDED_OVER = "1";
    expect(await handOver("setup", [], copy("e", "https://peerlink-cli.com"))).toBe(false);
    expect(existsSync(said)).toBe(false);
  });
});
