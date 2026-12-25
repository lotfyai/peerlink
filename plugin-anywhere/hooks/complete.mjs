// What can follow the words that the person typed so far, after "peerlink"? One pure function with no imports, for the
// Tab key in Claude Code (register.js) and in the shell ("peerlink __complete"). It only reads what it is given.

/**
 * What the box still needs after a row's line, where no list of rows comes next (register.js shows it over the box).
 * A row with one of these never runs: the person types the value, then Enter.
 */
const NEED = {
  text: "Type your message, then press Enter.",
  link: "Paste the invite link, then press Enter.",
  name: "Type the new name, then press Enter.",
  /** A chat app is mostly the one of another person: its connection gets their name. */
  app: "Whose chat app? Type a name, for example mostafa. Enter alone: your own.",
  /** (The same question over a list of the names that exist.) */
  apps: "Whose chat app? Choose a name, or type a new one:",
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
  ["share ", "let a contact write to this session", NEED.who],
  ["unshare ", "stop that", NEED.who],
  ["inbox", "what waits for your yes or no"],
  ["status", "this session, contacts, last messages"],
  ["invite", "connect with a person: make an invite link"],
  ["accept ", "use an invite link", NEED.link],
  ["ask ", "ask a contact for one of their sessions", NEED.who],
  ["rename ", "name this session", NEED.name],
  ["username ", "show your username, or choose it (one time)", "Type a username to choose it. Enter alone: yours."],
  ["email ", "check a mail address for your username", "Type the mail address, then press Enter."],
  ["org ", "your colleagues; join with your work mail", "Type your work mail address. Enter alone: your org."],
  ["mcp ", "connect Claude, ChatGPT or another chat app"],
  ["webhook ", "GitHub, Stripe or a script wakes this session"],
  ["block ", "stop all messages from a contact", NEED.who],
  ["unblock ", "undo it", NEED.who],
  ["remove ", "delete a contact", NEED.who],
  ["help", "the daily commands (help all: every word)"],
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
  share: "Let a contact write to this session",
  unshare: "Stop that",
  inbox: "What waits for your yes or no",
  status: "This session, contacts, last messages",
};

/**
 * Who else a session can open to, in the list of "share with": the row writes the line that does what its words say.
 * "a chat app": a new one, on the way of this share ("share a chat app mostafa", the same line as the row of the hook's
 * share list, command.ts shareList): its name, its permission, then its link. A chat app that has a name already, connected
 * or not yet, has a row of its own ("share <name>").
 * "a webhook": a webhook that wakes this session ("webhook start", the same as "share webhook"); its list of services
 * opens next. `word`: a contact with this name has the row of its own (the line "share <word>" is that contact).
 */
const OTHERS = [
  { text: "a chat app", more: "another chat app", word: "mcp", line: "share a chat app ", about: "Claude, ChatGPT: a name, then what it can do", need: NEED.app },
  { text: "a webhook", word: "webhook", line: "webhook start ", about: "GitHub, Stripe, a script wakes this session" },
];

/**
 * What "webhook start" can make (SERVICES in webhook-command.ts). `need`: every webhook can get a name, and some services
 * need one more value: the row only puts the line into the box, and this line says what to type (register.js). Enter with
 * nothing more still runs: the webhook gets the name of its service. When the service makes the secret itself, the URL
 * comes first, and the line comes back into the box for the secret.
 */
const CALLED = "Type a name for it, for example muse. Enter alone: the service's name.";
const SECRET = "Enter alone: you get its URL. Or type a name, or paste the secret.";
const SERVICES = [
  ["github", "events of a repository", CALLED],
  ["github-actions", "a workflow step, checked with GitHub's token", "Type a name, owner/repository, or both. Enter alone: this folder's own."],
  ["stripe", "payments", SECRET],
  ["gitlab", "GitLab.com: pipelines, pushes", SECRET.replace("secret", "token")],
  ["gitlab-server", "a GitLab on your own server", CALLED],
  ["slack", "events of your Slack app", SECRET],
  ["linear", "issues", SECRET],
  ["sentry", "errors of your app", SECRET],
  ["other", "any script that signs with curl", "Type a name for it, for example deploy. Enter alone: events."],
];
/**
 * A row of a question ("Share with whom?", "Which service sends the events?") gives the same lines as the rows here: what
 * can the person still type behind this line? null: nothing, the row runs at once.
 */
export function needOf(line) {
  const words = low(line).trim();
  if (words === "mcp start" || words === "share a chat app") return NEED.app;
  const service = /^webhook start (\S+)$/.exec(words)?.[1];
  return SERVICES.find(([text]) => text === service)?.[2] ?? null;
}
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
      .map((a) => ({ name: low(a.name), shared: me ? list(me.chats).includes(a.id) : ends.some((e) => list(e.chats).includes(a.id)) }))
      // A name whose link waits for its sign-in ("mcp start mostafa"): it can get this session, and lose it, like a connected one.
      .concat(
        list(state?.chat_waits)
          .filter((a) => a && typeof a.name === "string" && Number(a.until) > Date.now())
          .map((a) => ({ name: low(a.name), waits: true, shared: me ? list(a.sessions).includes(me.id) : list(a.sessions).length > 0 })),
      ),
    // This session, for the home screen: its name, who can write to it, and what waits in it.
    me: me ? { id: me.id, name: String(me.name), shared: people.filter((c) => !c.blocked && list(me.shares).includes(c.code)).map((c) => c.name) } : null,
    waits: list(state?.held).filter((h) => h?.session === here && h.meta?.kind !== "system").map((h) => String(h.meta?.from_name ?? h.name ?? "")),
    // The colleagues of my org who are no contact yet (the helper writes them when it reads the org list).
    colleagues: list(state?.colleagues?.names).filter((n) => typeof n === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/i.test(n) && !people.some((c) => low(c.name) === low(n))).map(low),
  };
}

