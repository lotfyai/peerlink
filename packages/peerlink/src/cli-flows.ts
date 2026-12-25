// The terminal screens of `peerlink setup`, `doctor`, `uninstall`, `invite` and `status`.
// In a terminal: header, step counter, one question per screen, spinners, one next command at the end.
// In scripts (stdout or stdin not a terminal): one plain line, as before.
import { screen, screenKind } from "./screen-gate.ts";
import path from "node:path";
import { readdirSync } from "node:fs";
import { peerlinkHome } from "./fsutil.ts";
import { sodiumReady } from "@peerlink/protocol/sodium";
import { AGENT_NAMES, autoAgents, disconnectAgents, doctor, setup, uninstall, type SetupAgent } from "./setup.ts";
import { loadsItself } from "./anywhere.ts";
import { askLine, askWhyLeave, chooseRow, chooseYes, wrap, bold, cmd, confirm, dim, green, header, interactive, line, paintAnswer, red, step, stepTitle, yellow } from "./ui.ts";
import { askMissing, withNumbers } from "./pick.ts";
import { questionRows } from "./yesno.ts";
import { ANSWER_WORDS, answer, done, failed, type Entry } from "./say.ts";
import { peerName } from "./app.ts";
import { clearLines, receivedHome } from "../../../plugin/hooks/lib.mjs";
import { SessionApp } from "./session-app.ts";
import { runCommand } from "./command.ts";
import { loadIdentity, loginName } from "./identity.ts";
import { loadState } from "./store.ts";
import { emailCode, emailNow, emailReport, emailStart } from "./email.ts";
import { FOR_EVER, claimUsername, fetchUsername, neverChanges, usernameProblem, type Username } from "./usernames.ts";
import { usernameLike, usernameOf } from "@peerlink/protocol";
import { localStays, orgAtSetup, orgScreen } from "./org-terminal.ts";
import type { OrgIo } from "./org.ts";
import { TEST_BUILD } from "./test-build.ts";
import { SETUP_LINE } from "./version.ts";

const AGENT_IDS: SetupAgent[] = ["claude-code", "codex", "antigravity", "opencode"];

/** peerlink has no account on this computer: what happened, and the one line that fixes it. */
export const NOT_SET_UP = `peerlink is not set up on this computer yet\n\n  To set it up: ${SETUP_LINE}`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

const OPTION_EXAMPLE: Record<string, string> = {
  "--agent": "--agent codex",
  "--relay": "--relay https://<server>",
  "--username": "--username sara",
  "--name": "--name Sara",
};

/**
 * The options of a command in one form ("--name=x" becomes "--name x"). An unknown option or a missing value
 * stops the command before it does anything: one line, and null.
 */
export function options(command: string, args: string[], valued: string[], switches: string[]): string[] | null {
  const out: string[] = [];
  const bad = (why: string): null => {
    process.stdout.write(`${why} To see all options: npx -y peerlink-cli help\n`);
    process.exitCode = 1;
    return null;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (eq < 0 && switches.includes(name)) {
      out.push(name);
      continue;
    }
    if (!valued.includes(name)) return bad(`peerlink ${command} does not know "${a}".`);
    const value = eq > 0 ? a.slice(eq + 1) : args[++i];
    if (!value?.trim() || (eq < 0 && value.startsWith("--"))) return bad(`${name} needs a value, for example: ${OPTION_EXAMPLE[name] ?? name}.`);
    out.push(name, value);
  }
  return out;
}

