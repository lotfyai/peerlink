// Nobody types a name: a command with no name answers with a numbered list, and "peerlink 2: hello" (or "peerlink 2")
// takes a row. For every window that cannot draw a list of its own (Codex, VS Code, Antigravity, OpenCode, a terminal).
import { UserError, agentWord } from "./app.ts";
import { typedName } from "./names.ts";
import { answer, done, failed, step } from "./say.ts";
import type { SessionApp } from "./session-app.ts";
import { randomBytes } from "node:crypto";
import { withAnswers } from "./yesno.ts";
import { rowLabel, rowWords, safeFirst } from "./access.ts";
import { isPerson, loadContacts, loadState, updateState, type PickList } from "./store.ts";

const OPEN_MS = 10 * 60_000;
const MAX = 20;

interface Option {
  label: string;
  then: string;
}

/** The rows for "message" with no name: each session that a contact shared with me, then my own sessions. */
export async function recipients(app: SessionApp): Promise<Option[]> {
  const word = "message";
  const contacts = (await loadContacts()).filter((c) => !c.blocked);
  const open = ((await loadState()).reachable ?? []).flatMap((r) => {
    const c = contacts.find((x) => isPerson(x, r.code));
    return c ? [`${typedName(c)}/${r.name}`] : [];
  });
  const own = app.outsideTurn ? [] : await app.otherSessions();
  return [...open.map((x) => ({ label: x, then: `${word} ${x}:` })), ...own.map((l) => ({ label: `${l.name}   yours${l.agent ? `, ${agentWord(l.agent)}` : ""}`, then: `${word} ${l.name}:` }))].slice(0, MAX);
}

/**
 * Remember the rows of a list that a tool call of the agent made (10 minutes). The person did not see it from peerlink
 * (the agent shows it in its own words and order), so a typed number never takes one of its rows: it only closes the
 * list that the person saw before (one open question at a time). Every such list is the agent's.
 * `byAgent` false: the person's own prompt asked for exactly this (wish.ts, "share with sara"). Such a list is marked
 * `own`, with a question and words for each row: OpenCode's window (tui.js) offers it as a list for the arrow keys, and
 * its row goes back as the person's own line ("peerlink share sara always allow"). A number still takes none of it.
 */
export async function savePicks(session: string, rows: string[], byAgent = true): Promise<void> {
  const own = byAgent ? {} : ownRows(rows);
  await updateState((s) => {
    const fresh = Object.entries(s.picks ?? {}).filter(([, p]) => Date.now() - p.at < OPEN_MS);
    s.picks = { ...Object.fromEntries(fresh), [session]: { at: Date.now(), id: listId(), then: rows, agent: true as const, ...own } };
  });
}

/** The question and the words of each row of a share list ("share sara always allow": "Always allow"). */
export function ownRows(rows: string[]): { own: true; labels: string[]; question: string } {
  const names = new Set<string>();
  const labels = rows.map((t) => {
    if (/^not (?:now|yet)\b/i.test(t.trim())) return "Not now";
    const m = /^share\s+(.+)$/i.exec(t.trim());
    if (!m) return t;
    const said = rowWords(m[1]!);
    if (!said.row) return m[1]!;
    names.add(said.names);
    return rowLabel(said.row);
  });
  const who = [...names];
  return { own: true, labels, question: who.length === 1 ? `How can ${who[0]} use this session?` : "Share this session with whom?" };
}

/** A short id for each list: a number is an answer only to the list that it was shown with. */
const listId = (): string => randomBytes(6).toString("base64url");

/** A list of rows that the person has open in this session now (not the agent's, not a yes/no question's words). */
export async function personListOpen(session: string): Promise<boolean> {
  const p = (await loadState()).picks?.[session];
  return Boolean(p && !p.agent && !p.words && Date.now() - p.at < OPEN_MS);
}

/**
 * An answer of the person's own line that is no list (a result, a question with yes or no, a refusal): the list of this
 * session closes. One open question at a time: a number never answers an older list under a newer question.
 */
