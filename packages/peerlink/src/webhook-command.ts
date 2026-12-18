// "peerlink webhook ...": the webhooks of this session, for services (GitHub, GitHub Actions, Stripe, GitLab, Slack, Linear
// and any other that can sign what it sends). "start" makes one, "stop" ends one; each belongs to one session.
//
// The URL and the secret of a webhook are shown only where the person alone reads them: the answer of a line that a hook
// took from the person's own prompt (Claude Code, Codex, Antigravity: byPerson), or their own terminal. Never in the result
// of an agent's call (the same rule as the address of a chat app, mcp.ts personOnly): the agent hears that the webhook is
// ready, and the line with which the person sees it.
import { ago, answer, count, done, failed, off as notNow, step } from "./say.ts";
import { UserError } from "./app.ts";
import { copyToClipboard } from "./clipboard.ts";
import { allEndpoints } from "./endpoints.ts";
import { localHook, type LocalHook } from "./hook-local.ts";
import { actionsYaml, COMMANDS_SENTENCE, createHook, hmacTestCommand, hookTrouble, listHooks, reposHere, repositoryOf, revokeHook, rotateHook, sendCommand, takeHookHere, type Provider } from "./hooks.ts";
import { isGitlabSigningToken } from "./hook-check.ts";
import type { SessionApp } from "./session-app.ts";
import { VERSION } from "./setup.ts";

type Say = Record<string, unknown>;
interface Service {
  word: string;
  name: string;
  provider: Provider;
  /** The service makes the signing secret itself: the question for it, and where it is (lines of a numbered list). */
  secret?: { question: string; word: "secret" | "token"; where: readonly string[] };
  /** A service on the person's own server: its events may come from any network. */
  ownServer?: boolean;
}
export const SERVICES: readonly Service[] = [
  { word: "github", name: "GitHub (events of a repository)", provider: "github" },
  { word: "github-actions", name: "GitHub Actions (a step in a workflow, checked with GitHub's token)", provider: "github-actions" },
  {
    word: "stripe",
    name: "Stripe",
    provider: "stripe",
    // docs.stripe.com/webhooks and /workbench/event-destinations (read 2026-12-18).
    secret: {
      question: "What is the signing secret of your Stripe webhook?",
      word: "secret",
      where: [
        "In Stripe, open Workbench > Webhooks (dashboard.stripe.com/webhooks).",
        "Select Create an event destination. Choose the events, then Webhook endpoint. As Endpoint URL, type any https URL for now.",
        "On the page of the new destination, select Reveal secret, and copy it. It starts with whsec_.",
      ],
    },
  },
  {
    word: "gitlab",
    name: "GitLab.com",
    provider: "gitlab",
    // docs.gitlab.com/user/project/integrations/webhooks (read 2026-12-18).
    secret: {
      question: "What is the signing token of your GitLab webhook?",
      word: "token",
      where: ["In the GitLab project, open Settings > Webhooks, and select Add new webhook.", "At Signing token, select Generate signing token, and copy it. It starts with whsec_. Keep the page open: you fill in the URL there next."],
    },
  },
  { word: "gitlab-server", name: "GitLab on your own server", provider: "gitlab", ownServer: true },
  {
    word: "slack",
    name: "Slack",
    provider: "slack",
    // docs.slack.dev/authentication/verifying-requests-from-slack (read 2026-12-18).
    secret: { question: "What is the signing secret of your Slack app?", word: "secret", where: ["Open your app at api.slack.com/apps.", "Open Basic Information. At App Credentials, show the Signing Secret, and copy it."] },
  },
  {
    word: "linear",
    name: "Linear",
    provider: "linear",
    // linear.app/developers/webhooks (read 2026-12-18).
    secret: {
      question: "What is the signing secret of your Linear webhook?",
      word: "secret",
      where: ["In Linear, open Settings > API, and select New webhook.", "Type a label, and as URL any https URL for now. Choose the events (for example Issues), and save it.", "On the page of the webhook, copy its signing secret."],
    },
  },
  { word: "other", name: "Another service or your own script (you sign with curl)", provider: "hmac-sha256" },
];
const serviceOf = (word: string): Service | undefined => SERVICES.find((s) => s.word === word.toLowerCase());

