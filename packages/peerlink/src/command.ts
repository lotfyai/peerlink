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
//   accept|deny <code>                answer a contact request
//   block|unblock|remove <name>       stop a contact, undo it, delete a contact
//   message <name>: <text>            send to the session they shared (one: there; several: choose)
//   message <name>/<session>: <text>  send to that shared session
//   task <name>[/<session>]: <text>   send a task (the receiver's session may run it, if they turned tasks on for you)
//   tasks                             the tasks this session sent and got
//   tasks on|off <name>               may this contact send tasks here (off by default)
//   allow|disallow <name> to run: <command>   one exact command that contact's tasks may run
//   share [with] [name, ...]          share this session (no name: choose contacts)
//   unshare <name>                    stop sharing this session with a contact
//   rename <new name>                 rename this session
//   ask <name> [for access]           ask a contact for access to one of their sessions
//   requests | allow <name> | deny <name>   answer access requests
//   mcp [start|stop]             this session's own MCP address for a chat app (mcp.ts)
//   webhook [start|stop|<name>]       signed URLs that wake this session (webhook-command.ts)
// Older short forms for the hidden /peerlink fallback: "<name>" and "<name> <message>" ask first.
import { mailCodeOf } from "@peerlink/protocol";
import { addLooksLikeName, type SessionApp } from "./session-app.ts";
import path from "node:path";
import { UserError, agentNamed, agentWord, inClosingLine, nameMatches, noAgentSession } from "./app.ts";
import { allEndpoints, endpointById, folderGone, helperOf } from "./endpoints.ts";
import { copyToClipboard } from "./clipboard.ts";
import { listHooks } from "./hooks.ts";
import { mcpCommand } from "./mcp.ts";
import { openMcps } from "./mcp-store.ts";
import { webhookCommand, webhookName, webhookOpens } from "./webhook-command.ts";
import { splitPaths } from "./files.ts";
import { projectDir } from "./session-name.ts";
import { normalizeName, typedName } from "./names.ts";
import { fromNumber, recipients } from "./pick.ts";
import { helpText } from "./help.ts";
import type { Wish } from "./wish.ts";
import { rowLabel, rowWords, rowsNow, type StrongRow } from "./access.ts";
import { ago, and, answer, byRow, count, done, failed, grouped, off, on, report, sessionHead, step, times, waits, type Entry, type Row } from "./say.ts";
import { CHOOSE_USERNAME } from "./usernames.ts";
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
  if (last.state === "refused" && last.note) return last.note.startsWith("not sent") || / said no$| before a yes$/.test(last.note) ? last.note : `refused: ${last.note}`;
  // A note on "sent": why it is not sure (no answer), or what it waits for (they have not accepted yet).
  if (last.state === "sent" && last.note) return `sent (${last.note})`;
  // The owner there is asked first: "waits for sara's yes", "sara said yes".
  if ((last.state === "queued" || last.state === "started") && last.note) return last.note;
  // A task is worked on, not only read.
  if (o.task && (last.state === "started" || last.state === "done")) return last.state === "started" ? "started" : "finished";
  return last.state === "replied" ? `${o.name} replied` : (STATE_WORDS[last.state] ?? last.state);
}

