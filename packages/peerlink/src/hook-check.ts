// The checks of a webhook event, on the person's computer: the signature of each service, the ids that tell a repeat, and
// what of an event the agent may see. The server does none of this any more: it has no signing secret, and it passes a
// request on as it came (packages/relay/src/hooks.ts). Pure functions, unit tested (test/hook-check.test.ts).
import { createHash, createHmac, timingSafeEqual as nodeEqual } from "node:crypto";
import { fromB64, fromHex, fromUtf8, outsideFileName, utf8 } from "@peerlink/protocol";

const hmacSha256 = async (key: string | Uint8Array, data: Uint8Array): Promise<Uint8Array> => new Uint8Array(createHmac("sha256", key).update(data).digest());
export const sha256Hex = async (data: Uint8Array | string): Promise<string> => createHash("sha256").update(data).digest("hex");
const timingSafeEqual = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && nodeEqual(a, b);

export const SIGNING_KINDS = ["github", "stripe", "hmac-sha256", "gitlab", "slack", "linear", "sentry", "github-actions"] as const;
export type SigningKind = (typeof SIGNING_KINDS)[number];

export interface SigningConfig {
  kind: SigningKind;
  secret: string | null;
  /** Header name for hmac-sha256. */
  header: string | null;
  /** Optional signed timestamp header for hmac-sha256 (signature over "<ts>.<body>"). */
  tsHeader?: string | null;
}

/** Replay window for timestamps (Stripe, Slack, GitLab's signing token and generic HMAC): 5 minutes. */
export const STRIPE_TOLERANCE_S = 300;
export const TIMESTAMP_TOLERANCE_S = 300;
/** Linear signs the time in the body (webhookTimestamp, ms) and asks to refuse one more than a minute off (linear.app/developers/webhooks). */
export const LINEAR_TOLERANCE_S = 60;

/** GitLab's signing token (GitLab 19.0 and newer): "whsec_" and the key in base64 (docs.gitlab.com/user/project/integrations/webhooks). */
export const isGitlabSigningToken = (secret: string | null | undefined): boolean => typeof secret === "string" && /^whsec_[A-Za-z0-9+/=]{16,}$/.test(secret);

/** The request's headers as the server passed them on, lower case. */
export interface HookHeaders {
  [name: string]: string | undefined;
}

function decodeSig(value: string): Uint8Array[] {
  const v = value.trim().replace(/^sha256=/i, "");
  const out: Uint8Array[] = [];
  try {
    if (/^[0-9a-fA-F]{64}$/.test(v)) out.push(fromHex(v));
  } catch {
    /* ignore */
  }
  try {
    const b = fromB64(v);
    if (b.length === 32) out.push(b);
  } catch {
    /* ignore */
  }
  return out;
}

/**
 * Verify a webhook signature. Returns null when valid, else a short reason.
 * Runs before anything else touches the request: nothing of an event with a false signature reaches the agent.
 */
