// peerlink's colors. Brand: Ink #111418, Paper #F6F6F3, Azure #1D7CF2 (the dot; graphics only, never
// small text). Session status is always a dot and a word, never color alone: the color sits on the dot,
// the word stays in the normal text color, so it reads well on light and dark backgrounds.
export const AZURE = "#1D7CF2";

/** Session status colors, for a light and a dark background (peerlink identity, "Session status"). */
export const STATUS_COLORS = {
  light: { online: "#0F7F3D", working: "#1565D8", closed: "#6B717A", lost: "#B45309", failed: "#C4271B" },
  dark: { online: "#3CCB7F", working: "#5AA2F7", closed: "#9AA0A8", lost: "#F5A524", failed: "#F0605A" },
};

/** A light terminal background? Only COLORFGBG ("fg;bg") says so; unknown means dark. */
export function lightBackground(env = process.env) {
  const bg = Number(String(env.COLORFGBG ?? "").split(";").at(-1));
  return bg === 7 || bg === 15;
}

/** Text in a 24-bit color (the caller decides whether colors are on). */
export function paint(hex, text) {
  const n = Number.parseInt(hex.slice(1), 16);
  return `\x1b[38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m${text}\x1b[39m`;
}

// ---------------------------------------------------------------- the bar
//
// One line about this session, the same text in every place: Claude Code's status line (status-line.mjs), Codex's footer
// (server.ts), and the last line of an answer in Codex and Antigravity (codex-state.ts). `barModel` reads peerlink's own
// records (given to it: it opens no file) and `barParts` makes the words. The rules:
//   - Everything stands inside the mark: "peer>● sara · read<link". No time, no command, no word "working" or "online".
//   - A green dot is online and shared with somebody; online and "not shared" has a gray dot. Every other state has
//     its own sign and its word, so nothing depends on the color.
//   - The names after the dot are the people who can write to this session. A strong row always has its own word
//     ("sara read only", "omar always", "laptop is you"); with one in the line, a sender who is asked first has "ask first" too.
//   - One thing that happens, in at most three words. Its person is the last name of the list, so no name stands two
//     times; a person who cannot write here stands with the word ("ali read").
//   - Longer than 40 signs: a good thing goes (in a session that is not shared it first loses the name of its person);
//     then the names become a number ("5 people (2 always)"); then a thing that needs the person takes its short form
//     ("your yes?"), and a thing that waits or went wrong loses the name of its person. A thing that needs the person
//     and a strong row never go; what waits or went wrong stays too. The word of a thing never stands alone beside
//     names when its person is not one of them: it would be read as the last name's.

/** The longest line that the cut rules aim at. (The worst case of the design, five people with two strong rows and a need, has 43.) */
export const BAR_ROOM = 40;
/** A name in the bar has at most this many signs. */
export const BAR_NAME = 12;
/** A good thing stays this long; a thing that waits or went wrong stays an hour at most. */
export const BAR_GOOD_MS = 10 * 60_000;
export const BAR_WAIT_MS = 60 * 60_000;

/** The rows that a session's owner gave to a sender (access.ts isGrantRow). Any other value: asked first. */
const GIVEN = new Set(["read", "always", "me"]);
/** The sign and the word of a state. Online has no word. */
const BAR_STATE = { online: ["●", ""], connecting: ["○", "connecting"], lost: ["○", "reconnecting"], failed: ["✗", "not connected"], off: ["–", "off"] };

const signs = (s) => [...s].length;
/** A name as the bar shows it: one line, no sign of the mark, at most 12 signs. */
export function barName(name) {
  const s = [...String(name ?? "").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim()];
  return s.length > BAR_NAME ? `${s.slice(0, BAR_NAME - 1).join("")}…` : s.join("");
}

/**
 * The newest state of a message that this session sent: the word and its kind. `own`: the person's own message (not an
 * answer). `wake`: it went to the second address of a closed session (the background service of the other computer took it).
 */
