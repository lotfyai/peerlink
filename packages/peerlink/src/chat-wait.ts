// A named chat app that did not sign in yet ("peerlink mcp start mostafa": the link was sent, and nobody opened it). The
// person can share sessions with that name at once, like with a connected one (owner, 2026-12-23: "i created 3 users for mcp
// but cannot see anyone here to select the permission"): what they choose is kept in chat.json, and the app that signs in
// at that link gets it at that moment (mcp.ts onConnected). Nothing is open before that: there is no key and no share.
//
// A link that an agent read (OpenCode shows every answer to its model) gets no row by itself: the choice is only kept, and
// after the sign-in peerlink shows the line that gives it (M4 of the sixth review).
import { lockChatFirst, type ChatRow } from "@peerlink/protocol";
import { changeChat, chosenFor, choose, loadChat, waitingChats, type FirstShare, type Waiting } from "./chat-store.ts";
import { cmd, rowLabel } from "./chat-share.ts";
import { allEndpoints } from "./endpoints.ts";
import { RelayCallError } from "./relay-client.ts";
import { and, answer, done, step } from "./say.ts";
import type { SessionApp } from "./session-app.ts";

/** The address id inside the address of a chat app ("https://chat.peerlink-cli.com/m/<id>"), or "". */
export const addrIn = (url: string): string => /\/m\/([A-Za-z0-9_-]{22})$/.exec(url)?.[1] ?? "";

/** The choices of sessions that are still there, with their names. (A session that ended is in no list any more.) */
export async function chosenNow(a: Waiting): Promise<Array<FirstShare & { name: string; parked: boolean }>> {
  const all = await allEndpoints();
  return chosenFor(a).flatMap((s) => {
    const e = all.find((x) => x.id === s.session);
    return e ? [{ ...s, name: e.name, parked: e.parked !== undefined }] : [];
  });
}

/** "shop (read only) and docs (ask first)" */
export const reaches = (list: Array<{ name: string; row: ChatRow }>): string => and(list.map((s) => `${s.name} (${rowLabel(s.row).toLowerCase()})`));

/** The waiting chat apps that get this session at their sign-in, each with its row. */
export const waitingHere = async (session: string): Promise<Array<{ a: Waiting; row: ChatRow }>> =>
  (await waitingChats()).flatMap((a) => {
    const s = chosenFor(a).find((x) => x.session === session);
    return s ? [{ a, row: s.row }] : [];
  });

/**
 * The server keeps what the sign-in page says (locked with the address: it cannot read it). It hears each change; with no
 * connection the next one says it (syncChat). Only the page is late then: this computer decides what the app gets.
 */
export async function tellFirst(app: SessionApp, id: string): Promise<void> {
  const a = (await loadChat()).apps[id];
  const addr = a && !a.key ? addrIn(a.url) : "";
  if (!a || !addr) return;
  const live = a.seen ? [] : (await chosenNow({ ...a, id, name: a.called ?? "", waits: true })).filter((s) => !s.parked);
  const one = live[0];
  const says = { ...(one ? { session: one.name, row: one.row, ...(live.length > 1 ? { more: live.length - 1 } : {}) } : {}), ...(a.called ? { name: a.called } : {}) };
  let told = true;
  try {
    if (!app.conn) throw new RelayCallError(0, "offline", "no connection");
    await app.conn.request("mcp_first", { app: id, first: Object.keys(says).length ? lockChatFirst(addr, says) : "" });
  } catch (e) {
    // (A server that does not know this request keeps the words of the start. It is not asked again.)
    told = !(e instanceof RelayCallError) || !["disconnected", "timeout", "offline"].includes(e.code);
  }
  if (told !== (a.untold === undefined))
    await changeChat((f) => {
      const x = f.apps[id];
      if (x && told) delete x.untold;
      else if (x) x.untold = 1;
    });
}

/** Keep the row that this session gives a waiting chat app. null: it takes the choice away. false: the link is used or ended. */
export async function chooseHere(app: SessionApp, a: Waiting, session: string, row: ChatRow | null): Promise<boolean> {
  let ok = false;
  await changeChat((f) => {
    const x = f.apps[a.id];
    ok = !!x && !x.key && !x.stopped;
    if (!x || !ok) return;
    const rest = chosenFor(x).filter((s) => s.session !== session);
    choose(x, row === null ? rest : [...rest, { session, row }]);
  });
  if (ok) await tellFirst(app, a.id);
  return ok;
}

/** The answer after a row was chosen for a chat app that did not sign in yet. */
export function chosenSay(a: Waiting, row: ChatRow): string {
  const link = step("see its link again", cmd(`mcp start ${a.name}`));
  if (a.seen) return answer(done(`Kept: ${rowLabel(row)} for ${a.name}`), { notes: ["The agent read this link, so you say it once more after the sign-in."], next: link });
  return answer(done(`${a.name} gets ${rowLabel(row)} in this session`), { notes: ["Not connected yet. The first app that opens the link gets this."], next: link });
}

