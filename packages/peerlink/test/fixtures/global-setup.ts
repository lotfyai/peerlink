// Build the CLI and the relay bundle once before the tests.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const PKG = path.resolve(here, "../..");
export const RELAY = path.resolve(PKG, "../relay");

export default function setup(): void {
  // The same build as `pnpm build`: the bundle, then the bundled packages' licenses.
  // Windows: the .bin entry is a .cmd file, which Node runs only through a shell.
  const win = process.platform === "win32";
  execFileSync(path.join(PKG, "node_modules/.bin", win ? "tsup.cmd" : "tsup"), [], { cwd: PKG, stdio: "ignore", shell: win });
  execFileSync(process.execPath, [path.join(PKG, "scripts/third-party-licenses.mjs")], { cwd: PKG, stdio: "ignore" });

}
