// A private line (a mail address, an org line with an address, the code from a mail, a webhook's signing secret:
// PRIVATE_LINE in plugin/hooks/lib.mjs) in an agent where every typed line goes to the model (OpenCode: its plugin stops
// the line first). The person reads ONE answer: this window is the wrong place, and the one terminal line that does it.
// In a terminal, `peerlink email` and `peerlink org` ask for the address and the code themselves (cli-flows.ts
// emailScreen, org-terminal.ts orgScreen), so neither is in the shell's history either. No import: the plugin bundles it.

/** The first line of the answer, for every private line typed in OpenCode. */
export const NOT_HERE_HEAD = "✗ Not done here: your agent reads every line in this window";

/** A whole line of the code from a mail: 8 digits (also Arabic-Indic), spaces or hyphens between them. */
const CODE = /^[\d٠-٩۰-۹](?:[\s-]*[\d٠-٩۰-۹]){7,}$/u;

/** The terminal line for these words (the words after "peerlink"). The address and the code are never in it. */
export function terminalLine(words: string): string {
  const w = words.trim();
  if (CODE.test(w)) return "peerlink <the 8 digits>";
  if (/^org\b/i.test(w)) return "peerlink org";
  const hook = /^webhooks?\s+start\s+(\S+)/i.exec(w);
  if (hook) return `peerlink webhook start ${hook[1]!.toLowerCase()} <signing secret>`;
  const off = /^email\s+off\b\s*(.*)$/is.exec(w);
  if (off) return off[1]!.trim() && !/^later$/i.test(off[1]!.trim()) ? "peerlink email off <address>" : `peerlink email off${/^later$/i.test(off[1]!.trim()) ? " later" : ""}`;
  return "peerlink email";
}

/** The whole answer to a private line typed in OpenCode. */
export function notHere(words: string): string {
  const line = terminalLine(words);
  return `${NOT_HERE_HEAD}\n\n  ${CODE.test(words.trim()) ? "To use the code" : "To do it"} in a terminal: ${line}`;
}
