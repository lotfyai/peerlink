// What this computer knows of each webhook of its person: ~/.peerlink/hooks.json. The signing secret of the service, the
// webhook's address, the instruction and the rules for its events are here and nowhere else: the server holds the name, a
// hash of the address, the session and the kind of the service (docs/WHAT-THE-SERVER-SEES.md).
import { promises as fs } from "node:fs";
import path from "node:path";
import { homeFile, readJson, updateJson } from "./fsutil.ts";
import type { ActionsRule } from "./hook-oidc.ts";

export type Provider = "github" | "github-actions" | "stripe" | "gitlab" | "slack" | "linear" | "sentry" | "hmac-sha256";

export interface LocalHook {
  /**
   * The service signs its events with it. null: GitHub Actions (GitHub's own token is the proof), or a service that makes
   * the secret itself and only after it has the webhook's URL: then the webhook waits for it (needsSecret), and takes no event.
   */
  signing_secret: string | null;
  provider: Provider;
  /**
   * instruction: the owner's instruction. allowed_commands: exact shell commands that run without a
   * question in a turn that handles this hook's events. A webhook body must never choose either.
   */
  instruction?: string;
  allowed_commands?: string[];
  github_repo?: string;
  github_hook_id?: number;
  /** GitHub: events of a run that passed do not wake the session. */
  only_failures?: boolean;
  /** The session (endpoint id) it wakes: an event in another session is dropped. */
  session?: string;
  /** The webhook's address. The server told it one time and did not keep it. */
  url?: string;
  /** The address before the last "rotate": it works until this time. */
  prev_url?: string;
  prev_until?: number;
  /** hmac-sha256: the names of the two headers (default X-Signature, X-Timestamp). */
  header?: string;
  ts_header?: string;
  /** GitHub: free text of people with write access may pass. Sentry: the title and the culprit of an issue. And extra fields that the owner wants (always marked untrusted). */
  allow_text?: boolean;
  extra_fields?: string[];
  /** GitHub Actions: which runs may send. */
  actions?: ActionsRule;
  /**
   * The answer of "make a webhook" was lost on the way (HOOK-045): the server may have made it, and nobody has its address.
   * The entry and its secret stay until the server's answer is known; the next try turns that one off and makes it again.
   */
  lost?: true;
}

/** The webhook has its URL, and the person did not give the secret of the service yet. */
export const needsSecret = (h: Pick<LocalHook, "signing_secret" | "provider">): boolean => !h.signing_secret && h.provider !== "github-actions";

export interface LocalHooks {
  v: 1;
  hooks: Record<string, LocalHook>;
}

export const loadLocalHooks = async (): Promise<LocalHooks> => (await readJson<LocalHooks>(homeFile("hooks.json"))) ?? { v: 1 as const, hooks: {} };

/** The entry of one webhook, or undefined when this computer has none with that name. */
export async function localHook(name: string): Promise<LocalHook | undefined> {
  const all = (await loadLocalHooks()).hooks;
  return all && Object.hasOwn(all, name) ? all[name] : undefined;
}

export async function setLocalHook(name: string, entry: LocalHook | undefined): Promise<void> {
  await updateJson<LocalHooks>("hooks", () => ({ v: 1, hooks: {} }), (h) => {
    if (entry) h.hooks[name] = entry;
    else delete h.hooks[name];
  });
  await markSecretOpen();
}

/** How long a prompt that is only a secret is taken for the webhook that waits (each change of a webhook starts it again). */
const SECRET_OPEN_MS = 24 * 3600_000;
/**
 * run/secret-open: which webhooks wait for the secret of their service (the names and the services, never a secret), so
 * that the prompt hooks take a secret that a person pastes alone, and no model reads it (plugin/hooks/root.mjs secretLine).
 */
async function markSecretOpen(): Promise<void> {
  const file = path.join(homeFile("run"), "secret-open");
  try {
    const waits = Object.entries((await loadLocalHooks()).hooks).filter(([, h]) => needsSecret(h) && !h.lost && h.url).map(([name, h]) => ({ service: h.provider, name }));
    if (!waits.length) return void (await fs.rm(file, { force: true }));
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, JSON.stringify({ until: Date.now() + SECRET_OPEN_MS, waits }), { mode: 0o600 });
  } catch {
    /* the whole line works: peerlink webhook start sentry <the secret> */
  }
}

/** The addresses that reach this webhook now. */
export const urlsOf = (h: LocalHook, now = Date.now()): string[] => [...(h.url ? [h.url] : []), ...(h.prev_url && (h.prev_until ?? 0) > now ? [h.prev_url] : [])];
