// The peerlink command tool. The user types plain words ("add sara", "message sara: hi", or the same
// in their own language); the coding agent's peerlink skills turn them into one of the forms below,
// and this code decides what happens (not the model), so every agent behaves the same way.
//
// Contacts and session access are two layers: a contact is trust between two people; a session is
// private until its owner shares it with a contact.
//   help                              the list of commands
//   status                            this session, who can send to it, sessions shared with you, last messages
//   add <name>                        an invite link for a person (a contact: says so)
//   accept <link>                     accept an invite link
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
import { SessionApp as SessionAppClass, type SessionApp } from "./session-app.ts";
import { UserError, agentWord } from "./app.ts";
import { endpointById } from "./endpoints.ts";
import { copyToClipboard } from "./clipboard.ts";
import { createHook, hmacTestCommand } from "./hooks.ts";
import { splitPaths } from "./files.ts";
import { projectDir } from "./session-name.ts";
import { loadContacts, loadState, updateState, type Contact, type OutgoingRecord } from "./store.ts";

export const COMMAND_HELP = [
  "peerlink: type what you want in plain words (any language works). For example:",
  "  add sara                    invite Sara (you get a link to send her)",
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
  "  ask sara for access         ask Sara to share a session with you",
  "  allow omar / deny omar      answer a request for access",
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

const short = (c: { name: string }): string => (c.name.split(" ")[0] ?? c.name).toLowerCase();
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

/** Split "sara ali hello there" into the longest leading words that name exactly one contact, and the rest. */
async function splitName(app: SessionApp, words: string[]): Promise<{ name: string; contactId: string | null; rest: string; candidates: string[] }> {
  for (let k = Math.min(3, words.length); k >= 1; k--) {
    const name = words.slice(0, k).join(" ");
    const r = (await app.findContact(name)) as { exact: Array<{ contact: string; contact_id: string }>; similar: Array<{ contact: string }> };
    if (r.exact.length === 1 && r.similar.length === 0) return { name, contactId: r.exact[0]!.contact_id, rest: words.slice(k).join(" "), candidates: [] };
    if (k === 1 && (r.exact.length > 1 || r.similar.length > 0)) {
      return { name, contactId: null, rest: words.slice(1).join(" "), candidates: [...r.exact, ...r.similar].map((c) => c.contact) };
    }
  }
  return { name: words[0]!, contactId: null, rest: words.slice(1).join(" "), candidates: [] };
}

/** One contact by the words the user typed, or a sentence that says why not. */
async function oneContact(app: SessionApp, words: string): Promise<Contact> {
  const r = (await app.findContact(words)) as { exact: Array<{ contact_id: string }>; similar: Array<{ contact: string }> };
  const list = await loadContacts();
  if (r.exact.length === 1) return list.find((c) => c.code === r.exact[0]!.contact_id)!;
  if (r.exact.length > 1 || r.similar.length) throw new UserError(`"${words}" could mean more than one contact (${r.similar.map((x) => x.contact).join(", ")}). Nothing was done. Type the full name.`);
  throw new UserError(`${capital(words)} is not a contact yet. To invite ${capital(words)}, type: peerlink invite ${words}`);
}

export async function runCommand(app: SessionApp, input: string): Promise<Record<string, unknown>> {
  const args = input.trim();
  const words = args.split(/\s+/).filter(Boolean);
  if (!words.length || /^(help|-h|--help)$/i.test(words[0]!)) return { say: COMMAND_HELP };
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
  if (first === "send" && (fm = /^(\S+)\s+the\s+files?\s+(.+)$/i.exec(rawOne)) && !colon) [first, rest1] = ["file", `${fm[1]}: ${fm[2]}`];
  else if (first === "send" && (fm = /^the\s+files?\s+(.+?)\s+to\s+(\S+)$/i.exec(rawOne)) && !colon) [first, rest1] = ["file", `${fm[2]}: ${fm[1]}`];
  else if (first === "stop" && (fm = /^files\s+from\s+(.+)$/i.exec(rest1))) [first, rest1] = ["files", `off ${fm[1]}`];
  else if (first === "allow" && (fm = /^files\s+from\s+(.+)$/i.exec(rest1))) [first, rest1] = ["files", `on ${fm[1]}`];
  // Rule 14: actions that change who can reach the user, or what leaves this computer, run only in a
  // turn the user typed, never in a turn that a message, a file or a webhook started.
  const gated: Record<string, string> = { add: "add", invite: "add", connect: "add", accept: "accept", share: "share", allow: "allow", disallow: "disallow", deny: "deny", rename: "rename", name: "rename", ask: "ask", webhook: "webhook" };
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
  if (/^(yes|y|ok|send it|yes please)$/i.test(words.join(" ").replace(/[.!]+$/, ""))) return app.answerOpenQuestion(true);
  if (/^(no|n|cancel|don'?t)$/i.test(words.join(" ").replace(/[.!]+$/, ""))) return app.answerOpenQuestion(false);
  if (first === "confirm" && /^[A-Za-z0-9_-]{4,40}$/.test(rest1)) return app.confirmSend(rest1);
  // Plain-word forms: "peerlink status", "share with sara", "rename this session to api", "ask sara for access".
  // The raw rest: the text of a message or task keeps its line breaks, and a command keeps its spaces.
  if (first === "peerlink" && words.length >= 2) return runCommand(app, rawRest);
  if (first === "share" && /^with\s+/i.test(rest1)) rest1 = rest1.replace(/^with\s+/i, "");
  if (first === "rename" || first === "name") {
    first = "name";
    rest1 = rest1.replace(/^(this\s+)?session\s+(to\s+)?/i, "").replace(/^to\s+/i, "");
  }
  if (first === "ask") rest1 = rest1.replace(/\s+for\s+access$/i, "");
  if (first === "add" || first === "invite" || first === "connect") {
    if (!rest1) return { say: "Type the person's name: add <name>" };
    const link = await app.localLink(rest1);
    if (link) return { say: `${link.name} is your other session, connected already. To send it a message, type: peerlink message ${link.name}: <text>` };
    const r = (await app.findContact(rest1)) as { exact: Array<{ contact_id: string }> };
    const known = r.exact.length === 1 ? (await loadContacts()).find((c) => c.code === r.exact[0]!.contact_id) : undefined;
    if (known) return { say: `${known.name} is already a contact. To send a message, type: peerlink message ${short(known)}: <text>` };
    return invite(app, rest1);
  }
  // Files (0.2.0): "file sara: a.png, notes.md", "get a.png", "read a.md [fully]", "files", "files off [name]", "files on [name]".
  if (first === "send" && !sendsFile && /\sfiles?\b/i.test(` ${before}`) && rest1.includes(":"))
    return { ask: `Is this a message or a file? For a message, type: peerlink message <name>: <text>. For a file, type: peerlink file <name>: <path>` };
  if (sendsFile) {
    const m = /^(?:the\s+files?\s+to\s+|files?\s+to\s+)?([^:]+?)(?:\s+(?:the\s+)?files?)?\s*:\s*([\s\S]+)$/i.exec(rest1);
    if (!m) return { ask: "Which file, and to whom?", next: "Then call the command tool with: file <name>: <file path>" };
    const [, who, list] = m as unknown as [string, string, string];
    const slashed = /^([^/\s]+)\/(.+)$/.exec(who.trim());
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
    if (!m) {
      // "tell sara the build is fixed": a contact and a text, with no colon between them.
      const s = words.length > 2 ? await splitName(app, words.slice(1)) : null;
      if (s?.contactId && s.rest) return { ask: `Send "${s.rest}" to ${s.name}?`, next: `If the user says yes, call the command tool with: message ${s.name}: <that text>` };
      return { ask: `What should I send${rest1 ? ` to ${rest1}` : ""}?`, next: "Then call the command tool with: message <name>: <text>" };
    }
    const [, who, text] = m as unknown as [string, string, string];
    const slashed = /^([^/\s]+)\/(.+)$/.exec(who.trim());
    const link = slashed ? null : await app.localLink(who.trim());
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
    return app.sendMessage(c.code, c.name, text.trim(), slashed ? slashed[2]! : null, {});
  }
  if (first === "task") {
    // "task sara: run the tests", "task sara/payments: ...": like a message, with the task flag. The text
    // keeps its line breaks. Tasks go to contacts only (not to my own linked sessions).
    const m = /^([^:\n]+?)\s*:\s*([\s\S]*)$/.exec(rawRest);
    if (!m) return { ask: `What is the task${rest1 ? ` for ${rest1}` : ""}?`, next: "Then call the command tool with: task <name>: <text>" };
    const [, who, text] = m as unknown as [string, string, string];
    const slashed = /^([^/\s]+)\/(.+)$/.exec(who.trim());
    const link = slashed ? null : await app.localLink(who.trim());
    if (link) throw new UserError(`${link.name} is your own session, and tasks go to contacts. Nothing was sent. To send it a message, type: peerlink message ${link.name}: <text>`);
    const c = await oneContact(app, slashed ? slashed[1]! : who.trim());
    if (!text.trim()) return { ask: `What is the task for ${c.name}?`, next: `Then call the command tool with: task ${short(c)}: <text>` };
    return app.sendTask(c.code, c.name, text.trim(), slashed ? slashed[2]! : null, {});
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
    return app.replyByName(m[1]!, m[2]!.trim());
  }
  if (first === "status" && words.length === 1) return statusReport(app);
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
    if (!rest1) return { say: "Paste the invite link after the word accept: accept <link>" };
    return app.acceptInvite(rest1);
  }
  if (first === "share") return share(app, rest1);
  if (first === "unshare") {
    if (!rest1) return { say: "Type the contact's name: unshare <name>" };
    const c = await oneContact(app, rest1);
    const had = await app.unshareWith(c);
    return {
      say: had
        ? `${c.name} can no longer send to this session ("${app.sessionLabel}"). To share it again, type: peerlink share with ${short(c)}`
        : `${c.name} could not send to this session anyway.`,
    };
  }
  if (first === "name") {
    if (!rest1) return { say: `This session is called "${app.sessionLabel}". To change it, type: peerlink rename this session to <new name>` };
    const n = await app.renameSession(rest1);
    return { say: `This session is now called "${n}".` };
  }
  if (first === "ask" && words.length >= 2) {
    const c = await oneContact(app, rest1);
    await app.sendControl(c, "access_request");
    await updateState((s) => {
      s.requests_out ??= [];
      s.requests_out.push({ to: c.code, name: c.name, at: Date.now(), state: "sent" });
      s.requests_out = s.requests_out.slice(-50);
    });
    return { say: `Request sent. ${c.name} sees only your name and chooses which session to share. To see the answer, type: peerlink status` };
  }
  if (first === "requests" && words.length === 1) return requests();
  if (first === "webhook") {
    if (!rest1) return { say: "Give the webhook a name, for example: webhook deploy" };
    app.markExposed();
    const h = await createHook(app, { name: rest1, provider: "hmac-sha256" });
    const url = String(h.url);
    const secret = String(h.signing_secret);
    return {
      say: [
        `Webhook "${String(h.name)}" is ready. When an event arrives, this session wakes up and tells you in one sentence what happened.`,
        `URL: ${url}`,
        `Signing secret: ${secret}`,
        "Keep both private: anyone who has them can send events.",
        'Each request needs 2 headers: X-Timestamp (Unix time in seconds) and X-Signature (hex HMAC-SHA256 of "<timestamp>.<body>" with the secret).',
        "Test it now in a terminal (copy all 6 lines):",
        hmacTestCommand(url, secret),
        "GitHub and Stripe sign events their own way: for them, ask for a GitHub (or Stripe) webhook URL in your own words.",
        "When a webhook event wakes this session, the agent cannot run shell commands.",
      ].join("\n"),
    };
  }
  if ((first === "allow" || first === "deny") && words.length >= 2) return answer(app, first === "allow", rest1);

  // "sara/payments hello": one of Sara's shared sessions.
  const slash = /^([^/\s]+)\/(.+)$/.exec(words[0]!);
  if (slash) {
    const c = await oneContact(app, slash[1]!);
    const text = words.slice(1).join(" ");
    if (!text) return { ask: `What should I send to ${c.name} · ${slash[2]}?`, next: `Then call the command tool with: ${words[0]} <message>` };
    return app.sendMessage(c.code, c.name, text, slash[2]!, {});
  }

  const { name, contactId, rest, candidates } = await splitName(app, words);
  if (candidates.length) {
    return {
      say: `"${name}" could mean more than one contact: ${candidates.join(", ")}. Nothing was sent. Type the full name, for example: message ${candidates[0]!.replace(/ \(.*$/, "").toLowerCase()}: ${rest || "<text>"}`,
    };
  }
  if (!contactId) {
    const link = await app.localLink(name);
    if (link) {
      if (!rest) return { ask: `What should I send to ${link.name}?`, next: `Then call the command tool with: message ${link.name}: <text>` };
      return app.sendLocal(link, rest);
    }
    // Never an invite from a single unknown word: an invite needs the words "add", "invite" or "connect".
    const shown = capital(name);
    if (rest) return { say: `${shown} is not a contact yet, so nothing was sent. To invite ${shown}, type: peerlink invite ${name}` };
    return { say: `${shown} is not a contact. To invite ${shown}, type: peerlink invite ${name}` };
  }
  if (!rest) return { ask: `What should I send to ${name}?`, contact_id: contactId, next: `Then call the command tool with: message ${name}: <message>` };
  // "sara the build broke" can be a sentence to the agent: ask, and send nothing yet.
  return { ask: `Send "${rest}" to ${name}?`, contact_id: contactId, next: `If the user says yes, call the command tool with: message ${name}: <that text>` };
}

/** add <name>: an invite link, copied to the clipboard when possible. */
async function invite(app: SessionApp, name: string): Promise<Record<string, unknown>> {
  const shown = capital(name);
  const inv = await app.createInvite(shown);
  // The one line to send: the whole accept command, so the other person pastes it as it is.
  const acceptLine = `peerlink accept ${String(inv.link)}`;
  const copied = await copyToClipboard(`Join me on peerlink:\n1. In a terminal: npx -y peerlink-cli setup\n2. In a terminal, or in a Claude Code or Codex session: ${acceptLine}`);
  return {
    say: copied
      ? `Invite for ${shown} (works once, for 24 hours), copied with the first step. Send ${shown} this line:\n${acceptLine}\nOr accept it in another session of yours.`
      : `Invite for ${shown} (works once, for 24 hours). Send ${shown} this line:\n${acceptLine}\n${shown} types it in a terminal or in a Claude Code or Codex session (new to peerlink: first npx -y peerlink-cli setup). Or accept it in another session of yours.`,
    link: inv.link,
    ...(inv.note ? { note: inv.note } : {}),
  };
}

/** share [names]: no names -> choose contacts; after a reopen with no names -> keep sharing. */
async function share(app: SessionApp, names: string): Promise<Record<string, unknown>> {
  const ep = await endpointById(app.session);
  if (!ep) throw new UserError("This session cannot be shared: start your coding agent with peerlink first.");
  const contacts = (await loadContacts()).filter((c) => !c.blocked);
  if (!names) {
    if (app.accessPaused) {
      await app.resumeSharing();
      const who = contacts.filter((c) => ep.shares.includes(c.code)).map((c) => c.name);
      return { say: `This session ("${ep.name}") stays shared with ${who.join(", ")}. Messages that waited come in now.` };
    }
    const open = contacts.filter((c) => !ep.shares.includes(c.code));
    if (!contacts.length) return { say: "You have no contacts yet. To invite someone, type: peerlink invite <name>" };
    if (!open.length) return { say: `This session is already shared with all your contacts: ${contacts.map((c) => c.name).join(", ")}.` };
    return {
      say: `Share this session ("${ep.name}") with whom?`,
      choose: { question: `Share this session ("${ep.name}") with whom?`, multi: true, options: open.map((c) => ({ label: c.name, then: `share ${short(c)}` })) },
    };
  }
  const picked: Contact[] = [];
  for (const part of names.split(/\s*,\s*|\s+and\s+/i).filter(Boolean)) picked.push(await oneContact(app, part));
  const shared = await app.shareWith(picked);
  if (app.accessPaused) await app.resumeSharing();
  return { say: `${shared.join(", ")} can now send to this session ("${ep.name}"). To stop it, type: peerlink unshare ${short(picked[0]!)}` };
}

async function requests(): Promise<Record<string, unknown>> {
  const pending = ((await loadState()).requests_in ?? []).filter((r) => r.state === "pending");
  if (!pending.length) return { say: "No one is asking for access right now." };
  const contacts = await loadContacts();
  const r = pending[0]!;
  const c = contacts.find((x) => x.code === r.from);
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

async function answer(app: SessionApp, allow: boolean, who: string): Promise<Record<string, unknown>> {
  const c = await oneContact(app, who);
  const st = await loadState();
  const r = (st.requests_in ?? []).find((x) => x.from === c.code && x.state === "pending");
  if (!r) return { say: `${c.name} has no open request.` };
  if (allow) {
    await app.shareWith([c]);
    await app.sendControl(c, "access_answer", { allowed: true, endpoint: app.session, name: app.sessionLabel });
  } else await app.sendControl(c, "access_answer", { allowed: false });
  await updateState((s) => {
    const x = (s.requests_in ?? []).find((y) => y.id === r.id);
    if (x) {
      x.state = allow ? "allowed" : "denied";
      if (allow) x.session_name = app.sessionLabel;
    }
  });
  return { say: allow ? `${c.name} can now send to this session ("${app.sessionLabel}").` : `Denied. ${c.name} sees only that the request was denied.` };
}

async function statusReport(app: SessionApp): Promise<Record<string, unknown>> {
  const lines: string[] = [];
  const conn = app.connectionInfo();
  const st = await loadState();
  const contacts = await loadContacts();
  const nameOf = (code: string) => contacts.find((c) => c.code === code)?.name ?? code;
  const ep = await endpointById(app.session);
  // The terminal is not a session.
  const me = app.session === "terminal" ? "peerlink" : "This session";
  if (contacts.length) lines.push(`Contacts: ${contacts.filter((c) => !c.blocked).map((c) => c.name).join(", ")}.`);
  lines.unshift(
    conn.connected
      ? `${me}${ep ? ` ("${ep.name}")` : ""}: connected.${app.monitorStopped ? ` ${SessionAppClass.MONITOR_STOPPED}` : ""}`
      : `${me}${ep ? ` ("${ep.name}")` : ""}: not connected. ${conn.cause}`,
  );
  const clock = app.clockWarning();
  if (clock) lines.push(clock);
  if (ep) {
    const who = ep.shares.map(nameOf);
    lines.push(who.length ? `Who can send to this session: ${who.join(", ")}.${app.accessPaused ? " (waiting for you: type: peerlink share again to keep it shared)" : ""}` : "Who can send to this session: nobody yet. To share it, type: peerlink share with <name>");
  }
  const reach = st.reachable ?? [];
  lines.push(
    reach.length
      ? `You can send to: ${reach.map((r) => `${short({ name: nameOf(r.code) })}/${r.name}`).join(", ")}`
      : contacts.length
        ? "You can send to: no sessions yet. To ask a contact, type: peerlink ask <name> for access"
        : "Contacts: none yet. To invite someone, type: peerlink invite <name>",
  );
  const links = await app.localLinks();
  if (links.length) lines.push(`Your other sessions: ${links.map((l) => (l.agent ? `${l.name} (${agentWord(l.agent)})` : l.name)).join(", ")}. To send one a message, type: peerlink message <name>: <text>`);
  const pending = (st.requests_in ?? []).filter((r) => r.state === "pending");
  if (pending.length) lines.push(`Access requests: ${pending.map((r) => nameOf(r.from)).join(", ")}. To answer, type: peerlink allow <name> or peerlink deny <name>`);
  const outReq = (st.requests_out ?? []).slice(-3);
  for (const r of outReq) {
    const n = nameOf(r.to);
    lines.push(
      r.state === "sent" ? `Your request to ${n}: sent, no answer yet.` : r.state === "allowed" ? `Your request to ${n}: allowed: ${short({ name: n })}/${r.session_name ?? "session"}` : `Your request to ${n}: denied.`,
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
  const st = await loadState();
  const contacts = await loadContacts();
  const nameOf = (code: string) => contacts.find((c) => c.code === code)?.name ?? code;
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