function sentWord(last, own, wake = false) {
  const note = typeof last.note === "string" ? last.note : "";
  switch (last.state) {
    case "refused":
      // (A message that asked its owner first: what happened to it there, not a failure of the way. The rows code's notes.)
      if (/ said no$/.test(note)) return ["said no", "wrong"];
      if (/ took the access away$/.test(note)) return ["access taken away", "wrong"];
      if (/ended before a yes/.test(note)) return ["session ended", "wrong"];
      return ["not delivered", "wrong"];
    case "failed":
    case "expired":
      return ["not delivered", "wrong"];
    case "waiting_open":
    case "waiting_connection":
    case "closed":
    case "lost":
      return ["waits", "wait"];
    case "opening":
      return ["opening", "wait"];
  }
  // (DESIGN-wake: the closed session of the other person opens for the message: "delivered" there is its service's word.
  // "It is not known if X read it." is the sender's own note when that service stopped with it: wake-helper notKnownLines.)
  if (wake && last.state === "delivered") return /^It is not known if /.test(note) ? ["not known if read", "wait"] : ["opening", "wait"];
  if (last.state === "queued" && /^waits for .*yes$/.test(note)) return ["waits for a yes", "wait"];
  if (!own) return ["answer sent", "good"];
  if (last.state === "replied") return ["answered", "good"];
  if (last.state === "started" || last.state === "waiting_approval" || last.state === "done") return ["read", "good"];
  return last.state === "delivered" || last.state === "queued" ? ["delivered", "good"] : ["sent", "good"];
}

/**
 * What the bar says, from peerlink's records. Nothing is read here.
 *   ep        this session's record of endpoints.json ({ id, shares, rows }), or null: this conversation has no session
 *   contacts  contacts.json's list
 *   state     state.json (outgoing, requests_in, sessions[id].inbox)
 *   live      the helper's own word (run/state-<id>.json): { state, waits?: { who }, notice?: { at, who?, short? },
 *             update?: true }, or null: no helper runs for this session (not on yet, or it stopped)
 *   code      the end time of a mail's code that waits for this account (run/code-open, org.ts markCodeOpen), or 0
 *   door      the chat apps (chatDoor): { apps: { <id>: { name, at, row } } of the apps that this session is shared with,
 *             fresh: { name, at } of an app that connected in the last 10 minutes, or null }, or null
 * Returns { state: "online" | "lost" | "failed" | "off", senders: [{ name, row }], thing }.
 * thing: { who, word, kind, short? }. kind: "need" (the person must do something), "wrong", "wait", "good", "quiet".
 */