/** ", place 2 in the queue, starts in about 5 min" from the newest receipt, or "" when it said nothing about it. */
function placeOf(o: OutgoingRecord): string {
  const last = o.timeline?.at(-1);
  if (!last || (last.pos === undefined && last.eta_s === undefined)) return "";
  const wait = (s: number) => (s < 90 ? "1 min" : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`);
  const parts = [last.pos !== undefined ? `place ${last.pos} in the queue` : "", last.eta_s !== undefined ? `starts in about ${wait(last.eta_s)}` : ""].filter(Boolean);
  return parts.length ? `, ${parts.join(", ")}` : "";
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

/** One contact by the words the user typed, or a sentence that says why not. */
async function oneContact(app: SessionApp, words: string): Promise<Contact> {
  const r = (await app.findContact(words)) as { exact: Array<{ contact: string; contact_id: string }>; similar: Array<{ contact: string }> };
  const list = await loadContacts();
  // Only people here: a session of mine with the same name is not a contact.
  const exact = r.exact.filter((x) => !x.contact_id.startsWith("local:"));
  if (exact.length === 1) return list.find((c) => isPerson(c, exact[0]!.contact_id))!;
  if (exact.length > 1) throw new UserError(`"${words}" could mean more than one contact (${exact.map((x) => x.contact).join(", ")}). Nothing was done. Type the full name.`);
  const blocked = nameMatches(list.filter((c) => c.blocked), words).exact[0];
  if (blocked) throw new UserError(`${blocked.name} is blocked, so nothing was done. To undo that: peerlink unblock ${short(blocked)}`);
  if (r.similar.length === 1) throw new UserError(`No contact is named exactly "${words}". Nothing was done. Did you mean ${r.similar[0]!.contact}? Type the full name.`);
  if (r.similar.length) throw new UserError(`"${words}" could mean more than one contact (${r.similar.map((x) => x.contact).join(", ")}). Nothing was done. Type the full name.`);
  if (r.exact.length) throw new UserError(`${words} is your own session, not a contact. Nothing was done.`);
  // "sara, omar" or "sara at 10:30 we meet": no person has such a name.
  const part = words.split(/\s*[,،;]\s*|\s+(?:and|و)\s+|\s+/)[0]!;
  if (part !== words && nameMatches(list, part).exact.length === 1)
    throw new UserError(`"${words}" is not one contact, so nothing was done. Type one name: peerlink message ${short(nameMatches(list, part).exact[0]!)}: <text>${/[,،;]|\sand\s/.test(words) ? " (then the same for the next person)" : ""}`);
  throw new UserError(`${words} is not a contact yet. To connect with a person: peerlink invite`);
}

/** "message" with no name: everyone I can write to now. */
async function whoList(app: SessionApp, word: "message" | "task"): Promise<Record<string, unknown>> {
  const options = await recipients(app, word);
  if (!options.length)
    return { say: (await loadContacts()).some((c) => !c.blocked) ? "No contact shared a session with you yet. To ask for one: peerlink ask <name> for access" : "You have no contacts yet. To invite someone: peerlink invite" };
  const question = word === "task" ? "Who gets the task?" : "Who gets the message?";
  return { say: question, choose: { question, options } };
}

/** One contact by its exact name or code, blocked or not (block, unblock, remove). */
async function anyContact(words: string): Promise<Contact> {
  const m = nameMatches(await loadContacts(), words);
  if (m.exact.length === 1) return m.exact[0]!;
  const found = [...m.exact, ...m.close].map((c) => `${c.name} (${c.code})`);
  throw new UserError(found.length ? `"${words}" does not name exactly one contact. Nothing was done. Type the full name or the code: ${found.join(", ")}` : `No contact is named "${words}". Nothing was done. To see your contacts: peerlink status`);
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
  if (c) throw new UserError(`"${words}" is a contact (${c.code}) and also one of your own sessions. Nothing was done. To write to the person: peerlink message ${c.code}: <text>. Or give the session another name. Type in it: peerlink rename <new name>`);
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
      if (all.length > 1 && e instanceof UserError) throw new UserError(`${e.message}\nThe other names in this line were not changed either.`);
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
  // The line that takes access away, exactly as the person typed it a moment ago, passed on by an agent that has no
  // hook for typed lines: it is the person's own line also in a turn that another person's text started.
  const r = !typed && app.isTypedClosing(input) ? await inClosingLine(() => run(app, input, typed, typed)) : await run(app, input, typed, typed);
  // The person typed it: they see this answer, so also the question in it.
  if (typed) app.markShown(r.confirm_id);
  return r;
}

/** `agreed`: the person typed it, or said yes to the question of rightsQuestion. */
async function run(app: SessionApp, input: string, typed: boolean, agreed: boolean, named = false): Promise<Record<string, unknown>> {
  // The 8 digits from a mail ("peerlink 4821 7730"), before the rows of a list ("peerlink 2").
  if (mailCodeOf(input.replace(/^\s*peerlink\s+/i, ""))) return app.emailWords(input.replace(/^\s*peerlink\s+/i, ""), typed);
  // The person's own line: the hook handed it over, or the agent passed on exactly what the person typed.
  const ownLine = typed || app.typedCommand(input);
  if (ownLine) input = await fromNumber(app, input);
  // "reply: yes" (the newest message, no name): the colon is no part of the word.
  const args = input.trim().replace(/^reply:/i, "reply :");
  const words = args.split(/\s+/).filter(Boolean);
  if (!words.length || /^(help|-h|--help)$/i.test(words[0]!)) {
    await app.freshLabel();
    return { say: helpText(app.session === "terminal" ? null : app.sessionLabel, process.env.PEERLINK_AGENT === "codex") };
  }
  let first = words[0]!.toLowerCase();
  let rest1 = words.slice(1).join(" ");
  // The text of a message or reply keeps its line breaks and spaces (code, lists, pasted logs).
  const rawRest = args.slice(words[0]!.length).trim();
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
  if (first === "send" && !rawOne) return { say: "Send which file, and to whom?\n\n  To send one: peerlink send <name> the file <path>" };
  else if (first === "send" && (fm = /^the\s+files?\s+(.+)\s+to\s+(\S.*?)$/i.exec(rawOne)) && !colon) [first, rest1] = ["file", `${fm[2]}: ${fm[1]}`];
  else if (first === "stop" && (fm = /^files\s+from\s+(.+)$/i.exec(rest1))) [first, rest1] = ["files", `off ${fm[1]}`];
  else if (first === "allow" && (fm = /^files\s+from\s+(.+)$/i.exec(rest1))) [first, rest1] = ["files", `on ${fm[1]}`];
  // Rule 14: actions that change who can reach the user, or what leaves this computer, run only in a
  // turn the user typed, never in a turn that a message, a file or a webhook started.
  const gated: Record<string, string> = { add: "add", invite: "add", uninvite: "uninvite", connect: "add", accept: "accept", share: "share", unshare: "unshare", allow: "allow", disallow: "disallow", deny: "deny", rename: "rename", name: "rename", ask: "ask", block: "block", unblock: "unblock", remove: "remove" };
  // (A line that takes access away, typed by the person while such a turn runs, works at once: app.ts typedClosing.)
  if (gated[first] && !(first === "name" && !rest1) && !app.isTypedClosing(args)) app.assertUserTurn(gated[first]!);
  if ((first === "webhook" || first === "webhooks") && rest1 && !/^list$/i.test(rest1)) app.assertUserTurn("webhook");
  if (first === "files" && /^on\b/i.test(rest1)) app.assertUserTurn("files on");
  // Tasks change what a contact's message may do here: on and off both need the user's own turn.
  if (first === "tasks" && /^(on|off)\b/i.test(rest1)) app.assertUserTurn(`tasks ${rest1.split(/\s+/)[0]!.toLowerCase()}`);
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
        notes: [`Two things wait for your answer: a message from ${m.name}, and a question of peerlink.`, `For the message: peerlink yes ${ref}   or   peerlink no ${ref}`, "Then type yes or no for the question."],
      }),
    };
  }
  if (askRow || bare || first === "inbox") {
    // (OpenCode: the line that the person typed reached the agent, so it can only be the person's own terminal: MAJOR-6.)
    const there = app.terminalOnly();
    if (!byPerson) return { status: "not_done", say: answer(failed(first === "inbox" ? "Not shown" : "Not answered"), { notes: ["Only the user reads and answers a message that waits for their yes.", "peerlink shows it to the user, never to the agent.", there], next: there ? step("do it, the user types in their own terminal (not in OpenCode)", first === "inbox" ? "peerlink inbox" : `peerlink ${(askRow ?? bare)?.[1]?.toLowerCase() ?? "yes"}`) : step("do it, the user types", first === "inbox" ? "peerlink inbox" : "peerlink yes") }) };
    app.assertUserTurn(first === "inbox" ? "reading a message that waits" : "yes or no to a message");
    if (first === "inbox") return { say: (await app.askScreen(true)) ?? "No message waits for your yes" };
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
  // Plain-word forms: "peerlink status", "share with sara", "rename this session to api", "ask sara for access".
  // The raw rest: the text of a message or task keeps its line breaks, and a command keeps its spaces.
  // "peerlink add logging": the word peerlink makes it clear that this is an invite.
  if (first === "peerlink" && words.length >= 2) return run(app, rawRest.replace(/^add(?=\s+\S)/i, "invite"), typed, agreed);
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
  // The agent called this. What opens something, or changes who may do what, waits for the person: a web page or a
  // README can steer an agent in the person's own turn too.
  if (!agreed && !app.typedCommand(args)) {
    const q = await rightsQuestion(app, first, rest1, rawRest);
    if (q) return app.whenAsked(q, () => run(app, input, typed, true));
  }
  if (first === "add" || first === "invite" || first === "connect") {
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
    // (New keys: a new link is the way to connect again.)
    if (known && !known.key_mismatch && !known.key_confirm) return { say: `${known.name} is already a contact. To send a message: peerlink message ${short(known)}: <text>\nTo let ${known.name} send to this session too, type in it: peerlink share with ${short(known)}` };
    const r2 = await invite(app, known);
    // (Words are not a name: the contact gets the username of the person who accepts.)
    return known ? r2 : { ...r2, say: `${String(r2.say)}\n  "${rest1}" is not saved: each person has their own username.` };
  }
  // Files (0.2.0): "file sara: a.png, notes.md", "get a.png", "read a.md [fully]", "files", "files off [name]", "files on [name]".
  if (first === "send" && !sendsFile && /\sfiles?\b/i.test(` ${before}`) && rest1.includes(":"))
    return { ask: `Is this a message or a file? For a message, type: peerlink message <name>: <text>. For a file, type: peerlink file <name>: <path>` };
  if (sendsFile) {
    const m = /^(?:the\s+files?\s+to\s+|files?\s+to\s+)?([^:]+?)(?:\s+(?:the\s+)?files?)?\s*:\s*([\s\S]+)$/i.exec(rest1);
    if (!m) return { ask: "Which file, and to whom?", next: "Then call the command tool with: file <name>: <file path>" };
    const [, who, list] = m as unknown as [string, string, string];
    const slashed = /^([^/]+)\/(.+)$/.exec(who.trim());
    const c = await oneContact(app, slashed ? slashed[1]! : who.trim());
    const [pathsPart, ...textParts] = list.split(/\s+--\s+/);
    const paths = splitPaths(pathsPart!, projectDir());
    return app.sendFiles(c, slashed ? slashed[2]! : null, paths, textParts.join(" -- ").trim());
  }
  if (first === "get") {
    if (!rest1) return { say: "Type the file's name: get <file name>" };
    return app.getFile(rest1.replace(/^the\s+file\s+/i, ""));
  }
  if (first === "save") {
    const m = /^(?:the\s+file\s+)?(.+)\s+as\s+(.+)$/i.exec(rawOne) ?? /^(?:the\s+file\s+)?(.+?)\s+(?:to|in|into)\s+(.+)$/i.exec(rawOne);
    if (!m) return { say: "Type the file's name and the new place: save <file name> as <path>" };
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
    // "message sara: hello", "message sara/payments: hello". The colon ends the name.
    const m = /^([^:\n]+?)\s*:\s*([\s\S]*)$/.exec(rawRest);
    if (!m && !rest1 && first !== "send") return whoList(app, "message");
    // A typed text with no name: it goes to the one this conversation wrote to last (`named`: that name is in the line now).
    const last = typed && !named && first !== "send" ? await app.lastTarget() : null;
    const toLast = (): Promise<Record<string, unknown>> => run(app, `message ${last}: ${rawRest}`, typed, agreed, true);
    const nobody = async (w: string): Promise<boolean> => {
      const r = (await app.findContact(w)) as { exact: unknown[]; similar: unknown[] };
      return !r.exact.length && !r.similar.length && agentNamed(w) === null;
    };
    if (!m) {
      // "tell sara the build is fixed": a contact and a text, with no colon between them.
      const s = words.length > 2 ? await splitName(app, words.slice(1), typed) : null;
      if (s?.contactId && s.rest) return { ask: `Send "${s.rest}" to ${s.name}?`, next: `If the user says yes, call the command tool with: message ${s.name}: <that text>` };
      if (last && !s?.candidates.length && (await nobody(rest1))) return toLast();
      // Typed, a text with no name, and this conversation wrote to nobody yet: the list of who can get it.
      if (typed && first !== "send" && !s?.candidates.length && (await nobody(rest1))) return whoList(app, "message");
      return { ask: `What should I send${rest1 ? ` to ${rest1}` : ""}?`, next: "Then call the command tool with: message <name>: <text>" };
    }
    const [, who, text] = m as unknown as [string, string, string];
    const slashed = /^([^/]+)\/(.+)$/.exec(who.trim());
    // "message serve it at http://localhost:8080": the colon is in the text, and no name is that long.
    if (last && !slashed && who.trim().split(/\s+/).length >= 3 && (await nobody(who.trim()))) return toLast();
    const link = slashed ? null : await ownSession(app, who.trim());
    if (!link && /^(?:her|him|them|she|he|they|it|me)$/i.test(who.trim())) {
      const r = (await app.findContact(who.trim())) as { exact: unknown[] };
      if (!r.exact.length) return { ask: `Who is "${who.trim()}"? Type the person's name.`, next: "Then call the command tool with: message <name>: <text>" };
    }
    // The person typed this name (or chose its row), and something went out: the next text with no name goes there too.
    const kept = async (r: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (typed && !named && SENT.test(String(r.status ?? ""))) await app.rememberTarget(who.trim());
      return r;
    };
    if (link) {
      if (!text.trim()) return { ask: `What should I send to ${link.name}?`, next: `Then call the command tool with: message ${link.name}: <text>` };
      return kept(await app.sendLocal(link, text.trim()));
    }
    const c = await oneContact(app, slashed ? slashed[1]! : who.trim());
    if (!text.trim()) return { ask: `What should I send to ${c.name}?`, next: `Then call the command tool with: message ${short(c)}: <text>` };
    return kept(await app.sendMessage(c.code, typed ? c.code : c.name, text.trim(), slashed ? slashed[2]! : null, {}));
  }
  if (first === "task") {
    // "task sara: run the tests", "task sara/payments: ...": like a message, with the task flag. The text
    // keeps its line breaks. Tasks go to contacts only (not to my own linked sessions).
    const m = /^([^:\n]+?)\s*:\s*([\s\S]*)$/.exec(rawRest);
    if (!m && !rest1) return whoList(app, "task");
    if (!m) return { ask: `What is the task${rest1 ? ` for ${rest1}` : ""}?`, next: "Then call the command tool with: task <name>: <text>" };
    const [, who, text] = m as unknown as [string, string, string];
    const slashed = /^([^/]+)\/(.+)$/.exec(who.trim());
    const link = slashed ? null : await ownSession(app, who.trim());
    if (link) throw new UserError(`${link.name} is your own session, and tasks go to contacts. Nothing was sent. To send it a message: peerlink message ${link.name}: <text>`);
    const c = await oneContact(app, slashed ? slashed[1]! : who.trim());
    if (!text.trim()) return { ask: `What is the task for ${c.name}?`, next: `Then call the command tool with: task ${short(c)}: <text>` };
    return app.sendTask(c.code, typed ? c.code : c.name, text.trim(), slashed ? slashed[2]! : null, {});
  }
  if (first === "tasks") {
    // "tasks": the list (read-only). "tasks on sara" / "tasks off sara": may Sara send tasks here.
    const w = rest1.split(/\s+/).filter(Boolean);
    if (!w.length) return tasksReport(app);
    if (w[0]!.toLowerCase() === "on" || w[0]!.toLowerCase() === "off") {
      const on = w[0]!.toLowerCase() === "on";
      const who = w.slice(1).join(" ").replace(/^(from|for)\s+/i, "");
      if (!who) return { say: `Type the contact's name: tasks ${on ? "on" : "off"} <name>` };
      return app.setTasks(await oneContact(app, who), on);
    }
    return { say: "Type: peerlink tasks, peerlink tasks on <name> or peerlink tasks off <name>" };
  }
  if (first === "allow" || first === "disallow") {
    // "allow sara to run: npm test": one exact command (spaces kept as typed) that Sara's tasks may run.
    // A command with a line break is taken here too, and refused by the check (one line only).
    const m = /^([^:\n]+?)\s+to\s+run\s*:\s*([\s\S]*)$/i.exec(rawRest);
    if (m) {
      if (!m[2]!.trim()) return { say: `Type the exact command: ${first} ${m[1]!.trim()} to run: <command>` };
      return app.allowTaskCommand(await oneContact(app, m[1]!.trim()), m[2]!, first === "allow");
    }
    if (first === "disallow") return { say: "Type: disallow <name> to run: <command>" };
  }

  if (first === "reply") {
    // "reply sara: thanks" (the newest message from Sara), "reply: thanks" (the newest message).
    const m = /^([^:\n]*?)\s*:\s*([\s\S]*)$/.exec(rawRest);
    if (!m || !m[2]!.trim()) return { ask: `What should I reply${m?.[1] ? ` to ${m[1]}` : ""}?`, next: "Then call the command tool with: reply <name>: <text>" };
    return app.replyByName(m[1]!, m[2]!.trim(), typed);
  }
  if (first === "status" && (words.length === 1 || /^all$/i.test(rest1))) return statusReport(app, words.length > 1);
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
  if (first === "accept") {
    if (!rest1) return { say: "Paste the invite link after the word accept: peerlink accept <link>" };
    const as = /^([\s\S]+?)\s+as\s+(\S.{0,39})$/i.exec(rest1);
    const what = (as?.[1] ?? rest1).trim();
    if (parseAddress(what)) return as ? contactRequest(app, what, true, as[2]) : { say: `Type the person's name too: peerlink accept ${what} as <name>` };
    // "yes" behind the link: the person knows that other server (only a typed line counts, never the model's).
    return app.acceptInvite(what.replace(/\s+yes$/i, ""), typed && /\s+yes$/i.test(what));
  }
  if (first === "uninvite") return uninvite(app, rest1);
  if (first === "email") return app.emailWords(rawRest, typed);
  if (first === "username") return app.usernameCommand(rest1.replace(/^(?:is|to|=)\s+/i, "").replace(/\s+yes$/i, ""), typed && /\s+yes$/i.test(rest1));
  if (first === "deny" && parseAddress(rest1)) return contactRequest(app, rest1, false);
  if (first === "block" || first === "unblock" || first === "remove") {
    if (!rest1) return { say: `Type the contact's name: peerlink ${first} <name>` };
    const who = rest1.replace(/^(?:the\s+)?contact\s+/i, "");
    const addr = parseAddress(who);
    // A code that is not a contact can be blocked too (its contact requests stop).
    if (first === "block" && addr && !(await loadContacts()).some((c) => isPerson(c, addr.code))) return app.block(addr.code);
    const c = await anyContact(who);
    return first === "block" ? app.block(c.code) : first === "unblock" ? app.unblock(c) : app.removeContact(c);
  }
  // "share with mcp", "share with webhook": the same list has a chat app and a service (a contact with that name wins).
  if (first === "share" && /^(?:mcp|chat|a chat app|chat app)$/i.test(rest1) && !(await isContact(app, rest1))) return run(app, "mcp start", typed, agreed);
  if (first === "share" && /^(?:webhooks?|a service|service)$/i.test(rest1) && !(await isContact(app, rest1))) return run(app, "webhook start", typed, agreed);
  if (first === "share") return share(app, rest1, typed);
  if (first === "unshare") {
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
        ? answer(done(`${c.name} cannot write to this session any more`), { notes: [later(app, c.name)], next: step("share it again", `peerlink share with ${short(c)}`) })
        : `${c.name} could not write to this session anyway`,
    };
  }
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
  if (first === "requests" && words.length === 1) return requests(app);
  // The person looked at the files that messages from outside changed here: the webhooks' commands may run again. Only
  // their own typed line (never the agent's call, never in a turn that a message started).
  if ((first === "webhook" || first === "webhooks") && /^resume$/i.test(rest1)) {
    if (!byPerson) return { status: "not_done", say: answer(failed("Not done"), { notes: ["Only the user lets the webhooks' commands run again, after they looked at the changed files."], next: step("do it, the user types", "peerlink webhook resume") }) };
    app.assertUserTurn("webhook resume");
    return { say: app.resumeOutside() };
  }
  if (first === "webhook" || first === "webhooks") return webhookCommand(app, rest1, first === "webhooks" && !rest1);
  if (first === "mcp") return mcpCommand(app, rest1, typed || app.typedCommand(args));
  if ((first === "allow" || first === "deny") && words.length >= 2) return answerRequest(app, first === "allow", rest1, typed);

  // Commands that exist only in a terminal, and known words with extra words: never read as a person's name.
  if (TERMINAL_WORDS.has(first) && !(await isContact(app, first))) return { say: `"${first}" works only in a terminal. Run there: peerlink ${first}` };
  if ((first === "status" || first === "doctor" || first === "requests") && !(await isContact(app, first)))
    return { say: first === "status" ? "Type: peerlink status (it shows this session, your contacts and the last messages)" : `Type: peerlink ${first}` };

  // "sara/payments hello": one of Sara's shared sessions.
  const slash = /^([^/\s]+)\/(.+)$/.exec(words[0]!);
  if (slash) {
    const c = await oneContact(app, slash[1]!);
    const text = words.slice(1).join(" ");
    if (!text) return { ask: `What should I send to ${c.name} · ${slash[2]}?`, next: `Then call the command tool with: ${words[0]} <message>` };
    return app.sendMessage(c.code, typed ? c.code : c.name, text, slash[2]!, {});
  }

  const { name, contactId, rest, candidates } = await splitName(app, words, typed);
  if (candidates.length) {
    return {
      say: `"${name}" could mean more than one contact: ${candidates.join(", ")}. Nothing was sent. Type the full name, for example: message ${candidates[0]!.replace(/ \(.*$/, "").toLowerCase()}: ${rest || "<text>"}`,
    };
  }
  if (!contactId) {
    const link = await ownSession(app, name);
    if (link) {
      if (!rest) return { ask: `What should I send to ${link.name}?`, next: `Then call the command tool with: message ${link.name}: <text>` };
      return app.sendLocal(link, rest);
    }
    // Never an invite from a single unknown word: an invite needs the words "add", "invite" or "connect".
    if (rest) return { say: `${name} is not a contact yet, so nothing was sent. To connect with a person: peerlink invite` };
    return { say: `${name} is not a contact. To connect with a person: peerlink invite` };
  }
  if (!rest) return { ask: `What should I send to ${name}?`, contact_id: contactId, next: `Then call the command tool with: message ${name}: <message>` };
  // "sara the build broke" can be a sentence to the agent: ask, and send nothing yet.
  return { ask: `Send "${rest}" to ${name}?`, contact_id: contactId, next: `If the user says yes, call the command tool with: message ${name}: <that text>` };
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
    if (own) return rowWords(rest).row === "ask" ? null : { what: `Let your session ${own.name} give work in ${here}? Your agent then takes what comes from ${own.name} as your own prompt, with no peerlink block.`, shows: [app.sessionLabel, own.name], wish: { act: "open", who: [own.name] } };
    const asked = await sharePeople(app, rest).catch(() => null);
    // No row: the answer is the list of the three rows, which changes nothing.
    if (!ep || !asked?.row || !asked.people.length) return null;
    const names = asked.people.map((c) => c.name);
    const who = and(names);
    if (asked.row === "ask") {
      // (Somebody who has a strong row goes back to "Ask first": that takes something away, so it needs no question.)
      const fresh = asked.people.filter((c) => !ep.shares.includes(c.code)).map((c) => c.name);
      return fresh.length ? { what: `Share ${here} with ${and(fresh)}? Each message waits for your yes.`, shows: [app.sessionLabel, ...fresh], wish: { act: "open", who: fresh, row: "ask" } } : null;
    }
    // ("It's me" for a person: share() asks itself, with who that person is, in every case.)
    if (asked.row === "me") return null;
    const what = `Always allow ${who} in ${here}? Your agent then does at once what comes from ${who}. Commands too.`;
    return { what, shows: [app.sessionLabel, ...names], wish: { act: "open", who: names, row: asked.row } };
  }
  if (first === "allow") {
    const m = /^([^:\n]+?)\s+to\s+run\s*:\s*([\s\S]*)$/i.exec(rawRest);
    if (!m && rowWords(rest).row) return rightsQuestion(app, "share", rest, rawRest);
    const c = await known(m ? m[1]!.trim() : rest);
    if (!c) return null;
    if (m) return m[2]!.trim() ? { what: `Let tasks from ${c.name} run this exact command with no question?\n${m[2]!.trim()}`, shows: [c.name, m[2]!], wish: { act: "run", who: [c.name, m[2]!.trim()] } } : null;
    // The yes to a request for access is a share (answerRequest): with a row it asks as a share does; with none it only
    // lists the three rows.
    return null;
  }
  if (first === "tasks" && /^on$/i.test(w[0] ?? "")) {
    const c = await known(w.slice(1).join(" ").replace(/^(from|for)\s+/i, ""));
    return c ? { what: `Let ${c.name} send tasks to the sessions that you share with ${c.name}? Your agent then works on them.`, shows: [c.name, "task"], wish: { act: "tasks", who: [c.name] } } : null;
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
    return { say: question, choose: { question, options: [...open.slice(0, 18).map((i) => ({ label: label(i), then: `uninvite ${i.hash.slice(0, 12)}` })), { label: "all of them", then: "uninvite all" }] } };
  }
  const ended = await Promise.all(hits.map((i) => app.cancelInvite(i.hash)));
  const used = ended.filter((x) => x === "used").length;
  const what = hits.length === 1 ? `The invite link (${label(hits[0]!)})` : `${hits.length - used} invite links`;
  if (used === hits.length) return { say: `${hits.length === 1 ? "Somebody used this link" : "Somebody used these links"} already, or it ended. To see your contacts: peerlink status\nTo remove a wrong person: peerlink remove <name>` };
  return { say: answer(done(`${what} ${hits.length - used === 1 ? "does" : "do"} not work any more`), { notes: [used ? `${used} ${used === 1 ? "was" : "were"} used already.` : null] }) };
}

