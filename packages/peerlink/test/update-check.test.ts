// "A newer peerlink is out" (update-check.ts): at most once a day this computer asks peerlink's website for the newest version
// of its own kind, and the person sees one line at most once a day. A fake website answers here; the tests' own switch (VITEST) that
// turns the check off is lifted only inside each test.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { newerVersion, updateLine, updateNoticeToday } from "../src/update-check.ts";
import { HOME_ENTRIES } from "../src/fsutil.ts";
import { VERSION } from "../src/version.ts";

const DAY = 24 * 3_600_000;
const home = mkdtempSync(path.join(os.tmpdir(), "upd-"));
const file = path.join(home, "update-check.json");
const saved = { home: process.env.PEERLINK_HOME, vitest: process.env.VITEST, off: process.env.PEERLINK_NO_UPDATE_CHECK };
let asked = 0;
let address = "";
/** A fake website: the newest versions it answers (latest.json), or no answer at all. */
const site = (tags: Record<string, string> | null): typeof fetch =>
  (async (u: string) => {
    asked++;
    address = String(u);
    if (!tags) throw new Error("no network");
    return new Response(JSON.stringify(tags), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
const [maj, min, pat] = VERSION.split(/[.-]/).map(Number) as [number, number, number];
const higher = `${maj}.${min}.${pat + 1}`;

beforeEach(() => {
  rmSync(file, { force: true });
  asked = 0;
  process.env.PEERLINK_HOME = home;
  delete process.env.VITEST;
  delete process.env.PEERLINK_NO_UPDATE_CHECK;
});
afterEach(() => {
  process.env.VITEST = saved.vitest ?? "true";
  if (saved.home === undefined) delete process.env.PEERLINK_HOME;
  else process.env.PEERLINK_HOME = saved.home;
  if (saved.off !== undefined) process.env.PEERLINK_NO_UPDATE_CHECK = saved.off;
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("a newer version", () => {
  it("a newer release: the line, with the one command; the same version: nothing", async () => {
    const now = Date.now();
    expect(await newerVersion(now, site({ latest: higher }))).toBe(higher);
    expect(updateLine(higher)).toBe(`peerlink ${higher} is out. To update, run in a terminal: peerlink update`);
    expect(address).toBe("https://peerlink-cli.com/latest.json");
    rmSync(file);
    expect(await newerVersion(now, site({ latest: VERSION }))).toBeNull();
  });

  it("the kind of version: a release does not hear of a test version under next; an older one is no news", async () => {
    const now = Date.now();
    expect(await newerVersion(now, site({ latest: VERSION, next: `${higher}-rc.1` }))).toBeNull();
    rmSync(file);
    expect(await newerVersion(now, site({ latest: `${maj}.${min}.${Math.max(0, pat - 1)}` }))).toBeNull();
  });

  it("the website is asked at most once a day; the answer is kept", async () => {
    const now = Date.now();
    await newerVersion(now, site({ latest: higher }));
    await newerVersion(now + 3_600_000, site({ latest: higher }));
    expect(asked).toBe(1);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ newest: higher });
    await newerVersion(now + DAY + 1, site({ latest: higher }));
    expect(asked).toBe(2);
  });

  it("the person is told at most once a day", async () => {
    const now = Date.now();
    await newerVersion(now, site({ latest: higher }));
    expect(await updateNoticeToday(now + 1000)).toBe(updateLine(higher));
    expect(await updateNoticeToday(now + 2000)).toBeNull();
    // The next day (the answer of that day kept: no network here), the line again, one time.
    const next = now + DAY + 5000;
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), checked_at: next }));
    expect(await updateNoticeToday(next + 1000)).toBe(updateLine(higher));
    expect(await updateNoticeToday(next + 2000)).toBeNull();
  });

  it("no answer: nothing is shown, and the website is asked again the next day", async () => {
    const now = Date.now();
    expect(await newerVersion(now, site(null))).toBeNull();
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ newest: null });
    expect(await newerVersion(now + DAY + 1, site({ latest: higher }))).toBe(higher);
  });

  it("off: PEERLINK_NO_UPDATE_CHECK=1 asks nobody", async () => {
    process.env.PEERLINK_NO_UPDATE_CHECK = "1";
    expect(await newerVersion(Date.now(), site({ latest: higher }))).toBeNull();
    expect(asked).toBe(0);
    expect(existsSync(file)).toBe(false);
  });

  it("uninstall removes the file (one of peerlink's own entries of its home)", () => {
    expect(HOME_ENTRIES).toContain("update-check.json");
  });
});
