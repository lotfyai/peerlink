// Webhooks of the kind "github-actions": a workflow proves who it is with the identity token that GitHub signs for each
// run (OpenID Connect). No secret is stored at GitHub or at the peerlink server. One token opens one webhook, for one
// repository, for one event: the token names the hash of what was sent, so nobody can put another text or file beside it.
// The check runs on the person's computer (hook-events.ts); the token travels inside the sealed event (hook-sealed.ts).
// https://docs.github.com/en/actions/reference/security/oidc
import { fromB64url, fromUtf8, utf8 } from "@peerlink/protocol";

const ISSUER = "https://token.actions.githubusercontent.com";
/** Clocks differ a little. */
const SKEW_S = 60;
/** GitHub's tokens live for minutes: an older one is not accepted, whatever it says about its end. */
const MAX_AGE_S = 15 * 60;
const KEYS_MS = 60 * 60_000;
/** A key that we do not know: ask GitHub again, but not more often than this. */
const REFRESH_MS = 5 * 60_000;

/** What the owner chose (in hooks.json on the owner's computer). */
export interface ActionsRule {
  /** "owner/name", lower case. */
  repo: string;
  /** GitHub's number of the repository, saved at the first event: a new repository with the old name has another one. */
  repo_id?: string;
  branch?: string;
  /** The workflow's file name ("ci.yml"). */
  workflow?: string;
}

