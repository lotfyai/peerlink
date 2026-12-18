// What a sender gets in a session that its owner shared with it. The owner chooses one of three rows:
//
//   Ask first      another person. Each message waits; the owner sees all of it and says yes or no. The agent gets none
//                  of it before the owner's yes. This is every share with no grant.
//   Always allow   another person who may give work. Everything from that sender is done at once.
//   It's me        the owner's other computer, other account or own chat app. As "Always allow", and the agent knows that
//                  its user writes.
//
// The two strong rows end when the session ends. One rule holds in every row: nothing from outside changes peerlink's
// permissions in a session (app.ts assertUserTurn, guard.mjs).
import { createHash } from "node:crypto";

/** A strong row. No grant: "Ask first". */
export type StrongRow = "always" | "me";

/** A grant of a strong row: given by the owner in that session, for these keys of the sender. */
export interface Grant {
  row: StrongRow;
  /** When it was given: a message from before it asks first. */
  since: number;
  /** The sender's keys then (see keyMark): other keys end the grant. */
  key: string;
}

/**
 * What a turn that outside text started may do.
 *   "wait"     a message that asks first, before the owner's yes: the agent has only a fixed line, and does nothing.
 *   "allowed"  a message of one sender with a strong row: done as the owner's prompt, with a few refusals.
 *   "yes"      a message that the owner read and said yes to: the owner's own prompt. Only the one rule holds.
 *   null       the data guard: a webhook, an own other session, a reply to an own message, a received file.
 */
export type TurnAccess = "wait" | "allowed" | "yes" | null;

export const keyMark = (c: { sign_pk: string; box_pk: string }): string => createHash("sha256").update(`${c.sign_pk}|${c.box_pk}`).digest("hex").slice(0, 16);

/** Tests of other features: a sender with no grant is handled with the data guard, as before the three rows. */
const testData = (): boolean => Boolean(process.env.VITEST) && process.env.PEERLINK_TEST_KIND === "answer";

interface Keys {
  code: string;
  sign_pk: string;
  box_pk: string;
  key_mismatch?: unknown;
  key_confirm?: unknown;
}

/**
 * The grant that holds for this sender in this session now, or null (Ask first). Fail closed: a value this version does
 * not know, a grant for other keys, keys that changed and are not confirmed, a sender that is not shared with any more.
 */
export function grantOf(e: { shares: string[]; rows?: Record<string, unknown> } | null | undefined, c: Keys): Grant | null {
  const raw = e?.rows && Object.hasOwn(e.rows, c.code) ? (e.rows[c.code] as Partial<Grant> | null) : null;
  if (!e || !raw || typeof raw !== "object" || !e.shares.includes(c.code)) return null;
  if ((raw.row !== "always" && raw.row !== "me") || typeof raw.since !== "number" || typeof raw.key !== "string") return null;
  if (raw.key !== keyMark(c) || c.key_mismatch || c.key_confirm) return null;
  return { row: raw.row, since: raw.since, key: raw.key };
}

/** "always", "me" or "ask": the row of this sender in this session now. */
export function rowOf(e: { shares: string[]; rows?: Record<string, unknown> } | null | undefined, c: Keys): StrongRow | "ask" {
  return grantOf(e, c)?.row ?? "ask";
}

/**
 * What one message may start. A strong row counts for everything from its sender that was sent after the row was
 * chosen; a message from before asks first.
 */
export function accessOfMessage(e: Parameters<typeof grantOf>[0], c: Keys, m: { created_at: number }): { access: TurnAccess; row?: StrongRow; late?: true } {
  const g = grantOf(e, c);
  if (!g) return { access: askFirst() };
  if (m.created_at <= g.since) return { access: "wait", late: true };
  return { access: "allowed", row: g.row };
}

/**
 * The state of a turn after one more message joins it. A message that waits brings no text, so it changes nothing.
 * "Allowed" holds only for the messages of one sender: beside anything else the turn has the data guard.
 */
export function joinAccess(turn: { access: TurnAccess; code: string | null } | null, next: { access: TurnAccess; code: string | null }): TurnAccess {
  if (!turn) return next.access;
  if (next.access === "wait") return turn.access;
  if (turn.access === "wait") return next.access;
  // The owner's own prompt with a message that they said yes to: what comes in later does not make it more.
  if (turn.access === "yes") return next.access === "yes" || next.access === "allowed" ? "yes" : null;
  if (turn.access === "allowed" && next.access === "allowed" && turn.code !== null && turn.code === next.code) return "allowed";
  return null;
}

/** A message of a sender with no strong row: it waits for the owner's yes. (Tests of other features: the data guard.) */
export const askFirst = (): TurnAccess => (testData() ? null : "wait");

/**
 * The tests of other features (names, files, conversations, the data guard) were written before the three rows: there a
 * share has no row and no list, and a sender's message comes as data. Never outside the test runner.
 */
export const beforeRows = (): boolean => testData();

/** What a message's event says it may start (the helper wrote this meta itself: app.ts). */
export const accessOfMeta = (meta: Record<string, string | undefined>): { access: TurnAccess; code: string | null } => ({
  access: meta.access === "allowed" ? "allowed" : meta.access === "wait" ? "wait" : null,
  code: meta.kind === "peer" && typeof meta.from_code === "string" ? meta.from_code : null,
});

const ROW_TAIL = /(?:[\s,]+|^)(?:(?:with|as|for|and)\s+)?(ask(?:\s+(?:me\s+)?first)?|always(?:\s+allow(?:ed)?)?|(?:it'?s|it\s+is|that'?s|this\s+is)\s+me)(?:[\s,]+please)?[.!]*$/i;

/** "sara always allow", "laptop it's me", "sara ask first": the names, and the row that the last words say (if any). */
export function rowWords(rest: string): { names: string; row: StrongRow | "ask" | null } {
  const m = ROW_TAIL.exec(rest.trim());
  if (!m) return { names: rest.trim(), row: null };
  const w = m[1]!.toLowerCase();
  // "sara, not always allow": a negation before the words is no choice of that row.
  if (/(?:^|\s)(?:not|never|no|without|don'?t|مش|بدون)$/i.test(rest.trim().slice(0, m.index).trim())) return { names: rest.trim(), row: null };
  return { names: rest.trim().slice(0, m.index).trim(), row: w.startsWith("ask") ? "ask" : w.startsWith("always") ? "always" : "me" };
}

/** The words for a row in a list or a line. */
export const rowLabel = (r: StrongRow | "ask"): string => (r === "always" ? "Always allow" : r === "me" ? "It's me" : "Ask first");

/** All that the model gets of a message that waits for the owner's yes (beside its line with the name and the id). */
export const WAIT_FOR_MODEL = "This message waits for your user's yes. peerlink shows it to your user, not to you. Say in one short sentence that a message waits for their yes, and stop: every tool is refused in this turn.";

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
    .replace(/\r\n?/g, "\n")
    // Control signs (not the line break and the tab), zero-width and direction signs, tag letters, variation selectors.
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f­؜᠎​-‏‪-‮⁠-⁩﻿￹-￻]|[\udb40][\udc00-\udc7f]|[︀-️]/g, () => (hidden++, ""))
    .replace(/\t/g, "  ");
  return { text: clean.replace(/[ \t]+$/gm, "").trim(), hidden };
}

/** The lines of a message with the bar sign in front of each: a message cannot draw rows or a line of peerlink. */
export const barred = (text: string): string => text.split("\n").map((l) => `  │ ${l}`).join("\n");
