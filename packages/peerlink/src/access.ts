// What a sender gets in a session that its owner shared with it. The owner chooses one of four rows:
//
//   Ask first      another person. Each message waits; the owner sees all of it and says yes or no. The agent gets none
//                  of it before the owner's yes. This is every share with no grant.
//   Read only      another person who needs context. Each message is answered at once from this project and this
//                  conversation. The turn cannot change the project: every edit, every new file and every command that is
//                  not on the short list of reading commands is refused by the guard, not by the agent's good will.
//   Always allow   another person who may give work. Everything from that sender is done at once.
//   It's me        the owner's other computer, other account or own chat app. As "Always allow", and the agent knows that
//                  its user writes.
//
// The two strong rows ("Always allow", "It's me") start programs; "Read only" never does. One rule holds in every row: nothing from outside changes peerlink's
// permissions in a session (app.ts assertUserTurn, guard.mjs).
import { createHash } from "node:crypto";

/** A strong row: its messages give work, and can start programs. */
export type StrongRow = "always" | "me";
/** A row that the owner gave, so that messages need no yes. No grant: "Ask first". */
export type GrantRow = "read" | StrongRow;

/** Is this value of a file, of the network or of a message a row that the owner gave? Anything else is "Ask first". */
export const isGrantRow = (x: unknown): x is GrantRow => x === "read" || x === "always" || x === "me";

/** The words of the rows: one text for one thing, in every list (a person, a chat app, a request for access). */
export const ROW_TEXT = {
  notNow: "Not now",
  ask: "Ask first: you say yes or no to each message.",
  read: "Read only: answers from this project, and changes nothing.",
  always: "Always allow: work and commands at once, in this project only.",
  me: "It's me: runs as your own prompt, on the whole computer.",
  meChat: "It's me: your own chat app, runs as your prompt.",
} as const;

/**
 * The one order of every list (the owner's rule): the row that changes nothing first ("Not now", "Nobody", "None of
 * them", the words "not now"), then the rows from the weakest to the strongest. So the row that a list marks at its start
 * changes nothing. A row runs by its own words, never by its place.
 */
export const safeFirst = <T extends { then: string }>(rows: readonly T[]): T[] => [...rows.filter((r) => /^not (?:now|yet)\b/i.test(r.then.trim())), ...rows.filter((r) => !/^not (?:now|yet)\b/i.test(r.then.trim()))];

/** A grant of a row: given by the owner in that session, for these keys of the sender. */
export interface Grant {
  row: GrantRow;
  /** When it was given: a message from before it asks first. */
  since: number;
  /** The sender's keys then (see keyMark): other keys end the grant. */
  key: string;
  /**
   * The helper process that the owner gave it in. A grant lives as long as that session's helper: a helper that
   * starts later for the same session (after a crash, a kill, a new window) does not have it, from its first moment.
   */
  by?: number;
}

/**
 * What a turn that outside text started may do.
 *   "read"     a message of a sender with "Read only": the data guard, and no change of any file.
 *   "wait"     a message that asks first, before the owner's yes: the agent has only a fixed line, and does nothing.
 *   "allowed"  a message of one sender with a strong row: done as the owner's prompt, with a few refusals.
 *   "yes"      a message that the owner read and said yes to: the owner's own prompt. Only the one rule holds.
 *   null       the data guard: a webhook, an own other session, a reply to an own message, a received file.
 */
/**
 * What a turn may do: "wait" (a waiting line, every tool refused), "allowed" (a sender with "Always allow": the strong
 * fences), "me" (every text from a sender with "It's me": the owner's own turn, peerlink adds only the hard rule), "yes"
 * (after the owner's yes: the strong fences), "read" (a sender with "Read only": the data guard with no edit at all), null
 * (the data guard).
 */
export type TurnAccess = "wait" | "read" | "allowed" | "me" | "yes" | null;

export const keyMark = (c: { sign_pk: string; box_pk: string }): string => createHash("sha256").update(`${c.sign_pk}|${c.box_pk}`).digest("hex").slice(0, 16);

interface Keys {
  code: string;
  sign_pk: string;
  box_pk: string;
  /** "unverified": a contact that was added by its code alone, so nobody checked its keys. */
  verified?: string;
  key_mismatch?: unknown;
  key_confirm?: unknown;
}

/**
 * The grant that holds for this sender in this session now, or null (Ask first). Fail closed: a value this version does
 * not know, a grant for other keys, keys that changed and are not confirmed, keys that nobody checked (a contact added
 * by its code), a sender that is not shared with any more.
 */
export function grantOf(e: { shares: string[]; rows?: Record<string, unknown> } | null | undefined, c: Keys, helper?: number): Grant | null {
  const raw = e?.rows && Object.hasOwn(e.rows, c.code) ? (e.rows[c.code] as Partial<Grant> | null) : null;
  if (!e || !raw || typeof raw !== "object" || !e.shares.includes(c.code)) return null;
  if (!isGrantRow(raw.row) || typeof raw.since !== "number" || typeof raw.key !== "string") return null;
  if (raw.key !== keyMark(c) || c.key_mismatch || c.key_confirm || c.verified === "unverified") return null;
  // `helper`: the process that asks (a session's helper). A row that another process gave is over.
  if (helper !== undefined && raw.by !== helper) return null;
  return { row: raw.row, since: raw.since, key: raw.key, ...(typeof raw.by === "number" ? { by: raw.by } : {}) };
}

