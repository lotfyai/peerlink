// peerlink's answers with weight and color, for Claude Code in a terminal (register.js). The text has one form
// (packages/peerlink/src/say.ts): a result, then groups with a blank line between them, then one next step. This file only
// reads that form; a line that it does not know is drawn as it is. Nothing is said by color alone: the words are all there.

export const AZURE = "#1D7CF2";
const STRONG = { bold: true };
const QUIET = { dimColor: true };
const GOOD = { color: "success" };
const BAD = { color: "error" };
const WAITS = { color: "warning" };
const TYPE = { color: AZURE };

/** Something to type: peerlink's own commands, a slash command, the agents' and npm's lines. */
const COMMAND = /^(?:peerlink\s|peer accept\s|[/$](?:peer|reload|quit)|npx\s|claude\s|codex\s|git\s)/;

/** "● online", "○ closed, 2 h ago": the sign in its color, then the words. */
function state(text, style, hollow = QUIET) {
  const m = /^([●○✓✗]) (.*)$/.exec(text);
  return m ? [[m[1], { "●": GOOD, "✓": GOOD, "✗": BAD, "○": hollow }[m[1]]], [` ${m[2]}`, style]] : [[text, style]];
}

/** A value after a label: names are strong and stand apart, a sentence starts with its strong name. */
function value(text) {
  const parts = text.split(", ");
  if (parts.every((x) => /^\S+$/.test(x))) return parts.flatMap((x, i) => [...(i ? [["   ", null]] : []), [x, /^\+\d+$/.test(x) ? QUIET : STRONG]]);
  const m = /^(\S+?)([,:] .*)$/.exec(text);
  return m && !/^\d+$/.test(m[1]) ? [[m[1], STRONG], [m[2], null]] : state(text, null);
}

/** One line as pieces [text, style]. `first`: the line beside peerlink's mark. */
export function pieces(line, first = false) {
  let m;
  if (first) {
    const [head, ...rest] = line.split(/ {3,}/);
    return [...state(head, STRONG, WAITS), ...rest.flatMap((x) => [["   ", null], ...((m = /^(shared with )(?!nobody)(.*)$/.exec(x)) ? [[m[1], QUIET], [m[2], null]] : state(x, /^shared with nobody$/.test(x) ? QUIET : null))])];
  }
  // A row of a group: the name, then its state in a column.
  if ((m = /^( {4})(\S.*?)(?:( {3,})(.*))?$/.exec(line))) return [[m[1], null], [m[2], /^\+\d+$/.test(m[2]) ? QUIET : COMMAND.test(m[2]) ? TYPE : STRONG], ...(m[4] ? [[m[3], null], ...state(m[4], null)] : [])];
  // A label and its value. (The colon is for windows with no columns.)
  if ((m = /^ {2}(\S[^:]{0,40}):( {3,})(.*)$/.exec(line))) return [["  ", null], [m[1], QUIET], [` ${m[2]}`, null], ...value(m[3])];
  if ((m = /^ {20,}\S/.test(line) && /^( +)(.*)$/.exec(line))) return [[m[1], null], ...value(m[2])];
  if ((m = /^ {2}(\S[^:]{0,60}):$/.exec(line))) return [[`  ${m[1]}`, QUIET]];
  // The one next step, or a line to send.
  if ((m = /^( *)(.*?\b(?:type(?: there| in it| one of them)?|run|line): )(.+)$/i.exec(line))) return [[m[1], null], [m[2], QUIET], [m[3], TYPE]];
  if ((m = /^( *)([^:]{2,70}: )(.+)$/.exec(line)) && COMMAND.test(m[3])) return [[m[1], null], [m[2], QUIET], [m[3], TYPE]];
  if ((m = /^( *)(.+)$/.exec(line)) && (COMMAND.test(m[2]) || /^https:\/\/\S+$/.test(m[2]))) return [[m[1], null], [m[2], TYPE]];
  // (A secret that stands alone: root.mjs linksApart.)
  if (/^\S{40,}$/.test(line)) return [[line, STRONG]];
  return [[line || " ", null]];
}

/** A link: blue and underlined, as in a browser. */
const LINK = { color: AZURE, underline: true };

/**
 * The same pieces, each link apart as [text, style, address]: register.js draws it as a real link, so a click opens the
 * complete address, also when the window breaks it over two lines. (A shortened link, "https://.../h/…", is no address.)
 */
export function links(parts) {
  return parts.flatMap(([t, style]) => {
    const out = [];
    let at = 0;
    for (const m of t.matchAll(/https?:\/\/[^\s"'<>]+/g)) {
      const url = m[0].replace(/[.,;:!?)\]]+$/, "");
      if (url.includes("…") || url.length > 2000) continue;
      if (m.index > at) out.push([t.slice(at, m.index), style]);
      out.push([url, LINK, url]);
      at = m.index + url.length;
    }
    return at < t.length || !out.length ? [...out, [t.slice(at), style]] : out;
  });
}

/**
 * The mark beside the first line. A line about a session ("shop   ● online   shared with sara") gives its state to the dot of
 * the mark: online is green and needs no word, every other state keeps its word. Else the dot is Azure.
 */
export function markOf(line) {
  const m = /^([^\n]*?) {3}(?:([●○]) )?(online|not connected|not loaded here yet)(?= {3}|$)/.exec(line);
  if (!m) return { sign: "●", color: AZURE, line };
  if (m[3] === "online") return { sign: "●", color: "success", line: `${m[1]}${line.slice(m[0].length)}` };
  return { sign: "○", color: m[3] === "not connected" ? "error" : "warning", line: `${m[1]}   ${m[3]}${line.slice(m[0].length)}` };
}