export async function closePicks(session: string): Promise<void> {
  if (!(await loadState()).picks?.[session]) return;
  await updateState((s) => {
    if (s.picks?.[session]) delete s.picks[session];
  });
}

/** The question of a list in one line, as the person read it: the first line of the answer, else the list's own words. */
function questionOf(r: Record<string, unknown>, say: string): string {
  const first = say.trim().split("\n")[0]!.trim();
  const q = (r.choose as { question?: unknown } | undefined)?.question;
  return (first.endsWith("?") || typeof q !== "string" || !q.trim() ? first : q.trim()).slice(0, 200);
}

/**
 * Every list whose rows all do something (send, share, stop, remove, accept, get) gets a first row "Not now" that does
 * nothing: it is the marked one, so Enter at once changes nothing. Its answer is the short one of the list's kind
 * (notNowAnswer: "Not sent" for a list that sends). A list with its own such row keeps it; a list whose rows only write
 * into the box (a row that ends with ":" and no kept text: the person still types the text) needs none.
 */
function withNotNow(rows: Option[], keep: boolean): Option[] {
  if (!rows.length || rows.some((x) => /^not (?:now|yet)\b/i.test(x.then.trim()))) return rows;
  if (!keep && rows.every((x) => x.then.endsWith(":"))) return rows;
  // ("files on sara" sends nothing: only a row that sends a text or a file says "Not sent".)
  const sends = rows.some((x) => /^(?:message|msg|tell|reply|send|file)\b/i.test(x.then.trim()));
  return [{ label: "Not now", then: sends ? "not now send" : "not now" }, ...rows];
}

/** The text of an answer. A choice becomes a numbered list, and this session remembers it for 10 minutes. */
export async function withNumbers(app: SessionApp, r: Record<string, unknown>, say: string, byAgent = false, show: string | null = null, kept = false): Promise<{ say: string; listed: boolean }> {
  // (One order for every list: the row that changes nothing first. access.ts safeFirst)
  const listed = safeFirst(((r.choose as { options?: Array<{ label?: unknown; then?: unknown }> } | undefined)?.options ?? []).filter((o): o is Option => typeof o.then === "string" && typeof o.label === "string"));
  // (An agent's list is never chosen by number nor offered as a list: it keeps its own rows.)
  const all = byAgent ? listed : withNotNow(listed, typeof r.keep === "string" && r.keep.trim() !== "");
  // (The row "Not now" takes no place of a row: a list keeps its 20.)
  const max = MAX + (all.length > listed.length ? 1 : 0);
  const options = all.slice(0, max);
  // (A longer list is cut, and says so: SEL-025.)
  const cut = all.length > max ? `\n  ${all.length - max} more ${all.length - max === 1 ? "is" : "are"} not shown. To reach one, type its name.` : "";
  if (!options.length) {
    // A question with yes or no: its rows are the list now (yesno.ts), and the list before it closes.
    const asked = await withAnswers(app, r, say, byAgent);
    if (asked !== null) return { say: asked, listed: false };
    // (`kept`: the answer of a line that waited for the end of a turn. The person can have opened a list meanwhile: it stays.)
    if (!byAgent && !kept) await closePicks(app.session);
    return { say, listed: false };
  }
  // A text that the person typed already ("Who gets "hi"?"): the list keeps it, and the number alone sends it.
  const keep = typeof r.keep === "string" && r.keep.trim() ? r.keep : null;
  await updateState((s) => {
    const fresh = Object.entries(s.picks ?? {}).filter(([, p]) => Date.now() - p.at < OPEN_MS);
    // (The words that showed it: not a number, and not a row of another list.)
    const again = show && !NUMBER.test(show.trim().replace(/^peerlink\s+/i, "")) ? show.trim().replace(/^peerlink\s+/i, "").split("\n")[0]!.slice(0, 80) : null;
    // (The question and the words of each row: Claude Code's module shows them as a list over the input box, register.js.)
    s.picks = { ...Object.fromEntries(fresh), [app.session]: { at: Date.now(), id: listId(), then: options.map((o) => o.then), labels: options.map((o) => o.label), question: questionOf(r, say), ...(byAgent ? { agent: true as const } : {}), ...(keep ? { text: keep } : {}), ...(again ? { show: again } : {}) } };
  });
  // The one true next step of a text with numbers: the number of the first row that does something (after "Not now").
  // The arrow keys are said only by a list that is really there (its own key line): this text is for every place.
  const first = Math.max(0, options.findIndex((o) => !/^not (?:now|yet)\b/i.test(o.then.trim())));
  const text = options[first]!.then.endsWith(":") && !keep ? ": <text>" : "";
  // (The agent's list: a number does not choose its rows, the words of a row do.)
  const how = byAgent ? `To choose one, type its words, for example: peerlink ${oneLine(options[0]!.then)}` : `Type its number: peerlink ${first + 1}${text}`;
  return { say: `${say}\n\n${options.map((o, i) => `    ${String(i + 1).padStart(options.length > 9 ? 2 : 1)}  ${o.label}`).join("\n")}${cut}\n\n  ${how}`, listed: true };
}

