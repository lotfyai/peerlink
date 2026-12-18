// What the agent gets for the files of a message when it reads the message (read_held): the way a person gives a
// picture or a file to their own agent in a prompt. A picture as an image block, so the model sees it; a text file as a
// text block; and for every file the place where the exact file is kept, so the agent can open it with its own tools or
// copy it where the person asks. An agent program that shows no image block still gets the text lines.
import { promises as fs } from "node:fs";
import { isUtf8Text, sizeText, sniff } from "./files.ts";
import { neutralize } from "./safety.ts";
import { shownText } from "./access.ts";

/** The key of a tool result that holds content blocks of its own (never part of the JSON text). */
export const BLOCKS = Symbol.for("peerlink.content-blocks");

export type ContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** A picture up to this size goes as an image block. */
export const PICTURE_MAX = 3_000_000;
/** A text file up to this size goes as a text block. */
export const TEXT_MAX = 60_000;
const PICTURES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export interface ReceivedFile {
  name: string;
  size: number;
  /** Where the exact file is kept; null: it is not here (the line says why). */
  path: string | null;
  /** Why the file is not here. */
  problem?: string;
  /** A long message (a text too long for one message): its text is the message. */
  long?: boolean;
}

/** One file: its blocks (a picture, a text) and its line (where it is). */
export async function blocksFor(f: ReceivedFile): Promise<{ blocks: ContentBlock[]; line: string }> {
  if (!f.path) return { blocks: [], line: `${f.name} is not here: ${f.problem ?? "it could not be fetched"}.` };
  const line = `${f.name} (${sizeText(f.size)}) is at ${f.path}`;
  let bytes: Uint8Array;
  try {
    const st = await fs.stat(f.path);
    // (Only what goes as a block is read into memory.)
    if (st.size > Math.max(PICTURE_MAX, TEXT_MAX) && !f.long) return { blocks: [], line };
    bytes = f.long ? await head(f.path, TEXT_MAX) : new Uint8Array(await fs.readFile(f.path));
  } catch {
    return { blocks: [], line: `${f.name} is not here any more: received files are deleted after 24 hours. Ask the sender to send it again.` };
  }
  const type = sniff(bytes);
  if (type && PICTURES.has(type) && bytes.length <= PICTURE_MAX) return { blocks: [{ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: type }], line };
  if (f.long) {
    const text = new TextDecoder().decode(bytes).replace(/�$/, "");
    const all = f.size <= TEXT_MAX;
    return { blocks: [{ type: "text", text: `Long message (${sizeText(f.size)})${all ? "" : `, its first ${sizeText(TEXT_MAX)}; all of it is in the file below`}:\n${neutralize(shownText(text).text)}` }], line };
  }
  if (!type && bytes.length <= TEXT_MAX && isUtf8Text(bytes)) return { blocks: [{ type: "text", text: `File ${f.name} (${sizeText(f.size)}):\n${neutralize(new TextDecoder().decode(bytes))}` }], line };
  return { blocks: [], line };
}

/** The first `n` bytes of a file (a long message can be some MB). */
async function head(file: string, n: number): Promise<Uint8Array> {
  const h = await fs.open(file, "r");
  try {
    const b = Buffer.alloc(n);
    const { bytesRead } = await h.read(b, 0, n, 0);
    return new Uint8Array(b.subarray(0, bytesRead));
  } finally {
    await h.close();
  }
}
