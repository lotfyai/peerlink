// peerlink's hooks in Antigravity CLI (agy). One script for every event:
//   node antigravity-hook.js <PreInvocation|PreToolUse|Stop>
//
// PreInvocation, before the model's first step of a turn:
//   - the person typed a peerlink command: it runs in the helper, and its answer ends the turn. The model does nothing.
//   - the person typed something else: the guard of an earlier message ends.
//   - nobody typed (a message woke the window, or a background command ended): waiting messages go in, guard first.
// PreToolUse: in a turn that handles another person's message or a webhook event, only harmless tools run.
//
// Who typed: never the hook's own word ("lastUserInput" is the last prompt, also in a turn that nobody typed), but the
// conversation itself (antigravity.ts typedTurn).
//
// Errors: Antigravity goes on when a hook fails or is too slow, so a guarded turn answers "deny" for each error in here.
// Outside a guarded turn an error ends in silence. No network.
import net from "node:net";
import { PRIVATE_LINE, bareCode, bareSecret, clearLines, clearTaint, codeWaits, fastCommand, findHelpers, hookJson, linksApart, processInfo, readInput, readTaint, request, shown as typedHere, typedCommand, writeTaint } from "../../../plugin/hooks/lib.mjs";
import { decide, exposes, hookCommands, inboxPathOf, noteOutsideWrite, noteOwnWork, opensInbox, outsideReason, outsideWrites, ownTool } from "../../../plugin/hooks/guard.mjs";
import type { Source } from "../../../plugin/hooks/approval.mjs";
import { agyAbove, agyWithoutScreen, callFile, cliDataDir, fileThere, lastAnswer, lastSteps, openedBefore, plainSlash, sleeperOf, typedTurn, type WakeCall } from "./antigravity.ts";
import { homeFile } from "./fsutil.ts";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { TEST_BUILD } from "./test-build.ts";

type Rec = Record<string, unknown>;
type Helper = { pid: number; sock: string; session?: string };

/** The root that a person types in Antigravity: "/peer"; "/peerlink" where another skill has the name peer (antigravity-plugin.ts). */
function agyRoot(): string {
  try {
    return (JSON.parse(readFileSync(homeFile("antigravity-commands.json"), "utf8")) as { root?: unknown }).root === "peerlink" ? "/peerlink" : "/peer";
  } catch {
    return "/peer";
  }
}

let said = false;
/** One answer for each hook: an empty one changes nothing. */
const say = (o: Rec): void => {
  if (said) return;
  said = true;
  process.stdout.write(hookJson(o));
};

/** A line that the person sees and the model does not get. Its lines to type have the form of this window ("/peer status": root.mjs). */
const shown = (text: string): Rec => ({ errorMessage: { userMessage: linksApart(typedHere(text, agyRoot())) } });
const forModel = (text: string): Rec => ({ systemMessage: { systemMessage: text } });

/** The typed line stays in the conversation: without this the model does it again in its next turn. */
const DONE = "peerlink handled the user's last line by itself and showed its answer to the user. It is finished: do not run it, repeat it or speak about it now. When the other side answers later (a line \"peerlink: answer from ...\"), tell the user what the answer says.";
const end = (text: string, privately = false): void =>
  say({ injectSteps: [shown(clearLines(text)), ...(privately ? [] : [forModel(DONE)])], terminationBehavior: "terminate" });

/** org.ts CODE_NOT_HERE, for a line of only digits: a typed line stays in an Antigravity conversation. */
const CODE_ELSEWHERE = "✗ Not taken: the agent here reads every typed line\n\n  To use the code: type it in the terminal where you asked for it";

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const rec = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});

