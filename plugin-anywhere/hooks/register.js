// peerlink inside Claude Code's own screen: while the person types "/peer ...", a list over the input box shows the
// commands, contacts and sessions (arrow keys, then Enter or Tab: nobody types a name), and the dot of the mark peer>●<link moves for a second when a message goes out (to the right) or comes in (to
// the left). "/peer ..." is a command of Claude Code (and the long form "peerlink ..." + Enter becomes it), so the answer looks
// like an answer (not like "Operation stopped by hook"), and the model never reads it. Where this module does not run (an
// older Claude Code, safe mode), the normal hooks of peerlink answer the long form "peerlink ...".
import { SLASH, answers, complete, hereIn, homeRows, namesFrom, needOf, secret } from "./complete.mjs";
import { AZURE, links, markOf, pieces } from "./paint.mjs";
import { WORDS, linksApart, secretLine, shown, unknownWord } from "./root.mjs";

/** The root as a person can type it in the box: "/peer", and the long word, with a slash or not (root.mjs). */
const R = "(?:\\/?peerlink|\\/peer)";
const MINE = new RegExp(`^${R}\\s`, "i");
/** Another tool's "/peer" (peerlink has "/peerlink" here, or no name at all): not a line of peerlink. */
const theirs = (text) => root !== "peer" && /^\/peer(?:\s|$)/i.test(text);
/**
 * The name of peerlink's command in this Claude Code: "peer"; "peerlink" where another tool has "/peer"; null where both
 * are taken (then only the long word with no sign works, through peerlink's normal hook). undefined: not asked yet.
 */
let root;
/** What peerlink writes into the box in front of the words. */
const box = () => (root ? `/${root} ` : "peerlink ");
/** A line of the box as the command that Claude Code runs. */
const asCommand = (text) => (root ? text.replace(new RegExp(`^${R}(?=\\s|$)`, "i"), `/${root}`) : text.replace(/^\/(?:peerlink|peer)(?=\s|$)/i, "peerlink"));
/** The names that Claude Code gave to peerlink here: the root and its rows. (A row for a session: `direct`.) */
const listed = new Set();
/** Is this name one of peerlink's own commands here (never another tool's "/peer" or "/peer-status")? */
const own = (command) => listed.has(command) || direct.has(command);

let home = null;
let windows = false;
let names = null;
let stamp = "";
/**
 * The open list: `head` (the line before the chosen part), its rows, the chosen row, and whether the person moved in it.
 * `closed`: the text where the person closed it with Esc.
 */
let menu = null;
let closed = null;
/** "/peer" opened the home screen, so peerlink itself wrote into the box: Esc empties it again. */
let opened = false;
const SHOWN = 8;
/** The home screen: the box holds only "/peer ". `everything`: the person chose "All commands" there. */
const HOME = new RegExp(`^${R} +$`, "i");
let everything = false;
/** "online" or "closed" of the sessions that contacts share: asked when the home screen opens, good for half a minute. */
let states = new Map();
let statesAt = 0;
/**
 * A question of peerlink that waits in this session: its rows open as a list over the input box, also over an empty box.
 * The rows come from state.json "picks" (written by the helper: pick.ts withNumbers). `words`: a question whose rows
 * are words to send as they are, not lines of a list (a further kind can set it). A list is good for 10 minutes, as in
 * pick.ts. `endedAt`: questions of that moment or older are over (answered,
 * or the person went on). `dismissedAt`: Esc closed that one; "/peer 2" still answers it. A list that the agent made is
 * never offered here.
 * Over an empty box no row is marked: Enter by habit takes nothing. The first Down (or Up) marks a row; the row that
 * changes the least is the first one.
 */
const OPEN_MS = 10 * 60_000;
let picks = null;
/** A code of a mail waits: for an org or for the username, and the masked address. */
let mailWait = null;
/** A question that is no list of the helper (none yet): { at, then, labels, question, words }. */
let other = null;
let endedAt = 0;
let dismissedAt = 0;

