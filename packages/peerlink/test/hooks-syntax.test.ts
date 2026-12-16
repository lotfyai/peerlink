// Every hook script must load: a syntax error in a hook would turn the guard off in every session.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const hooks = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");

describe("hook scripts", () => {
  it("every .mjs file passes node --check", () => {
    const files = readdirSync(hooks).filter((f) => f.endsWith(".mjs"));
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const f of files) expect(() => execFileSync(process.execPath, ["--check", path.join(hooks, f)], { stdio: "pipe" }), f).not.toThrow();
  });
});
