#!/usr/bin/env node
// Plugin hook: tell this session's peerlink helper what Claude is doing.
// Usage (from hooks.json): node signal.mjs <SessionStart|UserPromptSubmit|Stop|Notification|SessionEnd>
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { sourcesOfTags } from "./approval.mjs";
import { AFTER_PEERLINK, FAST, PREFIXED_COMMAND, PRIVATE_LINE, holdsPeerlinkLine, typedCommand, channelTags, clearLines, claudePid, clearTaint, finishedAgentIds, findHelpers, fromPeerOrHook, isCodexHook, lastTurnStopped, monitorTags, out, processInfo, readInput, readTaint, request, shellScreen, runDir, signal, userTyped, withoutScreen, writeTaint } from "./lib.mjs";
import { WINDOWS, parentsIn, processes } from "./windows.mjs";

/**
 * Stop the prompt with peerlink's answer. `done`: the input box is empty after it. Else the prompt is blocked: in Claude
 * Code it comes back into the input box, and the model never sees it.
 * Codex: the box is empty both ways, and the model sees neither. A stopped prompt has the plain label "Hook stopped", a
 * blocked one the red "Blocked by hook": that is for what went wrong.
 */
const block = (say, done = false, reason = clearLines(isCodexHook() ? say.replace("Your text is still in the input box: press Enter to try again", "To try again, press the up arrow, then Enter").replace("press Enter again (your text is still in the input box)", "press the up arrow, then Enter") : say)) =>
  out(isCodexHook() && !done ? { decision: "block", reason } : done ? { continue: false, stopReason: reason } : { decision: "block", reason, hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true } });

/**
 * Lines for the person at the next hook, never for the model: in Codex the notices (it has no bar), in a Claude
 * Code window without the monitor (VS Code) the messages that wait.
 */
async function personNotices(helper) {
  if (!helper) return [];
  const r = await request(helper, { event: "TakeNotices" }, 1000);
  const list = r && typeof r === "object" && Array.isArray(r.notices) ? r.notices : [];
  // (Claude Code: up to 4000 signs, so a line that the person typed and that did not go out comes back whole: session-app.ts unsent.)
  return list.filter((x) => typeof x === "string").map((x) => (isCodexHook() ? `peerlink: ${x.slice(0, 200)}.` : `peerlink: ${x.slice(0, 4000)}`));
}

/** The RunCommand request: big text (a paste) goes in a private file in the run folder, not in the socket line. */
function runCommandRequest(args, prefixed) {
  if (Buffer.byteLength(args, "utf8") <= 256 * 1024) return { event: "RunCommand", args, prefixed };
  const name = `in-${randomBytes(16).toString("hex")}.txt`;
  writeFileSync(path.join(runDir(), name), args, { mode: 0o600, flag: "wx" });
  return { event: "RunCommand", args_file: name, prefixed };
}

/** A prompt as one value: the helper knows the prompts that an agent scheduled, and such a prompt is not "typed by the person". */
const promptHash = (text) => (typeof text === "string" && text.trim() ? createHash("sha256").update(text.trim()).digest("hex") : undefined);

const event = process.argv[2];

/** Codex without a screen (codex exec, or a parent that cannot be read): no fast path (fail closed). */
function codexWithoutScreen(helper) {
  if (process.env.PEERLINK_TEST_CODEX_ARGS !== undefined && process.env.VITEST) return withoutScreen(process.env.PEERLINK_TEST_CODEX_ARGS, "codex");
  const agent = claudePid();
  if (!agent || agent <= 1) return true;
  try {
    if (WINDOWS) {
      // The helper looked at its Codex process when it started.
      if (typeof helper?.screen === "boolean") return !helper.screen;
      const all = processes();
      const codex = parentsIn(all, process.pid).map((p) => all.get(p).args).find((a) => /(^|\/)codex(\.js)?(\s|$)/.test(a));
      return !codex || withoutScreen(codex, "codex");
    }
    const { args } = processInfo(agent);
    return !args || withoutScreen(args, "codex");
  } catch {
    return true;
  }
}

