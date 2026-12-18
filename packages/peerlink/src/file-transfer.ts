// Files between two sessions (0.3.0): the sender's helper keeps each file encrypted (a fresh key, secretstream) in its
// outbox, with a signed manifest in the end-to-end message; the receiver's helper pulls the pieces live through the relay
// (LivePull), checks both hashes, decrypts, checks the type again and saves it in the quarantine folder. The relay keeps none.
import { createHash } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { FILE_PIECE_BYTES, ULID_RE, fileSignMessage, fromB64, toB64, ulid, type FileManifest } from "@peerlink/protocol";
import { fileCipherSize, fileDecrypt, fileEncrypt, randomBuf, sign, verify } from "@peerlink/protocol/sodium";
import { classify, safeName, sizeText, type CheckedFile } from "./files.ts";
import { envNumber, peerlinkHome } from "./fsutil.ts";
import { TEST_BUILD } from "./test-build.ts";
import { receivedHome } from "../../../plugin/hooks/lib.mjs";

export interface Progress {
  (p: { files_done: number; files_total: number; bytes_done: number; bytes_total: number; file: string; phase: "upload" | "download" }): void;
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** The sender's signature over the manifest, bound to the sender, the receiver, the session and the message. */
export function signManifest(m: Omit<FileManifest, "sig">, b: { from: string; to: string; to_session: string; msg_id: string }, signSk: Uint8Array): FileManifest {
  const { key: _k, ...rest } = m;
  return { ...m, sig: toB64(sign(fileSignMessage(rest, b), signSk)) };
}

/** The receiver's checks before anything is stored: the signature and every bound field. */
export function checkManifest(m: FileManifest, b: { from: string; to: string; to_session: string; msg_id: string }, signPk: Uint8Array, maxBytes: number): string | null {
  if (!m || typeof m !== "object") return "the file description is missing";
  for (const k of ["id", "name", "type", "sha256", "csha256", "key", "sig"] as const) if (typeof m[k] !== "string") return `the file's ${k} is missing`;
  if (!Number.isInteger(m.size) || !Number.isInteger(m.csize) || !Number.isFinite(m.expires)) return "the file's size or expiry is missing";
  const { sig, key: _k, ...rest } = m;
  let ok = false;
  try {
    ok = verify(fromB64(sig), fileSignMessage(rest, b), signPk);
  } catch {
    ok = false;
  }
  if (!ok) return "the file's signature does not match the sender, this session or this message";
  if (m.size > maxBytes || m.csize !== fileCipherSize(m.size)) return "the file's size is not allowed";
  if (safeName(m.name) !== m.name) return "the file name is not safe";
  if (m.expires < Date.now()) return "the file expired";
  return null;
}

/** Download, verify and decrypt one file into the quarantine folder. */
export async function downloadFile(
  m: FileManifest,
  o: { msgId: string; maxBytes: number; cipher: () => Promise<Uint8Array> },
): Promise<{ path: string; kind: string }> {
  const r = await downloadFileBytes(m, o);
  return { path: await saveInInbox(o.msgId, m.name, r.bytes), kind: r.kind };
}

/** The same, into memory only: nothing is written to this computer. (A long message of a sender who is asked first.) */
export async function downloadFileBytes(
  m: FileManifest,
  o: { msgId: string; maxBytes: number; cipher: () => Promise<Uint8Array> },
): Promise<{ bytes: Uint8Array; kind: string }> {
  inboxFolder(o.msgId, m.name); // checked before anything is downloaded
  // (A file between two sessions comes live from the sender's helper.)
  const cipher = await o.cipher();
  if (TEST_BUILD && process.env.PEERLINK_TEST_FLIP_BYTE === "1" && cipher.length > 0) {
    const at = Math.min(100, cipher.length - 1);
    cipher[at] = (cipher[at] ?? 0) ^ 1; // tests: a changed byte
  }
  if (cipher.length !== m.csize || sha(cipher) !== m.csha256) throw new FileCheckError("the downloaded file was changed (its hash does not match)");
  const plain = fileDecrypt(cipher, fromB64(m.key));
  if (!plain || plain.length !== m.size || sha(plain) !== m.sha256) throw new FileCheckError("the file could not be decrypted or was changed");
  // The receiver checks the type again: a changed sender must not get a program through.
  const { kind } = classify(m.name, plain, o.maxBytes, { any: true });
  return { bytes: plain, kind };
}

/**
 * A file from outside that is here already (a file of a chat app comes through the open connection, checked byte for byte:
 * chat-desk.ts): the same checks of its name and its kind, and the same place.
 */
export async function saveOutsideFile(msgId: string, f: { name: string; bytes: Uint8Array }, maxBytes: number): Promise<{ path: string; name: string; kind: string; type: string; size: number }> {
  const name = safeName(f.name);
  const { kind, type } = classify(name, f.bytes, maxBytes);
  return { path: await saveInInbox(msgId, name, f.bytes), name, kind, type, size: f.bytes.length };
}

export async function saveInInbox(msgId: string, name: string, plain: Uint8Array): Promise<string> {
  const dir = inboxFolder(msgId, name);
  await ownFolder(inboxDir());
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await cleanInbox(plain.length);
  let file = path.join(dir, name);
  for (let i = 2; existsSync(file); i++) file = path.join(dir, `${path.parse(name).name} (${i})${path.extname(name)}`);
  await fs.writeFile(file, plain, { mode: 0o600 }); // never executable
  return file;
}

export class FileCheckError extends Error {}

/**
 * The folder of received files is this user's own, and only theirs (0700): made so when it is new, and refused when
 * another user owns it (a folder that somebody else made first could hand the files to them).
 */
async function ownFolder(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await fs.lstat(dir);
  if (!st.isDirectory()) throw new FileCheckError(`the folder for received files (${dir}) is not a folder`);
  if (process.platform !== "win32" && typeof process.getuid === "function") {
    if (st.uid !== process.getuid()) throw new FileCheckError(`the folder for received files (${dir}) belongs to another user`);
    if (st.mode & 0o077) await fs.chmod(dir, 0o700);
  }
}

/** A path the relay gave, as a URL on the relay's own origin (never another host). */
export function sameOrigin(origin: string, p: unknown): string {
  if (typeof p !== "string" || !/^\/f\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(p)) throw new Error("the peerlink server gave a file link that is not valid");
  const u = new URL(p, origin);
  if (u.origin !== new URL(origin).origin) throw new Error("the peerlink server gave a file link for another server");
  return u.toString();
}

/**
 * The quarantine folder for one received file. The folder name comes from the envelope id and the
 * file name from the signed manifest: both are checked, and the final path must stay inside the inbox.
 */
export function inboxFolder(msgId: string, name: string): string {
  if (!ULID_RE.test(msgId) || safeName(name) !== name) throw new FileCheckError("the file's id or name is not safe");
  const dir = path.join(inboxDir(), msgId);
  const rel = path.relative(inboxDir(), path.join(dir, name)).split(path.sep);
  if (rel.length !== 2 || rel[0] !== msgId || rel[1] !== name) throw new FileCheckError("the file's id or name is not safe");
  return dir;
}

/** The folder of received files (plugin/hooks/lib.mjs receivedHome): outside peerlink's own folder, read-only for a turn. */
export const inboxDir = () => receivedHome();
const INBOX_MAX = () => envNumber("PEERLINK_INBOX_MAX_BYTES", 500_000_000);
const INBOX_TTL = 24 * 3600 * 1000;

/** Quarantine: files older than 24 hours go; above 500 MB the oldest go first, to make room for `need` bytes. */
export async function cleanInbox(need = 0): Promise<void> {
  const root = inboxDir();
  if (!existsSync(root)) return;
  const entries: Array<{ dir: string; mtime: number; size: number }> = [];
  for (const d of await fs.readdir(root)) {
    const dir = path.join(root, d);
    const st = await fs.stat(dir).catch(() => null);
    if (!st?.isDirectory()) continue;
    let size = 0;
    for (const f of await fs.readdir(dir).catch(() => [])) size += (await fs.stat(path.join(dir, f)).catch(() => ({ size: 0 }))).size;
    entries.push({ dir, mtime: st.mtimeMs, size });
  }
  entries.sort((a, b) => a.mtime - b.mtime);
  let total = entries.reduce((a, e) => a + e.size, 0);
  for (const e of entries) {
    if (Date.now() - e.mtime > INBOX_TTL || total + need > INBOX_MAX()) {
      await fs.rm(e.dir, { recursive: true, force: true });
      total -= e.size;
    }
  }
}


// ---------------------------------------------------------------- a file between two sessions, live (0.3.0)
//
// The sender's helper encrypts the file with a fresh key (the key travels only in the end-to-end message) and keeps the
// encrypted bytes here, on the sender's computer, in the outbox: until the receiver took it, the sending session closed,
// or 24 hours. The receiver's helper asks for it, and the pieces pass through the two open connections: the peerlink server
// keeps nothing of it. The receiver checks the SHA-256 of the encrypted bytes and of the file itself before it saves it.

export const outboxDir = () => path.join(peerlinkHome(), "outbox");
const OUTBOX_MS = 24 * 3600 * 1000;

export function outboxPath(id: string): string {
  if (!ULID_RE.test(id)) throw new FileCheckError("the file's id is not safe");
  return path.join(outboxDir(), `${id}.bin`);
}

/** Encrypt one checked file for a contact and keep it in the outbox. Returns its manifest (without the signature). */
export async function keepForPeer(f: CheckedFile): Promise<{ manifest: Omit<FileManifest, "sig">; key: Uint8Array }> {
  const key = randomBuf(32);
  const cipher = fileEncrypt(f.bytes, key);
  const id = ulid();
  await fs.mkdir(outboxDir(), { recursive: true, mode: 0o700 });
  await fs.writeFile(outboxPath(id), cipher, { mode: 0o600 });
  return {
    key,
    manifest: { id, name: f.name, size: f.bytes.length, type: f.type, sha256: sha(f.bytes), csize: cipher.length, csha256: sha(cipher), key: toB64(key), expires: Date.now() + OUTBOX_MS, via: "live" },
  };
}

/** The outbox copies go: these ids, or (none named) every copy older than 24 hours. */
export async function dropOutbox(ids: string[] | null = null): Promise<void> {
  if (ids) {
    for (const id of ids) await fs.rm(outboxPath(id), { force: true }).catch(() => {});
    return;
  }
  for (const n of await fs.readdir(outboxDir()).catch(() => [] as string[])) {
    const p = path.join(outboxDir(), n);
    const st = await fs.stat(p).catch(() => null);
    if (st && Date.now() - st.mtimeMs > OUTBOX_MS) await fs.rm(p, { force: true }).catch(() => {});
  }
}

/** The pieces of a kept file, as the receiver asked for them (from piece `at` on). Null: it is not here any more. */
export async function outboxPieces(id: string, csize: number, at: number): Promise<Array<{ i: number; n: number; data: string }> | null> {
  const bytes = await fs.readFile(outboxPath(id)).catch(() => null);
  if (!bytes || bytes.length !== csize) return null;
  const n = Math.max(1, Math.ceil(bytes.length / FILE_PIECE_BYTES));
  const out: Array<{ i: number; n: number; data: string }> = [];
  for (let i = at; i < n; i++) out.push({ i, n, data: bytes.subarray(i * FILE_PIECE_BYTES, (i + 1) * FILE_PIECE_BYTES).toString("base64") });
  return out;
}

/** Why a live file could not be fetched: the sender's session is closed, or it does not have the file any more. */
export class FileGone extends Error {}

/** One file that the receiver fetches now: the pieces arrive as frames (app.ts gives them here). */
export class LivePull {
  private parts: Uint8Array[] = [];
  private next = 0;
  private wake: (() => void) | null = null;
  private failed: Error | null = null;
  constructor(
    readonly code: string,
    readonly id: string,
    private csize: number,
  ) {}
  get n(): number {
    return Math.max(1, Math.ceil(this.csize / FILE_PIECE_BYTES));
  }