export async function verifyHookSignature(cfg: SigningConfig, headers: HookHeaders, body: Uint8Array, nowMs: number): Promise<string | null> {
  if (!cfg.secret) return "hook has no signing secret";
  if (cfg.kind === "github") {
    const h = headers["x-hub-signature-256"];
    if (!h || !/^sha256=[0-9a-fA-F]{64}$/.test(h.trim())) return "missing or malformed X-Hub-Signature-256";
    const expected = await hmacSha256(cfg.secret, body);
    return timingSafeEqual(fromHex(h.trim().slice(7)), expected) ? null : "bad signature";
  }
  if (cfg.kind === "stripe") {
    const h = headers["stripe-signature"];
    if (!h) return "missing Stripe-Signature";
    let t: string | null = null;
    const v1: string[] = [];
    for (const part of h.split(",")) {
      const [k, ...rest] = part.split("=");
      const val = rest.join("=").trim();
      if (k?.trim() === "t") t = val;
      if (k?.trim() === "v1") v1.push(val);
    }
    if (!t || !/^\d+$/.test(t) || v1.length === 0) return "malformed Stripe-Signature";
    if (Math.abs(nowMs / 1000 - Number(t)) > STRIPE_TOLERANCE_S) return "timestamp outside tolerance";
    const expected = await hmacSha256(cfg.secret, withPrefix(`${t}.`, body));
    let ok = false;
    for (const s of v1) {
      if (!/^[0-9a-fA-F]{64}$/.test(s)) continue;
      // Compare every candidate; do not stop early.
      ok = timingSafeEqual(fromHex(s), expected) || ok;
    }
    return ok ? null : "bad signature";
  }
  if (cfg.kind === "hmac-sha256") {
    const name = (cfg.header ?? "x-signature").toLowerCase();
    const h = headers[name];
    if (!h) return `missing signature header ${name}`;
    // The timestamp is required and signed with the body: a captured request is useless after
    // 5 minutes, and inside those minutes the helper drops a repeat (see eventIds).
    const tsName = hmacTimestampHeader(cfg.tsHeader);
    const tsRaw = headers[tsName];
    if (!tsRaw || !/^\d{9,13}$/.test(tsRaw.trim())) return `missing or malformed timestamp header ${tsName}`;
    const ts = Number(tsRaw.trim());
    const sec = ts > 1e12 ? ts / 1000 : ts;
    if (Math.abs(nowMs / 1000 - sec) > TIMESTAMP_TOLERANCE_S) return "timestamp outside tolerance";
    const signed = withPrefix(`${tsRaw.trim()}.`, body);
    const expected = await hmacSha256(cfg.secret, signed);
    let ok = false;
    for (const cand of decodeSig(h)) ok = timingSafeEqual(cand, expected) || ok;
    return ok ? null : "bad signature";
  }
  if (cfg.kind === "slack") {
    const ts = (headers["x-slack-request-timestamp"] ?? "").trim();
    if (!/^\d{9,11}$/.test(ts)) return "missing or malformed timestamp header x-slack-request-timestamp";
    if (Math.abs(nowMs / 1000 - Number(ts)) > TIMESTAMP_TOLERANCE_S) return "timestamp outside tolerance";
    const h = (headers["x-slack-signature"] ?? "").trim();
    if (!/^v0=[0-9a-fA-F]{64}$/.test(h)) return "missing signature header x-slack-signature";
    const expected = await hmacSha256(cfg.secret, withPrefix(`v0:${ts}:`, body));
    return timingSafeEqual(fromHex(h.slice(3)), expected) ? null : "bad signature";
  }
  if (cfg.kind === "linear") {
    const h = (headers["linear-signature"] ?? "").trim();
    if (!/^[0-9a-fA-F]{64}$/.test(h)) return "missing signature header linear-signature";
    if (!timingSafeEqual(fromHex(h), await hmacSha256(cfg.secret, body))) return "bad signature";
    // The signature covers the body, so its time is signed too: an old event (a copy sent again later) is refused, also after
    // the session started again with an empty list of the events that came.
    const sent = (tryParseJson(body) as { webhookTimestamp?: unknown } | null)?.webhookTimestamp;
    if (typeof sent !== "number" || !Number.isFinite(sent)) return "missing or malformed timestamp webhookTimestamp";
    return Math.abs(nowMs - sent) > LINEAR_TOLERANCE_S * 1000 ? "timestamp outside tolerance" : null;
  }
  if (cfg.kind === "sentry") {
    // HMAC-SHA256 of the exact body, the key is the integration's Client Secret (docs.sentry.io, Integration Platform,
    // Webhooks). Sentry's time and its Request-ID stand only in headers that nobody signed, so they prove nothing here: a
    // copy of an event is known by its body (eventIds).
    const h = (headers["sentry-hook-signature"] ?? "").trim();
    if (!/^[0-9a-fA-F]{64}$/.test(h)) return "missing signature header sentry-hook-signature";
    return timingSafeEqual(fromHex(h), await hmacSha256(cfg.secret, body)) ? null : "bad signature";
  }
  if (cfg.kind === "gitlab") {
    // GitLab's signing token: HMAC-SHA256 of "<webhook-id>.<webhook-timestamp>.<body>", the key is the token's base64 part,
    // and the header holds one or more "v1,<base64>" (the Standard Webhooks form). The server never sees the token.
    if (isGitlabSigningToken(cfg.secret)) {
      const sig = (headers["webhook-signature"] ?? "").trim();
      if (!sig) return "missing signature header webhook-signature";
      const id = (headers["webhook-id"] ?? "").trim();
      const ts = (headers["webhook-timestamp"] ?? "").trim();
      if (!id || id.length > 200 || !/^\d{9,11}$/.test(ts)) return "missing or malformed timestamp header webhook-timestamp";
      if (Math.abs(nowMs / 1000 - Number(ts)) > TIMESTAMP_TOLERANCE_S) return "timestamp outside tolerance";
      let key: Uint8Array;
      try {
        key = fromB64(cfg.secret.slice("whsec_".length));
      } catch {
        return "hook has no signing secret";
      }
      const expected = await hmacSha256(key, withPrefix(`${id}.${ts}.`, body));
      let ok = false;
      for (const part of sig.split(/\s+/)) {
        const [version, value = ""] = part.split(",");
        if (version !== "v1") continue;
        let got: Uint8Array;
        try {
          got = fromB64(value);
        } catch {
          continue;
        }
        ok = timingSafeEqual(got, expected) || ok;
      }
      return ok ? null : "bad signature";
    }
    // The older secret token: GitLab sends the secret itself in a header (GitLab: "not recommended for new webhooks").
    const h = headers["x-gitlab-token"];
    if (!h) return "missing signature header x-gitlab-token";
    return timingSafeEqual(utf8(h), utf8(cfg.secret)) ? null : "bad signature";
  }
  return "unknown signing kind";
}

