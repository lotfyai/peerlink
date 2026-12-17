// Stable session names: the project folder name, plus a short hash of the
// absolute path when another folder with the same name already uses it.
import path from "node:path";
import { CONTROL_SESSION, isSessionName } from "@peerlink/protocol";
import { agyWake } from "./antigravity.ts";
import { isConversationId, openConversation, otherAgent } from "./endpoints.ts";
import { wokenConversation } from "./codex-sleeper.ts";
import { oneSpelling } from "./fsutil.ts";
import { thisWindow, windowOf, type AgentWindow } from "./window.ts";

export function projectDir(): string {
  // (Claude Code on Windows writes "C:/shop", Windows itself "C:\\shop".)
  return oneSpelling(process.env.CLAUDE_PROJECT_DIR || process.cwd());
}

/**
 * The name this session uses at the relay: the endpoint id of this window in the project (random; the visible name stays on
 * this computer, see endpoints.ts). PEERLINK_NAME sets a fixed name instead (tests, advanced use).
 */
export async function stableSessionName(dir = projectDir()): Promise<string> {
  const env = process.env.PEERLINK_NAME;
  if (env) {
    // "x-control" is the relay's address for control messages: it goes to every session.
    if (!isSessionName(env) || env === CONTROL_SESSION) throw new Error(`PEERLINK_NAME "${env}" is not valid: use 1-40 lowercase letters, digits, "-" or "_"`);
    return env;
  }
  return (await openConversation(dir, otherAgent(), helperWindow(), startConversation())).id;
}

/**
 * The window of this helper. Codex runs all its windows in one process, and for another program the window cannot be
 * told: there the helper itself stands for it (each conversation has its own helper).
 */
export const helperWindow = (): AgentWindow => thisWindow() ?? windowOf(process.pid);

/**
 * The conversation at the start of this helper: Claude Code says it, and in Codex and Antigravity CLI the prompt hook that
 * woke it. (The others say it with their first hook.)
 */
export function startConversation(): string | null {
  if (otherAgent() === "codex" && wokenConversation()) return wokenConversation();
  if (otherAgent() === "antigravity") return isConversationId(agyWake()?.conversation) ? agyWake()!.conversation : null;
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  return otherAgent() === null && isConversationId(id) ? id : null;
}
