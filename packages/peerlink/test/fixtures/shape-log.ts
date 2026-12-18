// The file where the tests' build writes every screen that breaks the rule of a screen (src/screen-gate.ts). One file for
// each copy of the code, so that two runs in two folders never meet.
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const SHAPE_LOG = path.join(os.tmpdir(), `peerlink-shape-${createHash("sha256").update(pkg).digest("hex").slice(0, 12)}.jsonl`);
/** "collect": the run writes the list (SHAPE_LOG and its .txt) and does not fail on it. */
export const COLLECT = process.env.PEERLINK_SHAPE === "collect";

