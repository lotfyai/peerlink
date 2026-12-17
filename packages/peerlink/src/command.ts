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
//   username [<name>|off]             my username: show, choose or change it, give it up
//   email [<address>|off], <8 digits>  the checked mail address of my username (typed only, email.ts)
//   accept|deny <code>                answer a contact request
//   block|unblock|remove <name>       stop a contact, undo it, delete a contact
//   message <name>: <text>            send to the session they shared (one: there; several: choose)
//   message <name>/<session>: <text>  send to that shared session
//   task <name>[/<session>]: <text>   send a task (the receiver's session may run it, if they turned tasks on for you)
//   tasks                             the tasks this session sent and got
//   tasks on|off <name>               may this contact send tasks here (off by default)
//   allow|disallow <name> to run: <command>   one exact command that contact's tasks may run in level "ask"
//   share [with] [name, ...]          share this session (no name: choose contacts)
//   unshare <name>                    stop sharing this session with a contact
//   rename <new name>                 rename this session
//   ask <name> [for access]           ask a contact for access to one of their sessions
//   requests | allow <name> | deny <name>   answer access requests
//   webhook <name>                    a signed URL that wakes this session
// Older short forms for the hidden /peerlink fallback: "<name>" and "<name> <message>" ask first.
import { mailCodeOf } from "@peerlink/protocol";
import { addLooksLikeName, type SessionApp } from "./session-app.ts";
import path from "node:path";
import { UserError, agentNamed, agentWord, nameMatches, noAgentSession } from "./app.ts";
import { allEndpoints, endpointById, folderGone } from "./endpoints.ts";
import { copyToClipboard } from "./clipboard.ts";
import { commandsSentence, createHook, hmacTestCommand, listHooks, revokeHook, rotateHook } from "./hooks.ts";
import { splitPaths } from "./files.ts";
import { projectDir } from "./session-name.ts";
import { typedName } from "./names.ts";
import { fromNumber, recipients } from "./pick.ts";
import { CHOOSE_USERNAME } from "./usernames.ts";
import { isPerson, loadContacts, loadState, parseAddress, updateState, type Contact, type LocalLink, type OutgoingRecord } from "./store.ts";

export const COMMAND_HELP = [
  "peerlink: type what you want in plain words (any language works). For example:",
  "  invite                      connect with a person (you get a link to send)",
  "  username sara               choose your username (people see it when you invite them)",
  "  email                       check a mail address (for your username on another computer)",
  "  accept <link>               accept an invite link",
  "  reply sara: thanks          answer the last message from Sara",
  "  level / level auto          show or change the approval level",
  "  doctor                      check peerlink in this session",
  "  message sara: <text>        send Sara a message",
  "  task sara: <text>           send Sara a task (Sara's session may run it)",
  "  tasks                       the tasks you sent and got",
  "  tasks on sara               let Sara send you tasks (tasks off sara: stop)",
  "  allow sara to run: <cmd>    one exact command Sara's tasks may run",
  "  share with sara             let Sara send to this session",
  "  unshare sara                stop that",
  "  rename this session to api  give this session a new name",
  "  block sara / unblock sara   stop all messages from Sara, or undo it",
  "  remove sara                 delete a contact",
  "  ask sara for access         ask Sara to share a session with you",
  "  allow omar / deny omar      answer a request for access",
  "  peerlink uninvite           take an invite link back that nobody used yet",
  "  peerlink sessions           all sessions that are shared with you",
  "  peerlink status             this session and your last messages",
  "  webhook deploy              a URL that wakes this session (CI, deploys, any API)",
  "  send sara the file a.png    send files (text, code, images, PDF; 10 MB each)",
  "  get a.png / read a.md       download a file you got / read it (as data)",
  "  files off ali / files on    stop or allow files from someone, or in this session",
  "To remove peerlink, run in a terminal: peerlink uninstall",
].join("\n");

/** Plain words for a message timeline state. */
export const STATE_WORDS: Record<string, string> = {
  sent: "sent",
  waiting_open: "waiting for the session to open",
  delivered: "delivered",
  queued: "waiting: that session is closed or busy",
  started: "being read",
  waiting_approval: "waiting for their OK",
  done: "read",
  replied: "replied",
  closed: "not read yet: that session is closed",
  lost: "not read yet: their computer is offline",
  refused: "refused",
  expired: "expired: not delivered",
};

