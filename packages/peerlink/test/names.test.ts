import { describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { matchName, nameScore, pickSession, skeleton } from "../src/names.ts";
import { stableSessionName } from "../src/session-name.ts";

describe("fuzzy names", () => {
  it("matches Arabic and English spellings", () => {
    expect(skeleton("Ahmed")).toBe(skeleton("أحمد"));
    expect(skeleton("Mohammad")).toBe(skeleton("محمد"));
    expect(nameScore("ahmad", "Ahmed")).toBeGreaterThanOrEqual(0.9);
    expect(nameScore("احمد", "Ahmed")).toBeGreaterThanOrEqual(0.9);
    expect(nameScore("Sara", "Ahmed")).toBeLessThan(0.75);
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
  it("uses the folder name, adds a path hash on a clash, and honours PEERLINK_NAME", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pl-names-"));
    process.env.PEERLINK_HOME = path.join(tmp, ".pw");
    delete process.env.PEERLINK_NAME;
    const a = path.join(tmp, "one", "My Shop");
    const b = path.join(tmp, "two", "My Shop");
    await fs.mkdir(a, { recursive: true });
    await fs.mkdir(b, { recursive: true });
    expect(await stableSessionName(a)).toBe("my-shop");
    expect(await stableSessionName(a)).toBe("my-shop");
    const second = await stableSessionName(b);
    expect(second).toMatch(/^my-shop-[0-9a-f]{4}$/);
    expect(await stableSessionName(b)).toBe(second);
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
