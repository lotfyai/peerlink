// Public event URLs ("hooks") from the helper side: making, listing and ending them. The signing secret of a service, the
// address and every rule of a webhook stay on this computer (hook-local.ts); the server gets the name, the session and the
// kind of the service, and passes events on without a check (hook-events.ts checks them here).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { originOf, toHex } from "@peerlink/protocol";
import { randomBuf } from "@peerlink/protocol/sodium";
import { allEndpoints, earlierHere, folderGone } from "./endpoints.ts";
import { normalizeName } from "./names.ts";
import { projectDir } from "./session-name.ts";
import { and, answer, facts, failed, step } from "./say.ts";
import { UserError, type PeerApp } from "./app.ts";
import { RelayCallError } from "./relay-client.ts";
import { SETUP_LINE, packageOf } from "./version.ts";

const run = promisify(execFile);

export type { Provider } from "./hook-local.ts";
import { needsSecret, loadLocalHooks as loadLocal, setLocalHook as setLocal, type LocalHook, type Provider } from "./hook-local.ts";
import { actionsRule } from "./hook-oidc.ts";
import { isGitlabSigningToken } from "./hook-check.ts";
import { VERSION } from "./setup.ts";

export const DEFAULT_GITHUB_INSTRUCTION = "Tell me which workflow failed and on which branch, and ask me if you should find the cause.";
export const DEFAULT_GITHUB_EVENTS = ["workflow_run"];

/** What to fill in at the service: one line for each field. */
const rows = (all: ReadonlyArray<readonly [string, string | null]>): string => facts(all).map((l) => l.slice(2)).join("\n");

function setupSteps(provider: Provider, url: string, secret: string | null, key: string): string[] {
  switch (provider) {
    case "github":
      return [
        "In the GitHub repository, open Settings > Webhooks > Add webhook:",
        rows([["Payload URL", url], ["Content type", "application/json"], ["Secret", secret], ["Events", "Let me select individual events > Workflow runs"]]),
        "Then save it.",
      ];
    case "stripe":
      return ["In Stripe, open Developers > Webhooks. Change the URL of the endpoint whose secret you gave:", rows([["URL", url]])];
    case "gitlab":
      // GitLab's signing token: GitLab made it, and the person gave it to peerlink. The older secret token: peerlink made it.
      return isGitlabSigningToken(secret)
        ? ["In the GitLab form where you made the signing token, fill in:", rows([["URL", url], ["Trigger", "for example Pipeline events"]]), "Then save it."]
        : ["In the GitLab project, open Settings > Webhooks > Add new webhook:", rows([["URL", url], ["Secret token", secret], ["Trigger", "for example Pipeline events"]]), "Then save it."];
    case "slack":
      return ["In your Slack app, open Event Subscriptions and turn it on:", rows([["Request URL", url]]), "Choose the events, then save it."];
    case "linear":
      return ["In Linear, open Settings > API > Webhooks, and change the URL of the webhook:", rows([["URL", url]]), "Then save it."];
    case "sentry":
      return ["In Sentry, open Settings > Custom Integrations > your integration, and change:", rows([["Webhook URL", url], ["Webhooks", "Issues > Created"]]), "Then save it."];
    case "github-actions":
      return [
        "Add this step at the end of a job in .github/workflows:",
        actionsYaml(url, key),
        "The step seals the event for your key on GitHub's computer, so the peerlink server cannot read it. Your computer checks GitHub's own token of each run, so the URL can be in the workflow file: a stranger who copies it cannot send events, and peerlink pauses a network that sends false ones.",
        `The step runs one fixed version of peerlink (${VERSION}), never a newer one by itself. To update it, change the number.`,
        "A pull request from a fork gets no such token from GitHub: nothing arrives for it.",
        "To send a file too, for example a test report, add to the last line: --file report.xml",
      ];
    default:
      return [
        `From a script, peerlink seals the event on that computer, so the peerlink server cannot read it:\n${sendCommand(url, key, secret!)}`,
        `To send a file too (text, code, picture or PDF, 10 MB), add: --file <path>`,
        `Or sign with curl. Then the server sees the text for a moment, and stores nothing: POST JSON to ${url}`,
        `Header X-Timestamp: the current Unix time in seconds. Header X-Signature: hex HMAC-SHA256 of "<timestamp>.<raw body>" with the secret ${secret}`,
        "This computer refuses a timestamp more than 5 minutes from its clock, and the same timestamp and body a second time.",
        "Keep this URL and the secret private: anyone who has both can send events.",
        `Test it now in a terminal:\n${hmacTestCommand(url, secret!)}`,
      ];
  }
}

