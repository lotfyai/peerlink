// A picture in a line for peerlink: Claude Code shows a pasted or dragged picture as "[Image #N]" in the prompt. peerlink
// sends the picture with the line, and takes the best source that it can find, in this order:
//   1. The person's own file: Claude Code's record of the prompt names the path of a dragged file (history.jsonl,
//      pastedContents[N]). That file goes byte for byte.
//   2. The clipboard, when it still holds the same picture: a copied file (sent byte for byte), or picture data (a
//      screenshot: saved as PNG at its full size). Only when its size fits Claude Code's copy: never a guess.
//   3. Claude Code's own copy of the picture (<config>/image-cache/<conversation>/<N>.<ext>). It can be smaller than the
//      person's file; the answer says so.
// Other agents (Codex, OpenCode, Antigravity) give peerlink no pasted picture: a line there has no "[Image #N]".
import { execFile } from "node:child_process";
import { existsSync, promises as fs, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sniff } from "./files.ts";

/** "[Image #3]": one picture of the prompt, by its number. */
export const PICTURE = /\[Image #(\d{1,3})\]/g;
export const hasPicture = (line: string): boolean => /\[Image #\d{1,3}\]/.test(line);

export type PictureSource = "file" | "clipboard-file" | "clipboard" | "copy";

export interface FoundPicture {
  n: number;
  /** The file that goes out. */
  path: string;
  /** Its name, as the other person sees it. */
  name: string;
  how: PictureSource;
}

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/** Claude Code's folder: CLAUDE_CONFIG_DIR, else ~/.claude. */
const claudeDir = (): string => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");

/** Width and height of a PNG, JPEG, GIF or WebP picture; null for anything else. */
export function pictureSize(b: Uint8Array): { w: number; h: number } | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const type = sniff(b);
  try {
    if (type === "image/png") return { w: v.getUint32(16), h: v.getUint32(20) };
    if (type === "image/gif") return { w: v.getUint16(6, true), h: v.getUint16(8, true) };
    if (type === "image/webp") {
      const kind = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!);
      if (kind === "VP8 ") return { w: v.getUint16(26, true) & 0x3fff, h: v.getUint16(28, true) & 0x3fff };
      if (kind === "VP8L") {
        const n = v.getUint32(21, true);
        return { w: (n & 0x3fff) + 1, h: ((n >> 14) & 0x3fff) + 1 };
      }
      if (kind === "VP8X") return { w: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), h: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
      return null;
    }
    if (type === "image/jpeg") {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) return null;
        const m = b[i + 1]!;
        // A start of frame (not DHT, JPG or DAC): the size is in it.
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: v.getUint16(i + 5), w: v.getUint16(i + 7) };
        i += 2 + v.getUint16(i + 2);
      }
    }
  } catch {
    /* cut short */
  }
  return null;
}

/**
 * Is `big` the same picture as Claude Code's copy `small`: the same size, or the same shape made smaller (Claude Code
 * makes a big picture smaller). With no size of one of them, nobody can tell: no.
 */
export function samePicture(big: { w: number; h: number } | null, small: { w: number; h: number } | null): boolean {
  if (!big || !small || !big.w || !big.h || !small.w || !small.h) return false;
  if (big.w === small.w && big.h === small.h) return true;
  if (small.w > big.w || small.h > big.h) return false;
  // (One pixel of rounding on the side that was made smaller.)
  return Math.abs(big.w * small.h - big.h * small.w) <= Math.max(big.w, big.h);
}

/** What Claude Code's record of this conversation says about picture N: its file, its name, its bytes. */
interface Record_ {
  source?: string;
  filename?: string;
  bytes?: Uint8Array;
}

/** The newest prompt of these conversations in Claude Code's history that holds "[Image #N]" (the end of the file only). */
async function fromHistory(n: number, conversations: string[]): Promise<Record_> {
  const file = path.join(claudeDir(), "history.jsonl");
  let text: string;
  try {
    const h = await fs.open(file, "r");
    try {
      const size = (await h.stat()).size;
      const len = Math.min(size, 2_000_000);
      const buf = Buffer.alloc(len);
      await h.read(buf, 0, len, size - len);
      text = buf.toString("utf8");
    } finally {
      await h.close();
    }
  } catch {
    return {};
  }
  for (const line of text.split("\n").reverse()) {
    if (!line.includes(`[Image #${n}]`)) continue;
    let row: { sessionId?: unknown; display?: unknown; pastedContents?: Record<string, Record<string, unknown>> };
    try {
      row = JSON.parse(line) as typeof row;
    } catch {
      continue;
    }
    if (typeof row.sessionId === "string" && conversations.length && !conversations.includes(row.sessionId)) continue;
    const p = row.pastedContents?.[String(n)];
    if (!p || p.type !== "image") continue;
    const found: Record_ = {};
    // A dragged file: Claude Code keeps where it came from (the field's name differs between versions).
    for (const key of ["sourcePath", "originalPath", "filePath", "path"]) {
      const v = p[key];
      if (typeof v === "string" && path.isAbsolute(v) && !inCache(v)) {
        found.source = v;
        break;
      }
    }
    if (typeof p.filename === "string") found.filename = path.basename(p.filename);
    if (typeof p.content === "string" && p.content.length > 100) found.bytes = new Uint8Array(Buffer.from(p.content, "base64"));
    return found;
  }
  return {};
}

