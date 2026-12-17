// The terminal screens of `peerlink setup`, `doctor`, `uninstall`, `invite` and `status`.
// In a terminal: header, step counter, one question per screen, spinners, one next command at the end.
// In scripts (stdout or stdin not a terminal): one plain line, as before.
import path from "node:path";
import { peerlinkHome } from "./fsutil.ts";
import { sodiumReady } from "@peerlink/protocol/sodium";
import { AGENT_NAMES, AGENT_WORD, autoAgents, disconnectAgents, doctor, setup, uninstall, type SetupAgent } from "./setup.ts";
import { wrap, bold, cmd, confirm, dim, green, header, interactive, line, red, step, stepTitle, oneLineChoice } from "./ui.ts";
import { LEVELS, updateApproval, type Level } from "../../../plugin/hooks/approval.mjs";
import { peerName } from "./app.ts";
import { SessionApp } from "./session-app.ts";
import { runCommand } from "./command.ts";
import { loadIdentity } from "./identity.ts";

const AGENT_IDS: SetupAgent[] = ["claude-code", "codex", "opencode", "gemini"];

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

const OPTION_EXAMPLE: Record<string, string> = {
  "--agent": "--agent codex",
  "--relay": "--relay https://<server>",
  "--name": "--name Sara",
  "--level": "--level ask",
};

/**
 * The options of a command in one form ("--name=x" becomes "--name x"). An unknown option or a missing value
 * stops the command before it does anything: one line, and null.
 */
