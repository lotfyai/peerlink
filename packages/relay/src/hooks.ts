// Webhooks at the server: a request for a webhook address is passed on to the open session of that webhook, and nothing of
// it is stored: no event, no sealed copy, no file, no list of events that came. The server checks no signature and holds no
// signing secret: the helper on the person's computer does both (packages/peerlink/src/hook-events.ts).
//
// What stays here: the limits (for one address, for one person, the size of a body), and the answer that a service hears
// when the session is not open. Pure functions and one small class, unit tested.
import { HOOK_PART_BYTES, toB64, type HookAnswerFrame } from "@peerlink/protocol";

export const SIGNING_KINDS = ["github", "stripe", "hmac-sha256", "gitlab", "slack", "linear", "sentry", "github-actions"] as const;
export type SigningKind = (typeof SIGNING_KINDS)[number];

/** The headers of one request, lower case. They are passed on to the helper and never stored. */
export interface HookHeaders {
  [name: string]: string | undefined;
}

/** Headers about the network path, never about the event: they are not passed on (the helper needs no address of the sender). */
const NOT_PASSED = /^(?:cf-.*|x-forwarded-.*|x-real-ip|true-client-ip|forwarded|via|cookie|host|connection|content-length|transfer-encoding|accept-encoding|cdn-loop|x-peerlink-.*)$/;

/** The request's headers for the helper: lower case, at most 100, each cut (a GitHub Actions token has about 2000 characters). */
export function hookHeaders(req: Request): HookHeaders {
  const out: HookHeaders = {};
  let n = 0;
  for (const [k, v] of req.headers) {
    const name = k.toLowerCase();
    if (NOT_PASSED.test(name)) continue;
    if (++n > 100) break;
    out[name] = v.slice(0, name === "authorization" ? 8000 : 2000);
  }
  return out;
}

// ---------------------------------------------------------------- an event with one file

/** The webhooks whose sender can prove a file: peerlink's own senders (a script with the secret, the GitHub Actions step). */
export const FILE_SIGNING: readonly SigningKind[] = ["hmac-sha256", "github-actions"];

/**
 * Does this request bring a file? A form (multipart/form-data), or a body with "?file=<name>" or the header X-File-Name.
 * Everything else is an event. The server reads a bigger body for a file, and counts it; it never looks into it.
 */
export function fileRequest(req: { headers: Headers }, url: URL): { name: string | null } | null {
  if ((req.headers.get("content-type") ?? "").trim().toLowerCase().startsWith("multipart/form-data")) return { name: null };
  const name = url.searchParams.get("file") ?? req.headers.get("x-file-name");
  return name === null ? null : { name: name.slice(0, 500) };
}

// ---------------------------------------------------------------- what a service hears

export interface HookAnswer {
  status: number;
  body: { ok: boolean; error?: string; message?: string; accepted?: boolean; duplicate?: boolean; ignored?: boolean; challenge?: string };
  headers?: Record<string, string>;
}