/** Ask the sleeping server of this window to become the helper, and wait for it. */
async function wakeHelper(agyPid: number, m: WakeCall, waitMs = 10_000): Promise<Helper | null> {
  const s = sleeperOf(agyPid);
  if (!s || !(s.sock ? await ring(s.sock, m) : signal(s.pid, m))) return null;
  for (const until = Date.now() + waitMs; Date.now() < until; await new Promise((r) => setTimeout(r, 40)))
    if (fileThere(path.join(homeFile("run"), `h-${s.pid}.json`))) return (findHelpers() as Helper[])[0] ?? null;
  return null;
}

/** macOS, Linux: the shell loop reads the call from a file. (A process id is used again: never a signal to another program.) */
function signal(pid: number, m: WakeCall): boolean {
  try {
    if (!/sleep\.sh/.test(processInfo(pid).args)) return false;
    writeFileSync(callFile(pid), JSON.stringify(m), { mode: 0o600 });
    process.kill(pid, "SIGUSR1");
    return true;
  } catch {
    return false;
  }
}
/** Windows: its pipe. */
const ring = (pipe: string, m: WakeCall): Promise<boolean> =>
  new Promise((resolve) => {
    const c = net.connect(pipe, () => c.write(`${JSON.stringify(m)}\n`));
    c.setTimeout(3000, () => c.destroy());
    c.setEncoding("utf8").on("data", (d: string) => resolve(d.startsWith("ok")));
    c.on("error", () => resolve(false));
    c.on("close", () => resolve(false));
  });

/** The RunCommand request: a big text goes in a private file, not in the socket line. */
function runCommand({ args, prefixed }: { args: string; prefixed: boolean }): Rec {
  if (Buffer.byteLength(args, "utf8") <= 256 * 1024) return { event: "RunCommand", args, prefixed };
  const name = `in-${randomBytes(16).toString("hex")}.txt`;
  writeFileSync(path.join(homeFile("run"), name), args, { mode: 0o600, flag: "wx" });
  return { event: "RunCommand", args_file: name, prefixed };
}

// ------------------------------------------------------------------ a turn starts

/**
 * agy holds a message that the person types while a turn runs until that turn ends (its setting queuedMessages: "queue",
 * the default; antigravity.google/docs/cli/reference). Then a typed prompt at agy's first model call starts a new turn: the
 * proof that the turn before it ended (session-app.ts endProven). Another value anywhere in the settings, a --settings flag
 * or a file that cannot be read: no proof.
 */