export interface ActionsClaims {
  jti: string;
  repository: string;
  repository_id: string;
  ref: string;
  workflow: string;
  workflow_ref: string;
  event_name: string;
  actor: string;
  run_id: string;
}

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/** The rule from what the helper sent, or null when it is not valid. */
export function actionsRule(a: { repository?: unknown; repository_id?: unknown; branch?: unknown; workflow?: unknown }): ActionsRule | null {
  if (typeof a.repository !== "string" || !REPO.test(a.repository)) return null;
  const opt = (v: unknown, re: RegExp): string | undefined | null => (v === undefined || v === null || v === "" ? undefined : typeof v === "string" && re.test(v) ? v : null);
  const [id, branch, workflow] = [opt(a.repository_id, /^\d{1,20}$/), opt(a.branch, /^[^\s~^:?*[\\\x00-\x1f]{1,200}$/), opt(a.workflow, /^[A-Za-z0-9_. -]{1,100}\.ya?ml$/)];
  if (id === null || branch === null || workflow === null) return null;
  return { repo: a.repository.toLowerCase(), ...(id ? { repo_id: id } : {}), ...(branch ? { branch } : {}), ...(workflow ? { workflow } : {}) };
}

type Jwk = JsonWebKey & { kid?: string };
/** GitHub's public keys. (An object, so a test can give its own.) */
export const github = {
  load: async (): Promise<Jwk[]> => {
    const r = await fetch(`${ISSUER}/.well-known/jwks`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`GitHub's keys: ${r.status}`);
    return ((await r.json()) as { keys?: Jwk[] }).keys ?? [];
  },
};

let keys = new Map<string, CryptoKey>();
let loadedAt = 0;
let triedAt = 0;
/** For tests. */
export function forgetKeys(): void {
  [keys, loadedAt, triedAt] = [new Map(), 0, 0];
}

async function keyFor(kid: string, now: number): Promise<CryptoKey | null> {
  if ((!keys.has(kid) || now - loadedAt > KEYS_MS) && now - triedAt > (loadedAt ? REFRESH_MS : 5000)) {
    triedAt = now;
    const next = new Map<string, CryptoKey>();
    for (const k of await github.load()) {
      if (k.kty !== "RSA" || typeof k.kid !== "string" || (k.alg !== undefined && k.alg !== "RS256")) continue;
      next.set(k.kid, await crypto.subtle.importKey("jwk", { kty: "RSA", n: k.n!, e: k.e!, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
    }
    if (next.size) [keys, loadedAt] = [next, now];
  }
  return keys.get(kid) ?? null;
}

const part = (s: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(fromUtf8(fromB64url(s))) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/**
 * The claims of a good token, or why it is refused (one short reason for the sender's log). `urls`: this webhook's address
 * (and its old one, in the 24 hours after a new address was made); `sentHash`: the hash of what came with the token (the
 * token names it in its audience: "<URL>?sha256=<hex>"). The cheap checks come first, the signature last, and nothing is
 * used before it. GitHub's keys are asked for at most one time in 5 minutes, also when many false tokens come.
 */
export async function checkActionsToken(jwt: string | undefined, rule: ActionsRule, urls: readonly string[], nowMs: number, sentHash: string): Promise<ActionsClaims | string> {
  const token = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec((jwt ?? "").trim());
  if (!token) return "missing GitHub Actions token";
  const [head, c] = [part(token[1]!), part(token[2]!)];
  if (!head || !c) return "malformed token";
  // Only this one algorithm, whatever the token asks for ("none", or a key of another type).
  if (head.alg !== "RS256" || typeof head.kid !== "string") return "bad signature";
  if (c.iss !== ISSUER) return "the token is not from GitHub Actions";
  const now = nowMs / 1000;
  if (typeof c.exp !== "number" || typeof c.iat !== "number" || c.exp < now - SKEW_S || c.iat > now + SKEW_S || now - c.iat > MAX_AGE_S || (typeof c.nbf === "number" && c.nbf > now + SKEW_S)) return "timestamp outside tolerance";
  const [url = "", named = ""] = typeof c.aud === "string" ? c.aud.split("?sha256=") : [];
  if (!url || !urls.includes(url)) return "the token is for another webhook: its audience must be this URL";
  if (named !== sentHash) return "the token is not for this event: its audience must name the hash of what was sent";
  const s = (k: string): string => (typeof c[k] === "string" ? (c[k] as string) : "");
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(s("jti")) || !REPO.test(s("repository")) || !/^\d{1,20}$/.test(s("repository_id"))) return "malformed token";
  const key = await keyFor(head.kid, nowMs).catch(() => null);
  if (!key) return loadedAt ? "bad signature" : "GitHub's keys cannot be read now, try again";
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromB64url(token[3]!) as Uint8Array<ArrayBuffer>, utf8(`${token[1]}.${token[2]}`) as Uint8Array<ArrayBuffer>))) return "bad signature";
  // From here on the claims are GitHub's word. The number counts when it is known (a repository can be renamed).
  if (rule.repo_id ? rule.repo_id !== s("repository_id") : rule.repo !== s("repository").toLowerCase()) return `this webhook is for another repository than ${s("repository")}`;
  if (rule.branch && s("ref") !== `refs/heads/${rule.branch}`) return "this webhook is for another branch";
  if (rule.workflow && !s("workflow_ref").toLowerCase().startsWith(`${s("repository").toLowerCase()}/.github/workflows/${rule.workflow.toLowerCase()}@`)) return "this webhook is for another workflow";
  return { jti: s("jti"), repository: s("repository"), repository_id: s("repository_id"), ref: s("ref"), workflow: s("workflow"), workflow_ref: s("workflow_ref"), event_name: s("event_name"), actor: s("actor"), run_id: s("run_id") };
}

/** What the session sees: GitHub's own facts, then the two fields that the workflow may send ("status" and "text"). */
export function actionsFields(c: ActionsClaims, parsed: unknown): Record<string, unknown> {
  const b = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  const text = typeof b.text === "string" && b.text.trim() ? { untrusted_text: { text: b.text.length > 2000 ? `${b.text.slice(0, 2000)}…` : b.text } } : {};
  return {
    repository: c.repository,
    workflow: c.workflow,
    ...(typeof b.status === "string" ? { status: b.status } : {}),
    branch: c.ref.replace(/^refs\/(?:heads|tags)\//, ""),
    event: c.event_name,
    actor: c.actor,
    ...(/^\d{1,20}$/.test(c.run_id) ? { run_url: `https://github.com/${c.repository}/actions/runs/${c.run_id}` } : {}),
    ...text,
  };
}