export function options(command: string, args: string[], valued: string[], switches: string[]): string[] | null {
  const out: string[] = [];
  const bad = (why: string): null => {
    process.stdout.write(`${why} Nothing was changed. To see all options, run: npx -y peerlink-cli help\n`);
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
  const ALIAS: Record<string, string> = { claude: "claude-code", claudecode: "claude-code", "gemini-cli": "gemini", geminicli: "gemini" };
  for (let i = 0; i < args.length; i++)
    if (args[i] === "--agent" && args[i + 1]) vals.push(...args[i + 1]!.split(",").map((v) => ALIAS[v.trim().toLowerCase()] ?? v.trim().toLowerCase()));
  if (!vals.length) return null;
  for (const v of vals) {
    if (!AGENT_IDS.includes(v as SetupAgent)) {
      process.stdout.write(`Unknown agent "${v}". Use --agent claude-code, codex, opencode or gemini.\n`);
      process.exitCode = 1;
      return false;
    }
  }
  return [...new Set(vals as SetupAgent[])];
}

export async function runSetup(typed: string[]): Promise<void> {
  const args = options("setup", typed, ["--agent", "--relay", "--name", "--level"], ["--no-anywhere", "--yes", "-y"]);
  if (!args) return;
  const tty = interactive();
  const name = flag(args, "name") === undefined ? undefined : peerName(flag(args, "name"), "");
  if (name === "") {
    process.stdout.write("--name needs letters or digits, and it cannot start with \"peerlink\", for example: --name Sara. Nothing was changed.\n");
    process.exitCode = 1;
    return;
  }
  const lvl = flag(args, "level");
  if (lvl !== undefined) {
    if (!LEVELS.includes(lvl as Level)) {
      process.stdout.write(`--level must be one of: ${LEVELS.join(", ")}\n`);
      process.exitCode = 1;
      return;
    }
    // As for "peerlink level": an agent's shell must not lower what peerlink asks before it acts.
    if (lvl !== "ask" && !process.stdin.isTTY) {
      process.stdout.write(`--level ${lvl} changes what your agent may do without asking you, so a person must type it in a terminal. Nothing was changed.\n`);
      process.exitCode = 2;
      return;
    }
    updateApproval((a) => void (a.level = lvl as Level));
  }
  let agents = agentsFlag(args);
  if (agents === false) return;
  if (tty) {
    header();
    if (agents) stepTitle(1, 3, "Your coding agents");
    else line();
  }
  // No --agent: Claude Code and Codex, with no question (owner decision, 2026-12-16). Both change
  // nothing unless the user starts them with peerlink. OpenCode and Gemini CLI only with --agent.
  let compact: ReturnType<typeof step> | undefined;
  let found: Awaited<ReturnType<typeof autoAgents>> | undefined;
  // Ctrl+C: a clean line, and the way to finish (setup repairs what is half done).
  const stopped = () => {
    process.stdout.write(`${tty ? "\r\x1b[2K  " : ""}Setup stopped before its end. To finish it, run: npx -y peerlink-cli setup\n`);
    process.exit(130);
  };
  process.once("SIGINT", stopped);
  if (!agents) {
    compact = tty ? step("Getting peerlink ready…", { logo: true }) : undefined;
    const auto = (found = await autoAgents());
    if (!auto.agents.length) {
      const msg = auto.old.length ? auto.old.join(". ") : "peerlink found neither Claude Code nor Codex on this computer.";
      const fix = auto.old.length ? "" : "Install Claude Code or Codex, then run setup again. If one is installed, this terminal does not find it: check with claude --version or codex --version. For OpenCode or Gemini CLI, run: npx -y peerlink-cli setup --agent opencode (or --agent gemini)";
      if (tty) {
        compact?.fail(msg);
        if (fix) {
          line();
          for (const l of wrap(fix)) line(l);
        }
        line();
      } else process.stdout.write(`${fix ? `${msg} ${fix}` : msg}\n`);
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
  // Nobody chose the name that contacts see.
  const notes = [...(r.notes ?? []), ...(r.nameIsLogin ? [`Your contacts see the name "${r.name}". To change it, run: npx -y peerlink-cli setup --name <name>`] : [])];
  // peerlink commands in every Claude Code and Codex session: added in setup's main step (no question).
  const filterOn = r.anywhere?.installed ?? [];
  const codexTrust = filterOn.includes("codex") ? 'Codex asks you to trust peerlink at its next start, and in each project where peerlink turns on: choose "Trust all and continue".' : null;
  if (!r.ok) {
    if (tty) {
      // The one-line screen: stop its spinner with the failure (else the process never ends).
      if (compact) {
        compact.fail(r.line.replace(` ${r.fix ?? ""}`, ""));
        r.shown = true;
      }
      if (!r.shown) wrap(r.line.replace(` ${r.fix ?? ""}`, ""), 74).forEach((l, i) => line(i ? `  ${l}` : `${red("✗")} ${l}`));
      line();
      for (const l of wrap(r.fix ?? "")) line(l);
      line();
    } else process.stdout.write(`${r.line}\n`);
    process.exitCode = 1;
    return;
  }
  if (!tty) {
    // Without the prompt filter, peerlink cannot turn itself on in a project: say what works instead.
    const inSessions = r.line.startsWith("Ready. In any ") && !filterOn.length;
    const again = args.includes("--no-anywhere") ? "run setup again without --no-anywhere" : "run setup again";
    const text = !inSessions ? r.line : process.platform === "win32" ? `Ready. ${WINDOWS}` : `Ready. peerlink works in the terminal: peerlink invite <name>, peerlink accept <link>. To use it in your coding sessions too, ${again}.`;
    const extra = [...(codexTrust ? [codexTrust] : []), ...(r.anywhere?.lines ?? [])];
    process.stdout.write(`${text}\n${extra.length ? `${extra.join(" ")}\n` : ""}`);
    for (const w of [...warnings, ...notes]) process.stdout.write(`${w}\n`);
    if (r.tab) process.stdout.write(`For the Tab key in zsh, add this line at the end of ${r.tab.file}: ${r.tab.line}\n`);
    return;
  }
  // Also OpenCode or Gemini CLI from an earlier setup, connected again.
  const all = r.agents ?? agents;
  const start = r.start ?? "peerlink";
  if (compact) compact.done(`peerlink is ready for ${all.map((a) => AGENT_NAMES[a]).join(" and ")}.`);
  else stepTitle(3, 3, "Done. peerlink is ready.");
  for (const w of warnings) wrap(w, 74).forEach((l, i) => line(i ? `  ${l}` : `${red("✗")} ${l}`));
  // The code: the one thing this person gives to others (it is also inside every invite link).
  if (r.code) {
    line();
    line(`Your peerlink code   ${bold(r.code)}`);
  }
  // [commands anywhere] Added in setup's main step: one line here (and Codex's one-time trust step).
  const anywhere = { installed: filterOn.length > 0 };
  if (filterOn.length) {
    line(`${green("✓")} peerlink commands work in every ${filterOn.map((a) => AGENT_NAMES[a as SetupAgent] ?? a).join(" and ")} session.`);
    if (codexTrust) for (const l of wrap(codexTrust, 74)) line(`  ${l}`);
  }
  for (const l of r.anywhere?.lines ?? []) wrap(l, 74).forEach((x, i) => line(i ? `  ${x}` : `${red("✗")} ${x}`));
  line();
  // No start command: Claude Code and Codex start as usual; the first peerlink command in a project turns
  // peerlink on there (one restart, then the sharing bar and new messages).
  const main = all.filter((a) => a === "claude-code" || a === "codex");
  if (main.length && !anywhere.installed) {
    // Said no: without the prompt filter, peerlink cannot turn itself on in a project.
    line("In the terminal, type:");
    line(`  ${cmd(`${start} invite <name>`)}    to invite someone`);
    line(`  ${cmd(`${start} accept <link>`)}    if you got an invite link`);
    line();
    for (const l of wrap(process.platform === "win32" ? WINDOWS : "peerlink does not catch commands in your coding sessions, so it cannot turn itself on in your projects. To change it, run setup again.")) line(dim(l));
    line();
  } else if (main.length) {
    line(`In any ${main.map((a) => AGENT_NAMES[a]).join(" or ")} session, type:`);
    line(`  ${cmd("peerlink invite <name>")}    to invite someone`);
    line(`  ${cmd("peerlink accept <link>")}    if you got an invite link`);
    line();
    for (const l of wrap("The first time in a project, peerlink turns itself on there.")) line(l);
    for (const l of wrap(`Sessions that are open now: ${[main.includes("claude-code") ? "in Claude Code, type /reload-plugins" : "", main.includes("codex") ? "start Codex again" : ""].filter(Boolean).join("; ")}.`)) line(l);
    line();
  }
  // OpenCode and Gemini CLI: started with the peerlink command, for now.
  for (const a of ["opencode", "gemini"] as const) {
    if (!all.includes(a)) continue;
    line(`Start ${AGENT_NAMES[a]} with peerlink, in your project folder:`);
    line();
    line(`  ${cmd(`${start} ${AGENT_WORD[a]}`)}`);
    line();
  }
  if (r.tab) {
    line(`For the Tab key in zsh, add this line at the end of ${r.tab.file}:`);
    line(`  ${cmd(r.tab.line)}`);
    line();
  }
  for (const n of notes) for (const l of wrap(n)) line(dim(l));
  if (compact) {
    line();
    for (const l of wrap("Using OpenCode or Gemini CLI? Run: npx -y peerlink-cli setup --agent opencode (or --agent gemini)")) line(dim(l));
  }
  line();
}

const WINDOWS = "On Windows, peerlink works only in the terminal for now: peerlink invite <name>, peerlink accept <link>, peerlink message <name>: <text>. To use it in your coding sessions, run your agent and peerlink in WSL.";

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
    for (const c of checks) line(`${c.ok ? green("✓") : red("✗")} ${c.name}`);
    line();
    if (bad.length) {
      for (const l of wrap(`${bad.length} problem${bad.length === 1 ? "" : "s"}. Fix: ${bad[0]!.fix}`)) line(l);
      line(dim("Then run: peerlink doctor"));
    } else line(bold("Everything works."));
    line();
  }
  if (bad.length) process.exitCode = 1;
}

export async function runUninstall(typed: string[]): Promise<void> {
  const args = options("uninstall", typed, ["--agent"], ["--yes", "-y", "--local"]);
  if (!args) return;
  const tty = interactive();
  const only = agentsFlag(args);
  if (only === false) return;
  if (only) {
    const names = only.map((a) => AGENT_NAMES[a]).join(" and ");
    const d = await disconnectAgents(only);
    const text = [
      d.ok ? `peerlink is disconnected from ${names}. Your account, your contacts and your other agents stay. Close your open ${names} sessions. To connect it again, run: npx -y peerlink-cli setup --agent ${only.map((a) => AGENT_WORD[a]).join(",")}` : "",
      ...d.lines,
      ...d.notes,
    ].filter(Boolean);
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
      process.stdout.write("peerlink uninstall removes your keys, contacts and messages. Run it with --yes to confirm.\n");
      process.exitCode = 1;
      return;
    }
    header();
    line();
    for (const l of wrap(
      `This removes peerlink from this computer: your keys, contacts and messages, the files you received (in ${path.join(peerlinkHome(), "inbox")}: copy the ones you want to keep first), the peerlink command, and peerlink in your coding agents. ${
        args.includes("--local")
          ? "Your peerlink account stays on the server (--local): peerlink does not contact the server."
          : "Your peerlink account is deleted from the server: your contacts can no longer reach you, and your webhook URLs stop working."
      }`,
    ))
      line(l);
    line();
    if (!(await confirm("Remove peerlink?"))) {
      line("Nothing was removed.");
      line();
      return;
    }
    line();
  }
  await sodiumReady();
  const r = await uninstall({ localOnly: args.includes("--local") });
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
      line(r.ok ? bold("peerlink is removed from this computer.") : "peerlink is removed from this computer, except what is listed above.");
      line("Close your open sessions where peerlink is on.");
      line();
    }
  } else {
    const notes = r.notes.length ? ` ${r.notes.join(" ")}` : "";
    process.stdout.write(r.stopped ? `${r.lines.join(" ")}\n` : r.ok ? `peerlink is removed from this computer.${notes}\n` : `peerlink is removed, except: ${r.lines.join(" ")}${notes}\n`);
  }
  if (!r.ok) process.exitCode = 1;
}

