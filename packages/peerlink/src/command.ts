// The peerlink command tool. The user types plain words ("invite", "message sara: hi", or the same
// in their own language); the coding agent's peerlink skills turn them into one of the forms below,
// and this code decides what happens (not the model), so every agent behaves the same way.
//
// Contacts and session access are two layers: a contact is trust between two people; a session is
// private until its owner shares it with a contact.
//   help                              the list of commands
//   status                            this session, who can send to it, sessions shared with you, last messages
//   invite (add, connect)             an invite link; each side then gets the other one's username
//   accept <link>                     accept an invite link
//   username [<name>]                 my username: show it, or choose it (one time, it never changes)
//   email [<address>|off], <8 digits>  the checked mail address of my username (typed only, email.ts)
//   org [all|<address>|leave [<name>]|prove]   my org: the list of colleagues, join, leave (org-command.ts)
//   accept|deny <code>                answer a contact request
//   block|unblock|remove <name>       stop a contact, undo it, delete a contact
//   message <name>: <text>            send to the session they shared (one: there; several: choose)
//   message <name>/<session>: <text>  send to that shared session
//   share [with] [name, ...]          share this session (no name: choose contacts)
//   unshare <name>                    stop sharing this session with a contact
//   rename <new name>                 rename this session
//   ask <name> [for access]           ask a contact for access to one of their sessions
//   requests | allow <name> | deny <name>   answer access requests
//   mcp [start|stop <name>]      connect a chat app one time (mcp.ts); then: share with <its name> (chat-share.ts)
//   webhook [start|stop|<name>]       signed URLs that wake this session (webhook-command.ts)
// Older short forms for the hidden /peerlink fallback: "<name>" and "<name> <message>" ask first.
import { mailCodeOf } from "@peerlink/protocol";
import { addLooksLikeName, type SessionApp } from "./session-app.ts";
import path from "node:path";
import { existsSync } from "node:fs";
import { UserError, agentNamed, agentWord, inClosingLine, nameMatches, noAgentSession } from "./app.ts";
import { allEndpoints, endpointById, folderGone, helperOf, isEndpointId } from "./endpoints.ts";
import { statusRows, wakeWords } from "./wake-helper.ts";
import { copyToClipboard } from "./clipboard.ts";
import { hookTrouble, listHooks } from "./hooks.ts";
import { mcpCommand } from "./mcp.ts";
import { chatHint, chatStatusOf, chatWords, chatsBySession, withChatHint } from "./chat-share.ts";
import { chatApp, chatApps, usedChat } from "./chat-store.ts";
import { webhookCommand, webhookName, webhookOpens } from "./webhook-command.ts";
import { splitPaths } from "./files.ts";
import { projectDir } from "./session-name.ts";
import { normalizeName, typedName } from "./names.ts";
import { NUMBER, fromNumber, recipients } from "./pick.ts";
import { hasPicture, pictureNotes, withoutPictures } from "./pictures.ts";
import { helpText } from "./help.ts";
import { goneAnswer } from "./gone.ts";
import { WORDS, unknownWord as unknownLine } from "../../../plugin/hooks/root.mjs";
import { shareWish, type Wish } from "./wish.ts";
import { rowLabel, rowWords, rowsNow, type StrongRow } from "./access.ts";
import { ago, and, answer, byRow, count, done, failed, grouped, off, on, report, sessionHead, step, times, waits, type Entry, type Row } from "./say.ts";
import { CHOOSE_USERNAME } from "./usernames.ts";
import { askedText, codeLine, colleague, colleagueSaved, colleaguesToShare, orgCommand, orgRow, ownLine as ownsLine, sameName } from "./org-command.ts";
import { isPerson, loadContacts, loadState, parseAddress, updateState, type Contact, type LocalLink, type OutgoingRecord } from "./store.ts";

/** Plain words for a message timeline state. */
export const STATE_WORDS: Record<string, string> = {
  waiting_connection: "waits on this computer until you are connected",
  sent: "sent",
  waiting_open: "waits for that session to open",
  delivered: "delivered",
  queued: "waits, that session is closed or busy",
  started: "being read",
  waiting_approval: "waits for their OK",
  done: "read",
  replied: "replied",
  closed: "that session is closed",
  lost: "their computer is offline",
  refused: "refused",
  expired: "not delivered in 7 days",
};

const short = typedName;
const capFirst = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

/** Where a sent message went: "Sara", or "sara/payments" for one of Sara's shared sessions. */
const whereOf = (o: OutgoingRecord): string => (o.session_name && o.session_name !== o.name ? `${short({ name: o.name })}/${o.session_name}` : o.name);

/** The newest state of a sent message, in plain words ("being read", "Sara replied", "refused: ..."). */
export function stateOf(o: OutgoingRecord): string {
  const last: { state: string; note?: string } = (o.timeline ?? [{ state: "sent" as const, at: o.sent_at }]).at(-1)!;
  if (last.state === "refused" && last.note) return /^not (sent|read)/.test(last.note) || / said no$| before a yes$/.test(last.note) ? last.note : `refused: ${last.note}`;
  // A note on "sent": why it is not sure (no answer), or what it waits for (they have not accepted yet).
  if (last.state === "sent" && last.note) return `sent (${last.note})`;
  // The owner there is asked first: "waits for sara's yes", "sara said yes".
  if ((last.state === "queued" || last.state === "started") && last.note) return last.note;
  return last.state === "replied" ? `${o.name} replied` : (STATE_WORDS[last.state] ?? last.state);
}

/** A message left this session (also one that waits at the server for a closed session). */
const SENT = /^(?:delivered|queued|waiting_open|sent)$/;

/** Split "sara ali hello there" into the longest leading words that name exactly one contact, and the rest. */
async function splitName(app: SessionApp, words: string[], typed: boolean): Promise<{ name: string; contactId: string | null; rest: string; candidates: string[] }> {
  for (let k = Math.min(3, words.length); k >= 1; k--) {
    const name = words.slice(0, k).join(" ");
    const r = (await app.findContact(name)) as { exact: Array<{ contact: string; contact_id: string }>; similar: Array<{ contact: string }> };
    if (r.exact.length === 1 && (typed || r.similar.length === 0)) return { name, contactId: r.exact[0]!.contact_id, rest: words.slice(k).join(" "), candidates: [] };
    if (k === 1 && (r.exact.length > 1 || r.similar.length > 0)) {
      return { name, contactId: null, rest: words.slice(1).join(" "), candidates: [...r.exact, ...r.similar].map((c) => c.contact) };
    }
  }
  return { name: words[0]!, contactId: null, rest: words.slice(1).join(" "), candidates: [] };
}

/** Commands of the peerlink program that no session has. */
const TERMINAL_WORDS = new Set(["uninstall", "setup", "backup", "restore", "init", "serve", "whoami", "stats", "version"]);

/** Is this word exactly one saved contact (a person can be named "Status")? */
async function isContact(app: SessionApp, word: string): Promise<boolean> {
  return ((await app.findContact(word)) as { exact: unknown[] }).exact.length === 1;
}

/**
 * Words that can mean more than one contact (or a person and an own session). runCommand turns it into rows: one for each
 * contact, each the same line with that contact's code in place of the words, and a last row that does nothing. The
 * message is the answer where no rows can be made (the words are not in the line as it was given).
 */
class NameChoice extends UserError {
  constructor(
    message: string,
    readonly words: string,
    readonly people: Contact[],
    readonly question: string,
    readonly before: ReadonlyArray<string | null> = [],
    readonly none = "None of them",
  ) {
    super(message);
  }
}

/** A row's words for a contact: the name, the code, and the sessions that they share with me (at most 76 signs). */
async function personRows(people: Contact[]): Promise<Array<{ c: Contact; label: string }>> {
  const reach = (await loadState()).reachable ?? [];
  return people.map((c) => {
    const theirs = reach.filter((r) => isPerson(r, c.code)).map((r) => r.name);
    const more = [c.blocked ? "blocked" : null, theirs.length ? `shares ${theirs.join(", ")}` : null].filter(Boolean).join(", ");
    const label = `${c.name}   ${c.code}${more ? `, ${more}` : ""}`;
    return { c, label: label.length > 76 ? `${label.slice(0, 75)}…` : label };
  });
}

/** The rows of a NameChoice for this line; null: the words are not in it (then its message is the answer). */
async function nameRows(e: NameChoice, input: string): Promise<Record<string, unknown> | null> {
  const line = input.trim().replace(/^peerlink\s+/i, "");
  if (!e.people.length || NUMBER.test(line)) return null;
  // The words after the first word of the line ("share sa" has "sa" in "share" too), as whole words.
  const start = (/^\S+/.exec(line)?.[0].length ?? 0);
  const esc = e.words.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, "iu").exec(line.slice(start));
  if (!esc || !m) return null;
  const at = start + m.index;
  const options = (await personRows(e.people)).map((p) => ({ label: p.label, then: `${line.slice(0, at)}${p.c.code}${line.slice(at + m[0].length)}` }));
  const before = e.before.filter((x): x is string => Boolean(x));
  return { status: "needs_choice", say: [...before, e.question].join("\n"), choose: { question: e.question, multi: false, options: [...options, { label: e.none, then: "not now" }] } };
}

/** One contact by the words the user typed, or a sentence that says why not. */
async function oneContact(app: SessionApp, words: string): Promise<Contact> {
  const r = (await app.findContact(words)) as { exact: Array<{ contact: string; contact_id: string }>; similar: Array<{ contact: string; contact_id: string }> };
  const list = await loadContacts();
  // Only people here: a session of mine with the same name is not a contact.
  const exact = r.exact.filter((x) => !x.contact_id.startsWith("local:"));
  // (A colleague of my org with the same username and another code: peerlink never guesses which one is meant.)
  if (exact.length === 1) sameName(app, list.find((c) => isPerson(c, exact[0]!.contact_id))!, words);
  if (exact.length === 1) return list.find((c) => isPerson(c, exact[0]!.contact_id))!;
  const byCode = (xs: Array<{ contact_id: string }>): Contact[] => xs.flatMap((x) => list.filter((c) => isPerson(c, x.contact_id)));
  if (exact.length > 1) throw new NameChoice(`"${words}" could mean more than one contact (${exact.map((x) => x.contact).join(", ")}). Nothing was done. Type the full name.`, words, byCode(exact), `"${words}" could mean more than one contact. Which one?`);
  const blocked = nameMatches(list.filter((c) => c.blocked), words).exact[0];
  if (blocked) throw new UserError(`${blocked.name} is blocked, so nothing was done. To undo that: peerlink unblock ${short(blocked)}`);
  if (r.similar.length === 1) throw new NameChoice(`No contact is named exactly "${words}". Nothing was done. Did you mean ${r.similar[0]!.contact}? Type the full name.`, words, byCode(r.similar as Array<{ contact_id: string }>), `No contact is named exactly "${words}". Did you mean this one?`);
  if (r.similar.length) throw new NameChoice(`"${words}" could mean more than one contact (${r.similar.map((x) => x.contact).join(", ")}). Nothing was done. Type the full name.`, words, byCode(r.similar as Array<{ contact_id: string }>), `"${words}" could mean more than one contact. Which one?`);
  if (r.exact.length) throw new UserError(`${words} is your own session, not a contact. Nothing was done.`);
  // "sara, omar" or "sara at 10:30 we meet": no person has such a name.
  const part = words.split(/\s*[,،;]\s*|\s+(?:and|و)\s+|\s+/)[0]!;
  if (part !== words && nameMatches(list, part).exact.length === 1)
    throw new UserError(`"${words}" is not one contact, so nothing was done. Type one name: peerlink message ${short(nameMatches(list, part).exact[0]!)}: <text>${/[,،;]|\sand\s/.test(words) ? " (then the same for the next person)" : ""}`);
  // A name of my org list: my own line that names a colleague makes that colleague a contact on my side (org-command.ts).
  // An individual, and a name of another org, get the answer below as before.
  const fromList = !r.exact.length && !r.similar.length ? await colleague(app, words) : null;
  if (fromList) return fromList;
  throw new UserError(`${words} is not a contact yet. To connect with a person: peerlink invite`);
}

/** A text in a question: its first line, at most 40 signs. */
const clip = (t: string): string => {
  const one = t.trim().split("\n")[0]!.replace(/[\u0000-\u001f\u007f]+/g, " ");
  return one.length > 40 || t.trim().includes("\n") ? `${one.slice(0, 40).trimEnd()}…` : one;
};

/**
 * "message" with no name: everyone I can write to now. `keep`: a text that the person typed already, with no one to get
 * it ("Who gets "hi"?"); the list keeps it, and the number alone sends it. `lastOne`: the one this conversation wrote to
 * last, as row 1 (after 8 hours, or a text whose words before the colon name nobody: never a guess).
 */
async function whoList(app: SessionApp, keep: string | null = null, lastOne: string | null = null, note: string | null = null): Promise<Record<string, unknown>> {
  const options = await recipients(app);
  // (A long paste is not kept: it is typed again after the number.)
  if (keep && keep.length > 8000) keep = null;
  if (lastOne) {
    const at = options.findIndex((o) => o.then.toLowerCase() === `message ${lastOne.toLowerCase()}:` || (!lastOne.includes("/") && o.then.toLowerCase().startsWith(`message ${lastOne.toLowerCase()}/`)));
    const row = at >= 0 ? options.splice(at, 1)[0]! : { label: lastOne, then: `message ${lastOne}:` };
    options.unshift({ ...row, label: `${row.label}   (the last one)` });
  }
  // (Nobody to choose, and the words before the colon name nobody: the fact, and how to connect.)
  if (!options.length && note) return { status: "not_done", say: answer(failed("Not sent"), { notes: [note], next: step("connect with a person", "peerlink invite") }) };
  if (!options.length)
    return { say: (await loadContacts()).some((c) => !c.blocked) ? "No contact shared a session with you yet. To ask for one: peerlink ask <name> for access" : "You have no contacts yet. To invite someone: peerlink invite" };
  const question = keep ? `Who gets "${clip(keep)}"?` : "Who gets the message?";
  return { say: note ? answer(question, { notes: [note] }) : question, choose: { question, options }, ...(keep ? { keep } : {}) };
}