const inCache = (p: string): boolean => path.resolve(p).startsWith(path.join(claudeDir(), "image-cache") + path.sep);

/** Claude Code's own copy of picture N of these conversations, newest conversation first. */
async function cachedCopy(n: number, conversations: string[]): Promise<string | null> {
  for (const id of conversations) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) continue;
    const dir = path.join(claudeDir(), "image-cache", id);
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      continue;
    }
    const hit = names.find((x) => new RegExp(`^${n}\\.(?:png|jpe?g|gif|webp)$`, "i").test(x));
    if (hit) return path.join(dir, hit);
  }
  return null;
}

/** What the clipboard holds now: a copied file, or picture data (PNG). Nothing over SSH, and nothing in tests. */
export async function readClipboard(): Promise<{ file?: string; png?: Uint8Array }> {
  const fake = process.env.PEERLINK_TEST_CLIPBOARD;
  if (fake) {
    // Tests: <dir>/file/<name> is a copied file, <dir>/data.png is picture data.
    const dir = (JSON.parse(fake) as { dir: string }).dir;
    const copied = (await fs.readdir(path.join(dir, "file")).catch(() => [] as string[]))[0];
    if (copied) return { file: path.join(dir, "file", copied) };
    return existsSync(path.join(dir, "data.png")) ? { png: new Uint8Array(await fs.readFile(path.join(dir, "data.png"))) } : {};
  }
  if (process.env.PEERLINK_NO_CLIPBOARD === "1" || process.env.SSH_CONNECTION || process.env.SSH_TTY) return {};
  const run = (cmd: string, args: string[], binary = false): Promise<Buffer | null> =>
    new Promise((resolve) => {
      try {
        execFile(cmd, args, { timeout: 4000, maxBuffer: 200 * 1024 * 1024, encoding: "buffer", windowsHide: true }, (err, out) => resolve(err ? null : binary ? out : Buffer.from(out)));
      } catch {
        resolve(null);
      }
    });
  if (process.platform === "darwin") {
    const file = (await run("osascript", ["-e", "POSIX path of (the clipboard as «class furl»)"]))?.toString("utf8").trim();
    if (file && path.isAbsolute(file)) return { file };
    // «data PNGf89504E47...»: the picture as hex.
    const hex = /«data PNGf([0-9A-F]+)»/i.exec((await run("osascript", ["-e", "the clipboard as «class PNGf»"]))?.toString("latin1") ?? "")?.[1];
    return hex ? { png: new Uint8Array(Buffer.from(hex, "hex")) } : {};
  }
  if (process.platform === "win32") {
    const out = path.join(os.tmpdir(), `peerlink-clip-${process.pid}-${Date.now()}.png`);
    const ps = `$f = Get-Clipboard -Format FileDropList -ErrorAction SilentlyContinue; if ($f) { 'FILE:' + $f[0].FullName } else { Add-Type -AssemblyName System.Windows.Forms; $i = [System.Windows.Forms.Clipboard]::GetImage(); if ($i) { $i.Save('${out.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png); 'IMAGE' } }`;
    const said = (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", ps]))?.toString("utf8").trim() ?? "";
    if (said.startsWith("FILE:")) return { file: said.slice(5).trim() };
    if (said === "IMAGE") {
      try {
        return { png: new Uint8Array(await fs.readFile(out)) };
      } finally {
        await fs.rm(out, { force: true });
      }
    }
    return {};
  }
  // Linux: Wayland first, then X.
  for (const [list, get] of [
    [["wl-paste", ["--list-types"]], (t: string) => ["wl-paste", ["--no-newline", "--type", t]]],
    [["xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"]], (t: string) => ["xclip", ["-selection", "clipboard", "-t", t, "-o"]]],
  ] as Array<[[string, string[]], (t: string) => [string, string[]]]>) {
    const types = (await run(list[0], list[1]))?.toString("utf8").split("\n").map((x) => x.trim()) ?? null;
    if (!types) continue;
    if (types.includes("text/uri-list")) {
      const [c, a] = get("text/uri-list");
      const uri = (await run(c, a))?.toString("utf8").split("\n").find((x) => x.startsWith("file://"));
      if (uri) return { file: decodeURIComponent(new URL(uri.trim()).pathname) };
    }
    if (types.includes("image/png")) {
      const [c, a] = get("image/png");
      const png = await run(c, a, true);
      if (png?.length) return { png: new Uint8Array(png) };
    }
    return {};
  }
  return {};
}