/**
 * What happens to an event when the session of its webhook is closed. The peerlink server keeps nothing, and it answers each
 * service so that the service does not turn the webhook off (packages/relay/src/hooks.ts, RETRY_FOR_MS). Each sentence is
 * from the service's own page; docs/GUIDE.md ("When the session is closed") has the links.
 */
export const WHEN_CLOSED: Record<Provider, string> = {
  github: 'A closed session gets nothing. GitHub does not send an event again by itself: open the session, then press "Redeliver" at GitHub (possible for 3 days).',
  stripe: "A closed session gets nothing. Stripe sends an event again by itself (in live mode for up to 3 days). After 24 hours closed, the events are lost: peerlink then answers Stripe with no error, so that Stripe does not turn the webhook off.",
  gitlab: 'A closed session gets nothing: the event is lost. To send it again: open the session, then select "Resend Request" at GitLab (possible for 2 days).',
  slack: "A closed session gets nothing: its events are lost. Only in the first 2 minutes after it closed, Slack tries again.",
  linear: "A closed session gets nothing: its events are lost. Only in the first 2 minutes after it closed, Linear tries again.",
  "github-actions": "A closed session gets nothing. The step tries for 1 minute, then the log of the run says that nothing was sent.",
  "hmac-sha256": "A closed session gets nothing: the sender hears 503, and nothing is saved. Send the event again when the session is open.",
};

/** Where the person deletes the webhook at the service too, after "stop" (each service's own words). */
export const AT_THE_SERVICE: Record<Provider, string> = {
  github: "Delete it at GitHub too: in the repository, Settings > Webhooks, then Delete.",
  "github-actions": "Remove the step from your workflow file too: it now fails to send, and the job goes on.",
  stripe: "Delete it at Stripe too: Workbench > Webhooks, the destination, then Delete.",
  gitlab: "Delete it at GitLab too: in the project, Settings > Webhooks, then Delete.",
  slack: "Turn it off at Slack too: your app at api.slack.com/apps > Event Subscriptions.",
  linear: "Delete it at Linear too: Settings > API, the webhook, then Delete.",
  "hmac-sha256": "Remove its URL from your script too.",
};

/** Where the person puts a new URL, after "rotate". */
const NEW_URL_AT: Record<Provider, string> = {
  github: "At GitHub: in the repository, Settings > Webhooks, the webhook > Payload URL. Then Update webhook.",
  "github-actions": "In your workflow file: the line PEERLINK_HOOK_URL.",
  stripe: "At Stripe: Workbench > Webhooks, the destination > Edit > Endpoint URL.",
  gitlab: "At GitLab: in the project, Settings > Webhooks, the webhook > Edit > URL. Then Save changes.",
  slack: "At Slack: your app > Event Subscriptions > Request URL. Then Save Changes.",
  linear: "At Linear: Settings > API, the webhook > URL.",
  "hmac-sha256": "In your script: the URL.",
};

/** Does this command only look or close? Everything else opens a way into the session, so it needs the person. */
export const webhookOpens = (rest: string): boolean => rest !== "" && !/^(?:list|start|off|delete|remove|stop|rotate|new)$/i.test(rest) && !/^(?:off|delete|remove|stop)\s/i.test(rest);
/** The lines about requests with a wrong signature or refused ones (hooks.ts hookTrouble), for these webhooks. */
const troubles = (hooks: Array<Record<string, unknown>>): string[] => hooks.map((h) => hookTrouble(h)).filter((l): l is string => l !== null);
/** The name that `rest` makes or changes, for the question before it. */
export function webhookName(rest: string): { name: string; rotate: boolean } {
  const rotate = /^(?:rotate|new)\s+(\S.*)$/i.exec(rest);
  if (rotate) return { name: rotate[1]!, rotate: true };
  const start = /^start\s+(\S+)/i.exec(rest);
  return { name: start ? start[1]! : rest, rotate: false };
}