/** "send a.png" with no name: the people who can get it (no session of my own: a file goes to a person). */
async function whoGetsFile(app: SessionApp, files: string, lastOne: string | null): Promise<Record<string, unknown>> {
  const options = (await recipients(app)).filter((o) => !/ {3}yours\b/.test(o.label)).map((o) => ({ label: o.label, then: `file ${o.then.replace(/^message\s+|:$/g, "")}: ${files}` }));
  const at = lastOne ? options.findIndex((o) => o.label.toLowerCase() === lastOne.toLowerCase() || (!lastOne.includes("/") && o.label.toLowerCase().startsWith(`${lastOne.toLowerCase()}/`))) : -1;
  if (at >= 0) {
    const [row] = options.splice(at, 1);
    options.unshift({ ...row!, label: `${row!.label}   (the last one)` });
  }
  if (!options.length) return { say: (await loadContacts()).some((c) => !c.blocked) ? "No contact shared a session with you yet. To ask for one: peerlink ask <name> for access" : "You have no contacts yet. To invite someone: peerlink invite" };
  const question = `Who gets ${clip(files)}?`;
  return { say: question, choose: { question, options } };
}

/** A name of my org list, only looked at: nothing is saved. */
async function peek(app: SessionApp, words: string): Promise<Contact | null> {
  return colleague(app, words, true).catch(() => null);
}

/**
 * A typed text with no colon whose first word is also a name ("message sara said the tests fail"): never a guess. One row
 * for each reading: the whole text for the last one (or, with nobody before, for each other one), and the rest for
 * that name's sessions.
 */
async function readings(app: SessionApp, s: { name: string; contactId: string }, whole: string, last: string | null): Promise<Record<string, unknown>> {
  const rest = whole.slice(whole.toLowerCase().indexOf(s.name.toLowerCase()) + s.name.length).trim();
  const theirs = s.contactId.startsWith("local:")
    ? [s.contactId.slice("local:".length)]
    : ((await loadState()).reachable ?? []).filter((r) => isPerson(r, s.contactId)).map((r) => `${s.name.toLowerCase()}/${r.name}`);
  const rows = [
    ...(last ? [{ label: `${last}: "${clip(whole)}"`, then: `message ${last}: ${whole}` }] : []),
    ...(theirs.length ? theirs : [s.name.toLowerCase()]).map((t) => ({ label: `${t}: "${clip(rest)}"`, then: `message ${t}: ${rest}` })),
  ];
  if (!last)
    for (const o of await recipients(app)) {
      const t = o.then.replace(/^message\s+|:$/g, "");
      if (!rows.some((x) => x.then.toLowerCase().startsWith(`message ${t.toLowerCase()}:`))) rows.push({ label: `${t}: "${clip(whole)}"`, then: `message ${t}: ${whole}` });
    }
  return { say: "Who gets it?", choose: { question: "Who gets it?", options: rows.slice(0, 20) } };
}

/** Who sent this message of the inbox: the name that "reply <name>:" finds again, and the row's label ("sara/payments"). */
async function senderOf(app: SessionApp, id: string): Promise<{ name: string; label: string } | null> {
  const st = await loadState();
  const e = st.sessions[app.session]?.inbox[id];
  if (!e) return null;
  const at = (e.from_session ?? "").split("~")[0];
  const c = (await loadContacts()).find((x) => isPerson(x, e.from) && !x.blocked);
  if (c) {
    const where = (st.reachable ?? []).find((r) => isPerson(c, r.code) && r.endpoint.split("~")[0] === at)?.name;
    return { name: short(c), label: where ? `${short(c)}/${where}` : short(c) };
  }
  const own = (await app.otherSessions()).find((l) => l.to === at);
  if (own) return { name: own.name, label: own.name };
  const chat = await chatApp(e.from);
  return chat ? { name: chat.name, label: chat.name } : null;
}

/**
 * "reply sara thanks": a typed answer with no colon whose first word is also a name. Never a guess (as "message", CMD-043):
 * one row for each reading. The whole text answers the newest message; the rest answers that name's newest message (with
 * no message from that name: it goes to that name's sessions as a message). `others`: more names for the same rest.
 */
async function replyReadings(app: SessionApp, s: { name: string; contactId: string }, whole: string, rest = whole.slice(whole.toLowerCase().indexOf(s.name.toLowerCase()) + s.name.length).trim(), others: Array<{ name: string; contactId: string }> = []): Promise<Record<string, unknown>> {
  const rows: Array<{ label: string; then: string }> = [];
  const newest = await app.replyTarget("", true);
  const sender = newest ? await senderOf(app, newest) : null;
  if (sender) rows.push({ label: `${sender.label}: "${clip(whole)}"`, then: `reply ${sender.name}: ${whole}` });
  for (const n of [s, ...others]) {
    const theirs = await app.replyTarget(n.name, true);
    const named = theirs ? await senderOf(app, theirs) : null;
    if (named) {
      rows.push({ label: `${named.label}: "${clip(rest)}"`, then: `reply ${n.name}: ${rest}` });
      continue;
    }
    const to = n.contactId.startsWith("local:")
      ? [n.contactId.slice("local:".length)]
      : ((await loadState()).reachable ?? []).filter((r) => isPerson(r, n.contactId)).map((r) => `${n.name.toLowerCase()}/${r.name}`);
    for (const t of to.length ? to : [n.name.toLowerCase()]) rows.push({ label: `${t}: "${clip(rest)}"`, then: `message ${t}: ${rest}` });
  }
  return { say: "Who gets it?", choose: { question: "Who gets it?", options: rows.slice(0, 20) } };
}

/** One contact by its exact name or code, blocked or not (block, unblock, remove). */
async function anyContact(words: string): Promise<Contact> {
  const m = nameMatches(await loadContacts(), words);
  if (m.exact.length === 1) return m.exact[0]!;
  const all = [...m.exact, ...m.close];
  const found = all.map((c) => `${c.name} (${c.code})`);
  if (all.length) throw new NameChoice(`"${words}" does not name exactly one contact. Nothing was done. Type the full name or the code: ${found.join(", ")}`, words, all, `"${words}" could mean more than one contact. Which one?`);
  throw new UserError(`No contact is named "${words}". Nothing was done. To see your contacts: peerlink status`);
}

/** My own session with this name. A contact with the same name too: nothing is sent (never a guess). */
async function ownSession(app: SessionApp, words: string): Promise<LocalLink | null> {
  const c = nameMatches((await loadContacts()).filter((x) => !x.blocked), words).exact[0];
  const link = await app.localLink(words);
  const own = !c || (await app.meansOwnAgent(words, c));
  if (!link) {
    const agent = own ? agentNamed(words) : null;
    if (agent) throw new UserError(noAgentSession(agent));
    if (!c && app.session !== "terminal" && normalizeName(words) === normalizeName(app.sessionLabel)) throw new UserError(`"${app.sessionLabel}" is this session itself, so nothing was sent. To see who you can write to: peerlink message`);
    return null;
  }
  // A folder (or an agent word) with the name of a contact that can get messages from me: the words name two things, and a
  // person can choose such a username on purpose (INV-M2). Nothing is sent; both are named. (A folder with the name of a
  // contact who shares nothing with me: the person, as before: nothing can reach them.)
  if (link.implicit && own) return link;
  if (c && link.implicit && !((await loadState()).reachable ?? []).some((r) => isPerson(r, c.code))) return null;
  if (c)
    throw new NameChoice(
      `"${words}" is a contact (${c.code}) and also one of your own sessions. Nothing was done. To write to the person: peerlink message ${c.code}: <text>. Or give the session another name. Type in it: peerlink rename <new name>`,
      words,
      [c],
      "Write to the person?",
      [`"${words}" is a contact (${c.code}) and also one of your own sessions.`, "To write to your session, give it another name. Type in it: peerlink rename <new name>"],
      "No, send nothing",
    );
  return link;
}

/** The contacts in "sara, omar and ali". A name can hold "and" or a comma itself ("Ali and Sons"): whole names first. */
async function contactsIn(app: SessionApp, names: string): Promise<Contact[]> {
  const known = (await loadContacts()).filter((c) => !c.blocked);
  const whole = (s: string) => nameMatches(known, s).exact.length === 1;
  const parts = whole(names) ? [names] : names.split(/\s*[,،]\s*/).flatMap((p) => (whole(p) ? [p] : p.split(/(?:^|\s+)(?:and|و)\s+/i)));
  const out: Contact[] = [];
  const all = parts.map((x) => x.trim()).filter(Boolean);
  for (const p of all) {
    try {
      out.push(await oneContact(app, p));
    } catch (e) {
      // Several names in one line: one that is wrong changes nothing for the others either, and the answer says so.
      // (A name with rows to choose from: the rows, and the whole line runs again with the chosen one.)
      if (all.length > 1 && e instanceof UserError && !(e instanceof NameChoice)) throw new UserError(`${e.message}\nThe other names in this line were not changed either.`);
      throw e;
    }
  }
  return out;
}

/** The contact did not hear about it yet (no connection): say so. */
const later = (app: SessionApp, who: string): string => (app.noticeWaits ? `${/ and /.test(who) ? "They hear" : "The other side hears"} it when the connection is back.` : "");

/**
 * One command. `typed`: the person typed these words, so a whole name means that contact, also when another
 * name is similar (Sara and Sarah). Words from the agent can hold its own spelling: then peerlink asks.
 */
export async function runCommand(app: SessionApp, input: string, typed = false): Promise<Record<string, unknown>> {
  // A pasted or dragged picture in a message or a file line ("[Image #1]"): it goes with the line (pictures.ts).
  if (hasPicture(input)) {
    const p = await withPictures(app, input, typed);
    if (p) return p;
  }
  // The line that takes access away, exactly as the person typed it a moment ago, passed on by an agent that has no
  // hook for typed lines: it is the person's own line also in a turn that another person's text started.
  let r: Record<string, unknown>;
  try {
    r = !typed && app.isTypedClosing(input) ? await inClosingLine(() => run(app, input, typed, typed)) : await run(app, input, typed, typed);
  } catch (e) {
    // Words that can mean more than one contact: rows, and the same line runs with the chosen one.
    const rows = e instanceof NameChoice ? await nameRows(e, input) : null;
    if (!rows) throw e;
    r = rows;
  }
  // The person typed it: they see this answer, so also the question in it.
  if (typed) app.markShown(r.confirm_id);
  return r;
}

/**
 * "message sara: the logo [Image #1]", "send sara the file [Image #2]", "reply: like this [Image #1]": each picture of the
 * line is found (the person's file first, then the clipboard, then Claude Code's copy) and goes as a file, with the text.
 * The answer says which one went. null: no line of these (the line runs as it is).
 */
async function withPictures(app: SessionApp, input: string, typed: boolean): Promise<Record<string, unknown> | null> {
  const line = input.trim().replace(/^peerlink\s+/i, "");
  let who: string | null = null;
  let text = "";
  let others: string[] = [];
  let m: RegExpExecArray | null;
  if ((m = /^send\s+(?!the\s)(.+?)\s+the\s+files?\s+([\s\S]+)$/i.exec(line) ?? /^file\s+([^:\n]{1,80}?)\s*:\s*([\s\S]+)$/i.exec(line))) {
    who = m[1]!.trim();
    const [list, ...said] = m[2]!.split(/\s+--\s+/);
    text = said.join(" -- ").trim();
    others = withoutPictures(list!).split(",").map((x) => x.trim()).filter(Boolean);
  } else if ((m = /^send\s+the\s+files?\s+([\s\S]+?)\s+to\s+(\S[^\n]{0,80}?)$/i.exec(line))) {
    who = m[2]!.trim();
    others = withoutPictures(m[1]!).split(",").map((x) => x.trim()).filter(Boolean);
  } else if ((m = /^(?:message|msg|tell)\s+([\s\S]*)$/i.exec(line))) {
    const rest = m[1]!;
    const head = /^([^:\n]{1,80}?)\s*:\s*([\s\S]*)$/.exec(rest);
    const name = head?.[1]?.trim() ?? "";
    const names = name && !hasPicture(name) && (name.includes("/") || ((await app.findContact(name.split("/")[0]!)) as { exact: unknown[] }).exact.length === 1 || (await app.localLink(name).catch(() => null)));
    if (names) [who, text] = [name, head![2]!];
    else [who, text] = [await app.lastTarget(), rest];
  } else if ((m = /^reply\b\s*([\s\S]*)$/i.exec(line))) {
    const head = /^([^:\n]{0,40}?)\s*:\s*([\s\S]*)$/.exec(m[1]!);
    const named = head && head[1]!.trim() && !hasPicture(head[1]!) ? head[1]!.trim() : "";
    const id = await app.replyTarget(named, true).catch(() => null);
    const from = id ? (await loadState()).sessions[app.session]?.inbox[id]?.from : undefined;
    const c = from ? (await loadContacts()).find((x) => isPerson(x, from) && !x.blocked) : undefined;
    who = c ? short(c) : null;
    text = head && named ? head[2]! : head ? head[2]! : m[1]!;
    if (!who) return { status: "not_done", say: answer(failed("Not sent"), { notes: ["No message from a person waits for an answer here, so the picture has nobody to go to."], next: step("send it to a person", "peerlink message <name>: <text> [Image #1]") }) };
  } else return null;
  if (!who) return { status: "not_done", say: answer(failed("Not sent"), { notes: ["Nobody is chosen for this picture yet."], next: step("send it", "peerlink message <name>: <text> [Image #1]") }) };
  const { found, missing } = await app.picturesFor(line, typed);
  if (!found.length)
    return { status: "not_done", say: answer(failed("Not sent"), { notes: [`peerlink cannot find the picture${missing.length > 1 ? "s" : ""} that you pasted.`], next: step("send it by its path", `peerlink send ${who.split("/")[0]} the file <path>`) }) };
  const files = [...found.map((p) => p.path), ...others];
  const words = withoutPictures(text);
  const r = await runCommand(app, `file ${who}: ${files.join(", ")}${words ? ` -- ${words}` : ""}`, typed);
  if (typeof r.say !== "string" || !/^(?:✓ )?\S/.test(r.say) || r.status === "not_done") return r;
  const lost = missing.length ? [`Not found: picture ${missing.join(", ")}. To send it, use its path.`] : [];
  return { ...r, say: `${r.say}\n${[...pictureNotes(found, who.split("/")[0]!), ...lost].map((x) => `  ${x}`).join("\n")}`, pictures: found.map((p) => ({ n: p.n, how: p.how, name: p.name })) };
}