/** A folder for the pictures that peerlink writes (outside peerlink's own folder, which no file may leave). */
async function pictureDir(): Promise<string> {
  const root = path.join(os.tmpdir(), `peerlink-pictures-${typeof process.getuid === "function" ? process.getuid() : "user"}`);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  // Pictures of earlier days go (a line that waits for the end of a turn needs its file for some minutes only).
  for (const x of await fs.readdir(root).catch(() => [] as string[])) {
    const p = path.join(root, x);
    try {
      if (Date.now() - statSync(p).mtimeMs > 24 * 3_600_000) await fs.rm(p, { recursive: true, force: true });
    } catch {
      /* gone */
    }
  }
  const dir = await fs.mkdtemp(path.join(root, "p-"));
  return dir;
}

/** A name for a picture that has none: picture-3.png. A name keeps its own letters, with the right ending. */
function nameFor(n: number, bytes: Uint8Array, wanted?: string): string {
  const ext = EXT[sniff(bytes) ?? ""] ?? "png";
  const base = wanted ? path.basename(wanted).replace(/\.[A-Za-z0-9]{1,5}$/, "") : `picture-${n}`;
  return `${base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").slice(0, 100) || `picture-${n}`}.${ext}`;
}

/**
 * Every "[Image #N]" of the line as a file to send, with its source. `conversations`: Claude Code's conversation ids of
 * this session, newest first (its image folder has one folder for each). `missing`: numbers that no source has.
 */
export async function findPictures(line: string, conversations: string[]): Promise<{ found: FoundPicture[]; missing: number[] }> {
  const numbers = [...new Set([...line.matchAll(PICTURE)].map((m) => Number(m[1])))];
  const found: FoundPicture[] = [];
  const missing: number[] = [];
  let clip: { file?: string; png?: Uint8Array } | null = null;
  let dir: string | null = null;
  const write = async (name: string, bytes: Uint8Array): Promise<string> => {
    dir ??= await pictureDir();
    const p = path.join(dir, name);
    await fs.writeFile(p, bytes, { mode: 0o600 });
    return p;
  };
  for (const n of numbers) {
    const record = await fromHistory(n, conversations);
    // 1. The person's own file, as Claude Code's record names it.
    if (record.source && existsSync(record.source) && statSync(record.source).isFile()) {
      found.push({ n, path: record.source, name: path.basename(record.source), how: "file" });
      continue;
    }
    const cached = await cachedCopy(n, conversations);
    const copy = cached ? new Uint8Array(await fs.readFile(cached)) : (record.bytes ?? null);
    if (!copy || !sniff(copy)?.startsWith("image/")) {
      missing.push(n);
      continue;
    }
    // 2. The clipboard, when it still holds this picture.
    clip ??= await readClipboard().catch(() => ({}));
    if (clip.file && existsSync(clip.file)) {
      const head = new Uint8Array(await fs.readFile(clip.file).catch(() => Buffer.alloc(0)));
      const sameName = record.filename && path.basename(clip.file) === record.filename;
      if (sniff(head)?.startsWith("image/") && (sameName || samePicture(pictureSize(head), pictureSize(copy)))) {
        found.push({ n, path: clip.file, name: path.basename(clip.file), how: "clipboard-file" });
        continue;
      }
    }
    if (clip.png && samePicture(pictureSize(clip.png), pictureSize(copy))) {
      const name = nameFor(n, clip.png, record.filename);
      found.push({ n, path: await write(name, clip.png), name, how: "clipboard" });
      continue;
    }
    // 3. Claude Code's own copy.
    const name = nameFor(n, copy, record.filename);
    found.push({ n, path: await write(name, copy), name, how: "copy" });
  }
  return { found, missing };
}

/** One short line for each picture: which one went. */
export function pictureNotes(found: FoundPicture[], who: string): string[] {
  return found.map((p) =>
    p.how === "file"
      ? `${p.name}: your file, exactly as it is.`
      : p.how === "clipboard-file"
        ? `${p.name}: your file from the clipboard, exactly as it is.`
        : p.how === "clipboard"
          ? `${p.name}: the picture from your clipboard, at full size.`
          : `${p.name}: the copy that Claude Code keeps. It can be smaller than your file. For the exact file: peerlink send ${who} the file <path>`,
  );
}

/** The line with each "[Image #N]" taken out (the text that goes with the pictures). */
export const withoutPictures = (text: string): string =>
  text
    .replace(PICTURE, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([.,!?])/g, "$1")
    .trim();