const PROVIDER_HEADERS: Array<[string, SigningKind]> = [
  ["x-hub-signature-256", "github"],
  ["stripe-signature", "stripe"],
  ["x-slack-signature", "slack"],
  ["linear-signature", "linear"],
  ["sentry-hook-signature", "sentry"],
  ["x-gitlab-token", "gitlab"],
];

/** GitHub's events that say nothing yet: the first ping, and a check or workflow that only starts. */
export function githubNoise(headers: HookHeaders, parsed: unknown): boolean {
  const event = headers["x-github-event"];
  if (event === "ping") return true;
  if (!event || !["workflow_run", "workflow_job", "check_run", "check_suite"].includes(event)) return false;
  const action = (parsed as { action?: unknown } | null)?.action;
  return typeof action === "string" && action !== "completed";
}

/** Why a signature check failed, as one fixed word for the owner's notice. */
export function refusalKind(why: string, headers: HookHeaders = {}): "old_timestamp" | "no_timestamp" | "no_signature" | "bad_signature" | "wrong_repository" | "wrong_branch" | "wrong_audience" | `other_${SigningKind}` {
  // GitHub Actions (oidc.ts).
  if (why.includes("another repository")) return "wrong_repository";
  if (why.includes("another branch") || why.includes("another workflow")) return "wrong_branch";
  if (why.includes("audience")) return "wrong_audience";
  // The sender did sign, in the way of another provider: the webhook has the wrong kind, the secret is not the problem.
  if (why.startsWith("missing") || why.startsWith("malformed"))
    for (const [header, kind] of PROVIDER_HEADERS) if (headers[header] && !why.includes(header) && !why.toLowerCase().includes(header)) return `other_${kind}`;
  if (why === "timestamp outside tolerance") return "old_timestamp";
  if (why.startsWith("missing or malformed timestamp")) return "no_timestamp";
  return /^(missing|malformed)/.test(why) ? "no_signature" : "bad_signature";
}

/** Slack checks a new URL with a signed POST and wants its challenge back. Only a plain token is returned. */
export function urlChallenge(parsed: unknown): string | null {
  const p = parsed as { type?: unknown; challenge?: unknown } | null;
  return p && typeof p === "object" && p.type === "url_verification" && typeof p.challenge === "string" && /^[A-Za-z0-9._~+/=-]{1,200}$/.test(p.challenge) ? p.challenge : null;
}

