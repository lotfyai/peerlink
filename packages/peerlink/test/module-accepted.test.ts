import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Claude Code checks a hooks module before it loads it, and refuses the whole module for one line that reads a
 * method of `$` as a value. A refused module gives no "/peer" command and no list: peerlink then looks installed and
 * does nothing in the window. The tests' stand-in for Claude Code does not run that check, so 0.3.0-rc.21 went out
 * with three such lines. These two tests are the gate.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const mod = path.resolve(here, "../../../plugin-anywhere");
const files = ["register.js", "complete.mjs", "root.mjs", "paint.mjs"].map((f) => path.join(mod, "hooks", f));

describe("Claude Code accepts peerlink's module", () => {
  it("no method of $ is read as a value: no optional call, no typeof, no bare read", () => {
    for (const f of files) {
      const src = fs.readFileSync(f, "utf8");
      const lines = src.split("\n");
      lines.forEach((line, i) => {
        const at = `${path.basename(f)}:${i + 1}: ${line.trim()}`;
        // $.ui.status?.(…)
        expect(/\$\.[A-Za-z]+(?:\.[A-Za-z]+)*\?\.\(/.test(line), at).toBe(false);
        // typeof $.ui.place
        expect(/typeof\s+\$\.[A-Za-z]/.test(line), at).toBe(false);
        // const f = $.ui.status;   or   run($.ui.status)
        expect(/[=(,]\s*\$\.[a-z]+\.[A-Za-z]+\s*[;,)]/.test(line), at).toBe(false);
      });
    }
  });

  it("Claude Code's own check accepts it (runs where the claude program is installed)", () => {
    const has = spawnSync("claude", ["--version"], { encoding: "utf8" });
    if (has.status !== 0 || process.env.CI) return; // no Claude Code here: the test above is the gate
    const out = spawnSync("claude", ["plugin", "validate", mod], { encoding: "utf8", timeout: 60_000 });
    const text = `${out.stdout}\n${out.stderr}`;
    const refused = text.split("\n").filter((l) => l.includes("register.js:") || l.includes("modules.."));
    expect(refused, refused.join("\n")).toEqual([]);
    expect(text).toContain("./register.js hooks:");
  });
});
