// peerlink inside Claude Code's own screen: while the person types "peerlink ...", a list over the input box shows the
// commands, contacts and sessions (arrow keys, then Enter or Tab: nobody types a name), and the dot of the mark peer>●<link moves for a second when a message goes out (to the right) or comes in (to
// the left). And "peerlink ..." + Enter runs as a command of Claude Code, so the answer looks like an answer (not like
// "Operation stopped by hook"), and the model never reads it. Where this module does not run (VS Code, an older
// Claude Code), the normal hooks of peerlink answer.
import { answers, complete, hereIn, namesFrom, secret } from "./complete.mjs";

const MINE = /^\/?peerlink\s/i;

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
const SHOWN = 8;
/** What the list asks, by the command. */
const ASKS = { message: "Who gets the message?", tell: "Who gets the message?", reply: "Answer whom?", task: "Who gets the task?", share: "Share this session with whom?", unshare: "Stop sharing this session with whom?", ask: "Ask whom for access?", allow: "Allow whom?", deny: "Deny whom?", send: "Who gets the file?", block: "Block whom?", unblock: "Unblock whom?", remove: "Remove whom?" };

/** The list for the text in the box now (or none), drawn again when it changed. */
async function refresh($) {
  const had = menu;
  const { text, cursor } = await $.prompt.read();
  const found = MINE.test(text) && cursor === text.length && text !== closed ? complete(text, await load($)) : null;
  if (text !== closed) closed = null;
  if (!found) menu = null;
  else if (!had || had.text !== text) {
    const word = /^\/?peerlink\s+([a-z]+)\s/i.exec(text)?.[1]?.toLowerCase();
    menu = { text, head: text.slice(0, found.start), rows: found.rows, exact: found.exact, i: 0, moved: false, title: ASKS[word] ?? (word ? "Choose one:" : "What do you want to do?") };
  }
  if (menu !== had) $.ui.invalidate("ui.render");
}

/** The same, after a change of the text: typing never fails because of the list. */
async function follow($) {
  try {
    await refresh($);
    // "/": the sessions may have changed since this window opened.
    if ((await $.prompt.read()).text === "/") await slash($);
  } catch {
    menu = null;
  }
}

/** Up or down in the list, round at its ends. */
function step($, by) {
  menu = { ...menu, i: (menu.i + by + menu.rows.length) % menu.rows.length, moved: true };
  $.ui.invalidate("ui.render");
}

/** Put the chosen row into the box; the list for the next part opens by itself. */
async function take($) {
  const row = menu.rows[menu.i];
  const text = row.line ? `peerlink ${row.line}` : menu.head + row.text;
  menu = null;
  await $.prompt.fill({ text, cursor: text.length });
  await refresh($);
  $.ui.invalidate("ui.render");
  // Complete, and easy to undo: Enter on the row also runs it ("status", "share with ali").
  return !row.line && !/\s$/.test(text) && !/^\/?peerlink\s+(?:block|remove)\b/i.test(text) ? text : null;
}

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
  if (home === null) {
    windows = (await $.env.get("OS")) === "Windows_NT";
    home = (await $.env.get("PEERLINK_HOME")) || (windows ? `${await $.env.get("USERPROFILE")}\\.peerlink` : `${await $.env.get("HOME")}/.peerlink`);
  }
  const now = `${await version($, "contacts.json")}|${await version($, "state.json")}|${await version($, "endpoints.json")}`;
  if (names && now === stamp) return names;
  const contacts = await json($, "contacts.json");
  const state = await json($, "state.json");
  const endpoints = await json($, "endpoints.json");
  const env = await $.process.hookEnv();
  names = namesFrom({ contacts, state, endpoints, here: hereIn(endpoints, env.CLAUDE_PROJECT_DIR ?? "", Number(env.CLAUDE_PID)) });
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
  const plain = /^(?:yes|no)$/i.test(words) ? null : said(await $.process.run(windows ? ["node", `${home}/bin/peerlink-filter.mjs`] : ["sh", `${home}/bin/peerlink-filter`], init));
  if (plain !== null) return plain;
  // ("peerlink yes" is always for peerlink; a plain yes could be for the agent.)
  return said(await $.process.run([...(windows ? ["node", `${home}/bin/peerlink-hook.mjs`] : [`${home}/bin/peerlink-hook`]), "signal.mjs", "UserPromptSubmit"], init));
}