/**
 * In a terminal, what is missing is asked here: the row of a list, then the text. A text typed at this question can have
 * every sign; on the command line a shell takes "i'm" as an open quote and waits. Returns the complete words, "" when
 * the person stopped, null when nothing is missing.
 */
export async function askMissing(
  r: Record<string, unknown>,
  words: string,
  ask: (question: string) => Promise<string | null>,
  show: (text: string) => void,
  /** A list that the arrow keys move (ui.ts chooseRow): the index of the row, or null when the person stopped. */
  choose: ((labels: string[]) => Promise<number | null>) | null = null,
): Promise<string | null> {
  // (A list that kept the text the person typed already, r.keep: the row sends that text, and nothing is asked again,
  // as a number in the session does (fromNumber). SEL-024.)
  const kept = typeof r.keep === "string" && r.keep.trim() ? r.keep : null;
  const text = async (head: string): Promise<string> => {
    if (kept) return `${head.replace(/\s*:?\s*$/, "")}: ${kept}`;
    const t = (await ask("Message:"))?.trim();
    return t ? `${head.replace(/\s*:?\s*$/, "")}: ${t}` : "";
  };
  const rows = safeFirst(((r.choose as { options?: Array<{ label?: unknown; then?: unknown }> } | undefined)?.options ?? []).filter((o): o is Option => typeof o.then === "string" && typeof o.label === "string"));
  const withNone = withNotNow(rows, kept !== null);
  const options = withNone.slice(0, MAX + (withNone.length > rows.length ? 1 : 0));
  if (options.length && choose) {
    show(String(r.say ?? ""));
    const i = await choose(options.map((o) => o.label));
    const row = i === null ? undefined : options[i];
    if (!row) return "";
    return row.then.endsWith(":") ? text(row.then) : row.then;
  }
  if (options.length) {
    show(`${String(r.say ?? "")}\n${options.map((o, i) => `  ${i + 1}  ${o.label}`).join("\n")}`);
    for (let tries = 0; tries < 3; tries++) {
      const n = (await ask("Number:"))?.trim();
      if (!n) return "";
      const row = options[Number(n) - 1];
      if (row) return row.then.endsWith(":") ? text(row.then) : row.then;
      show(`Type a number from 1 to ${options.length}, or press Enter to stop.`);
    }
    return "";
  }
  if (typeof r.ask === "string" && /^(?:message|tell)\s+\S/i.test(words) && /^What should I send to /.test(r.ask)) {
    show(r.ask);
    return text(words);
  }
  return null;
}

