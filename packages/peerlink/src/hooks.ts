// Public event URLs ("hooks") from the helper side.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fromB64, fromUtf8, originOf, toHex } from "@peerlink/protocol";
import { randomBuf, sealOpen } from "@peerlink/protocol/sodium";
import { homeFile, readJson, updateJson } from "./fsutil.ts";
import { projectDir } from "./session-name.ts";
import { UserError, type PeerApp } from "./app.ts";
import { looser, readApproval, updateApproval } from "../../../plugin/hooks/approval.mjs";

const run = promisify(execFile);

export type Provider = "github" | "stripe" | "hmac-sha256" | "none";

interface LocalHooks {
  v: 1;
  /**
   * instruction: the owner's instruction. allowed_commands: exact shell commands that run without a
   * question in a turn that handles this hook's events. Both never leave this machine: the relay
   * could forge a sealed instruction, and a webhook body must never choose a command.
   */
  hooks: Record<string, { signing_secret: string | null; provider: Provider; instruction?: string; allowed_commands?: string[]; github_repo?: string; github_hook_id?: number }>;
}

const loadLocal = async () => (await readJson<LocalHooks>(homeFile("hooks.json"))) ?? { v: 1 as const, hooks: {} };

export const DEFAULT_GITHUB_INSTRUCTION = "If a check or workflow fails on my branch, find the cause and fix it, then tell me.";
export const DEFAULT_GITHUB_EVENTS = ["workflow_run", "check_run"];

function setupSteps(provider: Provider, url: string, secret: string | null): string[] {
  switch (provider) {
    case "github":
      return [
        "In the GitHub repository open Settings > Webhooks > Add webhook.",
        `Payload URL: ${url} ; Content type: application/json ; Secret: ${secret}`,
        'Choose "Let me select individual events": Workflow runs and Check runs. Save.',
      ];
    case "stripe":
      return ["In Stripe open Developers > Webhooks > Add endpoint.", `Endpoint URL: ${url}`, `Set the endpoint's signing secret to: ${secret} (or paste Stripe's whsec_ secret into create_hook).`];
    case "hmac-sha256":
      return [
        `POST JSON to ${url}`,
        `Header X-Timestamp: the current Unix time in seconds. Header X-Signature: hex HMAC-SHA256 of "<timestamp>.<raw body>" with the secret ${secret}`,
        "The peerlink server refuses a timestamp more than 5 minutes from its clock, and the same timestamp and body a second time.",
        "Keep this URL and the secret private: anyone who has both can send events.",
        `Test it now in a terminal:\n${hmacTestCommand(url, secret!)}`,
      ];
    default:
      return [`POST to ${url}`, "Anyone who knows this URL can send events: keep it private.", "Use a signed provider when the sender supports it."];
  }
}

/**
 * Shell lines that send a correctly signed test event to an hmac-sha256 hook. Short lines (no line
 * longer than the URL line), so a copy from a narrow terminal does not break a command in two.
 */
export function hmacTestCommand(url: string, secret: string): string {
  return [
    `SECRET='${secret}'`,
    `URL='${url}'`,
    `BODY='{"event":"test"}'; TS=$(date +%s)`,
    `SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | sed 's/^.*= //')`,
    `curl -sS -X POST "$URL" -H 'content-type: application/json' -H "X-Timestamp: $TS" \\`,
    `  -H "X-Signature: $SIG" --data "$BODY"`,
  ].join("\n");
}

/**
 * Exact shell commands the owner allows in this hook's turns. Each one is a whole command, written
 * by the owner when the hook is created: no wildcards, variables or line breaks.
 */