async function invite(app: SessionApp, known?: Contact): Promise<Record<string, unknown>> {
  const inv = await app.createInvite(known);
  // The one line to send: the whole accept command, so the other person pastes it as it is.
  const line = `peerlink accept ${String(inv.link)}`;
  const copied = await copyToClipboard(`Join me on peerlink:\n1. In a terminal: npx -y peerlink-cli setup\n2. In a terminal, or in a Claude Code or Codex session: ${line}`);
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
  return { people: await contactsIn(app, words), row: null };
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
        { label: "Ask first: another person. You see each message and say yes or no.", then: `share ${names} ask first` },
        { label: "Always allow: another person may give work. Done at once, commands too.", then: `share ${names} always allow` },
        { label: "It's me: your agent treats the message as yours and runs it with no peerlink block. Choose it only for yourself.", then: `share ${names} it's me` },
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
  if (row === "me") return answer(done(`${who} ${names.length > 1 ? "are" : "is"} you in this session`), { notes: [`Your agent takes what comes from ${who} as your own prompt, with no peerlink block.`, more ?? "It holds until this session ends."], next: stop });
  return answer(done(`${who} can write to this session`), { notes: ["Ask first: each message waits for your yes.", more], next: stop });
}

/** Who a contact is, in the words of a question: the name that the server gave, the code, how and when they were added. */
const whoIs = (c: Contact): string => `username ${c.name}, code ${c.code}, added by ${c.verified === "unverified" ? "a code" : "an invite link"} on ${new Date(c.added_at).toISOString().slice(0, 10)}`;