/**
 * The step for a GitHub Actions workflow. It runs peerlink's own sender (`peerlink hook send`): GitHub gives the run a
 * token that says which repository it is, made for this one URL and this one event
 * (docs.github.com/actions/reference/security/oidc), and the event is sealed for `key` before it leaves the runner.
 * Values go in through env, never into the shell text, so the step is the same in bash and in PowerShell.
 *
 * With `id-token: write`, every step of the job can ask GitHub for a token for any audience (a cloud account may trust such a
 * token). So the step runs one exact version of peerlink (npm never changes a version once it is out, and peerlink-cli has no
 * dependencies that npm installs: all its code is in the package), never the newest one; and peerlink asks GitHub for one token
 * only, made for this webhook's address and the hash of this one event (hook-send.ts).
 */
export function actionsYaml(url: string, key: string): string {
  return `permissions:     # in the job; add "contents: read" to check out code
  id-token: write

steps:
  # ... your steps, then:
  - name: Tell my coding session
    if: always()
    continue-on-error: true
    env:
      PEERLINK_HOOK_URL: ${url}
      PEERLINK_HOOK_KEY: ${key}
      PEERLINK_HOOK_STATUS: \${{ job.status }}
    # One fixed version of peerlink. To update it, change the number.
    run: npx -y ${packageOf()} hook send --wait 60`;
}

/** Shell lines that send one sealed event from a script (macOS, Linux, Git Bash). The secret goes in through env, not as an argument. */
export function sendCommand(url: string, key: string, secret: string): string {
  return [`export PEERLINK_HOOK_URL='${url}'`, `export PEERLINK_HOOK_KEY='${key}'`, `export PEERLINK_HOOK_SECRET='${secret}'`, `npx -y ${packageOf()} hook send --data '{"event":"test"}'`].join("\n");
}

/** "owner/name" of a GitHub address of a remote (https, ssh, git@), or null. */
export function githubOf(address: string): string | null {
  const m = /^(?:(?:https?|git):\/\/(?:[^@/\s]+@)?(?:www\.)?github\.com\/|(?:ssh:\/\/)?git@(?:ssh\.)?github\.com(?::443)?[:/])([\w.-]{1,100}\/[\w.-]{1,100}?)(?:\.git)?\/?$/i.exec(address.trim());
  return m ? m[1]! : null;
}

