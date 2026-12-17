// Public webhook helpers: signature checks, delivery ids, payload summaries.
// Pure functions, unit tested.
import { fromUtf8, fromHex, fromB64, outsideFileName, toHex, utf8 } from "@peerlink/protocol";
import { hmacSha256, sha256Hex, timingSafeEqual } from "./util.ts";

export const SIGNING_KINDS = ["github", "stripe", "hmac-sha256", "gitlab", "slack", "linear", "github-actions"] as const;
export type SigningKind = (typeof SIGNING_KINDS)[number];

export interface SigningConfig {
  kind: SigningKind;
  secret: string | null;
  /** Header name for hmac-sha256. */
  header: string | null;
  /** Optional signed timestamp header for hmac-sha256 (signature over "<ts>.<body>"). */
  tsHeader?: string | null;
}

/** Replay window for timestamps (Stripe and generic HMAC): 5 minutes. */
export const STRIPE_TOLERANCE_S = 300;
export const TIMESTAMP_TOLERANCE_S = 300;

/** Headers we read. No other header is ever forwarded. */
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
 * Runs before anything else touches the request.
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
    // 5 minutes, and inside those minutes the relay refuses a repeat (see hmacDeliveryId).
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
    return timingSafeEqual(fromHex(h), await hmacSha256(cfg.secret, body)) ? null : "bad signature";
  }
  if (cfg.kind === "gitlab") {
    // GitLab signs nothing: it sends the secret itself in a header.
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

export function eventType(headers: HookHeaders, parsed: unknown): string | null {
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

/** One key to refuse a repeat, and how long to keep it. */
export interface DedupeKey {
  k: string;
  ttlMs: number;
}

const DAY_MS = 24 * 3600 * 1000;

/**
 * Keys that identify one delivery, all checked (a repeat of any one is a duplicate):
 *  - GitHub: X-GitHub-Delivery, and the SHA-256 of the body (GitHub signs only the body, so a
 *    captured request with a new delivery id is still caught), 30 days;
 *  - Stripe: the event id (the signature also covers a 5-minute timestamp), 30 days;
 *  - hmac-sha256: the SHA-256 of the signed "<timestamp>.<body>", 15 minutes (the timestamp
 *    window is 5 minutes, so a repeat can never pass);
 *  - linear: the SHA-256 of the body (Linear signs only the body), 30 days;
 *  - slack, gitlab: the SHA-256 of the body, 24 hours.
 */
export async function dedupeKeys(kind: SigningKind, headers: HookHeaders, parsed: unknown, body: Uint8Array, tsHeader: string | null): Promise<DedupeKey[]> {
  if (kind === "hmac-sha256") {
    const ts = (headers[hmacTimestampHeader(tsHeader)] ?? "").trim();
    return [{ k: `hmac:${await sha256Hex(withPrefix(`${ts}.`, body))}`, ttlMs: 15 * 60_000 }];
  }
  // (Only for this kind: the header is not signed, so on another webhook anybody could make a repeat look new with it.)
  const gh = kind === "github" ? headers["x-github-delivery"] : undefined;
  if (kind === "github") {
    const keys = [{ k: `ghbody:${await sha256Hex(body)}`, ttlMs: 30 * DAY_MS }];
    if (gh) keys.unshift({ k: `gh:${gh.slice(0, 100)}`, ttlMs: 30 * DAY_MS });
    return keys;
  }
  if (parsed && typeof parsed === "object" && (parsed as { object?: unknown }).object === "event") {
    const id = (parsed as { id?: unknown }).id;
    if (typeof id === "string") return [{ k: `stripe:${id.slice(0, 100)}`, ttlMs: 30 * DAY_MS }];
  }
  return [{ k: `sha256:${await sha256Hex(body)}`, ttlMs: kind === "linear" ? 30 * DAY_MS : DAY_MS }];
}

/** The delivery id shown to the owner (GitHub delivery or Stripe event id), or null. */
export function visibleDeliveryId(keys: DedupeKey[]): string | null {
  const k = keys.find((x) => x.k.startsWith("gh:") || x.k.startsWith("stripe:"));
  return k ? k.k : null;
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

/** Who may put free text into Claude's context: people with write access to the repository. */
const TRUSTED_ASSOCIATION = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export const OUTSIDE_TEXT = "[text from an outside contributor removed]";

export interface SummaryOptions {
  /** Include free text (titles, bodies, comments, commit messages) when the author has write access. */
  allowText: boolean;
  /** Extra dotted paths the hook owner wants. Always marked untrusted. */
  extraFields: string[];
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

/** Keep the allowed fields for GitHub and Stripe; otherwise the first `maxBytes` of the body, marked untrusted. */
export function summarizePayload(
  event: string | null,
  parsed: unknown,
  body: Uint8Array,
  maxBytes: number,
  o: SummaryOptions = { allowText: false, extraFields: [] },
): { summary: string; truncated: boolean } {
  let obj: J | null = null;
  if (event?.startsWith("github:") && parsed && typeof parsed === "object") obj = summarizeGithub(event.slice(7), parsed as J, o);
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

/** All request headers, lower-cased and size-limited. Used only for the checks; none is stored or forwarded. */
export function hookHeaders(req: Request): HookHeaders {
  const out: HookHeaders = {};
  let n = 0;
  for (const [k, v] of req.headers) {
    if (++n > 100) break;
    // (A GitHub Actions token has about 2000 characters.)
    out[k.toLowerCase()] = v.slice(0, k.toLowerCase() === "authorization" ? 8000 : 2000);
  }
  return out;
}

// ---------------------------------------------------------------- an event with one file

/** The webhooks whose sender can prove a file: the signature covers the body, or GitHub's token names the file's hash. */
export const FILE_SIGNING: readonly SigningKind[] = ["hmac-sha256", "github-actions"];

/**
 * Does this request bring a file? A form (multipart/form-data), or a raw body with a name ("?file=report.md" or the header
 * X-File-Name). Everything else is an event as before.
 */
export function fileRequest(req: { headers: Headers }, url: URL): { name: string | null } | null {
  if ((req.headers.get("content-type") ?? "").trim().toLowerCase().startsWith("multipart/form-data")) return { name: null };
  const name = url.searchParams.get("file") ?? req.headers.get("x-file-name");
  return name === null ? null : { name: name.slice(0, 500) };
}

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

export { toHex };
