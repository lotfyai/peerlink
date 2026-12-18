// What can follow the words that the person typed so far, after "peerlink"? One pure function with no imports, for the
// Tab key in Claude Code (register.js) and in the shell ("peerlink __complete"). It only reads what it is given.

/**
 * What the box still needs after a row's line, where no list of rows comes next (register.js shows it over the box).
 * A row with one of these never runs: the person types the value, then Enter.
 */
const NEED = {
  text: "Type your message, then press Enter.",
  file: "Type the path of the file, then press Enter.",
  link: "Paste the invite link, then press Enter.",
  name: "Type the new name, then press Enter.",
  /** (A command whose list of names opens next; shown only where that list has no rows.) */
  who: "Type a name, then press Enter.",
};

/**
 * Commands in the order of use, with one short line each, and what the line still needs where no list comes next.
 * TERMINAL: only there; a webhook: only in a session.
 */
const COMMANDS = [
  ["message ", "send a message", NEED.who],
  ["reply ", "answer the newest message", NEED.who],
  ["send ", "send a file", NEED.who],
  ["share ", "let a contact write to this session", NEED.who],
  ["unshare ", "stop that", NEED.who],
  ["inbox", "what waits for your yes or no"],
  ["status", "this session, contacts, last messages"],
  ["invite", "connect with a person: make an invite link"],
  ["accept ", "use an invite link", NEED.link],
  ["ask ", "ask a contact for one of their sessions", NEED.who],
  ["files", "files that you sent and got"],
  ["save ", "put a file that you got into the project", "Type the name of the file, then press Enter. Enter alone: the list."],
  ["rename ", "name this session", NEED.name],
  ["username ", "show your username, or choose it (one time)", "Type a username to choose it. Enter alone: yours."],
  ["email ", "check a mail address for your username", "Type the mail address, then press Enter."],
  ["org ", "your org: see your colleagues, join with a work mail address", "Type your work mail address. Enter alone: your org."],
  ["mcp ", "connect Claude, ChatGPT or another chat app, one time"],
  ["webhook ", "let a service wake this session (GitHub, Stripe, a script)"],
  ["block ", "stop all messages from a contact", NEED.who],
  ["unblock ", "undo it", NEED.who],
  ["remove ", "delete a contact", NEED.who],
  ["help", "the commands of every day (help all: every word)"],
];
/** The commands of the list, for the test that checks each row against the line that it gives. */
export const COMMANDS_FOR_TEST = COMMANDS;

/**
 * The rows of an agent's own list, the words of every day (root.mjs ROWS): "/peer-message" in Claude Code,
 * "$peerlink-message" in Codex. Every other word is typed after the root ("/peer invite") or chosen on the home screen.
 * (Every session to write to is one more row: "/peer-to-sara-payments".)
 */
export const SLASH = {
  message: "Send a message: choose who gets it",
  reply: "Answer the last message",
  send: "Send a file",
  share: "Let a contact write to this session",
  unshare: "Stop that",
  inbox: "What waits for your yes or no",
  status: "This session, contacts, last messages",
};

/**
 * Who else a session can open to, in the list of "share with": the row writes the line that does what its words say.
 * "a chat app": connect one first ("mcp start", the same line as the row of the hook's share list, command.ts shareList);
 * it gets no session until one is shared with it, and its row says so. A chat app that is connected already has a row of
 * its own ("share <name>").
 * "a service": a webhook that wakes this session ("webhook start", the same as "share webhook"); its list of services
 * opens next. `word`: a contact with this name has the row of its own (the line "share <word>" is that contact).
 */
const OTHERS = [
  { text: "a chat app", more: "another chat app", word: "mcp", line: "mcp start", about: "Claude, ChatGPT: connect it first, then share with it" },
  { text: "a service", word: "webhook", line: "webhook start ", about: "GitHub, Stripe, a script: a webhook wakes this session" },
];

