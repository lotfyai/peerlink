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
      ? step("choose the row for this person", `peerlink share with ${named}`)
      : step("send a message", "peerlink message <name>: <text>");
  return answer(failed(`peerlink does not know "${first === "allow" ? "allow ... to run" : first}"`), { notes: ['Tasks are gone. "Always allow" does that work now.'], next });
}
