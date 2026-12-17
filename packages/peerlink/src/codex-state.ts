// One short line about this session, at the end of each answer in Codex. Codex gives peerlink no place on the screen for
// it: its footer takes only a server of the user's own global config (never of a project), and the window title only
// Codex's fixed parts.
import { endpointById } from "./endpoints.ts";
import { isPerson, loadContacts, loadState } from "./store.ts";

/** `connected`: peerlink runs in this session (and has a connection or not); null: Codex did not load it yet. */
export async function codexState(session: string, connected: boolean | null): Promise<string | null> {
  const ep = await endpointById(session);
  if (!ep) return null;
  const contacts = (await loadContacts()).filter((c) => !c.blocked);
  const shared = contacts.filter((c) => ep.shares.some((code) => isPerson(c, code))).map((c) => c.name);
  const links = ((await loadState()).links ?? []).filter((l) => l.from === session && typeof l.name === "string").map((l) => l.name);
  const some = (xs: string[]): string => `${xs.slice(0, 3).join(", ")}${xs.length > 3 ? ` and ${xs.length - 3} more` : ""}`;
  return `This session: ${[
    ...(connected === null ? [] : [connected ? "online" : "offline"]),
    shared.length ? `shared with ${some(shared)}` : "shared with nobody",
    ...(links.length ? [`linked with ${some(links)}`] : []),
    ...(connected === null ? ["messages wait until Codex starts again"] : []),
  ].join(" · ")}`;
}
