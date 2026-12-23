#!/usr/bin/env node
// The whole test suite in groups that run at the same time on GitHub (.github/workflows/ci.yml): most of a test's time is
// waiting, so 13 small jobs need 2 to 3 minutes where one job needed 26.
//   node scripts/test-group.mjs 3        runs group 3
//   node scripts/test-group.mjs list     the files and the expected seconds of each group
//   node scripts/test-group.mjs times <log of a run ...>   writes scripts/test-times.json from the logs of GitHub jobs
// Every *.test.ts file of the packages is in exactly one group: the lists come from the folders, never from a hand-made
// list. A new file with no known time counts as 10 seconds. A group fails when a file of it did not run.
import { readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TIMES = path.join(ROOT, "scripts", "test-times.json");
/** Package folder, its number of groups, and how its files run. (Three files at a time made a 4-core runner so busy that timings failed.) */
const PARTS = [
  { packages: ["peerlink"], groups: 11, args: ["--fileParallelism", "--maxWorkers=2"] },
  { packages: ["relay", "chat", "protocol"], groups: 2, args: ["--maxWorkers=1"] },
];
export const GROUPS = PARTS.reduce((n, p) => n + p.groups, 0);

const filesOf = (pkg) => readdirSync(path.join(ROOT, "packages", pkg, "test"), { recursive: true }).map(String).filter((f) => f.endsWith(".test.ts")).map((f) => `test/${f.split(path.sep).join("/")}`).sort();

/** The groups: the longest file first, each into the group with the least work so far. */
export function groups() {
  let times = {};
  try {
    times = JSON.parse(readFileSync(TIMES, "utf8"));
  } catch {
    /* no times known: every file counts the same */
  }
  const all = [];
  for (const part of PARTS) {
    const mine = Array.from({ length: part.groups }, () => ({ args: part.args, seconds: 0, files: [] }));
    const files = part.packages.flatMap((pkg) => filesOf(pkg).map((file) => ({ pkg, file, s: times[`${pkg}/${file}`] ?? 10 })));
    for (const f of files.sort((a, b) => b.s - a.s || (a.file < b.file ? -1 : 1))) {
      const g = mine.reduce((a, b) => (b.seconds < a.seconds ? b : a));
      g.files.push(f);
      g.seconds += f.s;
    }
    all.push(...mine);
  }
  return all;
}

function run(n) {
  const g = groups()[n - 1];
  if (!g) throw new Error(`there is no group ${n}: 1 to ${GROUPS}`);
  let bad = 0;
  for (const pkg of new Set(g.files.map((f) => f.pkg))) {
    const files = g.files.filter((f) => f.pkg === pkg).map((f) => f.file);
    const out = path.join(os.tmpdir(), `test-group-${process.pid}-${pkg}.json`);
    console.log(`\n${pkg}: ${files.length} files`);
    const cwd = path.join(ROOT, "packages", pkg);
    const r = spawnSync("pnpm", ["exec", "vitest", "run", ...g.args, "--reporter=default", "--reporter=json", `--outputFile.json=${out}`, ...files], { cwd, stdio: "inherit" });
    if (r.status !== 0) bad = 1;
    // vitest leaves out a name that it does not find, with no word. So count what ran.
    let ran = [];
    try {
      ran = JSON.parse(readFileSync(out, "utf8")).testResults.map((t) => path.relative(cwd, t.name).split(path.sep).join("/"));
    } catch {
      /* no result file: the run failed before its first test */
    }
    rmSync(out, { force: true });
    const missing = files.filter((f) => !ran.includes(f));
    if (missing.length) {
      console.error(`${pkg}: these files did not run: ${missing.join(", ")}`);
      bad = 1;
    }
  }
  return bad;
}

/** Seconds of each file, from the lines "✓ test/x.test.ts (3 tests) 1234ms" behind a line "relay: 5 files". */
function times(logs) {
  const out = {};
  for (const log of logs) {
    let pkg = null;
    for (const raw of readFileSync(log, "utf8").split("\n")) {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, "").replace(/^(?:[^\t]*\t){0,2}?\d{4}-\d\d-\d\dT[\d:.]+Z /, "").replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "");
      pkg = /^(\w+): \d+ files$/.exec(line.trim())?.[1] ?? pkg;
      const m = /^\s*[✓❯] (test\/\S+\.test\.ts) \([^)]*\)\s+(\d+)ms/.exec(line);
      if (m && pkg) out[`${pkg}/${m[1]}`] = Math.max(1, Math.round(Number(m[2]) / 1000));
    }
  }
  // (A file of 1 or 2 seconds is not worth a line; without one it would count as 10, so all are kept.)
  writeFileSync(TIMES, `${JSON.stringify(Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1))), null, 1)}\n`);
  return Object.keys(out).length;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [what, ...rest] = process.argv.slice(2);
  if (what === "list") groups().forEach((g, i) => console.log(`${i + 1}: ${g.seconds} s of tests, ${g.files.length} files: ${g.files.slice(0, 4).map((f) => `${f.pkg}/${path.basename(f.file, ".test.ts")} ${f.s}`).join(", ")} ...`));
  else if (what === "times" && rest.length) console.log(`${times(rest)} files`);
  else if (/^\d+$/.test(what ?? "")) process.exit(run(Number(what)));
  else {
    console.error("usage: node scripts/test-group.mjs <group number> | list | times <log ...>");
    process.exit(2);
  }
}