/**
 * What "webhook start" can make (SERVICES in webhook-command.ts). `need`: the service needs one more value from the
 * person: its row only puts the line into the box, and this line says what to type (register.js). Enter with no value
 * still runs: peerlink then says where to find it, and the line comes back into the box.
 */
const SECRET = "Paste the signing secret, then press Enter. Enter alone: where to find it.";
const SERVICES = [
  ["github", "events of a repository"],
  ["github-actions", "a step in a workflow, checked with GitHub's token", "Type the repository: owner/name. Enter alone: the one of this folder."],
  ["stripe", "payments", SECRET],
  ["gitlab", "GitLab.com: pipelines, pushes", "Paste the signing token, then press Enter. Enter alone: where to find it."],
  ["gitlab-server", "a GitLab on your own server"],
  ["slack", "events of your Slack app", SECRET],
  ["linear", "issues", SECRET],
  ["other", "any script that signs with curl"],
];
const TERMINAL = [
  ["doctor", "check peerlink on this computer"],
  ["setup", "connect peerlink to your agents"],
  ["backup", "save your keys and contacts"],
  ["restore ", "bring them back"],
  ["whoami", "your code"],
  ["uninstall", "remove peerlink"],
];

const list = (x) => (Array.isArray(x) ? x : []);
const AGENT = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", antigravity: "Antigravity" };
const low = (s) => String(s ?? "").toLowerCase();

/** This window's session in a folder: the one that its Claude Code process has, else the folder's. */
export function hereIn(endpoints, dir, pid) {
  // (Claude Code on Windows writes "C:/shop", and the file has "C:\\shop".)
  const at = /^[a-z]:[\\/]/i.test(dir) ? dir.charAt(0).toUpperCase() + dir.slice(1).replaceAll("/", "\\") : dir;
  const folder = endpoints?.byDir?.[at];
  // (The folder can be written in another way there, for example through a link: the process decides first.)
  const own = Object.values(endpoints?.byDir ?? {}).find((e) => e?.holder?.pid === pid && (!folder || e.dir === folder.dir));
  return (own ?? folder)?.id;
}

/**
 * The names that peerlink's own files hold. contacts: contacts.json; state: state.json; endpoints: endpoints.json.
 * `here`: the id of this session, when it is known.
 */
export function namesFrom({ contacts, state, endpoints, here }) {
  const people = list(contacts?.contacts).filter((c) => c && typeof c.name === "string");
  // Each session of mine, with its agent (the part of the key after "#"; no such part: Claude Code). Not the terminal.
  // (A further window's key ends with "#<agent>#<its id>".)
  const mine = Object.entries(endpoints?.byDir ?? {})
    .map(([key, e]) => [e?.window ? key.slice(0, key.lastIndexOf("#")) : key, e])
    .filter(([key, e]) => e && !e.parked && typeof e.name === "string" && !key.endsWith("#terminal"))
    .map(([key, e]) => ({ ...e, agent: key.includes("#") ? key.slice(key.lastIndexOf("#") + 1) : "claude" }));
  const ends = mine;
  const me = ends.find((e) => e.id === here);
  const pending = new Set(list(state?.requests_in).filter((r) => r?.state === "pending").map((r) => r.from));
  return {
    contacts: people.map((c) => ({
      name: low(c.name),
      blocked: c.blocked === true,
      sessions: list(state?.reachable).filter((r) => r?.code === c.code && typeof r.name === "string").map((r) => low(r.name)),
      shared: me ? list(me.shares).includes(c.code) : ends.some((e) => list(e.shares).includes(c.code)),
      asks: pending.has(c.code),
    })),
    own: [...new Set([...new Set(ends.filter((e) => e.id !== here).map((e) => e.agent)), ...ends.filter((e) => e.id !== here).map((e) => low(e.name)), ...list(state?.links).filter((l) => l?.from === here && typeof l.name === "string").map((l) => low(l.name))])],
    // The agent of each session of mine by its name; an agent's own word ("codex") has none.
    agents: { ...Object.fromEntries(ends.map((e) => [e.agent, ""])), ...Object.fromEntries(ends.filter((e) => e.id !== here).map((e) => [low(e.name), AGENT[e.agent] ?? e.agent])) },
    hooks: [],
    // The connected chat apps (state.json has their names, and no key): senders like contacts, with the words "chat app".
    chats: list(state?.chat_apps)
      .filter((a) => a && typeof a.id === "string" && typeof a.name === "string")
      .map((a) => ({ name: low(a.name), shared: me ? list(me.chats).includes(a.id) : ends.some((e) => list(e.chats).includes(a.id)) })),
    // This session, for the home screen: its name, who can write to it, and what waits in it.
    me: me ? { id: me.id, name: String(me.name), shared: people.filter((c) => !c.blocked && list(me.shares).includes(c.code)).map((c) => c.name) } : null,
    waits: list(state?.held).filter((h) => h?.session === here && h.meta?.kind !== "system").map((h) => String(h.meta?.from_name ?? h.name ?? "")),
  };
}