const MINUTE = 60_000;
/**
 * How long after a session was last open a service still hears "failed, try again" (503). After that time it hears 200 with
 * "accepted": false, and the event is lost. Chosen for each service from its own page (read on 2026-12-18; the links are in
 * docs/GUIDE.md, "When the session is closed"), so that a closed session never gets a webhook turned off:
 *
 *  - github: GitHub does not send a failed event again by itself, and the two pages that we read name no rule that turns a
 *    failing webhook off. So always 503: the event shows as failed in "Recent deliveries", and a person can press "Redeliver" for 3 days.
 *  - stripe: Stripe tries again for up to 3 days (live mode; a sandbox: 3 times in a few hours), and turns an endpoint off that answers with errors "for several days".
 *    So 503 for the first 24 hours (the next try brings the event), then 200.
 *  - gitlab: GitLab's page names no repeat by itself, and 4 failures in a row turn a webhook off for a time (40: until a person
 *    turns it on). A failure answer brings nothing, so always 200.
 *  - slack: 3 more tries (at once, after 1 minute, after 5 minutes), and failures count for turning event subscriptions
 *    off. 503 only for 2 minutes (a short break), then 200.
 *  - linear: 3 more tries (after 1 minute, 1 hour, 6 hours), and a URL that stays unresponsive "might be disabled".
 *    503 only for 2 minutes, then 200.
 *  - sentry: 2 more tries (after 5 and 10 minutes), but only after a timeout or an error such as 502: it never repeats after a
 *    503, a 504 or any 4xx. A failure that is answered in time turns nothing off. So always a failure, and 502 (againStatus):
 *    an event comes when the session opens in the next 10 minutes, and Sentry's list of requests shows the others as failed.
 *    (Its pages name no repeat: read in its open source on 2026-12-25, sentry_apps/tasks/sentry_apps.py and
 *    utils/sentry_apps/webhooks.py.)
 *  - hmac-sha256, github-actions: the person's own sender (a script, `peerlink hook send`, peerlink's step for GitHub
 *    Actions). It reads the answer, and nobody turns anything off: always 503.
 */
export const RETRY_FOR_MS: Record<SigningKind, number> = {
  github: Infinity,
  "hmac-sha256": Infinity,
  "github-actions": Infinity,
  stripe: 24 * 60 * MINUTE,
  slack: 2 * MINUTE,
  linear: 2 * MINUTE,
  gitlab: 0,
  sentry: Infinity,
};

/** The failure after which this service sends the event again by itself. Sentry repeats after a 502, and not after a 503. */
const againStatus = (kind: SigningKind): number => (kind === "sentry" ? 502 : 503);

/** What a person can do at the service, for the service's own list of deliveries. */
const AGAIN: Partial<Record<SigningKind, string>> = {
  github: 'GitHub does not send it again by itself: open the session, then press "Redeliver" on this delivery (possible for 3 days).',
  stripe: "Stripe sends it again by itself (in live mode for up to 3 days).",
  slack: "Slack sends it again by itself in the next minutes.",
  linear: "Linear sends it again by itself.",
  sentry: "Sentry sends it again by itself, 2 times in the next 10 minutes.",
  "hmac-sha256": "Send it again when the session is open.",
  "github-actions": "Send it again when the session is open.",
};
const LOST: Partial<Record<SigningKind, string>> = {
  gitlab: 'To send it again: open the session, then select "Resend Request" for this event at GitLab (possible for 2 days).',
  stripe: 'To send it again: open the session, then press "Resend" for this event at Stripe (possible for 15 days).',
};

/** The session of this webhook is not open. `closedForMs`: since when (Infinity: it was never open, or nobody knows). */
export function closedAnswer(kind: SigningKind, closedForMs: number): HookAnswer {
  // (For ever is for ever, also for a session that was never open.)
  if (RETRY_FOR_MS[kind] === Infinity || closedForMs < RETRY_FOR_MS[kind])
    return {
      status: againStatus(kind),
      headers: { "retry-after": "300" },
      body: { ok: false, error: "session_closed", message: ["The session of this webhook is closed. Nothing was saved.", AGAIN[kind]].filter(Boolean).join(" ") },
    };
  return { status: 200, body: { ok: true, accepted: false, message: ["The session of this webhook is closed. Nothing was saved, and this event is lost.", LOST[kind]].filter(Boolean).join(" ") } };
}

/**
 * How long each service goes on trying by itself after a failure (its own page, read on 2026-12-18; the links are in
 * docs/GUIDE.md): GitHub and GitLab never try again; Slack at once, after 1 and after 5 minutes; Linear after 1 minute, 1 hour
 * and 6 hours; Stripe for up to 3 days; Sentry after 5 and 10 minutes. peerlink's own senders read the answer themselves.
 */
const TRIES_FOR_S: Record<SigningKind, number> = { github: 0, gitlab: 0, slack: 5 * 60, linear: 6 * 3600, stripe: 3 * 86_400, sentry: 10 * 60, "hmac-sha256": Infinity, "github-actions": Infinity };

