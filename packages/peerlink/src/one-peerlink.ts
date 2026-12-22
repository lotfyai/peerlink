// Two programs named peerlink on one computer: the launcher that setup writes (it starts ~/.peerlink/app/<version>), and
// the program of a global npm install (npm install -g peerlink-cli). A terminal starts the first one on PATH. Here: what
// each one is and which version it has (read from its files, never started), the one command that leaves one version,
// and `peerlink setup` / `peerlink update` from the installed copy: they start the newest code, never this copy's own
// setup (an older launcher that stands first on PATH would else set the old version up again).
import { readJson } from "./fsutil.ts";
import { newestVersion } from "./update-check.ts";
import { spawn } from "node:child_process";
import { promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { appsDir, isOwnLauncher, packageRoot, readRecord } from "./install.ts";
import { startable } from "./program.ts";
import { TEST_BUILD } from "./test-build.ts";
import { PACKAGE_URL, SETUP_LINE, VERSION, olderRelease, packageOf, setupLine } from "./version.ts";

const WIN = process.platform === "win32";

export type ProgramKind = "launcher" | "npm" | "other";

export interface Program {
  /** The file that a terminal finds. */
  file: string;
  /** "launcher": the command that setup writes; "npm": a global npm install of peerlink-cli; "other": another program. */
  kind: ProgramKind;
  /** The peerlink folder that it starts (it has package.json), or null. */
  root: string | null;
  /** Its version, or null: not known. */
  version: string | null;
}

/** The folders that npx and npm scripts put on PATH for one run: never a program of this computer. */
const ONE_RUN = /[\\/]node_modules[\\/]\.bin[\\/]?$|[\\/]_npx[\\/]/;
/** The folder of an npm install of the package, in a path. */
const NPM_COPY = /^(.*[\\/]node_modules[\\/]peerlink-cli)(?:[\\/]|$)/;

const real = (f: string): string => {
  try {
    return realpathSync(f);
  } catch {
    return path.resolve(f);
  }
};

/** The tests: the folders of this computer's own peerlink programs are not seen (vitest.config.ts). Never in a published build. */
const testSkips = (): Set<string> =>
  new Set(TEST_BUILD && process.env.PEERLINK_TEST_OTHER_DIRS ? process.env.PEERLINK_TEST_OTHER_DIRS.split(path.delimiter).filter(Boolean).map((d) => path.resolve(d)) : []);

/** The names that a terminal runs for the word peerlink in one folder. Windows: the .cmd first (npm and setup write it). */
const NAMES = (windows: boolean): string[] => (windows ? ["peerlink.cmd", "peerlink.exe", "peerlink.bat", "peerlink.com", "peerlink.ps1"] : ["peerlink"]);

async function head(file: string): Promise<string> {
  const fh = await fs.open(file, "r").catch(() => null);
  if (!fh) return "";
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(4096), 0, 4096, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    await fh.close();
  }
}

/** The version of a peerlink folder: its package.json, else the name of the folder (app/<version>). */
async function versionIn(root: string): Promise<string | null> {
  const v = await fs.readFile(path.join(root, "package.json"), "utf8").then(
    (t) => (JSON.parse(t) as { version?: unknown }).version,
    () => undefined,
  );
  if (typeof v === "string" && /^\d+\.\d+\.\d+/.test(v)) return v;
  const name = path.basename(root);
  return /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(name) ? name : null;
}

/** A path from a .cmd file: %~dp0 is the folder of the file, %NAME% a variable, %% one sign. */
function cmdPathOf(text: string, file: string, env: NodeJS.ProcessEnv): string {
  const at = text
    .replace(/%~?dp0%?\\?/gi, `${path.dirname(file)}${path.sep}`)
    .replace(/%(\w+)%/g, (all, name: string) => env[name] ?? env[Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase()) ?? ""] ?? all)
    .replaceAll("%%", "%");
  // (Read on macOS or Linux, in the tests of the Windows forms: one kind of slash.)
  return path.sep === "/" ? at.replaceAll("\\", "/") : at;
}

