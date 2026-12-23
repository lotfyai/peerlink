#!/usr/bin/env node
// Writes a new version in every file that carries it (docs/RELEASING.md, step 1):  node scripts/set-version.mjs 0.3.11
// Only in the known places; then it names every other line that still has the old version, for a person to read.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const next = process.argv[2] ?? "";
if (!/^\d+\.\d+\.\d+(-[a-z]+\.\d+)?$/.test(next)) {
  console.error("usage: node scripts/set-version.mjs <version>, for example 0.3.11");
  process.exit(2);
}
const old = JSON.parse(readFileSync(path.join(ROOT, "packages/peerlink/package.json"), "utf8")).version;
/** File, and the text around the version in it ({v}: the version). */
const PLACES = [
  ...["peerlink", "protocol", "relay", "chat"].map((p) => [`packages/${p}/package.json`, '"version": "{v}"']),
  ["packages/peerlink/src/version.ts", 'VERSION = "{v}"'],
  ["packages/relay/src/index.ts", 'VERSION = "{v}"'],
  ["packages/chat/src/mcp.ts", 'VERSION = "{v}"'],
  ["plugin/.claude-plugin/plugin.json", '"version": "{v}"'],
  ["plugin/.mcp.json", "peerlink-cli-{v}.tgz"],
  [".claude-plugin/marketplace.json", '"v{v}"'],
  ["docs/CODING-AGENTS.md", "peerlink-cli-{v}.tgz"],
  ["docs/GUIDE.md", "peerlink-cli-{v}.tgz"],
  ["packages/peerlink/test/slash-commands.test.ts", "peerlink-cli-{v}.tgz"],
];
for (const [file, text] of PLACES) {
  const at = path.join(ROOT, file);
  const s = readFileSync(at, "utf8");
  if (!s.includes(text.replace("{v}", old))) {
    if (s.includes(text.replace("{v}", next))) continue;
    console.error(`${file}: "${text.replace("{v}", old)}" is not there. Nothing more was changed.`);
    process.exit(1);
  }
  writeFileSync(at, s.replaceAll(text.replace("{v}", old), text.replace("{v}", next)));
}
console.log(`${old} -> ${next}: ${PLACES.length} files`);
let rest = "";
try {
  rest = execFileSync("git", ["grep", "-n", "-F", old, "--", ":!CHANGELOG.md", ":!pnpm-lock.yaml"], { cwd: ROOT, encoding: "utf8" });
} catch {
  /* git grep ends with 1 when nothing is found */
}
if (rest && old !== next) console.log(`These lines still have ${old} (often a remark about that version, and then right):\n${rest.split("\n").map((l) => l.slice(0, 160)).join("\n")}`);
if (!readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8").includes(`## ${next}\n`)) console.log(`CHANGELOG.md has no "## ${next}" yet.`);
