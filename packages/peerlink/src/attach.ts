// A file goes with a message, the way a person gives a file to their own agent in a prompt. Which words of a message
// line are files (and leave the text), and which stay words. The rule never sends a file by accident: a file that leaves
// this computer by accident is a privacy fault.
//   - "@path": the mark that Claude Code itself uses for a file. It attaches when it names a file. "@docs/notes.md" that
//     names no file is an error (a wrong path must not go as words); "@sara" (no folder, no extension) stays words.
//   - A path that a terminal writes when a file is dragged in: absolute ("/Users/sara/a.png", "C:\a.png") or from the
//     home folder ("~/a.png"), as it is, in quotes, or with "\ " before a space. Only in the person's own typed line, and
//     only when it names a regular file that exists. Else it stays words.
//   - A relative path in a sentence ("look at src/app.ts") stays words.
import { statSync } from "node:fs";
import { isSecretPath } from "../../../plugin/hooks/guard.mjs";
import os from "node:os";
import path from "node:path";

export interface Attached {
  /** The text with the attached files taken out. */
  text: string;
  /** The files, as absolute paths, in the order of the line (each one once). */
  files: string[];
  /** "@x" words that look like a path and name no file here. */
  missing: string[];
  /** The files that the line marks with "@" (the rest: dragged paths). */
  marked: string[];
  /** Paths with no mark that name a secret file (keys, .env, credentials, peerlink's own folder): they stay words. */
  secret: string[];
}

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

