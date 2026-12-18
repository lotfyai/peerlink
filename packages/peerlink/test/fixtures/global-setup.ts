// Build the CLI and the relay bundle once before the tests.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const PKG = path.resolve(here, "../..");
export const RELAY = path.resolve(PKG, "../relay");

export default function setup(): void {
  // The same build as `pnpm build`: the bundle, the bundled packages' licenses, the plugin copy.
  // Windows: the .bin entry is a .cmd file, which Node runs only through a shell.
  const win = process.platform === "win32";
  // (A test build: its test switch for open access may give the row "Always allow". The file TEST-BUILD marks it, so
  // that it is never packed: scripts/next-texts.mjs builds again when it finds the mark.)
  execFileSync(path.join(PKG, "node_modules/.bin", win ? "tsup.cmd" : "tsup"), [], { cwd: PKG, stdio: "ignore", shell: win, env: { ...process.env, PEERLINK_TEST_BUILD: "1" } });
  writeFileSync(path.join(PKG, "dist", "TEST-BUILD"), "This build was made by the tests. It must not be published: run `pnpm build`.\n");
  execFileSync(process.execPath, [path.join(PKG, "scripts/third-party-licenses.mjs")], { cwd: PKG, stdio: "ignore" });
  execFileSync(process.execPath, [path.join(PKG, "scripts/copy-plugin.mjs")], { cwd: PKG, stdio: "ignore" });

}