/** The repository the person names: "owner/name", or its address at GitHub. null: neither. */
export function repositoryOf(words: string): string | null {
  const w = words.trim().replace(/^<|>$/g, "");
  if (/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(w) && !/^\.\.?\//.test(w)) return w.replace(/\.git$/i, "");
  return githubOf(w.replace(/^(?=github\.com\/)/i, "https://"));
}

/**
 * The GitHub repositories of this folder: each remote that points to github.com (any remote name, https or ssh; git looks
 * in the folders above too). origin first. With none: the one that the GitHub CLI sees, if any.
 */
export async function reposHere(dir = projectDir()): Promise<Array<{ repo: string; remote: string }>> {
  const found: Array<{ repo: string; remote: string }> = [];
  try {
    const { stdout } = await run("git", ["remote", "-v"], { cwd: dir, timeout: 5000 });
    for (const line of stdout.split("\n")) {
      const [remote, address] = line.trim().split(/\s+/);
      const repo = remote && address ? githubOf(address) : null;
      if (repo && !found.some((f) => f.repo.toLowerCase() === repo.toLowerCase())) found.push({ repo, remote: remote! });
    }
  } catch {
    /* no git, or not a repository */
  }
  found.sort((a, b) => Number(b.remote === "origin") - Number(a.remote === "origin"));
  if (found.length) return found;
  const gh = await githubRepo(dir);
  return gh ? [{ repo: gh, remote: "" }] : [];
}

/** The one GitHub repository of this folder ("owner/name"), or null (none, or several). */
export async function repoHere(dir = projectDir()): Promise<string | null> {
  const all = await reposHere(dir);
  return all.length === 1 ? all[0]!.repo : null;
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
    if (/[\r\n\0*?[\]{}$`]/.test(c)) throw new UserError(`allowed_commands: "${c.slice(0, 24)}" is not exact\n\n  No wildcard, variable or break: write it as it runs, for example: npm test`);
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

/** The name as the server stores it: lower case letters, digits, - and _. */
export const hookName = (words: string): string => words.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+/, "").slice(0, 40);

/** My webhooks at the server, as it lists them. */
async function serverHooks(app: PeerApp): Promise<Array<Record<string, unknown>>> {
  return ((await app.conn!.request("list_hooks")) as { hooks: Array<Record<string, unknown>> }).hooks;
}

/** Webhooks are tied to a session's id; people say its name. */
async function ownSessionId(words: string, self: string): Promise<string> {
  if (words === self) return self;
  const all = (await allEndpoints()).filter((e) => !folderGone(e));
  const hit = all.filter((e) => e.id === words || normalizeName(e.name) === normalizeName(words));
  if (hit.length === 1) return hit[0]!.id;
  const names = [...new Set(all.map((e) => e.name))];
  throw new UserError(answer(failed(`Not made: ${hit.length ? `two sessions are named "${words.slice(0, 20)}"` : `you have no session named "${words.slice(0, 20)}"`}`), { notes: [names.length ? `Yours: ${and(names)}.` : null] }));
}

/** What the agent may do by itself when an event of a webhook wakes it. */
export const COMMANDS_SENTENCE = "In a turn that an event starts, the agent cannot run shell commands by itself.";

/** A GitLab signing token that was cut while it was copied: no real event would pass its check. */
function checkSecret(provider: Provider, secret: string | undefined): void {
  if (provider === "gitlab" && secret?.startsWith("whsec_") && !isGitlabSigningToken(secret))
    throw new UserError(answer(failed("Not saved: this GitLab signing token is not complete"), { notes: ["It starts with whsec_ and has about 50 characters. Copy it again."] }));
}

/** The secret that the service made, for a webhook of this computer: only here, and the next event is checked with it. */
export async function giveSecret(app: PeerApp, words: string, secret: string): Promise<void> {
  app.assertUserTurn("saving the secret of a webhook");
  const name = hookName(words);
  const entry = (await loadLocal()).hooks[name];
  if (!entry) throw new UserError(answer(failed(`No webhook ${name.slice(0, 30)} on this computer`), { next: step("see them", "peerlink webhook list") }));
  checkSecret(entry.provider, secret);
  await setLocal(name, { ...entry, signing_secret: secret });
}

/** The answer of a request did not come back: the server may have done the work (a lost answer), or may not. */
const lostOnTheWay = (e: unknown): boolean => e instanceof RelayCallError && (e.code === "timeout" || e.code === "disconnected");

/** HOOK-045: the person reads what is not known, that nothing is lost, and the one step. */
const lostText = (name: string): UserError =>
  new UserError(answer(failed(`Not known if the webhook "${name.slice(0, 20)}" was made`), { notes: ["The peerlink server did not answer. Ask for it again in a minute."] }));

export async function createHook(
  app: PeerApp,
  a: { name: string; instruction?: string; provider?: Provider; signing_secret?: string; session?: string; allow_text?: boolean; header?: string; timestamp_header?: string; extra_fields?: string[]; github_setup?: boolean; events?: string[]; allowed_commands?: string[]; /** GitHub Actions: "owner/name" (absent: the repository of this folder), and only this branch or workflow file. */ repository?: string; branch?: string; workflow?: string; /** GitLab or GitHub on the person's own server: events may come from any network. */ own_server?: boolean },
  /** The second try after a lost answer (HOOK-045). */
  again = false,
): Promise<Record<string, unknown>> {
  app.assertUserTurn("making a webhook");
  const conn = app.conn;
  if (!conn || !app.identity.relay) throw new UserError(`peerlink is not set up yet. Run \`${SETUP_LINE}\`.`);
  const provider: Provider = a.provider ?? "github";
  const name = hookName(a.name) || "events";
  const ownServer = a.own_server === true && (provider === "gitlab" || provider === "github");
  // (GitLab.com: its signing token, GitLab 19.0 and newer, so that the peerlink server never sees a secret. A GitLab of the
  // person's own server can be older: then peerlink makes a secret token, as before.)
  checkSecret(provider, a.signing_secret);
  // Signed providers always get a secret: the URL is only a routing id.
  // (GitHub Actions: GitHub's own token is the proof, so there is no secret.)
  // Stripe, Slack, Linear, Sentry and GitLab.com make it themselves, most of them only after they have the URL: the webhook
  // is made without it, takes no event, and waits until the person gives it (giveSecret).
  const theirs = provider === "slack" || provider === "linear" || provider === "sentry" || provider === "stripe" || (provider === "gitlab" && !ownServer);
  const secret = provider === "github-actions" ? null : (a.signing_secret ?? (theirs ? null : toHex(randomBuf(32))));
  const repository = provider === "github-actions" ? (a.repository ? (repositoryOf(a.repository) ?? a.repository) : await repoHere()) : undefined;
  if (provider === "github-actions" && !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repository ?? ""))
    throw new UserError(answer(failed("Not made: which GitHub repository sends the events?"), { notes: [a.repository ? "That is not owner/name, for example acme/shop." : "This folder has no single GitHub remote."], next: step("give it", "peerlink webhook start github-actions <owner>/<name>") }));
  // Which runs may send: checked on this computer, with GitHub's own token of each run.
  const rule = provider === "github-actions" ? actionsRule({ repository, branch: a.branch, workflow: a.workflow }) : null;
  if (provider === "github-actions" && !rule) throw new UserError(answer(failed("Not made: the branch or the workflow file is not valid"), { notes: ["A workflow file name ends with .yml or .yaml."] }));
  const instruction = (a.instruction?.trim() || (provider === "github" ? DEFAULT_GITHUB_INSTRUCTION : "Tell me in one sentence what happened.")).slice(0, 2000);
  const allowed = checkAllowedCommands(a.allowed_commands);
  const session = a.session ? await ownSessionId(a.session, app.session) : app.session;
  // Its session ends with its window; a webhook stays.
  const ends = (await allEndpoints()).find((e) => e.id === session && e.window && !e.convs?.length);
  if (ends) {
    const first = (await allEndpoints()).find((e) => !e.window && e.dir === ends.dir && e.agent === ends.agent);
    throw new UserError(answer(failed("Not made: this window's session ends when it closes"), { notes: [`Make the webhook in the first window of this folder${first ? ` ("${first.name}")` : ""}.`] }));
  }
  // The default GitHub instruction is about failures only: a run that passed wakes nobody.
  const local: LocalHook = {
    signing_secret: secret,
    provider,
    instruction,
    allowed_commands: allowed,
    session,
    ...(provider === "github" && !a.instruction?.trim() ? { only_failures: true } : {}),
    // hmac-sha256 always signs a timestamp (default headers X-Signature and X-Timestamp).
    ...(provider === "hmac-sha256" ? { header: (a.header ?? "X-Signature").slice(0, 100), ts_header: (a.timestamp_header || "X-Timestamp").slice(0, 100) } : {}),
    ...(a.allow_text ? { allow_text: true } : {}),
    ...(Array.isArray(a.extra_fields) && a.extra_fields.length ? { extra_fields: a.extra_fields.filter((x) => typeof x === "string").slice(0, 20) } : {}),
    ...(rule ? { actions: rule } : {}),
  };
  // The same name again would stop the old URL at once and replace its instruction. Only a webhook that
  // the server turned off is made again under its name.
  const same = (await serverHooks(app)).find((h) => h.name === name);
  const before = (await loadLocal()).hooks[name];
  // The try before lost its answer (HOOK-045): the server made that one, and nobody has its URL. It is turned off, then
  // made again here.
  if (same && same.enabled !== false && before?.lost) await conn.request("revoke_hook", { name });
  else if (same && same.enabled !== false)
    throw new UserError(answer(failed("Not made"), { notes: [`You have a webhook "${name}" already.`], next: step("see its URL and steps", `peerlink webhook ${name}`) }));
  // Saved before the hook exists at the relay, so the first event already finds it.
  await setLocal(name, local);
  let r: { url_path: string; session: string; passes?: unknown };
  try {
    // The server hears the name, the session and the kind of the service. Never the signing secret, and no rule.
    r = (await conn.request("create_hook", { name, session, signing: provider, ...(ownServer ? { any_network: true } : {}) })) as typeof r;
  } catch (e) {
    // The answer is lost on the way (HOOK-045): the server may have made it. The entry and its secret stay here, marked,
    // until the server's answer is known. One more try at once (it looks at the server first); else the person reads what to do.
    if (lostOnTheWay(e)) {
      await setLocal(name, { ...local, lost: true });
      if (again) throw lostText(name);
      return createHook(app, a, true).catch((e2: unknown) => {
        throw e2 instanceof UserError ? e2 : lostText(name);
      });
    }
    await setLocal(name, before);
    // A server before 0.3.0 wants the signing secret, to check events itself; one before 0.3.13 does not know Sentry.
    if (e instanceof RelayCallError && e.code === "bad_request" && /signing secret|signing must be one of/.test(e.message)) throw new UserError(oldServer());
    throw e;
  }
  if (r.passes !== true) {
    // A server before 0.3.0 made a webhook that it would check itself: end it, so that no address stays open.
    await conn.request("revoke_hook", { name }).catch(() => {});
    await setLocal(name, before);
    throw new UserError(oldServer());
  }
  if (before?.github_repo) await removeGithubWebhook(before);
  const url = `${originOf(app.identity.relay)}${r.url_path}`;
  // The address stays here: the server told it this one time and did not keep it.
  const saved: LocalHook = { ...local, url };
  await setLocal(name, saved);
  const key = app.identity.publicKeysB64.box_pk;
  const out: Record<string, unknown> = {
    name,
    url,
    session: r.session,
    ...(ownServer ? { own_server: true } : {}),
    instruction,
    allowed_commands: allowed.length
      ? allowed
      : `none. ${COMMANDS_SENTENCE} The user can allow exact commands for this webhook.`,
    ...(repository ? { repository } : {}),
  };
  if (provider === "github" && a.github_setup) {
    const repo = await githubRepo();
    if (repo) {
      const id = await createGithubWebhook(repo, url, secret!, a.events ?? DEFAULT_GITHUB_EVENTS).catch(() => null);
      if (id !== null) {
        await setLocal(name, { ...saved, github_repo: repo, github_hook_id: id });
        return { ...out, github: `Webhook created in ${repo} for ${(a.events ?? DEFAULT_GITHUB_EVENTS).join(", ")}.` };
      }
      // The URL exists: the user can still add it by hand (the steps and the secret follow).
      out.github = `The GitHub CLI could not add the webhook to ${repo} (adding one needs admin rights there). The URL is ready: the user adds it by hand, with the steps of: peerlink webhook ${name}`;
    }
  }
  if (needsSecret(saved)) return { ...out, waits: `The webhook takes no event yet: ${provider} makes its secret after it has the URL. The user types "peerlink webhook ${name}": it shows the URL, the steps, and the line for the secret. Never ask for the secret in the chat.` };
  return { ...out, ...(secret ? { signing_secret: secret } : {}), ...(provider === "hmac-sha256" || provider === "github-actions" ? { key } : {}), setup: setupSteps(provider, url, secret, key) };
}

const oldServer = (): string => answer(failed("Not made: this peerlink server is too old"), { notes: ["The person who runs the server must update it."] });

/** One GitHub API call through gh. The body goes through stdin: other users of this computer can read a command's arguments. */
async function ghApi(method: string, apiPath: string, body?: unknown): Promise<string> {
  const p = run("gh", ["api", apiPath, "--method", method, ...(body === undefined ? [] : ["--input", "-"])], { cwd: projectDir(), timeout: 20000 });
  p.child.stdin?.on("error", () => {});
  p.child.stdin?.end(body === undefined ? "" : JSON.stringify(body));
  return (await p).stdout;
}

export async function createGithubWebhook(repo: string, url: string, secret: string, events: string[]): Promise<number> {
  const stdout = await ghApi("POST", `repos/${repo}/hooks`, { name: "web", active: true, events, config: { url, content_type: "json", secret } });
  const id = Number((JSON.parse(stdout) as { id?: unknown }).id);
  if (!Number.isInteger(id)) throw new Error("GitHub gave no webhook id");
  return id;
}

/** Delete the webhook that peerlink added to a repository. */
async function removeGithubWebhook(h: LocalHook): Promise<string | undefined> {
  if (!h.github_repo || !h.github_hook_id) return undefined;
  try {
    await ghApi("DELETE", `repos/${h.github_repo}/hooks/${h.github_hook_id}`);
    return `Webhook removed from ${h.github_repo}.`;
  } catch {
    return `Remove the webhook in ${h.github_repo} by hand (Settings > Webhooks).`;
  }
}

/**
 * What an agent's tool call hears of a webhook: never its URL, its signing secret or the steps with them. Those show only to
 * the person (webhook-command.ts): the same rule as the address of a chat app (mcp.ts personOnly).
 */
export function forTheAgent(h: Record<string, unknown>): Record<string, unknown> {
  const { url, signing_secret: _secret, setup: _setup, ...rest } = h;
  // (A URL that is not on this computer, or was lost: the sentence that says so stays.)
  if (typeof url === "string" && !/^https?:/.test(url)) return { ...rest, url };
  return { ...rest, ...(typeof h.name === "string" && typeof url === "string" ? { url_and_secret: `shown only to the user. To see them, the user types: peerlink webhook ${h.name}` } : {}) };
}

export async function listHooks(app: PeerApp): Promise<Array<Record<string, unknown>>> {
  if (!app.conn) throw new UserError("peerlink is not set up yet.");
  const hooks = await serverHooks(app);
  const local = await loadLocal();
  return hooks.map((h) => {
    const name = String(h.name);
    const mine = Object.hasOwn(local.hooks, name) ? local.hooks[name] : undefined;
    // (A server before 0.3.0 still sends the address, sealed: not used.)
    const { secret_sealed: _old, ...rest } = h;
    return {
      ...rest,
      // The address is only on the computer where the webhook was made.
      url:
        mine?.url ??
        (mine?.lost
          ? `(the answer of the server was lost when it was made, so nobody has its URL. Ask for the webhook "${name}" again: peerlink turns this one off and makes it again)`
          : `(not on this computer: the address of a webhook is kept only where it was made. It still works. For a new address, type: peerlink webhook rotate ${name})`),
      instruction: mine?.instruction ?? "(not on this device)",
      allowed_commands: mine?.allowed_commands ?? [],
      ...(mine && !mine.lost && needsSecret(mine) ? { needs_secret: true } : {}),
      ...(mine?.github_repo ? { github_repo: mine.github_repo } : {}),
    };
  });
}

/**
 * One line for the person when requests to a webhook had a wrong signature or were refused in the last 24 hours (the server
 * counts them: false_day, refused_day), or null. Only fixed words and numbers: nothing of a request is in it, so a stranger
 * cannot choose what the person reads.
 */
export function hookTrouble(h: Record<string, unknown>, now = Date.now()): string | null {
  const name = String(h.name);
  const bad = (Number(h.false_day) || 0) + (Number(h.refused_day) || 0);
  if (!bad || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name)) return null;
  const head = `${name}: ${bad} false ${bad === 1 ? "request" : "requests"} in a day`;
  // A real event came in that time: the service's own events arrive, so the others come from somebody else.
  if (typeof h.last_event === "number" && now - h.last_event < 24 * 3600_000) return `${head}. Not yours? peerlink webhook rotate ${name}`;
  return `${head}, and no real event. Check its signing secret.`;
}

