// The username: one name for one person, for ever, unique on the peerlink server. An invite shows it, and a contact
// is saved with it. The server's list decides which name is free; this file has the requests and the texts.
import { usernameLike, usernameOf } from "@peerlink/protocol";
import type { Identity } from "./identity.ts";
import { RelayCallError, RelayHttp } from "./relay-client.ts";
import { updateState } from "./store.ts";

/** My username: a name, null (none yet), or undefined (this server has no usernames: contacts see the old name). */
export type Username = string | null | undefined;

type Answer = { username?: unknown; change_after?: unknown; free?: unknown };

/** The server is older than usernames, or its operator turned them off. */
const noUsernames = (e: unknown): boolean => e instanceof RelayCallError && (e.code === "usernames_off" || (e.code === "bad_request" && /username_\w+ is not available|does not know this request/.test(e.message)));

export async function saveUsername(name: Username): Promise<void> {
  await updateState((s) => {
    if (name === undefined) delete s.username;
    else s.username = name;
  });
}

const nameIn = (r: unknown): string | null => usernameOf((r as Answer | null)?.username);

/** Ask the server for my username, and save the answer. */
export async function fetchUsername(id: Identity): Promise<{ name: Username; change_after: number; /** A change now is a correction (see the server). */ free: boolean }> {
  try {
    const r = await new RelayHttp(id.relay!, id).op("username_get", {});
    const name = nameIn(r);
    await saveUsername(name);
    return { name, change_after: Number((r as Answer).change_after) || 0, free: (r as Answer).free === true };
  } catch (e) {
    if (!noUsernames(e)) throw e;
    await saveUsername(undefined);
    return { name: undefined, change_after: 0, free: false };
  }
}

export const NO_USERNAMES = "This peerlink server has no usernames. To connect with a person, type: peerlink invite";
/** The one step before an invite or an accept. */
export const CHOOSE_USERNAME = "To choose it, type: peerlink username <name>";

export const day = (t: number): string => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

/** What is wrong with a typed username, and the nearest correct form ("like"). null: the form is correct. */
export function usernameProblem(typed: string): { problem: string; like: string | null } | null {
  const t = typed.trim().replace(/^@/, "");
  if (usernameOf(t)) return null;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)) return { problem: "That is an email address. A username is a short word, for example: sara", like: null };
  const like = usernameLike(t);
  if (/[^\x20-\x7e]/.test(t)) return { problem: "A username has only the letters a-z, numbers and single hyphens.", like };
  if (/^[a-z][a-z0-9-]*$/i.test(t) && t.length < 3) return { problem: "Too short: a username has 3 to 20 characters.", like: null };
  if (t.length > 20) return { problem: "Too long: a username has 3 to 20 characters.", like };
  if (/^[a-z0-9-]+$/i.test(t)) return { problem: "A username starts with a letter, and has no hyphen at the end and no two hyphens together.", like };
  return { problem: "A username has letters a-z, numbers and single hyphens.", like };
}

/** Claim or change my username: the name, or a sentence that says why not and what to type. */
export async function claimUsername(id: Identity, typed: string): Promise<{ name: string } | { problem: string; again: boolean; like?: string | null }> {
  // A wrong form never goes to the server, and it is never repaired in silence.
  const wrong = usernameProblem(typed);
  if (wrong) return { ...wrong, again: true };
  const name = usernameOf(typed)!;
  try {
    const got = nameIn(await new RelayHttp(id.relay!, id).op("username_claim", { name }));
    if (!got) throw new RelayCallError(0, "error", "the peerlink server gave an answer that peerlink does not understand");
    await saveUsername(got);
    return { name: got };
  } catch (e) {
    if (noUsernames(e)) {
      await saveUsername(undefined);
      return { problem: NO_USERNAMES, again: false };
    }
    const r = e as RelayCallError;
    if (r.code === "name_unavailable") return { problem: `${name} is not available. Choose another name.`, again: true };
    if (r.code === "name_early") return { problem: `You can change your username again on ${day(Number(r.message))}. Nothing was changed.`, again: false };
    if (r.code === "rate_limited") return { problem: `${/you tried/.test(r.message) ? "You tried too many names today" : "Too many usernames came from this network today"}. Nothing was changed. Try again tomorrow.`, again: false };
    return { problem: `Nothing was changed: ${r.message}`, again: false };
  }
}

/** Leave my username: nobody else gets it, and only these keys can take it back. Contacts stay connected. */
export async function releaseUsername(id: Identity): Promise<void> {
  await new RelayHttp(id.relay!, id).op("username_release", {});
  await saveUsername(null);
}
