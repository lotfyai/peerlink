// The word in front of a peerlink command, in one place. A person types "/peer share sara" in Claude Code, OpenCode and
// Antigravity, "$peerlink share sara" in Codex, and "peerlink share sara" (no sign) everywhere: in a terminal, and in every
// agent as the form that always works. Every text of peerlink is written with the plain form; `shown` gives it the form
// of the place where a person reads it, so no text holds a sign of its own.
// (plugin-anywhere/hooks/root.mjs is a copy of this file: the two plugins are installed apart. A test compares them.)

/**
 * The root that a person types in each place. "$peer" is no root in Codex: it is a normal name of a variable in code
 * (PHP, Perl, a shell), so a sentence about code can start with it.
 */
export const ROOT = { claude: "/peer", opencode: "/peer", antigravity: "/peer", codex: "$peerlink", terminal: "peerlink" };

/** The root of the list in Claude Code when another tool has "/peer" there. */
export const ROOT_TAKEN = "/peerlink";

/** The rows of an agent's own list ("/peer-share", "$peerlink-share"): the words of every day. */
export const ROWS = ["message", "reply", "send", "share", "unshare", "inbox", "status"];

/**
 * Every word that a session takes after the root. (The words of a terminal alone, setup, uninstall, backup, restore,
 * whoami and version, are not here: their line stays "peerlink uninstall" in every place.)
 */
export const WORDS = ["message", "msg", "tell", "reply", "send", "file", "files", "get", "save", "read", "task", "tasks", "allow", "disallow", "invite", "uninvite", "add", "connect", "accept", "deny", "share", "unshare", "ask", "requests", "inbox", "block", "unblock", "remove", "status", "sessions", "help", "doctor", "mcp", "webhook", "webhooks", "rename", "username", "email", "yes", "no", "confirm"];

/** "peerlink status", "peerlink 1", "peerlink 2: <text>", "peerlink 4821 7730", "peerlink <command>": a line to type. */
const TYPED = new RegExp(`(?<![\\w./$@:-])peerlink (?=(?:${WORDS.join("|")})\\b|\\d{1,2}(?=:|\\s|$|[.,)"'\`])(?!\\.\\d)|\\d{4}[ -]?\\d{4}\\b|<)`, "g");
/** "in a terminal: peerlink doctor": that line is for the program, in every place. */
const FOR_A_TERMINAL = /\b(?:terminal|shell)\b[^:\n]*:\s*`?peerlink /i;
const UNDER_A_TERMINAL = /\b(?:terminal|shell)\b[^:\n]*:\s*$/i;

/**
 * A text of peerlink in the form of one place. `root`: ROOT of that place ("/peer", "$peerlink"), ROOT_TAKEN, or
 * "peerlink" (nothing changes). Only a line to type changes; "peerlink is on in this session" stays. (The line of an
 * invite, "peer accept <link>", goes to another person in any place: it has no root of a place, and nothing changes it.)
 */
export function shown(text, root) {
  if (typeof text !== "string" || !root || root === "peerlink" || !text.includes("peerlink ")) return text;
  const lines = text.split("\n");
  // (A line that ends with "... from your terminal:" names the line under it.)
  return lines.map((line, i) => (FOR_A_TERMINAL.test(line) || (i > 0 && UNDER_A_TERMINAL.test(lines[i - 1])) ? line : line.replace(TYPED, `${root} `))).join("\n");
}

/**
 * A typed line that starts with a sign and a root: "/peer share sara", "/peer-share sara", "$peerlink-to-sara-payments hi",
 * "/peerlink:message sara: hi" (a row of a plugin, as Antigravity names it). `slash`, `dollar`: the roots that this place
 * takes with that sign. Returns the name of the row ("" for the root itself), the sign before it ("-" or ":") and the rest
 * of the line; null: no such line.
 * ("/peer/handler.ts" and "$peer->send()" are no roots: a space, a colon or the end must follow.)
 */
export function typedRoot(text, { slash = [], dollar = [] } = {}) {
  const m = /^([/$])(peer(?:link)?)(?:([-:])([a-z0-9][a-z0-9-]{0,63}))?(?=[\s:]|$)([\s\S]*)$/i.exec(typeof text === "string" ? text.trim() : "");
  if (!m || !(m[1] === "/" ? slash : dollar).includes(m[2].toLowerCase())) return null;
  return { sign: m[1], root: m[2].toLowerCase(), sep: m[3] ?? "", name: (m[4] ?? "").toLowerCase(), rest: m[5] };
}

/** The roots that each place takes with a sign. (The plain word peerlink, with no sign, counts everywhere.) */
export const SIGNED = { claude: { slash: ["peer"] }, opencode: { slash: ["peer"] }, antigravity: { slash: ["peer"] }, codex: { dollar: ["peerlink"] }, terminal: {} };