/**
 * The home screen ("peerlink" and a space, nothing more): the sessions to write to, then what most people do. `go`: the words
 * of the line that the row puts into the box (a space at the end: more must come). `all`: the list of all commands.
 * `states`: "online" or "closed" of the sessions that contacts share, when peerlink knows it.
 */
export function homeRows(names, states = new Map()) {
  const theirs = names.contacts.filter((c) => !c.blocked).flatMap((c) => c.sessions.map((x) => `${c.name}/${x}`));
  const own = names.own.filter((x) => names.agents[x]);
  const write = [...theirs.map((x) => ({ text: x, about: states.get(x) ?? "", go: `message ${x}: `, need: NEED.text })), ...own.map((x) => ({ text: x, about: `yours, ${names.agents[x]}`, go: `message ${x}: `, need: NEED.text }))];
  const more = write.length > 6 ? [{ text: "More sessions", about: "", go: "message " }] : [];
  const people = names.contacts.filter((c) => !c.blocked);
  return [
    ...[...write.slice(0, 6), ...more].map((x) => ({ ...x, group: "Write a message to" })),
    ...[
      // (Messages that wait here are for the agent to read: the row writes that request to the agent into the box, and
      // the person sends it with Enter. Its words say so.)
      names.waits?.length ? { text: "Ask the agent to read what waits", go: null, say: "read my peerlink messages" } : null,
      people.length ? { text: "Reply", go: "reply " } : null,
      people.some((c) => !c.shared) ? { text: "Share this session", go: "share " } : null,
      { text: "Invite a person", go: "invite" },
      { text: "Accept an invite", go: "accept ", need: NEED.link },
      { text: "All commands", all: true },
    ]
      .filter(Boolean)
      .map((x) => ({ about: "", ...x, group: "Actions" })),
  ];
}

/**
 * `before`: the text before the cursor, from the word peerlink on. null: nothing to complete. Else the place where the
 * replaced part starts in `before`, and the rows: `text` goes there.
 */