export function barModel({ ep = null, contacts = [], state = null, live = null, door = null, code = 0, now = Date.now() } = {}) {
  const list = Array.isArray(contacts) ? contacts : [];
  const contact = (code) => list.find((c) => c && c.code === code);
  const nameOf = (code, other) => barName(contact(code)?.name ?? other ?? code);
  const mine = (o) => {
    const owner = typeof o.from_session === "string" ? o.from_session : typeof o.from === "string" ? o.from : null;
    return !owner || !ep?.id || owner === ep.id;
  };
  const lastStep = (o) => (Array.isArray(o.timeline) && o.timeline.length ? o.timeline : [{ state: "sent", at: o.sent_at }]).at(-1);
  const st = live && typeof live === "object" ? (live.state === "working" ? "online" : live.state) : null;
  const here = Object.hasOwn(BAR_STATE, st) && st !== "off" ? st : "off";

  // What needs the person, in this order: a message that waits for their yes, a person who asks for a session, a chat
  // app that connected in the last 10 minutes.
  let thing = null;
  const apps = door && door.apps && typeof door.apps === "object" ? Object.values(door.apps).filter((a) => a && typeof a.name === "string") : [];
  // (A chat app connects one time for the account: a new one is said in every session, also one that it does not reach yet.)
  const fresh = door && "fresh" in door ? (door.fresh && typeof door.fresh.name === "string" && now - Number(door.fresh.at) < BAR_GOOD_MS ? door.fresh : null) : apps.filter((a) => now - Number(a.at) < BAR_GOOD_MS).at(-1);
  const asks = (Array.isArray(state?.requests_in) ? state.requests_in : []).filter((r) => r?.state === "pending" && r.quiet !== true && list.some((c) => c?.code === r.from && !c.blocked));
  if (live?.waits && typeof live.waits.who === "string") thing = { who: barName(live.waits.who), word: "waits for your yes", short: "your yes?", kind: "need" };
  else if (asks.length) thing = { who: nameOf(asks.at(-1).from, asks.at(-1).name), word: "asks", kind: "need" };
  else if (fresh) thing = { who: null, word: `new: ${barName(fresh.name)}`, short: "new chat app", kind: "need", app: barName(fresh.name) };
  // (The code of a mail waits: the person types its 8 digits. Its 15 minutes, as the hooks count them: lib.mjs codeWaits.)
  else if (Number.isFinite(code) && code > now && code < now + 16 * 60_000) thing = { who: null, word: "waits for your code", short: "your code?", kind: "need" };

  if (!thing) {
    const things = [];
    const outgoing = (Array.isArray(state?.outgoing) ? state.outgoing : []).filter((o) => o && typeof o === "object" && mine(o));
    // The newest message of this session.
    const sent = outgoing.at(-1);
    const e = sent ? lastStep(sent) : null;
    if (e && Number.isFinite(e.at)) {
      const [word, kind] = sentWord(e, sent.own === true, sent.via_wake === true);
      things.push({ at: e.at, who: barName(sent.name ?? sent.to), word, kind, for: kind === "good" ? BAR_GOOD_MS : BAR_WAIT_MS });
    }
    // The newest message that came into this session: the agent works on it.
    const inbox = ep?.id && state?.sessions && typeof state.sessions === "object" ? state.sessions[ep.id]?.inbox : null;
    const came = Object.values(inbox && typeof inbox === "object" ? inbox : {}).filter((m) => m && Number.isFinite(m.received_at) && typeof m.from === "string").sort((a, b) => a.received_at - b.received_at).at(-1);
    // (The answer to this session's own message is "answered" above, not a second thing.)
    const isAnswer = came && e && e.state === "replied" && sent.own === true && sent.to === came.from && Math.abs(came.received_at - e.at) < 10_000;
    if (came && !isAnswer && contact(came.from) && !contact(came.from).blocked) things.push({ at: came.received_at, who: nameOf(came.from), word: "wrote", kind: "good", for: BAR_GOOD_MS });
    // A notice of the helper in its short form ("sara · accepted"). A notice with no short form is a line in the session.
    const n = live?.notice;
    if (n && typeof n.short === "string" && n.short && Number.isFinite(n.at)) things.push({ at: n.at, who: typeof n.who === "string" ? barName(n.who) : null, word: n.short.split(/\s+/).slice(0, 3).join(" ").replace(/[\u0000-\u001f\u007f<>]/g, " ").slice(0, 24), kind: "good", for: BAR_GOOD_MS });
    const now_ = things.filter((t) => now - t.at < t.for && now - t.at > -60_000);
    // What went wrong comes before the newest other thing.
    const pick = (xs) => xs.reduce((a, b) => (!a || b.at > a.at ? b : a), null);
    const chosen = pick(now_.filter((t) => t.kind === "wrong")) ?? pick(now_);
    if (chosen) thing = { who: chosen.who, word: chosen.word, kind: chosen.kind };
    else if (live?.update === true) thing = { who: null, word: "update ready", kind: "quiet" };
  }

  // Who can write here: the people, then the chat apps (a new one is the thing above until the person saw it).
  const senders = [];
  // A strong row only as the helper of this session checked it (the rows code: rowsNow / chatRowOf, in run/state-<id>.json):
  // never worked out here from endpoints.json. No live helper: no strong row (it ended with its helper).
  const checked = live && typeof live === "object" && live.rows && typeof live.rows === "object" ? live.rows : {};
  const row = (code) => (Object.hasOwn(checked, code) && GIVEN.has(checked[code]) ? checked[code] : null);
  for (const code of Array.isArray(ep?.shares) ? ep.shares : []) if (typeof code === "string" && !contact(code)?.blocked) senders.push({ name: nameOf(code), row: row(code) });
  const strongRow = (r) => (GIVEN.has(r) ? r : null);
  for (const a of apps) {
    const name = barName(a.name);
    if (name && name !== thing?.app && !senders.some((x) => x.name === name)) senders.push({ name, row: typeof a.id === "string" ? row(`mcp:${a.id}`) : strongRow(door?.row) });
  }
  return { state: here, senders, thing };
}