/**
 * A person whose name is also the name of an own session or an agent word ("docs", "mycodex", "claudecode"): the words
 * name two things, and a person can choose such a username on purpose. Nothing is shared; both are shown, with the line
 * for each. Null: the words name one thing.
 */
async function twoThings(app: SessionApp, words: string, c: Contact, rowWord: string): Promise<Record<string, unknown> | null> {
  const agent = agentNamed(words) ?? agentNamed(c.name);
  const own = (await app.localLink(words).catch(() => null)) ?? (normalizeName(words) === normalizeName(c.name) ? null : await app.localLink(c.name).catch(() => null));
  if (!agent && !own) return null;
  const mine = own ? `your session ${own.name}` : `your own ${agentWord(agent!)}`;
  return {
    status: "not_done",
    say: answer(failed("Not shared"), {
      notes: [`"${words}" names two things: ${mine}, and a person in your contacts (${whoIs(c)}).`, `For the person: peerlink share with ${c.code}${rowWord}`, own ? `For your session: give it another name first. Type in it: peerlink rename <new name>` : null],
    }),
  };
}

async function share(app: SessionApp, names: string, typed = false, asked = false): Promise<Record<string, unknown>> {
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
    const both = await twoThings(app, words, named[0]!, tail);
    if (both) return both;
  }
  if (!names) {
    const open = contacts.filter((c) => !ep.shares.includes(c.code));
    // One list for everybody who can get this session: the contacts, then a chat app and a service.
    const others = [
      { label: "A chat app (Claude, ChatGPT)", then: "mcp start" },
      { label: "A service (GitHub, Stripe, a script)", then: "webhook start" },
    ];
    return {
      say: `Share "${ep.name}" with whom?`,
      choose: { question: `Share "${ep.name}" with whom?`, multi: true, options: [...open.map((c) => ({ label: c.name, then: `share ${short(c)}` })), ...others] },
    };
  }
  // Another session of mine on this computer ("share with docs"): it is "me" here, with no list (it is my own account).
  const mineHere = await ownLink(app, names);
  if (mineHere) {
    const off = rowWords(names).row === "ask";
    await app.ownRow(mineHere, !off);
    return { say: off ? answer(done(`${mineHere.name} cannot give work in this session any more`), { notes: ["It still gets answers, and a command waits for you."] }) : sharedSay([mineHere.name], "me", mineHere.name) };
  }
  const { people: picked, row } = await sharePeople(app, names);
  if (!picked.length) return { say: "Type the contact's name: peerlink share with <name>" };
  for (const c of picked) {
    const both = /^pl-/i.test(words) ? null : await twoThings(app, c.name, c, tail);
    if (both) return both;
  }
  // "It's me" for a person's account: the person's own choice, after a question that says plainly that this is a person
  // (and who: the username, the code, how and since when), also for a line that they typed (INV-M2). Never with no question.
  if (row === "me" && !asked) {
    const who = and(picked.map((c) => c.name));
    const what = `Is ${who} you? ${picked.map((c) => `${c.name} is a person in your contacts (${whoIs(c)}), not one of your own sessions.`).join(" ")} With "It's me" your agent takes what comes from ${who} as your own prompt, with no peerlink block.`;
    return app.needsYes(what, [app.sessionLabel, ...picked.map((c) => c.name)], () => share(app, names, typed, true));
  }
  // No row said: the person chooses one of the three. A list that the agent's call made cannot give a strong row by
  // its number (pick.ts), unless the person's own prompt asked for this share.
  if (!row) {
    const r = rowChoice(ep.name, picked);
    if (!typed) await app.listFromAgent(r, !(await app.asked({ act: "open", who: picked.map((c) => c.name) })));
    return r;
  }
  const one = picked.length === 1 ? short(picked[0]!) : "<name>";
  const shared = await app.shareWith(picked, row);
  // Somebody asked for access before: this is the yes.
  for (const c of picked) await closeRequest(app, c, true);
  // (OpenCode: where the person reads and answers a message that asks first: MAJOR-6.)
  const where = row === "ask" ? app.terminalOnly() : null;
  return { say: sharedSay(shared, row, one, [later(app, and(shared)), where].filter(Boolean).join(" ") || null) };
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
  const contacts = await loadContacts();
  const r = pending[0]!;
  const c = contacts.find((x) => isPerson(x, r.from));
  const name = c?.name ?? r.name;
  const more = pending.length > 1 ? ` (${pending.length - 1} more after this one)` : "";
  return {
    say: `Share this session with ${name}, who asks for access?${more}`,
    choose: {
      question: `Allow ${name} to send to this session?`,
      multi: false,
      options: [
        { label: "Allow", then: `allow ${c ? short(c) : name}` },
        { label: "Deny", then: `deny ${c ? short(c) : name}` },
      ],
    },
  };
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