export function checkAllowedCommands(list: unknown): string[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.length > 20) throw new UserError("allowed_commands: at most 20 exact commands.");
  const out: string[] = [];
  for (const raw of list) {
    const c = typeof raw === "string" ? raw.trim() : "";
    if (!c || c.length > 200) throw new UserError("allowed_commands: each command must have 1 to 200 characters.");
    if (/[\r\n\0*?[\]{}$`]/.test(c)) throw new UserError(`allowed_commands: "${c.slice(0, 60)}" has a wildcard, a variable or a line break. Write each command exactly as it runs, for example: npm test`);
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

/** gh installed, logged in, and this folder is a GitHub repository? */
export async function githubRepo(dir = projectDir()): Promise<string | null> {
  try {
    const { stdout } = await run("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], { cwd: dir, timeout: 8000 });
    const repo = stdout.trim();
    return /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : null;
  } catch {
    return null;
  }
}

/** Remove a webhook's own approval level and CI permission (`looserOnly`: keep a level that is stricter than the general one). */
function forgetHookLevel(name: string, looserOnly = false): void {
  const cur = readApproval();
  const level = cur.hooks[name];
  const drop = level !== undefined && (!looserOnly || looser(level, cur.level));
  if (!drop && cur.ci.hooks[name] === undefined) return;
  updateApproval((a) => {
    if (drop) delete a.hooks[name];
    delete a.ci.hooks[name];
  });
}

export async function createHook(
  app: PeerApp,
  a: { name: string; instruction?: string; provider?: Provider; signing_secret?: string; session?: string; allow_text?: boolean; header?: string; timestamp_header?: string; extra_fields?: string[]; github_setup?: boolean; events?: string[]; allowed_commands?: string[] },
): Promise<Record<string, unknown>> {
  app.assertUserTurn("making a webhook");
  const conn = app.conn;
  if (!conn || !app.identity.relay) throw new UserError("peerlink is not set up yet. Run `npx -y peerlink-cli setup`.");
  const provider: Provider = a.provider ?? "github";
  const name = a.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+/, "").slice(0, 40) || "events";
  // Signed providers always get a secret: the URL is only a routing id.
  const secret = provider === "none" ? null : (a.signing_secret ?? toHex(randomBuf(32)));
  const instruction = (a.instruction?.trim() || (provider === "github" ? DEFAULT_GITHUB_INSTRUCTION : "Tell me in one sentence what happened.")).slice(0, 2000);
  const allowed = checkAllowedCommands(a.allowed_commands);
  // A new name here: a permission given earlier to a webhook of that name is not for this one (a stricter level stays).
  if (!(await loadLocal()).hooks[name]) forgetHookLevel(name, true);
  // Saved before the hook exists at the relay, so the first event already finds it.
  await updateJson<LocalHooks>("hooks", () => ({ v: 1, hooks: {} }), (h) => {
    h.hooks[name] = { signing_secret: secret, provider, instruction, allowed_commands: allowed };
  });
  const r = (await conn.request("create_hook", {
    name,
    session: a.session ?? app.session,
    signing: provider,
    signing_secret: secret,
    header: a.header ?? (provider === "hmac-sha256" ? "X-Signature" : undefined),
    timestamp_header: a.timestamp_header,
    allow_text: a.allow_text ?? false,
    extra_fields: a.extra_fields,
  })) as { url_path: string; session: string; warning?: string };
  const url = `${originOf(app.identity.relay)}${r.url_path}`;
  const out: Record<string, unknown> = {
    name,
    url,
    session: r.session,
    instruction,
    allowed_commands: allowed.length
      ? allowed
      : "none: when an event of this webhook wakes the session, the agent cannot run shell commands (in every permission mode, also auto). The user can allow exact commands for this webhook.",
    ...(r.warning ? { warning: r.warning } : {}),
  };
  if (provider === "github" && a.github_setup) {
    const repo = await githubRepo();
    if (repo) {
      const id = await createGithubWebhook(repo, url, secret!, a.events ?? DEFAULT_GITHUB_EVENTS);
      await updateJson<LocalHooks>("hooks", () => ({ v: 1, hooks: {} }), (h) => {
        h.hooks[name] = { ...h.hooks[name]!, github_repo: repo, github_hook_id: id };
      });
      return { ...out, github: `Webhook created in ${repo} for ${(a.events ?? DEFAULT_GITHUB_EVENTS).join(", ")}.` };
    }
  }
  return { ...out, signing_secret: secret, setup: setupSteps(provider, url, secret) };
}

export async function createGithubWebhook(repo: string, url: string, secret: string, events: string[]): Promise<number> {
  const args = ["api", `repos/${repo}/hooks`, "--method", "POST", "-f", "name=web", "-f", `config[url]=${url}`, "-f", "config[content_type]=json", "-f", `config[secret]=${secret}`, "-F", "active=true"];
  for (const e of events) args.push("-f", `events[]=${e}`);
  const { stdout } = await run("gh", args, { cwd: projectDir(), timeout: 20000 });
  return Number((JSON.parse(stdout) as { id: number }).id);
}

export async function listHooks(app: PeerApp): Promise<Array<Record<string, unknown>>> {
  if (!app.conn) throw new UserError("peerlink is not set up yet.");
  const r = (await app.conn.request("list_hooks")) as { hooks: Array<Record<string, unknown>> };
  const local = await loadLocal();
  const approval = readApproval();
  return r.hooks.map((h) => {
    const sec = sealOpen(fromB64(String(h.secret_sealed)), app.identity.boxPk, app.identity.boxSk);
    const { secret_sealed: _s, ...rest } = h;
    const mine = local.hooks[String(h.name)];
    const name = String(h.name);
    return {
      ...rest,
      approval: {
        level: approval.hooks[name] ?? `general (${approval.level})`,
        ci_edits_in_auto: approval.ci.hooks[name] ? "allowed (override)" : "blocked",
      },
      url: sec ? `${originOf(app.identity.relay!)}/h/${fromUtf8(sec)}` : "(cannot open)",
      instruction: mine?.instruction ?? "(not on this device)",
      allowed_commands: mine?.allowed_commands ?? [],
      ...(mine?.github_repo ? { github_repo: mine.github_repo } : {}),
    };
  });
}

export async function revokeHook(app: PeerApp, name: string): Promise<Record<string, unknown>> {
  app.assertUserTurn("turning a webhook off");
  if (!app.conn) throw new UserError("peerlink is not set up yet.");
  await app.conn.request("revoke_hook", { name });
  const local = await loadLocal();
  const gh = local.hooks[name];
  let github: string | undefined;
  if (gh?.github_repo && gh.github_hook_id) {
    try {
      await run("gh", ["api", `repos/${gh.github_repo}/hooks/${gh.github_hook_id}`, "--method", "DELETE"], { timeout: 20000 });
      github = `Webhook removed from ${gh.github_repo}.`;
    } catch {
      github = `Remove the webhook in ${gh.github_repo} by hand (Settings > Webhooks).`;
    }
  }
  await updateJson<LocalHooks>("hooks", () => ({ v: 1, hooks: {} }), (h) => {
    delete h.hooks[name];
  });
  // A later webhook with the same name must not get this one's level or CI permission.
  forgetHookLevel(name);
  return { revoked: name, ...(github ? { github } : {}) };
}

export async function rotateHook(app: PeerApp, name: string): Promise<Record<string, unknown>> {
  app.assertUserTurn("making a new webhook URL");
  if (!app.conn) throw new UserError("peerlink is not set up yet.");
  const r = (await app.conn.request("rotate_hook", { name })) as { url_path: string; old_url_valid_until: number };
  const url = `${originOf(app.identity.relay!)}${r.url_path}`;
  const local = (await loadLocal()).hooks[name];
  let github: string | undefined;
  if (local?.github_repo && local.github_hook_id) {
    try {
      await run("gh", ["api", `repos/${local.github_repo}/hooks/${local.github_hook_id}/config`, "--method", "PATCH", "-f", `url=${url}`], { timeout: 20000 });
      github = `GitHub webhook in ${local.github_repo} now uses the new URL.`;
    } catch {
      github = `Update the webhook URL in ${local.github_repo} by hand.`;
    }
  }
  return { name, url, old_url_works_until: new Date(r.old_url_valid_until).toISOString(), ...(github ? { github } : {}) };
}
