#!/usr/bin/env node
// After `tsup`: list every third-party package bundled into dist (from esbuild's metafile) with its
// version and license text, in dist/THIRD_PARTY_LICENSES.txt. Then remove the metafile, so it is
// not published. Fails when a bundled package has no license file, so nothing ships unattributed.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(pkgDir, "dist");
const metaFile = path.join(dist, "metafile-esm.json");
const meta = JSON.parse(readFileSync(metaFile, "utf8"));

const dirs = new Set();
for (const input of Object.keys(meta.inputs)) {
  const abs = path.resolve(pkgDir, input);
  const i = abs.lastIndexOf(`${path.sep}node_modules${path.sep}`);
  if (i < 0) continue;
  const rest = abs.slice(i + "/node_modules/".length).split(path.sep);
  const name = rest[0].startsWith("@") ? `${rest[0]}${path.sep}${rest[1]}` : rest[0];
  dirs.add(path.join(abs.slice(0, i), "node_modules", name));
}

const own = new Set(["@peerlink/protocol"]);
const out = [];
for (const dir of [...dirs].sort()) {
  const pj = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  if (own.has(pj.name)) continue;
  const lic = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(f));
  if (!lic) throw new Error(`${pj.name}@${pj.version}: no license file to ship`);
  out.push(`${"=".repeat(72)}\n${pj.name}@${pj.version} (${pj.license ?? "see below"})\n${"=".repeat(72)}\n\n${readFileSync(path.join(dir, lic), "utf8").trim()}\n`);
}
writeFileSync(
  path.join(dist, "THIRD_PARTY_LICENSES.txt"),
  `peerlink-cli bundles these packages at the versions in pnpm-lock.yaml.\n\n${out.join("\n")}`,
);
rmSync(metaFile);
if (existsSync(metaFile)) throw new Error("metafile still there");
console.log(`THIRD_PARTY_LICENSES.txt: ${out.length} packages`);