/**
 * A limit refuses a request for `seconds` (a minute, or until 00:00 UTC). The answer must never get the webhook turned off:
 *  - GitLab turns a webhook off after 4 failures in a row (any 4xx or 5xx) and tries nothing again by itself: always 200,
 *    with "accepted": false. The event is lost; GitLab's list of events shows the sentence.
 *  - GitHub tries nothing again, and no rule that turns a failing webhook off is on its pages: 429, so that the delivery shows
 *    as failed, and a person can press "Redeliver".
 *  - Slack, Linear and Stripe try again by themselves: 429 when one of their next tries comes after the limit ends; else
 *    200 with "accepted": false (a try that fails again only counts against the webhook).
 *  - Sentry never repeats after a 429: 502 when its next try comes after the limit ends; else 429, so that its list of
 *    requests shows the event as failed (nothing is turned off for it).
 *  - peerlink's own senders: 429; `peerlink hook send --wait` tries again.
 */
export function limitAnswer(kind: string, seconds: number, message: string): HookAnswer {
  const k = (SIGNING_KINDS as readonly string[]).includes(kind) ? (kind as SigningKind) : "hmac-sha256";
  const s = Math.max(1, Math.ceil(seconds));
  if (k === "sentry") return { status: s <= TRIES_FOR_S[k] ? againStatus(k) : 429, headers: { "retry-after": String(s) }, body: { ok: false, error: "rate_limited", message } };
  if (k === "github" || s <= TRIES_FOR_S[k]) return { status: 429, headers: { "retry-after": String(s) }, body: { ok: false, error: "rate_limited", message } };
  return { status: 200, body: { ok: true, accepted: false, message: `${message.replace(/ ?Nothing was delivered\.$/, "")} Nothing was delivered, and this event is lost.` } };
}

/**
 * A request from a network that the service does not publish, for a webhook of that service, on a day with events of a
 * wrong signature (hook-gate.ts). GitLab and Linear can turn a failing webhook off: 200 with "accepted": false for them.
 */
export function outsideAnswer(kind: string): HookAnswer {
  const name = ({ github: "GitHub", stripe: "Stripe", gitlab: "GitLab.com", linear: "Linear" } as Record<string, string>)[kind] ?? "the service";
  const message = `this webhook takes events only from the networks that ${name} publishes for its webhooks today, because events with a wrong signature came. Nothing was delivered.`;
  if (kind === "gitlab" || kind === "linear") return { status: 200, body: { ok: true, accepted: false, message } };
  return { status: 403, body: { ok: false, error: "forbidden", message } };
}

/** The session is open, and its helper did not answer in time: it is not known if it has the event. A repeat arrives one time. */
export function noAnswer(kind: SigningKind): HookAnswer {
  const message = "The session of this webhook did not answer in time. It is not known if it has the event.";
  // (GitLab sends nothing again by itself, and counts each failure.)
  if (RETRY_FOR_MS[kind] === 0) return { status: 200, body: { ok: true, accepted: false, message } };
  return { status: againStatus(kind), headers: { "retry-after": "60" }, body: { ok: false, error: "no_answer", message: `${message} If you send it again, it arrives one time.` } };
}

/**
 * How long the request of a service waits for the helper. `most`: the server's setting (5 seconds). Slack waits 3 seconds for
 * an answer, Linear 5 and Sentry 1, so they get less; a file needs time on a slow line.
 */
export function answerMs(kind: SigningKind, file: boolean, most = 5000): number {
  if (file) return most * 6;
  return kind === "slack" ? most / 2 : kind === "linear" ? most * 0.8 : kind === "sentry" ? most * 0.15 : most;
}

/** How long a request waits for a helper that is on its way back (a short break, a reload). Sentry's one second holds this and the answer. */
export const backMs = (kind: SigningKind, most = 5000): number => Math.min(2000, (kind === "sentry" ? answerMs(kind, false, most) : most) / 2);