/** An answer that waits for one more line of the person: that line stays the last one. (Where a list opens, its hint: codex-form.ts.) */
export const OPEN_QUESTION = /\bTo answer: peerlink yes {3}or {3}peerlink no\b|\n *Type its number: peerlink \d{1,2}|\n *Choose a row with the arrow keys and Enter, or type\b|\n *To do it: peerlink [^\n]+$/;

/** One line of a row's words, short enough for a hint. */
const oneLine = (t: string): string => {
  const one = t.replace(/\s*\n[\s\S]*$/, " …").trim();
  return one.length > 70 ? `${one.slice(0, 69).trimEnd()}…` : one;
};

export const NUMBER = /^(\d{1,2})\s*(?::\s*([\s\S]*))?$/;

/**
 * The answer to the row "Not now" of a list, one function for every way in: a list whose rows send something says "Not
 * sent" (ux-busy, whichSession); every other list (block, remove, a choice of who) says that nothing was done (ux-rows).
 */
export function notNowAnswer(rows: readonly string[]): string {
  return rows.some((r) => /^(?:message|msg|tell|reply|send|file|files)\b/i.test(r.trim()))
    ? answer(failed("Not sent"))
    : answer(done("Nothing changed"));
}

/** The words that show a list again, from its first row ("message sara/payments:" is "message"). */
function showOf(row: string): string {
  const w = row.trim().split(/\s+/);
  const first = (w[0] ?? "").toLowerCase();
  return first === "get" ? "files" : first === "file" ? "send" : first === "share" && w[1] ? `share ${w[1]}` : first || "message";
}

/** "2" or "2: hello" as the command of that row; any other words stay as they are. */
export async function fromNumber(app: SessionApp, words: string): Promise<string> {
  const m = NUMBER.exec(words.trim().replace(/^peerlink\s+/i, ""));
  if (!m) return words;
  const list: PickList | undefined = (await loadState()).picks?.[app.session];
  if (!list) throw new UserError(answer(failed("No list is open in this session"), { next: step("see who you can write to", "peerlink message") }));
  // The newest list is the agent's: the person did not see it from peerlink, and the list that they saw is closed.
  if (list.agent)
    throw new UserError(
      `${failed("A number does not choose a row of your agent's list")}\n\n  To choose one, type its words:\n${list.then
        .slice(0, MAX)
        .map((t) => `    peerlink ${oneLine(t)}`)
        .join("\n")}`,
    );
  // A list is good for 10 minutes: what it showed can have changed since.
  if (Date.now() - list.at > OPEN_MS) throw new UserError(answer(failed("That list is not open any more"), { next: step("see it again", `peerlink ${list.show ?? showOf(list.then[0] ?? "")}`) }));
  const row = list.then[Number(m[1]) - 1];
  // A yes or no is never a row: a message that waits is answered by its own words (ask.ts).
  // (The text says why: "No list is open" was wrong while the person saw the list: the tour.)
  if (row && /^(?:yes|no)\b/i.test(row)) throw new UserError(answer(failed("A number does not answer a message that waits"), { next: /#/.test(row) ? "To answer it: peerlink yes   or   peerlink no" : step("answer the question", "peerlink yes   or   peerlink no") }));
  if (!row) throw new UserError(answer(failed(`The list has ${list.then.length} ${list.then.length === 1 ? "row" : "rows"}`), { notes: [`Type a number from 1 to ${list.then.length}.`] }));
  const text = m[2]?.trim() ?? "";
  if (row.endsWith(":")) {
    if (!text && list.text) return `${row} ${list.text}`;
    if (!text) throw new UserError(answer(`Write your text after the number`, { notes: [`It goes to ${row.replace(/^\S+\s+|:$/g, "").slice(0, 60)}.`], next: step("write it", `peerlink ${m[1]}: <text>`) }));
    return `${row} ${text}`;
  }
  if (text) throw new UserError(answer(failed(`Row ${m[1]} takes no text`), { next: step("choose it", `peerlink ${m[1]}`) }));
  return row;
}
