// A picture in a line for peerlink: Claude Code shows a pasted or dragged picture as "[Image #N]" in the prompt. peerlink
// sends the picture with the line, and takes the best source that it can find, in this order:
//   1. The person's own file: Claude Code writes the path of a dragged or pasted file into its record of the conversation
//      (the transcript), as an entry of its own: "[Image: source: /Users/sara/Downloads/logo.png]". That file goes byte
//      for byte.
//   2. The clipboard, when it still holds the same picture: a copied file (sent byte for byte), or picture data (a
//      screenshot: saved as PNG at its full size). Only when its size fits Claude Code's copy: never a guess.
//   3. Claude Code's own copy of the picture: the picture block of the prompt in the transcript. It can be smaller than
//      the person's file; the answer says so.
// Other agents (Codex, OpenCode, Antigravity) give peerlink no pasted picture: a line there has no "[Image #N]".
import { execFile } from "node:child_process";
import { existsSync, promises as fs, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sniff } from "./files.ts";
import { TEST_BUILD } from "./test-build.ts";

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

/** "[Image: source: /Users/sara/Downloads/logo.png]": Claude Code's own line for a picture from a file (as it reads it back). */
const SOURCE = /^\[Image:? source: ([^,\]\n]+)[,\]]/;

interface Entry {
  type?: unknown;
  isMeta?: unknown;
  isSidechain?: unknown;
  promptId?: unknown;
  timestamp?: unknown;
  cwd?: unknown;
  toolUseResult?: unknown;
  sourceToolUseID?: unknown;
  message?: { content?: unknown };
}

/** The pictures of one entry of the person's own prompt: Claude Code's source lines and its picture blocks. */
function picturesOf(e: Entry): { sources: string[]; copies: Uint8Array[] } | null {
  // Only the person's own prompt: never a tool's result, never a side conversation of an agent.
  if (e.type !== "user" || e.isSidechain === true || e.toolUseResult !== undefined || e.sourceToolUseID !== undefined) return null;
  const content = e.message?.content;
  const blocks = typeof content === "string" ? [{ type: "text", text: content } as Record<string, unknown>] : Array.isArray(content) ? (content as Array<Record<string, unknown>>) : [];
  if (blocks.some((b) => b?.type === "tool_result")) return null;
  const sources: string[] = [];
  const copies: Uint8Array[] = [];
  // A source line counts only as a whole entry that Claude Code wrote itself (isMeta), never as words inside a text.
  if (e.isMeta === true && blocks.length === 1 && blocks[0]?.type === "text") {
    const m = SOURCE.exec(String(blocks[0].text ?? "").replace(/^[ \t\r\n]+/, ""));
    if (m) {
      // (Exactly as it stands: a screenshot's name holds a narrow no-break space, U+202F, before "PM".)
      const p = m[1]!;
      sources.push(path.isAbsolute(p) || typeof e.cwd !== "string" ? p : path.resolve(e.cwd, p));
    }
  }
  for (const b of blocks) {
    const src = b?.type === "image" ? (b.source as { type?: unknown; data?: unknown } | undefined) : undefined;
    if (src?.type === "base64" && typeof src.data === "string") copies.push(new Uint8Array(Buffer.from(src.data, "base64")));
  }
  return sources.length || copies.length ? { sources, copies } : null;
}

/** The end of a file, as lines (a record can be long; only its end matters here). */
async function tail(file: string, max = 8_000_000): Promise<string[]> {
  try {
    const h = await fs.open(file, "r");
    try {
      const size = (await h.stat()).size;
      const len = Math.min(size, max);
      const buf = Buffer.alloc(len);
      await h.read(buf, 0, len, size - len);
      return buf.toString("utf8").split("\n");
    } finally {
      await h.close();
    }
  } catch {
    return [];
  }
}

/** One prompt's pictures in Claude Code's record. `key`: which prompt; `marks`: its "[Image #N]" numbers, in order (if any). */
export interface PromptRecord {
  key: string;
  sources: string[];
  copies: Uint8Array[];
  marks: number[];
}

/**
 * The person's newest prompt with pictures in Claude Code's record (the transcript) that can be the one of this line:
 * not older than `since`, not one that an earlier line took (`used`), and with the same "[Image #N]" numbers when its text
 * has them.
 */