/** The signed bytes: a text, then the body exactly as it came (decoding it would drop a byte order mark). */
function withPrefix(prefix: string, body: Uint8Array): Uint8Array {
  const p = utf8(prefix);
  const out = new Uint8Array(p.length + body.length);
  out.set(p);
  out.set(body, p.length);
  return out;
}

/** Sentry's names (issue, event_alert, root_cause_started): one plain word, so that nothing else goes into the event's type. */
const sentryWord = (v: unknown): string | null => (typeof v === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(v) ? v : null);

/** `kind`: the kind of this webhook. Sentry: "<resource>.<action>", for example "issue.created". */
export function eventType(headers: HookHeaders, parsed: unknown, kind?: SigningKind): string | null {
  if (kind === "sentry") {
    const resource = sentryWord(headers["sentry-hook-resource"]?.trim());
    const action = sentryWord((parsed as { action?: unknown } | null)?.action);
    return resource && action ? `${resource}.${action}` : resource;
  }
  const gh = headers["x-github-event"];
  if (gh) return `github:${gh}`;
  if (parsed && typeof parsed === "object" && typeof (parsed as { type?: unknown }).type === "string" && typeof (parsed as { object?: unknown }).object === "string" && (parsed as { object: string }).object === "event") {
    return `stripe:${(parsed as { type: string }).type}`;
  }
  const generic = headers["x-gitlab-event"] ?? headers["linear-event"] ?? headers["x-event-type"] ?? headers["x-webhook-event"];
  return generic ? generic.slice(0, 100) : null;
}

/** The timestamp header of an hmac-sha256 hook (lower case). Default: X-Timestamp. */
export function hmacTimestampHeader(name: string | null | undefined): string {
  return (name || "x-timestamp").toLowerCase();
}

/**
 * The ids that tell one delivery from every other, all checked (a repeat of any one is a duplicate). The helper remembers
 * them in memory (hook-events.ts), with a small limit:
 *  - GitHub: X-GitHub-Delivery, and the SHA-256 of the body (GitHub signs only the body, so a captured request with a new
 *    delivery id is still caught);
 *  - Stripe: the event id (the signature also covers a 5-minute timestamp);
 *  - hmac-sha256: the SHA-256 of the signed "<timestamp>.<body>" (the timestamp window is 5 minutes);
 *  - GitLab's signing token: webhook-id (signed, the same in GitLab's own repeats), and the SHA-256 of the body;
 *  - Linear: Linear-Delivery, and the SHA-256 of the body (its signed time allows 60 seconds);
 *  - Sentry: the SHA-256 of the body, the only part that Sentry signs (never its Request-ID or its time). And for a new
 *    issue, the id of the issue: Sentry writes the body again for each of its own tries, with a new count and time in it,
 *    and an issue is new only one time;
 *  - slack, gitlab with the older secret token: the SHA-256 of the body.
 */
export async function eventIds(kind: SigningKind, headers: HookHeaders, parsed: unknown, body: Uint8Array, tsHeader: string | null): Promise<string[]> {
  if (kind === "hmac-sha256") {
    const ts = (headers[hmacTimestampHeader(tsHeader)] ?? "").trim();
    return [`hmac:${await sha256Hex(withPrefix(`${ts}.`, body))}`];
  }
  // (Only for this kind: the header is not signed, so on another webhook anybody could make a repeat look new with it.)
  if (kind === "github") {
    const gh = headers["x-github-delivery"];
    return [...(gh ? [`gh:${gh.slice(0, 100)}`] : []), `ghbody:${await sha256Hex(body)}`];
  }
  // (A header that a false request sets is never remembered: only the ids of an event with a correct signature are.)
  if (kind === "gitlab" && headers["webhook-signature"] && headers["webhook-id"]) return [`glid:${headers["webhook-id"].slice(0, 100)}`, `sha256:${await sha256Hex(body)}`];
  if (kind === "linear" && headers["linear-delivery"]) return [`linear:${headers["linear-delivery"].slice(0, 100)}`, `sha256:${await sha256Hex(body)}`];
  if (kind === "sentry") {
    const issue = get(parsed, "action") === "created" ? get(parsed, "data.issue.id") : null;
    return [...(typeof issue === "string" && issue ? [`sentry:new:${issue.slice(0, 100)}`] : []), `sha256:${await sha256Hex(body)}`];
  }
  if (parsed && typeof parsed === "object" && (parsed as { object?: unknown }).object === "event") {
    const id = (parsed as { id?: unknown }).id;
    if (typeof id === "string") return [`stripe:${id.slice(0, 100)}`];
  }
  return [`sha256:${await sha256Hex(body)}`];
}

