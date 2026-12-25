// The word in front of a peerlink command, in one place. A person types "/peer share sara" in Claude Code, OpenCode and
// Antigravity, "$peerlink share sara" in Codex, and "peerlink share sara" (no sign) everywhere: in a terminal, and in every
// agent as the form that always works. Every text of peerlink is written with the plain form; `shown` gives it the form
// of the place where a person reads it, so no text holds a sign of its own.
// A terminal has a second, short name of the program, "peer", where setup added it (another program can have that name):
// a line for a terminal is "peer doctor" there, and "peerlink doctor" on every other computer.
// (plugin-anywhere/hooks/root.mjs is a copy of this file: the two plugins are installed apart. A test compares them.)

/**
 * The root that a person types in each place. "$peer" is no root in Codex: it is a normal name of a variable in code
 * (PHP, Perl, a shell), so a sentence about code can start with it.
 */
export const ROOT = { claude: "/peer", opencode: "/peer", antigravity: "/peer", codex: "$peerlink", terminal: "peerlink" };

/** The root of the list in Claude Code when another tool has "/peer" there. */
export const ROOT_TAKEN = "/peerlink";

/** The rows of an agent's own list ("/peer-share", "$peerlink-share"): the words of every day. */
export const ROWS = ["message", "reply", "share", "unshare", "inbox", "status"];

/**
 * Every word that a session takes after the root. (The words of a terminal alone are in TERMINAL_WORDS: their line has
 * the name of the program in every place, "peerlink uninstall" or "peer uninstall".)
 */
export const WORDS = ["message", "msg", "tell", "reply", "send", "file", "files", "get", "save", "read", "allow", "invite", "uninvite", "add", "connect", "accept", "deny", "share", "unshare", "ask", "requests", "inbox", "block", "unblock", "remove", "status", "sessions", "help", "doctor", "mcp", "webhook", "webhooks", "rename", "username", "email", "org", "service", "stop", "yes", "no", "confirm", "not", "result"];

/**
 * Words that peerlink had and has no more: tasks ("task sara: <text>", "tasks", "tasks on sara", "allow sara to run:
 * <command>", "disallow ..."). They are no commands, and no list holds them. A line with one after the root is still a
 * line for peerlink: it gets one fixed answer (gone.ts) and never goes to the agent as a request.
 */
export const GONE = /^(?:tasks?(?=\s|:|$)|disallow(?=\s|$)|allow\s+[^:\n]{1,80}?\s+to\s+run\s*:)/i;

/** The words that only a terminal takes: no session has a form for them. */
export const TERMINAL_WORDS = ["setup", "update", "uninstall", "backup", "restore", "whoami", "version", "opencode", "hook"];

/** The words that "Did you mean" offers: every word of the table but the old ones that folded, and the answers. */
const OFFERED = () => WORDS.filter((w) => !["result", "not", "tell", "file", "files", "get", "save", "read", "send", "add", "connect", "uninvite", "requests", "webhooks", "confirm", "yes", "no", "deny", "allow", "sessions"].includes(w));

/** How many letters differ between two words (insert, delete, change one letter). */
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      // (Two letters that changed places count as one: "hepl", "stauts".)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  return d[a.length][b.length];
}

/**
 * A word that peerlink does not know, typed after the root ("/peer shar sara", "/peer endpoint returns 500"): the answer
 * in the plain form (`shown` gives it the form of the place). The nearest command word with the rest of the line, or no
 * next step but the agent. Never "is not a contact".
 */
export function unknownWord(word, rest = "") {
  const w = String(word).toLowerCase().replace(/[^\p{L}\p{N}-]/gu, "").slice(0, 30);
  const near = w.length >= 3 ? OFFERED().map((x) => [x, distance(w, x)]).filter(([x, n]) => n <= (x.length > 5 ? 2 : 1)).sort((a, b) => a[1] - b[1])[0]?.[0] : undefined;
  const tail = String(rest).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 80);
  return `✗ peerlink does not know "${w}"\n\n  ${near ? `Did you mean: peerlink ${near}${tail ? ` ${tail}` : ""}` : "To see all commands: peerlink help"}`;
}

