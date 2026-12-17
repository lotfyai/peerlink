import { describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { matchName, nameScore, normalizeName, pickSession, skeleton } from "../src/names.ts";
import { stableSessionName } from "../src/session-name.ts";

describe("fuzzy names", () => {
  it("matches Arabic and English spellings", () => {
    expect(skeleton("Ahmed")).toBe(skeleton("أحمد"));
    expect(skeleton("Mohammad")).toBe(skeleton("محمد"));
    expect(nameScore("ahmad", "Ahmed")).toBeGreaterThanOrEqual(0.9);
    expect(nameScore("احمد", "Ahmed")).toBeGreaterThanOrEqual(0.9);
    expect(nameScore("Sara", "Ahmed")).toBeLessThan(0.75);
  });

  it("names that differ only in their vowel signs, and emoji names, are different names", () => {
    for (const [a, b] of [["राम", "रीम"], ["กิน", "กัน"], ["🦊", "🐻"], ["❤️", "⭐️"]] as const) {
      expect(normalizeName(a)).not.toBe(normalizeName(b));
      expect(nameScore(a, b)).toBeLessThan(0.75);
      expect(nameScore(a, a)).toBe(1);
    }
    for (const [a, b] of [["مُحَمَّد", "محمد"], ["José", "jose"], ["Sara ❤️", "sara"], ["\u200fسارة", "سارة"], ["O’Brien", "o'brien"]] as const) expect(normalizeName(a)).toBe(normalizeName(b));
  });

  it("returns a single best match or asks on a tie", () => {
    const list = [{ name: "Ahmed Ali" }, { name: "Ahmed Omar" }, { name: "Sara" }];
    expect(matchName(list, "sarah").best?.name).toBe("Sara");
    expect(matchName(list, "Ahmed").ambiguous.map((x) => x.name)).toEqual(["Ahmed Ali", "Ahmed Omar"]);
    expect(matchName(list, "ahmed omar").best?.name).toBe("Ahmed Omar");
    expect(matchName(list, "Zed").best).toBeNull();
  });

  it("picks a session only with a clear word margin", () => {
    const opts = [
      { target: "api", session: "api", folder: "billing-api" },
      { target: "web", session: "web", folder: "storefront" },
    ];
    expect(pickSession(opts, "ask about the billing api").pick?.target).toBe("api");
    expect(pickSession(opts, "something else").pick).toBeNull();
    expect(pickSession(opts, undefined).pick).toBeNull();
  });
});

describe("stable session names", () => {
  it("a random endpoint id per project folder (stable; the relay never sees the folder name), and honours PEERLINK_NAME", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pl-names-"));
    process.env.PEERLINK_HOME = path.join(tmp, ".pw");
    delete process.env.PEERLINK_NAME;
    const a = path.join(tmp, "one", "My Shop");
    const b = path.join(tmp, "two", "My Shop");
    await fs.mkdir(a, { recursive: true });
    await fs.mkdir(b, { recursive: true });
    const ia = await stableSessionName(a);
    expect(ia).toMatch(/^e[a-z0-9]{19}$/);
    expect(await stableSessionName(a)).toBe(ia);
    const ib = await stableSessionName(b);
    expect(ib).toMatch(/^e[a-z0-9]{19}$/);
    expect(ib).not.toBe(ia);
    const { endpointById } = await import("../src/endpoints.ts");
    expect((await endpointById(ia))!.name).toBe("my-shop");
    expect((await endpointById(ia))!.shares).toEqual([]);
    process.env.PEERLINK_NAME = "custom";
    expect(await stableSessionName(a)).toBe("custom");
    delete process.env.PEERLINK_NAME;
    delete process.env.PEERLINK_HOME;
    await fs.rm(tmp, { recursive: true, force: true });
  });
});

describe("names are never read as codes", () => {
  it("needs the pw prefix", async () => {
    const { parseAddress } = await import("../src/store.ts");
    expect(parseAddress("mohammed")).toBeNull();
    expect(parseAddress("pl-ab12-cd34")?.code).toBe("pl-AB12-CD34");
    expect(parseAddress("PLAB12CD34@relay.example.com")).toEqual({ code: "pl-AB12-CD34", host: "relay.example.com" });
  });

  it("matches Sara / Sarah / سارة", () => {
    expect(nameScore("sarah", "Sara")).toBeGreaterThanOrEqual(0.9);
    expect(nameScore("سارة", "Sara")).toBeGreaterThanOrEqual(0.9);
  });
});
