// Build step: copy the Claude Code plugin (../../plugin) into the package as claude-plugin/, so
// `peerlink setup` can install it from the npm package (no git clone, same version as the CLI).
// Also the "commands anywhere" prompt filter (../../plugin-anywhere) as plugin-anywhere/.
import { cpSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const [from, to] of [
  ["plugin", "claude-plugin"],
  ["plugin-anywhere", "plugin-anywhere"],
]) {
  const src = path.resolve(pkg, "../..", from);
  const dst = path.join(pkg, to);
  rmSync(dst, { recursive: true, force: true });
  cpSync(src, dst, { recursive: true, filter: (p) => !p.endsWith(".d.mts") });
  console.log(`${to}: copied from ${from}/`);
}