export function complete(before, names, { terminal = false } = {}) {
  // ("/peer share ", and the long word with no sign: "peerlink share ".)
  const head = /^(?:\/?peerlink|\/peer) +/i.exec(before);
  if (!head) return null;
  const typed = before.slice(head[0].length);
  const at = (rest) => before.length - rest.length;
  const rows = (rest, all) => {
    const hit = all.filter((r) => low(r.text).startsWith(low(rest)) && low(r.text) !== low(rest));
    // `exact`: what is typed is one of the rows already ("share with ali", and there is also "ali ahmed").
    return hit.length ? { start: at(rest), rows: hit, exact: all.some((r) => low(r.text).trim() === low(rest).trim() && rest.trim() !== "") } : null;
  };
  const m = /^([a-z]+) +([\s\S]*)$/i.exec(typed);
  if (!m) return rows(typed, (terminal ? [...COMMANDS.filter(([text]) => text !== "webhook "), ...TERMINAL] : COMMANDS).map(([text, about, need]) => ({ text, about, ...(need && !terminal ? { need } : {}) })));
  const word = low(m[1]);
  let rest = m[2];
  const people = names.contacts.filter((c) => !c.blocked);
  const plain = (cs, end = "") => cs.map((c) => ({ text: `${c.name}${end}`, about: "contact" }));
  const chats = (shared) => list(names.chats).filter((a) => a.shared === shared).map((a) => ({ text: a.name, about: "chat app" }));
  switch (word) {
    case "message":
    case "msg":
    case "tell":
    case "reply": {
      // After the colon comes the person's own text.
      if (rest.includes(":") || rest.includes("\n")) return null;
      // In a list each session of mine has one row; in a shell "codex" is one more word for it.
      const own = names.own.filter((x) => terminal || !(x in names.agents) || names.agents[x]).map((x) => ({ text: `${x}: `, about: names.agents[x] && !terminal ? `your ${names.agents[x]} session` : "your session" }));
      // The Tab key of a shell adds to the line step by step: the person, then one of their sessions.
      if (terminal) {
        const slash = rest.indexOf("/");
        if (slash >= 0) {
          const who = people.find((c) => c.name === low(rest.slice(0, slash)));
          return who ? rows(rest.slice(slash + 1), who.sessions.map((x) => ({ text: `${x}: `, about: `${who.name}'s session` }))) : null;
        }
        const step = (c) => (word !== "reply" && c.sessions.length > 1 ? { text: `${c.name}/`, about: `${c.sessions.length} sessions: ${c.sessions.slice(0, 3).join(", ")}${c.sessions.length > 3 ? " ..." : ""}` } : { text: `${c.name}: `, about: c.sessions[0] ? `contact, session ${c.sessions[0]}` : "contact" });
        return rows(rest, [...people.map(step), ...own]);
      }
      const text = { need: NEED.text };
      const all = [
        // One row for each session that a contact shared with me.
        ...people.flatMap((c) => (word === "reply" ? [{ text: `${c.name}: `, about: "answer the last message", ...text }] : c.sessions.map((s) => ({ text: `${c.name}/${s}: `, about: `${c.name}'s session`, ...text })))),
        ...own.map((x) => ({ ...x, ...text })),
        // Nothing to write to yet: the row asks for it.
        // (Its words say what it does: it asks for access, and sends no message.)
        ...(word === "reply" ? [] : people.filter((c) => !c.sessions.length).map((c) => ({ text: `${c.name}: ask for access`, line: `ask ${c.name} for access`, about: "shared no session with you" }))),
      ];
      return rows(rest, all);
    }
    case "send":
      return /\sthe\s+files?\s/i.test(rest) ? null : rows(rest, plain(people, " the file ").map((x) => ({ ...x, need: NEED.file })));
    case "share":
      // A session opens to a contact, to a chat app or to a service: all three are in this one list. (A connected chat
      // app stands with its name; the row "mcp" connects a new one.) ("share sara"; the older "share with sara" is read the same.)
      return rows(rest.replace(/^with +/i, ""), [
        ...plain(people.filter((c) => !c.shared)),
        ...chats(false),
        ...OTHERS.filter((o) => !people.some((c) => low(c.name) === o.word)).map(({ text, more, line, about }) => ({ text: more && list(names.chats).length ? more : text, line, about })),
      ]);
    case "unshare":
      return rows(rest, [...plain(people.filter((c) => c.shared)), ...chats(true)]);
    case "ask":
      return rows(rest, plain(people));
    case "allow":
    case "deny":
      return rows(rest, plain(people.filter((c) => c.asks)));
    case "block":
    case "remove":
      return rows(rest, plain(word === "block" ? people : names.contacts));
    case "unblock":
      return rows(rest, plain(names.contacts.filter((c) => c.blocked)));
    case "files": {
      const on = /^(on|off) +/i.exec(rest);
      return on ? rows(rest.slice(on[0].length), plain(people)) : rows(rest, [{ text: "on ", about: "allow them" }, { text: "off ", about: "stop them" }]);
    }
    case "webhook":
      if (terminal) return null;
      if (/^start +/i.test(rest)) return rows(rest.replace(/^start +/i, ""), SERVICES.map(([text, about, need]) => (need ? { text: `${text} `, about, need } : { text, about })));
      return rows(rest, [{ text: "start ", about: "choose a service, get the URL" }, { text: "stop", about: "choose one to stop" }, { text: "list", about: "all your webhooks" }, { text: "rotate ", about: "a new URL", need: "Type the name of the webhook, then press Enter." }, { text: "resume", about: "after you looked at files that messages changed" }]);
    case "mcp":
      if (/^stop +/i.test(rest)) return rows(rest.replace(/^stop +/i, ""), list(names.chats).map((a) => ({ text: a.name, about: "chat app" })));
      if (terminal) return rows(rest, [{ text: "stop ", about: "disconnect a chat app" }]);
      return rows(rest, [{ text: "start", about: "connect a chat app: get the address" }, { text: "stop ", about: "disconnect a chat app" }]);
    default:
      return null;
  }
}