/** --agent claude-code,opencode (or repeated). null: not given. false: a bad value (message printed). */
function agentsFlag(args: string[]): SetupAgent[] | null | false {
  const vals: string[] = [];
  // Names people type for the same agent.
  const ALIAS: Record<string, string> = { claude: "claude-code", claudecode: "claude-code", agy: "antigravity", "antigravity-cli": "antigravity" };
  for (let i = 0; i < args.length; i++)
    if (args[i] === "--agent" && args[i + 1]) vals.push(...args[i + 1]!.split(",").map((v) => ALIAS[v.trim().toLowerCase()] ?? v.trim().toLowerCase()));
  if (!vals.length) return null;
  for (const v of vals) {
    if (!AGENT_IDS.includes(v as SetupAgent)) {
      process.stdout.write(`${/^gemini/.test(v) ? "peerlink does not work in Gemini CLI any more. Use Antigravity CLI" : `Unknown agent "${v}"`}. Use: --agent claude-code, codex, antigravity or opencode\n`);
      process.exitCode = 1;
      return false;
    }
  }
  return [...new Set(vals as SetupAgent[])];
}

/** The problems that stop setup. Several: each on its own lines, what is wrong and then the one command. */
function failScreen(compact: ReturnType<typeof step> | undefined, text: string): void {
  if (!text.includes("\n")) {
    if (compact) return compact.fail(text);
    return wrap(text, 74).forEach((l, i) => line(i ? `  ${l}` : `${red("✗")} ${l}`));
  }
  compact?.clear();
  for (const [n, problem] of text.split("\n\n").entries()) {
    const [what = "", ...todo] = problem.split("\n");
    if (n) line();
    wrap(what, 74).forEach((l, i) => line(i ? `  ${l}` : `${red("✗")} ${l}`));
    for (const t of todo) wrap(t, 74).forEach((l) => line(`  ${l}`));
  }
}

