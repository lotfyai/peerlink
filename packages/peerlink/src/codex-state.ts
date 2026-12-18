// One short line about this session, at the end of each answer in Codex and Antigravity: the text of the bar
// ("peer>● sara · read<link"). Codex gives peerlink no place on the screen for it: its footer takes only a server of the
// user's own global config (never of a project), and the window title only Codex's fixed parts. Antigravity has one
// status line, and it belongs to the person's own settings.
// The words are made in one place for every agent (plugin/hooks/colors.mjs: barModel, barLine), from the same records
// that Claude Code's status line reads.
import { barLine, barModel, type BarLive } from "../../../plugin/hooks/colors.mjs";
import { endpointById } from "./endpoints.ts";
import { mcpDoorOf } from "./mcp-store.ts";
import { loadContacts, loadState } from "./store.ts";

/**
 * `live`: what the helper of this session knows now (SessionApp.barLive); null: no helper runs for it (Codex did not
 * load peerlink yet), and then the line says "off".
 */
export async function codexState(session: string, live: BarLive | null): Promise<string | null> {
  const ep = await endpointById(session);
  if (!ep) return null;
  const line = barLine(barModel({ ep, contacts: await loadContacts(), state: await loadState(), live, door: await mcpDoorOf(session).catch(() => null) }));
  return live === null ? `${line}\n  Messages wait until Codex starts again.` : line;
}