  /** A frame from the sender's helper. `gone`: it does not have the file any more. */
  piece(i: number, n: number, data: string, gone = false): void {
    if (gone) {
      this.failed ??= new FileGone("gone");
      return void this.wake?.();
    }
    if (i !== this.next || n !== this.n || this.failed) return;
    const b = Buffer.from(data, "base64");
    // Each piece but the last is whole; the sizes must add up to the announced size.
    if (b.length > FILE_PIECE_BYTES || (i < n - 1 && b.length !== FILE_PIECE_BYTES) || this.parts.reduce((a, p) => a + p.length, 0) + b.length > this.csize) {
      this.failed = new FileCheckError("the file was changed on the way (a piece has the wrong size)");
    } else {
      this.parts.push(b);
      this.next += 1;
    }
    this.wake?.();
  }

  /**
   * Ask, and wait for every piece. A gap of 30 seconds asks again from the first missing piece (3 times); the sender's
   * session that closed ends it at once.
   */
  async run(want: (at: number) => Promise<string>, onBytes: (n: number) => void, silentMs = 30_000): Promise<Uint8Array> {
    for (let asks = 0, from = -1; this.next < this.n; ) {
      if (this.failed) throw this.failed;
      // (A file that comes slowly but comes is no failure: the count starts again with each piece.)
      if (this.next > from) [asks, from] = [0, this.next];
      const status = await want(this.next);
      if (status !== "asked") throw new FileGone(status);
      asks += 1;
      for (;;) {
        const before = this.next;
        await new Promise<void>((done) => {
          const t = setTimeout(done, silentMs);
          this.wake = () => (clearTimeout(t), done());
        });
        this.wake = null;
        if (this.failed) throw this.failed;
        for (let k = before; k < this.next; k++) onBytes(this.parts[k]!.length);
        if (this.next >= this.n) break;
        if (this.next === before) break; // silent: ask again from here
      }
      if (this.next < this.n && asks >= 4) throw new Error(`the file stopped at ${Math.floor((this.next / this.n) * 100)}%: the sender's connection gave nothing for a while. Ask for it again`);
    }
    return new Uint8Array(Buffer.concat(this.parts));
  }
}

export { sizeText };