/** The server's entry for this name; a clear error with the names that exist when there is none. */
async function existingHook(app: PeerApp, name: string): Promise<Record<string, unknown>> {
  const hooks = await serverHooks(app);
  const h = hooks.find((x) => x.name === name);
  if (h) return h;
  throw new UserError(hooks.length ? `You have no webhook "${name}". Yours: ${hooks.map((x) => String(x.name)).join(", ")}.` : "You have no webhooks.");
}

/** A webhook of an earlier conversation in this folder goes on to this session: the same URL, secret and instruction. null: there is none. */
export async function takeHookHere(app: PeerApp, words: string): Promise<string | null> {
  const name = hookName(words);
  const entry = (await loadLocal()).hooks[name];
  if (!name || !entry || !(await earlierHere(app.session)).some((e) => e.id === entry.session)) return null;
  app.assertUserTurn("moving a webhook");
  if (!app.conn) throw new UserError("peerlink is not set up yet.");
  try {
    await app.conn.request("move_hook", { name, session: app.session });
  } catch (e) {
    if (!(e instanceof RelayCallError) || !/unknown op|does not know/.test(e.message)) throw e;
    throw new UserError(answer(failed("This peerlink server cannot move a webhook yet"), { notes: ["Nothing was changed. Stop it, then make a new one."], next: step("stop it", `peerlink webhook off ${name}`) }));
  }
  await setLocal(name, { ...entry, session: app.session });
  return name;
}

