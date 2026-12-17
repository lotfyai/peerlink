// peerlink inside Claude Code's own screen: Tab completes commands, contacts and sessions ("peerlink message sa" +
// Tab), and the dot of the mark peer>●<link moves for a second when a message goes out (to the right) or comes in (to
// the left). And "peerlink ..." + Enter runs as a command of Claude Code, so the answer looks like an answer (not like
// "Operation stopped by hook"), and the model never reads it. Where this module does not run (VS Code, an older
// Claude Code), the normal hooks of peerlink answer.
import { answers, complete, namesFrom } from "./complete.mjs";

const MINE = /^\/?peerlink\s/i;

let home = null;
let names = null;
let stamp = "";
/** The last Tab: the same key again takes the next row. */
let last = null;

const AZURE = "#1D7CF2";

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

/** peerlink's last answer was a question ("Send it? (yes or no)"): a typed yes or no is for peerlink. */
let asked = false;

/** Run one line in peerlink's own programs (the same ones as its hooks); the text to show, or null. */
async function answer($, words) {
  if (home === null) await load($);
  const env = { ...(await $.process.hookEnv()), PEERLINK_HOME: home };
  const info = await $.session.info();
  const input = JSON.stringify({ session_id: env.CLAUDE_CODE_SESSION_ID, transcript_path: info.transcriptPath, cwd: env.CLAUDE_PROJECT_DIR, hook_event_name: "UserPromptSubmit", prompt: `peerlink ${words}`.trim() });
  const init = { env, stdin: input, timeoutMs: 25_000 };
  // A session where peerlink is not loaded yet, then one where it is: exactly one of them answers.
  const plain = /^(?:yes|no)$/i.test(words) ? null : said(await $.process.run(["sh", `${home}/bin/peerlink-filter`], init));
  if (plain !== null) return plain;
  const yes = /^(?:yes|no)$/i.test(words) ? JSON.stringify({ ...JSON.parse(input), prompt: words }) : input;
  return said(await $.process.run([`${home}/bin/peerlink-hook`, "signal.mjs", "UserPromptSubmit"], { ...init, stdin: yes }));
}

/** The step after the first command in a project (anywhere.ts RECEIVE_LINE). */
const RELOAD = "To receive messages in this session, type: /reload-plugins";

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

export const register = (on) => {
  on("session.start", async ($, e, next) => {
    await load($);
    try {
      await $.command.register({ name: "peerlink", description: "Message other coding sessions: invite, message, share, status", argumentHint: "<command>" });
    } catch {
      /* the name is taken: "peerlink ..." goes through peerlink's normal hook */
    }
    return next(e);
  });

  // "peerlink status" + Enter is "/peerlink status". (Not with a paste in it: the box holds only its place.)
  on("ui.key", { component: "Prompt", key: "return" }, async ($, e, next) => {
    if (e.shift || e.ctrl || e.meta) return next(e);
    const { text } = await $.prompt.read();
    const line = text.trim();
    const mine = /^peerlink(?:\s+([\s\S]+))?$/i.exec(line);
    const words = mine ? (mine[1] ?? "") : asked && /^(?:yes|no)$/i.test(line) ? line : null;
    if (words === null || !answers(words) || /\[(?:Pasted text|Image) #\d/.test(text)) return next(e);
    await $.prompt.fill({ text: `/peerlink ${words}`.trim() });
    return next(e);
  });

  on("command.run", { command: "peerlink" }, async ($, e, next) => {
    const words = e.args.trim();
    if (/^(?:message|reply|task|send|tell)\b/i.test(words)) void start($, "out");
    let text = null;
    try {
      text = await answer($, words);
    } catch {
      text = "peerlink did not answer.\nTo check it, run in a terminal: peerlink doctor";
    }
    // Turned on in this project just now: peerlink does the one step that is left.
    if (text?.includes(RELOAD)) {
      text = text.replace("in this project now.", "in this project and in this session now.").replace(new RegExp(`\\n?${RELOAD}`), "");
      void reload($);
    }
    asked = /\(yes or no\)\s*$/.test(text ?? "");
    // For the person only: what another person wrote never reaches the model this way.
    return { text: text ?? `peerlink does not know "${words.split(/\s/)[0]}".\nTo see all commands, type: peerlink help`, isTextDisplayOnly: true };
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

  // peerlink's answer in the transcript: the mark, the text, and what to type in blue.
  on("ui.render", { component: "CommandOutput", props: { command: "peerlink" } }, async ($, e, next) => {
    if (e.props.isErrored) return next(e);
    const { Box, Text } = $.ui.resolve(e);
    const lines = e.props.text.replace(/^peerlink(?:-anywhere)?: /, "").split("\n");
    const row = (line) => {
      const m = /^(.*?\b(?:type(?: there| in it| one of them)?|run|line): )(.+)$/i.exec(line) ?? /^()(\s*peerlink (?:accept|message|invite|share|ask) \S.*)$/.exec(line);
      return m ? h(Text, null, m[1], h(Text, { color: AZURE }, m[2])) : h(Text, null, line || " ");
    };
    return h(Box, { flexDirection: "column", paddingLeft: 2 }, h(Text, null, h(Text, { bold: true }, "peer>"), h(Text, { color: AZURE }, "●"), h(Text, { bold: true }, "<link")), ...lines.map(row));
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