/**
 * The home screen ("peerlink" and a space, nothing more): the sessions to write to, then what most people do. `go`: the words
 * of the line that the row puts into the box (a space at the end: more must come). `all`: the list of all commands.
 * `states`: "online" or "closed" of the sessions that contacts share, when peerlink knows it.
 */
export function homeRows(names, states = new Map()) {
  // (Only the sessions that are online, once their states are known: the owner, 2026-12-19, "show online only". Before
  // the first answer about them, all of them, so that the list is never empty for a moment by mistake.)
  const all = names.contacts.filter((c) => !c.blocked).flatMap((c) => c.sessions.map((x) => `${c.name}/${x}`));
  const theirs = states.size ? all.filter((x) => String(states.get(x) ?? "").startsWith("●")) : all;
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
      people.length || list(names.chats).length ? { text: "Share this session", go: "share " } : null,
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
  const what = (a) => (a.waits ? "chat app, not connected yet" : "chat app");
  const chats = (shared) => list(names.chats).filter((a) => a.shared === shared).map((a) => ({ text: a.name, about: what(a) }));
  const allChats = (end = "") => list(names.chats).map((a) => ({ text: `${a.name}${end}`, about: what(a) }));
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
    case "share": {
      // A session opens to a contact, to a chat app or to a webhook: all three are in this one list. ("share sara"; the
      // older "share with sara" is read the same.) Who has it already stands last: what they can do changes here too.
      rest = rest.replace(/^with +/i, "");
      const has = (r) => ({ ...r, about: "has it already: change how" });
      // The row "a chat app": the names that exist, or the person types a new one (an empty list: only the hint).
      const app = /^an? +chat ?app +/i.exec(rest);
      if (app && !terminal) {
        const found = list(names.chats).length ? rows(rest.slice(app[0].length), [...chats(false), ...chats(true).map(has), { text: "my own", about: "Claude or ChatGPT of yours" }].map((r) => ({ ...r, line: `share ${r.text === "my own" ? "a chat app my own" : r.text}`, runs: true }))) : null;
        return found ? { ...found, title: NEED.apps } : null;
      }
      return rows(rest, [
        ...plain(people.filter((c) => !c.shared)),
        ...list(names.colleagues).map((n) => ({ text: n, about: "colleague, Ask first" })),
        ...chats(false),
        // ("another chat app" beside those that exist; who types "a chat" finds the row by its short words too.)
        ...OTHERS.filter((o) => !people.some((c) => low(c.name) === o.word)).map(({ text, more, line, about, need }) => ({ text: more && list(names.chats).length && !/^a\s/i.test(rest) ? more : text, line, about, ...(need ? { need } : {}) })),
        ...plain(people.filter((c) => c.shared)).map(has),
        ...chats(true).map(has),
      ]);
    }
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
    case "webhook":
      if (terminal) return null;
      if (/^start +/i.test(rest)) return rows(rest.replace(/^start +/i, ""), SERVICES.map(([text, about, need]) => (need ? { text: `${text} `, about, need } : { text, about })));
      return rows(rest, [{ text: "start ", about: "choose a sender, get the URL" }, { text: "stop", about: "choose one to stop" }, { text: "list", about: "all your webhooks" }, { text: "rotate ", about: "a new URL", need: "Type the name of the webhook, then press Enter." }, { text: "resume", about: "after you checked files that messages changed" }]);
    case "mcp":
      if (/^stop +/i.test(rest)) return rows(rest.replace(/^stop +/i, ""), allChats());
      if (terminal) return rows(rest, [{ text: "stop ", about: "disconnect a chat app" }]);
      if (/^rename +/i.test(rest)) return rows(rest.replace(/^rename +/i, ""), allChats(" ").map((r) => ({ ...r, need: NEED.name })));
      // (After "start" the person types a name: no list over it.)
      if (/^start +/i.test(rest)) return null;
      return rows(rest, [
        { text: "start ", about: "connect a chat app: type its name", need: NEED.app },
        { text: "stop ", about: "disconnect a chat app", need: NEED.who },
        ...(list(names.chats).length ? [{ text: "rename ", about: "another name for a chat app", need: NEED.name }] : []),
        ...list(names.chats).filter((a) => a.waits).map((a) => ({ text: `start ${a.name}`, about: "not connected yet: see its link again" })),
      ]);
    default:
      return null;
  }
}

/**
 * A mail address, or the 8 digits from a mail ("email sara@...", "4821 7730"): the model must never read this line. (The
 * same rule as PRIVATE_LINE in plugin/hooks/lib.mjs; this module has no imports.)
 */
export const secret = (words) => /^(?:email\s+\S|webhooks?\s+start\s+(?:stripe|slack|linear|sentry|gitlab(?:-server)?)\s+\S|org\s+(?!(?:all|leave|prove|list|members|status|help)(?:\s|$))(?:\S+$|\S*@)|[\d\u0660-\u0669\u06f0-\u06f9](?:[\s-]*[\d\u0660-\u0669\u06f0-\u06f9]){7,}$)/iu.test(String(words ?? "").trim());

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