/** No sign of a terminal in a text that another person can have written (a name of a session). */
const clean = (t) =>
  String(t ?? "")
    .replace(/\u001b(?:\[[0-9;:?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|.)?/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .trim();

/** The question that waits in this session now, or null: the newer of a list of rows and another question. */
async function waiting($) {
  const n = await load($);
  let p = n?.me ? picks?.[n.me.id] : null;
  if (!p || p.agent || typeof p.at !== "number" || !Array.isArray(p.then) || !Array.isArray(p.labels) || !p.then.length || p.labels.length !== p.then.length) p = null;
  other = await codeWait($);
  // (The code of a mail waits for its 15 minutes, also past other prompts: "Later" or Esc closes its list.)
  const live = (q) => (q && (q.code ? Date.now() < q.until : q.at > endedAt && Date.now() - q.at < OPEN_MS) ? q : null);
  const a = live(p);
  const b = live(other);
  return a && b ? (b.at >= a.at ? b : a) : (a ?? b);
}

/**
 * The row that the box points to while a question waits: -1 (none yet) on an empty box or "/peer ", the row of a typed
 * number. null: the box is no answer to the question.
 */
function pointed(text, q) {
  // The default row is marked at once: the first one, which by the one order of every list changes nothing ("Not now",
  // "Not yet", "Later", "No: ..."). So Enter at once changes nothing.
  if (text === "" || (HOME.test(text) && !everything)) return 0;
  // (The code of a mail: its digits in the box keep the list over it.)
  if (q.code && DIGITS.test(text)) return 0;
  const n = !q.words && /^\d{1,2}$/.test(text) ? Number(text) : 0;
  return n >= 1 && n <= q.then.length ? n - 1 : null;
}

/** The list of a waiting question: one row for each answer, in the words that the question showed. */
function questionMenu(q, text, i) {
  // (A question with yes or no can have a first row that runs nothing of peerlink: "Not yet", or a prompt for the agent.)
  const first = q.words && q.first && typeof q.first.label === "string" ? [{ then: "", label: clean(q.first.label), first: true, prompt: typeof q.first.prompt === "string" ? q.first.prompt : null }] : [];
  const given = Array.isArray(q.rows) ? q.rows.map((x) => ({ ...x, label: clean(x.label), then: String(x.then ?? "") })) : null;
  const rows = (given ?? [...first, ...q.then.map((then, k) => ({ then: String(then), label: clean(q.labels[k]) }))]).map((x, k) => ({ ...x, n: k + 1, text: String(k + 1), about: "" }));
  return { note: q.note ?? null, text, head: "", rows, exact: false, i, moved: i >= 0, title: clean(q.question) || "Choose one:", front: false, state: null, ask: { at: q.at, words: q.words === true, text: typeof q.text === "string" && q.text.trim() !== "" ? q.text : null } };
}

/** The question ended: its list closes, and it opens no more. */
function endQuestion(at) {
  if (typeof at === "number") endedAt = Math.max(endedAt, at);
  if (menu?.ask) menu = null;
}

/**
 * A line in the box that waits for one more value of the person (a repository, a secret): `text` is the line as the row
 * wrote it, `say` the one line about what to type. It shows over the box while the box starts with that line.
 */
let hint = null;

/**
 * An answer that asks for one more value, with the line to type at its end ("To make it: /peer webhook start
 * github-actions <owner>/<name>"), for the line that the person ran: that line goes back into the box, and the person
 * types only the value. A step for another command never fills the box. null: nothing to fill.
 */
export function refillOf(words, text) {
  const last = String(text ?? "").trimEnd().split("\n").at(-1) ?? "";
  // (A webhook's secret in the wrong form: the line goes back up to the place of the secret, never with it.)
  const m = /(?:^|:\s+)(?:\/peer(?:link)?|peerlink)\s+([^<\n]*?)\s*<[^\n]*$/.exec(last);
  const line = m?.[1]?.trim() ?? "";
  const ran = String(words ?? "").trim().toLowerCase();
  return line && ran && (line.toLowerCase().startsWith(ran) || (/^webhook start \S+/i.test(line) && ran.startsWith(`${line.toLowerCase()} `))) ? `${line} ` : null;
}

/** What the list asks, by the command. */
const ASKS = { message: "Who gets the message?", tell: "Who gets the message?", reply: "Answer whom?", share: "Share this session with whom?", unshare: "Stop sharing this session with whom?", ask: "Ask whom for access?", allow: "Allow whom?", deny: "Deny whom?", send: "Who gets the file?", block: "Block whom?", unblock: "Unblock whom?", remove: "Remove whom?" };

/** The list for the text in the box now (or none), drawn again when it changed. */
async function refresh($) {
  const had = menu;
  const { text, cursor } = await $.prompt.read();
  // A question waits: its rows come first, over an empty box or a number (its row) or the digits of a mail's code. A line
  // that the person types ("/peer yes", "/peer status") is theirs: no waiting list opens over it and takes its keys (the
  // tour: after Esc, the next waiting message's list opened at "/peer" and "/peer yes" + Enter did nothing).
  const q = cursor === text.length && (text === "" || /^\d{1,2}$/.test(text) || DIGITS.test(text)) ? await waiting($) : null;
  const i = q && q.at !== dismissedAt ? pointed(text, q) : null;
  if (i !== null) {
    if (!had?.ask || had.text !== text || had.ask.at !== q.at) menu = questionMenu(q, text, i);
    else if (had.i >= 0 && i < 0) menu = had; // (the row that the person marked stays marked)
    if (menu !== had) $.ui.invalidate("ui.render");
    return;
  }
  if (had?.ask) menu = null;
  if (hint && !text.startsWith(hint.text)) {
    hint = null;
    $.ui.invalidate("ui.render");
  }
  const here = MINE.test(text) && !theirs(text) && cursor === text.length && text !== closed;
  if (!HOME.test(text)) everything = false;
  const front = here && HOME.test(text) && !everything;
  const found = front ? { start: 0, rows: homeRows(await load($), states), exact: false } : here ? complete(text, await load($)) : null;
  if (text !== closed) closed = null;
  if (!found) menu = null;
  else if (!had || had.text !== text) {
    const word = new RegExp(`^${R}\\s+([a-z]+)\\s`, "i").exec(text)?.[1]?.toLowerCase();
    const head = text.slice(0, found.start);
    // A list whose rows run at once ("unshare sara", "allow sara") gets a first row that does nothing: the marked one, so
    // Enter at once changes nothing. Not a list that the person narrowed with letters ("/peer stat": Enter is meant for its
    // row), and not a list whose rows only write into the box (the home rows, "message sara:").
    // (Block and remove are hard to undo: their list keeps "Not now" first also when the person narrowed it with letters,
    // so one Enter never blocks or removes: register.test "Not for what is hard to undo".)
    const hard = new RegExp(`^${R}\\s+(?:block|remove)\\b`, "i").test(text);
    // (Not in "All commands": that list asks nothing, it only shows the commands, and Esc closes it: the owner asked what
    // its "Not now" was for. A row there that acts opens its own list or question, with its own "Not now".)
    const rows = !front && !everything && (found.start >= text.length || hard) && found.rows.some((x) => runsAtOnce(x, head)) ? [{ text: "Not now", about: "", none: true }, ...found.rows] : found.rows;
    menu = { text, head, rows, exact: found.exact, i: 0, moved: false, title: found.title ?? ASKS[word] ?? (word ? "Choose one:" : "All commands"), front, state: front ? await stateOfThis($) : null };
    if (front) void ask4states($);
  }
  if (menu !== had) $.ui.invalidate("ui.render");
}

/** The state of this session, as peerlink's bar has it: online, working, lost, failed, closed; null: no helper yet. */
async function stateOfThis($) {
  if (!names?.me) return null;
  return (await json($, `run/state-${names.me.id}.json`))?.state ?? null;
}

/** Which of the contacts' sessions are online: peerlink asks its server, and the open list then shows it. */
async function ask4states($) {
  if (Date.now() - statesAt < 30_000 || !names?.contacts.some((c) => c.sessions.length)) return;
  statesAt = Date.now();
  try {
    const text = (await answer($, "sessions")) ?? "";
    // (The state word only: "● online", not "● online," of a line that goes on.)
    states = new Map([...text.matchAll(/^ {4}(\S+\/.+?) {3,}([●○] [^\s,;]+)/gm)].map((m) => [m[1].toLowerCase(), m[2]]));
    if (menu?.front) {
      menu = { ...menu, rows: homeRows(await load($), states) };
      $.ui.invalidate("ui.render");
    }
  } catch {
    /* the list has no states */
  }
}

/** The same, after a change of the text: typing never fails because of the list. */
async function follow($) {
  try {
    await refresh($);
    // "/": the sessions may have changed since this window opened.
    const { text } = await $.prompt.read();
    if (text !== box()) opened = false;
    if (text === "/") await slash($);
  } catch {
    menu = null;
  }
}

/** Up or down in the list, round at its ends. */
function step($, by) {
  // (No row marked yet: Down marks the first, Up the last.)
  const i = menu.i < 0 ? (by > 0 ? 0 : menu.rows.length - 1) : (menu.i + by + menu.rows.length) % menu.rows.length;
  menu = { ...menu, i, moved: true };
  $.ui.invalidate("ui.render");
}

/** Put the chosen row into the box; the list for the next part opens by itself. */
async function take($) {
  const row = menu.rows[menu.i];
  // A row of a question: its own words, the line that the row stands for ("/peer share sara always allow"), never its
  // number. (A number answers the newest list of the session, and that can be another one by now: the words of the row
  // that the person saw cannot.) A row that needs a text ("message sara/web:") goes into the box, and the person writes
  // the text after it; a text that the question kept ("Who gets "hi"?") goes with the row.
  if (menu.ask) {
    // A question with yes or no: its words answer the newest question of this session. Is the list still that question?
    // (A newer question replaced it: nothing is sent, and the newer one opens.)
    if (menu.ask.words) {
      const now = await waiting($).catch(() => null);
      if (now?.at !== menu.ask.at) {
        menu = null;
        await refresh($).catch(() => {});
        $.ui.invalidate("ui.render");
        return null;
      }
    }
    // "Not yet": the list closes, and the question stays ("/peer yes #ID" still answers it). A prompt row: the person's
    // own words go to the agent as their prompt.
    // A row that only writes into the box ("Send a new mail": "/peer email "): the person types the rest.
    if (row.fill) {
      menu = null;
      dismissedAt = Math.max(dismissedAt, 0);
      const text = `${box()}${row.then}`;
      await $.prompt.fill({ text, cursor: text.length });
      await refresh($).catch(() => {});
      $.ui.invalidate("ui.render");
      return null;
    }
    // "Later": the list closes and comes back by itself no more; the code still works.
    if (row.stay) {
      dismissedAt = menu.ask.at;
      menu = null;
      $.ui.invalidate("ui.render");
      return null;
    }
    if (row.first) {
      endQuestion(menu.ask.at);
      if (row.prompt) await $.prompt.fill({ text: row.prompt, cursor: row.prompt.length });
      $.ui.invalidate("ui.render");
      return row.prompt ?? null;
    }
    // A row that can get a name (a chat app, a webhook), as in the list of a typed line: the box holds the line, and the
    // person types the name, or presses Enter with none.
    const more = menu.ask.words ? null : needOf(row.then);
    if (more) {
      endQuestion(menu.ask.at);
      const text = `${box()}${row.then} `;
      hint = { text, say: more };
      await $.prompt.fill({ text, cursor: text.length });
      await refresh($).catch(() => {});
      $.ui.invalidate("ui.render");
      return null;
    }
    const kept = !menu.ask.words && row.then.endsWith(":") ? menu.ask.text : null;
    const needs = !menu.ask.words && row.then.endsWith(":") && !kept;
    endQuestion(menu.ask.at);
    const text = needs ? `${box()}${row.then} ` : `${box()}${row.then}${kept ? ` ${kept}` : ""}`;
    await $.prompt.fill({ text, cursor: text.length });
    $.ui.invalidate("ui.render");
    return needs ? null : text;
  }
  if (row.all) {
    everything = true;
    menu = null;
    await refresh($);
    return null;
  }
  // "Not now": the list closes, the box keeps what the person typed, and nothing runs.
  if (row.none) {
    closed = menu.text;
    menu = null;
    $.ui.invalidate("ui.render");
    return null;
  }
  const text = row.say ?? (row.go ? `${box()}${row.go}` : row.line ? `${box()}${row.line}` : menu.head + row.text);
  const runs = row.go && !/\s$/.test(row.go);
  menu = null;
  // (A row that needs one more value: the box says what, until the person sends the line or changes its start.)
  hint = row.need ? { text, say: row.need } : null;
  await $.prompt.fill({ text, cursor: text.length });
  await refresh($);
  $.ui.invalidate("ui.render");
  // Complete: Enter on the row also runs it ("status", "share with ali", "block nogli"). (A list of rows that run has
  // "Not now" first and marked: a row that blocks or removes runs only when the person moved to it: the owner's rule.)
  if (row.go || row.say) return runs ? text : null;
  return (!row.line || row.runs) && !/\s$/.test(text) ? text : null;
}

/** Does Enter on this row of a completion list run a line at once (take), not only write into the box? */
function runsAtOnce(row, head) {
  if (row.all || row.none) return false;
  if (row.go || row.say) return Boolean(row.go && !/\s$/.test(row.go));
  const text = row.line ? `${box()}${row.line}` : head + row.text;
  return (!row.line || row.runs === true) && !/\s$/.test(text);
}

/** The moving dot: how many steps are left, and which way it goes. Two passes, then the mark is still again. */
const GAP = 4;
const STEPS = 2 * (GAP + 1);
let dot = null;
let ticking = null;

/**
 * The mark in peerlink's status line, with the sign in its color: "peer>● sara · read<link" (colors.mjs barLine). The four
 * signs of the bar: ● online, ○ reconnecting, ✗ not connected, – off.
 */
export const MARK = /(peer>)((?:\x1b\[[0-9;:]*m)*[●○✗–](?:\x1b\[[0-9;:]*m)*)((?: [^<\n]{0,400})?<link)/;

/** Nobody wants motion here: a screen reader, Claude Code's own reduced motion, or PEERLINK_MOTION=0. */
async function still($) {
  if ((await $.env.get("PEERLINK_MOTION")) === "0") return true;
  const info = await $.session.info();
  if (info.isScreenReader === true) return true;
  return (await $.config.list()).some((row) => row.key === "prefersReducedMotion" && row.value === true);
}

async function start($, way) {
  try {
    if (!(await still($))) move($, way);
  } catch {
    /* no dot */
  }
}

function move($, way) {
  dot = { way, left: STEPS };
  if (ticking) return;
  ticking = $.clock.every(100, () => {
    if (!dot || --dot.left <= 0) {
      dot = null;
      ticking?.cancel();
      ticking = null;
    }
    $.ui.invalidate("ui.render");
  });
}

async function json($, name) {
  try {
    return JSON.parse(await $.fs.read(`${home}/${name}`));
  } catch {
    return null; // not there yet
  }
}

async function version($, name) {
  try {
    const s = await $.fs.stat(`${home}/${name}`);
    return `${s.size}:${s.mtimeMs ?? s.version ?? ""}`;
  } catch {
    return "-";
  }
}

/** The names, read again only when one of the files changed. */
async function load($) {
  if (home === null) {
    windows = (await $.env.get("OS")) === "Windows_NT";
    home = (await $.env.get("PEERLINK_HOME")) || (windows ? `${await $.env.get("USERPROFILE")}\\.peerlink` : `${await $.env.get("HOME")}/.peerlink`);
  }
  const now = `${await version($, "contacts.json")}|${await version($, "state.json")}|${await version($, "endpoints.json")}`;
  if (names && now === stamp) return names;
  const contacts = await json($, "contacts.json");
  const state = await json($, "state.json");
  picks = state?.picks && typeof state.picks === "object" ? state.picks : null;
  // (Only the masked form of the address is on this computer: "s···@gmail.com".)
  mailWait = typeof state?.org?.open === "number" && typeof state.org.hint === "string" ? { org: true, hint: state.org.hint } : typeof state?.email?.open === "string" ? { org: false, hint: state.email.open } : null;
  const endpoints = await json($, "endpoints.json");
  const env = await $.process.hookEnv();
  names = namesFrom({ contacts, state, endpoints, here: hereIn(endpoints, env.CLAUDE_PROJECT_DIR ?? "", Number(env.CLAUDE_PID)) });
  stamp = now;
  return names;
}

/** Run one line in peerlink's own programs (the same ones as its hooks); the text to show, or null. */
async function answer($, words) {
  if (home === null) await load($);
  const env = { ...(await $.process.hookEnv()), PEERLINK_HOME: home };
  const info = await $.session.info();
  await idleNow($, info).catch(() => {});
  const input = JSON.stringify({ session_id: env.CLAUDE_CODE_SESSION_ID, transcript_path: info.transcriptPath, cwd: env.CLAUDE_PROJECT_DIR, hook_event_name: "UserPromptSubmit", prompt: `peerlink ${words}`.trim(), ...(root ? { peerlink_root: `/${root}` } : {}), peerlink_display: true });
  const init = { env, stdin: input, timeoutMs: 25_000 };
  // A session where peerlink is not loaded yet, then one where it is: exactly one of them answers.
  const plain = /^(?:yes|no)$/i.test(words) ? null : said(await $.process.run(windows ? ["node", `${home}/bin/peerlink-filter.mjs`] : ["sh", `${home}/bin/peerlink-filter`], init));
  if (plain !== null) return plain;
  // ("peerlink yes" is always for peerlink; a plain yes could be for the agent.)
  return said(await $.process.run([...(windows ? ["node", `${home}/bin/peerlink-hook.mjs`] : [`${home}/bin/peerlink-hook`]), "signal.mjs", "UserPromptSubmit"], init));
}

async function stopped($) {
  await $.clock.sleep(500);
  const info = await $.session.info();
  const at = Date.now();
  if (info.state && info.state.status !== "idle") return;
  if (home === null) await load($);
  if (!home) return;
  const env = { ...(await $.process.hookEnv()), PEERLINK_HOME: home };
  // (checked: the session's own state said idle, at that moment. Only that, never a guess, ends the guard of a turn, and
  // only of a turn that started before it: session-app.ts endProven, MF3.)
  const input = JSON.stringify({ session_id: env.CLAUDE_CODE_SESSION_ID, cwd: env.CLAUDE_PROJECT_DIR, hook_event_name: "Notification", notification_type: "idle_prompt", ...(info.state ? { checked: true, at } : {}) });
  await $.process.run([...(windows ? ["node", `${home}/bin/peerlink-hook.mjs`] : [`${home}/bin/peerlink-hook`]), "signal.mjs", "Notification"], { env, stdin: input, timeoutMs: 5000 });
}

/**
 * The person sends a prompt while the session's own state is idle: no turn runs, so it starts a new one. peerlink's helper
 * hears it before the prompt's own hook: only such a proof ends the guard of a turn that another person's text started
 * (session-app.ts endProven). A prompt that is queued while a turn runs sends nothing, and the guard stays.
 */
async function idleNow($, info, e) {
  const at = Date.now();
  // A prompt that Claude Code delivers into a running turn names that turn (turnId); one that starts its own turn from an
  // idle session has none (the mod API, prompt.submit). With the session's own state idle as well (a Claude Code with no
  // turnId at all): the proof for this prompt (S11 of the sixth review).
  if (e?.turnId) return;
  if (!info?.state || info.state.status !== "idle") return;
  if (home === null) await load($);
  if (!home) return;
  const env = { ...(await $.process.hookEnv()), PEERLINK_HOME: home };
  const input = JSON.stringify({ session_id: env.CLAUDE_CODE_SESSION_ID, cwd: env.CLAUDE_PROJECT_DIR, hook_event_name: "PromptIdle", at });
  await $.process.run([...(windows ? ["node", `${home}/bin/peerlink-hook.mjs`] : [`${home}/bin/peerlink-hook`]), "signal.mjs", "PromptIdle"], { env, stdin: input, timeoutMs: 1500 });
}

/** The session's own state became idle (session.state): the helper hears it as a checked idle notification. */
async function idleState($) {
  // (The event gives no moment of the change: the state is read again here, and a turn that started meanwhile drops this
  // idle. The moment is taken after that read, so the helper never counts it for a turn that started before it.)
  const info = await $.session.info();
  const at = Date.now();
  if (info?.state && info.state.status !== "idle") return;
  if (home === null) await load($);
  if (!home) return;
  const env = { ...(await $.process.hookEnv()), PEERLINK_HOME: home };
  const input = JSON.stringify({ session_id: env.CLAUDE_CODE_SESSION_ID, cwd: env.CLAUDE_PROJECT_DIR, hook_event_name: "Notification", notification_type: "idle_prompt", checked: true, at });
  await $.process.run([...(windows ? ["node", `${home}/bin/peerlink-hook.mjs`] : [`${home}/bin/peerlink-hook`]), "signal.mjs", "Notification"], { env, stdin: input, timeoutMs: 5000 });
}

/** idleState, only where Claude Code names the session's own state (an older one has none: then nothing is said). */
async function idleKnown($) {
  const info = await $.session.info();
  if (info?.state?.status === "idle") await idleState($);
}

/** For the model, beside the typed line: else it takes the line as a request that is still open and does it again. */
const DONE = "peerlink handled the /peer command above by itself and showed its answer to the user. It is finished: do not run it, repeat it or speak about it now. When the other side answers later (a line \"peerlink: answer from ...\"), tell the user what the answer says. The user can see peerlink's own answer; you cannot.";

/** The step after the first command in a project (anywhere.ts RECEIVE_LINE; a test compares the two). */
export const RELOAD = "To receive messages in this session: /reload-plugins";
/** peerlink does that step itself, so the answer does not name it. */
const loaded = (text) => text.replace(new RegExp(`\\n *${RELOAD}`), "").replace("peerlink is on in this project now.", "peerlink is on in this project, and in this session.");

/** Claude Code loads the project's peerlink (the same as a typed /reload-plugins), after the answer is on the screen. */
async function reload($) {
  try {
    await $.clock.sleep(300);
    await $.command.run({ command: "reload-plugins" });
  } catch {
    $.ui.log(RELOAD);
  }
}

/** The text for the person in a hook's answer. */
function said(r) {
  try {
    const v = JSON.parse(r.stdout);
    return v.stopReason ?? (v.decision === "block" ? v.reason : null) ?? null;
  } catch {
    return null;
  }
}

/** The slash commands for sessions: name -> the words of the line ("message sara/payments:"). */
let direct = new Map();

async function slash($) {
  if (!root) return;
  const rows = complete("peerlink message ", await load($))?.rows.filter((x) => !x.line) ?? [];
  const next = new Map();
  // At most six rows, in the order of the home screen: an agent's list is no place for twenty names.
  for (const x of rows.slice(0, 6)) {
    const name = `${root}-to-${x.text.replace(/:\s*$/, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}`.slice(0, 64);
    if (name !== `${root}-to-`) next.set(name, { words: `message ${x.text}`, about: `Write to ${x.text.replace(/:\s*$/, "")} (${x.about})` });
  }
  for (const [name, x] of next) {
    if (direct.has(name)) continue;
    try {
      x.off = (await $.command.register({ name, description: x.about, argumentHint: "<text>" })).dispose;
    } catch {
      next.delete(name); // another tool has this one name: the other rows stay
    }
  }
  for (const [name, x] of direct) {
    if (!next.has(name)) await x.off?.();
    else next.get(name).off = x.off;
  }
  direct = next;
}

/**
 * peerlink's names in Claude Code's list: the root, then the rows of every day. Each name has its own try: Claude Code
 * throws for a name that another tool (or Claude Code itself) has, and one taken name must not stop the others.
 * Returns what the person hears at the start, or null.
 */
async function names4list($) {
  if (root !== undefined) return null;
  root = null;
  for (const name of ["peer", "peerlink"]) {
    try {
      await $.command.register({ name, description: "peerlink: write to a person, share this session, see what waits", argumentHint: "<word>" });
      root = name;
      listed.add(name);
      break;
    } catch {
      /* taken: the next name */
    }
  }
  for (const word of root ? Object.keys(SLASH) : []) {
    try {
      await $.command.register({ name: `${root}-${word}`, description: SLASH[word] });
      listed.add(`${root}-${word}`);
    } catch {
      /* this one row is missing; "/peer <word>" still runs */
    }
  }
  await slash($).catch(() => {});
  // For peerlink's other hooks in this Claude Code process (lib.mjs rootHere): their texts name the form that works here.
  try {
    const pid = Number((await $.process.hookEnv()).CLAUDE_PID);
    if (root && pid > 1) await $.fs.write(`${home}/run/mod-${pid}`, `/${root}`);
  } catch {
    /* no run folder yet: every line that this module runs says the root itself */
  }
  if (root === "peerlink") return "another tool has /peer here. Type /peerlink in its place.";
  return root ? null : "other tools have /peer and /peerlink here. Type the word peerlink with no sign: peerlink status";
}

/**
 * An answer whose question opens a list over the box (the owner's rule: no text twice). When the list of a question that
 * this answer made really opens, the answer row keeps only the question and at most one short note: the rows and the
 * key hint are in the list. A question with yes or no keeps what it says (what the yes does, the text of a message that
 * waits): only its hint goes. If the list does not open, the whole text stays, with the hint for the list that can
 * still come.
 */
async function withList($, text, t0) {
  // (The text says the arrow keys nowhere: only the list says them, in its own key line, where it is really there. Until
  // the list opens, the answer keeps its one true next step: "Type its number: /peer 2", "To answer: /peer yes ...".)
  const out = text;
  const q = await waiting($).catch(() => null);
  // (Only the list of a question that this answer made: an older one that still waits leaves this answer whole.)
  if (!q || q.at < t0 - 1000) {
    void offer($);
    return out;
  }
  await offer($);
  if (menu?.ask?.at !== q.at) {
    void offer($);
    return out;
  }
  // (The list is there: the rows and the key line are in it. "Press Enter again" is no answer here, the box is empty.)
  const shown = out.replace(/\n {2}A coding task\? Press Enter again\.(?=\n)/, "").replace("Your yes counts after you read it here: type it again.", "Your yes counts after you read it here: choose Yes again.");
  return q.words ? withoutHint(shown) : questionOnly(shown);
}

/**
 * The key hint of a list, said in the answer: the list itself says it. (The note of a mail's code, "Type the 8 digits here.
 * The code works for 15 minutes.", stays: its 15 minutes are not in the list.)
 */
const HINT_LINE = /^ {2}(?:Type its number|Choose a row|To answer: |To use the code|Type the 8 digits(?! here\. )|To choose one)/;

/** The answer of a list's question as one row: the question, and at most one short note. */
export function questionOnly(text) {
  const [head = "", ...rest] = String(text).split("\n");
  const note = rest.find((l) => /^ {2}\S/.test(l) && !HINT_LINE.test(l) && l.length <= 78);
  return note ? `${head}\n\n${note}` : head;
}

/** A question with yes or no, or a message that waits: all that it says, without the hint line. */
export function withoutHint(text) {
  return String(text)
    .split("\n")
    .filter((l) => !HINT_LINE.test(l))
    .join("\n")
    .replace(/\n+$/, "");
}

/**
 * A message that waits for its picture (Claude Code writes the picture's record right after the command): peerlink sends
 * it a moment later. Its result shows here by itself, as a row of its own: the person types nothing.
 */
async function showLater($, id) {
  for (let i = 0; i < 8; i++) {
    try {
      await $.clock.sleep(i === 0 ? 700 : 1500);
      const t = await answer($, "result");
      if (t && t.trim()) {
        // The row that said "Sending" says the result now: one row, in peerlink's own form, as a normal message.
        if (id) {
          placed.set(id, t.trim());
          $.ui.invalidate("ui.render");
        } else $.ui.log(t.trim().split("\n").map((l) => l.trim()).filter(Boolean).join(" · "));
        return;
      }
    } catch {
      return;
    }
  }
}

/** After an answer: the list of the question that waits opens, once Claude Code emptied the box. */
async function offer($) {
  try {
    await $.clock.sleep(60);
    closed = null;
    await refresh($);
  } catch {
    /* no list: the number still works */
  }
}

/**
 * A question came by itself (a message that waits for the person's yes, shown by peerlink's hook): its list is not open
 * yet over the empty box. The first Up or Down opens it, and marks a row.
 */
async function waitsHere($) {
  try {
    if ((await $.prompt.read()).text !== "") return false;
    await refresh($);
    return Boolean(menu?.ask);
  } catch {
    return false;
  }
}

/** Later, after a hook of this prompt showed a question: its list opens over the empty box. */
async function soon($) {
  try {
    await $.clock.sleep(1500);
    if ((await $.prompt.read()).text === "") await refresh($);
  } catch {
    /* no list: the words still work */
  }
}

/** The line is not complete yet: it goes back into the box, with the list open. */
async function ask($, words) {
  await $.clock.sleep(60);
  closed = null;
  opened = words === "";
  const text = `${box()}${words}`;
  await $.prompt.fill({ text, cursor: text.length });
  await refresh($);
}

/** Run a line that must not be in the conversation, and show the answer as a notice of the screen (never sent to the model). */
async function quietly($, words) {
  // "one moment…" only while it runs: in peerlink's line under the box, never as a row of its own.
  try {
    $.ui.status("peerlink: one moment…");
  } catch {
    /* no line */
  }
  // One row at the end of the conversation, drawn as every answer of peerlink (the mark, then the text): display only,
  // the model and the transcript file never read it. It says "one moment…", and the answer takes its place.
  const id = `peerlink-private-${++placedNo}`;
  placed.set(id, null);
  let row = false;
  try {
    // Called, never read: Claude Code refuses a module that reads a method of $ as a value (also "typeof" and "?.").
    await $.ui.place({ id });
    row = true;
  } catch {
    row = false;
  }
  const t0 = Date.now();
  let text = (await privately($, words)).replace(/\n{3,}/g, "\n\n");
  // (The code waits now: its list over the box says how to give it, and the row says it only once.)
  const plain = text;
  text = await withList($, text, t0);
  // A webhook with a name that waits for its secret now: the line goes back into the box, and the person pastes the secret.
  const again = text === plain ? refillOf(words, text) : null;
  if (again) void ask($, again);
  try {
    $.ui.status(undefined);
  } catch {
    /* no line */
  }
  // (An older Claude Code with no such row: one notice with the whole answer.)
  if (row) placed.set(id, text);
  else {
    placed.delete(id);
    $.ui.log(text);
  }
  $.ui.invalidate("ui.render");
}

/** The rows that quietly() placed: their text (null: the answer did not come yet). */
const placed = new Map();
let placedNo = 0;

/** An answer of peerlink as Claude Code shows it after a "/peer" line: the mark and the head, then the indented lines. */
function answerTree(h, { Box, Text, Link }, text, columns) {
  const [head = "", ...lines] = String(text).replace(/^peerlink(?:-anywhere)?: /, "").split("\n");
  // (A Claude Code without the link element draws the words of the link.)
  const draw = (parts) => links(parts).map(([t, style, href]) => (href && Link ? h(Link, { href }, h(Text, style, t)) : style ? h(Text, style, t) : t));
  // A link or a secret that does not fit stands alone at the left edge (linksApart), every other line 2 signs from it.
  const own = new Set(lines);
  const edge = (l) => /^\S/.test(l) && (!own.has(l) || /^https?:/.test(l));
  const room = (Number.isInteger(columns) && columns > 20 ? columns : 80) - 3;
  const body = linksApart(lines.join("\n"), room).split("\n");
  const { sign, color, line } = markOf(head);
  // (The head inside the mark, its parts with " · " as the bar shows them: "peer>● shop · shared with nobody<link". The owner:
  // "the name and anything should be inside peer ... link, not outside".)
  const head1 = pieces(line, true).map(([t, style]) => (t === "   " && style === null ? [" · ", { dimColor: true }] : [t, style]));
  return h(
    Box,
    { flexDirection: "column" },
    h(Box, { paddingLeft: 2 }, h(Text, null, h(Text, { bold: true }, "peer>"), h(Text, { color }, sign), " ", ...draw(head1), h(Text, { bold: true }, "<link"))),
    ...(lines.length ? body : []).map((l) => (edge(l) ? h(Text, null, ...draw(pieces(l))) : h(Box, { paddingLeft: 2 }, h(Text, null, ...draw(pieces(l)))))),
  );
}

/** The answer to a private line (an address, a code). Never "did not answer ... doctor": a slow helper is said plainly. */
async function privately($, words) {
  let text = null;
  try {
    text = await answer($, words);
  } catch {
    /* said below */
  }
  if (text?.includes(RELOAD)) {
    text = loaded(text);
    void reload($);
  }
  return text ?? "○ One moment: peerlink is busy\n\n  Type it again in a moment.";
}

/**
 * A mail address, the code from a mail, or a webhook's signing secret is a private line (complete.mjs secret): it never
 * goes into the conversation, the transcript file or the model. No command and no prompt runs: the box empties, and the
 * answer is one row of its own (quietly).
 */
/** A line of only the digits of a code, as a person types it ("4821 7730", "4821-7730", Arabic digits too). */
const DIGITS = /^[\s\d\u0660-\u0669\u06f0-\u06f9-]{1,40}$/u;
const isCode = (t) => DIGITS.test(t) && (t.match(/[\d\u0660-\u0669\u06f0-\u06f9]/gu) ?? []).length === 8 && (t.match(/-/g) ?? []).length <= 1;

/** Run a private line: as a command with words that hide it, or (no name of peerlink here) as one notice. */
async function runHidden($, e, next, words) {
  menu = null;
  await $.prompt.fill({ text: "" });
  void quietly($, words);
  return {};
}

/** How long a mail's code waits (15 minutes): the hook knows it by the same file (lib.mjs codeWaits, org.ts markCodeOpen). */
const CODE_MS = 15 * 60_000;
let codeUntil = 0;
/**
 * The code of a mail waits for this account: a question over the empty box, "Code from the mail to s···@gmail.com",
 * with "Type the 8 digits and press Enter", and two rows. null: no code waits.
 */
async function codeWait($) {
  let until = 0;
  try {
    until = Number(String(await $.fs.read(`${home}/run/code-open`)).trim()) || 0;
  } catch {
    until = 0;
  }
  const now = Date.now();
  if (!(until > now && until < now + CODE_MS + 60_000)) return null;
  const org = mailWait?.org === true;
  if (until !== codeUntil) {
    codeUntil = until;
    void codeEnds($, until);
  }
  return {
    code: true,
    at: until - CODE_MS,
    until,
    words: true,
    question: clean(`Code from the mail${mailWait?.hint ? ` to ${mailWait.hint}` : ""}`),
    note: "Type the 8 digits and press Enter",
    then: [],
    labels: [],
    rows: [
      { label: "Later", then: "", stay: true },
      { label: "Send a new mail", then: org ? "org " : "email ", fill: true },
    ],
  };
}

/** After its 15 minutes the code's wait ends with one line (the code was not used). */
async function codeEnds($, until) {
  try {
    await $.clock.sleep(Math.max(0, until - Date.now()) + 500);
    let openNow = 0;
    try {
      openNow = Number(String(await $.fs.read(`${home}/run/code-open`)).trim()) || 0;
    } catch {
      openNow = 0;
    }
    if (openNow !== until) return;
    if (menu?.ask?.at === until - CODE_MS) menu = null;
    $.ui.log(`The code from the mail does not work any more. For a new mail: ${box()}${mailWait?.org ? "org" : "email"} <your address>`);
    $.ui.invalidate("ui.render");
  } catch {
    /* no line */
  }
}

/** The home screen: this session, what waits, whom to write to, and what to do. One row is chosen. */
function front(h, Box, Text, m, n, maxRows = 40) {
  const quiet = (t) => h(Text, { dimColor: true }, t);
  const shared = n?.me?.shared ?? [];
  const mark = { online: ["●", "success"], working: ["◐", "suggestion"], connecting: ["○", "success"], lost: ["○", "warning"], failed: ["✗", "error"], closed: ["–", "inactive"] }[m.state] ?? ["●", AZURE];
  const word = { connecting: "connecting", lost: "reconnecting", failed: "not connected", closed: "closed", working: "working" }[m.state];
  // (Everything of the session inside the mark, as the bar shows it: "peer>● shop · shared with sara<link": the owner.)
  const dot = quiet(" · ");
  const top = h(
    Text,
    null,
    h(Text, { bold: true }, "peer>"),
    h(Text, { color: mark[1] }, mark[0]),
    " ",
    ...(n?.me ? [h(Text, { bold: true }, n.me.name), dot] : []),
    ...(word ? [word, dot] : []),
    ...(shared.length ? [quiet("shared with "), `${shared.slice(0, 3).join(", ")}${shared.length > 3 ? ` +${shared.length - 3}` : ""}`] : [quiet("not shared")]),
    h(Text, { bold: true }, "<link"),
  );
  const wide = Math.max(...m.rows.filter((x) => x.about).map((x) => x.text.length), 12) + 3;
  const from = [...new Set((n?.waits ?? []).filter(Boolean))];
  const parts = [[top], ...(n?.waits?.length ? [[h(Text, null, `  ${n.waits.length} new message${n.waits.length === 1 ? "" : "s"}${from.length ? ` from ${from.slice(0, 2).join(" and ")}` : ""}`)]] : [])];
  let group = null;
  m.rows.forEach((x, i) => {
    if (x.group !== group) parts.push([quiet(`  ${x.group}`)]);
    group = x.group;
    const here = i === m.i;
    const style = here ? { color: AZURE, bold: true } : x.group === "Actions" ? null : { bold: true };
    const state = /^([●○]) (.*)$/.exec(x.about);
    parts.at(-1).push(h(Text, null, h(Text, style, `${here ? "❯" : " "} ${x.about ? x.text.padEnd(wide) : x.text}`), ...(state ? [h(Text, { color: state[1] === "●" ? "success" : "inactive" }, state[1]), ` ${state[2]}`] : x.about ? [quiet(x.about)] : [])));
  });
  parts.push([quiet("  ↑ ↓ choose   Enter open   Esc close")]);
  // A low window: no empty lines, then no groups of their own.
  const rows = parts.reduce((k, p) => k + p.length, 0);
  const airy = rows + parts.length - 1 <= maxRows;
  return h(Box, { flexDirection: "column", paddingLeft: 2, marginTop: 1 }, ...parts.flatMap((p, i) => [...(airy && i ? [h(Text, null, " ")] : []), ...p]));
}

/** The list of a question: its words, then one row for each answer, with its number. */
function question(h, Box, Text, m) {
  const from = Math.max(0, Math.min(m.i - SHOWN + 1, m.rows.length - SHOWN));
  const rows = m.rows.slice(from, from + SHOWN);
  const wide = String(m.rows.length).length;
  // (Yes or no: the rows are words, with no numbers: a number never answers such a question.)
  const num = (x) => (m.ask?.words ? "" : `${String(x.n).padStart(wide)}  `);
  return h(
    Box,
    { flexDirection: "column", paddingLeft: 2, marginTop: 1 },
    h(Text, { bold: true }, m.title),
    ...(m.note ? [h(Text, { dimColor: true }, m.note)] : []),
    ...rows.map((x) => {
      const here = x.n - 1 === m.i;
      return h(Text, here ? { color: AZURE, bold: true } : null, `${here ? "❯" : " "} ${num(x)}${x.label}`);
    }),
    h(Text, { dimColor: true }, `↑ ↓ choose   Enter select   Esc close${m.rows.length > SHOWN ? `   ${m.i + 1} of ${m.rows.length}` : ""}`),
  );
}

export const register = (on) => {
  on("session.start", async ($, e, next) => {
    await load($);
    // The helper's word "working" follows the session's own state: a window that is idle now has no turn that runs.
    void idleKnown($).catch(() => {});
    try {
      const line = await names4list($);
      if (line) $.ui.log(`peerlink: ${line}`);
    } catch {
      /* no list: "peerlink ..." goes through peerlink's normal hook */
    }
    return next(e);
  });

  // "peerlink status" + Enter is "/peer status". (Not with a paste in it: the box holds only its place.)
  on("ui.key", { component: "Prompt", key: "return" }, async ($, e, next) => {
    if (e.shift || e.ctrl || e.meta) return next(e);
    const { text } = await $.prompt.read();
    if (theirs(text.trim())) return next(e);
    // The person typed the answer itself ("/peer yes", "/peer no #ID", "/peer not now"): it runs as typed, whatever list is
    // open (the tour: after Esc on a waiting message's list, "/peer yes" + Enter did nothing).
    if (new RegExp(`^${R}\\s+(?:yes|no|not\\s+now)(?:\\s+#?[0-9A-Za-z]{4,30})?$`, "i").test(text.trim())) {
      menu = null;
      $.ui.invalidate("ui.render");
      return next(e);
    }
    // A question's list with no row marked: Enter does what it does with no list (nothing, in an empty box).
    // The 8 digits of a mail's code while one waits: never a prompt for the model (the hook's rule, lib.mjs codeWaits).
    if (isCode(text.trim()) && (await codeWait($).catch(() => null))) return runHidden($, e, next, text.trim());
    // The secret of a service alone, while a webhook waits for it: the line that gives it, never a prompt for the model.
    const given = /^\S{24,230}$/.test(text.trim()) ? secretLine(text, await $.fs.read(`${home}/run/secret-open`).catch(() => null)) : null;
    if (given) return runHidden($, e, next, given);
    // A private line (a mail address, a code, a webhook's secret) before any list: it never runs as a row or a prompt.
    const early = new RegExp(`^${R}(?:\\s+|-(?=email\\s))([\\s\\S]+)$`, "i").exec(text.trim())?.[1];
    if (early && secret(early) && !theirs(text.trim())) return runHidden($, e, next, early);
    if (menu?.ask && menu.i < 0) return next(e);
    // The list is open: Enter takes the row. (A name that is complete already runs, if the person did not move.)
    if (menu?.text === text && (menu.moved || !menu.exact)) {
      const ready = await take($);
      if (!ready) return {};
      menu = null;
      await $.prompt.fill({ text: asCommand(ready) });
      return next(e);
    }
    const line = text.trim();
    // A command with no name yet: the list opens, nothing runs.
    if (new RegExp(`^peerlink$|^${R}\\s+(?:message|msg|tell|reply|share(?:\\s+with)?|unshare|ask|allow|deny|send|block|unblock|remove|webhook\\s+start)$`, "i").test(line)) {
      const open = `${line} `;
      if (complete(open, await load($))) {
        closed = null;
        await $.prompt.fill({ text: open, cursor: open.length });
        await refresh($);
        return {};
      }
    }
    // A mail address or its code never goes into the conversation: no command, no prompt, only a line for the person.
    const hidden = new RegExp(`^${R}(?:\\s+|-(?=email\\s))([\\s\\S]+)$`, "i").exec(line)?.[1] ?? (isCode(line) && (await codeWait($).catch(() => null)) ? line : null);
    if (hidden && secret(hidden)) return runHidden($, e, next, hidden);
    // (The long word with no sign, and the line of an invite as a person pastes it: "peer accept https://peerlink-cli.com/i/#...".)
    const mine = /^(?:peerlink|peer(?=\s+accept\s+https:\/\/peerlink-cli\.com\/i\/\S))(?:\s+([\s\S]+))?$/i.exec(line);
    // (A plain "yes" is no line of peerlink: a question of peerlink names its answer, "/peer yes".)
    const words = mine ? (mine[1] ?? "") : null;
    // (A pasted picture in a line of peerlink that sends: peerlink sends the picture itself (pictures.ts). With another word the
    // line goes to the model, which sees the picture.)
    const picture = /\[Image #\d/.test(text) && !/^(?:message|tell|reply|send|file)\b/i.test(words ?? "");
    if (words === null || !answers(words) || /\[Pasted text #\d/.test(text) || picture) return next(e);
    // (No name of peerlink in the list here: the long word goes on as a prompt, and peerlink's normal hook takes it.)
    if (!root) return next(e);
    await $.prompt.fill({ text: asCommand(`peerlink ${words}`.trim()) });
    return next(e);
  });

  on("command.run", { command: /^peer(?:link)?(?:-|$)/ }, async ($, e, next) => {
    // (Another tool's "/peer", where peerlink has "/peerlink": not ours.)
    if (!own(e.command)) return next(e);
    // Only the person's own Enter in this window runs a peerlink line here: a scheduled task, a channel, another session,
    // the SDK or another plugin can send "/peer ..." too, and none of them is the person (S3 of the fifth review).
    if (e.origin?.kind !== "composer") return { text: "✗ Not done\n\n  peerlink runs this only when you type it in this window." };
    const row = direct.get(e.command)?.words ?? e.command.slice(root.length + 1);
    // (One root word typed two times, "/peer peer message ...": the command once. lib.mjs oneRoot.)
    const words = `${row.trim()} ${e.args.trim()}`.trim().replace(/^(?:peer|peerlink)\s+(?=(?:message|msg|tell|reply|send|file|share|unshare|status|help|invite|accept|inbox|sessions|email|org|block|unblock|remove|rename|mcp|webhooks?|yes|no|\d)\b)/i, (all) => (row.trim() ? all : ""));
    // Chosen in the slash list, and something is missing (who, what): the box gets the line, the list opens.
    if (!words || /^(?:message|reply|send|share(?: with)?|unshare|ask|accept|rename|webhook start)$/i.test(words) || (direct.has(e.command) && !e.args.trim())) {
      // Nobody to choose yet (no contact, no other session of the person): the one step there is, not an empty box.
      const known = /^(?:message|send|unshare|ask)$/i.test(words) ? await load($).catch(() => null) : null;
      if (known && !(known.contacts?.length) && !(known.own?.length) && !(known.chats?.length))
        return { text: shown("✗ No contact yet\n\n  To connect with a person: peerlink invite", box().trim()), context: [DONE], isTextDisplayOnly: true };
      void ask($, !words ? "" : `${words} `);
      // (What the box asks for: a row only where the list has rows for it.)
      const rows = !words || complete(`${box()}${words} `, await load($).catch(() => names) ?? { contacts: [], own: [], agents: {}, chats: [] });
      const what = direct.has(e.command) ? "Type your text" : rows ? "Choose a row" : /^accept$/i.test(words) ? "Paste the invite link" : /^rename$/i.test(words) ? "Type the new name" : /^(?:message|reply)$/i.test(words) ? "Type a name and your text" : "Type a name";
      return { text: `${what}, then press Enter`, context: [DONE], isTextDisplayOnly: true };
    }
    if (/^(?:message|reply|send|tell)\b/i.test(words)) void start($, "out");
    // Every line of the person answers, or goes past, the question that waited.
    endQuestion((await waiting($).catch(() => null))?.at);
    const t0 = Date.now();
    // (The helper thinks that a turn runs, and the session's own state is idle: it hears that first. An older version
    // left "working" behind after a /peer line that it did not know.)
    if ((await stateOfThis($).catch(() => null)) === "working") await idleKnown($).catch(() => {});
    let text = null;
    // (A private line: never "did not answer ... doctor"; a slow helper is said plainly. privately)
    if (secret(words)) text = await privately($, words);
    else
      try {
        text = await answer($, words);
      } catch {
        text = "✗ peerlink did not answer\n\n  To check it, in a terminal: peerlink doctor";
      }
    // A message that waits for its picture: its result comes by itself a moment later (showLater), not at the next prompt.
    if (text && /^○ Sending with the picture/.test(text)) {
      text = text.replace(/\n\n {2}The result shows at your next prompt\.?\s*$/, "");
      // One row that changes: "Sending" now, the result a moment later. The command itself shows no text of its own.
      const id = `peerlink-private-${++placedNo}`;
      placed.set(id, text);
      let row = false;
      try {
        await $.ui.place({ id });
        row = true;
      } catch {
        placed.delete(id);
      }
      void showLater($, row ? id : null);
      if (row) return { context: [DONE], isTextDisplayOnly: true };
    }
    // The answer is a new question: its list opens over the empty box, and the answer says so.
    hint = null;
    if (text && (await waiting($).catch(() => null))) text = await withList($, text, t0);
    else {
      // An answer that waits for one more value: the line so far goes back into the box.
      const again = refillOf(words, text);
      if (again) void ask($, again);
    }
    // Turned on in this project just now: peerlink does the one step that is left.
    if (text?.includes(RELOAD)) {
      text = loaded(text);
      void reload($);
    }
    // (No answer of its own here for a running turn: peerlink's helper answers each line itself, also while the agent works
    // (a message is kept and goes when the turn ends). A line with no answer is a word that peerlink does not know.)
    // (A word that peerlink knows, with more words than it takes: "/peer status xyz", "/peer doctor now".)
    const w0 = (words.split(/\s/)[0] ?? "").toLowerCase().slice(0, 24);
    // (A typo: the nearest command, "Did you mean: peerlink status", as for every other agent: root.mjs unknownWord.)
    // ("stop" alone is no command: its one form is "stop work". Never a step that is the same line again: the tour.)
    const unknown =
      w0 === "stop"
        ? "✗ Not done\n\n  To stop the background work: peerlink stop work"
        : WORDS.includes(w0)
          ? `✗ peerlink ${w0} takes no more words\n\n  To do it: peerlink ${w0}`
          : unknownWord(w0, words.split(/\s/).slice(1).join(" "));
    return { text: text ?? shown(unknown, box().trim()), context: [DONE], isTextDisplayOnly: true };
  });

  // The list opens and changes while the person types.
  on("prompt.edit", async ($, e, next) => {
    const r = await next(e);
    await follow($);
    return r;
  });
  on("prompt.change", async ($, e, next) => {
    const r = await next(e);
    await follow($);
    return r;
  });

  on("ui.key", { component: "Prompt", key: "up" }, async ($, e, next) => {
    if (e.shift || e.ctrl || e.meta) return next(e);
    // (A list that came by itself opens with this key, its default row marked; the next key moves.)
    if (!menu) return (await waitsHere($)) ? {} : next(e);
    step($, -1);
    return {};
  });
  on("ui.key", { component: "Prompt", key: "down" }, async ($, e, next) => {
    if (e.shift || e.ctrl || e.meta) return next(e);
    if (!menu) return (await waitsHere($)) ? {} : next(e);
    step($, 1);
    return {};
  });

  on("ui.key", { component: "Prompt", key: "tab" }, async ($, e, next) => {
    if (!menu || e.shift || e.ctrl || e.meta) return next(e);
    if (menu.ask && menu.i < 0) return {};
    await take($);
    return {};
  });

  on("ui.key", { component: "Prompt", key: "escape" }, async ($, e, next) => {
    if (!menu) return next(e);
    // (A question stays open: "/peer 2" still answers it. Only its list does not come back by itself.)
    if (menu.ask) dismissedAt = menu.ask.at;
    const empty = opened && menu.front;
    closed = empty ? null : menu.text;
    menu = null;
    opened = false;
    if (empty) await $.prompt.fill({ text: "" });
    $.ui.invalidate("ui.render");
    return {};
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (!menu && hint && !e.props.hasSurvey) {
      const { Box, Text } = $.ui.resolve(e);
      return h(Box, { flexDirection: "column", paddingLeft: 2, marginTop: 1 }, h(Text, { dimColor: true }, hint.say));
    }
    if (!menu || e.props.hasSurvey) return next(e);
    const { Box, Text } = $.ui.resolve(e);
    if (menu.front) return front(h, Box, Text, menu, names, e.props.maxRows);
    if (menu.ask) return question(h, Box, Text, menu);
    const from = Math.max(0, Math.min(menu.i - SHOWN + 1, menu.rows.length - SHOWN));
    const rows = menu.rows.slice(from, from + SHOWN);
    const wide = Math.max(...rows.map((x) => x.text.trim().replace(/:$/, "").length)) + 3;
    return h(
      Box,
      // (One empty line above: the list never touches the text over it.)
      { flexDirection: "column", paddingLeft: 2, marginTop: 1 },
      h(Text, { bold: true }, menu.title),
      ...rows.map((x, n) => {
        const here = from + n === menu.i;
        return h(Text, null, h(Text, here ? { color: AZURE, bold: true } : null, `${here ? "❯" : " "} ${x.text.trim().replace(/:$/, "").padEnd(wide)}`), h(Text, { dimColor: true }, x.about));
      }),
      h(Text, { dimColor: true }, `↑ ↓ choose   Enter select   Esc close${menu.rows.length > SHOWN ? `   ${menu.i + 1} of ${menu.rows.length}` : ""}`),
    );
  });

  // A private line's answer (quietly): one row, drawn as every answer of peerlink.
  on("ui.render", { component: "Placed" }, async ($, e, next) => {
    if (!placed.has(e.props?.id)) return next(e);
    return answerTree(h, $.ui.resolve(e), placed.get(e.props.id) ?? "○ one moment…", e.viewport?.columns);
  });

  // peerlink's answer in the transcript: the mark, the text, and what to type in blue.
  on("ui.render", { component: "CommandOutput", props: { command: /^peer(?:link)?(?:-|$)/ } }, async ($, e, next) => {
    if (e.props.isErrored || !own(e.props.command)) return next(e);
    return answerTree(h, $.ui.resolve(e), e.props.text, e.viewport?.columns);
  });

  // Esc before the first word of an answer: Claude Code puts the prompt back into the box, runs no hook and writes nothing
  // into its record. So the helper hears it here, as "the session waits for the person". (Every later stop is in the record.
  // "session.*": a Claude Code that does not know session.stop stays quiet.)
  on("session.*", async ($, e, next) => {
    if (e.isTurnRunning === true) void stopped($).catch(() => {});
    return next(e);
  });

  // Claude Code says when the session becomes idle: no turn and no background agent runs ("busy" while one runs, also
  // when a Stop hook keeps the agent working; "waiting" while a question or a permission waits on the person). For
  // peerlink's guard that is the proof that the turn ended (session-app.ts endProven), at the moment it ended.
  on("session.state", async ($, e, next) => {
    if (e?.status === "idle") void idleState($).catch(() => {});
    // (A question that a hook showed meanwhile: its list opens over the empty box.)
    if (!menu) void soon($);
    return next(e);
  });

  on("prompt.submit", async ($, e, next) => {
    // The session's own state for peerlink's guard, before the prompt's hook runs (idleNow).
    await idleNow($, await $.session.info(), e).catch(() => {});
    // A prompt (not a slash command: command.run took that one already): the conversation went on, the question is over.
    if (!e?.command) endQuestion((await waiting($).catch(() => null))?.at);
    // (A prompt never waits for, or fails because of, a picture.)
    if (new RegExp(`^\\s*${R}\\s+(message|msg|reply|send|tell)\\b`, "i").test(e.text)) void start($, "out");
    else if (/peerlink: (new message|question|new webhook event) /.test(e.text)) {
      void start($, "in");
      // (Its hook can show a message that waits for the person's yes: the list of that question.)
      void soon($);
    }
    return next(e);
  });

  on("ui.render", { component: "StatusLine" }, async ($, e, next) => {
    const text = e.props.text;
    if (!dot || !text) return next(e);
    const step = (STEPS - dot.left) % (GAP + 1);
    const at = dot.way === "out" ? step : GAP - step;
    return next({ ...e, props: { ...e.props, text: text.replace(MARK, (_, l, d, r) => `${l}${" ".repeat(at)}${d}${" ".repeat(GAP - at)}${r}`) } });
  });
};
