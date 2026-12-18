// Build the CLI and the relay bundle once before the tests.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { COLLECT, SCREENS_THAT_FILES_IN_MESSAGES_REMOVES, SHAPE_LOG } from "./shape-log.ts";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const PKG = path.resolve(here, "../..");
export const RELAY = path.resolve(PKG, "../relay");

export default function setup(): () => void {
  rmSync(SHAPE_LOG, { force: true });
  // The same build as `pnpm build`: the bundle, the bundled packages' licenses, the plugin copy.
  // Windows: the .bin entry is a .cmd file, which Node runs only through a shell.
  const win = process.platform === "win32";
  // (A test build: its test switch for open access may give the row "Always allow". The file TEST-BUILD marks it, so
  // that it is never packed: scripts/next-texts.mjs builds again when it finds the mark.)
  execFileSync(path.join(PKG, "node_modules/.bin", win ? "tsup.cmd" : "tsup"), [], { cwd: PKG, stdio: "ignore", shell: win, env: { ...process.env, PEERLINK_TEST_BUILD: "1" } });
  writeFileSync(path.join(PKG, "dist", "TEST-BUILD"), "This build was made by the tests. It must not be published: run `pnpm build`.\n");
  execFileSync(process.execPath, [path.join(PKG, "scripts/third-party-licenses.mjs")], { cwd: PKG, stdio: "ignore" });
  execFileSync(process.execPath, [path.join(PKG, "scripts/copy-plugin.mjs")], { cwd: PKG, stdio: "ignore" });
  return shapeGate;
}

/**
 * The gate of the owner's rule "short screens" (src/screen-gate.ts): every screen that the tests showed and that broke the
 * rule is in SHAPE_LOG. "collect" (PEERLINK_SHAPE=collect) writes the list beside it, one screen each, and passes.
 */
function shapeGate(): void {
  const seen = new Map<string, { origin: string; kind: string | null; why: string[]; text: string; at: string[] }>();
  for (const line of existsSync(SHAPE_LOG) ? readFileSync(SHAPE_LOG, "utf8").split("\n").filter(Boolean) : []) {
    try {
      const x = JSON.parse(line);
      if (!seen.has(x.text)) seen.set(x.text, x);
    } catch {
      /* a line cut by a killed process */
    }
  }
  // The screens of the file commands that another branch removes: listed, never silent (shape-log.ts).
  const listed = SCREENS_THAT_FILES_IN_MESSAGES_REMOVES;
  const used = new Set<RegExp>();
  for (const [text, x] of seen) {
    const r = listed.find((p) => p.test(x.text));
    if (!r) continue;
    used.add(r);
    seen.delete(text);
  }
  // A complete run (no test files named on the command line): each listed screen must still be there.
  const complete = !process.argv.slice(process.argv.indexOf("run") + 1).some((a) => !a.startsWith("-") && /test|\.ts$/.test(a));
  const stale = complete && process.argv.includes("run") ? listed.filter((p) => !used.has(p)) : [];
  if (stale.length) console.log(`screen gate: listed screens not produced any more: ${stale.join(", ")}`);
  if (stale.length && !COLLECT) throw new Error(`These screens are not produced any more: take them out of SCREENS_THAT_FILES_IN_MESSAGES_REMOVES (test/fixtures/shape-log.ts): ${stale.join(", ")}`);
  if (!seen.size) return;
  const list = [...seen.values()].map((x) => `--- ${x.origin}${x.kind ? ` (${x.kind})` : ""}: ${x.why.join("; ")}\n${x.at.join("\n")}\n${x.text}\n`).join("\n");
  writeFileSync(`${SHAPE_LOG}.txt`, list);
  if (COLLECT) return;
  throw new Error(`${seen.size} screens break the rule of a screen (src/screen-gate.ts). The list: ${SHAPE_LOG}.txt\n\n${list.slice(0, 4000)}`);
}
