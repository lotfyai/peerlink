// Upload and download of encrypted files through the relay (0.2.0). Each file: a fresh key, secretstream
// encryption, multipart upload with retries (an upload resumes at the next missing part), a signed
// manifest; on the other side a single-use download token, a resumed range on a drop, the full hash
// check, decryption, the type check again, and the quarantine folder.
import { createHash } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { FILE_PIECE_BYTES, OUTSIDE_FILE_EXTRA, ULID_RE, fileSignMessage, fromB64, toB64, ulid, type FileManifest } from "@peerlink/protocol";
import { fileCipherSize, fileDecrypt, fileEncrypt, randomBuf, sign, verify } from "@peerlink/protocol/sodium";
import { classify, safeName, sizeText, type CheckedFile } from "./files.ts";
import { envNumber, peerlinkHome } from "./fsutil.ts";

export interface Progress {
  (p: { files_done: number; files_total: number; bytes_done: number; bytes_total: number; file: string; phase: "upload" | "download" }): void;
}

type Request = (op: string, args: Record<string, unknown>) => Promise<unknown>;

/** A refusal that another try cannot change. */
class NoRetry extends Error {}

/** The relay's answer to one upload part, in words for the user. */
function uploadProblem(status: number, part: number): Error {
  if (status === 403) return new NoRetry("the upload took too long (an upload link works for 1 hour) or the server ended it; try again, on a faster connection if you can");
  if (status === 411) return new NoRetry("a proxy on this network changes the upload (it removes Content-Length), so the server refuses it; try another network");
  if (status === 413) return new NoRetry("a proxy or the server refuses parts of this size");
  return new Error(`the server did not take part ${part} of the upload (HTTP ${status})`);
}

/** fetch() says only "fetch failed" or "terminated" when the connection breaks. */
const broken = (e: unknown, what: "upload" | "download"): Error => (e instanceof TypeError ? new Error(`the connection broke during the ${what}; check the internet connection and try again`) : (e as Error));

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Tests can make one part or one download fail once (a dropped connection). */
const TESTS = Boolean(process.env.VITEST); // test switches work only inside the test runner
let dropOnce = { part: TESTS ? Number(process.env.PEERLINK_TEST_DROP_PART ?? 0) : 0, download: TESTS && process.env.PEERLINK_TEST_DROP_DOWNLOAD === "1" };

/** Upload one checked file. Returns its manifest (without the signature) and the key. */
export async function uploadFile(f: CheckedFile, o: PutOptions): Promise<{ manifest: Omit<FileManifest, "sig">; key: Uint8Array }> {
  const key = randomBuf(32);
  const cipher = fileEncrypt(f.bytes, key);
  const start = await putCipher(cipher, o);
  return {
    key,
    manifest: { id: start.id, name: f.name, size: f.bytes.length, type: f.type, sha256: sha(f.bytes), csize: cipher.length, csha256: sha(cipher), key: toB64(key), expires: start.expires },
  };
}

interface PutOptions {
  request: Request;
  origin: string;
  /** A contact's code. (A file for the person of a chat app is not uploaded: it goes through the open connection, chat-desk.ts.) */
  to: string;
  toSession: string;
  onBytes: (n: number) => void;
  done?: Record<string, unknown>;
}

/** Upload encrypted bytes in parts; a broken part goes again. */
export async function putCipher(cipher: Uint8Array, o: PutOptions): Promise<{ id: string; expires: number }> {
  const start = (await o.request("file_put_start", { to: o.to, to_session: o.toSession, size: cipher.length })) as { id: string; upload: string; part_bytes: number; expires: number };
  const n = Math.max(1, Math.ceil(cipher.length / start.part_bytes));
  const putPart = async (i: number): Promise<void> => {
    const body = cipher.subarray((i - 1) * start.part_bytes, Math.min(i * start.part_bytes, cipher.length));
    for (let attempt = 1; ; attempt++) {
      try {
        if (dropOnce.part === i) {
          dropOnce.part = 0;
          throw new Error("test: connection dropped during the upload");
        }
        const res = await fetch(`${sameOrigin(o.origin, start.upload)}?part=${i}`, { method: "PUT", body: Buffer.from(body), headers: { "content-length": String(body.length) }, signal: AbortSignal.timeout(PART_MS) });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw uploadProblem(res.status, i);
        }
        o.onBytes(body.length);
        return;
      } catch (e) {
        if (e instanceof NoRetry || attempt >= 4) throw broken(e, "upload");
        process.stderr.write(`file upload: part ${i} failed (${(e as Error).message.slice(0, 120)}); retrying\n`);
        await sleep(500 * 2 ** (attempt - 1));
        // Resume: skip the part if the relay already has it.
        const st = (await o.request("file_put_status", { id: start.id }).catch(() => null)) as { parts?: number[] } | null;
        if (st?.parts?.includes(i)) {
          o.onBytes(body.length);
          return;
        }
      }
    }
  };
  const done = { id: start.id, ...o.done };
  try {
    for (let i = 1; i <= n; i++) await putPart(i);
    await o.request("file_put_done", done).catch(async (e: Error & { code?: string }) => {
      if (e.code !== "incomplete") throw e;
      // The relay's note of a stored part got lost: send the missing parts again, once.
      const st = (await o.request("file_put_status", { id: start.id })) as { parts?: number[] } | null;
      for (let i = 1; i <= n; i++) if (!st?.parts?.includes(i)) await putPart(i);
      await o.request("file_put_done", done);
    });
  } catch (e) {
    // Free the reserved space now (a relay without this op keeps it for 24 hours).
    void o.request("file_put_abort", { id: start.id }).catch(() => {});
    throw e;
  }
  return { id: start.id, expires: start.expires };
}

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