/**
 * The chat apps for the bar, from peerlink's records (chat-share.ts, chat-store.ts): one connector for the account
 * (state.json `chat_apps`: id, name, the time it connected; no key), and this session's list of apps (`ep.chats`) with the
 * row of each (`ep.rows["mcp:<id>"]`). Nothing is read here.
 */
export function chatDoor(ep, state, now = Date.now()) {
  const known = (Array.isArray(state?.chat_apps) ? state.chat_apps : []).filter((a) => a && typeof a.id === "string" && typeof a.name === "string");
  const apps = {};
  for (const id of Array.isArray(ep?.chats) ? ep.chats : []) {
    const a = known.find((x) => x.id === id);
    if (a) apps[id] = { id, name: a.name, at: Number(a.at) || 0 };
  }
  // A new app needs a look (somebody else can have been faster with its address), until the person shared this session
  // with it: then it stands in the list with its row, as a person does.
  const fresh = known.filter((a) => now - Number(a.at) < BAR_GOOD_MS && !Object.hasOwn(apps, a.id)).sort((x, y) => Number(x.at) - Number(y.at)).at(-1);
  return { apps, fresh: fresh ? { name: fresh.name, at: Number(fresh.at) } : null };
}

/** "5 people (1 read only, 2 always, 1 is you)": the senders as a number, with every given row counted. */
function counted(senders) {
  const n = (row) => senders.filter((x) => x.row === row).length;
  const strong = [n("read") ? `${n("read")} read only` : "", n("always") ? `${n("always")} always` : "", n("me") ? `${n("me")} is you` : ""].filter(Boolean).join(", ");
  return `${senders.length} ${senders.length === 1 ? "person" : "people"}${strong ? ` (${strong})` : ""}`;
}

/**
 * The parts of the line, cut to `room` signs by the rules above (the last form is taken also when it is longer).
 * Returns { sign, state, who, quiet, thing: { text, kind } | null }; `quiet`: the words are dim ("not shared", "off").
 */
