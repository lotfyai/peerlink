// The terminal screens of `peerlink setup`, `doctor`, `uninstall`, `invite` and `status`.
// In a terminal: header, step counter, one question per screen, spinners, one next command at the end.
// In scripts (stdout or stdin not a terminal): one plain line, as before.
import path from "node:path";
import { peerlinkHome } from "./fsutil.ts";
import { sodiumReady } from "@peerlink/protocol/sodium";
import { detectAgents } from "./install.ts";
import { AGENT_NAMES, doctor, setup, uninstall, type SetupAgent } from "./setup.ts";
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
    stepTitle(1, 3, "Your coding agents");
  }
  if (!agents) {
    const s = step("Looking for coding agents on this computer…");
    const found = await detectAgents();
    const usable = found.filter((a) => a.supported && a.version);
    if (!usable.length) {
      const msg = "No supported coding agent was found on this computer.";
      const fix = "Install Claude Code, Codex, OpenCode or Gemini CLI, then run: npx -y peerlink-cli setup";
      if (tty) {
        s.fail(msg);
        for (const l of wrap(fix)) line(l);
        line();
      } else process.stdout.write(`${msg} ${fix}\n`);
      process.exitCode = 1;
      return;
    }
    s.done(`Found ${usable.map((a) => `${a.name} ${a.version}`).join(", ")}.`);
    if (tty && usable.length > 1) {
      line();
      line("Which coding agent do you use?");
      line();
      agents = (await multiSelect(
        found.map((a) => ({
          id: a.id,
          label: a.name,
          hint: !a.supported ? a.works : !a.version ? "not installed" : a.works,
          // Nothing is on at the start: peerlink connects only what the user chooses.
          checked: false,
          disabled: !a.supported || !a.version,
        })),
      )) as SetupAgent[];
    } else agents = [usable.find((a) => a.id === "claude-code")?.id ?? usable[0]!.id] as SetupAgent[];
  }
  // Claude Code first: its `peerlink` command is the next step on the last screen.
  agents.sort((a, b) => AGENT_IDS.indexOf(a) - AGENT_IDS.indexOf(b));
  if (tty && agentsFlag(args)) line(`${green("✓")} Using ${agents.map((a) => AGENT_NAMES[a]).join(", ")}.`);
  if (tty) stepTitle(2, 3, "Setting up");
  const r = await setup({ relay: flag(args, "relay"), name: flag(args, "name"), agents });
  if (!r.ok) {
    if (tty) {
      if (!r.shown) wrap(r.line.replace(` ${r.fix ?? ""}`, ""), 74).forEach((l, i) => line(i ? `  ${l}` : `${red("✗")} ${l}`));
      line();
      for (const l of wrap(r.fix ?? "")) line(l);
      line();
    } else process.stdout.write(`${r.line}\n`);
    process.exitCode = 1;
    return;
  }
  if (!tty) {
    process.stdout.write(`${r.line}\n`);
    return;
  }
  stepTitle(3, 3, "Done. peerlink is ready.");
  line();
  const firstAgent = agents.includes("claude-code") ? "claude-code" : agents.includes("codex") ? "codex" : agents[0]!;
  line(firstAgent === "claude-code" || firstAgent === "codex" ? `Start ${AGENT_NAMES[firstAgent]} with peerlink:` : `Start ${AGENT_NAMES[firstAgent]} as usual:`);
  line();
  line(`  ${cmd(r.next!.command)}`);
  line();
  for (const l of wrap(r.next!.sentence)) line(l);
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
  const checks = await doctor(agents ? { agent: agents[0]! } : {});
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
      `This removes peerlink from this computer: your keys, contacts and messages, the files you received (in ${path.join(peerlinkHome(), "inbox")}: copy the ones you want to keep first), the peerlink command, and peerlink in your coding agents. Your peerlink account is deleted from the server: your contacts can no longer reach you, and your webhook URLs stop working.`,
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
    for (const l of r.lines) line(`${red("✗")} ${l}`);
    line();
    line(r.ok ? bold("peerlink is removed from this computer.") : "peerlink is removed from this computer, except what is listed above.");
    line("Close your open Claude Code and Codex sessions that were started with peerlink.");
    line();
  } else process.stdout.write(r.ok ? "peerlink is removed from this computer.\n" : `peerlink is removed, except: ${r.lines.join(" ")}\n`);
}

/** A one-shot connection from the terminal (no coding agent): `peerlink invite <name>`, `peerlink status`. */
async function terminalApp(): Promise<SessionApp> {
  await sodiumReady();
  if (!(await loadIdentity())) throw new Error("peerlink is not set up on this computer yet. Run: npx -y peerlink-cli setup");
  process.env.PEERLINK_NAME ??= "terminal";
  const app = new SessionApp({ notify: async () => {}, bridge: false });
  await app.start();
  await app.waitConnected(10_000);
  return app;
}

/** `peerlink invite <name>` (always a new invite link) and `peerlink status`. */
export async function runTerminalCommand(kind: "invite" | "status", name?: string): Promise<void> {
  if (kind === "invite" && !name) {
    process.stdout.write("Type the person's name: peerlink invite <name>\n");
    process.exitCode = 2;
    return;
  }
  const app = await terminalApp();
  try {
    let text: string;
    if (kind === "status") text = String((await runCommand(app, "status")).say);
    else {
      const inv = await app.createInvite(name!);
      text = `Send this link to ${name}. It works one time, for 24 hours:\n${String(inv.link)}\nWhen ${name} accepts it, ${name} is in your contacts.`;
    }
    process.stdout.write(`${text}\n`);
  } finally {
    await app.goodbye().catch(() => {});
    await app.stop().catch(() => {});
  }
}
