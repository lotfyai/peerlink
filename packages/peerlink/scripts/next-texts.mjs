// Runs when the package is packed (prepack), not at each build: the tests compare the normal texts.
// A test version (with a dash) is under the npm tag next: every setup command in its texts names that
// tag, so the people a tester invites get the same version (npm's latest is the older release).
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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