type J = Record<string, unknown>;

function pick(o: unknown, keys: string[]): J {
  const out: J = {};
  if (!o || typeof o !== "object") return out;
  for (const k of keys) {
    const v = (o as J)[k];
    if (v !== undefined && v !== null && (typeof v !== "object" || Array.isArray(v))) out[k] = v;
  }
  return out;
}

function cut(s: unknown, n: number): string | undefined {
  if (typeof s !== "string") return undefined;
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function get(o: unknown, path: string): unknown {
  let cur: unknown = o;
  for (const p of path.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as J)[p];
  }
  return cur;
}

function compact(o: J): J {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

/** Who may put free text into the agent's context: people with write access to the repository. */
const TRUSTED_ASSOCIATION = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export const OUTSIDE_TEXT = "[text from an outside contributor removed]";

export interface SummaryOptions {
  /** Include free text (titles, bodies, comments, commit messages) when the author has write access. */
  allowText: boolean;
  /** Extra dotted paths the hook owner wants. Always marked untrusted. */
  extraFields: string[];
  /** The kind of this webhook: a Sentry event is known by it, never by a header that the sender chose. */
  kind?: SigningKind;
}

interface TextField {
  value: unknown;
  /** author_association of the person who wrote it, or "WRITE" when writing it needs write access. */
  assoc: string | undefined;
}

function urlsOf(p: J, paths: string[]): J {
  const out: J = {};
  for (const path of paths) {
    const v = get(p, path);
    if (typeof v === "string" && /^https:\/\//.test(v)) out[path.replace(/\.html_url$|\.url$|_url$/, "").replace(/\./g, "_") || "url"] = v;
  }
  return out;
}

/**
 * GitHub: by default keep only event type, action, repository, branch, workflow
 * name, run conclusion, check name, URLs and the actor login. Free text only
 * when the owner enables it and the author has write access.
 */
function summarizeGithub(event: string, p: J, o: SummaryOptions): J {
  const out: J = compact({
    event,
    action: p.action,
    repository: get(p, "repository.full_name"),
    actor: get(p, "sender.login"),
  });
  const texts: Record<string, TextField> = {};
  switch (event) {
    case "push": {
      out.branch = typeof p.ref === "string" ? p.ref.replace(/^refs\/heads\//, "") : undefined;
      Object.assign(out, urlsOf(p, ["compare", "head_commit.url"]));
      const commits = Array.isArray(p.commits) ? (p.commits as J[]) : [];
      // Pushing needs write access.
      commits.slice(0, 20).forEach((c, i) => (texts[`commit_${i + 1}`] = { value: String(c.message ?? "").split("\n")[0], assoc: "WRITE" }));
      break;
    }
    case "pull_request":
    case "pull_request_target":
      out.branch = get(p, "pull_request.head.ref");
      out.base_branch = get(p, "pull_request.base.ref");
      Object.assign(out, urlsOf(p, ["pull_request.html_url"]));
      texts.title = { value: get(p, "pull_request.title"), assoc: get(p, "pull_request.author_association") as string };
      texts.body = { value: get(p, "pull_request.body"), assoc: get(p, "pull_request.author_association") as string };
      break;
    case "pull_request_review":
      out.branch = get(p, "pull_request.head.ref");
      Object.assign(out, urlsOf(p, ["review.html_url", "pull_request.html_url"]));
      texts.review = { value: get(p, "review.body"), assoc: get(p, "review.author_association") as string };
      break;
    case "issue_comment":
    case "pull_request_review_comment":
      Object.assign(out, urlsOf(p, ["comment.html_url", "issue.html_url", "pull_request.html_url"]));
      texts.title = { value: get(p, "issue.title") ?? get(p, "pull_request.title"), assoc: (get(p, "issue.author_association") ?? get(p, "pull_request.author_association")) as string };
      texts.comment = { value: get(p, "comment.body"), assoc: get(p, "comment.author_association") as string };
      break;
    case "issues":
      Object.assign(out, urlsOf(p, ["issue.html_url"]));
      texts.title = { value: get(p, "issue.title"), assoc: get(p, "issue.author_association") as string };
      texts.body = { value: get(p, "issue.body"), assoc: get(p, "issue.author_association") as string };
      break;
    case "workflow_run":
      out.workflow = get(p, "workflow_run.name");
      out.branch = get(p, "workflow_run.head_branch");
      out.conclusion = get(p, "workflow_run.conclusion");
      Object.assign(out, urlsOf(p, ["workflow_run.html_url"]));
      break;
    case "workflow_job":
      out.workflow = get(p, "workflow_job.workflow_name");
      out.check = get(p, "workflow_job.name");
      out.branch = get(p, "workflow_job.head_branch");
      out.conclusion = get(p, "workflow_job.conclusion");
      Object.assign(out, urlsOf(p, ["workflow_job.html_url"]));
      break;
    case "check_run":
    case "check_suite":
      out.check = get(p, `${event}.name`) ?? get(p, `${event}.app.name`);
      out.branch = get(p, `${event}.head_branch`) ?? get(p, "check_run.check_suite.head_branch");
      out.conclusion = get(p, `${event}.conclusion`);
      Object.assign(out, urlsOf(p, [`${event}.html_url`, `${event}.details_url`]));
      break;
    case "release":
      Object.assign(out, urlsOf(p, ["release.html_url"]));
      texts.name = { value: get(p, "release.name"), assoc: "WRITE" };
      texts.notes = { value: get(p, "release.body"), assoc: "WRITE" };
      break;
    case "deployment_status":
      Object.assign(out, urlsOf(p, ["deployment_status.target_url"]));
      break;
    default:
      Object.assign(out, urlsOf(p, ["repository.html_url"]));
  }
  compact(out);
  addText(out, texts, p, o);
  return quarantine(out);
}

/** A name that cannot carry a sentence: no spaces, no line breaks, no quotes or brackets. */
const SAFE_TOKEN = /^[A-Za-z0-9._/@+:#-]{1,100}$/;
/** A URL that cannot carry a sentence: https, a plain host, and a path without spaces or quotes. */
const SAFE_URL = /^https:\/\/[A-Za-z0-9.-]{1,253}(:\d{1,5})?(\/[A-Za-z0-9._~%/@+:#?=&,!$*;-]*)?$/;

/**
 * Names and URLs outside `untrusted_text` (branch, workflow, job and check names,
 * URLs, ...) come from the sender too, and on a public repository an outside contributor chooses
 * some of them (a branch name, a workflow name in their pull request). A value that is not a plain
 * token (or a plain https URL) moves under `untrusted_text`, cut to 200 characters.
 */
export function quarantine(out: J): J {
  const moved: J = {};
  for (const [k, v] of Object.entries(out)) {
    if (k === "untrusted_text" || typeof v !== "string") continue;
    const ok = v.startsWith("https://") ? v.length <= 300 && SAFE_URL.test(v) : SAFE_TOKEN.test(v);
    if (ok) continue;
    moved[k] = cut(v, 200);
    delete out[k];
  }
  for (const [k, v] of Object.entries((out.object as J | undefined) ?? {})) {
    if (typeof v !== "string") continue;
    const ok = v.startsWith("https://") ? v.length <= 300 && SAFE_URL.test(v) : SAFE_TOKEN.test(v);
    if (ok) continue;
    moved[`object.${k}`] = cut(v, 200);
    delete (out.object as J)[k];
  }
  if (Object.keys(moved).length) out.untrusted_text = { ...((out.untrusted_text as J | undefined) ?? {}), ...moved };
  return out;
}

function addText(out: J, texts: Record<string, TextField>, p: J, o: SummaryOptions): void {
  const untrusted: J = {};
  if (o.allowText) {
    for (const [k, t] of Object.entries(texts)) {
      if (typeof t.value !== "string" || !t.value) continue;
      untrusted[k] = t.assoc === "WRITE" || (t.assoc && TRUSTED_ASSOCIATION.has(t.assoc)) ? cut(t.value, 2000) : OUTSIDE_TEXT;
    }
  }
  for (const path of o.extraFields.slice(0, 20)) {
    const v = get(p, path);
    if (v !== undefined && v !== null && typeof v !== "object") untrusted[path] = typeof v === "string" ? cut(v, 2000) : v;
  }
  // Every free-text field sits under one key whose name says what it is.
  if (Object.keys(untrusted).length) out.untrusted_text = untrusted;
}

const STRIPE_OBJECT_KEYS = [
  "id", "object", "amount", "amount_total", "amount_due", "amount_paid", "amount_refunded", "currency", "status",
  "customer", "payment_status", "mode", "subscription", "invoice", "payment_intent", "billing_reason",
  "cancel_at_period_end", "hosted_invoice_url", "number", "livemode",
];

function summarizeStripe(p: J, o: SummaryOptions): J {
  const out = compact({
    id: p.id,
    type: p.type,
    created: p.created,
    livemode: p.livemode,
    object: pick(get(p, "data.object"), STRIPE_OBJECT_KEYS),
  });
  addText(out, { description: { value: get(p, "data.object.description"), assoc: "WRITE" } }, p, o);
  return quarantine(out);
}

/**
 * Sentry: which issue, in which project, its level and state, and its page. The same few fields for every resource, also for
 * one that this version does not know (an alert has them in data.event, an error in data.error). The title and the culprit
 * only when the owner turned text on: they come from the error itself, so a visitor of the app can choose their words.
 */
function summarizeSentry(event: string | null, p: J, o: SummaryOptions): J {
  const first = (...paths: string[]): unknown => paths.map((path) => get(p, path)).find((v) => (typeof v === "string" && v !== "") || typeof v === "number");
  const [resource, action] = (event ?? "").split(".");
  const out = compact({
    resource: resource || undefined,
    action: action || undefined,
    issue: first("data.issue.shortId", "data.event.issue_id", "data.error.issue_id", "data.issue_id"),
    project: first("data.issue.project.slug", "data.project_slug"),
    level: first("data.issue.level", "data.event.level", "data.error.level"),
    status: first("data.issue.status"),
    substatus: first("data.issue.substatus"),
    url: first("data.issue.web_url", "data.event.web_url", "data.error.web_url", "data.web_url"),
  });
  const texts = {
    title: { value: first("data.issue.title", "data.event.title", "data.error.title", "data.description_title"), assoc: "WRITE" },
    culprit: { value: first("data.issue.culprit", "data.event.culprit", "data.error.culprit"), assoc: "WRITE" },
  };
  addText(out, texts, p, o);
  return quarantine(out);
}

/** Keep the allowed fields for GitHub, Stripe and Sentry; otherwise the first `maxBytes` of the body, marked untrusted. */
export function summarizePayload(
  event: string | null,
  parsed: unknown,
  body: Uint8Array,
  maxBytes: number,
  o: SummaryOptions = { allowText: false, extraFields: [] },
): { summary: string; truncated: boolean } {
  let obj: J | null = null;
  if (o.kind === "sentry") {
    // (Never the raw body, also when it cannot be read: an error's text comes from anybody who uses the app.)
    obj = summarizeSentry(event, parsed && typeof parsed === "object" ? (parsed as J) : {}, o);
    if (!parsed || typeof parsed !== "object") obj.note = "the payload could not be read, so nothing from it is shown";
  } else if (event?.startsWith("github:") && parsed && typeof parsed === "object") obj = summarizeGithub(event.slice(7), parsed as J, o);
  else if (event?.startsWith("stripe:") && parsed && typeof parsed === "object") obj = summarizeStripe(parsed as J, o);
  else if (event?.startsWith("github:")) {
    // A GitHub event whose payload cannot be read: never the raw body (anyone who can open an issue writes in it).
    obj = quarantine({ event: event.slice(7) });
    obj.note = "the payload could not be read, so nothing from it is shown";
  }
  if (obj) {
    const s = JSON.stringify(obj, null, 1);
    if (utf8(s).length <= maxBytes) return { summary: s, truncated: false };
    return { summary: cutBytes(s, maxBytes), truncated: true };
  }
  const text = new TextDecoder("utf-8").decode(body.subarray(0, maxBytes));
  return { summary: `untrusted_text (raw payload from the sender):\n${text}`, truncated: body.length > maxBytes };
}

function cutBytes(s: string, maxBytes: number): string {
  const b = utf8(s);
  return new TextDecoder("utf-8").decode(b.subarray(0, maxBytes));
}

export function tryParseJson(body: Uint8Array): unknown {
  if (body.length === 0 || body.length > 1024 * 1024) return null;
  try {
    return JSON.parse(fromUtf8(body));
  } catch {
    return null;
  }
}

/**
 * The parsed payload of a hook body. GitHub can send its webhooks as a form (content type
 * application/x-www-form-urlencoded): then the JSON is in the `payload` field, and it goes
 * through the same field filter as a JSON body.
 */
export function parseHookBody(headers: HookHeaders, body: Uint8Array): unknown {
  const type = (headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded" || !headers["x-github-event"]) return tryParseJson(body);
  if (body.length === 0 || body.length > 1024 * 1024) return null;
  try {
    const payload = new URLSearchParams(fromUtf8(body)).get("payload");
    return payload === null ? null : (JSON.parse(payload) as unknown);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- an event with one file

/** The webhooks whose sender can prove a file: the signature covers the body, or GitHub's token names the file's hash. */
export const FILE_SIGNING: readonly SigningKind[] = ["hmac-sha256", "github-actions"];

export interface HookFile {
  name: string;
  bytes: Uint8Array;
  /** The other fields of a form: short texts. */
  fields: Record<string, string>;
}

/** The one file of a request, or why not. Run only after the signature was checked (github-actions: the token needs the file's hash). */
export async function readHookFile(name: string | null, type: string, body: Uint8Array, maxBytes: number): Promise<HookFile | string> {
  const fields: Record<string, string> = {};
  let bytes = body;
  if (name === null) {
    let form: FormData;
    try {
      form = await new Response(body as Uint8Array<ArrayBuffer>, { headers: { "content-type": type } }).formData();
    } catch {
      return "the form cannot be read";
    }
    const files: File[] = [];
    let n = 0;
    for (const [k, v] of form as unknown as Iterable<[string, string | File]>) {
      if (typeof v !== "string") files.push(v);
      else if (++n <= 20 && /^[A-Za-z0-9_.-]{1,40}$/.test(k) && !["file", "size", "untrusted_text", "__proto__"].includes(k)) fields[k] = v.slice(0, 2000);
    }
    if (files.length !== 1) return "send exactly one file in the form";
    [name, bytes] = [files[0]!.name, new Uint8Array(await files[0]!.arrayBuffer())];
  }
  const good = outsideFileName(name);
  if (!good) return "this kind of file is not taken: send a PNG, JPEG, WebP or GIF picture, a PDF, or a text or code file";
  if (!bytes.length) return "the file is empty";
  if (bytes.length > maxBytes) return `a file can be at most ${Math.round(maxBytes / 1_000_000)} MB`;
  return { name: good, bytes, fields };
}