function ago(t: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

const short = typedName;
const capFirst = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;

/** Where a sent message went: "Sara", or "sara/payments" for one of Sara's shared sessions. */
const whereOf = (o: OutgoingRecord): string => (o.session_name && o.session_name !== o.name ? `${short({ name: o.name })}/${o.session_name}` : o.name);

/** The newest state of a sent message, in plain words ("being read", "Sara replied", "refused: ..."). */
export function stateOf(o: OutgoingRecord): string {
  const last: { state: string; note?: string } = (o.timeline ?? [{ state: "sent" as const, at: o.sent_at }]).at(-1)!;
  if (last.state === "refused" && last.note) return last.note.startsWith("not sent") ? last.note : `refused: ${last.note}`;
  // A note on "sent": why it is not sure (no answer), or what it waits for (they have not accepted yet).
  if (last.state === "sent" && last.note) return `sent (${last.note})`;
  // A task is worked on, not only read.
  if (o.task && (last.state === "started" || last.state === "done")) return last.state === "started" ? "started" : "finished";
  return last.state === "replied" ? `${o.name} replied` : (STATE_WORDS[last.state] ?? last.state);
}

/** " Place 2 in the queue, starts in about 5 min." from the newest receipt, or "" when it said nothing about it. */
function placeOf(o: OutgoingRecord): string {
  const last = o.timeline?.at(-1);
  if (!last || (last.pos === undefined && last.eta_s === undefined)) return "";
  const wait = (s: number) => (s < 90 ? "1 min" : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`);
  const parts = [last.pos !== undefined ? `place ${last.pos} in the queue` : "", last.eta_s !== undefined ? `starts in about ${wait(last.eta_s)}` : ""].filter(Boolean);
  return ` ${capFirst(parts.join(", "))}.`;
}
/** "sara" -> "Sara": a name typed in lower case is saved with a capital letter. */
const capital = (name: string): string => (/^[a-z]+$/.test(name) ? name[0]!.toUpperCase() + name.slice(1) : name);

/** "peerlink webhook list": the name, the kind, the session and the last event, never the URL or the secret. */
async function webhookList(app: SessionApp): Promise<Record<string, unknown>> {
  const list = await listHooks(app);
  if (!list.length) return { say: "You have no webhooks. To make one, type: peerlink webhook <name>" };
  const names = new Map((await allEndpoints()).map((e) => [e.id, e.name]));
  return {
    say: [
      ...list.map((h) => {
        const last = typeof h.last_event === "number" ? `last event ${new Date(h.last_event).toLocaleString()}` : "no event yet";
        return `${String(h.name)}: ${h.enabled === false ? "turned off, " : ""}session ${names.get(String(h.session)) ?? String(h.session)}, ${last}`;
      }),
      "For a new URL, type: peerlink webhook rotate <name>. To turn one off, type: peerlink webhook off <name>",
    ].join("\n"),
  };
}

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
  if (blocked) throw new UserError(`${blocked.name} is blocked, so nothing was done. To undo that, type: peerlink unblock ${short(blocked)}`);
  if (r.similar.length === 1) throw new UserError(`No contact is named exactly "${words}". Nothing was done. Did you mean ${r.similar[0]!.contact}? Type the full name.`);
  if (r.similar.length) throw new UserError(`"${words}" could mean more than one contact (${r.similar.map((x) => x.contact).join(", ")}). Nothing was done. Type the full name.`);
  if (r.exact.length) throw new UserError(`${words} is your own session, not a contact. Nothing was done.`);
  // "sara, omar" or "sara at 10:30 we meet": no person has such a name.
  const part = words.split(/\s*[,،;]\s*|\s+(?:and|و)\s+|\s+/)[0]!;
  if (part !== words && nameMatches(list, part).exact.length === 1)
    throw new UserError(`"${words}" is not one contact, so nothing was done. Type one name: peerlink message ${short(nameMatches(list, part).exact[0]!)}: <text>${/[,،;]|\sand\s/.test(words) ? " (then the same for the next person)" : ""}`);
  throw new UserError(`${capital(words)} is not a contact yet. To connect with a person, type: peerlink invite`);
}

/** "message" with no name: everyone I can write to now. */
async function whoList(app: SessionApp, word: "message" | "task"): Promise<Record<string, unknown>> {
  const options = await recipients(app, word);
  if (!options.length)
    return { say: (await loadContacts()).some((c) => !c.blocked) ? "No contact shared a session with you yet. To ask for one, type: peerlink ask <name> for access" : "You have no contacts yet. To invite someone, type: peerlink invite" };
  const question = word === "task" ? "Who gets the task?" : "Who gets the message?";
  return { say: question, choose: { question, options } };
}

/** One contact by its exact name or code, blocked or not (block, unblock, remove). */
async function anyContact(words: string): Promise<Contact> {
  const m = nameMatches(await loadContacts(), words);
  if (m.exact.length === 1) return m.exact[0]!;
  const found = [...m.exact, ...m.close].map((c) => `${c.name} (${c.code})`);
  throw new UserError(found.length ? `"${words}" does not name exactly one contact. Nothing was done. Type the full name or the code: ${found.join(", ")}` : `No contact is named "${words}". Nothing was done. To see your contacts, type: peerlink status`);
}

/** My own session with this name. A contact with the same name too: nothing is sent (never a guess). */
async function ownSession(app: SessionApp, words: string): Promise<LocalLink | null> {
  const c = nameMatches((await loadContacts()).filter((x) => !x.blocked), words).exact[0];
  const link = await app.localLink(words);
  const own = !c || (await app.meansOwnAgent(words, c));
  if (!link) {
    const agent = own ? agentNamed(words) : null;
    if (agent) throw new UserError(noAgentSession(agent));
    return null;
  }
  // A folder with the name of a contact: the words mean the person.
  if (c && link.implicit && !agentNamed(words)) return null;
  if (link.implicit && own) return link;
  if (c) throw new UserError(`"${words}" is a contact and also one of your own sessions. Nothing was done. Give the session another name. Type in it: peerlink rename <new name>`);
  return link;
}

/** The contacts in "sara, omar and ali". A name can hold "and" or a comma itself ("Ali and Sons"): whole names first. */
async function contactsIn(app: SessionApp, names: string): Promise<Contact[]> {
  const known = (await loadContacts()).filter((c) => !c.blocked);
  const whole = (s: string) => nameMatches(known, s).exact.length === 1;
  const parts = whole(names) ? [names] : names.split(/\s*[,،]\s*/).flatMap((p) => (whole(p) ? [p] : p.split(/(?:^|\s+)(?:and|و)\s+/i)));
  const out: Contact[] = [];
  for (const p of parts.map((x) => x.trim()).filter(Boolean)) out.push(await oneContact(app, p));
  return out;
}

/** The contact did not hear about it yet (no connection): say so. */
const later = (app: SessionApp, who: string): string => (app.noticeWaits ? `\npeerlink could not tell ${who} now. It tells ${who} when the connection is back.` : "");

/**
 * One command. `typed`: the person typed these words, so a whole name means that contact, also when another
 * name is similar (Sara and Sarah). Words from the agent can hold its own spelling: then peerlink asks.
 */
export async function runCommand(app: SessionApp, input: string, typed = false): Promise<Record<string, unknown>> {
  const r = await run(app, input, typed, typed);
  // The person typed it: they see this answer, so also the question in it.
  if (typed) app.markShown(r.confirm_id);
  return r;
}

/** `agreed`: the person typed it, or said yes to the question of rightsQuestion. */
async function run(app: SessionApp, input: string, typed: boolean, agreed: boolean): Promise<Record<string, unknown>> {
  // The 8 digits from a mail ("peerlink 4821 7730"), before the rows of a list ("peerlink 2").
  if (mailCodeOf(input.replace(/^\s*peerlink\s+/i, ""))) return app.emailWords(input.replace(/^\s*peerlink\s+/i, ""), typed);
  if (typed) input = await fromNumber(app, input);
  // "reply: yes" (the newest message, no name): the colon is no part of the word.
  const args = input.trim().replace(/^reply:/i, "reply :");
  const words = args.split(/\s+/).filter(Boolean);
  if (!words.length || /^(help|-h|--help)$/i.test(words[0]!)) {
    await app.freshLabel();
    const now = app.session === "terminal" ? "" : ` (now: ${app.sessionLabel})`;
    return { say: COMMAND_HELP.replace("give this session a new name", (x) => `${x}${now}`) };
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
  else if (first === "send" && (fm = /^the\s+files?\s+(.+)\s+to\s+(\S.*?)$/i.exec(rawOne)) && !colon) [first, rest1] = ["file", `${fm[2]}: ${fm[1]}`];
  else if (first === "stop" && (fm = /^files\s+from\s+(.+)$/i.exec(rest1))) [first, rest1] = ["files", `off ${fm[1]}`];
  else if (first === "allow" && (fm = /^files\s+from\s+(.+)$/i.exec(rest1))) [first, rest1] = ["files", `on ${fm[1]}`];
  // Rule 14: actions that change who can reach the user, or what leaves this computer, run only in a
  // turn the user typed, never in a turn that a message, a file or a webhook started.
  const gated: Record<string, string> = { add: "add", invite: "add", uninvite: "uninvite", connect: "add", accept: "accept", share: "share", allow: "allow", disallow: "disallow", deny: "deny", rename: "rename", name: "rename", ask: "ask", webhook: "webhook", block: "block", unblock: "unblock", remove: "remove" };
  if (gated[first] && !(first === "name" && !rest1)) app.assertUserTurn(gated[first]!);
  if (first === "files" && /^on\b/i.test(rest1)) app.assertUserTurn("files on");
  // Tasks change what a contact's message may do here: on and off both need the user's own turn.
  if (first === "tasks" && /^(on|off)\b/i.test(rest1)) app.assertUserTurn(`tasks ${rest1.split(/\s+/)[0]!.toLowerCase()}`);
  // "send the file to sara: a.png", "send sara the file: a.png". Other words before the colon ("send sara the
  // file notes: hi") can be a message or a file: peerlink asks below.
  const before = first === "send" ? (rest1.split(":")[0] ?? "").trim() : "";
  const sendsFile = first === "file" || first === "files-send" || (first === "send" && (/^(?:the\s+)?files?\s+to\s+\S/i.test(before) || /^\S+\s+(?:the\s+)?files?$/i.test(before)));
  if (sendsFile) app.assertUserTurn("sending a file");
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
    throw new UserError(`${c ? `${c.name} is a contact, and a contact has its own username, so you cannot change it` : `This session is not called "${person[1]}"`}. Nothing was changed. To rename this session, type: peerlink rename ${person[2]}`);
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
    if (q) return app.needsYes(q.what, q.shows, () => run(app, input, typed, true));
  }
  if (first === "add" || first === "invite" || first === "connect") {
    if (!rest1) return invite(app);
    // "add logging" from the model is a coding task; "invite logging" is clear.
    if (first === "add" && words.length === 2 && !addLooksLikeName(rest1)) return { say: `"${rest1}" looks like a coding task, so peerlink made no invite. To make an invite link, type: peerlink invite` };
    // Your own agents need no invite. (A folder with this name says nothing: a person can have it too.)
    const agent = agentNamed(rest1);
    const link = await app.localLink(rest1, { gone: false });
    if (agent) {
      if (!link) return { say: noAgentSession(agent) };
      const word = agent === "claude" ? "claude" : agent;
      return { say: `${agentWord(agent)} is your own agent, so it needs no invite. To send it a message, type: peerlink message ${word}: <text>` };
    }
    if (link && !link.implicit) return { say: `${link.name} is your other session, connected already. To send it a message, type: peerlink message ${link.name}: <text>` };
    const r = (await app.findContact(rest1)) as { exact: Array<{ contact_id: string }> };
    const known = r.exact.length === 1 ? (await loadContacts()).find((c) => isPerson(c, r.exact[0]!.contact_id)) : undefined;
    // (New keys: a new link is the way to connect again.)
    if (known && !known.key_mismatch && !known.key_confirm) return { say: `${known.name} is already a contact. To send a message, type: peerlink message ${short(known)}: <text>\nTo let ${known.name} send to this session too, type in it: peerlink share with ${short(known)}` };
    const r2 = await invite(app, known);
    // (Words are not a name: the contact gets the username of the person who accepts.)
    return known ? r2 : { ...r2, say: `${String(r2.say)}\n"${rest1}" is not saved as a name: peerlink calls each person by their own username.` };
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
    if (!m) {
      // "tell sara the build is fixed": a contact and a text, with no colon between them.
      const s = words.length > 2 ? await splitName(app, words.slice(1), typed) : null;
      if (s?.contactId && s.rest) return { ask: `Send "${s.rest}" to ${s.name}?`, next: `If the user says yes, call the command tool with: message ${s.name}: <that text>` };
      return { ask: `What should I send${rest1 ? ` to ${rest1}` : ""}?`, next: "Then call the command tool with: message <name>: <text>" };
    }
    const [, who, text] = m as unknown as [string, string, string];
    const slashed = /^([^/]+)\/(.+)$/.exec(who.trim());
    const link = slashed ? null : await ownSession(app, who.trim());
    if (!link && /^(?:her|him|them|she|he|they|it|me)$/i.test(who.trim())) {
      const r = (await app.findContact(who.trim())) as { exact: unknown[] };
      if (!r.exact.length) return { ask: `Who is "${who.trim()}"? Type the person's name.`, next: "Then call the command tool with: message <name>: <text>" };
    }
    if (link) {
      if (!text.trim()) return { ask: `What should I send to ${link.name}?`, next: `Then call the command tool with: message ${link.name}: <text>` };
      return app.sendLocal(link, text.trim());
    }
    const c = await oneContact(app, slashed ? slashed[1]! : who.trim());
    if (!text.trim()) return { ask: `What should I send to ${c.name}?`, next: `Then call the command tool with: message ${short(c)}: <text>` };
    return app.sendMessage(c.code, typed ? c.code : c.name, text.trim(), slashed ? slashed[2]! : null, {});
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
    if (link) throw new UserError(`${link.name} is your own session, and tasks go to contacts. Nothing was sent. To send it a message, type: peerlink message ${link.name}: <text>`);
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
  if (first === "status" && words.length === 1) return statusReport(app);
  if (first === "sessions" && words.length === 1) return sessionsReport(app);
  if (first === "doctor" && words.length === 1) {
    const r = (await app.doctorTool()) as { agent: string; relay: string; problems: string[]; test_event: string };
    const none = r.problems.length === 1 && r.problems[0] === "none found";
    return {
      say: [`peerlink in ${r.agent}: connection ${r.relay}.`, none ? "No problems found." : `Problems:\n${r.problems.map((x) => `  ${x}`).join("\n")}`, `Test event: ${r.test_event}.`].join("\n"),
    };
  }
  if (first === "level") {
    // "level" shows the levels; "level auto", "level ask for sara" change one (a less strict one asks first).
    const lm = /^(ask|trusted|auto)(?:\s+for\s+(.+))?$/i.exec(rest1);
    if (!rest1) {
      const r = (await app.approvalLevel({})) as { level: string; contacts: Array<{ contact: string; level: string }>; hooks: Array<{ hook: string; level: string }> };
      const extra = [...r.contacts.map((c) => `${c.contact}: ${c.level}`), ...r.hooks.map((h) => `hook ${h.hook}: ${h.level}`)];
      return { say: `Approval level: ${r.level}.${extra.length ? ` Overrides: ${extra.join(", ")}.` : ""}\nTo change it, type: peerlink level ask, peerlink level trusted or peerlink level auto (add "for <name>" for one contact).` };
    }
    if (!lm) return { say: "Type: peerlink level ask, peerlink level trusted or peerlink level auto (add \"for <name>\" for one contact)." };
    const r = await app.approvalLevel({ level: lm[1]!.toLowerCase(), ...(lm[2] ? { contact: lm[2].trim() } : {}) });
    if (r.status === "needs_confirmation") return { ...r, say: `${String(r.change)}. ${String(r.means ?? "")}\n\nChange it? (yes or no)` };
    return { ...r, say: `Done: ${String(r.changed)}` };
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
  if (first === "share") return share(app, rest1);
  if (first === "unshare") {
    if (!rest1) return { say: "Type the contact's name: peerlink unshare <name>" };
    const c = await oneContact(app, rest1);
    const had = await app.unshareWith(c);
    return {
      say: had
        ? `${c.name} can no longer send to this session ("${app.sessionLabel}"). To share it again, type: peerlink share with ${short(c)}${later(app, c.name)}`
        : `${c.name} could not send to this session anyway.`,
    };
  }
  if (first === "name") {
    if (!rest1) return { say: `This session is called "${app.sessionLabel}". To change it, type: peerlink rename <new name>` };
    const n = await app.renameSession(rest1);
    return { say: `This session is now called "${n}".` };
  }
  if (first === "ask" && words.length >= 2) {
    // "ask sara about the tests" is a question for Sara, not a request for access to her session.
    if (!/\s+for\s+access$/i.test(args) && words.length > 2) {
      const n = await splitName(app, words.slice(1), typed);
      // Not one contact: the sentence that says why (with the name only, not the whole question).
      if (!n.contactId) await oneContact(app, n.name);
      if (n.contactId && n.rest) return { say: `Nothing was sent. To ask ${capital(n.name)} something, type: peerlink message ${n.name.toLowerCase()}: <text>\nTo ask for access to one of their sessions, type: peerlink ask ${n.name.toLowerCase()} for access` };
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
    return { say: `Request sent. ${c.name} sees only your name and chooses which session to share. To see the answer, type: peerlink status` };
  }
  if (first === "requests" && words.length === 1) return requests(app);
  if (first === "webhook" || first === "webhooks") {
    const [verb = "", ...more] = words.slice(1);
    const name = more.join(" ");
    if (first === "webhooks" ? !rest1 : /^list$/i.test(rest1)) return webhookList(app);
    if (/^(?:off|delete|remove|stop)$/i.test(verb) && name) {
      const r = await revokeHook(app, name);
      return { say: `The webhook ${String(r.revoked)} is off. Its URL does not work any more.${r.github ? ` ${String(r.github)}` : ""}` };
    }
    if (/^(?:rotate|new)$/i.test(verb) && name) {
      app.markExposed();
      const r = await rotateHook(app, name);
      return { say: [`New URL of the webhook ${String(r.name)}: ${String(r.url)}`, "The old URL works for 24 more hours.", ...[r.note, r.github].filter((x) => typeof x === "string")].join("\n") };
    }
    if (!rest1 || first === "webhooks" || /^(?:off|delete|remove|stop|rotate|new)$/i.test(rest1))
      return { say: "Type: peerlink webhook <name> (a new one), peerlink webhook list, peerlink webhook rotate <name> or peerlink webhook off <name>" };
    app.markExposed();
    const h = await createHook(app, { name: rest1, provider: "hmac-sha256" });
    const url = String(h.url);
    const secret = String(h.signing_secret);
    return {
      say: [
        `Webhook "${String(h.name)}" is ready. ${app.eventsWake() ? "When an event arrives, this session wakes up and tells you in one sentence what happened." : "Events do not wake this window by themselves: they show at your next prompt."}`,
        `URL: ${url}`,
        `Signing secret: ${secret}`,
        "Keep both private: anyone who has them can send events.",
        'Each request needs 2 headers: X-Timestamp (Unix time in seconds) and X-Signature (hex HMAC-SHA256 of "<timestamp>.<body>" with the secret).',
        "Test it now in a terminal (copy all 6 lines):",
        hmacTestCommand(url, secret),
        "GitHub, Stripe, GitLab, Slack and Linear sign events their own way: for them, ask in your own words, for example: give me a GitHub webhook URL.",
        commandsSentence(String(h.name)),
      ].join("\n"),
    };
  }
  if ((first === "allow" || first === "deny") && words.length >= 2) return answer(app, first === "allow", rest1);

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
    const shown = capital(name);
    if (rest) return { say: `${shown} is not a contact yet, so nothing was sent. To connect with a person, type: peerlink invite` };
    return { say: `${shown} is not a contact. To connect with a person, type: peerlink invite` };
  }
  if (!rest) return { ask: `What should I send to ${name}?`, contact_id: contactId, next: `Then call the command tool with: message ${name}: <message>` };
  // "sara the build broke" can be a sentence to the agent: ask, and send nothing yet.
  return { ask: `Send "${rest}" to ${name}?`, contact_id: contactId, next: `If the user says yes, call the command tool with: message ${name}: <that text>` };
}

/**
 * The question before the agent may do this, with exactly what opens for whom; null: it opens nothing (reading, sending
 * in the person's words, everything that closes something), or the command itself asks (level, a new username).
 */
async function rightsQuestion(app: SessionApp, first: string, rest: string, rawRest: string): Promise<{ what: string; shows: string[] } | null> {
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
    const who = (await contactsIn(app, rest).catch(() => [])).filter((c) => !ep?.shares.includes(c.code));
    const names = who.map((c) => c.name).join(", ");
    return ep && who.length ? { what: `Open ${here} for ${names}? Then ${names} can send messages to it.`, shows: [app.sessionLabel, ...who.map((c) => c.name)] } : null;
  }
  if (first === "share" && /^again$/i.test(rest) && app.accessPaused) return { what: `Keep ${here} open for the people it was shared with?`, shows: [app.sessionLabel] };
  if (first === "allow") {
    const m = /^([^:\n]+?)\s+to\s+run\s*:\s*([\s\S]*)$/i.exec(rawRest);
    const c = await known(m ? m[1]!.trim() : rest);
    if (!c) return null;
    if (m) return m[2]!.trim() ? { what: `Let tasks from ${c.name} run this exact command with no question?\n${m[2]!.trim()}`, shows: [c.name, m[2]!] } : null;
    const asked = ((await loadState()).requests_in ?? []).some((r) => r.from === c.code && r.state === "pending");
    return asked ? { what: `Open ${here} for ${c.name}, who asked for access? Then ${c.name} can send messages to it.`, shows: [app.sessionLabel, c.name] } : null;
  }
  if (first === "tasks" && /^on$/i.test(w[0] ?? "")) {
    const c = await known(w.slice(1).join(" ").replace(/^(from|for)\s+/i, ""));
    return c ? { what: `Let ${c.name} send tasks to the sessions that you share with ${c.name}? Your agent then works on them.`, shows: [c.name, "task"] } : null;
  }
  if (first === "files" && /^on$/i.test(w[0] ?? "")) {
    const name = w.slice(1).join(" ").replace(/^(from|for)\s+/i, "");
    const c = name ? await known(name) : null;
    return name && !c ? null : { what: c ? `Take files from ${c.name} again?` : `Take files in ${here} again?`, shows: [c ? c.name : app.sessionLabel, "file"] };
  }
  if (first === "unblock" && rest) {
    const c = await anyContact(rest).catch(() => null);
    return c?.blocked ? { what: `Unblock ${c.name}? Then ${c.name} can write to you again (a session opens only when you share it).`, shows: ["block", c.name] } : null;
  }
  if (first === "username" && rest) return app.usernameQuestion(rest.replace(/^(?:is|to|=)\s+/i, "").replace(/\s+yes$/i, ""));
  if ((first === "webhook" || first === "webhooks") && rest && !/^(?:list|off|delete|remove|stop|rotate|new)$/i.test(rest)) {
    if (/^(?:off|delete|remove|stop)\s/i.test(rest)) return null;
    const rotate = /^(?:rotate|new)\s+(\S.*)$/i.exec(rest);
    return webhookQuestion(app, rotate ? rotate[1]! : rest, rotate !== null);
  }
  return null;
}

/** Also for the accept_invite tool. The link itself is in the question: the person sees which one. */
export const acceptQuestion = (link: string): { what: string; shows: string[] } => {
  const l = link.trim().replace(/\s+yes$/i, "").replace(/\s+/g, "");
  return { what: `Accept this invite link? The person who made it becomes your contact. No session opens.\n${l.length > 90 ? `${l.slice(0, 40)}…${l.slice(-40)}` : l}`, shows: [l.slice(-20)] };
};

/** Also for the create_hook and rotate_hook tools. */
export const webhookQuestion = (app: SessionApp, name: string, rotate: boolean, commands: readonly string[] = [], more: { instruction?: string; session?: string } = {}): { what: string; shows: string[] } => ({
  what: rotate
    ? `Make a new URL for the webhook "${name}"? The old URL works for 24 more hours.`
    : `Make a URL for the webhook "${name}"? Every event that is sent to it wakes ${more.session ? `the session "${more.session}"` : `this session ("${app.sessionLabel}")`}.${more.instruction?.trim() ? `\nThen your agent does this: ${more.instruction.trim()}` : ""}${commands.length ? `\nIts events may run these exact commands with no question:\n${commands.map((c) => `  ${c}`).join("\n")}` : ""}`,
  shows: ["webhook", name, ...(more.instruction?.trim() ? [more.instruction] : []), ...commands],
});

/** An invite link, copied to the clipboard when possible. `known`: a contact with new keys connects again. */
/** "uninvite": the one open link is taken back; with several, a list. */
async function uninvite(app: SessionApp, which: string): Promise<Record<string, unknown>> {
  const open = await app.openInvites();
  if (!open.length) return { say: "You have no open invite link, so nothing was done." };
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
  const done = await Promise.all(hits.map((i) => app.cancelInvite(i.hash)));
  const used = done.filter((x) => x === "used").length;
  const what = hits.length === 1 ? `The invite link (${label(hits[0]!)})` : `${hits.length - used} invite links`;
  if (used === hits.length) return { say: `${hits.length === 1 ? "Somebody used this link" : "Somebody used these links"} already, or it ended. To see your contacts, type: peerlink status\nTo remove a wrong person, type: peerlink remove <name>` };
  return { say: `${what} ${hits.length - used === 1 ? "does" : "do"} not work any more.${used ? ` ${used} ${used === 1 ? "was" : "were"} used already: look at your contacts with: peerlink status` : ""}` };
}

async function invite(app: SessionApp, known?: Contact): Promise<Record<string, unknown>> {
  const inv = await app.createInvite(known);
  // The one line to send: the whole accept command, so the other person pastes it as it is.
  const line = `peerlink accept ${String(inv.link)}`;
  const copied = await copyToClipboard(`Join me on peerlink:\n1. In a terminal: npx -y peerlink-cli setup\n2. In a terminal, or in a Claude Code or Codex session: ${line}`);
  const me = typeof inv.your_username === "string" ? `The person sees your username: ${inv.your_username}. ` : "";
  return {
    say: `Send this line to ${known ? known.name : "the person"} (${copied ? "copied; " : ""}it works once, for 24 hours):\n${line}\nNew to peerlink? First run: npx -y peerlink-cli setup\n${me}${known ? `${known.name} connects with you again.` : "An accepted invite makes a contact. The contact sees none of your sessions until you share one."}`,
    link: inv.link,
    line,
  };
}

/** share [names]: no names -> choose contacts; after a reopen with no names -> keep sharing. */
async function share(app: SessionApp, names: string): Promise<Record<string, unknown>> {
  const ep = await endpointById(app.session);
  // No session (a terminal): shareWith says where to type it.
  if (!ep) return { say: `${(await app.shareWith([]).catch((e: Error) => e.message)) as string}` };
  if (/^again$/i.test(names)) names = "";
  const contacts = (await loadContacts()).filter((c) => !c.blocked);
  if (!names) {
    if (app.accessPaused) {
      await app.resumeSharing();
      const who = contacts.filter((c) => ep.shares.includes(c.code)).map((c) => c.name);
      return { say: `This session ("${ep.name}") stays shared with ${who.join(", ")}. Messages that waited come in now.` };
    }
    const open = contacts.filter((c) => !ep.shares.includes(c.code));
    if (!contacts.length) return { say: "You have no contacts yet. To invite someone, type: peerlink invite" };
    if (!open.length) return { say: `This session is already shared with all your contacts: ${contacts.map((c) => c.name).join(", ")}.` };
    return {
      say: `Share this session ("${ep.name}") with whom?`,
      choose: { question: `Share this session ("${ep.name}") with whom?`, multi: true, options: open.map((c) => ({ label: c.name, then: `share ${short(c)}` })) },
    };
  }
  const picked = await contactsIn(app, names);
  if (!picked.length) return { say: "Type the contact's name: peerlink share with <name>" };
  const shared = await app.shareWith(picked);
  // Somebody asked for access before: this is the yes.
  for (const c of picked) await closeRequest(app, c, true);
  if (app.accessPaused) await app.resumeSharing();
  return { say: `${shared.join(", ")} can now send to this session ("${ep.name}"). To stop it, type: peerlink unshare ${short(picked[0]!)}${later(app, shared.join(", "))}` };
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
  if (!(await waitingCodes(app)).includes(c)) return { say: `${c} did not ask to write to you, so nothing was done. To connect with a person, type: peerlink invite` };
  if (!accept) {
    await app.denyRequest(c);
    return { say: `Denied. ${c} and its messages are deleted. ${c} can ask again; to stop that, type: peerlink block ${c}` };
  }
  const r = await app.acceptRequest(c, name);
  return {
    ...r,
    say: `${String(r.saved)} is a contact now. Compare this safety number with that person by phone or in person: ${String(r.safety_number)}`,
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
    say: `${name} asks for access to one of your sessions${more}. Allow ${name} to send to this session?`,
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

async function answer(app: SessionApp, allow: boolean, who: string): Promise<Record<string, unknown>> {
  const c = await oneContact(app, who);
  const st = await loadState();
  const r = (st.requests_in ?? []).find((x) => x.from === c.code && x.state === "pending");
  if (!r) return { say: `${c.name} has no open request.` };
  if (allow) await app.shareWith([c]);
  await closeRequest(app, c, allow);
  return { say: allow ? `${c.name} can now send to this session ("${app.sessionLabel}").` : `Denied. ${c.name} sees only that the request was denied.` };
}

/** At most 20 names, then how many more. */
const some = (names: string[]): string => `${names.slice(0, 20).join(", ")}${names.length > 20 ? ` and ${names.length - 20} more` : ""}`;
const inside = (dir: string, parent: string): boolean => dir.startsWith(`${parent.replace(/[\\/]+$/, "")}${path.sep}`);

/** Every session that I can write to, by person, with its state now; then who can write to this one. */
async function sessionsReport(app: SessionApp): Promise<Record<string, unknown>> {
  if (app.outsideTurn) return { say: "This turn handles a message from another person, so peerlink does not show your sessions in it." };
  const contacts = (await loadContacts()).filter((c) => !c.blocked);
  const reach = (await loadState()).reachable ?? [];
  const lines: string[] = [];
  const people = contacts.filter((c) => reach.some((r) => isPerson(r, c.code))).slice(0, 20);
  // Asked now, for at most 2 seconds: with no answer the line has no state.
  const states = await Promise.all(people.map((c) => Promise.race([app.sessionsStatus(c).catch(() => []), new Promise<Array<Record<string, unknown>>>((r) => setTimeout(() => r([]), 2000).unref())])));
  if (people.length) lines.push("Shared with you:");
  people.forEach((c, i) => {
    for (const r of reach.filter((x) => isPerson(x, c.code))) {
      const now = String(states[i]!.find((x) => x.session === r.name)?.status ?? "hidden");
      lines.push(`  ${short(c)}/${r.name}${now === "hidden" ? "" : `  (${now})`}`);
    }
  });
  const own = await app.otherSessions();
  if (own.length) lines.push("Your other sessions:", ...own.slice(0, 20).map((l) => `  ${l.name}${l.agent ? `  (${agentWord(l.agent)})` : ""}`));
  if (!lines.length) lines.push(contacts.length ? "No session is shared with you yet. To ask for one, type: peerlink ask <name> for access" : "You have no contacts yet. To invite someone, type: peerlink invite");
  else lines.push("To write to one of them, type: peerlink message");
  const mine = (await allEndpoints()).filter((e) => e.shares.length);
  if (mine.length) lines.push("Your sessions that you share:", ...mine.slice(0, 20).map((e) => `  ${e.name}${e.id === app.session ? " (this one)" : ""}: ${some(e.shares.map((code) => contacts.find((c) => isPerson(c, code))?.name ?? code))}`));
  return { say: lines.join("\n") };
}

async function statusReport(app: SessionApp): Promise<Record<string, unknown>> {
  await app.sendsSaved();
  const lines: string[] = [];
  const conn = app.connectionInfo();
  const st = await loadState();
  const contacts = await loadContacts();
  const nameOf = (code: string) => contacts.find((c) => isPerson(c, code))?.name ?? code;
  const ep = await endpointById(app.session);
  // The terminal is not a session.
  const me = app.session === "terminal" ? "peerlink" : "This session";
  const active = contacts.filter((c) => !c.blocked);
  const blocked = contacts.filter((c) => c.blocked);
  if (active.length) lines.push(`Contacts: ${some(active.map((c) => c.name))}.`);
  if (blocked.length) lines.push(`Blocked: ${some(blocked.map((c) => c.name))}. To undo it, type: peerlink unblock <name>`);
  lines.unshift(
    conn.connected
      ? `${me}${ep ? ` ("${ep.name}")` : ""}: connected.${app.monitorProblem() ? ` ${app.monitorProblem()}` : ""}`
      : `${me}${ep ? ` ("${ep.name}")` : ""}: not connected. ${conn.cause}`,
  );
  if (ep?.window) lines.push("This is a further window in this folder: a session of its own, which ends when you close the window.");
  const clock = app.clockWarning();
  if (clock) lines.push(clock);
  if (ep) {
    const who = ep.shares.filter((code) => !blocked.some((c) => isPerson(c, code))).map(nameOf);
    lines.push(who.length ? `Who can send to this session: ${who.join(", ")}.${app.accessPaused ? " (waiting for you: type: peerlink share again to keep it shared)" : ""}` : "Who can send to this session: nobody yet. To share it, type: peerlink share with <name>");
    // Started in a subfolder or a worktree: another session than the project's own one.
    const near = who.length ? undefined : (await allEndpoints()).find((e) => e.id !== ep.id && e.dir !== ep.dir && e.shares.length && (inside(ep.dir, e.dir) || inside(e.dir, ep.dir)));
    if (near) lines.push(`Each folder is its own session: "${near.name}" (${near.dir}) is shared with ${some(near.shares.map(nameOf))}.`);
  }
  const reach = (st.reachable ?? []).filter((r) => contacts.some((c) => isPerson(c, r.code) && !c.blocked));
  lines.push(
    reach.length
      ? `You can send to: ${some(reach.map((r) => `${short({ name: nameOf(r.code) })}/${r.name}`))}`
      : active.length
        ? "You can send to: no sessions yet. To ask a contact, type: peerlink ask <name> for access"
        : "Contacts: none yet. To invite someone, type: peerlink invite",
  );
  // Somebody else's message started this turn: the answer must not be able to tell them what else I have.
  if (app.outsideTurn) return { say: `${lines[0]}\nThis turn handles a message from another person, so peerlink does not show your contacts and sessions in it.` };
  const links = await app.otherSessions();
  if (links.length) lines.push(`Your other sessions: ${links.slice(0, 8).map((l) => (l.agent ? `${l.name} (${agentWord(l.agent)})` : l.name)).join(", ")}. To send one a message, type: peerlink message <name>: <text>`);
  if (app.session === "terminal")
    for (const e of (await allEndpoints()).filter((x) => x.shares.length && !(x.window && folderGone(x)))) lines.push(`Your session "${e.name}" (${e.dir}) is shared with ${some(e.shares.map(nameOf))}.`);
  if (st.username === null) lines.push(`You have no username yet. ${CHOOSE_USERNAME}`);
  else if (st.username) lines.push(`You are ${st.username}.`);
  const invites = Object.values(st.invites).filter((i) => i.secret && !i.used_local && Date.now() - i.created < 48 * 3_600_000);
  const open = invites.filter((i) => i.expires > Date.now()).length;
  if (open) lines.push(`${open} invite${open === 1 ? "" : "s"} that nobody used yet. To take one back, type: peerlink uninvite`);
  const ended = invites.length - open;
  if (ended) lines.push(`${ended} invite${ended === 1 ? "" : "s"} ended, and nobody used ${ended === 1 ? "it" : "them"}. To make a new one, type: peerlink invite`);
  const waits = (st.held ?? []).filter((h) => h.session === app.session && h.meta.kind !== "system").length;
  if (waits) lines.push(`${waits} message${waits === 1 ? " waits" : "s wait"} here. To read ${waits === 1 ? "it" : "them"}, ask: read my peerlink messages`);
  const pending = (st.requests_in ?? []).filter((r) => r.state === "pending");
  if (pending.length) lines.push(`Access requests: ${pending.map((r) => nameOf(r.from)).join(", ")}. To answer, type: peerlink allow <name> or peerlink deny <name>`);
  const outReq = (st.requests_out ?? []).slice(-3);
  for (const r of outReq) {
    const n = nameOf(r.to);
    lines.push(
      r.state === "sent" ? `Your request to ${n}: sent, no answer yet.` : r.state === "expired" ? `Your request to ${n}: no answer in 7 days. To ask again, type: peerlink ask ${short({ name: n })} for access` : r.state === "allowed" ? `Your request to ${n}: allowed: ${short({ name: n })}/${r.session_name ?? "session"}` : `Your request to ${n}: denied.`,
    );
  }
  // This session's own sends (another session of mine has its own list).
  const out = [...(st.outgoing ?? [])].filter((o) => !o.from || o.from === app.session).reverse().slice(0, 5);
  if (out.length) {
    lines.push("Last messages:");
    for (const o of out) lines.push(`  ${o.task ? "Task to" : "To"} ${whereOf(o)}, ${ago(o.sent_at)}. ${capFirst(stateOf(o))}.`);
  }
  const sentFiles = (st.files_sent ?? []).slice(-3).reverse();
  if (sentFiles.length) {
    lines.push("Last files:");
    for (const f of sentFiles) lines.push(`  ${f.name} to ${f.to_name}, ${ago(f.at)}. ${f.state === "uploaded" ? "Waiting to be downloaded." : `${f.state.charAt(0).toUpperCase()}${f.state.slice(1)}${f.note ? `: ${f.note}` : ""}.`}`);
  }
  return { say: lines.join("\n") };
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
  if (!sent.length && !got.length) return { say: "No tasks in this session yet. To send one, type: peerlink task <name>: <text>" };
  // A result we sent: our reply to a task we got carries its id.
  const answered = new Set((st.outgoing ?? []).map((o) => o.result_for).filter((x): x is string => typeof x === "string"));
  const lines: string[] = [];
  if (sent.length) {
    lines.push("Tasks you sent from this session:");
    for (const o of sent) lines.push(`  To ${whereOf(o)}, ${ago(o.sent_at)}. ${capFirst(stateOf(o))}.${placeOf(o)} Result: ${o.result ? `yes, ${ago(o.result.at)}` : "not yet"}.`);
  }
  if (got.length) {
    lines.push("Tasks you got in this session:");
    for (const [id, e] of got) {
      const n = nameOf(e.from);
      const how = e.task_off ? ` It came as a message (tasks were off for ${n}).` : "";
      const open = newestFrom(e.from) === id ? `No result sent yet. To send it, type: peerlink reply ${short({ name: n })}: <text>` : "No result sent yet.";
      lines.push(`  From ${n}, ${ago(e.received_at)}.${how} ${answered.has(id) ? "Result sent." : open}`);
    }
  }
  return { say: lines.join("\n") };
}

export { UserError };