export async function runSetup(typed: string[]): Promise<void> {
  const args = options("setup", typed, ["--agent", "--relay", "--username", "--name"], ["--no-anywhere", "--yes", "-y"]);
  if (!args) return;
  const tty = interactive();
  const name = flag(args, "name") === undefined ? undefined : peerName(flag(args, "name"), "");
  if (name === "") {
    process.stdout.write("--name needs letters or digits and cannot start with \"peerlink\". For example: --name Sara\n");
    process.exitCode = 1;
    return;
  }
  const wantedName = flag(args, "username");
  const wrong = wantedName === undefined ? null : usernameProblem(wantedName);
  if (wrong) {
    process.stdout.write(`${wrong.problem}${wrong.like ? ` Use: --username ${wrong.like}` : ""}\n`);
    process.exitCode = 1;
    return;
  }
  let agents = agentsFlag(args);
  if (agents === false) return;
  if (tty) {
    header();
    if (agents) stepTitle(1, 3, "Your coding agents");
    else line();
  }
  // No --agent: every agent that is installed, with no question (owner decision, 2026-12-16). peerlink does nothing in
  // them until the person types a peerlink command there.
  let compact: ReturnType<typeof step> | undefined;
  let found: Awaited<ReturnType<typeof autoAgents>> | undefined;
  // Ctrl+C: a clean line, and the way to finish (setup repairs what is half done).
  const stopped = () => {
    process.stdout.write(`${tty ? "\r\x1b[2K  " : ""}Setup stopped before its end\n\n  To finish it: ${SETUP_LINE}\n`);
    process.exit(130);
  };
  process.once("SIGINT", stopped);
  if (!agents) {
    compact = tty ? step("Getting peerlink ready…", { logo: true }) : undefined;
    const auto = (found = await autoAgents());
    if (!auto.agents.length) {
      // Two problems: each on its own lines, first what is wrong, then the one command.
      const msg = auto.old.length > 1 ? auto.old.map((o) => o.replace(". Run: ", ".\n  Run: ")).join("\n\n") : auto.old.length ? auto.old[0]! : "peerlink found no coding agent on this computer";
      // (A short line, then the one step. Installed, but not found: docs/GUIDE.md.)
      const fix = auto.old.length ? [] : ["It works in Claude Code, Codex, Antigravity CLI and OpenCode.", `To set up after you install one: ${SETUP_LINE}`];
      if (tty) {
        failScreen(compact, msg);
        if (fix.length) {
          line();
          for (const l of fix) line(l);
        }
        line();
      } else process.stdout.write(`${fix.length ? `${msg}. ${fix.join(" ")}` : msg}\n`);
      process.exitCode = 1;
      return;
    }
    agents = auto.agents;
  }
  // Claude Code first: its `peerlink` command is the next step on the last screen.
  agents.sort((a, b) => AGENT_IDS.indexOf(a) - AGENT_IDS.indexOf(b));
  if (tty && !compact) {
    line(`${green("✓")} Using ${agents.map((a) => AGENT_NAMES[a]).join(", ")}.`);
    stepTitle(2, 3, "Setting up");
  }
  const r = await setup({ relay: flag(args, "relay"), name, agents, compact, anywhere: !args.includes("--no-anywhere"), versions: found?.versions });
  process.off("SIGINT", stopped);
  // An agent that is too old was left out while the other one works: say it.
  const warnings = [...(found?.old ?? []).map((o) => `${o}. Then run setup again.`), ...(r.warnings ?? [])];
  if (r.ok && tty) compact?.clear();
  const before = r.ok ? await loadState().catch(() => null) : null;
  const username = r.ok ? await chooseUsername(wantedName, tty) : { lines: [] };
  // One line after the username: the work mail address (Enter keeps Individual). Setup's own work is complete before it,
  // and it never fails because of this step. Only at the setup that chose the username (a second setup does not ask again),
  // or while a code of an org mail still waits. Not with --username (a script).
  if (r.ok && tty && wantedName === undefined && username.name && (!before?.username || before.org?.open)) {
    if (await orgAtSetup(terminalIo(), tty)) line();
  }
  // A server with no usernames, and nobody chose the name that contacts see.
  const notes = [...(r.notes ?? []), ...username.lines, ...(r.nameIsLogin && username.name === undefined && !username.lines.length ? [`Your contacts see the name "${r.name}". To change it: peerlink setup --name <name>`] : [])];
  // peerlink commands in every Claude Code and Codex session: added in setup's main step (no question).
  const filterOn = r.anywhere?.installed ?? [];
  if (!r.ok) {
    if (tty) {
      // The one-line screen: stop its spinner with the failure (else the process never ends).
      if (compact) {
        failScreen(compact, r.line.replace(r.fix ?? "", "").trimEnd());
        r.shown = true;
      }
      if (!r.shown) failScreen(undefined, r.line.replace(r.fix ?? "", "").trimEnd());
      line();
      for (const l of wrap(r.fix ?? "")) line(l);
      line();
    } else process.stdout.write(`${r.line}\n`);
    process.exitCode = 1;
    return;
  }
  if (!tty) {
    // Without the prompt filter, peerlink cannot turn itself on in a project: say what works instead.
    const inSessions = r.line.startsWith("Ready. In any ") && !filterOn.length && !(r.agents ?? []).some((a) => a === "antigravity" || a === "opencode");
    const again = args.includes("--no-anywhere") ? "run setup again without --no-anywhere" : "run setup again";
    const text = !inSessions ? r.line : `Ready in the terminal: peerlink invite. For your coding sessions too, ${again}.`;
    const extra = r.anywhere?.lines ?? [];
    process.stdout.write(`${text}\n${extra.length ? `${extra.join(" ")}\n` : ""}`);
    for (const w of [...warnings, ...notes]) process.stdout.write(`${w}\n`);
    if (r.tab) process.stdout.write(`For the Tab key in zsh, add this line at the end of ${r.tab.file}: ${r.tab.line}\n`);
    return;
  }
  // The screen says only: it is ready, and what to type next. (Everything else is in "peerlink status", "peerlink whoami"
  // and the README.) Every agent starts with its own command.
  const all = r.agents ?? agents;
  const start = r.start ?? "peerlink";
  const show = (text: string) => paintAnswer(text, { withMark: false }).split("\n").forEach((l) => line(l));
  // What works comes first ("Ready"), then what is left to fix, each with "!" and its one command: never a red cross
  // beside "Ready".
  const fixes = [...warnings, ...(r.anywhere?.lines ?? [])];
  const ready = done(`Ready${username.name ? `, ${username.name}` : ""}`);
  const main = all.filter((a) => a === "claude-code" || a === "codex" || a === "antigravity" || a === "opencode");
  // (Antigravity and OpenCode know peerlink's commands through peerlink's own plugin there, with no prompt filter.)
  const own = all.includes("antigravity") || all.includes("opencode");
  const slash = filterOn.includes("claude-code") || own;
  if (main.length && (filterOn.length || own)) {
    const claude = found?.versions["claude-code"];
    const reload = filterOn.includes("claude-code") && (!claude || loadsItself(claude.split(".").map(Number)));
    show(
      answer(ready, {
        groups: [
          {
            title: "In your coding session, type",
            // The word in front (root.mjs): "/peer"; Codex keeps "/" for its own commands, so there it is "$peerlink".
            rows: [
              [`${slash ? "/peer" : "$peerlink"} invite`, "connect with a person"],
              [`${slash ? "/peer" : "$peerlink"} accept <link>`, "you got an invite link"],
              [slash ? "/peer" : "$peerlink", "all commands, in a list"],
              ...(slash && filterOn.includes("codex") ? [["$peerlink invite", "the same, where your agent refuses /peer"] as Entry] : []),
            ],
          },
          // A person whose friends do not have peerlink yet: the first message goes to their own second agent, with no invite.
          // (That one is not on yet? Then the answer to this line names the steps.)
          ...(filterOn.includes("claude-code") ? [{ title: "Nobody to invite yet? Try it alone", rows: [(filterOn.includes("codex") ? ["/peer message codex: hello", "from one agent to the other"] : ["/peer message claude: hello", "from one window to another"]) as Entry] }] : []),
        ],
        notes: [reload ? "A session that is open already: type /reload-plugins in it first." : "A session that is open already: open the same conversation again."],
      }),
    );
  } else if (main.length) {
    // Without the prompt filter, peerlink cannot turn itself on in a project.
    show(answer(ready, { groups: [{ title: "In the terminal, type", rows: [[`${start} invite`, "connect with a person"], [`${start} accept <link>`, "you got an invite link"]] }], notes: ["Your coding sessions do not know peerlink commands. To add them, run setup again."] }));
  }
  line();
  for (const x of fixes) {
    // The one command at the end goes on a line of its own, so that it is never cut in two.
    const at = x.toLowerCase().lastIndexOf("run: ");
    const command = at > 0 ? x.slice(at + 5).trim() : "";
    const alone = command && !/\.\s/.test(command) && command.length <= 72;
    // A path stands on a line of its own: its length (other on every computer) never decides where the sentence breaks, so
    // the notice looks the same on every system.
    const text = alone ? x.slice(0, at + 4) : x;
    const p = /(?:^|\s)((?:[A-Za-z]:\\|\/)\S+)/.exec(text);
    const path1 = p?.[1] ?? "";
    const start = p ? p.index + p[0].length - path1.length : 0;
    const parts = p ? [text.slice(0, start).trimEnd(), path1, text.slice(start + path1.length).trimStart()] : [text];
    parts
      .flatMap((part, k) => (p && k === 1 ? [part] : part ? wrap(part, 74) : []))
      .forEach((l, i) => line(i ? `  ${l}` : `${yellow("!")} ${l}`));
    if (alone) line(`  ${cmd(command.replace(/\.$/, ""))}`);
  }
  if (fixes.length) line();
  if (r.tab) {
    line(`For the Tab key in zsh, add this line at the end of ${r.tab.file}:`);
    line(`  ${cmd(r.tab.line)}`);
    line();
  }
  for (const n of notes) for (const l of wrap(n)) line(dim(l));
}