async function main() {
  const input = (await readInput(1000)) ?? {};
  // Normally one helper. When peerlink is loaded twice in this session, the first one answers and the
  // others get the same facts about the turn, so a message through any of them is guarded.
  const [helper = null, ...others] = findHelpers(input.session_id);
  // A subagent's hook: Codex runs the prompt hook of a spawned agent with the root session's id, the agent's own turn id
  // and agent_id; Claude Code names agent_id for subagents and teammates. Its prompt is never the person's, and its turn
  // id and its Stop are not the turn's (MF2 of the fifth review).
  const subagent = typeof input.agent_id === "string" && input.agent_id !== "" && event !== "SubagentStart" && event !== "SubagentStop";
  // (Codex names the turn of each hook: a new id is a new turn. session-app.ts endProven.)
  const base = { event, session_id: input.session_id, ...(typeof input.transcript_path === "string" ? { transcript: input.transcript_path } : {}), ...(!subagent && typeof input.turn_id === "string" && input.turn_id ? { turn_id: input.turn_id.slice(0, 200) } : {}) };
  const tell = (msg, waitMs) => Promise.all(others.map((h) => request(h, msg, waitMs)));
  switch (event) {
    case "Scheduled": {
      // The agent schedules a prompt for later (CronCreate, ScheduleWakeup, RemoteTrigger). When it comes, it looks like a
      // prompt of the person. The helper notes its text: for peerlink it is never the person's own typed line.
      // Every text in the tool's input, whatever its fields are called (a field that this version does not know can hold
      // the prompt too; a text that is JSON is opened).
      const texts = [];
      const collect = (v, depth) => {
        if (texts.length >= 200 || depth > 6) return;
        if (typeof v === "string") {
          if (!v.trim()) return;
          texts.push(v);
          if (/^\s*[[{]/.test(v) && v.length < 200_000) {
            try {
              collect(JSON.parse(v), depth + 1);
            } catch {
              /* plain text */
            }
          }
        } else if (Array.isArray(v)) for (const x of v) collect(x, depth + 1);
        else if (v && typeof v === "object") for (const x of Object.values(v)) collect(x, depth + 1);
      };
      const refuse = (reason) => out({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
      // An input that cannot be read: the prompt in it cannot be checked or noted, so it is not scheduled.
      if (!input || typeof input !== "object" || input.tool_input === null || typeof input.tool_input !== "object") {
        refuse("peerlink could not read this schedule call, so it was not scheduled.");
        return;
      }
      collect(input.tool_input, 0);
      // A prompt for later that is a peerlink command ("peerlink share with eve", "/peerlink-share ...") is never made by
      // an agent: when it came, it would look like a line that the person typed. In every turn, also the person's own.
      if (texts.some(holdsPeerlinkLine)) {
        refuse("peerlink: a scheduled prompt cannot hold a peerlink command. A peerlink command is only a line that the user types themselves. Schedule the prompt without that line.");
        return;
      }
      const hashes = texts.map(promptHash).filter(Boolean);
      const helpers = [helper, ...others].filter(Boolean);
      if (!hashes.length || !helpers.length) return;
      // Every helper that runs notes the prompt (and saves it for a session that opens later). One that does not answer
      // would take the prompt for a typed line: then the prompt is not scheduled.
      const told = await Promise.all(helpers.map((h) => request(h, { event: "Scheduled", hashes }, 3000)));
      if (told.some((r) => !r || typeof r !== "object" || r.ok !== true)) refuse("peerlink could not note this scheduled prompt, so it was not scheduled. Try it again in a moment.");
      return;
    }
    case "SessionStart": {
      // The helper writes the guard's taint file under Claude Code's process id: tell it the id. It answers
      // with who can reach this session, so a shared session is never forgotten.
      const start = { ...base, source: input.source, claude_pid: claudePid() };
      const [reach] = await Promise.all([helper ? request(helper, start, 1500, null) : null, tell(start, 1500)]);
      const shared = Array.isArray(reach?.shared_with) ? reach.shared_with.filter((x) => typeof x === "string").map((x) => x.replace(/[\u0000-\u001f\u007f"<>]/g, " ").slice(0, 40)) : [];
      const and = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : xs[0]);
      const sharedLine = shared.length
        ? `peerlink: this session is shared with ${and(shared)}. To stop it: peerlink unshare`
        : null;
      // Its MCP stays open when the session closes: the person hears it at each start.
      const mcp = typeof reach?.mcp === "string" ? reach.mcp.replace(/[\u0000-\u001f\u007f"<>]/g, " ").slice(0, 300) : "";
      // Shown to the user once, at the start of a session started with peerlink.
      // The model gets a short note (the user does not see it): plain peerlink phrases go to the command tool.
      const forms =
        'peerlink is on. Short requests like "invite" (no name), "accept <link>", "message <name>: <text>", "reply <name>: <text>", "send <name> the file <file>", "stop files from <name>", "share with <name>", "peerlink status" are peerlink requests about people, not about project files (a line that a peerlink hook stopped was done already: never do it again): call the peerlink command tool directly with that form, in one step (no skill and no tool search first). If the person or message is unclear, ask and send nothing.';
      const ctx = isCodexHook()
        ? `${forms} A prompt made only of lines that start with "peerlink: " comes from peerlink: follow the peerlink instructions (the line shows the message; call read_held with the id after # only when the text ends with "…", or for files or a task).`
        : forms;
      const first = input.source === "startup" || input.source === undefined;
      // What is new: "This new session is shared with nobody", or a name that another session has now.
      const news = (Array.isArray(reach?.news) ? reach.news : []).filter((x) => typeof x === "string").slice(0, 6).map((x) => x.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300));
      const message = [sharedLine, mcp, ...news].filter(Boolean).map((x, i) => (i || x.startsWith("peerlink: ") ? x : `peerlink: ${x}`)).join("\n") || (first ? "peerlink is on in this session. To connect with a person: peerlink invite" : null);
      out({ ...(message ? { systemMessage: message } : {}), hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } });
      return;
    }
    case "UserPromptSubmit": {
      // A subagent's prompt: no command, no yes, no end of the guard; for the helper it is work of the turn that runs.
      if (subagent) {
        if (helper) await request(helper, { ...base, subagent: true }, 1500);
        return;
      }
      // Fast path (Claude Code): an exact peerlink command that the user typed runs in the helper, with
      // no model turn; its answer is shown to the user and the prompt goes no further. The helper
      // checks the form first and answers handled:false when it is not exact (then the model handles it).
      // "peerlink invite" works here too (the form for sessions where peerlink is not on yet):
      // the word peerlink makes it clear, so "peerlink add" is an invite with no question.
      // "/peerlink status" is the same command, typed as a slash command.
      // The user stopped the last turn with Esc (no Stop hook comes then) and types: that turn is over.
      // (The agent's own mark of the Esc is a proof that the turn ended: interrupted.)
      if (helper && userTyped(input.prompt) && lastTurnStopped(input.transcript_path)) await Promise.all([request(helper, { ...base, event: "Stop", interrupted: true }, 1000), tell({ ...base, event: "Stop", interrupted: true }, 1000)]);
      const form = typedCommand(input.prompt);
      const said = form.text;
      const typedPeerlink = AFTER_PEERLINK.test(said);
      const fastArgs = typedPeerlink ? said.replace(AFTER_PEERLINK, "").replace(/^add(?=\s+\S+$|$)/i, "invite") : said;
      // A pasted message or task (Claude Code wraps a paste; after "peerlink message" line breaks are the
      // text's) never goes on to the model: the model would have to copy all of it.
      // A short prompt can be the yes to a question that a "!" command of the person printed.
      const printed = !isCodexHook() && said.length <= 80 && userTyped(input.prompt) ? shellScreen(input.transcript_path, input.prompt) : "";
      const screen = printed ? { screen: printed } : {};
      const pastedMessage = /^(?:(?:message|reply|task)\b|\d{1,2}\s*:)/i.test(fastArgs) && (/<pasted_content id="/.test(fastArgs) || (typedPeerlink && fastArgs.includes("\n")));
      // Codex: only the peerlink form (the one the user learns) and a plain yes or no (the helper takes it
      // only for its own open question), and never without a screen (codex exec).
      const codexOk = !isCodexHook() || (/^(?:[/$]?peerlink(?=\s|-to-)|(?:yes|no)$)/i.test(said) && !codexWithoutScreen(helper));
      if (codexOk && helper && form.say && userTyped(input.prompt) && !channelTags(input.prompt).length && !monitorTags(input.prompt).length) {
        block(form.say, true);
        return;
      }
      if (codexOk && helper && fastArgs && (FAST.test(fastArgs) || (typedPeerlink && PREFIXED_COMMAND.test(fastArgs))) && userTyped(input.prompt) && !channelTags(input.prompt).length && !monitorTags(input.prompt).length) {
        // Claude Code allows this hook 25 s (hooks.json); stop at 20 s so peerlink always answers first.
        let req = null;
        try {
          req = { ...runCommandRequest(fastArgs, typedPeerlink), ...screen, prompt_hash: promptHash(input.prompt) };
        } catch {
          /* the run folder cannot be written: answered below */
        }
        const r = req ? await request(helper, { ...req, session_id: input.session_id }, 20000, "timeout") : null;
        if (r === "timeout") {
          block("peerlink still works on this\n\n  To see the result in a moment: peerlink status", isCodexHook());
          return;
        }
        if (r && typeof r === "object" && r.handled === true && typeof r.say === "string") {
          // Claude Code: a task was sent; the prompt goes on to the model for ONE step, to start the
          // task-watch subagent (the task's row with its status panel, like a local subagent).
          if (!isCodexHook() && typeof r.watch === "string" && /^[0-9A-Za-z]{6,40}$/.test(r.watch)) {
            const ref = r.watch.slice(-8);
            out({
              systemMessage: r.say,
              hookSpecificOutput: {
                hookEventName: "UserPromptSubmit",
                additionalContext: `peerlink already sent this task (#${ref}); never send it again. Call the Agent tool once: subagent_type "peerlink:task-watch", description "peerlink: task #${ref}", prompt "#${ref}", in the background. Then say in one short line that the task was sent and is followed.`,
              },
            });
            return;
          }
          // Done: the input box must be empty. A long text (it would stay in the model's history), and a text that
          // was not sent, take the other way: Claude Code puts the prompt back in the input box.
          // Other people's messages (a window without the monitor) never go in a stopped prompt's text: the model can
          // read that later. A blocked prompt's text is only for the person.
          const waiting = isCodexHook() ? [] : await personNotices(helper);
          // (While a turn runs, always the form that rejects only this prompt: "continue": false would end the running turn.)
          block([r.say, ...waiting].join("\n"), r.mid !== true && (isCodexHook() ? !PRIVATE_LINE.test(fastArgs) : (!waiting.length && said.length <= 2000 && !PRIVATE_LINE.test(fastArgs) && !/still in the input box/.test(r.say))));
          return;
        }
        if (pastedMessage && !(r && typeof r === "object" && r.handled === false)) {
          block("peerlink did not answer, so nothing was sent. Your text is still in the input box: press Enter to try again. If it happens again, type: peerlink doctor");
          return;
        }
      }
      // Channel tags (advanced mode) and lines from peerlink's monitor (the default) carry the same facts.
      const mon = monitorTags(input.prompt);
      const tags = [...channelTags(input.prompt), ...mon];
      const fromPeer = tags.filter(fromPeerOrHook);
      const recentPush = helper?.last_push_at && Date.now() - helper.last_push_at < 5000 && (helper.last_push_kind === "peer" || helper.last_push_kind === "hook");
      const typed = userTyped(input.prompt);
      // Guarded turn: it carries a peer or hook event, starts within 5 s after one was pushed, or was
      // started by a peerlink notice line (a notice can name things another person chose).
      const notice = tags.some((t) => !fromPeerOrHook(t)); // monitor lines and channel tags of kind "system"
      const tainted = Boolean(fromPeer.length || recentPush || notice);
      const from = fromPeer[0]?.from_name || fromPeer[0]?.hook_name || helper?.last_push_from || (notice && !fromPeer.length ? "a peerlink notice" : "a peer");
      // A turn with only one webhook's events: that hook's allowed commands apply. A peer message
      // or a second hook removes them.
      const oneHook =
        fromPeer.length > 0 && fromPeer.every((t) => t.kinds.length === 1 && t.kinds[0] === "hook" && t.hook_name && t.hook_name === fromPeer[0].hook_name)
          ? fromPeer[0].hook_name
          : null;
      const before = readTaint();
      // The helper keeps the turn state (it also knows about pushes the prompt does not show).
      const sources = sourcesOfTags(fromPeer);
      // Background agents that finished (their result is in this prompt): the helper knows which ran a peer's task.
      const agentIds = finishedAgentIds(input.prompt);
      // (A typed prompt names the guard file that is there: a helper that started again in a guarded turn adopts it.)
      const facts = { ...base, prompt_hash: promptHash(input.prompt), msg_ids: tags.map((t) => t.msg_id).filter(Boolean), user_typed: typed, ...(typed && before?.tainted === true ? { guard: { tainted: true, from: typeof before.from === "string" ? before.from.slice(0, 80) : "a peer" } } : {}), ...(typed ? { said: input.prompt.trim().length <= 200 ? input.prompt.trim() : "", tells_last: true, ...screen } : {}), tainted, from, sources, ...(mon.length ? { monitor: true } : {}), ...(fromPeer.length ? { hook: oneHook } : {}), ...(agentIds.length ? { agent_ids: agentIds } : {}) };
      const [r, more] = await Promise.all([request(helper, facts, 1500), tell(facts, 1500)]);
      const also = more.find((x) => x && typeof x === "object" && x.tainted === true);
      const state =
        r && typeof r === "object" && typeof r.tainted === "boolean"
          ? r.tainted || !also
            ? r
            : { ...also, hook: null }
          : // No answer: decide here. A prompt that is not typed keeps an earlier guard on.
            tainted
            ? {
                tainted: true,
                from,
                exposed: before?.exposed === true,
                hook: before ? (before.hook === oneHook ? oneHook : null) : oneHook,
              }
            : // (A typed prompt too, when a helper runs and did not answer: only the helper knows whether the guarded
              // turn has ended. With no helper at all nothing can have arrived.)
              before && (!typed || helper)
              ? before
              : { tainted: false };
      if (state.tainted) {
        writeTaint({
          tainted: true,
          since: Date.now(),
          from: state.from || from,
          exposed: state.exposed === true,
          hook: typeof state.hook === "string" ? state.hook : null,
          ...(["wait", "allowed", "me", "yes"].includes(state.access) ? { access: state.access } : {}),
          // (The helper's number of this turn, for other programs that read the guard file.)
          ...(typeof state.turn === "number" ? { turn: state.turn } : {}),
        });
      }
      else clearTaint();
      // A notice from the helper for the user (for example: the inbox monitor stopped), and in Codex
      // (no bar) the notices for the person ("Sara accepted your invite"). Never to the model.
      const lines = [r && typeof r === "object" && typeof r.notice === "string" ? r.notice.slice(0, 4000) : "", ...(await personNotices(helper))].filter(Boolean);
      // For the model: in Codex the rules after the helper woke, and in every agent what the user decided for the person whose
      // message started this turn (session-app.ts). Only the helper writes it; no text of another person is in it.
      const context = r && typeof r === "object" && typeof r.context === "string" ? r.context.slice(0, 8000) : "";
      if (lines.length || context)
        out({ ...(lines.length ? { systemMessage: lines.join("\n") } : {}), ...(context ? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context } } : {}) });
      return;
    }
    case "Stop": {
      // A subagent's Stop is not the end of the turn: work of the turn that runs.
      if (subagent) {
        if (helper) await request(helper, { ...base, event: "ToolSeen" }, 500);
        return;
      }
      // Async hook: it may run after the next turn has started, so it does not touch
      // the taint flag. UserPromptSubmit sets or clears it at the start of every turn.
      // With its last answer: peerlink sees whether the agent showed an open question to the person.
      const end = { ...base, last: typeof input.last_assistant_message === "string" ? input.last_assistant_message.slice(0, 100_000) : "" };
      await Promise.all([signal(helper, end), tell(end, 60)]);
      const lines = await personNotices(helper);
      if (lines.length) out({ systemMessage: lines.join("\n") });
      return;
    }
    case "SubagentStart":
      // A task-watch subagent starts: the helper marks its result (another person's text) as guarded. Any
      // subagent that a guarded turn starts stays guarded until it ends.
      if (typeof input.agent_id === "string") await request(helper, { ...base, agent_id: input.agent_id, agent_type: typeof input.agent_type === "string" ? input.agent_type : null }, 1500);
      return;
    case "SubagentStop":
      // A subagent ended: if it ran a peer's task, the helper closes that task (receipt, next task).
      if (typeof input.agent_id === "string") await request(helper, { ...base, agent_id: input.agent_id, agent_type: typeof input.agent_type === "string" ? input.agent_type : null }, 1500);
      return;
    case "Notification":
      // (checked: peerlink's module in Claude Code read the session's own state, idle.)
      await signal(helper, { ...base, notification_type: input.notification_type, ...(input.checked === true ? { checked: true } : {}), ...(typeof input.at === "number" ? { at: input.at } : {}) });
      return;
    case "PromptIdle":
      // peerlink's module in Claude Code: the session's own state was idle when the person typed (session-app.ts endProven).
      // (at: when the module saw the session idle; the helper counts it only for a turn that started before it. MF3.)
      if (helper) await request(helper, { ...base, ...(typeof input.at === "number" ? { at: input.at } : {}) }, 1500);
      return;
    case "SessionEnd":
      clearTaint();
      await Promise.all([signal(helper, { ...base, reason: input.reason }, 300), tell({ ...base, reason: input.reason }, 300)]);
      return;
    default:
  }
}

main()
  // The hook of the schedule tools fails closed: with an error the prompt was not checked and not noted (hooks.json
  // blocks the tool call on this exit code). Every other event keeps the agent working.
  .then(() => 0, () => (process.argv[2] === "Scheduled" ? 2 : 0))
  .then((code) => process.exit(code));
