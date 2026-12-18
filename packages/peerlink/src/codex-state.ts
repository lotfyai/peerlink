// One short line about this session, at the end of each answer in Codex. Codex gives peerlink no place on the screen for
// it: its footer takes only a server of the user's own global config (never of a project), and the window title only
// Codex's fixed parts.
import { endpointById } from "./endpoints.ts";
import { byRow, sessionHead } from "./say.ts";
import { isPerson, loadContacts } from "./store.ts";

/** `connected`: peerlink runs in this session (and has a connection or not); null: Codex did not load it yet. */
export async function codexState(session: string, connected: boolean | null): Promise<string | null> {
  const ep = await endpointById(session);
  if (!ep) return null;
  const contacts = (await loadContacts()).filter((c) => !c.blocked);
  const open = byRow(ep.shares.filter((code) => contacts.some((c) => isPerson(c, code))), ep.rows, (code) => contacts.find((c) => isPerson(c, code))!.name);
  const head = sessionHead(ep.name, connected, open.asked, open.strong);
  return connected === null ? `${head}\n  Messages wait until Codex starts again.` : head;
}