/**
 * The username, the last step of setup: the one from --username, or one question in a terminal. Nothing for a
 * person who has one, and on a server with no usernames.
 */
async function chooseUsername(wanted: string | undefined, tty: boolean): Promise<{ name?: Username; lines: string[] }> {
  const id = await loadIdentity();
  if (!id?.relay) return { lines: [] };
  const now = await fetchUsername(id).catch(() => null);
  const later = { name: null, lines: ["No username yet. To choose one before your first invite: peerlink username <name>"] };
  if (!now) return { lines: wanted === undefined ? [] : ["The server did not answer: no username yet. To choose one: peerlink username <name>"] };
  if (now.name === undefined) return { lines: [] };
  if (wanted !== undefined && now.name !== wanted.toLowerCase().replace(/^@/, "")) {
    if (now.name) return { name: now.name, lines: [`${neverChanges(now.name)} (--username ${wanted})`] };
    const r = await claimUsername(id, wanted);
    if ("name" in r) return { name: r.name, lines: [] };
    process.exitCode = 1;
    return { name: now.name, lines: [`${r.problem} To choose one: peerlink username <name>`] };
  }
  if (now.name) return { name: now.name, lines: [] };
  if (!tty) return later;
  line("Choose your username. People see it when you invite them.");
  line(FOR_EVER);
  let suggestion = usernameLike(loginName()) ?? "";
  for (let i = 0; i < 5; i++) {
    const typed = await askLine("Username:", suggestion);
    if (!typed) return later;
    // A typing mistake would stay for ever: the person looks at the name one time.
    const name = usernameOf(typed);
    // (Enter is No, as in `peerlink username`: a choice for ever needs a typed yes. Audit B-B2.)
    // (A real terminal: two rows, "No" first and marked. Elsewhere the typed question, as before.)
    if (name && !(await chooseYes(`Take "${name}" for ever?`, ["No: choose another name", `Yes: take "${name}" for ever`], async () => /^(?:y|yes)$/i.test((await askLine(`Take "${name}" for ever? (yes or no)`, "no")) ?? "no")))) {
      suggestion = "";
      continue;
    }
    const r = await claimUsername(id, typed);
    if ("name" in r) {
      line();
      return { name: r.name, lines: [] };
    }
    for (const l of wrap(r.problem)) line(l);
    if (!r.again) return later;
    // The nearest correct form is taken with Enter, never in silence.
    suggestion = r.like ?? "";
  }
  return later;
}


