// A question of peerlink that waits for yes or no (say.ts asQuestion, ANSWER_WORDS; ask.ts ASK_LINE) is a list of rows
// in Claude Code's module (plugin-anywhere/hooks/register.js): the same list as the rows of pick.ts, kept in state.json
// "picks" for this session. Each row sends its own words, exactly what a person can type: "/peer no", "/peer yes",
// "/peer yes #AB12CD34". So the list gives no right of its own: a yes is still only the person's own line, through
// the same checks as a typed one.
//
// The rows say what happens. The row that changes nothing (or the safest one) comes first, and over an empty box no row
// is marked: a stray Enter answers nothing. A message that waits has three rows: "Not yet" (nothing), "Yes", "No" (a no
// refuses it, and its sender reads that).
//
// Everywhere else (Claude Code without the module, Codex, OpenCode, Antigravity, a pipe) the text stays as it is, with
// "To answer: peerlink yes   or   peerlink no".
import { createHash } from "node:crypto";
import type { SessionApp } from "./session-app.ts";
import { ANSWER_WORDS } from "./say.ts";
import { updateState, type PickList } from "./store.ts";

const OPEN_MS = 10 * 60_000;
/** A row is at most this long: with the list's marks and indent it stays within 76 columns. */
export const ROW_MAX = 70;

/** The hint line where the list opens. register.js has the same words (a test compares them). */
export const CHOOSE_ANSWER = "Choose a row with the arrow keys and Enter, or type: peerlink yes   or   peerlink no";
/** The last line of a yes/no question, in every form that peerlink writes it. */
const LAST_LINE = new RegExp(`\\n {2}(?:${ANSWER_WORDS}|${CHOOSE_ANSWER})\\s*$`);

/** One row: its words in the list, and the words that it sends ("yes", "no #AB12CD34"). */
export interface Answer {
  label: string;
  then: string;
}

/** No sign of a terminal, one line, and not longer than a row may be. */
const fit = (t: string, max = ROW_MAX): string => {
  const one = t.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
};
/** A name inside a row: short, so that the words after it still show. */
const nm = (t: string): string => fit(t, 24);

/**
 * The two rows of a question by its first line: [the row that changes nothing, the row that does it]. Each says what it
 * does. A question that this table does not know gets a row in its own words.
 */
export function questionRows(question: string): [safe: string, yes: string] {
  const q = question.replace(/\s+/g, " ").trim();
  let m: RegExpExecArray | null;
  const rows = ((): [string, string] => {
    if ((m = /^Share this session \("(.+)"\) with (.+)\? Each message waits for your yes\.?/.exec(q))) return ["Not now: share nothing", `Yes: ${nm(m[2]!)} can write to "${nm(m[1]!)}" (Ask first)`];
    if ((m = /^Always allow (.+?) in this session \("(.+)"\)\?/.exec(q))) return ["Not now: nothing changes", `Yes: ${nm(m[1]!)} can write to "${nm(m[2]!)}" (Always allow)`];
    if ((m = /^Let your session (.+?) give work in this session \("(.+)"\)\?/.exec(q))) return ["Not now: nothing changes", `Yes: ${nm(m[1]!)} gives work in "${nm(m[2]!)}" as you`];
    if ((m = /^Is (.+?) you\?/.exec(q))) return [`No: ${nm(m[1]!)} is not me. Nothing changes`, `Yes: ${nm(m[1]!)} is me (It's me)`];
    if ((m = /^Take files from (.+?) again\?/.exec(q))) return ["Not now: no files", `Yes: take files from ${nm(m[1]!)} again`];
    if ((m = /^Take files in this session \("(.+)"\) again\?/.exec(q))) return ["Not now: no files", `Yes: take files in "${nm(m[1]!)}" again`];
    if ((m = /^Unblock (.+?)\? /.exec(`${q} `))) return [`Not now: ${nm(m[1]!)} stays blocked`, `Yes: unblock ${nm(m[1]!)}`];
    if ((m = /^Make a new URL for the webhook "(.+?)"\?/.exec(q))) return ["Not now: the URL stays as it is", `Yes: make a new URL for "${nm(m[1]!)}"`];
    if ((m = /^Make a URL for the webhook "(.+?)"\?/.exec(q))) return ["Not now: no URL", `Yes: make the URL for "${nm(m[1]!)}"`];
    if (/^Accept this invite link\?/.test(q)) return ["Not now: nothing changes", "Yes: accept it. The person becomes a contact"];
    if ((m = /^Make (\S+) your contact(?: with the name "(.+?)")?, and take the messages/.exec(q))) return ["Not now: nothing changes", `Yes: make ${m[2] ? `"${nm(m[2])}"` : nm(m[1]!)} a contact, take its messages`];
    if ((m = /^Save the code (\S+) as your contact "(.+?)"\?/.exec(q))) return ["Not now: nothing changes", `Yes: save "${nm(m[2]!)}" as a contact`];
    if (/^Let your contacts see when a session that you share with them is online\?/.test(q)) return ["Not now: nothing changes", "Yes: contacts see when a shared session is online"];
    if ((m = /^Take the username (\S+)\?/.exec(q))) return ["Not now: no username yet", `Yes: take ${nm(m[1]!)} for ever`];
    if ((m = /^Did you compare this number with (.+?), by phone or in person, and is it the same\?/.exec(q))) return ["No: sending stays blocked", `Yes: it is the same. Send to ${nm(m[1]!)}'s new keys`];
    if ((m = /^Send this (?:.+? )?to (.+?)\?$/.exec(q))) return ["No: do not send it", `Yes: send it to ${nm(m[1]!)}`];
    if (/^Make an invite link to connect with a person\?/.test(q)) return ["No: make no invite link", "Yes: make an invite link to connect with a person"];
    const what = q.replace(/\?[\s\S]*$/, "");
    return ["No: nothing changes", `Yes: ${what.charAt(0).toLowerCase()}${what.slice(1)}`];
  })();
  return [fit(rows[0]), fit(rows[1])];
}