function holdsTyped(dataDir: string | null, args: string): boolean {
  if (!dataDir || /(^|\s)--settings\b/.test(args)) return false;
  let j: unknown = {};
  try {
    j = JSON.parse(readFileSync(path.join(dataDir, "settings.json"), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  const other = (v: unknown, depth: number): boolean =>
    depth < 6 && v !== null && typeof v === "object" && Object.entries(v as Rec).some(([k, x]) => (k === "queuedMessages" && x !== "queue") || other(x, depth + 1));
  return !other(j, 0);
}

async function turnStarts(input: Rec, agy: { pid: number; args: string }): Promise<void> {
  const conversation = str(input.conversationId);
  // A subagent of this window: no turn of its own. The guard of the window's turn counts for its tools too.
  if (str(input.rootConversationId) && input.rootConversationId !== conversation) return;
  if (input.invocationNum !== 0 && input.invocationNum !== undefined) return;
  const steps = lastSteps(input.transcriptPath);
  // (The secret of a service alone, while a webhook waits for it, is the line that gives it: lib.mjs bareSecret.)
  const text = bareSecret(str(input.lastUserInput)) ?? str(input.lastUserInput);
  const dataDir = cliDataDir(input.transcriptPath);
  // Its first prompt: the person made this conversation in the open window (/clear), so the window keeps its session.
  const fresh = steps?.length === 1;
  const base = { session_id: conversation, ...(dataDir ? { data_dir: dataDir } : {}), ...(fresh ? { fresh } : {}) };
  // (Only for a typed prompt, below: agy held it until the turn before it ended.)
  const over = holdsTyped(dataDir, agy.args) ? { turn_over: true } : {};
  let [helper = null, ...others] = findHelpers() as Helper[];
  if (!typedTurn(steps)) return void (helper && (await messagesGoIn(helper, base)));

  // A line of only 8 digits while a code of a mail waits: the line stays in this conversation, so peerlink cannot take it.
  // The turn ends before the model's first step, and the person reads where to type the code.
  if (bareCode(text) && codeWaits(conversation) && !agyWithoutScreen(agy.args)) return end(CODE_ELSEWHERE);
  // (The shared forms: "/peer message sara: hi" and the plugin's row "/peerlink:message sara: hi" are "peerlink message sara: hi".)
  const form = typedCommand(plainSlash(text), "antigravity");
  const line = form.text;
  // Only with "/peer" or the word peerlink: every other line, also a plain yes or no, is for the model.
  const run = /^peerlink(?:\s|$)/i.test(line) ? fastCommand(/^peerlink$/i.test(line) ? "peerlink help" : line) : null;
  if ((run || form.say) && agyWithoutScreen(agy.args)) return; // agy -p: nobody typed it
  if (form.say && helper) return end(form.say);
  if (!helper && (form.say || (run && /^peerlink/i.test(line)))) {
    helper = await wakeHelper(agy.pid, { cwd: str(input.cwd), conversation, data_dir: dataDir });
    if (!helper) return end("✗ Nothing done: peerlink did not start in this window\n\n  To fix it: close it with /exit, then type: agy -c");
    if (form.say) return end(form.say);
  }
  // A conversation that somebody can reach is open again: its session is there from this prompt on.
  if (!helper && !agyWithoutScreen(agy.args) && openedBefore(conversation)) helper = await wakeHelper(agy.pid, { cwd: str(input.cwd), conversation, data_dir: dataDir, again: true });
  if (!helper) return;
  // After Esc there is no "Stop" hook: the last turn is over in any case, because the person could send a new prompt.
  await Promise.all([helper, ...others].map((h) => request(h, { event: "Stop", ...base, ...over, user_typed: true }, 1000)));
  if (run) {
    const rid = randomBytes(8).toString("hex");
    const r = await request(helper, { ...runCommand(run), rid, ...base }, 20_000, "timeout");
    // (The helper keeps the whole answer for the person only when the hook says that it stopped waiting: session-app.ts.)
    if (r === "timeout") {
      await request(helper, { event: "HookGaveUp", rid, ...base }, 1000);
      return end("○ This takes longer than usual\n\n  The result shows at your next prompt, or with: peerlink status");
    }
    const a = rec(r);
    if (a.handled === true && typeof a.say === "string") return end(a.say, PRIVATE_LINE.test(run.args));
    if (a.handled !== false && /^(?:message|reply|send|file)\b/i.test(run.args)) return end("○ peerlink did not answer: not sure that it was sent\n\n  To check: peerlink status");
    // A private line (a mail address, an org line with an address, a code) never goes to the model (signal.mjs the same).
    if (PRIVATE_LINE.test(run.args)) return end("✗ Nothing done: peerlink could not take this line now\n\n  Nothing went to your agent. Type it again in a moment.", true);
  }
  // (The guard file that is there: a helper that started again in a guarded turn adopts it.)
  const file = readTaint() as { tainted?: unknown; from?: unknown } | null;
  const facts = { event: "UserPromptSubmit", ...base, ...over, ...(file?.tainted === true ? { guard: { tainted: true, from: typeof file.from === "string" ? file.from.slice(0, 80) : "a peer" } } : {}), user_typed: true, tainted: false, said: text.trim().length <= 200 ? text.trim() : "", tells_last: true, last: lastAnswer(steps?.filter((s) => s.type !== "USER_INPUT") ?? null) };
  const [r] = await Promise.all([request(helper, facts, 1500), ...others.map((h) => request(h, facts, 1500))]);
  // (A turn that goes on keeps its guard file: a helper that starts again reads it.)
  if (rec(r).tainted !== true) clearTaint();
  const notes = [str(rec(r).notice), ...(await notices(helper))].filter(Boolean);
  // The first turn with the model after the helper woke: peerlink's rules (agy heard none from the sleeping server).
  const rules = str(rec(r).context).slice(0, 8000);
  if (notes.length || rules) say({ injectSteps: [...notes.map((n) => shown(n.slice(0, 600))), ...(rules ? [forModel(rules)] : [])] });
}

async function notices(helper: Helper): Promise<string[]> {
  const r = rec(await request(helper, { event: "TakeNotices" }, 1000));
  return (Array.isArray(r.notices) ? r.notices : []).filter((x): x is string => typeof x === "string").map((x) => (x.startsWith("peerlink: ") ? x : `peerlink: ${x.slice(0, 300)}.`));
}

interface Event {
  text: string;
  line?: string;
  kind: string;
  from: string;
  code?: string | null;
  hook?: string | null;
}

/** Nobody typed this turn: what waits for this session goes in. The guard is on before the model sees one word of it. */
async function messagesGoIn(helper: Helper, base: Rec): Promise<void> {
  const r = rec(await request(helper, { event: "Pull", then: "UserPromptSubmit", user_typed: false, ...base }, 3000));
  const events = (Array.isArray(r.events) ? r.events : []) as Event[];
  const people = events.filter((e) => e.kind === "peer" || e.kind === "hook");
  if (people.length) {
    const hooks = new Set(people.map((e) => (e.kind === "hook" ? (e.hook ?? "") : "")));
    const sources: Source[] = people.map((e) => (e.kind === "hook" && e.hook ? { kind: "hook", name: e.hook } : e.kind === "peer" && e.code ? { kind: "peer", code: e.code } : { kind: "unknown" }));
    writeTaint({ tainted: true, since: Date.now(), from: people.at(-1)!.from, exposed: false, hook: hooks.size === 1 ? [...hooks][0] || null : null, sources });
  }
  const lines = [...(Array.isArray(r.notices) ? r.notices : []).filter((x): x is string => typeof x === "string").map((x) => (x.startsWith("peerlink: ") ? x : `peerlink: ${x}.`)), ...events.map((e) => str(e.line)).filter(Boolean)];
  if (!events.length && !lines.length) return;
  say({ injectSteps: [...lines.map((l) => shown(l.slice(0, 600))), ...(typeof r.context === "string" ? [forModel(r.context.slice(0, 8000))] : []), ...events.map((e) => forModel(e.text))] });
}

// ------------------------------------------------------------------ the guard

/** agy's tool -> the tool and input that guard.mjs knows. A tool that is not in here keeps its name: the guard refuses it. */
function asKnown(tool: string, i: Rec): [string, Rec] {
  switch (tool) {
    case "read_file":
      return ["Read", { file_path: i.Path }];
    case "write_file":
      return ["Write", { file_path: i.Path }];
    case "edit_file":
      return ["Edit", { file_path: i.Path }];
    case "run_command":
      // (Blocking false: agy lets it run on after the call, as a background command: S1 of the fifth review.)
      return ["Bash", { command: i.CommandLine, ...(typeof i.Cwd === "string" && i.Cwd ? { workdir: i.Cwd } : {}), ...(i.Blocking === false ? { run_in_background: true } : {}) }];
    case "search_web":
      return ["WebSearch", {}];
    case "ask_question":
      return ["AskUserQuestion", {}];
    case "update_steps":
      return ["TodoWrite", {}];
    case "manage_task":
      // Looking at a background command is harmless; typing into one is like a command.
      return i.Action === "list" || i.Action === "status" ? ["TodoRead", {}] : [tool, i];
    case "call_mcp_tool":
      // peerlink's plugin has one server, "peerlink": agy names it <plugin>_<server>.
      return [`mcp__${i.ServerName === "peerlink_peerlink" ? "peerlink" : `other_${str(i.ServerName)}`}__${str(i.ToolName)}`, rec(i.Arguments)];
    default:
      if (tool.startsWith("mcp_peerlink_peerlink_")) return [`mcp__peerlink__${tool.slice("mcp_peerlink_peerlink_".length)}`, i];
      return [tool, i];
  }
}

const deny = (reason: string): Rec => ({ decision: "deny", reason });

/** The guard's answer for one tool call in a turn that handles a message from `from`; null: it may run. */
export function antigravityGuard(tool: string, input: Rec, from: string, cwd: string, allowed: string[] = [], access: string | null = null): Rec | null {
  if (!tool) return deny(`peerlink guard: this turn handles a message from ${from}, and the guard could not read this tool call, so it is blocked.`);
  const [name, i] = asKnown(tool, input ?? {});
  // A message that waits for the owner's yes: every tool is refused, also the answer.
  if (access === "wait") return deny(decide(name, i, from, cwd, { access })!.permissionDecisionReason);
  // A file or a command that the guard cannot read is never harmless.
  if (("file_path" in i && typeof i.file_path !== "string") || (name === "Bash" && typeof i.command !== "string")) return deny(`peerlink guard: this turn handles a message from ${from}, and the guard could not read this tool call, so it is blocked.`);
  // reply and send_message: the helper decides itself (an answer goes only to the one who wrote).
  const own = ownTool(name);
  if (own === "reply" || own === "send_message") return null;
  const d = decide(name, i, from, cwd, { allowed, canBox: true, ...(access ? { access } : {}) });
  return d ? deny(d.permissionDecisionReason) : null;
}

/** peerlink's own tools run with no question of agy: the helper has its own rules, and asks the person itself. */
export const ownAgyTool = (tool: string, input: Rec): boolean => ownTool(asKnown(tool, input ?? {})[0]) !== null;

async function toolRuns(input: Rec): Promise<void> {
  const call = rec(input.toolCall);
  const tool = str(call.name);
  const args = rec(call.args);
  const cwd = str(input.cwd) || process.cwd();
  const file = readTaint() as { from?: string; hook?: string | null } | null;
  const helper = (findHelpers() as Helper[])[0] ?? null;
  // No answer in time from a helper that runs: guarded.
  const asked = helper ? await request(helper, { event: "TurnState" }, 1500, { tainted: true, from: "an unknown sender" }) : null;
  const state = rec(asked);
  const t = state.tainted === true ? state : file;
  try {
    if (!t) {
      // The person's own turn, and the agent opens a received file: from now on this turn is guarded.
      const [k0, i] = asKnown(tool, args);
      // (A write of the person's own turn outside the project: their own work folder, guard.mjs noteOwnWork.)
      if (helper && (k0 === "Write" || k0 === "Edit") && typeof i.file_path === "string") noteOwnWork(cwd, [i.file_path]);
      if (helper && opensInbox(i, cwd)) {
        writeTaint({ tainted: true, since: Date.now(), from: "a received file", exposed: false, hook: null });
        await request(helper, { event: "UntrustedRead", from: "a received file" }, 500);
      }
      return say(ownAgyTool(tool, args) ? { decision: "auto_approve" } : {});
    }
    const hook = typeof t.hook === "string" && (file === null || file.hook === t.hook) ? t.hook : null;
    const listed = hook ? hookCommands(hook) : [];
    // (Files of this project that a turn from outside wrote: no allowed command runs with no question until the person looked.)
    const outside = listed.length ? outsideWrites(cwd) : [];
    const allow = outside.length ? [] : listed;
    // The state of the turn is the helper's word (access.ts); the file alone never gives a strong row.
    let access = state.tainted === true && ["wait", "read", "allowed", "me", "yes"].includes(str(state.access)) ? str(state.access) : ["wait", "read"].includes(str((file as Rec | null)?.access)) ? str((file as Rec | null)?.access) : null;
    // A received file in a turn with the rights of a strong row or of a yes: the helper decides by its sender (M-B).
    const [, opened] = asKnown(tool, args);
    if ((access === "allowed" || access === "me" || access === "yes") && helper && opensInbox(opened, cwd)) {
      const p = inboxPathOf(opened, cwd);
      const r = rec(await request(helper, { event: "UntrustedRead", from: "a received file", ...(p ? { path: p } : {}) }, 1500, { tainted: true }));
      if (!(r.tainted === true && r.access === access)) access = null;
    }
    let d = antigravityGuard(tool, args, str(t.from) || "a peer", cwd, allow, access);
    const [known, ki] = asKnown(tool, args);
    const cmd = known === "Bash" && typeof ki.command === "string" ? ki.command.trim() : "";
    if (outside.length && cmd && listed.includes(cmd)) d = deny(outsideReason(cmd, str(t.from) || "a peer", outside));
    // A turn with the data guard wrote a project file: the project keeps the mark until the person looked.
    if (!d && ["Write", "Edit"].includes(known) && !["allowed", "me", "yes"].includes(String(access))) noteOutsideWrite(cwd, [ki.file_path], hook ? `webhook ${hook}` : str(t.from) || "a peer");
    if (!d && helper && exposes(asKnown(tool, args)[0])) await request(helper, { event: "Exposed" }, 500);
    say(d ?? (ownAgyTool(tool, args) ? { decision: "auto_approve" } : {}));
  } catch {
    say(t ? deny("peerlink guard: this turn handles another person's message, and the guard failed on this tool call, so it is blocked.") : {});
  }
}

// ------------------------------------------------------------------

async function main(): Promise<void> {
  const event = process.argv[2] ?? "";
  // Tests only (inside the test runner): a hook that is too slow, so that its own answer after 8 s comes first (AGY-014).
  if (TEST_BUILD && process.env.PEERLINK_TEST_AGY_SLOW_MS) await new Promise((r) => setTimeout(r, Number(process.env.PEERLINK_TEST_AGY_SLOW_MS)));
  const input = (await readInput(3000)) ?? {};
  const agy = agyAbove();
  if (!agy) {
    // The Antigravity app and the editors load the same plugin. peerlink works in the terminal program only.
    if (event === "PreInvocation" && input.invocationNum === 0 && typedTurn(lastSteps(input.transcriptPath)) && /^peerlink(?:\s|$)/i.test(typedCommand(plainSlash(str(input.lastUserInput)), "antigravity").text))
      end("✗ Nothing done: peerlink works in agy in a terminal, not here");
    return;
  }
  // lib.mjs finds the helper and the guard's file of this window by this id. (Never a Claude Code around this terminal.)
  process.env.CLAUDE_PID = String(agy.pid);
  if (event === "PreInvocation") return turnStarts(input, agy);
  if (event === "PreToolUse") return toolRuns(input);
  if (event === "Stop") {
    if (str(input.rootConversationId) && input.rootConversationId !== input.conversationId) return;
    const dataDir = cliDataDir(input.transcriptPath);
    const last = lastAnswer(lastSteps(input.transcriptPath, 10));
    await Promise.all((findHelpers() as Helper[]).map((h) => request(h, { event: "Stop", session_id: input.conversationId, ...(dataDir ? { data_dir: dataDir } : {}), last }, 800)));
  }
}

if (process.argv[1] && /antigravity-hook\.(js|ts|mjs)$/.test(process.argv[1])) {
  // agy waits longer than this for a hook (hooks.json): an answer always comes first.
  const guardHook = process.argv[2] === "PreToolUse";
  const slow = guardHook ? setTimeout(() => (say(readTaint() ? deny("peerlink guard: no answer in time, so this tool call is blocked.") : {}), process.exit(0)), 8000) : null;
  main()
    .catch(() => {
      if (guardHook && readTaint()) say(deny("peerlink guard: the guard failed, so this tool call is blocked."));
    })
    .finally(() => {
      if (slow) clearTimeout(slow);
      say({});
      process.exit(0);
    });
}
