// The review account: what the reviewers of a chat app directory (OpenAI's plugin review) sign in with. A directory's
// reviewer has no computer with peerlink, so the one-time code of "peerlink mcp start" cannot work for them, and a review
// may not ask for a code from a device that the reviewer does not have.
//
// The sign-in takes one fixed code (the Worker secret REVIEW_CODE; no secret: no review account). It reaches NO person's
// account and never the relay: its three sessions are samples that this Worker answers, from fixed text, and every answer
// says so. Nothing is kept: a message ID holds what the answer is about, so the same ID gives the same answer again.
import { ADDR, type Env } from "./door.ts";

/** The address of the review account (never a real one: a real address is 128 random bits from the relay). */
export const REVIEW_ADDR = "peerlinkReviewAccount0";
if (!ADDR.test(REVIEW_ADDR)) throw new Error("REVIEW_ADDR");
export const REVIEW_ACCOUNT = "peerlink-review";

/** The typed code without what a person adds or drops: small letters, spaces, dashes. */
const norm = (s: string): string => s.toUpperCase().replace(/[\s-]+/g, "");

/** Is the typed text the review code? (Compared in constant time; a code shorter than 16 signs is no code.) */
export function isReviewCode(env: Env, typed: string): boolean {
  const want = norm(env.REVIEW_CODE ?? "");
  if (want.length < 16) return false;
  const a = new TextEncoder().encode(norm(typed));
  const b = new TextEncoder().encode(want);
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ b[i]!;
  return diff === 0;
}

export interface SampleSession {
  session: string;
  folder: string;
  open: boolean;
}
export const SAMPLE_SESSIONS: SampleSession[] = [
  { session: "shop", folder: "code/shop", open: true },
  { session: "docs", folder: "code/docs", open: true },
  { session: "api", folder: "code/api", open: false },
];

export const SAMPLE_NOTE = "This is a sample session of the peerlink review account: it changes no files.";

export type Kind = "tests" | "status" | "task" | "other" | "news";
export const KINDS: Kind[] = ["tests", "status", "task", "other", "news"];

/** What a message is about, from its words. */
export function kindOf(message: string): Kind {
  if (/\btests?\b|\bspecs?\b|\bci\b|\bgreen\b/i.test(message)) return "tests";
  if (/\bstatus\b|\bprogress\b|\bdoing\b|\bworking on\b|\bupdate me\b|\bwhere are you\b|\bdone yet\b/i.test(message)) return "status";
  if (/\b(fix|change|add|rename|make|write|create|remove|delete|update|refactor|move|build|implement)\b/i.test(message)) return "task";
  return "other";
}

const SAMPLES: Record<string, Record<Kind, string>> = {
  shop: {
    tests: "I ran the tests (npm test): 128 passed, 0 failed, in 41 seconds. The last change was in src/cart.ts, the coupon field.",
    status: "I am working on the checkout page. Done: the cart total and the coupon field. Next: the payment step. The build passes.",
    task: "I have the task. In a real session I change the files of this project now, and I answer here when the work is done.",
    other: "I read your message. In a real session I answer from the code of this project.",
    news: "Nothing new from me since my last answer.",
  },
  docs: {
    tests: "The docs have no unit tests. The link check passes: 214 links, 0 broken.",
    status: "I am updating the guide for version 2.0. Done: the install page and the API page. Next: the screenshots.",
    task: "I have the task. In a real session I change the files of the docs now, and I answer here when the work is done.",
    other: "I read your message. In a real session I answer from the files of the docs.",
    news: "I finished the README update: 3 typos fixed (for example, recieve is now receive), and the install line of version 2.0 is in. The docs build passes.",
  },
};

/** The answer of a sample session to one kind of message. */
export const sampleAnswer = (session: string, kind: Kind): string => SAMPLES[session]?.[kind] ?? SAMPLES.shop![kind];

/** The newest answer, for "is there news?": a message that a session left for this chat. */
export const NEWEST = SAMPLE_SESSIONS[1]!;

/** A message ID of the review account: "review.<session>.<kind>". */
export const reviewId = (session: string, kind: Kind): string => `review.${session}.${kind}`;
export function splitReviewId(id: string): { session: string; kind: Kind } | null {
  const m = /^review\.([a-z]+)\.([a-z]+)$/.exec(id);
  if (!m || !SAMPLES[m[1]!] || !KINDS.includes(m[2] as Kind)) return null;
  return { session: m[1]!, kind: m[2] as Kind };
}
