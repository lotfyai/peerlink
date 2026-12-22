import { TEST_BUILD } from "./test-build.ts";
import { randomBytes } from "node:crypto";
import { promises as fs, constants as fsc } from "node:fs";
import os from "node:os";
import path from "node:path";

/** ~/.peerlink, or PEERLINK_HOME (useful for tests and for two identities on one machine). */
export function peerlinkHome(): string {
  return oneSpelling(process.env.PEERLINK_HOME || path.join(os.homedir(), ".peerlink"));
}

/**
 * Windows: "C:\\Users\\sara/.peerlink" and "c:\\Users\\sara\\.peerlink\\" are one folder, and the name of the keys in the password
 * store is made from this text: it must always be the same. Elsewhere a full path stays as typed.
 */
export function oneSpelling(dir: string, windows = process.platform === "win32"): string {
  if (!windows) return dir;
  const full = path.win32.resolve(dir).replace(/(?<!:)\\+$/, "");
  return /^[a-z]:/.test(full) ? full.charAt(0).toUpperCase() + full.slice(1) : full;
}

/**
 * The command line calls this once: a PEERLINK_HOME with "~" or a relative path becomes a full path, because
 * setup writes it into files that run in other folders. A full path stays exactly as typed (the name of
 * the keychain item is made from it).
 */
export function fullHomePath(): void {
  const h = process.env.PEERLINK_HOME;
  if (!h || path.isAbsolute(h)) return;
  process.env.PEERLINK_HOME = /^~(?=$|[\\/])/.test(h) ? path.join(os.homedir(), h.slice(1)) : path.resolve(h);
}

/** A number from the environment; a value that is not a number (or is negative) gives the default. */
/**
 * A number that only the tests may set (the limits and times of the background service, the budget of wakes). In every
 * other build, so in every published one, it is the fixed number (src/test-build.ts): an environment variable never moves
 * a limit there.
 */
export function testNumber(name: string, fallback: number): number {
  return TEST_BUILD ? envNumber(name, fallback) : fallback;
}

export function envNumber(name: string, fallback: number): number {
  const v = process.env[name]?.trim();
  const n = Number(v);
  return v && Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Is this process running? (Another user's process counts as running.) */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function ensureHome(): Promise<string> {
  const dir = peerlinkHome();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700).catch(() => {});
  return dir;
}

export function homeFile(name: string): string {
  return path.join(peerlinkHome(), name);
}

/** The file a path really names: a symlink is followed (also a dangling one), so a write keeps the link. */
async function realTarget(file: string): Promise<string> {
  let cur = path.resolve(file);
  for (let i = 0; i < 40; i++) {
    const st = await fs.lstat(cur).catch(() => null);
    if (!st?.isSymbolicLink()) return cur;
    cur = path.resolve(path.dirname(cur), await fs.readlink(cur));
  }
  throw new Error(`${file}: too many symbolic links`);
}

const insideHome = (file: string): boolean => {
  const rel = path.relative(path.resolve(peerlinkHome()), file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/**
 * Rename over a file. Windows refuses it for a moment while another program (a hook, a virus scanner) has that file
 * open: then again, for up to two seconds.
 */
export async function renameOver(tmp: string, target: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await fs.rename(tmp, target);
    } catch (e) {
      if (process.platform !== "win32" || i >= 40 || !/^(EPERM|EACCES|EBUSY)$/.test((e as NodeJS.ErrnoException).code ?? "")) throw e;
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 60));
    }
  }
}

/**
 * Write a file through a temp file and rename (atomic on POSIX).
 * - A symlink stays a symlink: the file it points to gets the new content.
 * - Mode: `mode` when given; else peerlink's own files (in PEERLINK_HOME) are always 600; else an existing
 *   file keeps its mode, and a new file gets 600.
 * - On any error the temp file is removed.
 */
