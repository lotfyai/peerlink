// `/peerlink ...`: the short command. The coding agent passes the user's arguments here unchanged, and
// this code decides what happens (not the model), so every agent behaves the same way.
//
// Contacts and session access are two layers: a contact is trust between two people; a session is
// private until its owner shares it with a contact (/peerlink share).
//   /peerlink                      the list of commands
//   /peerlink status               this session, who can reach it, sessions shared with you, last messages
//   /peerlink accept <link>        accept an invite link
//   /peerlink <name>               not a contact: an invite link; a contact: ask what to send
//   /peerlink <name> <message>     send to the session they shared (one: there; several: choose)
//   /peerlink <name>/<session> <message>   send to that shared session
//   /peerlink share [name, ...]    share this session (no name: choose contacts)
//   /peerlink unshare <name>       stop sharing this session with a contact
//   /peerlink name <new name>      rename this session
//   /peerlink ask <name>           ask a contact for access to one of their sessions
//   /peerlink requests             answer access requests (allow / deny)
import type { SessionApp } from "./session-app.ts";
import { UserError } from "./app.ts";
import { endpointById } from "./endpoints.ts";
import { copyToClipboard } from "./clipboard.ts";
import { createHook, hmacTestCommand } from "./hooks.ts";
import { loadContacts, loadState, updateState, type Contact } from "./store.ts";

export const COMMAND_HELP = [
  "peerlink commands:",
  "  /peerlink <name>                 invite a person, or message a contact",
  "  /peerlink <name> <message>       send a message to the session they shared with you",
  "  /peerlink <name>/<session> <message>   send to one of their shared sessions",
  "  /peerlink status                 this session, who can reach it, your last messages",
  "  /peerlink share <name>           let a contact reach this session",
  "  /peerlink unshare <name>         stop that",
  "  /peerlink name <new name>        rename this session",
  "  /peerlink ask <name>             ask a contact to share a session with you",
  "  /peerlink requests               answer access requests",
  "  /peerlink accept <link>          accept an invite link",
  "  /peerlink webhook <name>         a URL that wakes this session (CI, deploys, any API)",
  "To remove peerlink, run in a terminal: peerlink uninstall",
].join("\n");

/** Plain words for a message timeline state. */
export const STATE_WORDS: Record<string, string> = {
  sent: "sent",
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
  if (r.exact.length > 1 || r.similar.length) throw new UserError(`"${words}" could mean more than one contact (${r.similar.map((x) => x.contact).join(", ")}). Type the full name.`);
  throw new UserError(`${capital(words)} is not a contact yet. To invite ${capital(words)}, type: /peerlink ${words}`);
}

export async function runCommand(app: SessionApp, input: string): Promise<Record<string, unknown>> {
  const args = input.trim();
  const words = args.split(/\s+/).filter(Boolean);
  if (!words.length || /^(help|-h|--help)$/i.test(words[0]!)) return { say: COMMAND_HELP };
  const first = words[0]!.toLowerCase();
  const rest1 = words.slice(1).join(" ");

  if (first === "status" && words.length === 1) return statusReport(app);
  if (first === "accept") {
    if (!rest1) return { say: "Paste the invite link after the command: /peerlink accept <link>" };
    return app.acceptInvite(rest1);
  }
  if (first === "share") return share(app, rest1);
  if (first === "unshare") {
    if (!rest1) return { say: "Type the contact's name: /peerlink unshare <name>" };
    const c = await oneContact(app, rest1);
    const had = await app.unshareWith(c);
    return { say: had ? `${c.name} can no longer reach this session ("${app.sessionLabel}").` : `${c.name} could not reach this session anyway.` };
  }
  if (first === "name") {
    if (!rest1) return { say: `This session is called "${app.sessionLabel}". To change it, type: /peerlink name <new name>` };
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
    return { say: `Request sent. ${c.name} sees only your name, and chooses which session to share. You see the answer in /peerlink status.` };
  }
  if (first === "requests" && words.length === 1) return requests();
  if (first === "webhook") {
    if (!rest1) return { say: "Give the webhook a name, for example: /peerlink webhook deploy" };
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
      say: `"${name}" could mean more than one contact: ${candidates.join(", ")}. Type the full name, for example: /peerlink ${candidates[0]!.replace(/ \(.*$/, "")} ${rest || "<message>"}`,
    };
  }
  if (!contactId) {
    const shown = capital(name);
    if (rest) return { say: `${shown} is not a contact yet, so nothing was sent. To invite ${shown}, type: /peerlink ${name}` };
    const inv = await app.createInvite(shown);
    const copied = await copyToClipboard(String(inv.link));
    return {
      say: [
        `${copied ? "The invite link is copied." : "Here is the invite link."} Send it only to ${shown}, in a private chat. It works one time, for 24 hours:`,
        String(inv.link),
        `${shown} needs peerlink too: npx peerlink-cli setup, then peerlink, then /peerlink accept <link>.`,
        `When ${shown} accepts, you see it here. Then this session and ${shown}'s session can send messages to each other.`,
      ].join("\n"),
      link: inv.link,
      ...(inv.note ? { note: inv.note } : {}),
    };
  }
  if (!rest) return { ask: `What should I send to ${name}?`, contact_id: contactId, next: `Then call the command tool with: ${name} <message>` };
  return app.sendMessage(contactId, name, rest, null, {});
}