export async function runDoctor(typed: string[]): Promise<void> {
  const args = options("doctor", typed, ["--agent"], []);
  if (!args) return;
  const agents = agentsFlag(args);
  if (agents === false) return;
  const tty = interactive();
  if (tty) {
    header();
    line();
  }
  const s = step("Checking peerlink…");
  const checks = await doctor(agents ? { agents } : {});
  const bad = checks.filter((c) => !c.ok);
  if (!tty) {
    for (const c of checks) process.stdout.write(c.ok ? `ok    ${c.name}\n` : `FIX   ${c.name}: ${c.fix}\n`);
  } else {
    s.clear();
    // Short (the owner's rule for every screen): all good is one line; else only the problems, and the first one's fix.
    if (!bad.length) line(`${green("✓")} ${bold("Everything works")} (${checks.length} checks)`);
    else {
      for (const c of bad) line(`${red("✗")} ${c.name}`);
      line();
      for (const l of wrap(`To fix it: ${bad[0]!.fix}`)) line(l);
    }
    line();
  }
  if (bad.length) process.exitCode = 1;
}

export async function runUninstall(typed: string[]): Promise<void> {
  const args = options("uninstall", typed, ["--agent"], ["--yes", "-y", "--local", "--forget"]);
  if (!args) return;
  // It ends what could give the username back one day: an agent's shell or a script must not say it for the person.
  if (args.includes("--forget") && !(process.stdin.isTTY && process.stdout.isTTY) && !(TEST_BUILD && process.env.PEERLINK_TEST_TTY === "1")) {
    process.stderr.write("--forget is for a person: run it in your own terminal. Nothing was removed.\n");
    process.exitCode = 2;
    return;
  }
  const tty = interactive();
  const only = agentsFlag(args);
  if (only === false) return;
  if (only) {
    const names = only.map((a) => AGENT_NAMES[a]).join(" and ");
    const d = await disconnectAgents(only);
    const head = `peerlink is disconnected from ${names}`;
    const note = "Your account and contacts stay. Close the open sessions there.";
    if (tty && d.ok) {
      line();
      paintAnswer(answer(done(head), { notes: [note] }), { withMark: false }).split("\n").forEach((l) => line(l));
      line();
    }
    const text = [d.ok && !tty ? `${head}. ${note}` : "", ...d.lines, ...d.notes].filter(Boolean);
    for (const t of text) {
      if (tty) for (const l of wrap(t)) line(l);
      else process.stdout.write(`${t}\n`);
    }
    if (!d.ok) process.exitCode = 1;
    return;
  }
  const yes = args.includes("--yes") || args.includes("-y");
  if (!yes) {
    if (!tty) {
      process.stdout.write("This removes your keys, contacts and messages. To do it: peerlink uninstall --yes\n");
      process.exitCode = 1;
      return;
    }
    header();
    line();
    const saved = await loadState().catch(() => null);
    const username = saved?.username;
    const email = Boolean(saved?.email?.hint);
    // A question that deletes: what goes, and what can never come back (each fact on its own line).
    const inbox = receivedHome();
    let files = false;
    try {
      files = readdirSync(inbox).some((f) => !f.startsWith("."));
    } catch {
      /* no inbox: nothing to copy */
    }
    const lines = [
      "This removes your keys, contacts and messages from this computer.",
      args.includes("--local")
        ? `Your account stays on the server.${saved?.org && !saved.org.open ? ` ${localStays(username)}` : ""}`
        : `Your account is deleted for ever.${username ? ` Nobody can use the name ${username} again, also not you.` : ""}`,
      files ? `Copy the files you received first: ${inbox}` : "",
      email && !args.includes("--local") && !args.includes("--forget") ? "To delete your checked mail address too: peerlink uninstall --forget" : "",
    ].filter(Boolean);
    for (const t of lines) for (const l of wrap(t)) line(l);
    line();
    if (!(await chooseYes("Remove peerlink?", ["No: keep peerlink", "Yes: remove peerlink from this computer"], () => confirm("Remove peerlink?")))) {
      line("Nothing was removed.");
      line();
      return;
    }
    line();
  }
  // One optional question, rows only, when the account goes (a person in a real terminal; never with --yes or --local).
  const reason = !yes && !args.includes("--local") ? await askWhyLeave() : null;
  await sodiumReady();
  const r = await uninstall({ localOnly: args.includes("--local"), forget: args.includes("--forget"), ...(reason ? { reason } : {}) });
  if (tty) {
    if (r.stopped && r.shown && r.fix) {
      // The step line showed what happened; nothing was removed. Only the fix is left to say.
      line();
      for (const w of wrap(r.fix)) line(w);
    } else for (const l of r.lines) wrap(l, 74).forEach((w, i) => line(i ? `  ${w}` : `${red("✗")} ${w}`));
    for (const n of r.notes) for (const w of wrap(n)) line(dim(w));
    line();
    // Stopped: the lines say what happened and the fix; nothing (more) was removed.
    if (!r.stopped) {
      line(r.ok ? `${green("✓")} ${bold("peerlink is removed from this computer.")}` : "peerlink is removed from this computer, except what is listed above.");
      line(r.ok ? "  Close your open sessions where peerlink is on." : "Close your open sessions where peerlink is on.");
      line();
    }
  } else {
    const notes = r.notes.length ? ` ${r.notes.join(" ")}` : "";
    process.stdout.write(r.stopped ? `${r.lines.join(" ")}\n` : r.ok ? `peerlink is removed from this computer.${notes}\n` : `peerlink is removed, except: ${r.lines.join(" ")}${notes}\n`);
  }
  if (!r.ok) process.exitCode = 1;
}

