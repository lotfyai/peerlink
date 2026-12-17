// Build step: copy the Claude Code plugin (../../plugin) into the package as claude-plugin/, so
// `peerlink setup` can install it from the npm package (no git clone, same version as the CLI).
// Also the "commands anywhere" prompt filter (../../plugin-anywhere) as plugin-anywhere/.
import { cpSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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

// A test version (with a dash) is under the npm tag next: every setup command in its texts names that
// tag, so the people a tester invites get the same version (npm's latest is the older release).
const { version } = JSON.parse(readFileSync(path.join(pkg, "package.json"), "utf8"));
if (version.includes("-")) {
  const texts = (p) => (statSync(p).isDirectory() ? readdirSync(p).flatMap((f) => texts(path.join(p, f))) : /\.(js|mjs|sh|md|json)$/.test(p) ? [p] : []);
  for (const f of ["dist", "claude-plugin", "plugin-anywhere"].flatMap((d) => texts(path.join(pkg, d)))) {
    const before = readFileSync(f, "utf8");
    const after = before.replaceAll("npx -y peerlink-cli setup", "npx -y peerlink-cli@next setup").replaceAll("npx -y ${PKG_NAME} setup", "npx -y ${PKG_NAME}@next setup");
    if (after !== before) writeFileSync(f, after);
  }
  console.log(`${version}: setup commands name peerlink-cli@next`);
}