// [commands anywhere] Exported: anywhere.ts runs the commands typed in plain sessions with it.
/** A one-shot connection from the terminal (no coding agent): `peerlink invite <name>`, `peerlink status`. */
export async function terminalApp(opts: { offlineOk?: boolean } = {}): Promise<SessionApp> {
  await sodiumReady();
  if (!(await loadIdentity())) throw new Error("peerlink is not set up on this computer yet. Run: npx -y peerlink-cli setup");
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

/** `peerlink invite <name>` (always a new invite link) and `peerlink status`. */
export async function runTerminalCommand(kind: "invite" | "status" | "do", name?: string): Promise<void> {
  if (kind === "invite" && !name) {
    process.stdout.write("Type the person's name: peerlink invite <name>\n");
    process.exitCode = 2;
    return;
  }
  const s = step("Connecting to the peerlink server…", { logo: true });
  const app = await terminalApp({ offlineOk: kind === "status" }).finally(() => s.clear());
  try {
    let text: string;
    if (kind === "do") {
      // A session command typed in the terminal: the same words, the same checks.
      let r = await runCommand(app, name ? `peerlink ${name}` : "help", true);
      if (r.status === "needs_confirmation" && process.stdin.isTTY && process.stdout.isTTY) {
        // (Also with PEERLINK_PLAIN=1 and TERM=dumb: a question needs a person, not colors.)
        // The question itself comes once, as the terminal prompt below.
        process.stdout.write(`${String(r.say ?? "").replace(/\n*(Send it\?|Change it\?) \(yes or no\)\s*$/, "")}\n`);
        const yes = await confirm(r.change ? "Change it?" : "Send it?");
        // The person typed the answer here, after the question.
        app.lastUserPromptAt = Date.now();
        r = await app.answerOpenQuestion(yes);
      }
      const options = ((r.choose as { options?: Array<{ then?: unknown }> } | undefined)?.options ?? []).map((o) => o.then).filter((t): t is string => typeof t === "string").map(oneLineChoice);
      text = [typeof r.say === "string" ? r.say : typeof r.ask === "string" ? r.ask : JSON.stringify(r), ...(options.length ? ["Type one of:", ...options.map((t) => `  peerlink ${t}`)] : [])].join("\n");
    } else if (kind === "status") text = String((await runCommand(app, "status")).say);
    else {
      const inv = await app.createInvite(name!);
      // "ali" is shown as "Ali" (as in a session); a session name such as my-codex stays as typed.
      const shown = /^\p{L}+( \p{L}+)*$/u.test(name!) ? name!.charAt(0).toUpperCase() + name!.slice(1) : name!;
      // The whole accept command on its own line (highlighted), so the other person pastes it as it is.
      text = [
        `${green("✓")} Invite for ${shown} · works once, for 24 hours`,
        "",
        `  Send this line to ${shown}:`,
        "",
        `    ${cmd(`peerlink accept ${String(inv.link)}`)}`,
        "",
        `  ${dim("A person pastes it in a terminal, or in a Claude Code or Codex session.")}`,
        `  ${dim("New to peerlink? They first run: npx -y peerlink-cli setup")}`,
        `  ${dim(`To let them send to you, type in a session: peerlink share with ${name}`)}`,
        "",
        `  ${dim("Is it for your own session? Paste the line in that session.")}`,
        `  ${dim(`Then the session has the name ${name}.`)}`,
        ...(inv.note ? ["", `  ${dim(`You already have a contact named ${shown}. If another person accepts, peerlink adds a code to the new name.`)}`] : []),
      ].join("\n");
    }
    process.stdout.write(`${text}\n`);
  } finally {
    await app.goodbye().catch(() => {});
    await app.stop().catch(() => {});
  }
}