/** Is this the first word after the root of a command that peerlink knows (or a form that the helper reads itself)? */
export function knownFirstWord(word) {
  const w = String(word).toLowerCase();
  return WORDS.includes(w) || TERMINAL_WORDS.includes(w) || ["name", "stop", "mute", "unmute", "off", "all"].includes(w) || /^\d{1,2}:?$/.test(w) || /[/:\d#]/.test(w) || GONE.test(w);
}

/** The two names of the program in a terminal. "peer" exists only where setup added it. */
export const PROGRAMS = ["peerlink", "peer"];

/** "a peerlink backup file", "another peerlink setup", "5 peerlink sessions": the name in a sentence, not a line to type. */
const IN_A_SENTENCE = "(?<!\\b(?:[Aa]|[Aa]n|[Tt]he|[Aa]nother|[Tt]his|[Tt]hat|[Nn]o|[Yy]our|\\d+) )";
/** "peerlink status", "peerlink 1", "peerlink 2: <text>", "peerlink 4821 7730", "peerlink <command>": a line to type. */
const typed = (words, before = "(?<![\\w./$@:-])") => new RegExp(`${IN_A_SENTENCE}${before}peerlink (?=(?:${words.join("|")})\\b|\\d{1,2}(?=:|\\s|$|[.,)"'\`])(?!\\.\\d)|\\d{4}[ -]?\\d{4}\\b|<)`, "g");
const TYPED = typed(WORDS);
/** The same with the words of a terminal: what a person can type after the name of the program. */
const TYPED_IN_TERMINAL = typed([...WORDS, ...TERMINAL_WORDS]);
/** "peerlink uninstall": a line for a terminal, wherever it stands. */
const TERMINAL_ONLY = new RegExp(`${IN_A_SENTENCE}(?<![\\w./$@:-])peerlink (?=(?:${TERMINAL_WORDS.join("|")})\\b)`, "g");
/** "in a terminal: peerlink doctor": that line is for the program, in every place. */
const FOR_A_TERMINAL = /\b(?:terminal|shell)\b[^:\n]*:\s*`?peerlink /i;
const UNDER_A_TERMINAL = /\b(?:terminal|shell)\b[^:\n]*:\s*$/i;

/**
 * A text of peerlink in the form of one place. `root`: ROOT of that place ("/peer", "$peerlink"), ROOT_TAKEN, or
 * "peerlink" (nothing changes). Only a line to type changes; "peerlink is on in this session" stays. (The line of an
 * invite, "peer accept <link>", goes to another person in any place: it has no root of a place, and nothing changes it.)
 * `terminal`: the name of the program in a terminal of this computer, "peer" or "peerlink". A line for a terminal
 * ("in a terminal: peerlink doctor", and "peerlink uninstall" anywhere) gets that name and never the root of the place.
 */
export function shown(text, root, terminal = "peerlink") {
  if (typeof text !== "string" || !text.includes("peerlink ")) return text;
  const here = Boolean(root) && root !== "peerlink";
  const short = PROGRAMS.includes(terminal) && terminal !== "peerlink";
  if (!here && !short) return text;
  const lines = text.split("\n");
  return lines
    .map((line, i) => {
      // (A line that ends with "... from your terminal:" names the line under it.)
      if (FOR_A_TERMINAL.test(line) || (i > 0 && UNDER_A_TERMINAL.test(lines[i - 1]))) return short ? line.replace(TYPED_IN_TERMINAL, `${terminal} `) : line;
      const typedHere = here ? line.replace(TYPED, `${root} `) : line;
      return short ? typedHere.replace(TERMINAL_ONLY, `${terminal} `) : typedHere;
    })
    .join("\n");
}

/** What a person copies as one piece: a link, the line of an invite with its link, or one long word (a secret, a path). */
const COPIED = /^(.*?)((?:(?:\/|\$)?peer(?:link)? accept |npx (?:-y )?)?https?:\/\/\S+|(?<!\S)\S{40,})$/;

/**
 * A link or a secret that does not fit behind its label: alone on the next line, from the left edge. An agent folds a long line by
 * itself and starts the rest of it under the text, so what was copied got spaces in the middle. At the left edge there are
 * none, and a browser or an app takes both parts as one address. `columns`: the signs that fit in a line of this window.
 * (A line of a message that the screen quotes stays as it is.)
 */
export function linksApart(text, columns = 80) {
  if (typeof text !== "string") return text;
  return text
    .split("\n")
    .flatMap((line) => {
      const m = line.length > columns && !/^\s*(?:│|>)/.test(line) ? COPIED.exec(line) : null;
      return m ? [...(m[1].trim() ? [m[1].trimEnd()] : []), m[2]] : [line];
    })
    .join("\n");
}

/** A colour or a style of a terminal stands before the word (a command in bold). */
const TYPED_ON_A_SCREEN = typed([...WORDS, ...TERMINAL_WORDS], "(?<=^|[^\\w./$@:-]|\\x1b\\[[0-9;]*m)");
/** "In the chat box of that session, type: peerlink share sara": a line for a session, read in a terminal. */
const FOR_A_SESSION = /\b(?:session|chat box|window)\b[^:\n]*:\s*(?:\x1b\[[0-9;]*m)*`?peerlink /i;
const HEAD_OF_A_SESSION = /\b(?:session|chat box|window)\b[^:\n]*:\s*$/i;
const plain = (line) => line.replace(/\x1b\[[0-9;]*m/g, "");
const indent = (line) => /^\s*/.exec(plain(line))[0].length;

/**
 * A text that a terminal shows, with the name of the program on this computer: "peer doctor" where `terminal` is "peer".
 * A line for a session stays as it is ("In the chat box, type: peerlink share sara": the plain word peer is no command
 * in an agent), and so do the lines under a head that names a session. A column keeps its place: the spaces after a
 * shorter command get longer. `under`: kept between the calls of one screen that is written line by line (`head`: the
 * indent of the head of a session whose lines come now).
 */
export function shownInTerminal(text, terminal, under = { head: null }) {
  if (typeof text !== "string" || !PROGRAMS.includes(terminal) || terminal === "peerlink") return text;
  const lost = "peerlink".length - terminal.length;
  return text
    .split("\n")
    .map((line) => {
      const p = plain(line);
      if (under.head !== null && p.trim() && indent(line) <= under.head) under.head = null;
      if (under.head !== null) return line;
      if (HEAD_OF_A_SESSION.test(p)) {
        under.head = indent(line);
        return line;
      }
      if (!line.includes("peerlink ")) return line;
      if (FOR_A_SESSION.test(line)) return line;
      // (The parts between runs of two or more spaces: each run takes the signs that its part lost.)
      return line
        .split(/( {2,})/)
        .map((part, i, parts) => {
          if (i % 2) return part + " ".repeat(lost * ((parts[i - 1].match(TYPED_ON_A_SCREEN) ?? []).length));
          return part.replace(TYPED_ON_A_SCREEN, `${terminal} `);
        })
        .join("");
    })
    .join("\n");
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

/** A whole invite link, in each form that peerlink makes (the short one, and the long one with "," or "&"). */
export const INVITE_LINK = /^https:\/\/peerlink-cli\.com\/i\/(?:#[A-Za-z0-9_-]{22}(?:[,&]r=[A-Za-z0-9.%_~-]{1,300})?|[A-Za-z0-9_-]{16,64}#k=[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}[,&]r=[A-Za-z0-9.%_~-]{1,300})$/;
/**
 * The line of an invite that a paste broke in two ("peer accept https://peerlink-cli.com/i/#AbCd" and "Ef,r=..." on the
 * next line): one line again, when the parts make one whole link. Else the text as it is.
 */
export function joinedInvite(text) {
  if (typeof text !== "string" || !/[\r\n]/.test(text)) return text;
  const m = /^((?:[/$]?peer(?:link)?)\s+accept\s+)(https:\/\/peerlink-cli\.com\/i\/\S*(?:\s*[\r\n]+\s*\S+)+?)((?:[ \t]+as[ \t]+\S.{0,39})?)$/i.exec(text.trim());
  if (!m) return text;
  const link = m[2].replace(/\s+/g, "");
  // A first line that is a whole link already, and a next line of letters only ("yes"), are two lines: never joined.
  const first = m[2].split(/\s/)[0];
  if (INVITE_LINK.test(first) && /^[A-Za-z]*$/.test(link.slice(first.length))) return text;
  return INVITE_LINK.test(link) ? `${m[1]}${link}${m[3]}` : text;
}
/** The roots that each place takes with a sign. (The plain word peerlink, with no sign, counts everywhere.) */
export const SIGNED = { claude: { slash: ["peer"] }, opencode: { slash: ["peer"] }, antigravity: { slash: ["peer"] }, codex: { dollar: ["peerlink"] }, terminal: {} };

/**
 * A prompt that is only the secret of a service, while a webhook of this computer waits for it ("webhook start sentry"
 * showed the URL and asked for the secret, and a person pastes the secret alone): the line that it stands for, or null.
 * `marker` is run/secret-open (hook-local.ts): the names of the webhooks that wait, never a secret. Only a text in the exact
 * form of a waiting service is taken; every other prompt goes to the agent as before.
 */
const SECRET_FORMS = { stripe: /^whsec_[A-Za-z0-9+/=_-]{16,190}$/, gitlab: /^whsec_[A-Za-z0-9+/=]{16,190}$/, slack: /^[0-9a-f]{32}$/i, linear: /^lin_wh_[A-Za-z0-9]{10,190}$/, sentry: /^[0-9a-f]{64}$/i };
export function secretLine(prompt, marker, now = Date.now()) {
  if (typeof prompt !== "string" || prompt.length > 400 || !marker) return null;
  const t = prompt.replace(/<\/?pasted_content\b[^>]*>/g, "").trim();
  if (t.length < 24 || /\s/.test(t)) return null;
  let m = null;
  try {
    m = JSON.parse(String(marker));
  } catch {
    return null;
  }
  if (!Array.isArray(m?.waits) || !(Number(m.until) > now)) return null;
  const hits = m.waits.filter((w) => Object.hasOwn(SECRET_FORMS, String(w?.service)) && SECRET_FORMS[w.service].test(t) && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(String(w.name)));
  if (!hits.length) return null;
  // (Two that wait at one service: with no name, and peerlink asks which one.)
  const { service } = hits.at(-1);
  const same = hits.filter((w) => w.service === service);
  return `webhook start ${service} ${same.length === 1 ? `${same[0].name} ` : ""}${t}`;
}
