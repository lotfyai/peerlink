// Runs when the package is packed (prepack), not at each build: the tests compare the normal texts.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// A build that the tests made is never packed: its test switch can give a strong row. Build again, the normal way.
if (existsSync(path.join(pkg, "dist", "TEST-BUILD"))) {
  console.log("dist is a test build: building again before the package is packed");
  const env = { ...process.env };
  delete env.PEERLINK_TEST_BUILD;
  const win = process.platform === "win32";
  execFileSync(path.join(pkg, "node_modules/.bin", win ? "tsup.cmd" : "tsup"), [], { cwd: pkg, stdio: "inherit", shell: win, env });
  execFileSync(process.execPath, [path.join(pkg, "scripts/third-party-licenses.mjs")], { cwd: pkg, stdio: "inherit", env });
  execFileSync(process.execPath, [path.join(pkg, "scripts/copy-plugin.mjs")], { cwd: pkg, stdio: "inherit", env });
  if (existsSync(path.join(pkg, "dist", "TEST-BUILD"))) throw new Error("dist is still a test build; run `pnpm build` and pack again");
}
const { version } = JSON.parse(readFileSync(path.join(pkg, "package.json"), "utf8"));
// The one line that installs or updates peerlink names the tag of this version's kind (src/version.ts setupLine): a test
// version (with a dash) is under the npm tag next, so the people a tester invites get the same version; a release is
// under latest. A text that still names the line without a tag gets the tag here (with no tag, npx can start an older
// copy that it keeps).
const tag = version.includes("-") ? "next" : "latest";
const texts = (p) => (statSync(p).isDirectory() ? readdirSync(p).flatMap((f) => texts(path.join(p, f))) : /\.(js|mjs|sh|md|json)$/.test(p) ? [p] : []);
for (const f of ["dist", "claude-plugin", "plugin-anywhere"].flatMap((d) => (existsSync(path.join(pkg, d)) ? texts(path.join(pkg, d)) : []))) {
  const before = readFileSync(f, "utf8");
  const after = before.replaceAll("npx -y peerlink-cli setup", `npx -y peerlink-cli@${tag} setup`).replaceAll("npx -y ${PKG_NAME} setup", `npx -y \${PKG_NAME}@${tag} setup`);
  if (after !== before) writeFileSync(f, after);
}
console.log(`${version}: setup commands name peerlink-cli@${tag}`);