export async function promptPictures(transcript: string, since: number, numbers: number[], used: ReadonlySet<string> = new Set(), until = Infinity): Promise<PromptRecord | null> {
  const entries: Entry[] = [];
  for (const line of await tail(transcript)) {
    if (!line.includes('"user"')) continue;
    try {
      entries.push(JSON.parse(line) as Entry);
    } catch {
      /* a cut line */
    }
  }
  const keyOf = (e: Entry): string => (typeof e.promptId === "string" ? `id:${e.promptId}` : `at:${String(e.timestamp ?? "")}`);
  const seen = new Set<string>();
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (!picturesOf(e)) continue;
    const key = keyOf(e);
    if (seen.has(key)) continue;
    seen.add(key);
    const at = Date.parse(String(e.timestamp ?? ""));
    if (!Number.isFinite(at) || at < since) break;
    // (An entry written after the end of this line's time belongs to a later line.)
    if (used.has(key) || at > until) continue;
    // One prompt: the entries with its id (Claude Code writes the line of each picture as an entry of its own).
    const group = typeof e.promptId === "string" ? entries.filter((x) => x.promptId === e.promptId) : [e];
    const out: PromptRecord = { key, sources: [], copies: [], marks: [] };
    for (const x of group) {
      const p = picturesOf(x);
      if (p) {
        out.sources.push(...p.sources);
        out.copies.push(...p.copies);
      }
      // The numbers in the prompt's own text: "[Image #5]".
      if (x.isMeta !== true && picturesOf(x) !== null) {
        const content = x.message?.content;
        const text = typeof content === "string" ? content : Array.isArray(content) ? (content as Array<Record<string, unknown>>).filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join("\n") : "";
        for (const m of text.matchAll(PICTURE)) out.marks.push(Number(m[1]));
      }
    }
    if (out.marks.length && !numbers.every((n) => out.marks.includes(n))) continue;
    return out;
  }
  return null;
}

/** What the clipboard holds now: a copied file, or picture data (PNG). Nothing over SSH, and nothing in tests. */
export async function readClipboard(): Promise<{ file?: string; png?: Uint8Array }> {
  const fake = TEST_BUILD ? process.env.PEERLINK_TEST_CLIPBOARD : undefined;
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

/** A name for a picture that has no file name: picture-3.png, with the ending of its real type. */
function nameFor(n: number, bytes: Uint8Array): string {
  return `picture-${n}.${EXT[sniff(bytes) ?? ""] ?? "png"}`;
}

/**
 * Every "[Image #N]" of the line as a file to send, with its source. `transcript`: Claude Code's record of this
 * conversation; `since`: the prompt is not older than this. Claude Code writes the record a moment after the prompt's
 * hook started, so it is read again for up to `waitMs`. `used`: the prompts that earlier lines took (one prompt's
 * pictures go with one line). `missing`: numbers that no source has.
 */
export async function findPictures(line: string, transcript: string | null, since: number, used: Set<string> = new Set(), waitMs = 2000, until = Infinity): Promise<{ found: FoundPicture[]; missing: number[] }> {
  const numbers = [...new Set([...line.matchAll(PICTURE)].map((m) => Number(m[1])))];
  let record: PromptRecord | null = null;
  // Which picture of the prompt each number is: by the prompt's own numbers, else by the order of the line.
  const order = (r: PromptRecord): number[] => (r.marks.length ? [...new Set(r.marks)] : numbers);
  const fits = (r: PromptRecord | null): boolean => r !== null && (r.sources.length === order(r).length || r.copies.length === order(r).length);
  const end = Date.now() + waitMs;
  for (;;) {
    record = transcript ? await promptPictures(transcript, since, numbers, used, until) : null;
    if (fits(record) || Date.now() >= end) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  // Each number has its own picture only when the prompt has exactly as many: never a guess which is which.
  const all = record ? order(record) : [];
  const sources = record && record.sources.length === all.length ? record.sources : [];
  const copies = record && record.copies.length === all.length ? record.copies : [];
  if (record && fits(record)) used.add(record.key);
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
    const i = all.indexOf(n);
    // 1. The person's own file, as Claude Code's record names it. (The limits and the secret rules of every file apply.)
    const source = sources[i];
    if (source && existsSync(source) && statSync(source).isFile()) {
      // (Its bytes are taken now: a screenshot lies in a folder of the system that is emptied soon, TemporaryItems.)
      const name = path.basename(source);
      const kept = await fs.readFile(source).then((b) => write(name, new Uint8Array(b))).catch(() => source);
      found.push({ n, path: kept, name, how: "file" });
      continue;
    }
    const copy = copies[i];
    if (!copy || !sniff(copy)?.startsWith("image/")) {
      missing.push(n);
      continue;
    }
    // 2. The clipboard, when it still holds this picture.
    clip ??= await readClipboard().catch(() => ({}));
    if (clip.file && existsSync(clip.file)) {
      const head = new Uint8Array(await fs.readFile(clip.file).catch(() => Buffer.alloc(0)));
      if (sniff(head)?.startsWith("image/") && samePicture(pictureSize(head), pictureSize(copy))) {
        found.push({ n, path: clip.file, name: path.basename(clip.file), how: "clipboard-file" });
        continue;
      }
    }
    if (clip.png && samePicture(pictureSize(clip.png), pictureSize(copy))) {
      const name = nameFor(n, clip.png);
      found.push({ n, path: await write(name, clip.png), name, how: "clipboard" });
      continue;
    }
    // 3. Claude Code's own copy.
    const name = nameFor(n, copy);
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
          : `${p.name}: the copy that Claude Code keeps. It can be smaller than your file. For the exact file: peerlink message ${who}: @<path>`,
  );
}

/** The line with each "[Image #N]" taken out (the text that goes with the pictures). */
export const withoutPictures = (text: string): string =>
  text
    .replace(PICTURE, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([.,!?])/g, "$1")
    .trim();
