// `/peerlink ...`: the short command. The coding agent passes the user's arguments here unchanged,
// and this code decides what happens (not the model), so every agent behaves the same way:
//   /peerlink                    -> the list of commands
//   /peerlink status             -> this session, contacts, last messages
//   /peerlink accept <link>      -> accept an invite link
//   /peerlink <name>             -> not a contact: an invite link for them; a contact: ask what to send
//   /peerlink <name> <message>   -> send the message (the first message to a contact waits for a yes)
import type { SessionApp } from "./session-app.ts";
import { UserError } from "./app.ts";
import { loadContacts, loadState } from "./store.ts";

export const COMMAND_HELP = [
  "peerlink commands:",
  "  /peerlink <name>             invite a person, or message a contact",
  "  /peerlink <name> <message>   send a message",
  "  /peerlink status             your contacts and your last messages",
  "  /peerlink accept <link>      accept an invite link",
].join("\n");

/** Plain words for a message timeline state. */
export const STATE_WORDS: Record<string, string> = {
  sent: "sent",
  delivered: "delivered",
  queued: "waiting: their session is busy",
  started: "being read",
  waiting_approval: "waiting for their OK",
  done: "read",
  replied: "replied",
  closed: "not read yet: their session is closed",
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

export async function runCommand(app: SessionApp, input: string): Promise<Record<string, unknown>> {
  const args = input.trim();
  const words = args.split(/\s+/).filter(Boolean);
  if (!words.length || /^(help|-h|--help)$/i.test(words[0]!)) return { say: COMMAND_HELP };

  const first = words[0]!.toLowerCase();
  if (first === "status" && words.length === 1) return statusReport(app);

  if (first === "accept") {
    const link = words.slice(1).join(" ");
    if (!link) return { say: "Paste the invite link after the command: /peerlink accept <link>" };
    return app.acceptInvite(link);
  }

  const { name, contactId, rest, candidates } = await splitName(app, words);
  if (candidates.length) {
    return {
      say: `"${name}" could mean more than one contact: ${candidates.join(", ")}. Type the full name, for example: /peerlink ${candidates[0]!.replace(/ \(.*$/, "")} ${rest || "<message>"}`,
    };
  }
  if (!contactId) {
    // "sara" -> "Sara": a name typed in lower case is saved with a capital letter.
    const shown = /^[a-z]+$/.test(name) ? name[0]!.toUpperCase() + name.slice(1) : name;
    if (rest) {
      return { say: `${shown} is not a contact yet, so nothing was sent. To invite ${shown}, type: /peerlink ${name}` };
    }
    const inv = await app.createInvite(shown);
    return {
      say: `Send this link to ${shown}. It works one time, for 24 hours:\n${String(inv.link)}\nWhen ${shown} accepts it, you will see it here.`,
      link: inv.link,
      ...(inv.note ? { note: inv.note } : {}),
    };
  }
  if (!rest) return { ask: `What should I send to ${name}?`, contact_id: contactId, next: `Then call send_message with contact_id ${contactId}, user_words "${name}" and the user's text.` };
  return app.sendMessage(contactId, name, rest, null, {});
}

async function statusReport(app: SessionApp): Promise<Record<string, unknown>> {
  const lines: string[] = [];
  const conn = app.connectionInfo();
  lines.push(conn.connected ? "This session: connected. New messages wake it." : `This session: not connected. ${conn.cause}`);
  const contacts = (await loadContacts()).filter((c) => !c.blocked);
  if (!contacts.length) lines.push("Contacts: none yet. To invite someone, type: /peerlink <name>");
  else {
    const live = await Promise.all(
      contacts.map(async (c) => {
        const s = await app.sessionsStatus(c).catch(() => [] as Array<Record<string, unknown>>);
        const st = s.map((x) => String(x.status ?? ""));
        const word = st.some((x) => x.startsWith("working")) ? "working" : st.includes("online") ? "online" : st.every((x) => x === "hidden") ? "status hidden" : "offline";
        return `${c.name} (${word})`;
      }),
    );
    lines.push(`Contacts: ${live.join(", ")}`);
  }
  const out = [...((await loadState()).outgoing ?? [])].reverse().slice(0, 5);
  if (out.length) {
    lines.push("Last messages:");
    for (const o of out) {
      const tl = o.timeline ?? [{ state: "sent" as const, at: o.sent_at }];
      const last = tl.at(-1)!;
      lines.push(`  to ${o.name}, ${ago(o.sent_at)}: ${STATE_WORDS[last.state] ?? last.state}`);
    }
  } else lines.push("Last messages: none yet.");
  return { say: lines.join("\n") };
}

export { UserError };