// [commands anywhere] Exported: anywhere.ts runs the commands typed in plain sessions with it.
/** A one-shot connection from the terminal (no coding agent): `peerlink invite`, `peerlink status`. */
export async function terminalApp(opts: { offlineOk?: boolean } = {}): Promise<SessionApp> {
  await sodiumReady();
  if (!(await loadIdentity())) throw new Error(NOT_SET_UP);
  process.env.PEERLINK_NAME ??= "terminal";
  // A terminal command prints only its answer: helper log lines only with PEERLINK_DEBUG.
  const app = new SessionApp({ notify: async () => {}, bridge: false, ...(process.env.PEERLINK_DEBUG ? {} : { log: () => {} }) });
  await app.start();
  // The status also shows what this computer knows without the server (it says that it is not connected).
  await app.waitConnected(opts.offlineOk ? 5000 : 10_000).catch((e: Error) => {
    if (!opts.offlineOk) throw new Error(e.message.replace(/; peerlink keeps trying\.$/, ", then type the command again."));
  });
  // What waited at the server counts for this command too (Sara shared a session a moment ago).
  await app.caughtUp();
  return app;
}

/** How a terminal asks one line and shows an answer (org.ts): the answer in the one form, painted where the window can. */
function terminalIo(): OrgIo {
  return {
    ask: (question) => askLine(question),
    show: (text) => {
      // (A dialog: each answer between the questions is one screen. screen-gate.ts.)
      screen(text, "terminal question");
      // A screen (a result, then facts) stands alone; a sentence is one line.
      if (text.includes("\n")) process.stdout.write(`\n${paintAnswer(clearLines(text))}\n\n`);
      else for (const l of wrap(text)) line(l);
    },
    busy: async (label, work) => {
      const s = step(label);
      return work.finally(() => s.clear());
    },
  };
}