/**
 * A mail address, or the 8 digits from a mail ("email sara@...", "4821 7730"): the model must never read this line. (The
 * same rule as PRIVATE_LINE in plugin/hooks/lib.mjs; this module has no imports.)
 */
export const secret = (words) => /^(?:email\s+\S|webhooks?\s+start\s+(?:stripe|slack|linear|gitlab(?:-server)?)\s+\S|org\s+(?!(?:all|leave|prove|list|members|status|help)(?:\s|$))(?:\S+$|\S*@)|[\d\u0660-\u0669\u06f0-\u06f9](?:[\s-]*[\d\u0660-\u0669\u06f0-\u06f9]){7,}$)/iu.test(String(words ?? "").trim());

/** Words that peerlink had and has no more: the task words. (The same rule as GONE in root.mjs; this module has no imports.) */
export const GONE = /^(?:tasks?(?=\s|:|$)|disallow(?=\s|$)|allow\s+[^:\n]{1,80}?\s+to\s+run\s*:)/i;

/**
 * Is this line (after the word peerlink) one that peerlink answers by itself? Not "read": the agent has a part in it.
 * Not a sentence about peerlink ("peerlink share is broken, find out why").
 */
export function answers(words) {
  const w = String(words ?? "").trim();
  if (!w) return true;
  // A word that peerlink has no more: peerlink says so itself, with every text behind it.
  if (GONE.test(w)) return true;
  // ("2: hello": a row of the list that peerlink showed.)
  if (/^(?:(?:message|msg|reply|tell)\b[^:\n]*|\d{1,2}\s*):\s*\S/i.test(w) || /^\d{1,2}$/.test(w)) return true;
  // ("message <text>" with no name goes to the one this conversation wrote to last; "reply <text>" answers the newest message.)
  if (/^(?:message|msg|tell|reply)\s+\S/i.test(w)) return true;
  if (w.includes("\n") || w.split(/\s+/).length > 8 || /^remove\s+(?:the|this|it|from)\b/i.test(w)) return false;
  return /^(?:message|msg|reply|tell|invite|uninvite|add|connect|accept|status|sessions|share|unshare|ask|allow|deny|requests|inbox|send|get|save|files|rename|username|email|org|webhooks?|mcp|block|unblock|remove|help|doctor|setup|hook|service|backup|restore|whoami|version|uninstall|mute|off|stop|yes|no)\b/i.test(w);
}

/** The longest text that all rows start with (what Tab can write when several rows fit). */
export function commonStart(rows) {
  let s = rows[0]?.text ?? "";
  for (const r of rows) while (!r.text.startsWith(s)) s = s.slice(0, -1);
  return s;
}
