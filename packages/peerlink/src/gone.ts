// Tasks are gone from peerlink: "Always allow" does that work with one rule. A line with a task word of an earlier
// version ("task sara: run the tests", "tasks", "tasks on sara", "allow sara to run: npm test", "disallow ...") is still
// a line for peerlink. In every place it gets this one answer: the result, one fact, and one next step.
import { GONE } from "../../../plugin/hooks/root.mjs";
import { answer, failed, step } from "./say.ts";

/** The answer to the words after the root when they hold a word that peerlink has no more; else null. */
export function goneAnswer(words: string): string | null {
  const w = words.trim().replace(/^peerlink\s+/i, "");
  if (!GONE.test(w)) return null;
  const first = /^[a-z]+/i.exec(w)![0].toLowerCase();
  // "task sara: run the tests": the same text goes as a message. A long text, or one with line breaks, is not repeated.
  const sent = /^task\s+([^:\n]{1,80}?)\s*:\s*(\S[\s\S]*)$/i.exec(w);
  const text = sent ? sent[2]!.trim() : "";
  // "tasks on sara", "allow sara to run: npm test": the person that the line names.
  const named = /^(?:tasks\s+(?:on|off)|allow|disallow)\s+([^:\n]{1,80}?)(?:\s+to\s+run\s*:[\s\S]*)?$/i.exec(w)?.[1]?.trim();
  const next = sent
    ? step("send it as a message", `peerlink message ${sent[1]!.trim()}: ${text.includes("\n") || text.length > 200 ? "<text>" : text}`)
    : named
      ? step("choose the row for this person", `peerlink share ${named}`)
      : step("send a message", "peerlink message <name>: <text>");
  return answer(failed(`peerlink does not know "${first === "allow" ? "allow ... to run" : first}"`), { notes: ['Tasks are gone. "Always allow" does that work now.'], next });
}

/**
 * The file commands of an earlier version ("send sara the file a.png", "file sara: a.png", "files", "files off sara",
 * "get a.png", "save a.png", "read a.md"): a file is part of a message now, in both directions. The one answer with the
 * new way; nothing is done. null: no such line.
 */
export function oldFileAnswer(words: string): string | null {
  const w = words.trim().replace(/^peerlink\s+/i, "");
  let who: string | undefined;
  let file: string | undefined;
  let m: RegExpExecArray | null;
  if ((m = /^send\s+(?!the\s)(\S{1,40})\s+the\s+files?\b\s*:?\s*(\S[^\n,]*)?/i.exec(w))) [who, file] = [m[1], m[2]];
  else if ((m = /^send\s+the\s+files?\s+(?:to\s+(\S{1,40})\s*:\s*(\S[^\n,]*)?|(\S[^\n]*?)\s+to\s+(\S{1,40})\s*$)/i.exec(w))) [who, file] = [m[1] ?? m[4], (m[2] ?? m[3])?.split(",")[0]];
  else if ((m = /^send\s+the\s+files?\b/i.exec(w))) [who, file] = [undefined, undefined];
  else if ((m = /^file\s+([^:\n]{1,40}?)\s*:\s*(\S[^\n,]*)?/i.exec(w))) [who, file] = [m[1], m[2]];
  else if (/^file(?:\s|$)/i.test(w)) [who, file] = [undefined, undefined];
  else if ((m = /^send\s+(\S[^\n:]*?)\s+to\s+(\S{1,40})$/i.exec(w)) && /[\\/]|\.[A-Za-z0-9]{1,8}$/.test(m[1]!)) [who, file] = [m[2], m[1]];
  else if (/^(?:files(?:\s+(?:on|off)\b.*)?|(?:allow|stop)\s+files\s+from\b.*|get|save|read)(?:\s|$)/i.test(w))
    return answer("Files come with their message now", { notes: ["Your agent sees a picture and reads a text file with it."], next: step("put one in your project, ask your agent", "put the picture in public/") });
  else return null;
  const path = file && !/\s/.test(file.trim()) ? file.trim().replace(/^@/, "") : "<path>";
  return answer("Files go with a message now", { next: step("send one", `peerlink message ${who?.trim() || "<name>"}: here it is @${path}`) });
}
