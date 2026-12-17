// The terminal screens of `peerlink setup`, `doctor`, `uninstall`, `invite` and `status`.
// In a terminal: header, step counter, one question per screen, spinners, one next command at the end.
// In scripts (stdout or stdin not a terminal): one plain line, as before.
import path from "node:path";
import { peerlinkHome } from "./fsutil.ts";
import { sodiumReady } from "@peerlink/protocol/sodium";
import { detectAgents } from "./install.ts";
import { AGENT_NAMES, AGENT_WORD, autoAgents, doctor, setup, uninstall, type SetupAgent } from "./setup.ts";
import { wrap, bold, cmd, confirm, dim, green, header, interactive, line, multiSelect, red, step, stepTitle } from "./ui.ts";
import { LEVELS, writeApproval, readApproval, type Level } from "../../../plugin/hooks/approval.mjs";
import { SessionApp } from "./session-app.ts";
import { runCommand } from "./command.ts";
import { loadIdentity } from "./identity.ts";

const AGENT_IDS: SetupAgent[] = ["claude-code", "codex", "opencode", "gemini"];

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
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

export async function runSetup(args: string[]): Promise<void> {
  const tty = interactive();
  const lvl = flag(args, "level");
  if (lvl !== undefined) {
    if (!LEVELS.includes(lvl as Level)) {
      process.stdout.write(`--level must be one of: ${LEVELS.join(", ")}\n`);
      process.exitCode = 1;
      return;
    }
    writeApproval({ ...readApproval(), level: lvl as Level });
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
  if (!agents) {
    compact = tty ? step("Getting peerlink ready…", { logo: true }) : undefined;
    const auto = await autoAgents();
    if (!auto.agents.length) {
      const msg = auto.old.length ? auto.old.join(". ") : "peerlink found neither Claude Code nor Codex on this computer.";
      const fix = auto.old.length ? "" : "Install Claude Code or Codex, then run setup again. For OpenCode or Gemini CLI, run: npx -y peerlink-cli setup --agent opencode (or --agent gemini)";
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
  const r = await setup({ relay: flag(args, "relay"), name: flag(args, "name"), agents, compact, anywhere: !args.includes("--no-anywhere") });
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
    const text = inSessions ? `Ready. peerlink works in the terminal: peerlink invite <name>, peerlink accept <link>. To use it in your coding sessions too, ${again}.` : r.line;
    const extra = [...(codexTrust ? [codexTrust] : []), ...(r.anywhere?.lines ?? [])];
    process.stdout.write(`${text}\n${extra.length ? `${extra.join(" ")}\n` : ""}`);
    for (const w of r.warnings ?? []) process.stdout.write(`${w}\n`);
    return;
  }
  // Also OpenCode or Gemini CLI from an earlier setup, connected again.
  const all = r.agents ?? agents;
  const start = r.start ?? "peerlink";
  if (compact) compact.done(`peerlink is ready for ${all.map((a) => AGENT_NAMES[a]).join(" and ")}.`);
  else stepTitle(3, 3, "Done. peerlink is ready.");
  for (const w of r.warnings ?? []) wrap(w, 74).forEach((l, i) => line(i ? `  ${l}` : `${red("✗")} ${l}`));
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
    for (const l of wrap("peerlink does not catch commands in your coding sessions, so it cannot turn itself on in your projects. To change it, run setup again.")) line(dim(l));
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
  if (compact) {
    line();
    for (const l of wrap("Using OpenCode or Gemini CLI? Run: npx -y peerlink-cli setup --agent opencode (or --agent gemini)")) line(dim(l));
  }
  line();
}

export async function runDoctor(args: string[]): Promise<void> {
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

export async function runUninstall(args: string[]): Promise<void> {
  const tty = interactive();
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
export async function terminalApp(): Promise<SessionApp> {
  await sodiumReady();
  if (!(await loadIdentity())) throw new Error("peerlink is not set up on this computer yet. Run: npx -y peerlink-cli setup");
  process.env.PEERLINK_NAME ??= "terminal";
  // A terminal command prints only its answer: helper log lines only with PEERLINK_DEBUG.
  const app = new SessionApp({ notify: async () => {}, bridge: false, ...(process.env.PEERLINK_DEBUG ? {} : { log: () => {} }) });
  await app.start();
  await app.waitConnected(10_000);
  return app;
}

/** `peerlink invite <name>` (always a new invite link) and `peerlink status`. */
export async function runTerminalCommand(kind: "invite" | "status" | "do", name?: string): Promise<void> {
  if (kind === "invite" && !name) {
    process.stdout.write("Type the person's name: peerlink invite <name>\n");
    process.exitCode = 2;
    return;
  }
  const app = await terminalApp();
  try {
    let text: string;
    if (kind === "do") {
      // A session command typed in the terminal: the same words, the same checks.
      let r = await runCommand(app, name ? `peerlink ${name}` : "help");
      if (r.status === "needs_confirmation" && interactive()) {
        // The question itself comes once, as the terminal prompt below.
        process.stdout.write(`${String(r.say ?? "").replace(/\n*(Send it\?|Change it\?) \(yes or no\)\s*$/, "")}\n`);
        const yes = await confirm(r.change ? "Change it?" : "Send it?");
        // The person typed the answer here, after the question.
        app.lastUserPromptAt = Date.now();
        r = await app.answerOpenQuestion(yes);
      }
      const options = ((r.choose as { options?: Array<{ then?: unknown }> } | undefined)?.options ?? []).map((o) => o.then).filter((t): t is string => typeof t === "string");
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
        `  ${dim("A person pastes it in Claude Code or Codex, in the project for your messages.")}`,
        `  ${dim("New to peerlink? They first run: npx -y peerlink-cli setup")}`,
        `  ${dim(`To get answers, type in your own session: peerlink share with ${name}`)}`,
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