async function answerRequest(app: SessionApp, allow: boolean, who: string, typed = false): Promise<Record<string, unknown>> {
  const said = rowWords(who);
  const c = await oneContact(app, said.row && said.names ? said.names : who);
  const st = await loadState();
  const r = (st.requests_in ?? []).find((x) => x.from === c.code && x.state === "pending");
  if (!r) return { say: `${c.name} has no open request.` };
  // The yes to a request is a share: the owner chooses the row, as for every share.
  if (allow) return share(app, said.row && said.names ? `${short(c)} ${rowLabel(said.row).toLowerCase()}` : short(c), typed);
  await closeRequest(app, c, allow);
  return { say: answer(done(`${c.name} gets no access`), { notes: ["Only the no is told, nothing else."] }) };
}

const inside = (dir: string, parent: string): boolean => dir.startsWith(`${parent.replace(/[\\/]+$/, "")}${path.sep}`);
const OUTSIDE = "Your contacts and sessions are not shown here. Another person's message started this turn.";

/** Every session that I can write to, with its state now, and my own ones with the people who can write to them. */
async function sessionsReport(app: SessionApp): Promise<Record<string, unknown>> {
  if (app.outsideTurn) return { say: OUTSIDE };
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
  const doors = await openMcps();
  const about = (id: string, agent: string | undefined): string => {
    const e = all.find((x) => x.id === id && !x.parked);
    // (The rows as the guard sees them: a strong row lives with the helper that holds the session, for the keys then.)
    const now = rowsNow(e, contacts, id === app.session && app.bridge ? process.pid : helperOf(id));
    const open = byRow(e?.shares ?? [], now.rows, nameOf, now.ended);
    const apps = doors.find((d) => d.session === id);
    return [id === app.session ? "this session" : agent ? agentWord(agent) : null, open.asked.length ? `shared with ${and(open.asked)}` : null, ...open.strong, apps ? `open for ${apps.apps.length ? `${and(apps.apps)} chat` : "a chat app"}` : null].filter(Boolean).join(", ");
  };
  const own = await app.otherSessions();
  const me = all.find((e) => e.id === app.session);
  // Sessions that are closed, and still shared or open for a chat app: an open door is never forgotten.
  const rest = all.filter((e) => e.id !== app.session && !own.some((l) => l.to === e.id) && ((e.shares.length && !e.parked) || doors.some((d) => d.session === e.id)));
  const mine: Entry[] = [...(me ? [[me.name, about(me.id, undefined)] as const] : []), ...own.map((l): Entry => [l.name, about(l.to, l.agent)]), ...rest.map((e): Entry => [e.name, ["closed", about(e.id, e.agent)].join(", ")])];
  if (!theirs.length && !own.length && !rest.length)
    return { say: answer("No session to write to yet", { notes: [me && `${me.name}: ${about(me.id, undefined)}`], next: contacts.length ? step("ask for one", "peerlink ask <name> for access") : step("invite a person", "peerlink invite") }) };
  return { say: answer("Sessions", { groups: [{ title: "Shared with you", rows: theirs }, { title: "Your sessions", rows: mine }], next: theirs.length || own.length ? step("write to one", "peerlink message") : null }) };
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
  const asks = (st.requests_in ?? []).filter((r) => r.state === "pending").map((r) => nameOf(r.from));
  rows.push(["Ask for access", asks]);
  const waiting = (st.held ?? []).filter((h) => h.session === app.session && h.meta.kind !== "system").length;
  rows.push(["Waits here", waiting ? count(waiting, "message") : null]);
  // This session's own sends (another session of mine has its own list): what did not arrive comes first, equal ones one time.
  const out = [...(st.outgoing ?? [])].filter((o) => !o.from || o.from === app.session).reverse();
  const last = out.slice(0, all ? 20 : 5);
  const stuck = last.filter((o) => NOT_THERE.has(o.timeline?.at(-1)?.state ?? "sent"));
  for (const { first: o, n } of grouped(stuck, (x) => `${whereOf(x)}|${stateOf(x)}`).slice(0, all ? 20 : 2)) rows.push(["Not read yet", `${o.task ? "task to " : ""}${whereOf(o)}, ${ago(o.sent_at)}${times(n)}: ${stateOf(o)}`]);
  const reach = (st.reachable ?? []).filter((r) => contacts.some((c) => isPerson(c, r.code) && !c.blocked));
  rows.push(["You can write to", reach.map((r) => `${short({ name: nameOf(r.code) })}/${r.name}`)]);
  rows.push(["Your sessions", (await app.otherSessions()).map((l) => l.name)]);
  if (app.session === "terminal") rows.push(["You share", (await allEndpoints()).filter((x) => x.shares.length && !(x.window && folderGone(x))).map((e) => `${e.name} with ${and(e.shares.map(nameOf))}`)]);
  if (all || !reach.length) rows.push(["Contacts", active.map((c) => c.name)]);
  // The other ways in, beside people (an open door is never forgotten).
  const door = ep ? (await openMcps()).find((d) => d.session === ep.id) : undefined;
  rows.push(["Chat app", door ? (door.apps.length ? door.apps : "open, no app connected yet") : null]);
  rows.push(["Webhooks", app.session !== "terminal" && conn.connected ? (await listHooks(app).catch(() => [])).filter((h) => h.session === app.session && h.enabled !== false).map((h) => String(h.name)) : []]);
  const invites = Object.values(st.invites).filter((i) => i.secret && !i.used_local && Date.now() - i.created < 48 * 3_600_000);
  const open = invites.filter((i) => i.expires > Date.now()).length;
  rows.push(["Invites", open ? `${open} not used yet` : null]);
  for (const r of (st.requests_out ?? []).slice(-3)) {
    const n = nameOf(r.to);
    const now = { sent: "no answer yet", expired: "no answer in 7 days", allowed: `allowed, ${short({ name: n })}/${r.session_name ?? "session"}`, denied: "denied" }[r.state as string];
    if (all || r.state === "sent" || (r.state !== "allowed" && Date.now() - r.at < 86_400_000)) rows.push(["You asked", `${n}: ${now ?? r.state}`]);
  }
  const good = last.filter((o) => !stuck.includes(o) && (all || Date.now() - o.sent_at < 3_600_000));
  for (const { first: o, n } of grouped(good, (x) => `${whereOf(x)}|${stateOf(x)}`).slice(0, all ? 20 : 1)) rows.push(["Last message", `${o.task ? "task to " : ""}${whereOf(o)}, ${ago(o.sent_at)}${times(n)}: ${stateOf(o)}`]);
  for (const f of (st.files_sent ?? []).slice(-3).reverse()) if (all || f.state === "uploaded") rows.push(["Files", `${f.name} to ${f.to_name}: ${f.state === "uploaded" ? "not downloaded yet" : `${f.state}${f.note ? `, ${f.note}` : ""}`}`]);
  if (all) {
    rows.push(["Blocked", blocked.map((c) => c.name)], ["You are", st.username ?? null], ["Ended invites", invites.length > open ? String(invites.length - open) : null]);
    // Started in a subfolder or a worktree: another session than the project's own one.
    const near = ep && !who.length ? (await allEndpoints()).find((e) => e.id !== ep.id && e.dir !== ep.dir && e.shares.length && !e.parked && (inside(ep.dir, e.dir) || inside(e.dir, ep.dir))) : undefined;
    if (near) rows.push(["Near this folder", `${near.name} is shared with ${and(near.shares.map(nameOf))}`]);
    if (ep?.window) rows.push(["This window", "a session of its own, it ends with the window"]);
  }
  const next = asks.length
    ? step("answer", "peerlink requests")
    : waiting
      ? step(waiting === 1 ? "read it" : "read them", "read my peerlink messages")
      : st.username === null
        ? CHOOSE_USERNAME
        : !active.length
          ? step("connect with a person", "peerlink invite")
          : ep && !who.length
            ? step("share this session", `peerlink share with ${active.length === 1 ? short(active[0]!) : "<name>"}`)
            : null;
  return { say: report(sessionHead(label, conn.connected, ep ? who : null, senders.strong), rows, next, step("see everything", "peerlink status all"), { all, notes: [conn.connected ? null : capFirst(conn.cause), app.monitorProblem(), app.clockWarning(), app.outsideStatus()] }) };
}

