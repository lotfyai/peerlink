#!/usr/bin/env node
// Plugin hook: tell this session's peerlink helper what Claude is doing.
// Usage (from hooks.json): node signal.mjs <SessionStart|UserPromptSubmit|Stop|Notification|SessionEnd>
import { sourcesOfTags, turnCiAllowed, turnLevel } from "./approval.mjs";
import { channelTags, claudePid, clearTaint, findHelper, fromPeerOrHook, isCodexHook, monitorTags, out, readInput, readTaint, request, signal, userTyped, writeTaint } from "./lib.mjs";

const event = process.argv[2];

/** Forms the fast path may try (the helper checks each one again before it does anything). */
const FAST = /^(yes|no|accept\s+https:\/\/peerlink-cli\.com\/i\/\S+|message\s+[^:\n]{1,80}:\s*\S[\s\S]*|reply(?:\s+[^:\n]{1,40})?\s*:\s*\S[\s\S]*|(?:add|invite)\s+[\p{L}\p{N}][\p{L}\p{N}_.-]{0,39}|share with\s+\S{1,40}|unshare\s+\S{1,40}|peerlink (status|help|doctor)|send\s+\S{1,40}\s+the\s+files?\s+.+|file\s+[^:\n]{1,40}:\s*\S.*|(?:stop|allow)\s+files\s+from\s+\S{1,40}|files(?:\s+(?:on|off)(?:\s+\S{1,40})?)?|ask\s+\S{1,40}\s+for\s+access|(?:allow|deny)\s+\S{1,40}|get\s+\S.{0,119}|level\s+(?:ask|trusted|auto)(?:\s+for\s+\S{1,40})?)$/iu;

async function main() {
  const input = (await readInput(1000)) ?? {};
  const helper = findHelper(input.session_id);
  const base = { event, session_id: input.session_id };
  switch (event) {
    case "SessionStart": {
      // The helper writes the guard's taint file under Claude Code's process id: tell it the id. It answers
      // with who can reach this session, so a shared session is never forgotten.
      const reach = helper ? await request(helper, { ...base, source: input.source, claude_pid: claudePid() }, 1500, null) : null;
      const shared = Array.isArray(reach?.shared_with) ? reach.shared_with.filter((x) => typeof x === "string").map((x) => x.replace(/[\u0000-\u001f\u007f"<>]/g, " ").slice(0, 40)) : [];
      const linked = Array.isArray(reach?.linked_with) ? reach.linked_with.filter((x) => typeof x === "string").map((x) => x.replace(/[\u0000-\u001f\u007f"<>]/g, " ").slice(0, 40)) : [];
      const and = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : xs[0]);
      const sharedLine = shared.length
        ? `peerlink: this session is shared with ${and(shared)}${linked.length ? ` and linked with your session ${and(linked)}` : ""}. They can send messages to it. To stop: unshare <name>.`
        : linked.length
          ? `peerlink: this session is linked with your session ${and(linked)}.`
          : null;
      // Shown to the user once, at the start of a session started with peerlink.
      // The model gets a short note (the user does not see it): plain peerlink phrases go to the command tool.
      const forms =
        'peerlink is on. Short requests like "add <name>", "accept <link>", "message <name>: <text>", "reply <name>: <text>", "send <name> the file <file>", "stop files from <name>", "share with <name>", "peerlink status" are peerlink requests about people, not about project files: call the peerlink command tool directly with that form, in one step (no skill and no tool search first). If the person or message is unclear, ask and send nothing.';
      const ctx = isCodexHook()
        ? `${forms} A prompt made only of lines that start with "peerlink: " comes from peerlink: follow the peerlink instructions (read_held with the id after #).`
        : forms;
      const first = input.source === "startup" || input.source === undefined;
      const message = sharedLine ?? (first ? "peerlink is on. Type: add <name> to invite someone, or accept <link> if you got an invite link." : null);
      out({ ...(message ? { systemMessage: message } : {}), hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } });
      return;
    }
    case "UserPromptSubmit": {
      // Fast path (Claude Code): an exact peerlink command that the user typed runs in the helper, with
      // no model turn; its answer is shown to the user and the prompt goes no further. The helper
      // checks the form first and answers handled:false when it is not exact (then the model handles it).
      if (!isCodexHook() && helper && typeof input.prompt === "string" && FAST.test(input.prompt.trim()) && userTyped(input.prompt) && !channelTags(input.prompt).length && !monitorTags(input.prompt).length) {
        // Claude Code allows this hook 25 s (hooks.json); stop at 20 s so peerlink always answers first.
        const r = await request(helper, { event: "RunCommand", args: input.prompt.trim() }, 20000, "timeout");
        if (r === "timeout") {
          out({ decision: "block", reason: "peerlink is still working on this. In a moment, type: peerlink status" });
          return;
        }
        if (r && typeof r === "object" && r.handled === true && typeof r.say === "string") {
          out({ decision: "block", reason: r.say, hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true } });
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
      const r = await request(helper, { ...base, msg_ids: tags.map((t) => t.msg_id).filter(Boolean), user_typed: typed, tainted, from, sources, ...(mon.length ? { monitor: true } : {}), ...(fromPeer.length ? { hook: oneHook } : {}) }, 1500);
      const state =
        r && typeof r === "object" && typeof r.tainted === "boolean"
          ? r
          : // No answer: decide here. A prompt that is not typed keeps an earlier guard on.
            tainted
            ? {
                tainted: true,
                from,
                exposed: before?.exposed === true,
                hook: before ? (before.hook === oneHook ? oneHook : null) : oneHook,
                // Only the prompt's own sources are known here (a push it does not show counts as "ask").
                level: recentPush && !fromPeer.length ? "ask" : before?.level === "ask" ? "ask" : turnLevel(sources),
                ci: !recentPush && before?.ci !== false && turnCiAllowed(sources),
              }
            : before && !typed
              ? before
              : { tainted: false };
      if (state.tainted) {
        writeTaint({
          tainted: true,
          since: Date.now(),
          from: state.from || from,
          exposed: state.exposed === true,
          hook: typeof state.hook === "string" ? state.hook : null,
          level: state.level === "auto" ? "auto" : "ask",
          ci: state.ci === true,
        });
      }
      else clearTaint();
      // A notice from the helper for the user (for example: the inbox monitor stopped).
      if (r && typeof r === "object" && typeof r.notice === "string" && r.notice) out({ systemMessage: r.notice.slice(0, 300) });
      return;
    }
    case "Stop":
      // Async hook: it may run after the next turn has started, so it does not touch
      // the taint flag. UserPromptSubmit sets or clears it at the start of every turn.
      await signal(helper, base);
      return;
    case "Notification":
      await signal(helper, { ...base, notification_type: input.notification_type });
      return;
    case "SessionEnd":
      clearTaint();
      await signal(helper, { ...base, reason: input.reason }, 300);
      return;
    default:
  }
}

main()
  .catch(() => {})
  .finally(() => process.exit(0));
