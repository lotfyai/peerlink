// Pasted text in a prompt. Claude Code shows a long paste as "[Pasted text #1 +1027 lines]" and gives the
// hooks the whole text, wrapped (seen in Claude Code 2.1.350):
//   message sara: \n\n<pasted_content id="8590">\n<the text>\n</pasted_content id="8590">\n
// A short paste (a few words) comes as plain text. Codex expands its "[Pasted Content N chars]" to the raw
// text, with no wrapper.

/** One wrapped paste: the opening and the closing tag carry the same id. */
const PASTE = /\n*<pasted_content id="([A-Za-z0-9_-]{1,40})">\n([\s\S]*?)\n<\/pasted_content id="\1">\n?/g;

export interface Unwrapped {
  /** The prompt with each paste put back as plain text (a blank line around it). */
  text: string;
  /** How many wrapped pastes there were. */
  pastes: number;
  /** Only what the person typed (the parts outside the pastes), joined by spaces. */
  typed: string;
}

/** Take Claude Code's paste wrappers out of a prompt. Text without a wrapper comes back as it is. */
export function unwrapPastes(prompt: string): Unwrapped {
  const typed: string[] = [];
  const parts: string[] = [];
  let last = 0;
  let pastes = 0;
  for (const m of prompt.matchAll(PASTE)) {
    const before = prompt.slice(last, m.index);
    typed.push(before);
    parts.push(pastes === 0 ? before.trimEnd() : before.trim(), m[2]!);
    last = m.index! + m[0].length;
    pastes++;
  }
  if (!pastes) return { text: prompt, pastes: 0, typed: prompt };
  const tail = prompt.slice(last);
  typed.push(tail);
  parts.push(tail.trim());
  return { text: parts.filter((p, i) => i === 0 || p !== "").join("\n\n"), pastes, typed: typed.join(" ").replace(/ {2,}/g, " ") };
}

/** "80 KB, 1,028 lines": the size of a text for a person (bytes decide every limit; lines help to picture it). */
export function textSize(text: string): string {
  const bytes = Buffer.byteLength(text, "utf8");
  const size = bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1).replace(/\.0$/, "")} MB` : bytes >= 1000 ? `${Math.round(bytes / 1000)} KB` : `${bytes} bytes`;
  const lines = text.split("\n").length;
  return `${size}, ${lines.toLocaleString("en-US")} line${lines === 1 ? "" : "s"}`;
}