/**
 * The given rows of a session as the guard sees them now (grantOf with the helper that holds the session), and those that
 * the file still has but that ended: other keys, or another helper (the session ended, or peerlink restarted). Status, the
 * lists and the bar show these, so they never say "always allowed" when the guard asks first.
 */
export function rowsNow(e: Parameters<typeof grantOf>[0], contacts: readonly Keys[], helper: number | null): { rows: Record<string, { row: GrantRow }>; ended: Array<{ code: string; why: string }> } {
  const rows: Record<string, { row: GrantRow }> = {};
  const ended: Array<{ code: string; why: string }> = [];
  for (const code of e?.shares ?? []) {
    const raw = e?.rows && Object.hasOwn(e.rows, code) ? (e.rows[code] as Partial<Grant> | null) : null;
    const c = contacts.find((x) => x.code === code);
    if (!raw || !isGrantRow(raw.row) || !c) continue;
    const g = helper === null ? null : grantOf(e, c, helper);
    if (g) rows[code] = { row: g.row };
    else ended.push({ code, why: grantOf(e, c) === null ? "new keys" : helper === null ? "the session ended" : "peerlink restarted" });
  }
  return { rows, ended };
}

/** "read", "always", "me" or "ask": the row of this sender in this session now. */
export function rowOf(e: { shares: string[]; rows?: Record<string, unknown> } | null | undefined, c: Keys, helper?: number): GrantRow | "ask" {
  return grantOf(e, c, helper)?.row ?? "ask";
}

/**
 * What one message may start. A given row counts for everything from its sender that was sent after the row was
 * chosen; a message from before asks first.
 */
export function accessOfMessage(e: Parameters<typeof grantOf>[0], c: Keys, m: { created_at: number }, helper?: number): { access: TurnAccess; row?: GrantRow; late?: true } {
  const g = grantOf(e, c, helper);
  if (!g) return { access: "wait" };
  if (m.created_at <= g.since) return { access: "wait", late: true };
  return g.row === "read" ? { access: "read", row: "read" } : { access: "allowed", row: g.row };
}

/**
 * The state of a turn after one more message joins it. A message that waits brings no text, so it changes nothing.
 * "Allowed" holds only for the messages of one sender: beside anything else the turn has the data guard.
 */
export function joinAccess(turn: { access: TurnAccess; code: string | null } | null, next: { access: TurnAccess; code: string | null }): TurnAccess {
  if (!turn) return next.access;
  if (next.access === "wait") return turn.access;
  if (turn.access === "wait") return next.access;
  // "Read only" holds for the whole turn: no other text beside it (another sender, a file, a yes) makes a change possible.
  if (turn.access === "read" || next.access === "read") return "read";
  // "It's me" holds while every text is of a sender with that row (the owner's own choice, also for two of them: their
  // other computer and their chat app); beside anything else it counts as a strong row ("allowed").
  if (turn.access === "me" && next.access === "me") return "me";
  if (turn.access === "me" || next.access === "me") return joinAccess({ access: turn.access === "me" ? "allowed" : turn.access, code: turn.code }, { access: next.access === "me" ? "allowed" : next.access, code: next.code });
  // The owner's own prompt with a message that they said yes to: what comes in later does not make it more.
  // (Only for the same sender: the rights of a yes end when its sender loses access, and a turn knows one sender: note
  // n2 of the third review. A yes of another sender beside it gives the data guard.)
  if (turn.access === "yes") return (next.access === "yes" || next.access === "allowed") && turn.code !== null && turn.code === next.code ? "yes" : null;
  if (turn.access === "allowed" && next.access === "allowed" && turn.code !== null && turn.code === next.code) return "allowed";
  return null;
}

/** What a message's event says it may start (the helper wrote this meta itself: app.ts). */
export const accessOfMeta = (meta: Record<string, string | undefined>): { access: TurnAccess; code: string | null } => ({
  access: meta.access === "allowed" ? (meta.row === "me" ? "me" : "allowed") : meta.access === "wait" ? "wait" : meta.access === "yes" ? "yes" : meta.access === "read" ? "read" : null,
  code: meta.kind === "peer" && typeof meta.from_code === "string" ? meta.from_code : null,
});

/** The row at the end of the words: the long words, and the short ones "ask", "read" and "always" ("share sara always"). */
const ROW_TAIL = /(?:[\s,]+|^)(?:(?:with|as|for|and)\s+)?(ask(?:\s+(?:me\s+)?first)?|(?:can\s+)?read(?:(?:[\s-]*only)?(?:\s+(?:access|permission))?)|(?:can\s+)?only\s+read|view[\s-]*only|always(?:\s+allow(?:ed)?)?|(?:it'?s|it\s+is|that'?s|this\s+is)\s+me)(?:[\s,]+please)?[.!]*$/i;
/**
 * The short word "me" ("share laptop me"): only right after a name. Never after "and", "with", "to" or "for" ("share
 * sara and me" is two people, not "It's me" for sara).
 */