export async function writeFileAtomic(file: string, data: string, opts: { mode?: number } = {}): Promise<void> {
  const target = await realTarget(file);
  const old = await fs.stat(target).catch(() => null);
  const mode = opts.mode ?? (insideHome(target) || !old ? 0o600 : old.mode & 0o7777);
  const tmp = `${target}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const fh = await fs.open(tmp, "wx", mode);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    // open() applies the umask: set the exact mode before the file appears under its name.
    await fs.chmod(tmp, mode).catch(() => {});
    await renameOver(tmp, target);
  } catch (e) {
    await fs.unlink(tmp).catch(() => {});
    throw e;
  }
}

/**
 * What peerlink itself keeps in PEERLINK_HOME. Uninstall deletes only these (never the whole folder), so a
 * PEERLINK_HOME that points at a folder with other files never loses them.
 */
export const HOME_ENTRIES = [
  "identity.json", "contacts.json", "state.json", "endpoints.json", "approval.json", "hooks.json", "mcp.json", "chat.json", "guard.json", "install.json",
  "secrets.enc", "current.env", "app", "run", "inbox", "bin", "setup-times.log", "update-check.json",
  // A closed session opens by itself (wake-store.ts).
  "wake.json", "wake-history.json",
  // Files that turns from outside wrote, per project (guard.mjs outsideWrites).
  "outside-writes.json",
  // Commands anywhere (anywhere.ts).
  "anywhere.env", "anywhere.json", "anywhere-codex-hooks.backup", "anywhere-marketplace", "anywhere-last.json",
  "codex-skills.json", "codex-tools.json",
  // What a strong row let through, for the owner's eyes (session-app.ts noteAllowed), and its older half.
  "allowed.log", "allowed.log.1",
  // Encrypted files that wait for their receiver to take them (file-transfer.ts, 0.3.0).
  "outbox",
  // The Tab key in zsh, when no zsh folder fits (completion-install.ts).
  "completions",
  // The files of an identity that "peerlink restore --force" replaced (backup.ts).
  "contacts.json.old", "state.json.old", "endpoints.json.old", "hooks.json.old", "mcp.json.old", "chat.json.old",
  // Who a strong row let through and when, with no message text (session-app.ts noteAllowed); the person's own text that
  // did not go out (session-app.ts unsent).
  "allowed.log", "allowed.log.1", "unsent.txt",
];

/** A name in PEERLINK_HOME that peerlink made: a known entry, a lock, or a temp file of writeFileAtomic. */
export function isHomeEntry(name: string): boolean {
  return HOME_ENTRIES.includes(name) || /^[a-z][a-z0-9-]*\.lock$/.test(name) || /^[a-z][a-z0-9-]*\.(json|enc|env)\.\d+\.[0-9a-f]{16}\.tmp$/.test(name);
}

export async function readJson<T>(file: string): Promise<T | null> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new LocalProblem(
      `${file} is damaged (it is not valid JSON). ${
        path.basename(file) === "identity.json" ? "If you have a backup, run: peerlink restore <file>" : "Correct the file, or move it to another folder: peerlink then starts a new one."
      }`,
    );
  }
}

/** Something on this computer (a damaged file, a busy lock), not in the data: the same step can work later. */
export class LocalProblem extends Error {}

/** A LocalProblem, or an error of the file system (no space, no permission). */
export const isLocalProblem = (e: unknown): boolean => e instanceof LocalProblem || /^E[A-Z]+$/.test(String((e as NodeJS.ErrnoException | null)?.code ?? ""));

/**
 * Cross-process lock with a lock file. Several Claude Code sessions run their own
 * helper and share contacts.json and state.json, so read-modify-write needs a lock.
 * The holder renews the file's time every 2 s, so only the lock of a process that stopped gets old.
 */
export async function withLock<T>(name: string, fn: () => Promise<T>, opts: { waitMs?: number; busy?: string } = {}): Promise<T> {
  await ensureHome();
  const lock = homeFile(`${name}.lock`);
  const mine = `${process.pid} ${randomBytes(6).toString("hex")}`;
  const start = Date.now();
  for (;;) {
    try {
      const fh = await fs.open(lock, fsc.O_CREAT | fsc.O_EXCL | fsc.O_WRONLY, 0o600);
      try {
        await fh.writeFile(mine);
      } catch (e) {
        await fs.unlink(lock).catch(() => {});
        throw e;
      } finally {
        await fh.close();
      }
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // (Windows: EPERM while the lock file of another process is being deleted.)
      if (code !== "EEXIST" && !(process.platform === "win32" && (code === "EPERM" || code === "EACCES") && Date.now() - start < 3000)) throw e;
      // Break a stale lock: the holder crashed, or (after a minute) its process id belongs to another program.
      const holder = await fs.readFile(lock, "utf8").catch(() => null);
      const st = await fs.stat(lock).catch(() => null);
      if (holder !== null && st && Date.now() - st.mtimeMs > (pidAlive(Number.parseInt(holder, 10)) ? 60_000 : 5000)) {
        // Read again: another process may have broken it and taken it meanwhile.
        if ((await fs.readFile(lock, "utf8").catch(() => null)) === holder) await fs.unlink(lock).catch(() => {});
      }
      if (Date.now() - start > (opts.waitMs ?? 10_000)) throw new LocalProblem(opts.busy ?? `could not lock ${name}`);
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 30));
    }
  }
  const renew = setInterval(() => {
    const now = new Date();
    void fs.utimes(lock, now, now).catch(() => {});
  }, 2000);
  renew.unref();
  try {
    return await fn();
  } finally {
    clearInterval(renew);
    // Only my own lock (another process may have broken it while this computer slept).
    if ((await fs.readFile(lock, "utf8").catch(() => null)) === mine) await fs.unlink(lock).catch(() => {});
  }
}

/** Read-modify-write a JSON file under a lock. */
export async function updateJson<T>(name: string, empty: () => T, fn: (v: T) => T | void): Promise<T> {
  // (Before the wait for the lock: the lock and the file are in the same folder.)
  const file = homeFile(`${name}.json`);
  return withLock(name, async () => {
    const cur = (await readJson<T>(file)) ?? empty();
    const next = (fn(cur) ?? cur) as T;
    // state.json is rewritten on every message: compact. Other files stay readable.
    await writeFileAtomic(file, name === "state" ? JSON.stringify(next) : JSON.stringify(next, null, 2));
    for (const fn of updated) fn(name);
    return next;
  });
}

const updated: Array<(name: string) => void> = [];
/** Hear about each change that this process writes (codex-skills.ts). */
export const onUpdate = (fn: (name: string) => void): void => void updated.push(fn);