/** `peerlink org` and `peerlink org <address>` in a terminal: the list, or the two questions (the code question stays open). */
export async function orgInTerminal(address?: string): Promise<void> {
  screenKind("steps");
  line();
  await orgScreen(terminalIo(), address);
  line();
}

/**
 * `peerlink email` in a terminal: two questions, so that neither the address nor the code is in the shell's history.
 * With words after it, or without a terminal, it is one command (runTerminalCommand).
 */
export async function emailScreen(first?: string): Promise<void> {
  await sodiumReady();
  const id = await loadIdentity();
  if (!id?.relay) throw new Error(`peerlink is not set up on this computer yet. Run: ${SETUP_LINE}`);
  const { name } = await fetchUsername(id);
  const now = await emailNow(id);
  screenKind("steps");
  const show = (say: string) => screen(say, "terminal question").split("\n").forEach((l) => wrap(l).forEach((x) => line(x)));
  line();
  if (!now?.can || now.email || !name) {
    // Nothing to ask here: the state, or what is missing.
    show((await emailReport(id, name)).say);
    line();
    return;
  }
  if (first === undefined) {
    show("peerlink does not keep the address, and never sends news.");
  }
  for (let asked = 0; asked < 5; asked++) {
    const address = asked === 0 && first !== undefined ? first : await askLine("Email:");
    if (!address) break;
    const s = step("Asking for a code…");
    let r = await emailStart(id, address).finally(() => s.clear());
    if (!r.ok && r.typo) r = (await chooseYes(`Is ${r.typo} right?`, ["No: type the address again", `Yes: ${r.typo.length > 40 ? "it" : r.typo} is right. Send the code`], () => confirm(`Is ${r.typo} right?`))) ? await emailStart(id, address, undefined, true) : { ...r, say: "Nothing was sent. Type the address again." };
    if (!r.sent) {
      show(r.say);
      if (r.ok || !r.again) break;
      continue;
    }
    show("A mail with a code is on its way. Look in spam too.");
    for (;;) {
      // (Enter alone: later. The code works for its 15 minutes in any session too.)
      const code = await askLine("Code from the mail (8 digits, Enter: later):");
      if (!code) {
        show("The code works for 15 minutes: peerlink <the 8 digits>");
        line();
        return;
      }
      const c = await emailCode(id, code);
      show(c.say);
      if (c.ok || !c.again) {
        line();
        return;
      }
    }
  }
  line();
}