/** The three rows of a message that waits for the person's yes (ask.ts). `ref`: the end of its id, "AB12CD34". */
export function heldRows(name: string, ref: string): { first: { label: string }; rows: Answer[] } {
  return { first: { label: "Not yet: keep it waiting" }, rows: [{ label: "Yes: let my agent do it", then: `yes #${ref}` }, { label: fit(`No: refuse it, and tell ${nm(name)}`), then: `no #${ref}` }] };
}

/** A short id of a question: never the token itself (the agent can read state.json). */
const idOf = (s: string): string => createHash("sha256").update(s).digest("base64url").slice(0, 12);

/** Keep the rows of this session's question (10 minutes); the list that was open before closes: one question at a time. */
async function save(session: string, entry: Omit<PickList, "at">, byAgent: boolean): Promise<void> {
  await updateState((s) => {
    const fresh = Object.entries(s.picks ?? {}).filter(([, p]) => Date.now() - p.at < OPEN_MS);
    s.picks = { ...Object.fromEntries(fresh), [session]: { at: Date.now(), ...entry, words: true as const, ...(byAgent ? { agent: true as const } : {}) } };
  });
}

/**
 * The answer is a yes/no question: its rows are kept for the module, and the text comes back (with the hint of the list
 * when `module`: the person reads it in Claude Code with peerlink's module, where the list opens). null: the answer is
 * no yes/no question. `byAgent`: the agent's own call made it; the module never offers that list, and a number never
 * chooses a row of it (pick.ts).
 */
export async function withAnswers(app: SessionApp, r: Record<string, unknown>, say: string, byAgent = false, module = false): Promise<string | null> {
  if (!LAST_LINE.test(say)) return null;
  const first = say.trim().split("\n")[0]!.trim();
  const m = app.asks?.first() ?? null;
  const ref = m ? m.id.slice(-8) : "";
  if (m && app.asks.isShown() && first.includes(`(#${ref})`)) {
    const held = heldRows(m.name, ref);
    await save(app.session, { id: `#${ref}`, question: fit(`${nm(m.name)}'s message waits for your answer (#${ref})`, 76), then: held.rows.map((x) => x.then), labels: held.rows.map((x) => x.label), first: held.first }, byAgent);
  } else {
    const [safe, yes] = questionRows(first);
    const id = typeof r.confirm_id === "string" ? idOf(r.confirm_id) : idOf(first);
    await save(app.session, { id, question: fit(first, 76), then: ["no", "yes"], labels: [safe, yes] }, byAgent);
  }
  return module && !byAgent ? say.replace(LAST_LINE, `\n  ${CHOOSE_ANSWER}`) : say;
}

/**
 * "peerlink add <word>": an invite link, or a coding task? (session-app.ts runFastCommand.) In the module the first row
 * sends the person's own words to the agent as their prompt; "Press Enter again" works only where Claude Code puts the
 * line back into the box (no module there).
 */
export async function addQuestion(app: SessionApp, words: string, key: string): Promise<string> {
  const say = `Make an invite link to connect with a person?\n\n  A coding task? Press Enter again.\n  ${ANSWER_WORDS}`;
  const [, yes] = questionRows("Make an invite link to connect with a person?");
  const prompt = fit(words, 120);
  await save(app.session, { id: idOf(key), question: "Make an invite link to connect with a person?", then: ["yes"], labels: [yes], first: { label: fit(`No: a coding task. Send "${fit(words, 30)}" to Claude`), prompt } }, false);
  return say;
}