export async function revokeHook(app: PeerApp, words: string): Promise<Record<string, unknown>> {
  app.assertUserTurn("turning a webhook off");
  if (!app.conn) throw new UserError("peerlink is not set up yet.");
  const name = hookName(words);
  await existingHook(app, name);
  await app.conn.request("revoke_hook", { name });
  const gh = (await loadLocal()).hooks[name];
  const github = gh ? await removeGithubWebhook(gh) : undefined;
  await setLocal(name, undefined);
  return { revoked: name, ...(github ? { github } : {}) };
}

export async function rotateHook(app: PeerApp, words: string): Promise<Record<string, unknown>> {
  app.assertUserTurn("making a new webhook URL");
  if (!app.conn) throw new UserError("peerlink is not set up yet.");
  const name = hookName(words);
  const old = await existingHook(app, name);
  if (old.enabled === false)
    throw new UserError(answer(failed(`The webhook "${name}" is off: too many events`), { notes: ["A new URL does not help: ask for a new webhook with the same name."] }));
  const r = (await app.conn.request("rotate_hook", { name })) as { url_path: string; old_url_valid_until: number };
  const url = `${originOf(app.identity.relay!)}${r.url_path}`;
  const local = (await loadLocal()).hooks[name];
  // The new address is saved here; the old one is still known for its 24 hours (GitHub Actions: a token names the address).
  if (local) await setLocal(name, { ...local, url, ...(local.url ? { prev_url: local.url, prev_until: r.old_url_valid_until } : {}) });
  let github: string | undefined;
  if (local?.github_repo && local.github_hook_id) {
    try {
      await ghApi("PATCH", `repos/${local.github_repo}/hooks/${local.github_hook_id}/config`, { url });
      github = `the webhook in ${local.github_repo} uses it now`;
    } catch {
      github = `put it in ${local.github_repo} by hand: Settings > Webhooks`;
    }
  }
  return {
    name,
    url,
    old_url_works_until: new Date(r.old_url_valid_until).toISOString(),
    // The server keeps one old URL: the one from before the last change ended now.
    ...(old.old_url_valid_until ? { note: "You already changed this URL in the last 24 hours. Only the last old URL still works; the one before it stopped now." } : {}),
    ...(github ? { github } : {}),
  };
}