/** What a provider may ask back when it checks a webhook URL: one plain token, never markup or a sentence. */
const CHALLENGE = /^[A-Za-z0-9._~+/=-]{1,200}$/;
/** A sentence of the helper for the sender's log: plain characters only, and short. */
const plain = (s: unknown): string | undefined => (typeof s === "string" && s ? s.replace(/[^\x20-\x7e]/g, " ").slice(0, 300) : undefined);

/** The helper's answer, as the answer for the service. null: not an answer that this server knows. */
export function helperAnswer(f: HookAnswerFrame): HookAnswer | null {
  const message = plain(f.message);
  switch (f.r) {
    case "taken":
      return { status: 200, body: { ok: true } };
    case "duplicate":
      return { status: 200, body: { ok: true, duplicate: true, message: "this event came before, so it was not delivered again" } };
    case "ignored":
      return { status: 200, body: { ok: true, ignored: true, ...(message ? { message } : {}) } };
    case "challenge":
      return typeof f.challenge === "string" && CHALLENGE.test(f.challenge) ? { status: 200, body: { ok: true, challenge: f.challenge } } : null;
    case "false":
      return { status: 401, body: { ok: false, error: "unauthorized", message: message ?? "bad signature" } };
    case "refused":
      return { status: 400, body: { ok: false, error: "refused", message: message ?? "the session did not take this event" } };
    default:
      return null;
  }
}

// ---------------------------------------------------------------- on the way to the helper

interface Waiting {
  ws: WebSocket;
  done: (f: HookAnswerFrame | null) => void;
}

/** Requests that are on their way to a helper now. In memory only: when this object stops, the service gets no answer and sends again. */
export class HookPass {
  private waiting = new Map<string, Waiting>();
  /** Connections whose helper said that its agent is gone (a closed window, or a reload): they get no request any more. */
  private shut = new Set<WebSocket>();

  /** The helper of this connection lost its agent. */
  agentGone(ws: WebSocket): void {
    this.shut.add(ws);
  }

  /** Can this connection still hand an event to its agent? */
  takes(ws: WebSocket): boolean {
    return !this.shut.has(ws);
  }

  /**
   * One request to one connection: the headers and the bytes exactly as they came, in pieces. Resolves with the helper's
   * answer, or null when none came in `waitMs` or the connection ended.
   */
  pass(ws: WebSocket, n: string, about: { hook: string; at: number; headers: HookHeaders; file: { name: string | null } | null }, body: Uint8Array, waitMs: number): Promise<HookAnswerFrame | null> {
    return new Promise((resolve) => {
      const done = (f: HookAnswerFrame | null) => {
        if (!this.waiting.delete(n)) return;
        clearTimeout(late);
        resolve(f);
      };
      const late = setTimeout(() => done(null), waitMs);
      this.waiting.set(n, { ws, done });
      try {
        const parts = Math.ceil(body.length / HOOK_PART_BYTES);
        ws.send(JSON.stringify({ t: "hook", n, hook: about.hook, at: about.at, headers: about.headers, bytes: body.length, parts, ...(about.file ? { file: about.file } : {}) }));
        for (let i = 0; i < parts; i++) ws.send(JSON.stringify({ t: "hook_part", n, i, d: toB64(body.subarray(i * HOOK_PART_BYTES, (i + 1) * HOOK_PART_BYTES)) }));
      } catch {
        done(null);
      }
    });
  }

  /**
   * A frame "hook_ok" of a helper. Only the connection that got the request can answer it, one time. True when it was the
   * answer to a waiting request; any other hook_ok is a frame like every other (the caller counts it).
   */
  answer(ws: WebSocket, f: Record<string, unknown>): boolean {
    const w = this.waiting.get(String(f.n));
    if (!w || w.ws !== ws) return false;
    w.done(f as unknown as HookAnswerFrame);
    return true;
  }

  /** A connection ended: nobody waits for its answers. */
  gone(ws: WebSocket): void {
    this.shut.delete(ws);
    for (const w of [...this.waiting.values()]) if (w.ws === ws) w.done(null);
  }
}
