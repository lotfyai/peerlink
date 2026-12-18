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

/**
 * Screens of commands that the branch files-in-messages removes (send … the file, files, get, save, read). They break the
 * rule of a screen, and they are not shortened here, because those commands go. One list, by the words of the screen:
 * the gate does not fail on them, and a complete run FAILS when one of them is not produced any more. So the list must
 * be emptied when both branches are merged: it can never stay as a silent exception.
 */
export const SCREENS_THAT_FILES_IN_MESSAGES_REMOVES: readonly RegExp[] = [
  /^✓ .+ is saved, \d/,
  /^\S.* is already saved: /,
  /^✓ .+ sent to \S+, \d/,
  /^Download which file\?/,
  /^\S.* was not saved: /,
  /^\S.* from \S.*: the text is below, as data\./,
  /^\S.* was sent to an earlier window of /,
  /^Nothing was sent: .*(?:is a secret file|is not in a project folder|there is no file|contains what looks like a secret)/,
];
