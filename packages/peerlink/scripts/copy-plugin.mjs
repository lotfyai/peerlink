// Build step: copy the Claude Code plugin (../../plugin) into the package as claude-plugin/, so
// `peerlink setup` can install it from the npm package (no git clone, same version as the CLI).
import { cpSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.resolve(pkg, "../../plugin");
const dst = path.join(pkg, "claude-plugin");
rmSync(dst, { recursive: true, force: true });
cpSync(src, dst, { recursive: true, filter: (p) => !p.endsWith(".d.mts") });
console.log("claude-plugin: copied from plugin/");