/** Lines of at most `width` columns; a line that goes on starts with `hang`. */
export function fold(text: string, width = 76, hang = ""): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/ +/)) {
    if (line && line.length + 1 + word.length > width) {
      out.push(line);
      line = hang + word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out;
}
/** Numbered steps, each folded under its own text. */
const numbered = (steps: readonly string[]): string[] => steps.flatMap((s, i) => fold(`${i + 1}. ${s}`, 76, "   "));

/** Where the person sees the URL and the secret: a line of their own here, or (OpenCode: every answer goes to its model) a terminal. */
const shownWhere = (app: SessionApp, name: string): string => (app.agentOfNow === "opencode" ? step("see them, the user runs in a terminal", `peerlink webhook ${name}`) : step("see them, the user types", `peerlink webhook ${name}`));
/** What an agent's call hears instead of the URL and the secret. */
const hidden = (app: SessionApp, head: string, name: string): Say => ({
  say: answer(head, { notes: ["Its URL and secret show only to the user, never to an agent."], next: shownWhere(app, name) }),
  name,
  shown_to_user_only: true,
});

export async function webhookCommand(app: SessionApp, rest: string, list: boolean, byPerson = false): Promise<Say> {
  const [verb = "", ...more] = rest.split(/\s+/).filter(Boolean);
  const name = more.join(" ");
  if (list || /^list$/i.test(rest)) return everyWebhook(app);
  if (!rest) return report(app);
  if (/^start$/i.test(verb)) return name ? start(app, more[0]!, more.slice(1).join(" "), byPerson) : { say: "Which service sends the events?", choose: { question: "Which service sends the events?", multi: false, options: SERVICES.map((s) => ({ label: s.name, then: `webhook start ${s.word}` })) } };
  if (/^stop$/i.test(verb)) return stop(app, name);
  if (/^(?:off|delete|remove)$/i.test(verb)) return name ? off(app, name) : stop(app, "");
  if (/^(?:rotate|new)$/i.test(verb)) return rotate(app, name, byPerson);
  // "webhook github": the details of a webhook that exists. A new name: a webhook for the person's own script.
  if (more.length === 0 && (await localHook(verb.toLowerCase()))) return details(app, verb.toLowerCase(), byPerson);
  return signed(app, rest, byPerson);
}

const mine = async (app: SessionApp): Promise<{ here: string[]; elsewhere: number }> => {
  const all = await listHooks(app);
  const here = all.filter((h) => h.session === app.session).map((h) => String(h.name));
  return { here, elsewhere: all.length - here.length };
};

/** The state of one webhook, in a few words. */
const stateOf = (h: Record<string, unknown>): string =>
  h.enabled === false ? notNow("turned off: too many events") : typeof h.last_event === "number" ? `last event ${ago(h.last_event)}` : notNow("waits for its first event");

async function report(app: SessionApp): Promise<Say> {
  if (app.outsideTurn) return { say: "Your webhooks are not shown here. A message from outside started this turn." };
  const all = await listHooks(app);
  const here = all.filter((h) => h.session === app.session);
  const elsewhere = all.length - here.length;
  const more = elsewhere ? `${elsewhere} more in your other sessions.` : null;
  const waits = app.outsideStatus();
  return {
    say: here.length
      ? answer(`${count(here.length, "webhook wakes", "webhooks wake")} this session`, {
          groups: [{ title: "Webhooks", rows: here.map((h) => [String(h.name), stateOf(h)]) }],
          notes: [...troubles(here), app.hookNote(), waits ? `${waits}.` : null, "A closed session gets nothing: the peerlink server keeps no event.", more],
          next: waits ? step("let the commands run again, after you looked", "peerlink webhook resume") : here.length === 1 ? step("see its URL and steps", `peerlink webhook ${String(here[0]!.name)}`) : step("see the URL and steps of one", "peerlink webhook <name>"),
        })
      : answer("No webhook wakes this session", { notes: ["With one, GitHub, Stripe or your own script can.", more], next: step("add one", "peerlink webhook start") }),
  };
}

/** A free name: "github", then "github-2" (the names are for all sessions together). */
async function freeName(app: SessionApp, word: string): Promise<string> {
  const used = new Set((await listHooks(app)).map((h) => String(h.name)));
  for (let i = 1; ; i++) if (!used.has(i === 1 ? word : `${word}-${i}`)) return i === 1 ? word : `${word}-${i}`;
}

async function start(app: SessionApp, word: string, rest: string, byPerson: boolean): Promise<Say> {
  const moved = rest ? null : await takeHookHere(app, word);
  if (moved) return { say: answer(done(`The webhook ${moved} comes to this session now`), { notes: ["The URL is the same.", wakes(app)], next: step("stop it", `peerlink webhook stop ${moved}`) }) };
  const s = serviceOf(word);
  // "webhook start deploy": a name for a service of their own.
  if (!s) return signed(app, [word, rest].filter(Boolean).join(" "), byPerson);
  if (s.provider === "hmac-sha256") return signed(app, rest || (await freeName(app, "events")), byPerson);
  // The service makes the secret: the question for it, with where it is, and the line with the value to add.
  if (s.secret && !rest) return { say: answer(s.secret.question, { notes: [`${s.name} makes the ${s.secret.word}. Get it like this:`, ...numbered(s.secret.where)], next: step("give it", `peerlink webhook start ${s.word} <the ${s.secret.word}>`) }) };
  // GitHub Actions: the repository whose runs may send. A missing one is a question, never a failure.
  let repository: string | undefined;
  if (s.provider === "github-actions") {
    const which = await actionsRepository(rest);
    if (typeof which.repo !== "string") return which;
    repository = which.repo;
  }
  app.markExposed();
  const h = await createHook(app, {
    name: await freeName(app, s.provider === "gitlab" ? "gitlab" : s.word),
    provider: s.provider,
    ...(s.secret || (s.ownServer && rest) ? { signing_secret: rest } : {}),
    ...(s.ownServer ? { own_server: true } : {}),
    ...(repository ? { repository } : {}),
  });
  const name = String(h.name);
  const head = done(`Webhook ${name} is ready`);
  if (!byPerson) return hidden(app, head, name);
  const copied = s.provider === "github-actions" && (await copyToClipboard(actionsYaml(String(h.url), String(h.key))));
  return { say: setupScreen(app, head, name, { provider: s.provider, url: String(h.url), secret: typeof h.signing_secret === "string" ? h.signing_secret : null, key: String(h.key ?? app.identity.publicKeysB64.box_pk), repository, copied }) };
}

export const REPOSITORY_QUESTION = "Which GitHub repository sends the events?";

/**
 * The repository of a GitHub Actions webhook: the one the person typed, else the one remote of this folder that points to
 * GitHub. Several: rows. None, or words that name no repository: the question, and the line to type with the value.
 */
async function actionsRepository(rest: string): Promise<Say> {
  const line = "peerlink webhook start github-actions <owner>/<name>";
  if (rest) {
    const repo = repositoryOf(rest);
    if (repo) return { repo };
    return { say: answer(REPOSITORY_QUESTION, { notes: [`"${rest.slice(0, 60)}" is not a repository. Type it as owner/name, for example acme/shop.`], next: step("give it", line) }) };
  }
  const here = await reposHere();
  if (here.length === 1) return { repo: here[0]!.repo };
  if (here.length > 1)
    return { say: REPOSITORY_QUESTION, choose: { question: REPOSITORY_QUESTION, multi: false, options: here.map((r) => ({ label: r.remote ? `${r.repo}   remote ${r.remote}` : r.repo, then: `webhook start github-actions ${r.repo}` })) } };
  return { say: answer(REPOSITORY_QUESTION, { notes: ["This folder has no GitHub remote. Type the repository as owner/name."], next: step("give it", line) }) };
}

const wakes = (app: SessionApp): string => (app.eventsWake() ? "An event wakes this session, and the agent tells you what happened." : "This window cannot wake up: events show at your next prompt.");

interface Setup {
  provider: Provider;
  url: string;
  secret: string | null;
  key: string;
  repository?: string;
  copied?: boolean;
  instruction?: string;
  allowed?: readonly string[];
}

/**
 * The screen after "start", and of "webhook <name>": what to do at the service, step by step, each value on its own line;
 * how to test it at once; then what the person must know. Only for the person (byPerson, or a terminal).
 */
export function setupScreen(app: Pick<SessionApp, "eventsWake">, head: string, name: string, x: Setup): string {
  const value = (label: string, v: string): string => `     ${`${label}:`.padEnd(15)}${v}`;
  const block = (code: string): string[] => code.split("\n").map((l) => (l ? `   ${l}` : ""));
  let todo: string[];
  let test: string;
  switch (x.provider) {
    case "github":
      // docs.github.com/en/webhooks/using-webhooks/creating-webhooks (read 2026-12-18).
      todo = [
        "Do this at GitHub:",
        "1. In the repository, open Settings > Webhooks, and select Add webhook.",
        "2. Fill in:",
        value("Payload URL", x.url),
        value("Content type", "application/json"),
        value("Secret", x.secret ?? ""),
        "3. At \"Which events would you like to trigger this webhook?\", select",
        "   Let me select individual events. Tick Workflow runs, and no other.",
        "4. Select Add webhook.",
      ];
      test = "GitHub sends a test event (ping) at once. Then peerlink webhook says: last event just now. Only a run that fails wakes this session.";
      break;
    case "stripe":
      todo = ["Do this at Stripe:", "1. Open Workbench > Webhooks, and the destination whose secret you gave.", "2. Select Edit, and change the Endpoint URL to:", `     ${x.url}`, "3. Save it."];
      test = "make a test payment in your Stripe sandbox, or with the Stripe CLI: stripe trigger payment_intent.succeeded";
      break;
    case "gitlab":
      todo = isGitlabSigningToken(x.secret)
        ? ["Do this in the GitLab form where you made the signing token:", "1. Fill in:", value("URL", x.url), value("Trigger", "Pipeline events (or the events you want)"), "2. Select Add webhook."]
        : ["Do this at GitLab:", "1. In the project, open Settings > Webhooks, and select Add new webhook.", "2. Fill in:", value("URL", x.url), value("Secret token", x.secret ?? ""), value("Trigger", "Pipeline events (or the events you want)"), "3. Select Add webhook."];
      test = "at the webhook, select Test > Pipeline events. GitLab shows the answer under Recent events.";
      break;
    case "slack":
      // docs.slack.dev/apis/events-api/using-http-request-urls (read 2026-12-18).
      todo = [
        "Do this in your Slack app (api.slack.com/apps):",
        "1. Open Event Subscriptions, and turn it on.",
        "2. As Request URL, paste:",
        `     ${x.url}`,
        "   Slack checks it at once, while this session is open: a green check shows.",
        "3. Add the bot events you want (for example app_mention).",
        "4. Select Save Changes.",
      ];
      test = "the green check at step 2 is the test. Then mention your app in a channel.";
      break;
    case "linear":
      todo = ["Do this at Linear:", "1. Open Settings > API, and the webhook whose secret you gave.", "2. Change its URL to:", `     ${x.url}`, "3. Save it."];
      test = "Linear has no test button. Make or change an issue.";
      break;
    case "github-actions":
      todo = [
        `Do this in the repository ${x.repository ?? ""}:`.replace(/ :$/, ":"),
        `1. Open a workflow file in .github/workflows. Add this to a job${x.copied ? " (it is copied)" : ""}:`,
        "",
        ...block(actionsYaml(x.url, x.key)),
        "",
        "2. Commit the file, and push it.",
      ];
      test = "run the workflow (a push, or Run workflow on its Actions page). When the job ends, this session gets its result.";
      break;
    default:
      todo = [
        "Send an event from your script. peerlink seals it on that computer, so the server cannot read it:",
        "",
        ...block(sendCommand(x.url, x.key, x.secret!)),
        "",
        "Or sign with curl. Then the server sees the text for a moment, and stores nothing. Each request needs 2 headers:",
        `${value("X-Timestamp", "Unix time in seconds")}`,
        `${value("X-Signature", 'hex HMAC-SHA256 of "<timestamp>.<body>" with the secret')}`,
        value("URL", x.url),
        value("Secret", x.secret ?? ""),
        "Keep the URL and the secret private: anyone who has both can send events.",
      ];
      test = `copy these 6 lines into a terminal. The answer is {"ok":true}, and this session gets the event:\n${hmacTestCommand(x.url, x.secret!)
        .split("\n")
        .map((l) => `   ${l}`)
        .join("\n")}`;
  }
  const lines = (t: string): string[] => (t.includes("\n") || /^ {3}/.test(t) || !t ? [t] : fold(t, 76, /^\d\. /.test(t) ? "   " : ""));
  const notes = [
    x.provider === "github-actions"
      ? `Your computer checks GitHub's own token of each run, so the URL can be in the workflow file: a stranger who copies it cannot send events. The step runs one fixed version of peerlink (${VERSION}), never a newer one by itself. A pull request from a fork gets no token: nothing arrives for it. To send a file too (a test report), add to the last line: --file report.xml`
      : null,
    x.instruction ? `Instruction for the agent: ${x.instruction}` : null,
    x.allowed?.length ? `Commands that may run with no question: ${x.allowed.join(", ")}` : COMMANDS_SENTENCE,
    WHEN_CLOSED[x.provider],
  ].filter((n): n is string => n !== null);
  const body = [
    ...(x.repository ? [`Only runs of ${x.repository} come in.`] : []),
    wakes(app as SessionApp),
    "",
    ...todo.flatMap(lines),
    "",
    ...fold(`To test it: ${test.split("\n")[0]}`, 76),
    ...test.split("\n").slice(1),
    "",
    ...notes.flatMap((n) => fold(n, 76)),
    `To see if an event came: peerlink webhook`,
  ];
  return [head, "", ...body.map((l) => (l ? `  ${l}` : ""))].join("\n");
}

async function signed(app: SessionApp, name: string, byPerson: boolean): Promise<Say> {
  app.markExposed();
  const h = await createHook(app, { name, provider: "hmac-sha256" });
  const head = done(`Webhook ${String(h.name)} is ready`);
  if (!byPerson) return hidden(app, head, String(h.name));
  return { say: setupScreen(app, head, String(h.name), { provider: "hmac-sha256", url: String(h.url), secret: String(h.signing_secret), key: String(h.key) }) };
}

/** "webhook github": what to do at the service again, with the URL and the secret. Only for the person. */
async function details(app: SessionApp, name: string, byPerson: boolean): Promise<Say> {
  const h = (await localHook(name))!;
  if (!byPerson) return hidden(app, `Webhook ${name}`, name);
  return { say: detailsText(app, name, h, app.identity.publicKeysB64.box_pk) };
}

/** The details of one webhook from this computer's own entry (also for a terminal: cli.ts). */
export function detailsText(app: Pick<SessionApp, "eventsWake">, name: string, h: LocalHook, key: string): string {
  if (!h.url) return answer(failed(`Webhook ${name} has no URL on this computer`), { notes: ["The answer of the server was lost when it was made."], next: step("make a new URL", `peerlink webhook rotate ${name}`) });
  return setupScreen(app, `Webhook ${name}`, name, { provider: h.provider, url: h.url, secret: h.signing_secret, key, ...(h.actions ? { repository: h.actions.repo } : {}), ...(h.instruction ? { instruction: h.instruction } : {}), allowed: h.allowed_commands ?? [] });
}

async function rotate(app: SessionApp, name: string, byPerson: boolean): Promise<Say> {
  if (!name) {
    const { here } = await mine(app);
    if (!here.length) return { say: `This session ("${app.sessionLabel}") has no webhook, so nothing was changed.` };
    const question = "Give which webhook a new URL? The old URL works for 24 more hours.";
    return { say: question, choose: { question, multi: false, options: here.map((n) => ({ label: n, then: `webhook rotate ${n}` })) } };
  }
  app.markExposed();
  const r = await rotateHook(app, name);
  const head = done(`New URL for ${String(r.name)}`);
  if (!byPerson) return hidden(app, head, String(r.name));
  const local = await localHook(String(r.name));
  return {
    say: answer(head, {
      facts: [["URL", String(r.url)]],
      notes: [...(local ? fold(`Put it ${NEW_URL_AT[local.provider].replace(/^(At|In) /, (_, w: string) => `${w.toLowerCase()} `)}`, 76) : []), "The old URL works for 24 more hours.", ...[r.note, r.github].filter((x): x is string => typeof x === "string")],
    }),
  };
}

async function off(app: SessionApp, name: string): Promise<Say> {
  const provider = (await localHook(name.toLowerCase()))?.provider;
  const r = await revokeHook(app, name);
  // (A GitHub webhook that peerlink added itself was deleted there too: r.github says so.)
  return { say: answer(done(`The webhook ${String(r.revoked)} is off`), { notes: ["Its URL does not work any more.", r.github ? String(r.github) : provider ? AT_THE_SERVICE[provider] : null] }) };
}

/** Only this session's own webhooks. */
async function stop(app: SessionApp, name: string): Promise<Say> {
  const { here } = await mine(app);
  if (name) {
    const id = name.toLowerCase();
    if (here.includes(id)) return off(app, id);
    const other = (await listHooks(app)).find((h) => h.name === id);
    if (!other) throw new UserError(`This session has no webhook "${name}". Nothing was changed.${here.length ? ` It has: ${here.join(", ")}.` : ""}`);
    const where = (await allEndpoints()).find((e) => e.id === other.session)?.name;
    throw new UserError(`The webhook "${id}" belongs to ${where ? `your session "${where}"` : "another session"}. Nothing was changed. To stop it from here: peerlink webhook off ${id}`);
  }
  if (!here.length) return { say: `This session ("${app.sessionLabel}") has no open webhook, so nothing was changed.` };
  const question = here.length === 1 ? `Stop the webhook "${here[0]}"? Its URL then never works again.` : "Stop which webhook? Its URL then never works again.";
  // (The first row keeps them: Enter on the list stops nothing, as in every list that takes something away.)
  const keep = { label: here.length === 1 ? "Not now: keep it" : "Not now: keep them all", then: "not now" };
  return { say: question, choose: { question, multi: false, options: [keep, ...here.map((n) => ({ label: `Stop ${n}`, then: `webhook stop ${n}` }))] } };
}

/** Every webhook of this person: the name, the session and the last event, never the URL or the secret. */
async function everyWebhook(app: SessionApp): Promise<Say> {
  const all = await listHooks(app);
  if (!all.length) return { say: answer("You have no webhooks", { next: step("make one", "peerlink webhook start") }) };
  const names = new Map((await allEndpoints()).map((e) => [e.id, e.name]));
  return {
    say: answer(count(all.length, "webhook"), {
      groups: [{ title: "Your webhooks", rows: all.map((h) => [String(h.name), `${names.get(String(h.session)) ?? "another session"}, ${stateOf(h)}`]) }],
      notes: troubles(all),
      next: step("stop one", "peerlink webhook stop"),
    }),
  };
}
