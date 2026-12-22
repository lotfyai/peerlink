// The one form of every answer that a person reads:
//
//   ✓ Connected with sara                          the result or the state, in at most about 10 words
//                                                  a blank line between groups
//     You can write to:   sara/payments, ali/api   a fact: a label, then names (2 spaces in)
//
//     Shared with you:                             a group: its title (2 spaces in),
//       sara/payments   ● online                   then rows: the name, its state (4 spaces in)
//
//     To stop it: peerlink unshare sara            at most ONE next step, always the last line
//
// Everything reads well with no color, in a proportional font and aloud: the colons stay, and a sign never stands without
// its word. Claude Code in a terminal draws the same text with weight and color (plugin-anywhere/hooks/register.js knows
// this form: at least 3 spaces after the colon of a label, 4 spaces before a name. Keep the two together). A normal answer has
// at most 3 lines with text, a report at most 8; details come only when asked ("peerlink status all").
// The rule of its length is in screen-gate.ts, and the tests check every answer against it.
import { isGrantRow, type GrantRow } from "./access.ts";
import { checkParts, type ScreenKind } from "./screen-gate.ts";

/** A fact. No value (empty, null, false): the row is left out. A list is cut: "+4". */
export type Row = readonly [label: string, value: string | readonly string[] | null | undefined | false];

export const COLUMNS = 80;
export const REPORT_LINES = 8;
const NAMES = 3;

/** Cells of a line stand apart by 3 spaces. */
const GAP = "   ";
/** "sara, ali, omar, +4" */
export const list = (xs: readonly string[], max = NAMES): string => [...xs.slice(0, max), ...(xs.length > max ? [`+${xs.length - max}`] : [])].join(", ");

/** Inside a sentence: "Sara, Ali and 4 more", "Sara and Ali". */
export function and(xs: readonly string[], max = NAMES): string {
  // "Ali and Sons, Omar": with "and" in a name, a second "and" would be unclear.
  if (xs.some((x) => / and /i.test(x))) return list(xs, max);
  const shown = xs.length > max ? [...xs.slice(0, max), `${xs.length - max} more`] : xs;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : (shown[0] ?? "");
}

/** "1 message", "3 messages" */
export const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** The one next step: what it does, then exactly what to type. */
export const step = (to: string, run: string): string => `To ${to}: ${run}`;

/** The signs. A screen reader reads them as "black circle", so plain mode leaves them out: the word beside them says the same. */
const sign = (x: string): string => (process.env.PEERLINK_PLAIN === "1" ? "" : `${x} `);
/** "● online": good, now. "○ closed": not now. */
export const on = (word: string): string => `${sign("●")}${word}`;
export const off = (word: string): string => `${sign("○")}${word}`;
/** It is done. / It did not happen. / It is on its way. */
export const done = (what: string): string => `${sign("✓")}${what}`;
export const failed = (what: string): string => `${sign("✗")}${what}`;
export const waits = (what: string): string => `${sign("○")}${what}`;