/** For the model, beside the typed line: else it takes the line as a request that is still open and does it again. */
const DONE = "peerlink handled the /peerlink command above by itself and showed its answer to the user. It is finished: do not run it, repeat it or speak about it. The user can see the answer; you cannot.";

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

/** "/pe" in Claude Code's own list: every command, and every session to write to, is a slash command of its own. */
const SLASH = { message: "Send a message: choose who gets it", sessions: "All sessions that are shared with you", status: "This session, contacts, last messages", invite: "Connect with a person: make an invite link", username: "Your username: see it, choose it", uninvite: "Take an invite link back", email: "Check a mail address for your username", accept: "Use an invite link", share: "Let a contact write to this session", unshare: "Stop that", ask: "Ask a contact for access to a session", requests: "Who asks for access", reply: "Answer the last message", task: "Give a contact's agent a task", send: "Send a file", files: "Files that you sent and got", tasks: "Tasks that you sent and got", rename: "Name this session", mcp: "Let Claude, ChatGPT or another chat app ask this session", webhook: "Let a service wake this session (GitHub, Stripe, a script)", help: "All commands" };
/** The slash commands for sessions: name -> the words of the line ("message sara/payments:"). */
let direct = new Map();

async function slash($) {
  const rows = complete("peerlink message ", await load($))?.rows.filter((x) => !x.line) ?? [];
  const next = new Map();
  for (const x of rows.slice(0, 20)) {
    const name = `peerlink-to-${x.text.replace(/:\s*$/, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}`.slice(0, 64);
    if (name !== "peerlink-to-") next.set(name, { words: `message ${x.text}`, about: `Write to ${x.text.replace(/:\s*$/, "")} (${x.about})` });
  }
  for (const [name, x] of next) if (!direct.has(name)) x.off = (await $.command.register({ name, description: x.about, argumentHint: "<text>" })).dispose;
  for (const [name, x] of direct) {
    if (!next.has(name)) await x.off?.();
    else next.get(name).off = x.off;
  }
  direct = next;
}

/** The line is not complete yet: it goes back into the box, with the list open. */
async function ask($, words) {
  await $.clock.sleep(60);
  closed = null;
  const text = `peerlink ${words}`;
  await $.prompt.fill({ text, cursor: text.length });
  await refresh($);
}

/** Run a line that must not be in the conversation, and show the answer as a notice of the screen (never sent to the model). */
async function quietly($, words) {
  $.ui.log("peerlink: one moment…");
  let text = null;
  try {
    text = await answer($, words);
  } catch {
    /* said below */
  }
  if (text?.includes(RELOAD)) {
    text = text.replace(new RegExp(`\\n?${RELOAD}`), "");
    void reload($);
  }
  for (const line of (text ?? "peerlink did not answer. To check it, run in a terminal: peerlink doctor").split("\n")) $.ui.log(`peerlink: ${line}`);
}

