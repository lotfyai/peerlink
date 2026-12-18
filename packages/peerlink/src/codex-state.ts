// One short line about this session, at the end of each answer in Codex. Codex gives peerlink no place on the screen for
// it: its footer takes only a server of the user's own global config (never of a project), and the window title only
// Codex's fixed parts.
import { rowsNow } from "./access.ts";
import { endpointById, helperOf } from "./endpoints.ts";
import { byRow, sessionHead } from "./say.ts";
import { isPerson, loadContacts } from "./store.ts";

/**
 * `connected`: peerlink runs in this session (and has a connection or not); null: Codex did not load it yet. `helper`:
 * the helper that holds the session (a strong row lives as long as it does).
 */
export async function codexState(session: string, connected: boolean | null, helper: number | null = helperOf(session)): Promise<string | null> {
  const ep = await endpointById(session);
  if (!ep) return null;
  const contacts = (await loadContacts()).filter((c) => !c.blocked);
  const now = rowsNow(ep, contacts, helper);
  const open = byRow(ep.shares.filter((code) => contacts.some((c) => isPerson(c, code))), now.rows, (code) => contacts.find((c) => isPerson(c, code))!.name, now.ended);
  const head = sessionHead(ep.name, connected, open.asked, open.strong);
  return connected === null ? `${head}\n  Messages wait until Codex starts again.` : head;
}