/** /peerlink share [names]: no names -> choose contacts; after a reopen with no names -> keep sharing. */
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
    if (!contacts.length) return { say: "You have no contacts yet. To invite someone, type: /peerlink <name>" };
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
  return { say: `${shared.join(", ")} can now reach this session ("${ep.name}"). To stop, type: /peerlink unshare ${short(picked[0]!)}` };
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
    say: `${name} asks to reach one of your sessions${more}. Allow ${name} to reach this session?`,
    choose: {
      question: `Allow ${name} to reach this session?`,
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
  return { say: allow ? `${c.name} can now reach this session ("${app.sessionLabel}").` : `Denied. ${c.name} sees only that the request was denied.` };
}

async function statusReport(app: SessionApp): Promise<Record<string, unknown>> {
  const lines: string[] = [];
  const conn = app.connectionInfo();
  const st = await loadState();
  const contacts = await loadContacts();
  const nameOf = (code: string) => contacts.find((c) => c.code === code)?.name ?? code;
  const ep = await endpointById(app.session);
  lines.push(
    conn.connected
      ? `This session${ep ? ` ("${ep.name}")` : ""}: connected. New messages wake it.`
      : `This session${ep ? ` ("${ep.name}")` : ""}: not connected. ${conn.cause}`,
  );
  if (ep) {
    const who = ep.shares.map(nameOf);
    lines.push(who.length ? `Who can send to this session: ${who.join(", ")}.${app.accessPaused ? " (waiting for you: type /peerlink share to keep it shared)" : ""}` : "Who can send to this session: nobody yet. To share it, type: /peerlink share <name>");
  }
  const reach = st.reachable ?? [];
  lines.push(
    reach.length
      ? `You can send to: ${reach.map((r) => `${short({ name: nameOf(r.code) })}/${r.name}`).join(", ")}`
      : contacts.length
        ? "You can send to: no sessions yet. To ask a contact, type: /peerlink ask <name>"
        : "Contacts: none yet. To invite someone, type: /peerlink <name>",
  );
  const pending = (st.requests_in ?? []).filter((r) => r.state === "pending");
  if (pending.length) lines.push(`Access requests: ${pending.map((r) => nameOf(r.from)).join(", ")}. To answer, type: /peerlink requests`);
  const outReq = (st.requests_out ?? []).slice(-3);
  for (const r of outReq) {
    const n = nameOf(r.to);
    lines.push(
      r.state === "sent" ? `Your request to ${n}: sent, no answer yet.` : r.state === "allowed" ? `Your request to ${n}: allowed: ${short({ name: n })}/${r.session_name ?? "session"}` : `Your request to ${n}: denied.`,
    );
  }
  const out = [...(st.outgoing ?? [])].reverse().slice(0, 5);
  if (out.length) {
    lines.push("Last messages:");
    for (const o of out) {
      const tl = o.timeline ?? [{ state: "sent" as const, at: o.sent_at }];
      const last = tl.at(-1)!;
      const where = o.session_name ? `${short({ name: o.name })}/${o.session_name}` : o.name;
      const state = last.state === "refused" && last.note ? `refused: ${last.note}` : last.state === "replied" ? `${o.name} replied` : (STATE_WORDS[last.state] ?? last.state);
      lines.push(`  To ${where}, ${ago(o.sent_at)}. ${state.charAt(0).toUpperCase()}${state.slice(1)}.`);
    }
  }
  return { say: lines.join("\n") };
}

export { UserError };