export const register = (on) => {
  on("session.start", async ($, e, next) => {
    await load($);
    try {
      await $.command.register({ name: "peerlink", description: "All peerlink commands, in a list", argumentHint: "<command>" });
      for (const name of Object.keys(SLASH)) await $.command.register({ name: `peerlink-${name}`, description: SLASH[name] });
      await slash($);
    } catch {
      /* a name is taken: "peerlink ..." goes through peerlink's normal hook */
    }
    return next(e);
  });

  // "peerlink status" + Enter is "/peerlink status". (Not with a paste in it: the box holds only its place.)
  on("ui.key", { component: "Prompt", key: "return" }, async ($, e, next) => {
    if (e.shift || e.ctrl || e.meta) return next(e);
    const { text } = await $.prompt.read();
    // The list is open: Enter takes the row. (A name that is complete already runs, if the person did not move.)
    if (menu?.text === text && (menu.moved || !menu.exact)) {
      const ready = await take($);
      if (!ready) return {};
      menu = null;
      await $.prompt.fill({ text: ready.replace(/^\/?peerlink/i, "/peerlink") });
      return next(e);
    }
    const line = text.trim();
    // A command with no name yet: the list opens, nothing runs.
    if (/^peerlink$|^peerlink\s+(?:message|tell|reply|task|share(?:\s+with)?|unshare|ask|allow|deny|send|block|unblock|remove|webhook\s+start)$/i.test(line)) {
      const open = `${line.replace(/^(peerlink\s+share)$/i, "$1 with")} `;
      if (complete(open, await load($))) {
        closed = null;
        await $.prompt.fill({ text: open, cursor: open.length });
        await refresh($);
        return {};
      }
    }
    // A mail address or its code never goes into the conversation: no command, no prompt, only a line for the person.
    const hidden = /^\/?peerlink(?:\s+|-(?=email\s))([\s\S]+)$/i.exec(line)?.[1];
    if (hidden && secret(hidden)) {
      await $.prompt.fill({ text: "" });
      void quietly($, hidden);
      return {};
    }
    const mine = /^peerlink(?:\s+([\s\S]+))?$/i.exec(line);
    const words = mine ? (mine[1] ?? "") : asked && /^(?:yes|no)$/i.test(line) ? line : null;
    if (words === null || !answers(words) || /\[(?:Pasted text|Image) #\d/.test(text)) return next(e);
    await $.prompt.fill({ text: `/peerlink ${words}`.trim() });
    return next(e);
  });

  on("command.run", { command: /^peerlink(?:-|$)/ }, async ($, e, next) => {
    const own = direct.get(e.command)?.words ?? e.command.slice("peerlink-".length);
    const words = `${own.trim()} ${e.args.trim()}`.trim();
    // Chosen in the slash list, and something is missing (who, what): the box gets the line, the list opens.
    if (!words || /^(?:message|reply|task|send|share(?: with)?|unshare|ask|accept|rename|webhook start)$/i.test(words) || (direct.has(e.command) && !e.args.trim())) {
      void ask($, !words ? "" : `${words === "share" ? "share with" : words} `);
      return { text: direct.has(e.command) ? "Type your text, then press Enter." : "Choose in the list, then press Enter.", context: [DONE], isTextDisplayOnly: true };
    }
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
    return { text: text ?? `peerlink does not know "${words.split(/\s/)[0]}".\nTo see all commands, type: peerlink help`, context: [DONE], isTextDisplayOnly: true };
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
    if (!menu || e.shift || e.ctrl || e.meta) return next(e);
    step($, -1);
    return {};
  });
  on("ui.key", { component: "Prompt", key: "down" }, async ($, e, next) => {
    if (!menu || e.shift || e.ctrl || e.meta) return next(e);
    step($, 1);
    return {};
  });

  on("ui.key", { component: "Prompt", key: "tab" }, async ($, e, next) => {
    if (!menu || e.shift || e.ctrl || e.meta) return next(e);
    await take($);
    return {};
  });

  on("ui.key", { component: "Prompt", key: "escape" }, async ($, e, next) => {
    if (!menu) return next(e);
    closed = menu.text;
    menu = null;
    $.ui.invalidate("ui.render");
    return {};
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (!menu || e.props.hasSurvey) return next(e);
    const { Box, Text } = $.ui.resolve(e);
    const from = Math.max(0, Math.min(menu.i - SHOWN + 1, menu.rows.length - SHOWN));
    const rows = menu.rows.slice(from, from + SHOWN);
    const wide = Math.max(...rows.map((x) => x.text.trim().replace(/:$/, "").length)) + 3;
    return h(
      Box,
      { flexDirection: "column", paddingLeft: 2 },
      h(Text, { bold: true }, menu.title),
      ...rows.map((x, n) => {
        const here = from + n === menu.i;
        return h(Text, null, h(Text, here ? { color: AZURE, bold: true } : null, `${here ? "●" : " "} ${x.text.trim().replace(/:$/, "").padEnd(wide)}`), h(Text, { dimColor: true }, x.about));
      }),
      h(Text, { dimColor: true }, `↑ ↓ choose · Enter select · Esc close${menu.rows.length > SHOWN ? ` · ${menu.i + 1} of ${menu.rows.length}` : ""}`),
    );
  });

  // peerlink's answer in the transcript: the mark, the text, and what to type in blue.
  on("ui.render", { component: "CommandOutput", props: { command: /^peerlink(?:-|$)/ } }, async ($, e, next) => {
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
    else if (/peerlink: (new message|question|new webhook event|task) /.test(e.text)) void start($, "in");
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