const writeIt = (who: string, name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  // (The person's screen ends with the line to type, with only the text missing: Claude Code's list puts it back in the box.)
  say: answer(`What should I send to ${name}?`, { next: step("write it", `peerlink message ${who}: <your text>`) }),
  ask: `What should I send to ${name}?`,
  next: `Then call the command tool with: message ${who}: <text>`,
  ...extra,
});

/** The host of a peerlink server, as the question about another server names it ("relay.example.com", "10.0.0.5:8443"). */
const SERVER_HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?\.?$/i;

/** `agreed`: the person typed it, or said yes to the question of rightsQuestion. */
async function run(app: SessionApp, input: string, typed: boolean, agreed: boolean, named = false): Promise<Record<string, unknown>> {
  // A task word of an earlier version ("task sara: ...", "tasks on sara"): the one answer. Nothing is done.
  const gone = goneAnswer(input);
  if (gone) return { status: "not_done", say: gone };
  // The 8 digits from a mail ("peerlink 4821 7730"), before the rows of a list ("peerlink 2").
  if (mailCodeOf(input.replace(/^\s*peerlink\s+/i, ""))) return codeLine(app, input.replace(/^\s*peerlink\s+/i, ""), typed);
  // The person's own line: the hook handed it over, or the agent passed on exactly what the person typed.
  const ownLine = typed || app.typedCommand(input);
  // Only the person's own line (or their yes) makes a colleague of the org list a contact; before that a name is only looked at.
  ownsLine(app, agreed || ownLine);
  // (`picked`: a row of a list, not the words that the person typed.)
  const before0 = input;
  if (ownLine) input = await fromNumber(app, input);
  const picked = input !== before0;
  // "reply: yes" (the newest message, no name): the colon is no part of the word.
  const args = input.trim().replace(/^reply:/i, "reply :");
  const words = args.split(/\s+/).filter(Boolean);
  if (!words.length || /^(help|-h|--help)$/i.test(words[0]!)) {
    await app.freshLabel();
    return { say: helpText(app.session === "terminal" ? null : app.sessionLabel, app.rootHere(), /^all$/i.test(words[1] ?? "")) };
  }
  let first = words[0]!.toLowerCase();
  // ("msg" is the short word of "message".)
  if (first === "msg") first = "message";
  let rest1 = words.slice(1).join(" ");
  // The text of a message or reply keeps its line breaks and spaces (code, lists, pasted logs).
  const rawRest = args.slice(words[0]!.length).trim();
  // The same text exactly as typed: only the spaces right after the colon, one line break there, and one line break at the
  // end go (an indented first line, a trailing space and an empty line inside stay).
  const exact = (text: string): string => {
    const i = input.indexOf(":", input.toLowerCase().indexOf(words[0]!.toLowerCase()) + words[0]!.length);
    if (i < 0) return text.trim();
    // (Every line break right after the colon goes too: a pasted text comes after an empty line of its own.)
    const t = input.slice(i + 1).replace(/^[ \t]*(?:\r?\n)*/, "").replace(/\r?\n$/, "");
    // (Only when it is the same text: a line that was changed on its way here keeps the trimmed form.)
    return t.trim() === text.trim() ? t : text.trim();
  };
  // Plain file forms (the help teaches them): "send sara the file a.png", "send the files a.png, b.md to
  // sara", "stop files from sara", "allow files from sara".
  let fm: RegExpExecArray | null;
  // (The colon of a Windows path, "C:\a.png", is not the colon of a message.)
  const colon = /:(?![\\/])/.test(rest1);
  // Spaces inside a file name stay as typed.
  const rawOne = rawRest.includes("\n") ? rest1 : rawRest;
  if (first === "send" && (fm = /^(\S.*?)\s+the\s+files?\s+(.+)$/i.exec(rawOne)) && !colon) [first, rest1] = ["file", `${fm[1]}: ${fm[2]}`];
  // The same with fewer words: "send a.png to sara", "send sara a.png" (a contact, and words that read as file names).
  // ("send the files a.png, b.md to sara" has its own form, below.)
  else if (first === "send" && !colon && rawOne && !/^(?:the\s+)?files?\b/i.test(rawOne)) {
    const fileLike = (w: string) => w.split(/\s*,\s*/).every((x) => /[\\/]|\.[A-Za-z0-9]{1,8}$/.test(x.trim()));
    const to = /^(\S.*?)\s+to\s+(\S{1,40})$/i.exec(rawOne);
    const from = /^(\S{1,40})\s+(\S.*)$/.exec(rawOne);
    if (to && fileLike(to[1]!) && (await isContact(app, to[2]!))) [first, rest1] = ["file", `${to[2]}: ${to[1]}`];
    else if (from && fileLike(from[2]!) && (await isContact(app, from[1]!))) [first, rest1] = ["file", `${from[1]}: ${from[2]}`];
  }
  if (first === "send" && !rawOne) return { say: answer("Send which file?", { next: step("send one", "peerlink send <name> <path>") }) };
  else if (first === "send" && (fm = /^the\s+files?\s+(.+)\s+to\s+(\S.*?)$/i.exec(rawOne)) && !colon) [first, rest1] = ["file", `${fm[2]}: ${fm[1]}`];
  else if (first === "stop" && (fm = /^files\s+from\s+(.+)$/i.exec(rest1))) [first, rest1] = ["files", `off ${fm[1]}`];
  else if (first === "allow" && (fm = /^files\s+from\s+(.+)$/i.exec(rest1))) [first, rest1] = ["files", `on ${fm[1]}`];
  // Rule 14: actions that change who can reach the user, or what leaves this computer, run only in a
  // turn the user typed, never in a turn that a message, a file or a webhook started.
  const gated: Record<string, string> = { add: "add", invite: "add", uninvite: "uninvite", connect: "add", accept: "accept", share: "share", unshare: "unshare", allow: "allow", deny: "deny", rename: "rename", name: "rename", ask: "ask", block: "block", unblock: "unblock", remove: "remove" };
  // (A line that takes access away, typed by the person while such a turn runs, works at once: app.ts typedClosing.)
  if (gated[first] && !(first === "name" && !rest1) && !app.isTypedClosing(args)) app.assertUserTurn(gated[first]!);
  if ((first === "webhook" || first === "webhooks") && rest1 && !/^list$/i.test(rest1)) app.assertUserTurn("webhook");
  if (first === "files" && /^on\b/i.test(rest1)) app.assertUserTurn("files on");
  // "send the file to sara: a.png", "send sara the file: a.png". Other words before the colon ("send sara the
  // file notes: hi") can be a message or a file: peerlink asks below.
  const before = first === "send" ? (rest1.split(":")[0] ?? "").trim() : "";
  const sendsFile = first === "file" || first === "files-send" || (first === "send" && (/^(?:the\s+)?files?\s+to\s+\S/i.test(before) || /^\S+\s+(?:the\s+)?files?$/i.test(before)));
  if (sendsFile) app.assertUserTurn("sending a file");
  // A message that waits for the owner's yes (ask.ts). It is shown and answered only where the person alone reads the
  // answer: the hook's own output for a line that the person typed (app.promptRun), or their terminal. Never here for
  // the agent's tool call, also when the agent passes on exactly what the person typed: the result of a tool call is
  // text for the model, and no word of a waiting message may reach the model before the yes.
  const byPerson = typed && app.promptRun;
  const askRow = /^(yes|no)\s+(#[0-9A-Za-z]{6,26})$/i.exec(words.join(" "));
  const bare = !askRow && byPerson && app.asks.isShown() ? /^(yes|no)$/i.exec(words.join(" ").replace(/[.!]+$/, "")) : null;
  // A question of peerlink is open too ("Share with Sara?"): a bare yes could be meant for either, so it is for neither.
  // The message is answered by its id first; then the yes is for the question alone.
  if (bare && (app.hasOwnQuestion() || app.hasOpenQuestion())) {
    const m = app.asks.first()!;
    const ref = `#${m.id.slice(-8)}`;
    return {
      status: "not_done",
      say: answer(failed("Not answered"), {
        notes: [`Two things wait for your answer: a message from ${m.name}, and a question of peerlink.`, `For the message: peerlink yes ${ref}   or   peerlink no ${ref}`, "Then for the question: peerlink yes   or   peerlink no"],
      }),
    };
  }
  // No message waits: the inbox shows what else waits (a person who asks, a code that wrote). Only on the person's own
  // path, as every answer of "inbox": the command tool refuses it always, with one fixed sentence.
  if (first === "inbox" && words.length === 1 && app.asks.size === 0 && byPerson) return waitsScreen(app);
  if (askRow || bare || first === "inbox") {
    // (OpenCode: the line that the person typed reached the agent, so it can only be the person's own terminal: MAJOR-6.)
    const there = app.terminalOnly();
    if (!byPerson) return { status: "not_done", say: answer(failed(first === "inbox" ? "Not shown" : "Not answered"), { notes: ["Only the user reads and answers a message that waits for their yes.", "peerlink shows it to the user, never to the agent.", there], next: there ? step("do it, the user types in their own terminal (not in OpenCode)", first === "inbox" ? "peerlink inbox" : `peerlink ${(askRow ?? bare)?.[1]?.toLowerCase() ?? "yes"}`) : step("do it, the user types", first === "inbox" ? "peerlink inbox" : "peerlink yes") }) };
    app.assertUserTurn(first === "inbox" ? "reading a message that waits" : "yes or no to a message");
    // "inbox": the message that waits for a yes first; else a person who asks for a session, or a code that wrote and is
    // no contact (what "requests" showed before).
    if (first === "inbox") {
      const screen = await app.askScreen(true);
      return screen ? { say: screen } : waitsScreen(app);
    }
    return app.answerAsk((askRow ?? bare)![1]!.toLowerCase() === "yes", askRow ? askRow[2]! : null);
  }
  // The owner's bare yes or no, a message waits that they did not see yet, and no question of peerlink is open: the
  // answer is that message's screen. (A yes is only for a message that was shown.)
  if (byPerson && app.asks.size > 0 && !app.asks.isShown() && !app.hasOwnQuestion() && !app.hasOpenQuestion() && /^(yes|no)$/i.test(words.join(" ").replace(/[.!]+$/, ""))) {
    const screen = await app.askScreen(true);
    if (screen) return { say: screen };
  }
  // The user's answer to peerlink's one open question ("Send it? (yes or no)"). confirm_send's checks apply.
  if (/^(yes|y|ok|send it|yes please)$/i.test(words.join(" ").replace(/[.!]+$/, ""))) return app.answerOpenQuestion(true, typed);
  if (/^(no|n|cancel|don'?t)$/i.test(words.join(" ").replace(/[.!]+$/, ""))) return app.answerOpenQuestion(false, typed);
  if (first === "confirm" && /^[A-Za-z0-9_-]{4,40}$/.test(rest1)) return app.confirmSend(rest1);
  // The row "Not now" (or "None of them") of a list: nothing is done, and the answer says how to come back to it. (The share
  // rows' "Not now: share nothing." says "Nothing changed": the owner's finding of ux-owner; the other lists' rows keep
  // ux-rows' answer.)
  if (first === "not" && /^now\b/i.test(rest1)) return notNow(rest1.replace(/^now\s*/i, ""));
  // Plain-word forms: "peerlink status", "share with sara", "rename this session to api", "ask sara for access".
  // The raw rest: the text of a message keeps its line breaks, and a command keeps its spaces.
  // "peerlink add logging": the word peerlink makes it clear that this is an invite.
  // (Also the line of an invite as a person pastes it, when an agent hands it over whole: "peer accept <peerlink link>".)
  if ((first === "peerlink" || (first === "peer" && /^accept\s+https:\/\/peerlink-cli\.com\/i\/\S/i.test(rawRest))) && words.length >= 2) return run(app, rawRest.replace(/^add(?=\s+\S)/i, "invite"), typed, agreed);
  await app.freshLabel();
  if (first === "share" && /^with\s+/i.test(rest1)) rest1 = rest1.replace(/^with\s+/i, "");
  const person = first === "rename" ? /^(?:contact\s+)?(?!(?:this\s+)?session\b|this\b|to\b)(.+?)\s+to\s+(.+)$/i.exec(rest1) : null;
  if (person && person[1]!.toLowerCase() !== app.sessionLabel.toLowerCase()) {
    const c = nameMatches(await loadContacts(), person[1]!).exact[0];
    throw new UserError(`${c ? `${c.name} is a contact, and a contact has its own username, so you cannot change it` : `This session is not called "${person[1]}"`}. Nothing was changed. To rename this session: peerlink rename ${person[2]}`);
  }
  if (person) rest1 = person[2]!;
  if (first === "rename" || first === "name") {
    first = "name";
    rest1 = rest1.replace(/^(this\s+)?session\s+(to\s+)?/i, "").replace(/^to\s+/i, "");
  }
  if (first === "ask") rest1 = rest1.replace(/\s+for\s+access$/i, "");
  // A chat app in the line ("share with claude chat it's me", "unshare claude chat", "message claude chat: ..."): it is a
  // sender like a person, with its own words (chat-share.ts). Other names of the same line go on below.
  const chat = await chatWords(app, first, rest1, typed || app.typedCommand(args), rawRest);
  if (chat) {
    if (!chat.rest || first !== "share") return chat.result;
    const people = await run(app, `share ${chat.rest}`, typed, agreed);
    return { ...people, say: `${String(chat.result.say ?? "")}\n\n${String(people.say ?? "")}` };
  }
  // The agent called this. What opens something, or changes who may do what, waits for the person: a web page or a
  // README can steer an agent in the person's own turn too.
  if (!agreed && !app.typedCommand(args)) {
    const q = await rightsQuestion(app, first, rest1, rawRest);
    if (q) return app.whenAsked(q, () => run(app, input, typed, true));
  }
  if ((first === "add" || first === "invite" || first === "connect") && !(first === "invite" && /^off(?:\s|$)/i.test(rest1))) {
    if (!rest1) return invite(app);
    // "add logging" from the model is a coding task; "invite logging" is clear.
    if (first === "add" && words.length === 2 && !addLooksLikeName(rest1)) return { say: `"${rest1}" looks like a coding task, so peerlink made no invite. To make an invite link: peerlink invite` };
    // Your own agents need no invite. (A folder with this name says nothing: a person can have it too.)
    const agent = agentNamed(rest1);
    const link = await app.localLink(rest1, { gone: false });
    if (agent) {
      if (!link) return { say: noAgentSession(agent) };
      const word = agent === "claude" ? "claude" : agent;
      return { say: `${agentWord(agent)} is your own agent, so it needs no invite. To send it a message: peerlink message ${word}: <text>` };
    }
    if (link && !link.implicit) return { say: `${link.name} is your other session, connected already. To send it a message: peerlink message ${link.name}: <text>` };
    const r = (await app.findContact(rest1)) as { exact: Array<{ contact_id: string }> };
    const known = r.exact.length === 1 ? (await loadContacts()).find((c) => isPerson(c, r.exact[0]!.contact_id)) : undefined;
    // (New keys: a new link is the way to connect again. Keys that nobody checked, as a colleague's from the org list: a link checks them.)
    if (known && !known.key_mismatch && !known.key_confirm && known.verified !== "unverified") return { say: `${known.name} is already a contact. To send a message: peerlink message ${short(known)}: <text>\nTo let ${known.name} send to this session too, type in it: peerlink share ${short(known)}` };
    const r2 = await invite(app, known);
    // (Words are not a name: the contact gets the username of the person who accepts.)
    return known ? r2 : { ...r2, say: `${String(r2.say)}\n  "${rest1}" is not saved: each person has their own username.` };
  }
  // Files (0.2.0): "file sara: a.png, notes.md", "get a.png", "read a.md [fully]", "files", "files off [name]", "files on [name]".
  if (first === "send" && !sendsFile && /\sfiles?\b/i.test(` ${before}`) && rest1.includes(":"))
    return { ask: `Is this a message or a file? For a message, type: peerlink message <name>: <text>. For a file, type: peerlink file <name>: <path>` };
  if (sendsFile) {
    const m = /^(?:the\s+files?\s+to\s+|files?\s+to\s+)?([^:]+?)(?:\s+(?:the\s+)?files?)?\s*:\s*([\s\S]+)$/i.exec(rest1);
    // "send sara the file" with no path: the line to type, with only the path missing.
    const bare = !m ? /^(\S+)\s+(?:the\s+)?files?$/i.exec(rest1) : null;
    if (bare) return { say: answer(`Send which file to ${bare[1]}?`, { next: step("send it", `peerlink send ${bare[1]} the file <path>`) }), ask: `Which file should go to ${bare[1]}?`, next: `Then call the command tool with: file ${bare[1]}: <file path>` };
    if (!m) return { ask: "Which file, and to whom?", next: "Then call the command tool with: file <name>: <file path>" };
    const [, who, list] = m as unknown as [string, string, string];
    const slashed = /^([^/]+)\/(.+)$/.exec(who.trim());
    const c = await oneContact(app, slashed ? slashed[1]! : who.trim());
    const [pathsPart, ...textParts] = list.split(/\s+--\s+/);
    const paths = splitPaths(pathsPart!, projectDir());
    const r = await app.sendFiles(c, slashed ? slashed[2]! : null, paths, textParts.join(" -- ").trim());
    // A typed path that is not in the project folder: the answer says which file peerlink took.
    const away = paths.filter((p) => path.isAbsolute(p) && !path.resolve(p).startsWith(projectDir() + path.sep) && !pathsPart!.includes(p));
    return away.length && typeof r.say === "string" && /^✓/.test(r.say) ? { ...r, say: `${r.say}\n${away.map((p) => `  Not in the project folder: peerlink took ${p}`).join("\n")}` } : r;
  }
  // "get" is a row of "files" now: typed, it still works, and names the new word.
  if (first === "get") {
    if (!rest1) return newName(await app.listFiles(), "peerlink files", typed);
    return newName(await app.getFile(rest1.replace(/^the\s+file\s+/i, "")), "peerlink files", typed && !picked);
  }
  if (first === "save") {
    // "save a.png over a.png": the row "Replace a.png" of "save a.png" (only a line of the person).
    const over = /^(?:the\s+file\s+)?(.+)\s+over\s+(.+)$/i.exec(rawOne);
    if (over && typed) return app.saveFile(over[1]!, over[2]!, undefined, true);
    const m = /^(?:the\s+file\s+)?(.+)\s+as\s+(.+)$/i.exec(rawOne) ?? /^(?:the\s+file\s+)?(.+?)\s+(?:to|in|into)\s+(.+)$/i.exec(rawOne);
    if (!m) return rest1 ? app.saveHere(rest1.replace(/^the\s+file\s+/i, "")) : app.savePick();
    return app.saveFile(m[1]!, m[2]!);
  }
  if (first === "read") {
    if (!rest1) return { say: "Type the file's name: read <file name>" };
    const full = /\s+(fully|all|in full)$/i.test(rest1);
    return app.readFile(rest1.replace(/\s+(fully|all|in full)$/i, "").replace(/^the\s+file\s+/i, ""), full);
  }
  if (first === "files") {
    const w = rest1.split(/\s+/).filter(Boolean);
    if (!w.length) return app.listFiles();
    if (w[0] === "off" || w[0] === "on") {
      const who = w.slice(1).join(" ").replace(/^(from|for)\s+/i, "");
      return app.setFiles(w[0] === "on", who ? await oneContact(app, who) : null);
    }
  }
  if (first === "message" || first === "send" || first === "tell") {
    // ("message claude: ..." is the own Claude Code session: one line says where the chat app is.)
    const to = /^([^:\n]+?)\s*:(?!\/\/)/.exec(rawRest)?.[1];
    return withChatHint(to ? await chatHint(to, "message") : null, async (): Promise<Record<string, unknown>> => {
      // "message sara: hello", "message sara/payments: hello". The colon ends the name. (The colon of a link,
      // "https://...", is in the text.)
      const m = /^([^:\n]+?)\s*:(?!\/\/)\s*([\s\S]*)$/.exec(rawRest);
      if (!m && !rest1 && first !== "send") return whoList(app);
      // A typed text with no name: it goes to the one this conversation wrote to last (`named`: that name is in the line now).
      const last = typed && !named && first !== "send" ? await app.lastTarget() : null;
      // After 8 hours with no message to that one, peerlink asks one time, with that one as row 1.
      const stale = last !== null && (await app.lastTargetStale());
      // (The last one was a reply: the text answers that person again, as a reply. A person who only wrote to me shares no
      // session with me, so a message to them would go nowhere.)
      const toLast = async (): Promise<Record<string, unknown>> => run(app, `${(await app.lastWasReply()) ? "reply" : "message"} ${last}: ${rawRest}`, typed, agreed, true);
      // (A name of my org list is somebody: my own line that names a colleague makes that colleague a contact (oneContact,
      // org-command.ts). Only looked at here: nothing is saved.)
      const nobody = async (w: string): Promise<boolean> => {
        const r = (await app.findContact(w)) as { exact: unknown[]; similar: unknown[] };
        return !r.exact.length && !r.similar.length && agentNamed(w) === null && !(await peek(app, w.trim()));
      };
      if (!m) {
        // "tell sara the build is fixed": a contact and a text, with no colon between them.
        const s = words.length > 2 ? await splitName(app, words.slice(1), typed) : null;
        // "send": a file, never a text, and never on a guess.
        if (typed && first === "send") {
          const to = await splitName(app, words.slice(1), true);
          const cname = to.contactId ? ((await loadContacts()).find((x) => isPerson(x, to.contactId)) ?? null) : null;
          // "send sara": which file.
          if (cname && !to.rest) return { say: answer(`Send which file to ${cname.name}?`, { next: step("send it", `peerlink send ${to.name} the file <path>`) }) };
          const rest = cname ? rawRest.slice(rawRest.toLowerCase().indexOf(to.name.toLowerCase()) + to.name.length).trim() : rawRest;
          const here = splitPaths(rest, projectDir());
          // "send sara hello there": no such file here. A text is a message.
          if (cname && !(here.length && here.every((p) => existsSync(path.resolve(projectDir(), p)))))
            return { status: "not_done", say: answer(failed("Not sent"), { notes: [`"${clip(rest)}" is not a file here.`], next: step("send a text", `peerlink message ${to.name}: ${rest}`) }) };
          // "send a.png": who gets it, the one this conversation wrote to last first.
          if (!cname && here.length && here.every((p) => existsSync(path.resolve(projectDir(), p)))) return whoGetsFile(app, rest, await app.lastTarget());
          if (!cname && /[\\/]|\.[A-Za-z0-9]{1,8}$/.test(rest)) return { status: "not_done", say: answer(failed("Not sent"), { notes: [`"${clip(rest)}" is not a file here.`] }) };
        }
        if (typed && first !== "send") {
          // A name alone ("message sara"): what to write, and the line to type.
          const alone = words.length === 2 ? await splitName(app, words.slice(1), true) : null;
          if (alone?.contactId) {
            const c = (await loadContacts()).find((x) => isPerson(x, alone.contactId));
            return { say: answer(`What do you want to write to ${c?.name ?? alone.name}?`, { next: step("write it", `peerlink message ${alone.name}: <text>`) }) };
          }
          // A name as the first word, and more words: one row for each reading. Nothing goes out on a guess.
          if (s?.contactId && s.rest) return readings(app, { name: s.name, contactId: s.contactId }, rawRest, last);
          // A text with no name: to the last one; after 8 hours, or with nobody before, the rows (the text is kept).
          if (!s?.candidates.length && (await nobody(rest1))) return last && !stale ? toLast() : whoList(app, rawRest, last);
        }
        if (s?.contactId && s.rest) return { ask: `Send "${s.rest}" to ${s.name}?`, next: `If the user says yes, call the command tool with: message ${s.name}: <that text>` };
        if (last && !s?.candidates.length && (await nobody(rest1))) return toLast();
        // Typed, a text with no name, and this conversation wrote to nobody yet: the list of who can get it.
        if (typed && first !== "send" && !s?.candidates.length && (await nobody(rest1))) return whoList(app);
        return { ask: `What should I send${rest1 ? ` to ${rest1}` : ""}?`, next: "Then call the command tool with: message <name>: <text>" };
      }
      const [, who, text] = m as unknown as [string, string, string];
      const slashed = /^([^/]+)\/(.+)$/.exec(who.trim());
      // "message the build is green: pushed": the words before the colon name nobody, so the whole line is the text. Three
      // words or more go to the last one; one or two can be a name that is not a contact ("omar: the keys"): the rows, with
      // the last one first. Never "done is not a contact".
      // (One line that the person typed: a pasted text after "message nobody:" names its person on purpose.)
      if (typed && first !== "send" && !slashed && !rawRest.includes("\n") && rawRest.length <= 2000 && !/^(?:her|him|them|she|he|they|it|me)$/i.test(who.trim()) && (await nobody(who.trim())) && !(await app.localLink(who.trim()).catch(() => null)))
        return last && !stale && who.trim().split(/\s+/).length >= 3 ? toLast() : whoList(app, rawRest, last, who.trim().split(/\s+/).length < 3 ? `No contact is named "${clip(who.trim())}".` : null);
      const link = slashed ? null : await ownSession(app, who.trim());
      if (!link && /^(?:her|him|them|she|he|they|it|me)$/i.test(who.trim())) {
        const r = (await app.findContact(who.trim())) as { exact: unknown[] };
        if (!r.exact.length) return { ask: `Who is "${who.trim()}"? Type the person's name.`, next: "Then call the command tool with: message <name>: <text>" };
      }
      // The person typed this name (or chose its row), and something went out: the next text with no name goes there too.
      const kept = async (r: Record<string, unknown>): Promise<Record<string, unknown>> => {
        if (typed && !named && SENT.test(String(r.status ?? ""))) await app.rememberTarget(who.trim());
        // (Again to the last one: its 8 hours start again.)
        else if (typed && named && SENT.test(String(r.status ?? ""))) await app.touchTarget();
        return r;
      };
      if (link) {
        if (!text.trim()) return writeIt(link.name, link.name);
        return kept(await app.sendLocal(link, exact(text)));
      }
      const c = await oneContact(app, slashed ? slashed[1]! : who.trim());
      if (!text.trim()) return writeIt(slashed ? `${short(c)}/${slashed[2]}` : short(c), slashed ? `${c.name} · ${slashed[2]}` : c.name);
      return kept(await app.sendMessage(c.code, typed ? c.code : c.name, exact(text), slashed ? slashed[2]! : null, {}));
    });
  }

  if (first === "reply") {
    // "reply sara: thanks" (the newest message from Sara), "reply: thanks" (the newest message).
    const m = /^([^:\n]*?)\s*:\s*([\s\S]*)$/.exec(rawRest);
    // "reply sara thanks" (typed, no colon, a name as the first word): the rows, nothing is sent (CMD-048).
    if (!m && typed && words.length > 2) {
      const s = await splitName(app, words.slice(1), true);
      if (s.contactId && s.rest) return replyReadings(app, { name: s.name, contactId: s.contactId }, rawRest);
    }
    // "reply sure: here is the log" (typed): the words before the colon name nobody and sent nothing here, so the whole
    // line answers the newest message (CMD-092). Words that are near the name of another contact ("sarah: thanks" while
    // Ali wrote last): never a guess, one row for each reading.
    if (typed && m?.[1]?.trim() && m[2]!.trim() && !(await app.replyTarget(m[1], true)) && (await app.namesNobody(m[1].trim())) && (await app.replyTarget("", true))) {
      const newest = (await loadState()).sessions[app.session]?.inbox[(await app.replyTarget("", true))!]?.from;
      const near = nameMatches((await loadContacts()).filter((c) => !c.blocked), m[1].trim()).close.filter((c) => !newest || !isPerson(c, newest));
      if (!near.length) return app.replyByName("", rawRest, typed);
      const [first, ...more] = near.map((c) => ({ name: short(c), contactId: c.code }));
      return replyReadings(app, first!, rawRest, m[2]!.trim(), more);
    }
    if (!m || !m[2]!.trim()) return { ask: `What should I reply${m?.[1] ? ` to ${m[1]}` : ""}?`, next: "Then call the command tool with: reply <name>: <text>" };
    return app.replyByName(m[1]!, m[2]!.trim(), typed);
  }
  if (first === "status" && (words.length === 1 || /^all$/i.test(rest1))) return statusReport(app, words.length > 1);
  // The background work for closed sessions (wake-helper.ts). Turning it on gives reach: only the person does that.
  if (first === "service" || (first === "stop" && /^work$/i.test(rest1))) {
    if (/^(?:start|on)$/i.test(rest1)) app.assertUserTurn("service start");
    const said = await wakeWords(`${first} ${rest1}`, isEndpointId(app.session) ? app.session : null);
    if (said !== null) return { say: said };
  }
  // ("sessions sara": the same list; it is short, and it names each person.)
  if (first === "sessions") return sessionsReport(app);
  if (first === "ask" && words.length === 1) return { say: "Ask whom for access?\n\n  To ask a contact for one of their sessions: peerlink ask <name>" };
  if (first === "doctor" && words.length === 1) {
    const r = (await app.doctorTool()) as { agent: string; relay: string; problems: string[]; test_event: string };
    const none = r.problems.length === 1 && r.problems[0] === "none found";
    return {
      say: [`peerlink in ${r.agent}: connection ${r.relay}.`, none ? "No problems found." : `Problems:\n${r.problems.map((x) => `  ${x}`).join("\n")}`, `Test event: ${r.test_event}.`].join("\n"),
    };
  }
  // "yes relay.example.com": the person's own answer to the question about another peerlink server (app.ts answerServer).
  // Only a line that the person typed: never the agent's call.
  if (first === "yes" && SERVER_HOST.test(rest1)) {
    if (!typed) return { status: "not_done", say: answer(failed("Not accepted"), { notes: ["Only you can say yes to another peerlink server, in a line of your own."], next: step("say it", `peerlink yes ${rest1.trim().toLowerCase()}`) }) };
    return app.answerServer(rest1);
  }
  if (first === "accept") {
    if (!rest1) return { say: "Paste the invite link after the word accept: peerlink accept <link>" };
    const as = /^([\s\S]+?)\s+as\s+(\S.{0,39})$/i.exec(rest1);
    const what = (as?.[1] ?? rest1).trim();
    if (parseAddress(what)) return as ? contactRequest(app, what, true, as[2]) : { say: `A contact needs a name.\n\n  Type a name for this person: peerlink accept ${what} as <name>` };
    // "accept omar": omar is in my org list. My own line makes omar a contact on my side.
    const named = /^@?[a-z][a-z0-9-]{3,19}$/i.test(what) ? await colleague(app, what) : null;
    if (named) return { say: colleagueSaved(named) };
    // A "yes" behind the link is no answer: whoever wrote the link wrote it too. The question about another server comes
    // first, and its answer is a line of its own ("peerlink yes <host>").
    return app.acceptInvite(what.replace(/\s+yes$/i, ""));
  }
  // "invite off": the open link is taken back (several: a list). "uninvite" is the old word: the same, and its new name.
  if (first === "invite" && /^off(?:\s|$)/i.test(rest1)) return uninvite(app, rest1.replace(/^off\s*/i, ""));
  // (A list is the answer: nothing stands between its question and its rows, so no "New name" line there.)
  if (first === "uninvite") {
    const r = await uninvite(app, rest1);
    return r.choose ? r : newName(r, "peerlink invite off", typed);
  }
  if (first === "email") return app.emailWords(rawRest, typed);
  if (first === "org") return orgCommand(app, rest1, typed);
  if (first === "username") return app.usernameCommand(rest1.replace(/^(?:is|to|=)\s+/i, "").replace(/\s+yes$/i, ""), typed && /\s+yes$/i.test(rest1));
  if (first === "deny" && parseAddress(rest1)) return contactRequest(app, rest1, false);
  if (first === "block" || first === "unblock" || first === "remove") {
    // No name: the contacts as rows ("block more 19": the next ones). A contact with that name wins.
    const page = /^more\s+(\d{1,4})$/i.exec(rest1);
    if (!rest1 || (page && !nameMatches(await loadContacts(), rest1).exact.length)) return contactRows(first, page ? Number(page[1]) : 0);
    const who = rest1.replace(/^(?:the\s+)?contact\s+/i, "");
    const addr = parseAddress(who);
    // A code that is not a contact can be blocked too (its contact requests stop).
    if (first === "block" && addr && !(await loadContacts()).some((c) => isPerson(c, addr.code))) return app.block(addr.code);
    // A name of my org list that is no contact: the block goes by its code, and it stops that colleague's notices.
    const listed = first === "block" && nameMatches(await loadContacts(), who).exact.length === 0 ? await peek(app, who) : null;
    if (listed) return app.block(listed.code);
    const c = await anyContact(who);
    return first === "block" ? app.block(c.code) : first === "unblock" ? app.unblock(c) : app.removeContact(c);
  }
  // "share with webhook": the same list has a service (a contact with that name wins). ("share with mcp" and a chat app's name: chatWords above.)
  if (first === "share" && /^(?:webhooks?|a service|service)$/i.test(rest1) && !(await isContact(app, rest1))) return run(app, "webhook start", typed, agreed);
  // ("claude" alone is the person's own Claude Code session: one line says where the chat app is.)
  if (first === "share") return withChatHint(await chatHint(rest1), () => share(app, rest1, typed, false, ownLine));
  if (first === "unshare") return withChatHint(rest1 ? await chatHint(rest1, "unshare") : null, () => unshare(app, rest1));
  if (first === "name") {
    if (!rest1) return { say: answer(`This session is called ${app.sessionLabel}`, { next: step("change it", "peerlink rename <new name>") }) };
    const n = await app.renameSession(rest1);
    return { say: done(`This session is now called ${n}`) };
  }
  if (first === "ask" && words.length >= 2) {
    // "ask sara about the tests" is a question for Sara, not a request for access to her session.
    if (!/\s+for\s+access$/i.test(args) && words.length > 2) {
      const n = await splitName(app, words.slice(1), typed);
      // Not one contact: the sentence that says why (with the name only, not the whole question).
      if (!n.contactId) await oneContact(app, n.name);
      if (n.contactId && n.rest) return { say: `Nothing was sent. To ask ${n.name} something: peerlink message ${n.name.toLowerCase()}: <text>\nTo ask for access to one of their sessions: peerlink ask ${n.name.toLowerCase()} for access` };
    }
    const c = await oneContact(app, rest1);
    const sent = await app.sendControl(c, "access_request");
    // A colleague whose side nobody checked yet: the server gives one answer in every case, so this says only what is sure.
    if (sent.status === "request_sent" && c.org && c.verified === "unverified") return { say: askedText(c.name) };
    if (sent.status === "request_sent")
      return { say: `${c.name} does not have you as a contact any more, so nothing was asked. Connect again: make a link with: peerlink invite` };
    await updateState((s) => {
      // A new request replaces one that still waits: the answer is for both.
      s.requests_out = (s.requests_out ?? []).filter((r) => !(r.to === c.code && r.state === "sent"));
      s.requests_out.push({ to: c.code, name: c.name, at: Date.now(), state: "sent" });
      s.requests_out = s.requests_out.slice(-50);
    });
    return { say: answer(done(`${c.name} is asked for access`), { notes: ["Your name goes there, nothing more. The answer shows here."] }) };
  }
  // "requests" is in "inbox" now: the same screen, and its new name. (The agent's call keeps the list it knows.)
  // (A list is the answer: no line between its question and its rows. The new name goes with "Nothing waits for you".)
  if (first === "requests" && words.length === 1) {
    if (!typed) return requests(app);
    const w = await waitsScreen(app);
    return w.choose ? w : newName(w, "peerlink inbox", true);
  }
  // The person looked at the files that messages from outside changed here: the webhooks' commands may run again. Only
  // their own typed line (never the agent's call, never in a turn that a message started).
  if ((first === "webhook" || first === "webhooks") && /^resume$/i.test(rest1)) {
    if (!byPerson) return { status: "not_done", say: answer(failed("Not done"), { notes: ["Only the user lets the webhooks' commands run again, after they looked at the changed files."], next: step("do it, the user types", "peerlink webhook resume") }) };
    app.assertUserTurn("webhook resume");
    return { say: app.resumeOutside() };
  }
  // (`byPerson`: only the person reads this answer, so it may show a URL and a secret: webhook-command.ts.)
  if (first === "webhook" || first === "webhooks") return webhookCommand(app, rest1, first === "webhooks" && !rest1, byPerson);
  if (first === "mcp") return mcpCommand(app, rest1, typed || app.typedCommand(args));
  if ((first === "allow" || first === "deny") && words.length >= 2) return answerRequest(app, first === "allow", rest1, typed, ownLine);
  // No name: the people who ask now, as rows (never "allow is not a contact").
  if (first === "allow" || first === "deny") return whoAsks(app, first);

  // Commands that exist only in a terminal, and known words with extra words: never read as a person's name.
  // "peerlink hook send" runs where an event happens (a script, a step of GitHub Actions), never in a session.
  if (first === "hook" && !(await isContact(app, first)))
    return { status: "not_done", say: answer(failed("Not done"), { notes: ['"hook send" runs where the event happens: in a script, or in a step of GitHub Actions.'], next: step("get its lines", "peerlink webhook start other") }) };
  if (TERMINAL_WORDS.has(first) && !(await isContact(app, first))) return { say: `"${first}" works only in a terminal. Run there: peerlink ${first}` };
  if ((first === "status" || first === "doctor" || first === "requests") && !(await isContact(app, first)))
    return { say: first === "status" ? "Type: peerlink status (it shows this session, your contacts and the last messages)" : `Type: peerlink ${first}` };

  // "sara/payments hello": one of Sara's shared sessions.
  const slash = /^([^/\s]+)\/(.+)$/.exec(words[0]!);
  if (slash) {
    const c = await oneContact(app, slash[1]!);
    const text = words.slice(1).join(" ");
    if (!text) return writeIt(words[0]!, `${c.name} · ${slash[2]}`);
    return app.sendMessage(c.code, typed ? c.code : c.name, text, slash[2]!, {});
  }

  const { name, contactId, rest, candidates } = await splitName(app, words, typed);
  if (candidates.length) {
    // Rows: one for each contact that the name can mean, with the same text (nothing to type again), and "None of them".
    const known = await loadContacts();
    const found = (await app.findContact(name)) as { exact: Array<{ contact_id: string }>; similar: Array<{ contact_id: string }> };
    const people = [...found.exact, ...found.similar].flatMap((x) => known.filter((c) => !c.blocked && isPerson(c, x.contact_id)));
    if (people.length) {
      const question = rest ? `Who gets "${clip(rest)}"?` : `"${name}" could mean more than one contact. Which one?`;
      return { say: question, choose: { question, multi: false, options: [...(await personRows(people)).map((p) => ({ label: p.label, then: `message ${p.c.code}:${rest ? ` ${rest}` : ""}` })), { label: "None of them", then: "not now" }] } };
    }
    return {
      say: `"${name}" could mean more than one contact: ${candidates.join(", ")}. Nothing was sent. Type the full name, for example: message ${candidates[0]!.replace(/ \(.*$/, "").toLowerCase()}: ${rest || "<text>"}`,
    };
  }
  if (!contactId) {
    const link = await ownSession(app, name);
    if (link) {
      if (!rest) return writeIt(link.name, link.name);
      return app.sendLocal(link, rest);
    }
    // A word that peerlink does not know, typed after the root ("/peer shar sara", "/peer endpoint returns 500"): never
    // "is not a contact". The nearest command word, with the rest of the line; else the line is for the agent.
    if (typed && !WORDS.includes(first) && !TERMINAL_WORDS.has(first)) return { status: "not_done", say: unknownLine(first, words.slice(1).join(" ")) };
    // Never an invite from a single unknown word: an invite needs the words "add", "invite" or "connect".
    if (rest) return { say: `${name} is not a contact yet, so nothing was sent. To connect with a person: peerlink invite` };
    return { say: `${name} is not a contact. To connect with a person: peerlink invite` };
  }
  if (!rest) return writeIt(name, name, { contact_id: contactId });
  // "sara the build broke" can be a sentence to the agent: ask, and send nothing yet.
  return { ask: `Send "${rest}" to ${name}?`, contact_id: contactId, next: `If the user says yes, call the command tool with: message ${name}: <that text>` };
}

/** "not now [save <file> | inbox]": the row of a list that does nothing. What waits, waits. */
function notNow(what: string): Record<string, unknown> {
  if (/^share$/i.test(what)) return { say: answer(done("Nothing changed")) };
  const save = /^save\s+(.+)$/i.exec(what);
  if (save) return { say: answer("Nothing was saved", { notes: ["The file waits in your received files."], next: step("save it later", `peerlink save ${save[1]}`) }) };
  if (/^inbox$/i.test(what)) return { say: answer("Nothing was changed", { notes: ["The request still waits for your answer."], next: step("answer it later", "peerlink inbox") }) };
  return { say: answer("Nothing was done", { notes: ["You chose to change nothing."] }) };
}

/** An old word that folded into another one: its answer, and one last line with the new name. */
function newName(r: Record<string, unknown>, line: string, typed: boolean): Record<string, unknown> {
  return typed && typeof r.say === "string" ? { ...r, say: `${r.say}\n\n  New name: ${line}` } : r;
}

/**
 * What waits for the person besides a message (the inbox, when no message waits for a yes): a person who asks for a
 * session, then a code that wrote and is no contact. The first one, with its rows, and how many more.
 */
async function waitsScreen(app: SessionApp): Promise<Record<string, unknown>> {
  const pending = ((await loadState()).requests_in ?? []).filter((r) => r.state === "pending");
  const codes = await waitingCodes(app);
  const all = pending.length + codes.length;
  if (!all) return { say: "Nothing waits for you" };
  const more = all > 1 ? `   (${all - 1} more after this one)` : "";
  if (pending.length) return requestRows(app, pending[0]!, more);
  const code = codes[0]!;
  const question = `${code} wrote to you and is not a contact${more}`;
  return { say: question, choose: { question, multi: false, options: [{ label: "Take as a contact", then: `accept ${code}` }, { label: "No", then: `deny ${code}` }] } };
}

/**
 * The question before the agent may do this, with exactly what opens for whom; null: it opens nothing (reading, sending
 * in the person's words, everything that closes something), or the command itself asks (a new username).
 */
async function rightsQuestion(app: SessionApp, first: string, rest: string, rawRest: string): Promise<{ what: string; shows: string[]; wish?: Wish } | null> {
  const here = `this session ("${app.sessionLabel}")`;
  const known = async (words: string): Promise<Contact | null> => oneContact(app, words).catch(() => null);
  const w = rest.split(/\s+/).filter(Boolean);
  if (first === "accept" && rest) {
    const as = /^([\s\S]+?)\s+as\s+(\S.{0,39})$/i.exec(rest);
    const what = (as?.[1] ?? rest).trim();
    if (parseAddress(what)) return as ? { what: `Make ${what} your contact with the name "${as[2]}", and take the messages that wait from this code?`, shows: [what] } : null;
    return acceptQuestion(what);
  }
  if (first === "share" && rest && !/^again$/i.test(rest)) {
    const ep = await endpointById(app.session);
    // Another session of mine: "me" here is the owner's own choice too. (Taking it away needs no question.)
    const own = ep ? await ownLink(app, rest) : null;
    if (own) return rowWords(rest).row === "ask" ? null : { what: `Let your session ${own.name} give work in ${here}? Your agent then takes what comes from ${own.name} as your own prompt, with no peerlink block.`, shows: [app.sessionLabel, own.name], wish: shareWish([own.name], rowWords(rest).row) };
    const asked = await sharePeople(app, rest).catch(() => null);
    // No row: the answer is the list of the three rows, which changes nothing.
    if (!ep || !asked?.row || !asked.people.length) return null;
    const names = asked.people.map((c) => c.name);
    const who = and(names);
    if (asked.row === "ask") {
      // (Somebody who has a strong row goes back to "Ask first": that takes something away, so it needs no question.)
      const fresh = asked.people.filter((c) => !ep.shares.includes(c.code)).map((c) => c.name);
      return fresh.length ? { what: `Share ${here} with ${and(fresh)}? Each message waits for your yes.`, shows: [app.sessionLabel, ...fresh], wish: shareWish(fresh, "ask") } : null;
    }
    // ("It's me" for a person: share() asks itself, with who that person is, in every case.)
    if (asked.row === "me") return null;
    const what = `Always allow ${who} in ${here}? Your agent then does at once what comes from ${who}. Commands too.`;
    return { what, shows: [app.sessionLabel, ...names], wish: shareWish(names, asked.row) };
  }
  if (first === "allow") {
    // The yes to a request for access is a share (answerRequest): with a row it asks as a share does; with none it only
    // lists the three rows.
    return rowWords(rest).row ? rightsQuestion(app, "share", rest, rawRest) : null;
  }
  if (first === "files" && /^on$/i.test(w[0] ?? "")) {
    const name = w.slice(1).join(" ").replace(/^(from|for)\s+/i, "");
    const c = name ? await known(name) : null;
    return name && !c ? null : { what: c ? `Take files from ${c.name} again?` : `Take files in ${here} again?`, shows: [c ? c.name : app.sessionLabel, "file"], ...(c ? { wish: { act: "files" as const, who: [c.name] } } : {}) };
  }
  if (first === "unblock" && rest) {
    const c = await anyContact(rest).catch(() => null);
    return c?.blocked ? { what: `Unblock ${c.name}? Then ${c.name} can write to you again (a session opens only when you share it).`, shows: ["block", c.name], wish: { act: "unblock", who: [c.name] } } : null;
  }
  // ("username" and "mcp" ask by themselves: app.ts usernameCommand, mcp.ts.)
  if ((first === "webhook" || first === "webhooks") && webhookOpens(rest)) {
    const x = webhookName(rest);
    return webhookQuestion(app, x.name, x.rotate);
  }
  return null;
}

/** Also for the accept_invite tool. The link itself is in the question: the person sees which one. */
export const acceptQuestion = (link: string): { what: string; shows: string[]; wish: Wish } => {
  const l = link.trim().replace(/\s+yes$/i, "").replace(/\s+/g, "");
  return { what: `Accept this invite link? The person who made it becomes your contact. No session opens.\n${l.length > 90 ? `${l.slice(0, 40)}…${l.slice(-40)}` : l}`, shows: [l.slice(-20)], wish: { act: "accept", who: [l] } };
};

/** Also for the create_hook and rotate_hook tools. */
export const webhookQuestion = (app: SessionApp, name: string, rotate: boolean, commands: readonly string[] = [], more: { instruction?: string; session?: string } = {}): { what: string; shows: string[]; wish?: Wish } => ({
  what: rotate
    ? `Make a new URL for the webhook "${name}"? The old URL works for 24 more hours.`
    : `Make a URL for the webhook "${name}"? Every event that is sent to it wakes ${more.session ? `the session "${more.session}"` : `this session ("${app.sessionLabel}")`}.${more.instruction?.trim() ? `\nThen your agent does this: ${more.instruction.trim()}` : ""}${commands.length ? `\nIts events may run these exact commands with no question:\n${commands.map((c) => `  ${c}`).join("\n")}` : ""}`,
  shows: ["webhook", name, ...(more.instruction?.trim() ? [more.instruction] : []), ...commands],
  // What the agent adds (commands, an instruction, another session) is not in the person's words.
  ...(commands.length || more.instruction?.trim() || more.session || rotate ? {} : { wish: { act: "webhook" as const, who: [name] } }),
});

/** An invite link, copied to the clipboard when possible. `known`: a contact with new keys connects again. */
/** "uninvite": the one open link is taken back; with several, a list. */
async function uninvite(app: SessionApp, which: string): Promise<Record<string, unknown>> {
  const open = await app.openInvites();
  if (!open.length) return { say: failed("No open invite link") };
  const hits = /^all$/i.test(which) ? open : which ? open.filter((i) => /^[0-9a-f]{8,}$/i.test(which) && i.hash.startsWith(which.toLowerCase())) : open.length === 1 ? open : [];
  const ago = (t: number): string => {
    const min = Math.max(1, Math.round((Date.now() - t) / 60_000));
    return min < 120 ? `${min} minute${min === 1 ? "" : "s"} ago` : `${Math.round(min / 60)} hours ago`;
  };
  const label = (i: (typeof open)[number]): string => `made ${ago(i.created)}${i.where ? ` in "${i.where}"` : ""}${i.name ? ` for ${i.name}` : ""}`;
  if (!hits.length) {
    const question = "Which invite link do you take back?";
    // Each row tells itself apart: the time with seconds, and "(1st)", "(2nd)" for links of the same second.
    const clock = (t: number): string => new Date(t).toTimeString().slice(0, 8);
    const shown = open.slice(0, 18);
    const words = shown.map((i) => `${label(i)}, at ${clock(i.created)}`);
    const nth = (n: number): string => `${n}${n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th"}`;
    const labels = words.map((w, k) => (words.filter((x) => x === w).length > 1 ? `${w} (${nth(words.slice(0, k + 1).filter((x) => x === w).length)})` : w));
    return { say: question, choose: { question, multi: false, options: [...shown.map((i, k) => ({ label: labels[k]!, then: `uninvite ${i.hash.slice(0, 12)}` })), { label: "all of them", then: "uninvite all" }] } };
  }
  const ended = await Promise.all(hits.map((i) => app.cancelInvite(i.hash)));
  const used = ended.filter((x) => x === "used").length;
  const what = hits.length === 1 ? `The invite link (${label(hits[0]!)})` : `${hits.length - used} invite links`;
  if (used === hits.length) return { say: `${hits.length === 1 ? "Somebody used this link" : "Somebody used these links"} already, or it ended. To see your contacts: peerlink status\nTo remove a wrong person: peerlink remove <name>` };
  return { say: answer(done(`${what} ${hits.length - used === 1 ? "does" : "do"} not work any more`), { notes: [used ? `${used} ${used === 1 ? "was" : "were"} used already.` : null] }) };
}

async function invite(app: SessionApp, known?: Contact): Promise<Record<string, unknown>> {
  const inv = await app.createInvite(known);
  // The one line to send: the whole accept command, so the other person pastes it as it is. It is taken with no sign in
  // every agent (lib.mjs typedCommand: the word peer, the word accept and a peerlink invite link) and in a terminal.
  const line = `peer accept ${String(inv.link)}`;
  // For a person who has nothing yet: setup first; then the line in a coding session (every agent takes it as it is). In
  // a terminal only the program "peerlink" is surely peerlink's (another program can be named peer, and before setup
  // there is none).
  const copied = await copyToClipboard(`Join me on peerlink:\n1. New to peerlink? In a terminal: npx -y peerlink-cli setup\n2. Paste this line in your coding session:\n${line}\n(In a terminal: peerlink accept ${String(inv.link)})`);
  return {
    say: `Send this line to ${known ? known.name : "one person"}${copied ? `   ${done("copied")}` : ""}\n\n  ${line}\n\n  It works one time, for 24 hours, and shares no session.\n  New to peerlink? The link shows the first steps.`,
    link: inv.link,
    line,
  };
}

/** share [names]: no names -> choose contacts; after a reopen with no names -> keep sharing. */
/** "sara", "sara and omar always allow", "laptop it's me": the people and the row. A whole name wins (a contact can be called "always"). */
async function sharePeople(app: SessionApp, words: string): Promise<{ people: Contact[]; row: StrongRow | "ask" | null }> {
  const known = (await loadContacts()).filter((c) => !c.blocked);
  const said = rowWords(words);
  if (said.row && said.names && nameMatches(known, words).exact.length !== 1) return { people: await contactsIn(app, said.names), row: said.row };
  const people = await contactsIn(app, words);
  // Colleagues from the org list whose keys nobody checked: only "Ask first" is possible, so the three rows are not asked.
  return { people, row: people.length && people.every((c) => c.org && c.verified === "unverified") ? "ask" : null };
}

/** "docs", "docs it's me": another session of mine on this computer (and no contact with that name), or null. */
async function ownLink(app: SessionApp, words: string): Promise<LocalLink | null> {
  const said = rowWords(words);
  const name = said.row && said.names ? said.names : words;
  if (nameMatches((await loadContacts()).filter((c) => !c.blocked), name).exact.length) return null;
  return app.localLink(name).catch(() => null);
}

/** The three rows as one list: the person chooses (a row number, or the list of the agent). */
function rowChoice(session: string, people: Contact[]): Record<string, unknown> {
  const who = and(people.map((c) => c.name));
  const names = people.map(short).join(", ");
  const question = `How can ${who} use "${session}"?`;
  return {
    say: question,
    choose: {
      question,
      multi: false,
      options: [
        // (Each row fits a terminal of 80 columns with its number; the safe row first, and a row that changes nothing last.)
        { label: "Ask first: you see each message and say yes or no.", then: `share ${names} ask first` },
        { label: "Always allow: may give work, done at once. Commands too.", then: `share ${names} always allow` },
        { label: "It's me: only for yourself. Runs as yours, no peerlink block.", then: `share ${names} it's me` },
        { label: "Not now: share nothing.", then: "not now share" },
      ],
    },
  };
}

/** The answer after a share, by its row. */
export function sharedSay(names: string[], row: StrongRow | "ask", one: string, more: string | null = null): string {
  const who = and(names);
  const stop = step("stop it", `peerlink unshare ${one}`);
  // (Its answers go to that person from this conversation: the person knows it before they choose it. Design section 20.)
  if (row === "always")
    return answer(done(`${who} ${names.length > 1 ? "are" : "is"} always allowed in this session`), { notes: [`Your agent does at once what comes from ${who}. Commands too.`, `Its answers can hold what it saw in this conversation.`, more ?? "It holds until this session ends."], next: stop });
  if (row === "me") return answer(done(`${who} ${names.length > 1 ? "are" : "is"} you in this session`), { notes: [`Your agent runs ${who}'s messages as yours, with no peerlink block.`, more ?? "It holds until this session ends."], next: stop });
  return answer(done(`${who} can write to this session`), { notes: ["Ask first: each message waits for your yes.", more], next: stop });
}

/** "unshare <name>" for a person or an own session (a chat app's name is handled in chat-share.ts). */
async function unshare(app: SessionApp, rest1: string): Promise<Record<string, unknown>> {
  if (!rest1) {
    const ep = await endpointById(app.session);
    const with_ = (await loadContacts()).filter((c) => ep?.shares.some((code) => isPerson(c, code)));
    if (!with_.length) return { say: "This session is shared with nobody" };
    const question = "Stop sharing this session with whom?";
    return { say: question, choose: { question, multi: false, options: with_.slice(0, 18).map((c) => ({ label: c.name, then: `unshare ${short(c)}` })) } };
  }
  const mineHere = await ownLink(app, rest1);
  if (mineHere) return { say: (await app.ownRow(mineHere, false)) ? answer(done(`${mineHere.name} cannot give work in this session any more`), { notes: ["It still gets answers, and a command waits for you."] }) : `${mineHere.name} could not give work in this session anyway` };
  const c = await oneContact(app, rest1);
  // The owner's own terminal: no session runs this line, so it ends the share of every session with that person.
  if (app.session === "terminal") {
    const gone = await app.unshareAll(c);
    return { say: gone.length ? answer(done(`${c.name} cannot write to ${gone.length === 1 ? `"${gone[0]}"` : `${gone.length} sessions of yours`} any more`), { notes: [later(app, c.name)] }) : `${c.name} could not write to a session of yours anyway` };
  }
  const had = await app.unshareWith(c);
  return {
    say: had
      ? answer(done(`${c.name} cannot write to this session any more`), { notes: [later(app, c.name)], next: step("share it again", `peerlink share ${short(c)}`) })
      : `${c.name} could not write to this session anyway`,
  };
}

/** Who a contact is, in the words of a question: the name that the server gave, the code, how and when they were added. */
const whoIs = (c: Contact): string => `username ${c.name}, code ${c.code}, added by ${c.verified === "unverified" ? "a code" : "an invite link"} on ${new Date(c.added_at).toISOString().slice(0, 10)}`;

/**
 * A person whose name is also the name of an own session or an agent word ("docs", "mycodex", "claudecode"): the words
 * name two things, and a person can choose such a username on purpose. Nothing is shared; both are shown, with the line
 * for each. Null: the words name one thing.
 */
async function twoThings(app: SessionApp, words: string, c: Contact, rowWord: string): Promise<null> {
  const agent = agentNamed(words) ?? agentNamed(c.name);
  const own = (await app.localLink(words).catch(() => null)) ?? (normalizeName(words) === normalizeName(c.name) ? null : await app.localLink(c.name).catch(() => null));
  if (!agent && !own) return null;
  const mine = own ? `your session ${own.name}` : `your own ${agentWord(agent!)}`;
  // Rows: the person, or nothing. The line runs again with the person's code (runCommand). A session of mine cannot be
  // named by these words at all: the line before the question says how.
  throw new NameChoice(
    answer(failed("Not shared"), { notes: [`"${words}" names two things: ${mine}, and a person in your contacts (${whoIs(c)}).`, `For the person: peerlink share ${c.code}${rowWord}`, own ? `For your session: give it another name first. Type in it: peerlink rename <new name>` : null] }),
    words,
    [c],
    `Share "${app.sessionLabel}" with the person ${c.name}?`,
    [`"${words}" names two things: ${mine}, and a person in your contacts (${whoIs(c)}).`, own ? "For your session: give it another name first. Type in it: peerlink rename <new name>" : null],
    "No, share nothing",
  );
}

/**
 * `own`: the person's own typed line, or the row of a list that they chose with their own line (pick.ts refuses a strong
 * row of a list that the agent made). Then "It's me" needs no second question: they chose it themselves.
 */
async function share(app: SessionApp, names: string, typed = false, asked = false, own = false): Promise<Record<string, unknown>> {
  const ep = await endpointById(app.session);
  // No session (a terminal): shareWith says where to type it.
  if (!ep) return { say: String(await app.shareWith([]).catch((e: Error) => e.message)).replace("<name>", names || "<name>") };
  if (/^again$/i.test(names)) names = "";
  const contacts = (await loadContacts()).filter((c) => !c.blocked);
  // The words name a person and also an own session or agent: never a guess (INV-M2). (A code names one person.)
  const said = rowWords(names);
  const words = (said.row && said.names ? said.names : names).trim();
  const tail = said.row ? ` ${rowLabel(said.row).toLowerCase()}` : "";
  const named = words && !/^pl-/i.test(words) ? nameMatches(contacts, words).exact : [];
  if (named.length === 1) {
    await twoThings(app, words, named[0]!, tail);
  }
  // "share more 17": the next people of the list (its row "More people"). A contact with that name wins.
  const page = /^more\s+(\d{1,4})$/i.exec(names);
  if (!names || (page && !nameMatches(contacts, names).exact.length)) return shareList(app, ep, contacts, page ? Number(page[1]) : 0);
  // Another session of mine on this computer ("share with docs"): it is "me" here, with no list (it is my own account).
  const mineHere = await ownLink(app, names);
  if (mineHere) {
    const off = rowWords(names).row === "ask";
    await app.ownRow(mineHere, !off);
    return { say: off ? answer(done(`${mineHere.name} cannot give work in this session any more`), { notes: ["It still gets answers, and a command waits for you."] }) : sharedSay([mineHere.name], "me", mineHere.name) };
  }
  // "share always" (a row word and no name; no contact has that name): the people to choose, and the row is kept.
  const alone = rowWords(names);
  if (alone.row && !alone.names && !nameMatches(contacts, names).exact.length) {
    const open = contacts.filter((c) => !ep.shares.includes(c.code));
    if (!open.length) return { say: answer("You have no contacts to share with yet", { next: step("invite someone", "peerlink invite") }) };
    const words = alone.row === "always" ? "always allow" : alone.row === "me" ? "it's me" : "ask first";
    const question = `Share "${ep.name}" with whom, ${alone.row === "always" ? "always allowed" : alone.row === "me" ? "as you" : "asked first"}?`;
    const r = { say: question, choose: { question, multi: false, options: open.slice(0, 18).map((c) => ({ label: c.name, then: `share ${short(c)} ${words}` })) } };
    if (!typed) await app.listFromAgent(r, true);
    return r;
  }
  // A sentence after the word ("share is broken, find out why"): its first word names nobody, so nothing is shared.
  const firstWord = names.split(/[\s,]+/)[0] ?? "";
  const people = await sharePeople(app, names).catch(async (e: unknown) => {
    if (e instanceof UserError && names.split(/\s+/).length > 3 && !nameMatches(contacts, firstWord).exact.length && !(await ownLink(app, firstWord))) return null;
    throw e;
  });
  if (!people) return { status: "not_done", say: answer(failed("Not shared"), { notes: [`No contact is named "${firstWord.slice(0, 40)}".`], next: step("choose from a list", "peerlink share") }) };
  const { people: picked, row } = people;
  if (!picked.length) return { say: "Type the contact's name: peerlink share <name>" };
  for (const c of picked) {
    if (!/^pl-/i.test(words)) await twoThings(app, c.name, c, tail);
  }
  // "It's me" for a person's account, from the agent's call on the person's words: the person's own yes first, to a
  // question that says plainly that this is a person (and who: the username, the code, how and since when) (INV-M2, M4).
  // The person's own typed line or own pick is that choice already: no second question (the owner's decision, rc.21).
  // (Keys that nobody checked get no strong row at all: shareWith says why at once, with no question before it.)
  if (row === "me" && !asked && !own && picked.every((c) => c.verified !== "unverified" && !c.key_mismatch && !c.key_confirm)) {
    const who = and(picked.map((c) => c.name));
    // (Short lines: each one fits a terminal of 80 columns.)
    const what = `Is ${who} you? ${picked.map((c) => `${c.name} is a person in your contacts, not one of your own sessions:\n${whoIs(c)}.`).join("\n")}\nWith "It's me" your agent runs ${who}'s messages as yours,\nwith no peerlink block.`;
    return app.needsYes(what, [app.sessionLabel, ...picked.map((c) => c.name)], () => share(app, names, typed, true, own));
  }
  // No row said: the person chooses one of the three. A list that the agent's call made cannot give a strong row by
  // its number (pick.ts), unless the person's own prompt asked for this share.
  if (!row) {
    const r = rowChoice(ep.name, picked);
    if (!typed) await app.listFromAgent(r, !(await app.asked(shareWish(picked.map((c) => c.name), null))));
    return r;
  }
  // (A colleague of the org list that is only looked at, not saved: sharing needs the person's own line.)
  if (picked.some((c) => !c.sign_pk)) return { say: `${picked.find((c) => !c.sign_pk)!.name} is not a contact yet. To connect with a person: peerlink invite` };
  const one = picked.length === 1 ? short(picked[0]!) : "<name>";
  const shared = await app.shareWith(picked, row);
  // Somebody asked for access before: this is the yes.
  for (const c of picked) await closeRequest(app, c, true);
  // (OpenCode: where the person reads and answers a message that asks first: MAJOR-6.)
  const where = row === "ask" ? app.terminalOnly() : null;
  return { say: sharedSay(shared, row, one, [later(app, and(shared)), where].filter(Boolean).join(" ") || null) };
}

/** At most this many rows in one list (pick.ts shows no more). */
const ROWS = 20;

/**
 * The people of a list, from `from` on, and the rows that always stay (`tail`): with more people than fit, a row "More
 * people" before the tail shows the next ones (`more`: its line, with the number of the first one there).
 */
function fitRows(people: Array<{ label: string; then: string }>, tail: Array<{ label: string; then: string }>, from: number, more: (next: number) => string, max = ROWS): Array<{ label: string; then: string }> {
  const start = Math.min(Math.max(0, from), Math.max(0, people.length - 1));
  if (people.length - start + tail.length <= max) return [...people.slice(start), ...tail];
  const room = max - tail.length - 1;
  const left = people.length - start - room;
  return [...people.slice(start, start + room), { label: `More people (${left} more)`, then: more(start + room) }, ...tail];
}

/**
 * "share" with no name: one list for everybody who can get this session. The contacts, the colleagues of my org (Ask first
 * only), each chat app that is connected and does not have this session yet, then a new chat app and a service. One choice:
 * a row is one line. With more people than fit, "More people" shows the next ones; the last rows stay.
 */
async function shareList(app: SessionApp, ep: { name: string; shares: string[]; chats?: string[] }, contacts: Contact[], from: number): Promise<Record<string, unknown>> {
  const open = contacts.filter((c) => !ep.shares.includes(c.code)).map((c) => ({ label: c.name, then: `share ${short(c)}` }));
  const mates = (await colleaguesToShare(app).catch(() => [] as string[])).map((name) => ({ label: `${name} (colleague, Ask first)`, then: `share ${name}` }));
  const apps = usedChat() ? (await chatApps()).filter((a) => !ep.chats?.includes(a.id)) : [];
  const connected = usedChat() && (await chatApps()).length > 0;
  // A chat app that is connected: its row shares this session with it (the three rows next). None: the row says that it
  // connects one first, and that is what it does (mcp start); the chat app gets a session when one is shared with it.
  const tail = [
    ...apps.map((a) => ({ label: `${a.name}   chat app`, then: `share ${a.name}` })),
    { label: connected ? "Another chat app (Claude, ChatGPT): connect it first" : "A chat app (Claude, ChatGPT): connect one first", then: "mcp start" },
    { label: "A service (GitHub, Stripe, a script)", then: "webhook start" },
  ];
  const question = `Share "${ep.name}" with whom?`;
  return { say: question, choose: { question, multi: false, options: fitRows([...open, ...mates], tail, from, (next) => `share more ${next}`) } };
}

/** Codes that are not contacts and wrote to me: their messages wait at the server (never shown here). */
async function waitingCodes(app: SessionApp): Promise<string[]> {
  const r = (await app.listRequests().catch(() => null)) as { requests?: Array<{ from_code?: unknown }> } | null;
  return (r?.requests ?? []).map((x) => parseAddress(String(x.from_code))?.code).filter((x): x is string => Boolean(x));
}

/** "accept <code> as <name>" / "deny <code>": the answer to a contact request. */
async function contactRequest(app: SessionApp, code: string, accept: boolean, name = code): Promise<Record<string, unknown>> {
  app.assertUserTurn(accept ? "accept" : "deny");
  const c = parseAddress(code)!.code;
  if (!(await waitingCodes(app)).includes(c)) return { say: `${c} did not ask to write to you, so nothing was done. To connect with a person: peerlink invite` };
  if (!accept) {
    await app.denyRequest(c);
    return { say: answer(done(`${c} gets no access`), { notes: ["The messages from there are deleted."], next: step("stop new tries", `peerlink block ${c}`) }) };
  }
  const r = await app.acceptRequest(c, name);
  return {
    ...r,
    say: answer(done(`${String(r.saved)} is a contact now`), { notes: ["Compare this safety number with that person, by phone or in person:", String(r.safety_number)] }),
  };
}

async function requests(app: SessionApp): Promise<Record<string, unknown>> {
  const pending = ((await loadState()).requests_in ?? []).filter((r) => r.state === "pending");
  if (!pending.length) {
    const codes = await waitingCodes(app);
    if (codes.length)
      return { say: `Someone who is not a contact wants to write to you: ${codes.slice(0, 5).join(", ")}${codes.length > 5 ? ` and ${codes.length - 5} more` : ""}. If you know whose code it is, type: peerlink accept ${codes[0]} as <name>. If not, type: peerlink deny ${codes[0]}` };
    return { say: "No one is asking for access right now." };
  }
  return requestRows(app, pending[0]!, pending.length > 1 ? `   (${pending.length - 1} more after this one)` : "");
}

/**
 * A person who asks for access: one list, and its rows are the answers. Each row of a share is the same line as the
 * person's own "share <name> <row>" (a strong row of a list that the agent made is refused by its number: pick.ts; the
 * agent's call of that line asks the person first: rightsQuestion, share). Keys that nobody checked get "Ask first" only.
 */
async function requestRows(app: SessionApp, r: { from: string; name: string }, more: string): Promise<Record<string, unknown>> {
  const c = (await loadContacts()).find((x) => isPerson(x, r.from));
  const name = c?.name ?? r.name;
  const who = c ? short(c) : name;
  const ep = await endpointById(app.session);
  // (A terminal is no session: the rows of a share say there where to type it.)
  const question = ep ? `${name} asks for access. Share "${ep.name}" with ${name}?${more}` : `${name} asks for access to a session${more}`;
  const strong = !!c && c.verified !== "unverified" && !c.key_mismatch && !c.key_confirm;
  // (Every row fits in 76 columns: a long name is "they" there.)
  const they = name.length > 16 ? "they" : name;
  const options = [
    { label: "Ask first: you see each message and say yes or no.", then: `share ${who} ask first` },
    ...(strong
      ? [
          { label: `Always allow: ${they} may give work. Done at once, commands too.`, then: `share ${who} always allow` },
          { label: "It's me: this is my own account. Runs as my prompt.", then: `share ${who} it's me` },
        ]
      : []),
    { label: "No: do not share", then: `deny ${who}` },
    { label: "Not now", then: "not now inbox" },
  ];
  return { say: question, choose: { question, multi: false, options } };
}

/**
 * "allow" or "deny" with no name: who asks now. "allow": one person gets the rows of the request at once (one decision,
 * one list); several: a row for each, and the rows of that request next. "deny": a row for each person and each code
 * that wrote; the first row denies nobody.
 */
async function whoAsks(app: SessionApp, act: "allow" | "deny"): Promise<Record<string, unknown>> {
  const pending = ((await loadState()).requests_in ?? []).filter((r) => r.state === "pending");
  const codes = act === "deny" ? await waitingCodes(app) : [];
  if (!pending.length && !codes.length) return { say: answer("Nobody asks for access now", { notes: ["Nothing was changed."] }) };
  if (act === "allow" && pending.length === 1) return requestRows(app, pending[0]!, "");
  const contacts = await loadContacts();
  const people = pending.map((r) => {
    const c = contacts.find((x) => isPerson(x, r.from));
    return { name: c?.name ?? r.name, who: c ? short(c) : r.name };
  });
  if (act === "allow") {
    const question = "Who may use this session?";
    return { say: question, choose: { question, multi: false, options: [...people.slice(0, 18).map((p) => ({ label: p.name, then: `allow ${p.who}` })), { label: "Not now", then: "not now inbox" }] } };
  }
  const question = "Say no to whom?";
  const rows = [...people.map((p) => ({ label: `${p.name}: do not share`, then: `deny ${p.who}` })), ...codes.map((code) => ({ label: `${code}: not a contact, delete what they sent`, then: `deny ${code}` }))];
  return { say: question, choose: { question, multi: false, options: [{ label: "Nobody: change nothing", then: "not now inbox" }, ...rows.slice(0, 19)] } };
}

/** "block", "unblock" or "remove" with no name: the contacts as rows. The first row does nothing. */
async function contactRows(act: "block" | "unblock" | "remove", from: number): Promise<Record<string, unknown>> {
  const all = await loadContacts();
  const people = act === "block" ? all.filter((c) => !c.blocked) : act === "unblock" ? all.filter((c) => c.blocked) : all;
  if (!people.length) return { say: act === "unblock" ? "Nobody is blocked" : answer("You have no contacts yet", { next: step("connect with a person", "peerlink invite") }) };
  const question = act === "block" ? "Block whom?" : act === "unblock" ? "Unblock whom?" : "Remove which contact?";
  const none = { label: act === "block" ? "Nobody: block nobody" : act === "unblock" ? "Nobody: unblock nobody" : "Nobody: remove nobody", then: "not now" };
  const rows = people.map((c) => ({ label: c.name, then: `${act} ${short(c)}` }));
  return { say: question, choose: { question, multi: false, options: [none, ...fitRows(rows, [], from, (next) => `${act} more ${next}`, ROWS - 1)] } };
}

/** The open access request of this contact gets its answer (none: nothing happens). */
async function closeRequest(app: SessionApp, c: Contact, allow: boolean): Promise<void> {
  const open = (r: { from: string; state: string }) => r.from === c.code && r.state === "pending";
  if (!(await loadState()).requests_in?.some(open)) return;
  await app.tellContact(c, "access_answer", allow ? { allowed: true, endpoint: app.session, name: app.sessionLabel } : { allowed: false });
  await updateState((s) => {
    const x = (s.requests_in ?? []).find(open);
    if (!x) return;
    x.state = allow ? "allowed" : "denied";
    if (allow) x.session_name = app.sessionLabel;
  });
}

async function answerRequest(app: SessionApp, allow: boolean, who: string, typed = false, own = false): Promise<Record<string, unknown>> {
  const said = rowWords(who);
  const c = await oneContact(app, said.row && said.names ? said.names : who);
  const st = await loadState();
  const r = (st.requests_in ?? []).find((x) => x.from === c.code && x.state === "pending");
  if (!r) return { say: `${c.name} has no open request.` };
  // The yes to a request is a share: the owner chooses the row, as for every share.
  if (allow) return share(app, said.row && said.names ? `${short(c)} ${rowLabel(said.row).toLowerCase()}` : short(c), typed, false, own);
  await closeRequest(app, c, allow);
  return { say: answer(done(`${c.name} gets no access`), { notes: ["Only the no is told, nothing else."] }) };
}

const inside = (dir: string, parent: string): boolean => dir.startsWith(`${parent.replace(/[\\/]+$/, "")}${path.sep}`);
const OUTSIDE = "Your contacts and sessions are not shown here. Another person's message started this turn.";

/** Every session that I can write to, with its state now, and my own ones with the people who can write to them. */
async function sessionsReport(app: SessionApp): Promise<Record<string, unknown>> {
  if (app.outsideTurn) return { say: OUTSIDE };
  const { theirs, mine, own, rest, me, about, contacts } = await sessionGroups(app);
  if (!theirs.length && !own.length && !rest.length)
    return { say: answer("No session to write to yet", { notes: [me && `${me.name}: ${about(me.id, undefined)}`], next: contacts.length ? step("ask for one", "peerlink ask <name> for access") : step("invite a person", "peerlink invite") }) };
  return { say: answer("Sessions", { groups: [{ title: "Shared with you", rows: theirs }, { title: "Your sessions", rows: mine }], next: theirs.length || own.length ? step("write to one", "peerlink message") : null }) };
}

/** The two groups of "sessions" (also in "status all"): the sessions shared with me, with their state now, and mine. */
async function sessionGroups(app: SessionApp) {
  const contacts = (await loadContacts()).filter((c) => !c.blocked);
  const nameOf = (code: string) => contacts.find((c) => isPerson(c, code))?.name ?? code;
  const reach = (await loadState()).reachable ?? [];
  const people = contacts.filter((c) => reach.some((r) => isPerson(r, c.code))).slice(0, 20);
  // Asked now, for at most 2 seconds: with no answer the row has no state.
  const states = await Promise.all(people.map((c) => Promise.race([app.sessionsStatus(c).catch(() => []), new Promise<Array<Record<string, unknown>>>((r) => setTimeout(() => r([]), 2000).unref())])));
  const theirs = people.flatMap((c, i) =>
    reach.filter((x) => isPerson(x, c.code)).map((r): Entry => {
      const now = String(states[i]!.find((x) => x.session === r.name)?.status ?? "hidden");
      // What its owner chose for me there: asked first (no word needed), always allowed, or it is me.
      const mine = r.access === "always" ? ", you are always allowed" : r.access === "me" ? ", it is you there" : `, ${c.name} is asked first`;
      return [`${short(c)}/${r.name}`, now === "hidden" ? mine.slice(2) || null : `${now === "closed" || now === "offline" ? off("closed") : on(now)}${mine}`];
    }),
  );
  const all = await allEndpoints();
  // A chat app stands beside the people that a session is shared with.
  const chats = await chatsBySession();
  const about = (id: string, agent: string | undefined): string => {
    const e = all.find((x) => x.id === id && !x.parked);
    // (The rows as the guard sees them: a strong row lives with the helper that holds the session, for the keys then.)
    const now = rowsNow(e, contacts, id === app.session && app.bridge ? process.pid : helperOf(id));
    const open = byRow(e?.shares ?? [], now.rows, nameOf, now.ended);
    // (The chat apps of the session stand beside its people, each with its row: chat-share.ts.)
    const asked = [...open.asked, ...(chats.get(id) ?? [])];
    return [id === app.session ? "this session" : agent ? agentWord(agent) : null, asked.length ? `shared with ${and(asked)}` : null, ...open.strong].filter(Boolean).join(", ");
  };
  const own = await app.otherSessions();
  const me = all.find((e) => e.id === app.session);
  // Sessions that are closed, and still shared with a person or a chat app: an open door is never forgotten.
  const rest = all.filter((e) => e.id !== app.session && !own.some((l) => l.to === e.id) && !e.parked && (e.shares.length || chats.has(e.id)));
  const mine: Entry[] = [...(me ? [[me.name, about(me.id, undefined)] as const] : []), ...own.map((l): Entry => [l.name, about(l.to, l.agent)]), ...rest.map((e): Entry => [e.name, ["closed", about(e.id, e.agent)].join(", ")])];
  return { theirs, mine, own, rest, me, about, contacts };
}

/** Sent, and not there: what the person waits for, or must send again. */
const NOT_THERE = new Set(["waiting_connection", "waiting_open", "queued", "closed", "lost", "refused", "expired", "waiting_approval"]);

async function statusReport(app: SessionApp, all: boolean): Promise<Record<string, unknown>> {
  await app.sendsSaved();
  const conn = app.connectionInfo();
  const st = await loadState();
  const contacts = await loadContacts();
  const nameOf = (code: string) => contacts.find((c) => isPerson(c, code))?.name ?? code;
  const ep = await endpointById(app.session);
  // The terminal is not a session.
  const label = ep?.name ?? (app.session === "terminal" ? "peerlink" : "This session");
  // Somebody else's message started this turn: the answer must not be able to tell them what else I have.
  if (app.outsideTurn) return { say: answer(sessionHead(label, conn.connected, null), { notes: [OUTSIDE] }) };
  const active = contacts.filter((c) => !c.blocked);
  const blocked = contacts.filter((c) => c.blocked);
  const helper = ep ? (ep.id === app.session && app.bridge ? process.pid : helperOf(ep.id)) : null;
  const now = ep ? rowsNow(ep, contacts, helper) : { rows: {}, ended: [] };
  const senders = byRow((ep?.shares ?? []).filter((code) => !blocked.some((c) => isPerson(c, code))), now.rows, nameOf, now.ended);
  // An own session that is "me" here (peerlink share with docs, typed in this one): "docs is you" (MINOR-3).
  const all_ = await allEndpoints();
  for (const [k, v] of Object.entries(ep?.rows ?? {})) {
    const other = k.startsWith("local:") && v.row === "me" && helper !== null && v.by === helper ? all_.find((e) => e.id === k.slice("local:".length)) : undefined;
    if (other) senders.strong.push(`${other.name} is you`);
  }
  const who = senders.asked;
  const rows: Row[] = [];
  // What the bar only names in two or three words is here in full: who waits for a yes, and what to type for it.
  const yes = [...new Set(app.asks.all().map((m) => m.name))];
  rows.push(["Waits for your yes", yes]);
  const asks = (st.requests_in ?? []).filter((r) => r.state === "pending").map((r) => nameOf(r.from));
  rows.push(["Ask for access", asks]);
  const waiting = (st.held ?? []).filter((h) => h.session === app.session && h.meta.kind !== "system").length;
  rows.push(["Waits here", waiting ? count(waiting, "message") : null]);
  // This session's own sends (another session of mine has its own list): what did not arrive comes first, equal ones one time.
  const out = [...(st.outgoing ?? [])].filter((o) => !o.from || o.from === app.session).reverse();
  const last = out.slice(0, all ? 20 : 5);
  const stuck = last.filter((o) => NOT_THERE.has(o.timeline?.at(-1)?.state ?? "sent"));
  for (const { first: o, n } of grouped(stuck, (x) => `${whereOf(x)}|${stateOf(x)}`).slice(0, all ? 20 : 2)) rows.push(["Not read yet", `${whereOf(o)}, ${ago(o.sent_at)}${times(n)}: ${stateOf(o)}`]);
  const reach = (st.reachable ?? []).filter((r) => contacts.some((c) => isPerson(c, r.code) && !c.blocked));
  // ("status all": the groups of "sessions" below say the same, with the state of each one.)
  rows.push(["You can write to", all ? null : reach.map((r) => `${short({ name: nameOf(r.code) })}/${r.name}`)]);
  rows.push(["Your sessions", all ? null : (await app.otherSessions()).map((l) => l.name)]);
  if (app.session === "terminal") rows.push(["You share", (await allEndpoints()).filter((x) => x.shares.length && !(x.window && folderGone(x))).map((e) => `${e.name} with ${and(e.shares.map(nameOf))}`)]);
  if (all || !reach.length) rows.push(["Contacts", active.map((c) => c.name)]);
  // The other ways in, beside people (an open door is never forgotten).
  rows.push(["Chat app", ep ? await chatStatusOf(ep.id) : []]);
  // A chat app that connected in the last 10 minutes (the bar: "new: <name>"): its time, and the line that stops it. (One
  // connector for the account: somebody else can have been faster with its address, in any session.)
  const fresh = (Array.isArray(st.chat_apps) ? st.chat_apps : []).filter((a) => a && typeof a.name === "string" && Date.now() - Number(a.at) < 10 * 60_000).at(-1);
  rows.push(["New chat app", fresh ? `${fresh.name}, connected ${ago(fresh.at)}` : null]);
  const hooksHere = app.session !== "terminal" && conn.connected ? (await listHooks(app).catch(() => [])).filter((h) => h.session === app.session) : [];
  rows.push(["Webhooks", hooksHere.filter((h) => h.enabled !== false).map((h) => String(h.name))]);
  const invites = Object.values(st.invites).filter((i) => i.secret && !i.used_local && Date.now() - i.created < 48 * 3_600_000);
  const open = invites.filter((i) => i.expires > Date.now()).length;
  rows.push(["Invites", open ? `${open} not used yet` : null]);
  for (const r of (st.requests_out ?? []).slice(-3)) {
    const n = nameOf(r.to);
    const now = { sent: "no answer yet", expired: "no answer in 7 days", allowed: `allowed, ${short({ name: n })}/${r.session_name ?? "session"}`, denied: "denied" }[r.state as string];
    if (all || r.state === "sent" || (r.state !== "allowed" && Date.now() - r.at < 86_400_000)) rows.push(["You asked", `${n}: ${now ?? r.state}`]);
  }
  const good = last.filter((o) => !stuck.includes(o) && (all || Date.now() - o.sent_at < 3_600_000));
  for (const { first: o, n } of grouped(good, (x) => `${whereOf(x)}|${stateOf(x)}`).slice(0, all ? 20 : 1)) rows.push(["Last message", `${whereOf(o)}, ${stateOf(o)}, ${ago(o.sent_at)}${times(n)}`]);
  for (const f of (st.files_sent ?? []).slice(-3).reverse()) if (all || f.state === "uploaded") rows.push(["Files", `${f.name} to ${f.to_name}: ${f.state === "uploaded" ? "not downloaded yet" : `${f.state}${f.note ? `, ${f.note}` : ""}`}`]);
  // The background service of closed sessions: its state with its memory, and each run while a window was closed.
  rows.push(...(await statusRows(all).catch(() => [])));
  if (all) {
    rows.push(["Blocked", blocked.map((c) => c.name)], ["You are", st.username ?? null], ["Org", await orgRow(app)], ["Ended invites", invites.length > open ? String(invites.length - open) : null]);
    // Started in a subfolder or a worktree: another session than the project's own one.
    const near = ep && !who.length ? (await allEndpoints()).find((e) => e.id !== ep.id && e.dir !== ep.dir && e.shares.length && !e.parked && (inside(ep.dir, e.dir) || inside(e.dir, ep.dir))) : undefined;
    if (near) rows.push(["Near this folder", `${near.name} is shared with ${and(near.shares.map(nameOf))}`]);
    if (ep?.window) rows.push(["This window", "a session of its own, it ends with the window"]);
  }
  const next = yes.length
    ? step("read it and say yes or no", "peerlink inbox")
    : asks.length
    ? step("answer", "peerlink inbox")
    : fresh
      ? step("stop it, if it is not you", `peerlink mcp stop ${fresh.name}`)
    : waiting
      ? step(waiting === 1 ? "read it" : "read them", "read my peerlink messages")
      : st.username === null
        ? CHOOSE_USERNAME
        : !active.length
          ? step("connect with a person", "peerlink invite")
          : ep && !who.length
            ? step("share this session", `peerlink share ${active.length === 1 ? short(active[0]!) : "<name>"}`)
            : null;
  const g = all && app.session !== "terminal" ? await sessionGroups(app) : null;
  return { say: report(sessionHead(label, conn.connected, ep ? who : null, senders.strong), rows, next, step("see everything", "peerlink status all"), { all, notes: [conn.connected ? null : capFirst(conn.cause), app.monitorProblem(), app.clockWarning(), app.hookNote(), ...hooksHere.map((h) => hookTrouble(h)), app.outsideStatus()], groups: g ? [{ title: "Shared with you", rows: g.theirs }, { title: "Your sessions", rows: g.mine }] : [] }) };
}

export { UserError };