/** One part of an upload has this time. */
const PART_MS = 120_000;
/** Stops a download that gives nothing for a minute (a sleeping computer, a lost Wi-Fi). */
function silence(ms = 60_000): { signal: AbortSignal; heard: () => void } {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(new Error("the connection was silent for a minute")), ms);
  t.unref();
  return { signal: c.signal, heard: () => void t.refresh() };
}

/** Download, verify and decrypt one file into the quarantine folder. */
export async function downloadFile(
  m: FileManifest,
  o: { request: Request; origin: string; msgId: string; maxBytes: number; onBytes: (n: number) => void; cipher?: () => Promise<Uint8Array> },
): Promise<{ path: string; kind: string }> {
  const r = await downloadFileBytes(m, o);
  return { path: await saveInInbox(o.msgId, m.name, r.bytes), kind: r.kind };
}

/** The same, into memory only: nothing is written to this computer. (A long message of a sender who is asked first.) */
export async function downloadFileBytes(
  m: FileManifest,
  o: { request: Request; origin: string; msgId: string; maxBytes: number; onBytes: (n: number) => void; cipher?: () => Promise<Uint8Array> },
): Promise<{ bytes: Uint8Array; kind: string }> {
  inboxFolder(o.msgId, m.name); // checked before anything is downloaded
  // (A file between two sessions comes live from the sender's helper; a file of an older server from its bucket.)
  const cipher = o.cipher ? await o.cipher() : await getCipher(m.id, m.csize, o);
  if (TESTS && process.env.PEERLINK_TEST_FLIP_BYTE === "1" && cipher.length > 0) {
    const at = Math.min(100, cipher.length - 1);
    cipher[at] = (cipher[at] ?? 0) ^ 1; // tests: a changed byte
  }
  if (cipher.length !== m.csize || sha(cipher) !== m.csha256) throw new FileCheckError("the downloaded file was changed (its hash does not match)");
  const plain = fileDecrypt(cipher, fromB64(m.key));
  if (!plain || plain.length !== m.size || sha(plain) !== m.sha256) throw new FileCheckError("the file could not be decrypted or was changed");
  // The receiver checks the type again: a changed sender must not get a program through.
  const { kind } = classify(m.name, plain, o.maxBytes);
  return { bytes: plain, kind };
}

/**
 * A file from outside peerlink (a chat app, a webhook): the same checks as for a file of a contact. The name is the
 * sender's word and is made safe here. `open`: decrypts with this person's keys.
 */
export async function downloadOutsideFile(
  id: string,
  o: { request: Request; origin: string; msgId: string; maxBytes: number; open: (sealed: Uint8Array) => Promise<{ name: string; bytes: Uint8Array } | null> },
): Promise<{ path: string; name: string; kind: string; type: string; size: number }> {
  const f = await o.open(await getCipher(id, null, { ...o, onBytes: () => {} }));
  if (!f) throw new FileCheckError("the file could not be decrypted or was changed");
  const name = safeName(f.name);
  const { kind, type } = classify(name, f.bytes, o.maxBytes);
  // (Byte for byte, as every file: a picture that was changed on the way looks different.)
  return { path: await saveInInbox(o.msgId, name, f.bytes), name, kind, type, size: f.bytes.length };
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

/** The encrypted bytes of a waiting file; a broken download goes on where it stopped. `csize` null: the server says it. */
async function getCipher(id: string, csize: number | null, o: { request: Request; origin: string; maxBytes: number; onBytes: (n: number) => void }): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let have = 0;
  for (let attempt = 1; csize === null || have < csize; attempt++) {
    let quiet = silence();
    try {
      const g = (await o.request("file_get", { id })) as { download: string; size?: number };
      if (csize === null) {
        if (!Number.isInteger(g.size) || g.size! <= 0 || g.size! > o.maxBytes + OUTSIDE_FILE_EXTRA) throw new FileCheckError("the file's size is not allowed");
        csize = g.size!;
      }
      quiet = silence();
      const res = await fetch(sameOrigin(o.origin, g.download), { ...(have ? { headers: { range: `bytes=${have}-` } } : {}), signal: quiet.signal });
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        if (res.status === 410) throw new Error("this file is no longer on the peerlink server; ask the sender to send it again");
        throw new Error(`the server did not send the file (HTTP ${res.status})`);
      }
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        quiet.heard();
        if (done) break;
        parts.push(value);
        have += value.length;
        o.onBytes(value.length);
        if (dropOnce.download && have > 0) {
          dropOnce.download = false;
          await reader.cancel().catch(() => {});
          throw new Error("test: connection dropped during the download");
        }
      }
    } catch (e) {
      if (e instanceof FileCheckError || /no longer on the peerlink server|gone/i.test((e as Error).message) || attempt >= 4) throw broken(e, "download");
      process.stderr.write(`file download: ${(e as Error).message.slice(0, 120)}; resuming at byte ${have}\n`);
      await sleep(500 * 2 ** (attempt - 1));
    }
  }
  const cipher = new Uint8Array(have);
  let w = 0;
  for (const p of parts) {
    cipher.set(p, w);
    w += p.length;
  }
  return cipher;
}

export async function saveInInbox(msgId: string, name: string, plain: Uint8Array): Promise<string> {
  const dir = inboxFolder(msgId, name);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await cleanInbox(plain.length);
  let file = path.join(dir, name);
  for (let i = 2; existsSync(file); i++) file = path.join(dir, `${path.parse(name).name} (${i})${path.extname(name)}`);
  await fs.writeFile(file, plain, { mode: 0o600 }); // never executable
  return file;
}

export class FileCheckError extends Error {}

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

export const inboxDir = () => path.join(peerlinkHome(), "inbox");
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
