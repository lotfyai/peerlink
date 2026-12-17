// peerlink inside Claude Code's own screen: Tab completes commands, contacts and sessions ("peerlink message sa" +
// Tab), and the dot of the mark peer>●<link moves for a second when a message goes out (to the right) or comes in (to
// the left). It reads peerlink's own files on this computer and changes only what the screen shows. Nothing is sent.
import { complete, namesFrom } from "./complete.mjs";

const MINE = /^\/?peerlink\s/i;

let home = null;
let names = null;
let stamp = "";
/** The last Tab: the same key again takes the next row. */
let last = null;

/** The moving dot: how many steps are left, and which way it goes. Two passes, then the mark is still again. */
const GAP = 4;
const STEPS = 2 * (GAP + 1);
let dot = null;
let ticking = null;

/** The mark in peerlink's status line, with the dot in its color. */
const MARK = /(peer>)((?:\x1b\[[0-9;:]*m)*●(?:\x1b\[[0-9;:]*m)*)(<link)/;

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
  if (home === null) home = (await $.env.get("PEERLINK_HOME")) || `${await $.env.get("HOME")}/.peerlink`;
  const now = `${await version($, "contacts.json")}|${await version($, "state.json")}|${await version($, "endpoints.json")}`;
  if (names && now === stamp) return names;
  const contacts = await json($, "contacts.json");
  const state = await json($, "state.json");
  const endpoints = await json($, "endpoints.json");
  const dir = await $.env.get("CLAUDE_PROJECT_DIR");
  names = namesFrom({ contacts, state, endpoints, here: endpoints?.byDir?.[dir ?? ""]?.id });
  stamp = now;
  return names;
}

export const register = (on) => {
  on("session.start", async ($, e, next) => {
    await load($);
    return next(e);
  });

  // The rows under the prompt box while the person types.
  on("prompt.autocomplete", async ($, e, next) => {
    const rest = await next(e);
    const before = e.text.slice(0, e.cursor);
    if (!MINE.test(before)) return rest;
    const r = complete(before, await load($));
    if (!r) return rest;
    // A taken row replaces the token at the cursor; the completed part can start before it (a name of two words) or
    // inside it (after the slash).
    const mine = r.rows
      .map((row) => ({ full: before.slice(0, r.start) + row.text, row }))
      .filter(({ full }) => full.toLowerCase().startsWith(before.slice(0, e.start).toLowerCase()))
      .slice(0, 8)
      .map(({ full, row }) => ({ text: full.slice(e.start), label: row.text.trim(), description: row.about }));
    return { suggestions: [...mine, ...rest.suggestions] };
  });

  on("ui.key", { component: "Prompt", key: "tab" }, async ($, e, next) => {
    if (e.shift || e.ctrl || e.meta) return next(e);
    const box = await $.prompt.read();
    if (!MINE.test(box.text)) return next(e);
    const before = box.text.slice(0, box.cursor);
    const after = box.text.slice(box.cursor);
    // Tab again: the next row. After "sara/" the next step is one of Sara's sessions.
    if (last && last.text === before && !before.endsWith("/")) {
      last.i = (last.i + 1) % last.rows.length;
    } else {
      const r = complete(before, names ?? (await load($)));
      if (!r) return next(e);
      last = { head: before.slice(0, r.start), rows: r.rows, i: 0, text: "" };
    }
    last.text = last.head + last.rows[last.i].text;
    await $.prompt.fill({ text: last.text + after, cursor: last.text.length });
    return {};
  });

  on("prompt.submit", async ($, e, next) => {
    // (A prompt never waits for, or fails because of, a picture.)
    if (/^\s*\/?peerlink\s+(message|reply|task|send|tell)\b/i.test(e.text)) void start($, "out");
    else if (/peerlink: (new message|new webhook event|task) /.test(e.text)) void start($, "in");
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