export function barParts(model, room = BAR_ROOM) {
  const [sign, word] = BAR_STATE[model.state] ?? BAR_STATE.off;
  // A session that nobody can reach now says only why; its people can write again when it is back.
  if (model.state !== "online") return { sign, state: model.state, who: word, quiet: model.state === "off", thing: null };
  const { senders, thing } = model;
  const strong = senders.filter((x) => x.row);
  const label = (x) => (x.row === "me" ? `${x.name} is you` : x.row === "always" ? `${x.name} always` : x.row === "read" ? `${x.name} read only` : strong.length ? `${x.name} ask first` : x.name);
  const forms = [];
  const fits = (f) => signs(barText(f)) <= room;
  // `form`: "full" (a person who is not in the list stands with the word), "word" (the word alone), "short" (the short
  // form of a thing that needs the person).
  const add = (who, t, listed, form = "full") => {
    const text = !t ? null : form === "short" && t.short ? t.short : form === "word" || listed || !t.who ? t.word : `${t.who} ${t.word}`;
    forms.push({ sign, state: "online", who, quiet: who === "not shared", thing: text ? { text, kind: t.kind } : null });
  };
  const kind = thing?.kind;
  if (!senders.length) {
    // No name stands in the list, so the word alone cannot be read as another person's.
    add("not shared", thing, false);
    if (kind === "need") add("not shared", thing, false, "short");
    else if (thing) add("not shared", thing, false, "word");
    if (kind === "good" || kind === "quiet") add("not shared", null, false);
    return forms.find(fits) ?? forms.at(-1);
  }
  // Two names at most. Every strong row is named; the person of the thing is the last name; the others in their order.
  const named = strong.length > 2 ? null : [...strong, ...senders.filter((x) => !x.row)].slice(0, 2);
  const person = thing?.who ? senders.find((x) => x.name === thing.who) : undefined;
  if (named && person && !named.includes(person) && !named.at(-1).row) named[named.length - 1] = person;
  const listed = Boolean(named && person && named.includes(person));
  const shown = named ? [...senders.filter((x) => named.includes(x) && x !== person), ...(listed ? [person] : [])] : [];
  const names = named ? `${shown.map(label).join(", ")}${senders.length > shown.length ? ` +${senders.length - shown.length}` : ""}` : counted(senders);
  add(names, thing, listed);
  if (kind === "good" || kind === "quiet") {
    // A good thing goes first; then the names become a number.
    add(names, null, false);
    if (named) add(counted(senders), null, false);
    return forms.find(fits) ?? forms.at(-1);
  }
  if (!thing) {
    if (named) add(counted(senders), null, false);
    return forms.find(fits) ?? forms.at(-1);
  }
  // What needs the person, and what waits or went wrong, stays: the names become a number, then the thing takes its
  // short form (a need), or loses the name of its person (beside a number, the word alone is nobody else's).
  if (named) add(counted(senders), thing, false);
  add(counted(senders), thing, false, kind === "need" ? "short" : "word");
  const hit = forms.find(fits);
  if (hit) return hit;
  // No form has room: the shortest of them (every one holds the thing and every strong row). "sara always" can be
  // shorter than "1 person (1 always)". The word alone never stands beside names when its person is not one of them.
  if (named && (listed || !thing.who || (kind === "need" && thing.short))) add(names, thing, listed, kind === "need" ? "short" : "word");
  return forms.reduce((a, f) => (signs(barText(f)) < signs(barText(a)) ? f : a), forms.at(-1));
}

/** The line with no color: "peer>● sara · read<link". */
export const barText = (p) => `peer>${p.sign} ${[p.who, p.thing?.text].filter(Boolean).join(" · ")}<link`;

/** The color of the dot, and of a thing that needs the person or waits (amber) or went wrong (red): names of STATUS_COLORS. */
// (A first connection is green, the color of what is good: only a connection that was lost is amber.)
export const BAR_SIGN_COLOR = { online: "online", connecting: "online", lost: "lost", failed: "failed", off: "closed" };
export const BAR_THING_COLOR = { need: "lost", wait: "lost", wrong: "failed" };

/** The line as a terminal shows it. `palette`: STATUS_COLORS.light or .dark; null: no color (the same words). */
export function barLine(model, { palette = null, room = BAR_ROOM } = {}) {
  const p = barParts(model, room);
  if (!palette) return barText(p);
  const dim = (t) => `\x1b[2m${t}\x1b[22m`;
  const thing = p.thing && (BAR_THING_COLOR[p.thing.kind] ? paint(palette[BAR_THING_COLOR[p.thing.kind]], p.thing.text) : p.thing.kind === "quiet" ? dim(p.thing.text) : p.thing.text);
  // The dot is green only for a session that somebody can write to. Online and shared with nobody: gray, as its word.
  const sign = p.state === "online" && p.who === "not shared" ? "closed" : BAR_SIGN_COLOR[p.state];
  return `peer>${paint(palette[sign], p.sign)} ${[p.quiet ? dim(p.who) : p.who, thing].filter(Boolean).join(" · ")}<link`;
}
