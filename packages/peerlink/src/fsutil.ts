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

/** Write a file with mode 600 through a temp file and rename (atomic on POSIX). */
export async function writeFileAtomic(file: string, data: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const fh = await fs.open(tmp, "w", 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmp, file);
  await fs.chmod(file, 0o600).catch(() => {});
}

export async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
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
