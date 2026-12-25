#!/usr/bin/env node
// Plugin hook: tell this session's peerlink helper what Claude is doing.
// Usage (from hooks.json): node signal.mjs <SessionStart|UserPromptSubmit|Stop|Notification|SessionEnd>
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { sourcesOfTags } from "./approval.mjs";
import { AFTER_PEERLINK, FAST, linksApart, PREFIXED_COMMAND, PRIVATE_LINE, ROOT_TAKEN, personLine, bareCode, bareSecret, codeWaits, goneLine, knownFirstWord, unknownWord, holdsPeerlinkLine, rooted, typedCommand, rootHere, shown, channelTags, clearLines, claudePid, clearTaint, finishedAgentIds, findHelpers, fromPeerOrHook, isCodexHook, lastTurnStopped, monitorTags, out, processInfo, readInput, readTaint, request, shellScreen, runDir, signal, userTyped, withoutScreen, writeTaint, waitForHelpers, WAKE_PROMPT, askService, noteEnded, besideLine, besideOld, besideWait, clearStale, markStale, runBeside, staleFor, stopRunBeside } from "./lib.mjs";
import { WINDOWS, parentsIn, processes } from "./windows.mjs";

/**
 * Stop the prompt with peerlink's answer. `done`: the input box is empty after it. Else the prompt is blocked: in Claude
 * Code it comes back into the input box, and the model never sees it.
 * Codex: always a stopped prompt, "Hook stopped" (FORM-009). Codex treats a stopped and a blocked prompt the same way: the
 * box is empty, the prompt is in neither the model's history nor the session's record (codex-rs core turn.rs: only
 * should_stop counts), also while a turn runs. Only the label differs, and "Blocked by hook" reads as a refusal: a
 * success must never look like one. `notes`: notices that waited (Codex): an entry of their own in the same item, above
 * the answer, so the answer and its one next step stay the last lines.
 */
const block = (say, done = false, notes = []) => {
  const reason = clearLines(isCodexHook() ? say.replace("Your text is still in the input box: press Enter to try again", "To try again, press the up arrow, then Enter").replace("press Enter again (your text is still in the input box)", "press the up arrow, then Enter").replace("Your text is still in the input box: press Enter when the work ended.", "When the work ended: press the up arrow, then Enter.") : say);
  show(isCodexHook() ? { continue: false, stopReason: reason, ...(notes.length ? { systemMessage: notes.join("\n") } : {}) } : done ? { continue: false, stopReason: reason } : { decision: "block", reason, hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true } });
};

/**
 * Lines for the person at the next hook, never for the model: in Codex the notices (it has no bar), in a Claude
 * Code window without the monitor (VS Code) the messages that wait.
 */
