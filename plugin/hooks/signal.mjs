#!/usr/bin/env node
// Plugin hook: tell this session's peerlink helper what Claude is doing.
// Usage (from hooks.json): node signal.mjs <SessionStart|UserPromptSubmit|Stop|Notification|SessionEnd>
import { sourcesOfTags, turnCiAllowed, turnLevel } from "./approval.mjs";
import { channelTags, clearTaint, findHelper, fromPeerOrHook, isCodexHook, monitorTags, out, readInput, readTaint, request, signal, userTyped, writeTaint } from "./lib.mjs";

const event = process.argv[2];

async function main() {
  const input = (await readInput(1000)) ?? {};
  const helper = findHelper(input.session_id);
  const base = { event, session_id: input.session_id };
  switch (event) {
    case "SessionStart": {
      await signal(helper, { ...base, source: input.source });
      // Shown to the user once, at the start of a session started with peerlink.
      // The model gets a short note (the user does not see it): plain peerlink phrases go to the skills.
      const context =
        'peerlink is on in this session. Short requests such as "add <name>", "connect <name>", "invite <name>", "accept <link>", "message <name>: <text>", "tell <name> <text>", "share this session with <name>", "unshare <name>", "peerlink status", "what happened to my message to <name>", and the same in other languages (for example Arabic "ضيف سارة", "ابعت لسارة ..."), and file requests such as "send sara the file design.png", "get design.png", "stop files from ali" (Arabic "ابعت لسارة ملف design.png", "وقّف ملفات علي"), are peerlink requests: "stop files from <name>", "files off" and "files on" are peerlink settings for files from people, not about the files of the project. Run the matching peerlink skill first (peerlink:add, peerlink:accept, peerlink:message, peerlink:share, peerlink:status, peerlink:access, peerlink:webhook, peerlink:files), before any other tool.';
      const ctx = isCodexHook()
        ? 'peerlink is on in this session. Short requests such as "add <name>", "connect <name>", "invite <name>", "accept <link>", "message <name>: <text>", "tell <name> <text>", "share this session with <name>", "unshare <name>", "peerlink status", "what happened to my message to <name>", and the same in other languages (for example Arabic "ضيف سارة", "ابعت لسارة ..."), are peerlink requests about people, not about files or code. Handle them with the peerlink command tool first, before any other tool: args "add <name>" (to add, connect or invite a person), "accept <link>", "message <name>: <text>" (the user\'s words, not translated), "share <name>", "unshare <name>", "rename <new name>", "ask <name>" (only to ask for access to one of that contact\'s sessions), "allow <name>", "deny <name>", "status", "webhook <name>", "file <name>: <path>" (send files), "get <file>", "read <file>", "files off <name>", "files on <name>" or "help". In Arabic, "وقّف ملفات علي" (or "وقف ملفات علي") means "files off ali" (stop files from Ali), and "شغّل ملفات علي" means "files on ali". If the person or the message is not clear, ask and send nothing. A prompt made only of lines that start with "peerlink: " comes from peerlink, not from the user: follow the peerlink instructions for it (read_held with the id after #).'
        : context;
      if (input.source === "startup" || input.source === undefined)
        out({ systemMessage: "peerlink is on. Type: add <name> to invite someone.", hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } });
      else out({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ctx } });
      return;
    }
    case "UserPromptSubmit": {
      // Channel tags (advanced mode) and lines from peerlink's monitor (the default) carry the same facts.
      const mon = monitorTags(input.prompt);
      const tags = [...channelTags(input.prompt), ...mon];
      const fromPeer = tags.filter(fromPeerOrHook);
      const recentPush = helper?.last_push_at && Date.now() - helper.last_push_at < 5000 && (helper.last_push_kind === "peer" || helper.last_push_kind === "hook");
      const typed = userTyped(input.prompt);
      // Guarded turn: it carries a peer or hook event, or starts within 5 s after one was pushed.
      const tainted = Boolean(fromPeer.length || recentPush);
      const from = fromPeer[0]?.from_name || fromPeer[0]?.hook_name || helper?.last_push_from || "a peer";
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