/**
 * "tasks": the tasks this session sent (to whom, state, age, result yes or no) and the tasks it got
 * (from whom, state). Read-only: it reads only this computer's state file.
 */
async function tasksReport(app: SessionApp): Promise<Record<string, unknown>> {
  await app.sendsSaved();
  const st = await loadState();
  const contacts = await loadContacts();
  const nameOf = (code: string) => contacts.find((c) => isPerson(c, code))?.name ?? code;
  const sent = (st.outgoing ?? []).filter((o) => o.task && (!o.from || o.from === app.session)).reverse().slice(0, 10);
  const inbox = Object.entries(st.sessions[app.session]?.inbox ?? {}).sort((a, b) => b[1].received_at - a[1].received_at);
  const got = inbox.filter(([, e]) => e.task).slice(0, 10);
  // "reply <name>: <text>" answers that person's newest message: a hint only when that is the task.
  const newestFrom = (code: string) => inbox.find(([, e]) => e.from === code)?.[0];
  if (!sent.length && !got.length) return { say: answer("No tasks in this session yet", { next: step("send one", "peerlink task <name>: <text>") }) };
  // A result we sent: our reply to a task we got carries its id.
  const answered = new Set((st.outgoing ?? []).map((o) => o.result_for).filter((x): x is string => typeof x === "string"));
  const first = got.find(([id]) => !answered.has(id));
  return {
    say: answer("Tasks", {
      groups: [
        { title: "You sent", rows: sent.map((o) => [whereOf(o), `${o.result ? on(`result ${ago(o.result.at)}`) : `${off(stateOf(o))}${placeOf(o)}`}, sent ${ago(o.sent_at)}`]) },
        { title: "Sent to this session", rows: got.map(([id, e]) => [nameOf(e.from), `${answered.has(id) ? on("result sent") : off("no result sent yet")}, ${ago(e.received_at)}${e.task_off ? ", came as a message" : ""}`]) },
      ],
      next: first && newestFrom(first[1].from) === first[0] ? step("send the result", `peerlink reply ${short({ name: nameOf(first[1].from) })}: <text>`) : null,
    }),
  };
}

export { UserError };
