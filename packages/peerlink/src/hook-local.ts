// What this computer knows of each webhook of its person: ~/.peerlink/hooks.json. The signing secret of the service, the
// webhook's address, the instruction and the rules for its events are here and nowhere else: the server holds the name, a
// hash of the address, the session and the kind of the service (docs/WHAT-THE-SERVER-SEES.md).
import { homeFile, readJson, updateJson } from "./fsutil.ts";
import type { ActionsRule } from "./hook-oidc.ts";

export type Provider = "github" | "github-actions" | "stripe" | "gitlab" | "slack" | "linear" | "sentry" | "hmac-sha256";

export interface LocalHook {
  /** The service signs its events with it (GitHub Actions: null, GitHub's own token is the proof). */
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
}

/** The addresses that reach this webhook now. */
export const urlsOf = (h: LocalHook, now = Date.now()): string[] => [...(h.url ? [h.url] : []), ...(h.prev_url && (h.prev_until ?? 0) > now ? [h.prev_url] : [])];