async function personNotices(helper) {
  if (!helper) return [];
  const r = await request(helper, { event: "TakeNotices" }, 1000);
  const list = r && typeof r === "object" && Array.isArray(r.notices) ? r.notices : [];
  // (Claude Code: up to 4000 signs, so a line that the person typed and that did not go out comes back whole: session-app.ts unsent.
  // Codex draws every line of a hook's text, never cut: each notice whole, with peerlink: in front (FORM-010, lib.mjs personLine).)
  return list.filter((x) => typeof x === "string").map((x) => (isCodexHook() ? personLine(x) : `peerlink: ${x.slice(0, 4000)}`));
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

/**
 * What a person reads has the form of this window ("/peer status", "$peerlink status"); what the model reads stays as it is.
 * (A long link stands alone in Codex. In Claude Code, register.js draws it by the width of the window.)
 */
let root = "peerlink";
const show = (o) => out({ ...o, ...Object.fromEntries(["systemMessage", "stopReason", "reason"].filter((k) => typeof o[k] === "string").map((k) => [k, isCodexHook() ? linksApart(shown(o[k], root)) : shown(o[k], root)])) });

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
  root = rootHere(input);
  // Normally one helper. When peerlink is loaded twice in this session, the first one answers and the
  // others get the same facts about the turn, so a message through any of them is guarded.
  let [helper = null, ...others] = findHelpers(input.session_id);
  // A subagent's hook: Codex runs the prompt hook of a spawned agent with the root session's id, the agent's own turn id
  // and agent_id; Claude Code names agent_id for subagents and teammates. Its prompt is never the person's, and its turn
  // id and its Stop are not the turn's (MF2 of the fifth review).
  const subagent = typeof input.agent_id === "string" && input.agent_id !== "" && event !== "SubagentStart" && event !== "SubagentStop";
  // (Codex names the turn of each hook: a new id is a new turn. session-app.ts endProven.)
  // (session_title: the title of the conversation, as Claude Code shows it: a shared session takes it as its name.)
  const base = { event, session_id: input.session_id, ...(typeof input.session_title === "string" && input.session_title.trim() ? { title: input.session_title.trim().slice(0, 80) } : {}), ...(typeof input.transcript_path === "string" ? { transcript: input.transcript_path } : {}), ...(!subagent && typeof input.turn_id === "string" && input.turn_id ? { turn_id: input.turn_id.slice(0, 200) } : {}) };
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
        refuse("Not scheduled: peerlink could not read this call.");
        return;
      }
      collect(input.tool_input, 0);
      // A prompt for later that is a peerlink command ("peerlink share with eve", "/peerlink-share ...") is never made by
      // an agent: when it came, it would look like a line that the person typed. In every turn, also the person's own.
      if (texts.some(holdsPeerlinkLine)) {
        refuse("Not scheduled: a scheduled prompt cannot hold a peerlink command. Only the user types those. Schedule it without that line.");
        return;
      }
      const hashes = texts.map(promptHash).filter(Boolean);
      const helpers = [helper, ...others].filter(Boolean);
      if (!hashes.length) return;
      // No helper runs to note it: it could later look typed by the user, so it is not scheduled (closed when unsure).
      if (!helpers.length) {
        refuse("Not scheduled: no peerlink helper runs now. Try it again in a moment.");
        return;
      }
      // Every helper that runs notes the prompt (and saves it for a session that opens later). One that does not answer
      // would take the prompt for a typed line: then the prompt is not scheduled.
      const told = await Promise.all(helpers.map((h) => request(h, { event: "Scheduled", hashes }, 3000)));
      if (told.some((r) => !r || typeof r !== "object" || r.ok !== true)) refuse("Not scheduled: peerlink could not note it. Try it again in a moment.");
      return;
    }
    case "SessionStart": {
      // A run with no window works in this conversation (the person opened its window meanwhile): the window says so. The
      // helper of this window starts after the run. (Codex locks such a window itself.)
      // (Codex: its helper needs this start; the hold of the prompt says it there.)
      const beside = isCodexHook() ? null : runBeside(input.session_id);
      if (beside) {
        markStale(input.session_id, beside.for);
        show({ systemMessage: besideLine(beside), hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "" } });
        return;
      }
      // The window read the conversation again, after the run: it shows all of it now.
      if (!isCodexHook()) clearStale(input.session_id);
      // The helper writes the guard's taint file under Claude Code's process id: tell it the id. It answers
      // with who can reach this session, so a shared session is never forgotten.
      const start = { ...base, source: input.source, claude_pid: claudePid() };
      const [reach] = await Promise.all([helper ? request(helper, start, 1500, null) : null, tell(start, 1500)]);
      const shared = Array.isArray(reach?.shared_with) ? reach.shared_with.filter((x) => typeof x === "string").map((x) => x.replace(/[\u0000-\u001f\u007f"<>]/g, " ").slice(0, 40)) : [];
      const and = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : xs[0]);
      const sharedLine = shared.length
        ? `peerlink: this session is shared with ${and(shared)}\n  To stop it: peerlink unshare`
        : null;
      // Its MCP stays open when the session closes: the person hears it at each start.
      const mcp = typeof reach?.mcp === "string" ? reach.mcp.replace(/[\u0000-\u001f\u007f"<>]/g, " ").slice(0, 300) : "";
      // Shown to the user once, at the start of a session started with peerlink.
      // The model gets a short note (the user does not see it): plain peerlink phrases go to the command tool.
      const forms =
        'peerlink is on. Short requests like "invite" (no name), "accept <link>", "message <name>: <text>", "reply <name>: <text>" (a file goes with it: "@<path>"), "share with <name>", "peerlink status" are peerlink requests about people, not about project files (a line that a peerlink hook stopped was done already: never do it again): call the peerlink command tool directly with that form, in one step (no skill and no tool search first). If the person or message is unclear, ask and send nothing.';
      const ctx = isCodexHook()
        ? `${forms} A prompt made only of lines that start with "peerlink: " comes from peerlink: follow the peerlink instructions (the line shows the message; call read_held with the id after # only when the text ends with "…", or for files).`
        : forms;
      const first = input.source === "startup" || input.source === undefined;
      // What is new: "This new session is shared with nobody", or a name that another session has now.
      const news = (Array.isArray(reach?.news) ? reach.news : []).filter((x) => typeof x === "string").slice(0, 6).map((x) => x.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300));
      // (Each line is one item: each one starts with peerlink:, FORM-010.)
      const message = [sharedLine, mcp, ...news].filter(Boolean).map((x) => (x.startsWith("peerlink: ") ? x : `peerlink: ${x}`)).join("\n") || (first ? "peerlink is on in this session\n  To connect with a person: peerlink invite" : null);
      show({ ...(message ? { systemMessage: message } : {}), hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } });
      return;
    }
    case "UserPromptSubmit": {
      // A subagent's prompt: no command, no yes, no end of the guard; for the helper it is work of the turn that runs.
      if (subagent) {
        if (helper) await request(helper, { ...base, subagent: true }, 1500);
        return;
      }
      // A run with no window (wake.ts): Claude Code runs this hook some milliseconds after it started peerlink's helper, before
      // that helper is ready. The hook of the run's one fixed prompt waits for the run's own helper (at most 12 seconds).
      if (!helper && process.env.PEERLINK_WAKE_RUN && typeof input.prompt === "string" && input.prompt.trim() === WAKE_PROMPT) [helper = null, ...others] = await waitForHelpers(input.session_id, 12000);
      // The secret of a service alone, while a webhook waits for it: it is the line "webhook start sentry <secret>", so it is a
      // private line from here on, and the model never reads it.
      const pasted = userTyped(input.prompt) && !channelTags(input.prompt).length && !monitorTags(input.prompt).length ? bareSecret(input.prompt) : null;
      if (pasted) input.prompt = pasted;
      // Fast path (Claude Code): an exact peerlink command that the user typed runs in the helper, with
      // no model turn; its answer is shown to the user and the prompt goes no further. The helper
      // checks the form first and answers handled:false when it is not exact (then the model handles it).
      // "peerlink invite" works here too (the form for sessions where peerlink is not on yet):
      // the word peerlink makes it clear, so "peerlink add" is an invite with no question.
      // "/peer status" is the same command, typed as a slash command (in Codex: "$peerlink status").
      // The user stopped the last turn with Esc (no Stop hook comes then) and types: that turn is over.
      // (The agent's own mark of the Esc is a proof that the turn ended: interrupted.)
      if (helper && userTyped(input.prompt) && lastTurnStopped(input.transcript_path)) await Promise.all([request(helper, { ...base, event: "Stop", interrupted: true }, 1000), tell({ ...base, event: "Stop", interrupted: true }, 1000)]);
      // An old slash command of an earlier version ("/peerlink-share sara", "/peerlink status"), where the root is "/peer"
      // now: no command, and the person reads the new form. (Claude Code itself refuses a slash name that nobody
      // registered, often before any hook: this is for a line that reaches this hook. Codex refuses every "/" line itself.)
      const old = !isCodexHook() && rootHere(input) !== ROOT_TAKEN && userTyped(input.prompt) ? /^\/peerlink(?:[-:]([a-z][a-z0-9-]{0,63}))?(?=\s|$)\s*(.*)$/is.exec(String(input.prompt ?? "").trim()) : null;
      if (old && !channelTags(input.prompt).length && !monitorTags(input.prompt).length) {
        const rest = old[2].replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 120);
        const word = (old[1] ?? "").toLowerCase();
        const line = word.startsWith("to-") ? "peerlink message" : word ? `peerlink ${word}${rest ? ` ${rest}` : ""}` : rest ? `peerlink ${rest}` : "peerlink help";
        block(`✗ Not done\n\n  /peerlink is /peer now.\n  To do it: ${line}`, true);
        return;
      }
      const form = typedCommand(input.prompt);
      const said = form.text;
      // Only a line with the root is a command ("/peer share sara", "$peerlink share sara", "peerlink share sara", and the
      // pasted line of an invite). A plain line, also "yes" and "share with sara", goes on to the agent as the person's words.
      const isCommand = rooted(said);
      // A word that peerlink does not know after a root with a sign ("/peer shar sara", "$peerlink mesage sara: hi"): peerlink
      // answers it, and nothing goes to the model. (The plain word peerlink with no sign can start a sentence about
      // peerlink, "peerlink build is red": that line goes to the agent.)
      const first = isCommand && /^\s*[/$]/.test(String(input.prompt ?? "")) ? /^peerlink\s+(\S+)\s*([\s\S]*)$/i.exec(said) : null;
      if (first && !knownFirstWord(first[1]) && userTyped(input.prompt) && !channelTags(input.prompt).length && !monitorTags(input.prompt).length) {
        block(unknownWord(first[1], first[2].split("\n")[0] ?? ""), true);
        return;
      }
      // A line of only 8 digits, typed while a code of a mail waits for this account (the address was typed in any
      // conversation, in a terminal or at setup): it is that code, and the model reads neither the line nor the answer.
      // With no open code, a line of digits goes to the model as before. (The one line with no root that peerlink takes
      // besides the pasted invite: the owner's order for the code of a mail, DESIGN-org 6.2 and F-O01.)
      const bare = helper !== null && bareCode(input.prompt) && codeWaits(input.session_id) && userTyped(input.prompt);
      // A word that peerlink has no more ("peerlink task sara: ..."): the helper answers it with one fixed text.
      const gone = goneLine(said);
      const typedPeerlink = Boolean(gone) || AFTER_PEERLINK.test(said) || bare;
      // ("msg" is the short word of "message"; only after the root.)
      const fastArgs = bare ? said : gone ?? (typedPeerlink ? said.replace(AFTER_PEERLINK, "").replace(/^add(?=\s+\S+$|$)/i, "invite").replace(/^msg(?=\s|$)/i, "message") : said);
      // A pasted message (Claude Code wraps a paste; after "peerlink message" line breaks are the
      // text's) never goes on to the model: the model would have to copy all of it.
      // A short prompt can be the yes to a question that a "!" command of the person printed.
      const printed = !isCodexHook() && said.length <= 80 && userTyped(input.prompt) ? shellScreen(input.transcript_path, input.prompt) : "";
      const screen = printed ? { screen: printed } : {};
      const pastedMessage = isCommand && /^(?:(?:message|reply)\b|\d{1,2}\s*:)/i.test(fastArgs) && (/<pasted_content id="/.test(fastArgs) || (typedPeerlink && fastArgs.includes("\n")));
      // Codex: never without a screen (codex exec).
      const codexOk = !isCodexHook() || !codexWithoutScreen(helper);
      let scheduledByAgent = false;
      if (codexOk && helper && form.say && userTyped(input.prompt) && !channelTags(input.prompt).length && !monitorTags(input.prompt).length) {
        block(form.say, true);
        return;
      }
      if (codexOk && helper && (isCommand || bare) && fastArgs && (gone || FAST.test(fastArgs) || (typedPeerlink && PREFIXED_COMMAND.test(fastArgs))) && userTyped(input.prompt) && !channelTags(input.prompt).length && !monitorTags(input.prompt).length) {
        // Claude Code allows this hook 25 s (hooks.json); stop at 20 s so peerlink always answers first.
        let req = null;
        try {
          // (The record of the conversation: a pasted or dragged picture of the line is found there: pictures.ts.)
          req = { ...runCommandRequest(fastArgs, typedPeerlink), rid: randomBytes(8).toString("hex"), ...screen, prompt_hash: promptHash(input.prompt), root, ...(bare ? { bare_code: true } : {}), ...(typeof input.transcript_path === "string" ? { transcript: input.transcript_path } : {}) };
        } catch {
          /* the run folder cannot be written: answered below */
        }
        // (The tests make the wait short: session-app.ts HOOK_ANSWER_MS.)
        const r = req ? await request(helper, { ...req, session_id: input.session_id }, (process.env.VITEST && Number(process.env.PEERLINK_TEST_HOOK_WAIT_MS)) || 20000, "timeout") : null;
        scheduledByAgent = Boolean(r && typeof r === "object" && r.handled === false && r.scheduled === true);
        if (r === "timeout") {
          // (The helper keeps the whole answer for the person only when the hook says that it stopped waiting.)
          await request(helper, { event: "HookGaveUp", rid: req.rid, session_id: input.session_id }, 1000);
          block("○ This takes longer than usual\n\n  The result shows at your next prompt, or with: peerlink status", isCodexHook());
          return;
        }
        if (r && typeof r === "object" && r.handled === true && typeof r.say === "string") {
          // Done: the input box must be empty. A long text (it would stay in the model's history), and a text that
          // was not sent, take the other way: Claude Code puts the prompt back in the input box.
          // Other people's messages (a window without the monitor) never go in a stopped prompt's text: the model can
          // read that later. A blocked prompt's text is only for the person.
          // (Codex: the notices that wait come with the answer, as an entry of their own: FORM-010.)
          const waiting = await personNotices(helper);
          // (Claude Code, while a turn runs: always the form that rejects only this prompt: "continue": false would end the running turn.)
          if (isCodexHook()) block(r.say, true, waiting);
          else block([r.say, ...waiting].join("\n"), r.mid !== true && !waiting.length && said.length <= 2000 && !PRIVATE_LINE.test(fastArgs) && !/still in the input box/.test(r.say));
          return;
        }
        if (pastedMessage && !(r && typeof r === "object" && r.handled === false)) {
          block("✗ Not sent: peerlink did not answer\n\n  Your text is still in the input box: press Enter to try again.\n  If it happens again: peerlink doctor");
          return;
        }
      }
      // A private line (a mail address, an org line with an address, a code; the 8 digits alone while a code waits) never
      // goes to the model, in any state of the turn: when the helper did not take it (none, no answer, or not handled), the
      // prompt stops here. (Not a prompt that the agent scheduled itself: the helper says so, and the model wrote it.)
      if (!scheduledByAgent && userTyped(input.prompt) && !channelTags(input.prompt).length && !monitorTags(input.prompt).length && ((typedPeerlink && PRIVATE_LINE.test(fastArgs)) || (bareCode(input.prompt) && codeWaits(input.session_id)))) {
        block("✗ Nothing done: peerlink could not take this line now\n\n  Nothing went to your agent. Type it again in a moment.");
        return;
      }
      // peerlink's module in Claude Code asked for the answer to a "/peer" line (register.js answer): the line is shown, and
      // no prompt goes to the model, so no turn starts. Nothing more happens here (never a turn that runs for the helper).
      if (input.peerlink_display === true) return;
      // Two writers: while a run with no window works in this conversation, no prompt of this window starts (it stays in
      // the input box). After the run a window that opened before its end must read the conversation again first: Claude
      // Code keeps the conversation in the window's memory, and the end of the run is not in it.
      // Codex: a run goes through Codex's own background program, which also serves the window, so the window shows the run's
      // end by itself (no /resume), but its prompt would join the run's turn: it is held the same way. (The run's own prompt is
      // peerlink's fixed line: never held.)
      {
        const codexHook = isCodexHook();
        const runPrompt = typeof input.prompt === "string" && input.prompt.trim() === WAKE_PROMPT;
        const beside = runPrompt ? null : runBeside(input.session_id);
        const old = beside || codexHook ? null : staleFor(input.session_id);
        if (beside || old) {
          if (/^[/$]?peerlink\s+stop\s+work$/i.test(said.trim())) {
            const r = beside ? await stopRunBeside(input.session_id) : null;
            block(r && r.stopped === true ? `✓ Stopped the work for ${beside.for}${codexHook ? "" : "\n\n  To go on here: type /resume and choose this conversation again"}` : "○ No work runs here now", true);
            if (beside && !codexHook) markStale(input.session_id, beside.for);
            return;
          }
          if (beside && !codexHook) markStale(input.session_id, beside.for);
          block(beside ? besideWait(beside) : besideOld(old));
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
      // (peerlink's own fixed lines, as the doctor's test event, hold no word of anybody else: they guard nothing.)
      const notice = tags.some((t) => !fromPeerOrHook(t) && t.own !== true); // monitor lines and channel tags of kind "system"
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
      // Background agents that finished (their result is in this prompt): the helper knows which a guarded turn started.
      const agentIds = finishedAgentIds(input.prompt);
      // (A typed prompt names the guard file that is there: a helper that started again in a guarded turn adopts it.)
      const facts = { ...base, prompt_hash: promptHash(input.prompt), msg_ids: tags.map((t) => t.msg_id).filter(Boolean), user_typed: typed, ...(typed && before?.tainted === true ? { guard: { tainted: true, from: typeof before.from === "string" ? before.from.slice(0, 80) : "a peer" } } : {}), ...(typed ? { said: input.prompt.trim().length <= 200 ? input.prompt.trim() : "", tells_last: true, ...screen } : {}), tainted, from, sources, ...(mon.length ? { monitor: true } : {}), ...(fromPeer.length ? { hook: oneHook } : {}), ...(agentIds.length ? { agent_ids: agentIds } : {}) };
      // A run with no window: its one prompt is peerlink's own fixed line, and the helper answers with the messages that the
      // run was started for (it takes them from the background service first, so it gets more time).
      const wake = typeof input.prompt === "string" && input.prompt.trim() === WAKE_PROMPT;
      const [r, more] = await Promise.all([request(helper, wake ? { ...facts, wake: true } : facts, wake ? 11000 : 1500), tell(facts, 1500)]);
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
          ...(["wait", "read", "allowed", "me", "yes"].includes(state.access) ? { access: state.access } : {}),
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
        show({ ...(lines.length ? { systemMessage: lines.join("\n") } : {}), ...(context ? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context } } : {}) });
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
      if (lines.length) show({ systemMessage: lines.join("\n") });
      return;
    }
    case "SubagentStart":
      // A subagent that a guarded turn starts stays guarded until it ends: the helper marks it.
      if (typeof input.agent_id === "string") await request(helper, { ...base, agent_id: input.agent_id, agent_type: typeof input.agent_type === "string" ? input.agent_type : null }, 1500);
      return;
    case "SubagentStop":
      // A subagent ended: the helper takes its mark away.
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
      // The window ends in the normal way. Claude Code ends peerlink's helper in this same moment, so the hook itself
      // tells the background service (when one runs): a session with a strong row is then held for its sender. (/clear and
      // /resume end a conversation, not the window.)
      // Claude Code 2.1.352 runs this hook 2 seconds after it ended the helper (SIGINT, then SIGTERM): the word names the
      // agent's own process, which still lives here, and only the record of this window is marked by it. (Not in a run:
      // its helper holds nothing of its own.)
      if (!isCodexHook() && !process.env.PEERLINK_WAKE_RUN && input.reason !== "clear" && input.reason !== "resume" && typeof input.session_id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(input.session_id)) {
        const agentPid = claudePid();
        noteEnded(input.session_id, agentPid);
        await askService({ event: "Ended", conv: input.session_id, ...(Number.isInteger(agentPid) && agentPid > 1 ? { agent_pid: agentPid } : {}) }, 400);
      }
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