/** The peerlink folder that a launcher of setup starts (all forms: sh, .cmd, the sh script for Git Bash), or null. */
async function launcherRoot(text: string, file: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const app = /^APP='(.*)'$/m.exec(text)?.[1];
  if (app !== undefined) return app.replaceAll("'\\''", "'");
  const twin = /^exec '[^']*' '(.*)\/dist\/cli\.js' "\$@"$/m.exec(text)?.[1];
  if (twin !== undefined) return twin.replaceAll("'\\''", "'");
  const cmd = /"([^"]+?)[\\/]dist[\\/]cli\.js"/.exec(text)?.[1];
  if (cmd !== undefined) return cmdPathOf(cmd, file, env);
  // Another peerlink folder (PEERLINK_HOME): the .cmd starts the hook shim there, and that folder's record names the copy.
  const shim = /"([^"]+?)[\\/]bin[\\/]peerlink-hook\.mjs"/.exec(text)?.[1];
  if (shim === undefined) return null;
  const rec = await fs.readFile(path.join(cmdPathOf(shim, file, env), "install.json"), "utf8").then((t) => JSON.parse(t) as { app?: unknown }, () => null);
  return typeof rec?.app === "string" ? rec.app : null;
}

/** What a file named peerlink is: read, never started (all forms of macOS, Linux and Windows). */
export async function programAt(file: string, env: NodeJS.ProcessEnv = process.env): Promise<Program> {
  const linked = NPM_COPY.exec(real(file))?.[1];
  if (linked) return { file, kind: "npm", root: linked, version: await versionIn(linked) };
  const text = await head(file);
  if (isOwnLauncher(text)) {
    const root = await launcherRoot(text, file, env);
    return { file, kind: "launcher", root, version: root ? await versionIn(root) : null };
  }
  // The small scripts of npm (Windows: peerlink.cmd, peerlink.ps1, and an sh script): "%dp0%\node_modules\peerlink-cli\...".
  const shim = /([^"'\s]*node_modules[\\/]peerlink-cli)[\\/]/.exec(text)?.[1];
  if (shim) {
    const at = cmdPathOf(shim.replace(/^\$basedir[\\/]/, `${path.dirname(file)}${path.sep}`), file, env);
    const root = path.isAbsolute(at) ? at : path.join(path.dirname(file), at);
    return { file, kind: "npm", root, version: await versionIn(root) };
  }
  return { file, kind: "other", root: null, version: null };
}

/** Every program named peerlink on PATH, in the order a terminal tries them (one in each folder). */
export async function peerlinkPrograms(env: NodeJS.ProcessEnv = process.env, windows = WIN): Promise<Program[]> {
  const out: Program[] = [];
  const seen = new Set<string>();
  for (const raw of (env.PATH ?? env.Path ?? "").split(windows ? ";" : path.delimiter)) {
    const dir = raw.replace(/^"(.*)"$/, "$1");
    if (!dir || !path.isAbsolute(dir) || ONE_RUN.test(dir) || testSkips().has(path.resolve(dir))) continue;
    const key = windows ? path.resolve(dir).toLowerCase() : path.resolve(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const name of NAMES(windows)) {
      const f = path.join(dir, name);
      if (!(await fs.stat(f).then((s) => s.isFile(), () => false))) continue;
      // (macOS and Linux: a file that cannot run is no program.)
      if (!windows && !(await fs.access(f, fs.constants.X_OK).then(() => true, () => false))) continue;
      out.push(await programAt(f, env));
      break;
    }
  }
  return out;
}

/** The copy that runs now: the one that setup installed, a global npm install, or another one (npx, a project, the tests). */
export function selfKind(root = packageRoot()): ProgramKind | "npx" {
  const r = real(root);
  if (r.startsWith(`${real(appsDir())}${path.sep}`)) return "launcher";
  return NPM_COPY.test(r) && !/[\\/]_npx[\\/]/.test(r) ? "npm" : "npx";
}

const isSelf = (p: Program, root = packageRoot()): boolean => p.root !== null && real(p.root) === real(root);

const quoted = (file: string): string => (/[\s"'$&()]/.test(file) ? `"${file}"` : file);

/**
 * The one command that leaves one version of two: an npm install that is the older one goes (npm uninstall); else the
 * launcher gets the newer version (setup of exactly that version); two launchers: the older file goes.
 */
export function oneVersionFix(other: Program & { version: string }, ref: { version: string; kind: ProgramKind | "npx"; file?: string | null }, windows = WIN): string {
  const otherNewer = olderRelease(ref.version, other.version);
  const older = otherNewer ? { kind: ref.kind, file: ref.file ?? null } : { kind: other.kind, file: other.file };
  const newer = otherNewer ? { kind: other.kind, version: other.version } : { kind: ref.kind, version: ref.version };
  if (older.kind === "npm") return "npm uninstall -g peerlink-cli";
  if (newer.kind === "npm" || newer.kind === "npx" || !older.file) return setupLine(newer.version);
  return `${windows ? "del" : "rm"} ${quoted(older.file)}`;
}

/** One line about another peerlink with another version: where it is, and the one command. `first`: a terminal starts it first. */
export function otherVersionLine(other: Program & { version: string }, ref: { version: string; kind: ProgramKind | "npx"; file?: string | null }, first: boolean, windows = WIN): string {
  const where = `${other.version} at ${other.file}${other.kind === "npm" ? " (an npm install)" : ""}`;
  const fix = oneVersionFix(other, ref, windows);
  return first
    ? `Your terminal starts another peerlink first: ${where}. This one is ${ref.version}. To keep one version, run: ${fix}`
    : `Another peerlink is on this computer: ${where}. This one is ${ref.version}. To keep one version, run: ${fix}`;
}

/** Another program (not peerlink) that a terminal starts for the word peerlink. */
export const foreignFirstLine = (file: string): string =>
  `Your terminal starts another program named peerlink first: ${file}. Move or delete it, or put peerlink's command in another folder: PEERLINK_BIN_DIR=<folder> ${SETUP_LINE}`;

/**
 * The first problem with the programs named peerlink on PATH, as one line, or null. `ref`: the peerlink that should
 * answer (its file, when it is on PATH, is not "another" one). A program with the same version is no problem.
 */
export function programsProblem(programs: Program[], ref: { version: string; kind: ProgramKind | "npx"; file?: string | null; root?: string | null }, windows = WIN): string | null {
  const same = (p: Program): boolean =>
    (ref.file != null && path.resolve(p.file) === path.resolve(ref.file)) || (ref.root != null && p.root !== null && real(p.root) === real(ref.root));
  for (const [i, p] of programs.entries()) {
    if (same(p)) continue;
    // (npm's copy starts this installed version itself: one peerlink answers, whatever a terminal finds first.)
    if (ref.kind === "launcher" && startsTheInstalled(p, ref.version)) continue;
    if (p.kind === "other") {
      if (i === 0) return foreignFirstLine(p.file);
      continue;
    }
    if (p.version && p.version !== ref.version) return otherVersionLine(p as Program & { version: string }, ref, i === 0, windows);
  }
  return null;
}

/** `peerlink --version`: another peerlink with another version on PATH, in one line, or null. */
export async function versionNote(): Promise<string | null> {
  const programs = await peerlinkPrograms();
  const kind = selfKind();
  const mine = programs.find((p) => isSelf(p));
  return programsProblem(programs, { version: VERSION, kind, file: mine?.file ?? (kind === "launcher" ? ((await readRecord())?.launcher ?? null) : null), root: packageRoot() });
}

/**
 * From this version on, the program of a global npm install starts the version that setup installed, when that one is
 * newer (startInstalled). An npm copy from before it needs its own line (programsProblem).
 */
const STARTS_INSTALLED = "0.3.6";
/** Is this the program of a global npm install that starts the installed version (`version`) in its place? */
export const startsTheInstalled = (p: Program, version: string): boolean =>
  p.kind === "npm" && p.version !== null && olderRelease(p.version, version) && !olderRelease(p.version, STARTS_INSTALLED);

/**
 * `npm i -g peerlink-cli`, `peerlink setup`, and later `peerlink update`: the update installs the new version in
 * peerlink's own folder, and a terminal still finds npm's copy, which is the old one now. So that copy starts the
 * installed version, in this process and with the same words: the person has nothing to repair and nothing to uninstall.
 * null: this copy is no npm install, or nothing newer is installed. Else the file to start.
 */
export async function installedInstead(root = packageRoot()): Promise<string | null> {
  if (process.env.PEERLINK_HANDED_OVER === "1" || selfKind(root) !== "npm") return null;
  const app = (await readRecord())?.app;
  if (!app || selfKind(app) !== "launcher") return null;
  const version = await versionIn(app);
  const file = path.join(app, "dist", "cli.js");
  if (!version || !olderRelease(VERSION, version) || !(await fs.stat(file).then((s) => s.isFile(), () => false))) return null;
  return file;
}

/**
 * Did npx start this copy from the website's address with no version? npx keeps one copy for each address
 * (<cache>/_npx/<key>/node_modules/peerlink-cli) and never asks again, so this copy can be an old one.
 */
async function keptByNpx(root: string): Promise<boolean> {
  const cache = /^(.*[\\/]_npx[\\/][^\\/]+)[\\/]node_modules[\\/]peerlink-cli$/.exec(real(root))?.[1];
  if (!cache) return false;
  const p = (await readJson(path.join(cache, "package.json")).catch(() => null)) as { dependencies?: Record<string, unknown> } | null;
  const spec = p?.dependencies?.["peerlink-cli"];
  return typeof spec === "string" && [PACKAGE_URL, `${PACKAGE_URL}/`, `${PACKAGE_URL}/latest`].includes(spec);
}

/** The newest peerlink on PATH that is newer than this copy, or null. */
async function newerOnPath(): Promise<Program | null> {
  const newer = (await peerlinkPrograms()).filter((p): p is Program & { version: string; root: string } => p.kind !== "other" && p.root !== null && p.version !== null && !isSelf(p) && olderRelease(VERSION, p.version));
  return newer.sort((a, b) => (olderRelease(a.version, b.version) ? 1 : -1))[0] ?? null;
}

/**
 * `peerlink setup` from the copy that setup installed (the launcher), and `peerlink update` from any copy that stays on
 * this computer: the newest code does the setup. A newer peerlink on PATH (just installed with npm), else the newest
 * version of the website, by its own address; the other words go with it. So does the setup line of the website
 * (SETUP_LINE) when npx starts the old copy that it keeps for that address. true: it ran (its exit code is this one's).
 */
export async function handOver(word: "setup" | "update", rest: string[], root = packageRoot()): Promise<boolean> {
  if (process.env.PEERLINK_HANDED_OVER === "1") return false;
  const kind = selfKind(root);
  const kept = kind === "npx" && (await keptByNpx(root));
  // Another npx copy (an address or a tag with a version), or a project's own copy: it is the code that the person chose. A
  // global npm install: its setup is the version that the person installed.
  if (kind === "npx" ? !kept : word === "setup" && kind !== "launcher") return false;
  const newer = kept ? null : await newerOnPath();
  // The newest version of this kind, asked now: never a hand-over to an OLDER version (a test build would go back: the tour
  // of 2026-12-19). Not newer, or no answer: this copy does the setup. Newer: exactly that version.
  const newest = newer ? "unknown" : await newestVersion(Date.now(), fetch, true).catch(() => "unknown" as const);
  if (!newer && (newest === "unknown" || !olderRelease(VERSION, newest))) {
    if (newest === "unknown" && word === "update" && process.stdout.isTTY) process.stdout.write(`\n  The newest version is not known now, so this peerlink ${VERSION} does the setup\n`);
    return false;
  }
  const [file, args] = newer
    ? [process.execPath, [path.join(newer.root!, "dist", "cli.js"), "setup", ...rest]]
    : [process.env.PEERLINK_NPX || "npx", ["-y", packageOf(newest), "setup", ...rest]];
  if (process.stdout.isTTY) process.stdout.write(newer ? `\n  The newer peerlink ${newer.version} on this computer does the setup\n` : `\n  Getting the newest peerlink, ${newest}\n`);
  let start: { file: string; args: string[] };
  try {
    start = newer ? { file, args } : startable(file, args);
  } catch {
    start = { file, args };
  }
  const code = await new Promise<number>((resolve) => {
    const c = spawn(start.file, start.args, { stdio: "inherit", env: { ...process.env, PEERLINK_HANDED_OVER: "1" }, windowsHide: false });
    // Ctrl+C reaches both: the setup that runs ends itself, and this one waits for it.
    const quiet = (): void => {};
    process.on("SIGINT", quiet);
    c.on("error", () => {
      process.off("SIGINT", quiet);
      process.stderr.write("peerlink: npx was not found\n\n  To fix it: install Node.js 20 or newer from https://nodejs.org\n");
      resolve(1);
    });
    c.on("exit", (n, signal) => {
      process.off("SIGINT", quiet);
      resolve(n ?? (signal === "SIGINT" ? 130 : 1));
    });
  });
  process.exitCode = code;
  return true;
}