const home = (p: string): string => (/^~[\\/]/.test(p) ? path.join(os.homedir(), p.slice(2)) : p === "~" ? os.homedir() : p);
/** "my\ file.png" -> "my file.png" (a terminal's sign before a space, a bracket or a quote). */
const unescape = (p: string): string => p.replace(/\\([ \t'"()&;\[\]{}!$`,])/g, "$1");
/** A path of the whole computer, as a terminal writes a dragged file. */
const ABSOLUTE = /^(?:\/|~[\\/]|[A-Za-z]:[\\/])/;
/** Signs that end a sentence and are no part of a path. */
const TAIL = /[.,;:!?)\]}'"]+$/;

/** One path in a line: the file it names, or null. Signs at the end that end a sentence are tried without. */
function named(raw: string, cwd: string): string | null {
  for (const p of [raw, raw.replace(TAIL, "")]) {
    if (!p) continue;
    const abs = path.resolve(cwd, home(p));
    if (isFile(abs)) return abs;
  }
  return null;
}

/**
 * The files of a message line. `dragged`: the person's own typed line (a dragged path attaches); an agent's line attaches
 * only what it marks with "@".
 */
export function findAttachments(text: string, cwd: string, opts: { dragged: boolean }): Attached {
  const files: string[] = [];
  const missing: string[] = [];
  const marked: string[] = [];
  const secret: string[] = [];
  // [start, end) of each part that is a file: it leaves the text.
  const cut: Array<[number, number]> = [];
  const add = (abs: string, start: number, end: number): void => {
    if (!files.includes(abs)) files.push(abs);
    cut.push([start, end]);
  };
  // "@path", '@"a b.png"', "@my\ file.png". (Only at the start of a word: "sara@example.com" is words.)
  const at = /(^|\s)@(?:"([^"\n]+)"|'([^'\n]+)'|((?:\\.|[^\s])+))/g;
  for (let m: RegExpExecArray | null; (m = at.exec(text)); ) {
    const start = m.index + m[1]!.length;
    if (m[4] === undefined) {
      const raw = m[2] ?? m[3]!;
      const abs = named(raw, cwd);
      if (abs) (add(abs, start, start + raw.length + 3), marked.push(abs));
      else missing.push(`@${raw}`);
      continue;
    }
    // (A sign that ends the sentence stays in the text: "see @a.md." keeps its ".".)
    const whole = path.resolve(cwd, home(unescape(m[4])));
    const short = m[4].replace(TAIL, "");
    if (isFile(whole)) (add(whole, start, start + 1 + m[4].length), marked.push(whole));
    else if (short && isFile(path.resolve(cwd, home(unescape(short))))) (add(path.resolve(cwd, home(unescape(short))), start, start + 1 + short.length), marked.push(path.resolve(cwd, home(unescape(short)))));
    else if (/[\\/]|\.[A-Za-z0-9]{1,8}$/.test(short)) missing.push(`@${unescape(short)}`);
  }
  if (opts.dragged) {
    // In quotes: '/Users/sara/My Files/a.png'.
    const quoted = /(^|\s)(["'])((?:\/|~[\\/]|[A-Za-z]:[\\/])[^"'\n]*)\2/g;
    for (let m: RegExpExecArray | null; (m = quoted.exec(text)); ) {
      const start = m.index + m[1]!.length;
      if (cut.some(([a, b]) => start >= a && start < b)) continue;
      const abs = named(m[3]!, cwd);
      // (A secret file with no mark stays words: a path in a sentence must never send keys.)
      if (abs && isSecretPath(abs, cwd)) secret.push(abs);
      else if (abs) add(abs, start, start + m[3]!.length + 2);
    }
    // As it is, or with "\ " before each space. A name with plain spaces (no sign before them): the longest run of words
    // that names a file (at most 12 words).
    const words = [...text.matchAll(/(?:\\.|[^\s])+/g)].map((w) => ({ s: w.index!, e: w.index! + w[0].length, t: w[0] }));
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      if (!ABSOLUTE.test(w.t) || cut.some(([a, b]) => w.s >= a && w.s < b)) continue;
      let hit: { abs: string; end: number; used: string } | null = null;
      for (let k = Math.min(words.length, i + 12); k > i; k--) {
        const used = text.slice(w.s, words[k - 1]!.e);
        if (/\n/.test(used)) continue;
        const abs = named(unescape(used), cwd);
        if (abs) {
          hit = { abs, end: words[k - 1]!.e, used };
          break;
        }
      }
      if (!hit) continue;
      if (isSecretPath(hit.abs, cwd)) {
        if (!secret.includes(hit.abs)) secret.push(hit.abs);
        while (i + 1 < words.length && words[i + 1]!.s < hit.end) i++;
        continue;
      }
      // (The sign that ends the sentence stays in the text.)
      const tail = isFile(path.resolve(cwd, home(unescape(hit.used)))) ? 0 : (TAIL.exec(hit.used)?.[0].length ?? 0);
      add(hit.abs, w.s, hit.end - tail);
      while (i + 1 < words.length && words[i + 1]!.s < hit.end) i++;
    }
  }
  let out = text;
  for (const [a, b] of [...cut].sort((x, y) => y[0] - x[0])) out = `${out.slice(0, a)}${out.slice(b)}`;
  // (Only the spaces that the files left: line breaks and the text's own spacing stay.)
  out = out.replace(/[ \t]{2,}/g, (s, i: number) => (i === 0 ? "" : " ")).replace(/[ \t]+$/gm, "").replace(/^[ \t]+(?=\S)/, "").replace(/[ \t]+([.,;:!?])/g, "$1");
  return { text: out.trim() === "" ? "" : out, files, missing, marked: marked.filter((x, i) => marked.indexOf(x) === i), secret };
}

/** Does a message line name a file in a way that attaches it? (Cheap: no disk.) */
export function mayAttach(text: string, dragged: boolean): boolean {
  return /(^|\s)@\S/.test(text) || (dragged && /(^|\s)["']?(?:\/|~[\\/]|[A-Za-z]:[\\/])/.test(text));
}

/** "~/a.png" written as the person reads it: the home folder as "~". */
export function shortPath(p: string): string {
  const h = os.homedir();
  return p.startsWith(h + path.sep) ? `~${p.slice(h.length)}` : p;
}