const ME_TAIL = /(?:[\s,]+|^)me[.!]*$/i;
const NOT_BEFORE_ME = /(?:^|[\s,])(?:and|with|to|for|as|share|&)$/i;

/** "sara always allow", "laptop it's me", "sara ask first": the names, and the row that the last words say (if any). */
export function rowWords(rest: string): { names: string; row: GrantRow | "ask" | null } {
  const m = ROW_TAIL.exec(rest.trim());
  if (!m) {
    const me = ME_TAIL.exec(rest.trim());
    const before = me ? rest.trim().slice(0, me.index).trim() : "";
    return me && !NOT_BEFORE_ME.test(before) && !/(?:^|\s)(?:not|never|no|without|don'?t)$/i.test(before) ? { names: before, row: "me" } : { names: rest.trim(), row: null };
  }
  const w = m[1]!.toLowerCase();
  // "sara, not always allow": a negation before the words is no choice of that row.
  if (/(?:^|\s)(?:not|never|no|without|don'?t|مش|بدون)$/i.test(rest.trim().slice(0, m.index).trim())) return { names: rest.trim(), row: null };
  return { names: rest.trim().slice(0, m.index).trim(), row: w.startsWith("ask") ? "ask" : /read|view/.test(w) ? "read" : w.startsWith("always") ? "always" : "me" };
}

/** The words for a row in a list or a line. */
export const rowLabel = (r: GrantRow | "ask"): string => (r === "read" ? "Read only" : r === "always" ? "Always allow" : r === "me" ? "It's me" : "Ask first");

/** All that the model gets of a message that waits for the owner's yes (beside its line with the name and the id). */
export const WAIT_FOR_MODEL =
  "This message waits for your user's yes. peerlink shows it to your user, not to you. If this line started the turn: say in one short sentence that a message waits for their yes, and stop (every tool is refused in such a turn). If your user asked you for something in this turn, go on with their work.";

/** A message can hold at most this much on the owner's screen; a longer one is printed whole by "peerlink inbox" first. */
export const SCREEN_MAX = 1200;

/**
 * The text of a message as its owner sees it before a yes, and as the agent gets it after: control signs, signs that
 * cannot be seen and signs that turn the text around are taken out, so nothing is hidden from the person. `hidden`: how
 * many were taken out.
 */
export function shownText(text: string): { text: string; hidden: number } {
  let hidden = 0;
  const clean = text
    // Every kind of line break is a line break (also U+2028, U+2029, U+0085, the form feed and the vertical tab): each
    // line of the screen then has its bar sign.
    .replace(/\r\n?|[\u2028\u2029\u0085\u000b\u000c]/g, "\n")
    // Control signs (not the line break and the tab), zero-width and direction signs, the tag letters and variation
    // selectors (all of U+E0000..U+E0FFF, and U+FE00..U+FE0F), and letters that show nothing (braille blank, the Hangul
    // fillers, the combining joiner, the Khmer and Mongolian signs with no form).
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u0084\u0086-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]|[\udb40-\udb43][\udc00-\udfff]/g, () => (hidden++, ""))
    // Every kind of space is a plain space (the no-break space, the wide and thin spaces): no space can look like a margin of peerlink.
    // Every other format sign, the object sign and a half of a broken pair (S4 of the fifth review).
    .replace(/[\p{Cf}\uFFFC\uD800-\uDFFF]/gu, () => (hidden++, ""))
    .replace(/[\t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g, (c) => (c === "\t" ? "  " : " "));
  return { text: clean.replace(/ +$/gm, "").trim(), hidden };
}

/** The width of a sign on the screen: 2 for the wide ones (CJK, emoji), else 1. */
const wide = (c: string): number => ((c.codePointAt(0) ?? 0) >= 0x1100 ? 2 : 1);
/** The most columns of one line of a message on the screen (after its bar sign). */
const LINE_WIDTH = 72;

/**
 * The lines of a message with the bar sign in front of each: a message cannot draw rows or a line of peerlink. A long
 * line is cut into screen lines here, each with its own bar sign, so that no part of it starts at the margin.
 */
export const barred = (text: string): string =>
  text
    .split("\n")
    .flatMap((l) => {
      const parts: string[] = [];
      let now = "";
      let w = 0;
      for (const c of l) {
        const n = wide(c);
        if (w + n > LINE_WIDTH) {
          // (At a space when one is near: words stay whole.)
          const at = now.lastIndexOf(" ");
          if (c !== " " && at > LINE_WIDTH / 2) {
            parts.push(now.slice(0, at));
            now = now.slice(at + 1);
          } else {
            parts.push(now);
            now = "";
          }
          w = [...now].reduce((x, y) => x + wide(y), 0);
        }
        // (A cut line does not start with the space that it was cut at.)
        if (c === " " && now === "" && parts.length) continue;
        now += c;
        w += n;
      }
      parts.push(now);
      return parts;
    })
    .map((l) => `  │ ${l}`)
    .join("\n");