/** `peerlink invite` (always a new invite link) and `peerlink status`. */
export async function runTerminalCommand(kind: "invite" | "status" | "do", name?: string): Promise<void> {
  const s = step("Connecting to the peerlink server…", { logo: true });
  const app = await terminalApp({ offlineOk: kind === "status" }).finally(() => s.clear());
  try {
    let text: string;
    if (kind === "do") {
      // A session command typed in the terminal: the same words, the same checks.
      let words = name ?? "help";
      let r = await runCommand(app, `peerlink ${words}`, true);
      // A person at the terminal: peerlink asks for the row and the text here.
      if (process.stdin.isTTY && process.stdout.isTTY)
        for (let more = 0; more < 3; more++) {
          // (A real terminal: the rows are a list for the arrow keys. TERM=dumb or PEERLINK_PLAIN: the numbers.)
          const next = await askMissing(r, words, askLine, (t) => void process.stdout.write(`${paintAnswer(clearLines(t))}\n\n`), interactive() ? (labels) => chooseRow(labels) : null);
          if (next === null) break;
          if (!next) {
            process.stdout.write(`${paintAnswer(failed("Not sent"))}\n`);
            return;
          }
          app.lastUserPromptAt = Date.now();
          words = next;
          r = await runCommand(app, `peerlink ${words}`, true);
        }
      if (r.status === "needs_confirmation" && process.stdin.isTTY && process.stdout.isTTY) {
        // (Also with PEERLINK_PLAIN=1 and TERM=dumb: a question needs a person, not colors.)
        // The question itself comes once, as the terminal prompt below.
        process.stdout.write(`${paintAnswer(clearLines(String(r.say ?? "")).replace(new RegExp(`\\n*\\s*${ANSWER_WORDS}\\s*$`), ""))}\n\n`);
        // (A real terminal: the two rows of the question, the one that changes nothing first. yesno.ts)
        const yes = await chooseYes(null, questionRows(clearLines(String(r.say ?? "")).trim().split("\n")[0] ?? ""), () => confirm(r.change || r.opens ? "Do it?" : "Send it?"));
        // The person typed the answer here, after the question.
        r = await app.answerOpenQuestion(yes, true);
      }
      text = (await withNumbers(app, r, typeof r.say === "string" ? r.say : typeof r.ask === "string" ? r.ask : JSON.stringify(r))).say;
      // Nothing was sent (the session is closed or not reachable): a script that called this sees it in the exit code.
      if (r.status === "closed" || r.status === "not_reachable") process.exitCode = 1;
    } else if (kind === "status") text = String((await runCommand(app, `status${name ? " all" : ""}`)).say);
    else {
      // The link is shown, not copied (the clipboard keeps a history). Its line is highlighted.
      process.env.PEERLINK_NO_CLIPBOARD = "1";
      const r = await runCommand(app, `invite ${name ?? ""}`, true);
      text = String(r.say);
    }
    process.stdout.write(`${paintAnswer(clearLines(text))}\n`);
  } finally {
    await app.goodbye().catch(() => {});
    await app.stop().catch(() => {});
  }
}