export function ago(t: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

/** Columns that a text takes: an emoji or a Chinese character takes two, a vowel sign none. */
export function width(s: string): number {
  let n = 0;
  for (const ch of s) n += /\p{Mn}|\p{Me}|\p{Cf}/u.test(ch) ? 0 : /\p{Emoji_Presentation}|[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦]/u.test(ch) ? 2 : 1;
  return n;
}
const pad = (s: string, to: number): string => s + " ".repeat(Math.max(0, to - width(s)));

/** As many names of a list as the line has place for (at least one), then "+4". */
function fit(xs: readonly string[], room: number, max: number): string {
  for (let n = Math.min(max, xs.length); n > 1; n--) {
    const s = list(xs, n);
    if (width(s) <= room) return s;
  }
  return list(xs, 1);
}

const has = (r: Row): boolean => Boolean(Array.isArray(r[1]) ? r[1].length : r[1]);

/** Facts as aligned lines. `names`: how many names one row shows. */
export function facts(all: readonly Row[], names = NAMES): string[] {
  const kept = all.filter(has);
  const wide = Math.max(0, ...kept.map((r) => width(r[0]))) + 1;
  return kept.map(([label, v], i) => `  ${pad(kept[i - 1]?.[0] === label ? "" : `${label}:`, wide)}${GAP}${typeof v === "string" ? v : fit(v as readonly string[], COLUMNS - wide - 2 - GAP.length, names)}`);
}

export type Entry = readonly [name: string, about?: string | null];
export interface Group {
  title: string;
  rows: readonly Entry[];
}

/** Groups: a title, then names and their state in columns that are the same in all groups. An empty group is left out. */
export function groups(all: readonly Group[], max = 20): string[][] {
  const full = all.filter((g) => g.rows.length);
  const wide = Math.min(36, Math.max(0, ...full.flatMap((g) => g.rows.slice(0, max).map((x) => (x[1] ? width(x[0]) : 0)))));
  return full.map((g) => [`  ${g.title}:`, ...g.rows.slice(0, max).map(([name, about]) => `    ${about ? `${pad(name, wide)}${GAP}${about}` : name}`), ...(g.rows.length > max ? [`    +${g.rows.length - max}`] : [])]);
}

export interface Parts {
  facts?: readonly Row[];
  groups?: readonly Group[];
  /** At most ONE short line: what the person must know now to act or to be safe (screen-gate.ts). */
  notes?: readonly (string | null | undefined | false)[];
  next?: string | null;
  /** A screen that may be longer: one of LONG_SCREENS (screen-gate.ts). */
  kind?: ScreenKind;
}

/** The first line about a session: its name, its state, who can write to it. */
export const sessionHead = (name: string, online: boolean | null, shared: readonly string[] | null, strong: readonly string[] = []): string =>
  [name, online === null ? null : online ? on("online") : off("not connected"), shared && ([shared.length ? `shared with ${and(shared)}` : "", ...strong].filter(Boolean).join(", ") || "shared with nobody")].filter(Boolean).join(GAP);

/**
 * The senders of a session by their row: those who are asked first (names), and the given rows in their own words.
 * `ended`: a strong row that ended (access.ts rowsNow): "Sara asked first again (new keys)".
 */
export function byRow(shares: readonly string[], rows: Record<string, { row?: unknown }> | undefined, nameOf: (code: string) => string, ended: ReadonlyArray<{ code: string; why: string }> = []): { asked: string[]; strong: string[] } {
  const row = (code: string) => (rows && Object.hasOwn(rows, code) && isGrantRow(rows[code]?.row) ? (rows[code]!.row as GrantRow) : null);
  const gone = (code: string) => (row(code) ? undefined : ended.find((x) => x.code === code));
  return {
    asked: shares.filter((c) => !row(c) && !gone(c)).map(nameOf),
    strong: [...shares.filter(row).map((c) => (row(c) === "me" ? `${nameOf(c)} is you` : row(c) === "read" ? `${nameOf(c)} read only` : `${nameOf(c)} always allowed`)), ...shares.filter(gone).map((c) => `${nameOf(c)} asked first again (${gone(c)!.why})`)],
  };
}
/** Does an answer have that line already? */
export const HAS_SESSION_HEAD = /^\S[^\n]{0,80}? {3}(?:[●○] )?(?:online|not connected)\b/;

const blocks = (head: string, all: readonly string[][]): string => [[head], ...all.filter((b) => b.length)].map((b) => b.join("\n")).join("\n\n");

/** An answer: the result, then what there is to say, then at most one next step. */
export function answer(head: string, p: Parts = {}): string {
  const kept = (p.notes ?? []).filter((x): x is string => Boolean(x));
  const notes = kept.map((x) => `  ${x}`);
  const text = blocks(head, [facts(p.facts ?? []), ...groups(p.groups ?? []), [...notes, ...(p.next ? [`  ${p.next}`] : [])]]);
  checkParts(text, p.kind, head, kept, p.next);
  return text;
}

/**
 * A report: facts in the order of their importance, at most 8 lines with text. What does not fit is left out, and the last
 * line then says how to see it. `all`: the person asked for everything.
 */
export function report(head: string, rows: readonly Row[], next: string | null, more: string, o: { all?: boolean; notes?: readonly (string | null | undefined | false)[]; groups?: readonly Group[] } = {}): string {
  const { all = false } = o;
  const notes = (o.notes ?? []).filter((x): x is string => Boolean(x)).map((x) => `  ${x}`);
  const kept = rows.filter(has);
  const room = REPORT_LINES - 1 - notes.length - (next ? 1 : 0);
  const cut = !all && kept.length > room;
  // (Groups only when the person asked for everything: "status all".)
  const text = blocks(head, [notes, facts(cut ? kept.slice(0, next ? room : room - 1) : kept, all ? 20 : NAMES), ...(all ? groups(o.groups ?? []) : []), [next ?? (cut ? more : "")].filter(Boolean).map((x) => `  ${x}`)]);
  checkParts(text, "report", head, [], null);
  return text;
}

/** Equal things one time, with how often: the newest first. */
export function grouped<T>(xs: readonly T[], key: (x: T) => string): Array<{ first: T; n: number }> {
  const m = new Map<string, { first: T; n: number }>();
  for (const x of xs) {
    const k = key(x);
    const g = m.get(k);
    if (g) g.n += 1;
    else m.set(k, { first: x, n: 1 });
  }
  return [...m.values()];
}
/** " (3 times)", or "" for one. */
export const times = (n: number): string => (n > 1 ? ` (${n} times)` : "");

/** A question: exactly what happens and for whom, then how to answer. (pick.ts and register.js know its last line.) */
export const ANSWER_WORDS = "To answer: peerlink yes   or   peerlink no";
export function asQuestion(what: string): string {
  const m = /^(.*?\?)\s+([\s\S]+)$/.exec(what);
  const more = m ? m[2]!.split("\n").map((l) => `  ${l}`) : [];
  return [m ? m[1] : what, "", ...more, `  ${ANSWER_WORDS}`].join("\n");
}

/** This contact shares no session with me. */
/** (F-14) The person deleted their account. */
export const leftPeerlink = (name: string, typed: string): string => answer(failed("Not sent"), { notes: [`${name} left peerlink: their account was deleted.`], next: step(`remove ${name} from your contacts`, `peerlink remove ${typed}`) });
export const notShared = (name: string, typed: string): string => answer(failed(`Not sent: ${name} shares no session with you yet`), { next: step("ask for one", `peerlink ask ${typed} for access`) });

/** A message goes only to a session that is online now (owner's rule): closed means not sent, and nothing is kept anywhere. */
export const closedNow = (where: string): string => answer(failed(`Not sent: ${where} is closed`), { notes: ["Send it again when it is online."] });
