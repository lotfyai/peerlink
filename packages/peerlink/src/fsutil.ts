import { randomBytes } from "node:crypto";
import { promises as fs, constants as fsc } from "node:fs";
import os from "node:os";
import path from "node:path";

/** ~/.peerlink, or PEERLINK_HOME (useful for tests and for two identities on one machine). */
export function peerlinkHome(): string {
  return process.env.PEERLINK_HOME || path.join(os.homedir(), ".peerlink");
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
    await fs.rename(tmp, target);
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
  "identity.json", "contacts.json", "state.json", "endpoints.json", "approval.json", "hooks.json", "guard.json", "install.json",
  "secrets.enc", "current.env", "app", "run", "inbox", "bin",
  // Commands anywhere (anywhere.ts).
  "anywhere.env", "anywhere.json", "anywhere-codex-hooks.backup", "anywhere-marketplace", "anywhere-last.json",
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
    throw new Error(`peerlink cannot read ${file}: it is damaged (not valid JSON). Correct the file, or put back an older copy of it, then try again.`);
  }
}

/**
 * Cross-process lock with a lock file. Several Claude Code sessions run their own
 * helper and share contacts.json and state.json, so read-modify-write needs a lock.
 */
export async function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  await ensureHome();
  const lock = homeFile(`${name}.lock`);
  const start = Date.now();
  for (;;) {
    try {
      const fh = await fs.open(lock, fsc.O_CREAT | fsc.O_EXCL | fsc.O_WRONLY, 0o600);
      await fh.writeFile(String(process.pid));
      await fh.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // Break a stale lock (holder crashed).
      const st = await fs.stat(lock).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 5000) {
        await fs.unlink(lock).catch(() => {});
        continue;
      }
      if (Date.now() - start > 10000) throw new Error(`could not lock ${name}`);
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 30));
    }
  }
  try {
    return await fn();
  } finally {
    await fs.unlink(lock).catch(() => {});
  }
}

/** Read-modify-write a JSON file under a lock. */
export async function updateJson<T>(name: string, empty: () => T, fn: (v: T) => T | void): Promise<T> {
  return withLock(name, async () => {
    const file = homeFile(`${name}.json`);
    const cur = (await readJson<T>(file)) ?? empty();
    const next = (fn(cur) ?? cur) as T;
    // state.json is rewritten on every message: compact. Other files stay readable.
    await writeFileAtomic(file, name === "state" ? JSON.stringify(next) : JSON.stringify(next, null, 2));
    return next;
  });
}
