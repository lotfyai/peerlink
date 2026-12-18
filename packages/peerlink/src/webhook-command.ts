// "peerlink webhook ...": the webhooks of this session, for services (GitHub, GitHub Actions, Stripe, GitLab, Slack, Linear
// and any other that can sign what it sends). "start" makes one, "stop" ends one; each belongs to one session.
import { ago, answer, count, done, off as notNow, step } from "./say.ts";
import { UserError } from "./app.ts";
import { copyToClipboard } from "./clipboard.ts";
import { allEndpoints } from "./endpoints.ts";
import { actionsYaml, COMMANDS_SENTENCE, createHook, hmacTestCommand, hookTrouble, listHooks, reposHere, repositoryOf, revokeHook, rotateHook, sendCommand, takeHookHere, type Provider } from "./hooks.ts";
import type { SessionApp } from "./session-app.ts";

type Say = Record<string, unknown>;
interface Service {
  word: string;
  name: string;
  provider: Provider;
  /** The service makes the signing secret itself: where it is. */
  secret?: string;
  /** A service on the person's own server: its events may come from any network. */
  ownServer?: boolean;
}
export const SERVICES: readonly Service[] = [
  { word: "github", name: "GitHub (events of a repository)", provider: "github" },
  { word: "github-actions", name: "GitHub Actions (a step in a workflow, checked with GitHub's token)", provider: "github-actions" },
  { word: "stripe", name: "Stripe", provider: "stripe", secret: "In Stripe open Developers > Webhooks, and add an endpoint with any https URL for now. Copy its signing secret (whsec_...)." },
  { word: "gitlab", name: "GitLab.com", provider: "gitlab", secret: "In the GitLab project open Settings > Webhooks > Add new webhook, select Generate signing token, and copy it (whsec_...). Keep that page open." },
  { word: "gitlab-server", name: "GitLab on your own server", provider: "gitlab", ownServer: true },
  { word: "slack", name: "Slack", provider: "slack", secret: "In your Slack app open Basic Information > App Credentials. Copy the Signing Secret." },
  { word: "linear", name: "Linear", provider: "linear", secret: "In Linear open Settings > API > Webhooks, and add a webhook with any https URL for now. Copy its signing secret." },
  { word: "other", name: "Another service or script (you sign with curl)", provider: "hmac-sha256" },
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

export async function webhookCommand(app: SessionApp, rest: string, list: boolean): Promise<Say> {
  const [verb = "", ...more] = rest.split(/\s+/).filter(Boolean);
  const name = more.join(" ");
  if (list || /^list$/i.test(rest)) return everyWebhook(app);
  if (!rest) return report(app);
  if (/^start$/i.test(verb)) return name ? start(app, more[0]!, more.slice(1).join(" ")) : { say: "Which service sends the events?", choose: { question: "Which service sends the events?", multi: false, options: SERVICES.map((s) => ({ label: s.name, then: `webhook start ${s.word}` })) } };
  if (/^stop$/i.test(verb)) return stop(app, name);
  if (/^(?:off|delete|remove)$/i.test(verb)) return name ? off(app, name) : stop(app, "");
  if (/^(?:rotate|new)$/i.test(verb)) {
    if (!name) return { say: "Type: peerlink webhook rotate <name>" };
    app.markExposed();
    const r = await rotateHook(app, name);
    return { say: answer(done(`New URL for ${String(r.name)}`), { facts: [["URL", String(r.url)]], notes: ["The old URL works for 24 more hours.", ...[r.note, r.github].filter((x): x is string => typeof x === "string")] }) };
  }
  return signed(app, rest);
}

const mine = async (app: SessionApp): Promise<{ here: string[]; elsewhere: number }> => {
  const all = await listHooks(app);
  const here = all.filter((h) => h.session === app.session).map((h) => String(h.name));
  return { here, elsewhere: all.length - here.length };
};

async function report(app: SessionApp): Promise<Say> {
  if (app.outsideTurn) return { say: "Your webhooks are not shown here. A message from outside started this turn." };
  const all = await listHooks(app);
  const here = all.filter((h) => h.session === app.session);
  const elsewhere = all.length - here.length;
  const more = elsewhere ? `${elsewhere} more in your other sessions.` : null;
  return {
    say: here.length
      ? answer(`${count(here.length, "webhook wakes", "webhooks wake")} this session`, { groups: [{ title: "Webhooks", rows: here.map((h) => [String(h.name), typeof h.last_event === "number" ? `last event ${ago(h.last_event)}` : "no event yet"]) }], notes: [...troubles(here), app.hookNote(), "A closed session gets nothing: the peerlink server keeps no event.", more], next: step("add one", "peerlink webhook start") })
      : answer("No webhook wakes this session", { notes: ["With one, GitHub, Stripe or your own script can.", more], next: step("add one", "peerlink webhook start") }),
  };
}

/** A free name: "github", then "github-2" (the names are for all sessions together). */
async function freeName(app: SessionApp, word: string): Promise<string> {
  const used = new Set((await listHooks(app)).map((h) => String(h.name)));
  for (let i = 1; ; i++) if (!used.has(i === 1 ? word : `${word}-${i}`)) return i === 1 ? word : `${word}-${i}`;
}

async function start(app: SessionApp, word: string, rest: string): Promise<Say> {
  const moved = rest ? null : await takeHookHere(app, word);
  if (moved) return { say: answer(done(`The webhook ${moved} comes to this session now`), { notes: ["The URL is the same.", wakes(app)], next: step("stop it", `peerlink webhook stop ${moved}`) }) };
  const s = serviceOf(word);
  // "webhook start deploy": a name for a service of their own.
  if (!s) return signed(app, [word, rest].filter(Boolean).join(" "));
  if (s.provider === "hmac-sha256") return signed(app, rest || (await freeName(app, "events")));
  if (s.secret && !rest)
    return { say: answer(`${s.name} makes the signing ${s.provider === "gitlab" ? "token" : "secret"} itself`, { notes: [s.secret], next: step("make the webhook with it", `peerlink webhook start ${s.word} <the ${s.provider === "gitlab" ? "token" : "secret"}>`) }) };
  // GitHub Actions: the repository whose runs may send. A missing one is a question, never a failure.
  let repository: string | undefined;
  if (s.provider === "github-actions") {
    const which = await actionsRepository(rest);
    if ("say" in which) return which;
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
  const copied = s.provider === "github-actions" && (await copyToClipboard(actionsYaml(String(h.url), String(h.key))));
  return {
    say: ready(`Webhook ${name} is ready`, [
      h.repository ? `Only runs of ${String(h.repository)} come in.` : null,
      wakes(app),
      "",
      ...(h.setup as string[]),
      ...(s.provider === "github-actions" ? ["", copied ? "The step is copied." : null, "No GitHub repository? Any script can send events: peerlink webhook start other"] : []),
      "",
      WHEN_CLOSED[s.provider],
      COMMANDS_SENTENCE,
      step("stop it", `peerlink webhook stop ${name}`),
    ]),
  };
}

export const REPOSITORY_QUESTION = "Which GitHub repository sends the events?";

/**
 * The repository of a GitHub Actions webhook: the one the person typed, else the one remote of this folder that points to
 * GitHub. Several: rows. None, or words that name no repository: the question, and the line to type with the value.
 */
async function actionsRepository(rest: string): Promise<{ repo: string } | Say> {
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

/** A new webhook: the result, then what to set up, with space between the parts. (A command to copy keeps its lines.) */
const ready = (head: string, lines: ReadonlyArray<string | null>): string => [done(head), "", ...lines.filter((l): l is string => l !== null).map((l) => l.split("\n").map((x) => (x ? `  ${x}` : "")).join("\n"))].join("\n");

const wakes = (app: SessionApp): string => (app.eventsWake() ? "An event wakes this session, and it tells you what happened." : "This window cannot wake up: events show at your next prompt.");

async function signed(app: SessionApp, name: string): Promise<Say> {
  app.markExposed();
  const h = await createHook(app, { name, provider: "hmac-sha256" });
  const [url, secret, key] = [String(h.url), String(h.signing_secret), String(h.key)];
  return {
    say: ready(`Webhook ${String(h.name)} is ready`, [
      wakes(app),
      "",
      `URL:      ${url}`,
      `Secret:   ${secret}`,
      `Key:      ${key}`,
      "Keep the URL and the secret private: anyone who has both can send events.",
      "",
      "Send an event from a script. peerlink seals it on that computer, so the server cannot read it:",
      "",
      sendCommand(url, key, secret),
      "",
      "Or sign with curl; then the server sees the text for a moment, and stores nothing. Each request needs 2 headers:",
      "  X-Timestamp   Unix time in seconds",
      '  X-Signature   hex HMAC-SHA256 of "<timestamp>.<body>" with the secret',
      "",
      "Test it now in a terminal (copy all 6 lines):",
      "",
      hmacTestCommand(url, secret),
      "",
      WHEN_CLOSED["hmac-sha256"],
      COMMANDS_SENTENCE,
      "GitHub, Stripe, GitLab, Slack and Linear sign their own way: peerlink webhook start",
    ]),
  };
}

async function off(app: SessionApp, name: string): Promise<Say> {
  const r = await revokeHook(app, name);
  return { say: answer(done(`The webhook ${String(r.revoked)} is off`), { notes: ["Its URL does not work any more.", r.github ? String(r.github) : null] }) };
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
  return { say: question, choose: { question, multi: false, options: here.map((n) => ({ label: `Stop ${n}`, then: `webhook stop ${n}` })) } };
}

/** Every webhook of this person: the name, the session and the last event, never the URL or the secret. */
async function everyWebhook(app: SessionApp): Promise<Say> {
  const all = await listHooks(app);
  if (!all.length) return { say: answer("You have no webhooks", { next: step("make one", "peerlink webhook start") }) };
  const names = new Map((await allEndpoints()).map((e) => [e.id, e.name]));
  return {
    say: answer(count(all.length, "webhook"), {
      groups: [{ title: "Your webhooks", rows: all.map((h) => [String(h.name), `${h.enabled === false ? `${notNow("turned off")}, ` : ""}${names.get(String(h.session)) ?? "another session"}, ${typeof h.last_event === "number" ? `last event ${ago(h.last_event)}` : "no event yet"}`]) }],
      notes: troubles(all),
      next: step("stop one", "peerlink webhook stop"),
    }),
  };
}
