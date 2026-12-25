// "peerlink webhook ...": the webhooks of this session, for services (GitHub, GitHub Actions, Stripe, GitLab, Slack, Linear,
// Sentry and any other that can sign what it sends). "start" makes one, "stop" ends one; each belongs to one session.
//
// The URL and the secret of a webhook are shown only where the person alone reads them: the answer of a line that a hook
// took from the person's own prompt (Claude Code, Codex, Antigravity: byPerson), or their own terminal. Never in the result
// of an agent's call (the same rule as the address of a chat app, mcp.ts personOnly): the agent hears that the webhook is
// ready, and the line with which the person sees it.
import { ago, answer, count, done, facts, failed, list, off as notNow, step, type Row } from "./say.ts";
import { UserError } from "./app.ts";
import { copyToClipboard } from "./clipboard.ts";
import { allEndpoints } from "./endpoints.ts";
import { localHook, needsSecret, type LocalHook } from "./hook-local.ts";
import { actionsYaml, createHook, giveSecret, hmacTestCommand, hookName, hookTrouble, listHooks, reposHere, repositoryOf, revokeHook, rotateHook, sendCommand, takeHookHere, type Provider } from "./hooks.ts";
import { isGitlabSigningToken } from "./hook-check.ts";
import { SAMPLE_EVENTS, signedSample } from "./hook-sample.ts";
import type { SessionApp } from "./session-app.ts";

type Say = Record<string, unknown>;
interface Service {
  word: string;
  name: string;
  provider: Provider;
  /**
   * The service makes the signing secret itself, and most of them only after they have the webhook's URL. So the URL comes
   * first: these steps use it, and end where the person copies the secret (the owner, 2026-12-25: "where is webhook url?").
   * Each step is one line of at most 73 signs.
   */
  secret?: { word: "secret" | "token"; steps: readonly string[] };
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
      word: "secret",
      steps: [
        "In Stripe, open Workbench > Webhooks (dashboard.stripe.com/webhooks).",
        "Create an event destination: the events, then Webhook endpoint.",
        "Put the URL into Endpoint URL, and save it.",
        "Open the new destination. Select Reveal secret, and copy it (whsec_...).",
      ],
    },
  },
  {
    word: "gitlab",
    name: "GitLab.com",
    provider: "gitlab",
    // docs.gitlab.com/user/project/integrations/webhooks (read 2026-12-18).
    secret: {
      word: "token",
      steps: [
        "In the GitLab project, open Settings > Webhooks > Add new webhook.",
        "Put the URL into URL. At Trigger, select Pipeline events.",
        "Select Generate signing token, and copy it. Then save the webhook.",
      ],
    },
  },
  { word: "gitlab-server", name: "GitLab on your own server", provider: "gitlab", ownServer: true },
  {
    word: "slack",
    name: "Slack",
    provider: "slack",
    // docs.slack.dev/authentication/verifying-requests-from-slack and /apis/events-api/using-http-request-urls (read 2026-12-18).
    secret: {
      word: "secret",
      steps: [
        "Open your app at api.slack.com/apps. Turn Event Subscriptions on.",
        "Put the URL into Request URL. Add the bot events, and save it.",
        "Open Basic Information > App Credentials, and copy the Signing Secret.",
      ],
    },
  },
  {
    word: "linear",
    name: "Linear",
    provider: "linear",
    // linear.app/developers/webhooks (read 2026-12-18).
    secret: {
      word: "secret",
      steps: [
        "In Linear, open Settings > API > New webhook.",
        "Type a label, and put the URL into URL. Choose the events, and save it.",
        "Copy the signing secret of the webhook.",
      ],
    },
  },
  {
    word: "sentry",
    name: "Sentry",
    provider: "sentry",
    // The form of a new internal integration (the owner's picture, 2026-12-25). Sentry shows the Client Secret for 5 minutes
    // after the integration is made (getsentry/sentry, sentry_app.py is_secret_visible), then only "Rotate client secret".
    secret: {
      word: "secret",
      steps: [
        "In Sentry, open Settings > Custom Integrations > Create New Integration.",
        "Select Internal Integration, and type a name.",
        "Put the URL into Webhook URL.",
        "Set Issue & Event to Read. Select Issues > Created. Save it.",
        "Copy the Client Secret at once: Sentry hides it after 5 minutes.",
      ],
    },
  },
  { word: "other", name: "Another service or your own script (you sign with curl)", provider: "hmac-sha256" },
];
// ("script" and "own": the words people use for "other": the tour typed "webhook start script ci".)
const serviceOf = (word: string): Service | undefined => SERVICES.find((s) => s.word === (/^(?:script|own)$/i.test(word) ? "other" : word.toLowerCase()));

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
  sentry: "A closed session gets nothing. Sentry tries an event again after 5 and 10 minutes; if the session is still closed, the event is lost.",
  "github-actions": "A closed session gets nothing. The step tries for 1 minute, then the log of the run says that nothing was sent.",
  "hmac-sha256": "A closed session gets nothing: the sender hears 503, and nothing is saved. Send the event again when the session is open.",
};

/** Where the person deletes the webhook at the service too, after "stop" (each service's own words). */
export const AT_THE_SERVICE: Record<Provider, string> = {
  github: "Delete it at GitHub too: Settings > Webhooks, then Delete.",
  "github-actions": "Remove the step from your workflow file too.",
  stripe: "Delete it at Stripe too: Workbench > Webhooks, the destination, then Delete.",
  gitlab: "Delete it at GitLab too: Settings > Webhooks, then Delete.",
  slack: "Turn it off at Slack too: your app > Event Subscriptions.",
  linear: "Delete it at Linear too: Settings > API, the webhook, then Delete.",
  sentry: "Delete it at Sentry too: Settings > Custom Integrations.",
  "hmac-sha256": "Remove its URL from your script too.",
};

/** Where the person puts a new URL, after "rotate": a row. */
const NEW_URL_AT: Record<Provider, readonly [string, string]> = {
  github: ["Put it at GitHub", "Settings > Webhooks > the webhook > Payload URL"],
  "github-actions": ["Put it", "in your workflow file: PEERLINK_HOOK_URL"],
  stripe: ["Put it at Stripe", "Workbench > Webhooks > the destination > Edit"],
  gitlab: ["Put it at GitLab", "Settings > Webhooks > the webhook > Edit > URL"],
  slack: ["Put it at Slack", "your app > Event Subscriptions > Request URL"],
  linear: ["Put it at Linear", "Settings > API > the webhook > URL"],
  sentry: ["Put it at Sentry", "Custom Integrations > your integration > Webhook URL"],
  "hmac-sha256": ["Put it", "in your script"],
};

/** Does this command only look or close? Everything else opens a way into the session, so it needs the person. */
// ("test <name>" and "<name> test" open nothing: a sample event of a webhook that exists. The tour: the agent's "webhook
// test github" was asked as a new webhook named "test github".)
export const webhookOpens = (rest: string): boolean =>
  rest !== "" && !/^(?:list|start|off|delete|remove|stop|rotate|new|test)$/i.test(rest) && !/^(?:off|delete|remove|stop|test)\s/i.test(rest) && !/^\S+\s+test(?:\s|$)/i.test(rest);
/** The lines about requests with a wrong signature or refused ones (hooks.ts hookTrouble), for these webhooks. */
const troubles = (hooks: Array<Record<string, unknown>>): string[] => hooks.map((h) => hookTrouble(h)).filter((l): l is string => l !== null);
/**
 * The name that `rest` makes or changes, for the question before it. `who`: the words that the person's own line must have
 * when no question is asked (the service, and the name when there is one: an agent never adds a name by itself).
 */
export function webhookName(rest: string): { name: string; rotate: boolean; who?: string[] } {
  const rotate = /^(?:rotate|new)\s+(\S.*)$/i.exec(rest);
  if (rotate) return { name: rotate[1]!, rotate: true };
  const start = /^start\s+(\S+)\s*([\s\S]*)$/i.exec(rest);
  const s = start ? serviceOf(start[1]!) : undefined;
  const called = !start || !start[2] ? "" : !s ? start[2] : s.provider === "hmac-sha256" ? start[2] : nameAndValue(s, start[2]).name;
  if (start && called) return s ? { name: called, rotate: false, who: [start[1]!, called] } : { name: `${start[1]} ${called}`, rotate: false };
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
/** Numbered rows ("1  text"), each folded under its own text. */
const numbered = (steps: readonly string[]): string[] => steps.flatMap((s, i) => fold(s, 73).map((l, j) => `${j ? "   " : `${i + 1}  `}${l}`));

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
  if (/^start$/i.test(verb)) return name ? start(app, more[0]!, more.slice(1).join(" "), byPerson) : { say: answer("Which service sends the events?", { notes: [`Type a name behind the service if you want one: webhook start github muse`] }), choose: { question: "Which service sends the events?", multi: false, options: SERVICES.map((s) => ({ label: s.name, then: `webhook start ${s.word}` })) } };
  if (/^stop$/i.test(verb)) return stop(app, name);
  if (/^(?:off|delete|remove)$/i.test(verb)) return name ? off(app, name) : stop(app, "");
  if (/^(?:rotate|new)$/i.test(verb)) return rotate(app, name, byPerson);
  // "webhook test ci [event]", and "webhook ci test [event]".
  if (/^test$/i.test(verb)) return testEvent(app, more[0], more[1]);
  if (/^test$/i.test(more[0] ?? "") && (await localHook(verb.toLowerCase()))) return testEvent(app, verb, more[1]);
  // "webhook github": the details of a webhook that exists.
  if (more.length === 0 && (await localHook(verb.toLowerCase()))) return details(app, verb.toLowerCase(), byPerson);
  // Any other word makes nothing: a typo must never open a way into the session (the tour: "webhook tset ci" made a
  // webhook "tset-ci"). A new webhook comes only from "webhook start".
  return unknownWebhook(app, verb, more);
}

/** "webhook tset ci", "webhook xyz": the nearest word of webhook, or the webhooks that exist and the step to make one. */
async function unknownWebhook(app: SessionApp, verb: string, more: string[]): Promise<Say> {
  const w = verb.toLowerCase().slice(0, 30);
  const dist = (a: string, b: string): number => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0]![j] = j;
    for (let i = 1; i <= a.length; i++)
      for (let j = 1; j <= b.length; j++) {
        d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
      }
    return d[a.length]![b.length]!;
  };
  const near = w.length >= 3 ? ["start", "stop", "test", "rotate", "list", "off", "resume"].find((x) => dist(w, x) <= 1) : undefined;
  if (near) return { say: answer(failed(`peerlink webhook does not know "${w}"`), { next: `Did you mean: peerlink webhook ${[near, ...more].join(" ")}` }) };
  const here = (await listHooks(app)).filter((h) => h.session === app.session).map((h) => String(h.name));
  const what = [verb, ...more].join(" ").slice(0, 40);
  // ("webhook muse": the line that makes one with this name.)
  const named = !more.length && NAME_ALONE.test(verb) ? ` ${w}` : "";
  return { say: answer(failed(`No webhook "${what}"`), { notes: [here.length ? `Webhooks here: ${here.join(", ")}.` : null], next: step(named ? "make one with this name" : "make one", `peerlink webhook start${named}`) }) };
}

const mine = async (app: SessionApp): Promise<{ here: string[]; elsewhere: number }> => {
  const all = await listHooks(app);
  const here = all.filter((h) => h.session === app.session).map((h) => String(h.name));
  return { here, elsewhere: all.length - here.length };
};

/** The state of one webhook, in a few words. */
const stateOf = (h: Record<string, unknown>): string =>
  h.needs_secret ? notNow("waits for its secret") : h.enabled === false ? notNow("turned off: too many events") : typeof h.last_event === "number" ? `last event ${ago(h.last_event)}` : notNow("waits for its first event");

async function report(app: SessionApp): Promise<Say> {
  if (app.outsideTurn) return { say: answer("Your webhooks are not shown here", { notes: ["A message from outside started this turn."] }) };
  const all = await listHooks(app);
  const here = all.filter((h) => h.session === app.session);
  const elsewhere = all.length - here.length;
  const more = elsewhere ? `${elsewhere} more in your other sessions.` : null;
  const waits = app.outsideStatus();
  const unfinished = here.find((h) => h.needs_secret);
  // (One line: what the person must act on first.)
  const note = waits ? `${waits}.` : (troubles(here)[0] ?? app.hookNote() ?? more);
  return {
    say: here.length
      ? answer(`${count(here.length, "webhook wakes", "webhooks wake")} this session`, {
          groups: [{ title: "Webhooks", rows: here.map((h) => [String(h.name), stateOf(h)]) }],
          notes: [note],
          next: waits ? step("let the commands run again", "peerlink webhook resume") : unfinished ? step(`finish ${String(unfinished.name)}`, `peerlink webhook ${String(unfinished.name)}`) : here.length === 1 ? step("see its URL", `peerlink webhook ${String(here[0]!.name)}`) : step("see the URL of one", "peerlink webhook <name>"),
        })
      : answer("No webhook wakes this session", { notes: [more], next: step("add one", "peerlink webhook start") }),
  };
}

/** A free name: "github", then "github-2" (the names are for all sessions together). */
async function freeName(app: SessionApp, word: string): Promise<string> {
  const used = new Set((await listHooks(app)).map((h) => String(h.name)));
  for (let i = 1; ; i++) if (!used.has(i === 1 ? word : `${word}-${i}`)) return i === 1 ? word : `${word}-${i}`;
}

/** A signing secret or token of a service, or a long random word: never a name (a name shows in every list). */
const looksSecret = (w: string): boolean => /^(?:whsec_|lin_wh_|glpat-|sk_|rk_|xox[a-z]-)/i.test(w) || /^[0-9a-f]{24,}$/i.test(w) || w.length > 24;
/** One short word of letters, digits and "-": a name, when it stands alone behind a service that needs a secret. */
const NAME_ALONE = /^[a-z][a-z0-9-]{0,19}$/i;

/**
 * "webhook start github muse", "webhook start stripe muse whsec_...", "webhook start github-actions muse acme/shop": the
 * name that the person gives this webhook, and the value that the service needs (a secret, a repository), in any order.
 */
export function nameAndValue(s: Service, rest: string): { name: string; value: string } {
  const words = rest.trim().split(/\s+/).filter(Boolean);
  const split = (is: (w: string) => boolean): { name: string; value: string } => ({ name: words.filter((w) => !is(w)).join(" "), value: words.filter(is).join(" ") });
  if (s.provider === "github-actions") {
    const found = split((w) => w.includes("/"));
    // (Two words and no repository: "my shop" is a repository in the wrong form, as before, and no name.)
    return found.value || words.length === 1 ? found : { name: "", value: rest.trim() };
  }
  if (!s.secret && !s.ownServer) return { name: words.join(" "), value: "" };
  if (words.some(looksSecret)) return split(looksSecret);
  // One short word alone is the name. Two words: the name, then the secret.
  if (words.length === 1) return NAME_ALONE.test(words[0]!) ? { name: words[0]!, value: "" } : { name: "", value: words[0]! };
  return { name: words.slice(0, -1).join(" "), value: words.at(-1) ?? "" };
}

async function start(app: SessionApp, word: string, said: string, byPerson: boolean): Promise<Say> {
  const moved = said ? null : await takeHookHere(app, word);
  if (moved) {
    const it = await localHook(moved);
    if (it && needsSecret(it)) return pending(app, moved, it, byPerson);
    return { say: answer(done(`The webhook ${moved} comes to this session now`), { notes: ["The URL is the same."], next: step("stop it", `peerlink webhook stop ${moved}`) }) };
  }
  const s = serviceOf(word);
  // "webhook start deploy": a name for a service of their own.
  if (!s) return signed(app, [word, said].filter(Boolean).join(" "), byPerson);
  if (s.provider === "hmac-sha256") return signed(app, said || (await freeName(app, "events")), byPerson);
  const { name: called, value: rest } = nameAndValue(s, said);
  const line = `peerlink webhook start ${s.word}${called ? ` ${called}` : ""}`;
  // The service makes the secret, and the person does not have it yet: the URL first, then where the secret is, and the line
  // that takes it. The same line again shows the same webhook, and makes no second one.
  if (s.secret && !rest) {
    const open = await unfinishedHere(app, s.provider, called);
    if (open.length) return pending(app, open[0]!, (await localHook(open[0]!))!, byPerson);
    app.markExposed();
    const h = await createHook(app, { name: called || (await freeName(app, s.word)), provider: s.provider });
    return pending(app, String(h.name), (await localHook(String(h.name)))!, byPerson, true);
  }
  // A secret in the wrong form never makes a webhook: no real event of the service would pass its check (the tour: "start
  // stripe not-a-secret" made one). Stripe's starts with whsec_; Slack's is 32 hexadecimal signs; Sentry's is 64
  // (its token, sntryi_..., stands beside it on the same page).
  const form = s.word === "stripe" ? /^whsec_[A-Za-z0-9+/=_-]{16,}$/ : s.word === "slack" ? /^[0-9a-f]{32}$/i : s.word === "sentry" ? /^[0-9a-f]{64}$/i : null;
  if (s.secret && rest && form && !form.test(rest.trim()))
    return { say: answer(failed(`This is not a ${s.name.split(" ")[0]} ${s.secret.word}`), { notes: [s.word === "stripe" ? "It starts with whsec_." : s.word === "sentry" ? "Copy the Client Secret (64 letters and digits), not the token." : "It is 32 letters and digits."], next: step("give it", `${line} <the ${s.secret.word}>`) }) };
  // The secret of a webhook that has its URL already: it is saved here, and the webhook works from this moment.
  if (rest && (s.secret || s.ownServer)) {
    const to = await takesSecret(app, s, called, byPerson);
    if (Array.isArray(to)) return { say: answer(failed("Which webhook gets this secret?"), { notes: [`These wait for one: ${list(to)}.`], next: step("give it", `peerlink webhook start ${s.word} <name> <the ${s.secret?.word ?? "token"}>`) }) };
    if (to) {
      const first = needsSecret((await localHook(to))!);
      await giveSecret(app, to, rest);
      const session = (await localHook(to))!.session;
      const other = session !== app.session ? (await allEndpoints()).find((e) => e.id === session)?.name : undefined;
      const wakes = other || app.eventsWake() ? `The next event from ${s.name.split(/[ .]/)[0]} wakes ${other ? `"${other.slice(0, 24)}"` : "this session"}.` : "Its events show at your next prompt: this window cannot wake up.";
      return { say: answer(done(first ? `Webhook ${to} is ready` : `Webhook ${to} has the new secret`), { notes: [first ? wakes : "Its URL is the same."], next: step("test it", `peerlink webhook test ${to}`) }) };
    }
  }
  // GitHub Actions: the repository whose runs may send. A missing one is a question, never a failure.
  let repository: string | undefined;
  if (s.provider === "github-actions") {
    const which = await actionsRepository(rest, called);
    if (typeof which.repo !== "string") return which;
    repository = which.repo;
  }
  app.markExposed();
  const h = await createHook(app, {
    name: called || (await freeName(app, s.provider === "gitlab" ? "gitlab" : s.word)),
    provider: s.provider,
    ...(s.secret || (s.ownServer && rest) ? { signing_secret: rest } : {}),
    ...(s.ownServer ? { own_server: true } : {}),
    ...(repository ? { repository } : {}),
  });
  const name = String(h.name);
  const head = done(`Webhook ${name} is ready`);
  if (!byPerson) return hidden(app, head, name);
  const copied = s.provider === "github-actions" && (await copyToClipboard(actionsYaml(String(h.url), String(h.key))));
  return { say: setupScreen(app, head, name, { provider: s.provider, url: String(h.url), secret: typeof h.signing_secret === "string" ? h.signing_secret : null, key: String(h.key ?? app.identity.publicKeysB64.box_pk), repository, copied, onlyFailures: s.provider === "github" }) };
}

/**
 * This session's webhooks of one service that still wait for their secret (`called`: only the one with this name). `any`: in
 * every session of the person (their own line names it, and the webhook stays with its session).
 */
async function unfinishedHere(app: SessionApp, provider: Provider, called = "", any = false): Promise<string[]> {
  const out: string[] = [];
  const name = called ? hookName(called) : "";
  for (const h of await listHooks(app)) {
    const n = String(h.name);
    if ((any || h.session === app.session) && h.needs_secret && (!name || n === name) && (await localHook(n))?.provider === provider) out.push(n);
  }
  return out;
}

/**
 * Which webhook a typed secret is for: the one that waits for it, or (only by the person's own line, with its name) one that
 * works already and gets a new secret, for example after "Rotate client secret" at Sentry. null: none, a new webhook is
 * made with it. Several names: the person must say which one.
 */
async function takesSecret(app: SessionApp, s: Service, called: string, byPerson: boolean): Promise<string | string[] | null> {
  const open = s.ownServer ? [] : await unfinishedHere(app, s.provider, called, byPerson && called !== "");
  if (open.length) return open.length === 1 ? open[0]! : open;
  if (!called || !byPerson) return null;
  const name = hookName(called);
  const mine = (await listHooks(app)).find((h) => h.name === name && h.session === app.session && h.enabled !== false);
  return mine && (await localHook(name))?.provider === s.provider ? name : null;
}

/** For the question before an agent's call: does this line give a waiting webhook its secret? Its name, or null. */
export async function secretFor(app: SessionApp, rest: string): Promise<string | null> {
  const m = /^start\s+(\S+)\s+([\s\S]+)$/i.exec(rest);
  const s = m ? serviceOf(m[1]!) : undefined;
  if (!m || !s?.secret) return null;
  const { name, value } = nameAndValue(s, m[2]!);
  const open = value ? await unfinishedHere(app, s.provider, name) : [];
  return open.length === 1 ? open[0]! : null;
}

/** A webhook that has its URL and waits for the secret of its service: the URL, what to do there, and the line that ends it. */
function pending(app: SessionApp, name: string, h: LocalHook, byPerson: boolean, made = false): Say {
  const head = made ? done(`Webhook ${name} has a URL now`) : `Webhook ${name} waits for its secret`;
  return byPerson ? { say: pendingScreen(head, name, h) } : hidden(app, head, name);
}
function pendingScreen(head: string, name: string, h: LocalHook): string {
  const s = SERVICES.find((x) => x.provider === h.provider && x.secret)!;
  return answer(head, { facts: [["URL", h.url ?? null]], notes: numbered(s.secret!.steps), next: step("finish", `peerlink webhook start ${s.word} ${name === s.word ? "" : `${name} `}<the ${s.secret!.word}>`) });
}

export const REPOSITORY_QUESTION = "Which GitHub repository sends the events?";

/**
 * The repository of a GitHub Actions webhook: the one the person typed, else the one remote of this folder that points to
 * GitHub. Several: rows. None, or words that name no repository: the question, and the line to type with the value.
 */
async function actionsRepository(rest: string, called = ""): Promise<Say> {
  const line = `peerlink webhook start github-actions ${called ? `${called} ` : ""}<owner>/<name>`;
  if (rest) {
    const repo = repositoryOf(rest);
    if (repo) return { repo };
    return { say: answer(REPOSITORY_QUESTION, { notes: [`"${rest.slice(0, 24)}" is not owner/name, for example acme/shop.`], next: step("give it", line) }) };
  }
  const here = await reposHere();
  if (here.length === 1) return { repo: here[0]!.repo };
  if (here.length > 1)
    return { say: REPOSITORY_QUESTION, choose: { question: REPOSITORY_QUESTION, multi: false, options: here.map((r) => ({ label: r.remote ? `${r.repo}   remote ${r.remote}` : r.repo, then: `webhook start github-actions ${called ? `${called} ` : ""}${r.repo}` })) } };
  return { say: answer(REPOSITORY_QUESTION, { notes: ["This folder has no GitHub remote. Type the repository as owner/name."], next: step("give it", line) }) };
}

interface Setup {
  provider: Provider;
  url: string;
  secret: string | null;
  key: string;
  repository?: string;
  copied?: boolean;
  instruction?: string;
  allowed?: readonly string[];
  /** GitHub: only a run that fails wakes the session. */
  onlyFailures?: boolean;
}

/** A value in one row: cut to fit the line. */
const short = (s: string, max = 56): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/**
 * The screen after "start", and of "webhook <name>": where to go at the service, then each value on its own row, and how
 * to test it. Only for the person (byPerson, or a terminal). Lines to copy (the workflow step, the commands) stand 5 spaces in.
 */
export function setupScreen(app: Pick<SessionApp, "eventsWake">, head: string, name: string, x: Setup): string {
  const block = (code: string): string[] => code.split("\n").map((l) => (l ? `     ${l}` : ""));
  const parts: string[][] = [];
  let rows: Row[];
  switch (x.provider) {
    case "github":
      // docs.github.com/en/webhooks/using-webhooks/creating-webhooks (read 2026-12-18).
      rows = [
        ["At GitHub", "repository > Settings > Webhooks > Add webhook"],
        ["Payload URL", x.url],
        ["Content type", "application/json"],
        ["Secret", x.secret],
        ["Events", "Let me select individual events > Workflow runs"],
        ["Wakes it", x.onlyFailures ? "only a run that fails" : null],
        ["Test", "GitHub sends a test event (ping) at once"],
      ];
      break;
    case "stripe":
      rows = [
        ["At Stripe", "Workbench > Webhooks > your destination > Edit"],
        ["Endpoint URL", x.url],
        ["Test", "stripe trigger payment_intent.succeeded"],
      ];
      break;
    case "gitlab":
      rows = isGitlabSigningToken(x.secret)
        ? [
            ["At GitLab", "the form where you made the signing token"],
            ["URL", x.url],
            ["Trigger", "Pipeline events, or the events you want"],
            ["Test", "the webhook > Test > Pipeline events"],
          ]
        : [
            ["At GitLab", "project > Settings > Webhooks > Add new webhook"],
            ["URL", x.url],
            ["Secret token", x.secret],
            ["Trigger", "Pipeline events, or the events you want"],
            ["Test", "the webhook > Test > Pipeline events"],
          ];
      break;
    case "slack":
      // docs.slack.dev/apis/events-api/using-http-request-urls (read 2026-12-18).
      rows = [
        ["At Slack", "api.slack.com/apps > your app > Event Subscriptions: on"],
        ["Request URL", x.url],
        ["Bot events", "the ones you want, for example app_mention"],
        ["Test", "Slack checks the URL at once: a green check shows"],
      ];
      break;
    case "linear":
      rows = [
        ["At Linear", "Settings > API > your webhook > URL"],
        ["URL", x.url],
        ["Test", "make or change an issue"],
      ];
      break;
    case "sentry":
      rows = [
        ["At Sentry", "Settings > Custom Integrations > your integration"],
        ["Webhook URL", x.url],
        ["Webhooks", "Issues > Created, or the boxes you want"],
        ["Test", "make a new error in your app"],
      ];
      break;
    case "github-actions":
      parts.push(facts([
        ["Only runs of", x.repository],
        ["Step", `${x.copied ? "copied: " : ""}add it to a job in .github/workflows`],
      ]));
      parts.push(block(actionsYaml(x.url, x.key)));
      rows = [
        ["Then", "commit the file, and push it"],
        ["Test", "run the workflow: this session gets the result"],
      ];
      break;
    default:
      parts.push(["  Send from a script:", ...block(sendCommand(x.url, x.key, x.secret!))]);
      rows = [
        ["URL", x.url],
        ["Secret", x.secret],
        ["X-Timestamp", "Unix time in seconds"],
        ["X-Signature", 'hex HMAC-SHA256 of "<timestamp>.<body>" with the secret'],
        ["Test", 'copy these 6 lines. The answer is {"ok":true}'],
      ];
  }
  const more: Row[] = [
    ["Instruction", x.instruction ? short(x.instruction) : null],
    ["Runs at once", x.allowed?.length ? short(x.allowed.join(", ")) : null],
    ["Events show", app.eventsWake() ? null : "at your next prompt: this window cannot wake up"],
  ];
  // (The row "Test" stays the last one: a script's test lines stand under it.)
  const test = rows.filter((r) => r[0] === "Test");
  const all = facts([...rows.filter((r) => r[0] !== "Test"), ...more, ...test]);
  // (A script: the curl part has its title row; the test lines stand under "Test".)
  if (x.provider === "hmac-sha256") parts.push(["  Or sign with curl:", ...all, ...block(hmacTestCommand(x.url, x.secret!))]);
  else parts.push(all);
  // One line, where it protects the person: peerlink made the secret, and the URL with it lets anyone send events.
  const keep = x.provider === "hmac-sha256" || x.provider === "github" || (x.provider === "gitlab" && !isGitlabSigningToken(x.secret));
  const tail = [keep ? "  Keep the URL and the secret private: with both, anyone can send events." : null, "  To see if an event came: peerlink webhook"].filter((l): l is string => l !== null);
  return [head, ...parts.filter((p) => p.length).map((p) => ["", ...p]).flat(), "", ...tail].join("\n");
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
  if (needsSecret(h)) return pendingScreen(`Webhook ${name} waits for its secret`, name, h);
  return setupScreen(app, `Webhook ${name}`, name, { provider: h.provider, url: h.url, secret: h.signing_secret, key, ...(h.actions ? { repository: h.actions.repo } : {}), ...(h.instruction ? { instruction: h.instruction } : {}), allowed: h.allowed_commands ?? [], onlyFailures: h.only_failures === true });
}

async function rotate(app: SessionApp, name: string, byPerson: boolean): Promise<Say> {
  if (!name) {
    const { here } = await mine(app);
    if (!here.length) return { say: answer("This session has no webhook", { notes: ["Nothing was changed."] }) };
    const question = "Give which webhook a new URL?";
    return { say: question, choose: { question, multi: false, options: here.map((n) => ({ label: n, then: `webhook rotate ${n}` })) } };
  }
  app.markExposed();
  const r = await rotateHook(app, name);
  const head = done(`New URL for ${String(r.name)}`);
  if (!byPerson) return hidden(app, head, String(r.name));
  const local = await localHook(String(r.name));
  // (r.note: a second change in 24 hours ended the URL before the last one at once.)
  return {
    say: answer(head, {
      facts: [
        ["URL", String(r.url)],
        typeof r.github === "string" ? (["At GitHub", r.github] as Row) : local ? NEW_URL_AT[local.provider] : ["Put it", null],
        ["Old URL", typeof r.note === "string" ? "only the last one works, for 24 more hours" : "works for 24 more hours"],
      ],
    }),
  };
}

async function off(app: SessionApp, name: string): Promise<Say> {
  const provider = (await localHook(name.toLowerCase()))?.provider;
  const r = await revokeHook(app, name);
  // (A GitHub webhook that peerlink added itself was deleted there too: r.github says so.)
  return { say: answer(done(`The webhook ${String(r.revoked)} is off`), { notes: [r.github ? String(r.github) : provider ? AT_THE_SERVICE[provider] : "Its URL does not work any more."] }) };
}

/** Only this session's own webhooks. */
async function stop(app: SessionApp, name: string): Promise<Say> {
  const { here } = await mine(app);
  if (name) {
    const id = name.toLowerCase();
    if (here.includes(id)) return off(app, id);
    const other = (await listHooks(app)).find((h) => h.name === id);
    if (!other) throw new UserError(answer(failed(`This session has no webhook "${name.slice(0, 30)}"`), { notes: [here.length ? `It has: ${list(here)}.` : null] }));
    const where = (await allEndpoints()).find((e) => e.id === other.session)?.name;
    throw new UserError(answer(failed(`"${id}" belongs to ${where ? `your session "${where}"` : "another session"}`), { notes: ["Nothing was changed."], next: step("stop it from here", `peerlink webhook off ${id}`) }));
  }
  if (!here.length) return { say: answer("This session has no open webhook", { notes: ["Nothing was changed."] }) };
  const question = here.length === 1 ? `Stop the webhook "${here[0]}"?` : "Stop which webhook?";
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
      notes: [troubles(all)[0]],
      next: step("stop one", "peerlink webhook stop"),
    }),
  };
}

/**
 * A test event: a sample event of the webhook's own service, signed with its own secret, sent from this computer to its URL
 * (hook-sample.ts). The person sees how their agent handles an event. Never in a turn that text from outside started: an
 * event there could start the next one.
 */
async function testEvent(app: SessionApp, name: string | undefined, event: string | undefined): Promise<Say> {
  if (app.outsideTurn) return { say: answer("No test event now", { notes: ["A message from outside started this turn."] }) };
  const here = (await listHooks(app)).filter((h) => h.session === app.session).map((h) => String(h.name));
  const n = (name ?? (here.length === 1 ? (here[0] ?? "") : "")).toLowerCase();
  if (!n) return { say: answer(failed("Name the webhook to test"), { notes: [here.length ? `Here: ${here.join(", ")}.` : "No webhook wakes this session."], next: step("test one", "peerlink webhook test <name>") }) };
  const h = await localHook(n);
  if (!h || typeof h.url !== "string" || !/^https?:/.test(h.url)) return { say: answer(failed(`No webhook ${n} on this computer`), { next: step("see them", "peerlink webhook list") }) };
  if (needsSecret(h)) return { say: answer(failed("No test event sent"), { notes: [`The webhook ${n} waits for its secret.`], next: step("finish it", `peerlink webhook ${n}`) }) };
  const events = SAMPLE_EVENTS[h.provider];
  const ev = event ?? events[0];
  // (The events are a row: a service's names can be long.)
  if (!ev || !events.includes(ev)) return { say: answer(failed(`No test event ${ev ?? ""}`.trim()), events.length ? { facts: [[`Test events of ${n}`, events.join(", ")]] } : { notes: ["Only GitHub's own proof of a run passes it. To test it, start the workflow."] }) };
  const req = signedSample(h, ev);
  if (typeof req === "string") return { say: answer(failed("No test event sent"), { notes: [req] }) };
  try {
    const r = await fetch(h.url, { method: "POST", headers: req.headers, body: req.body, signal: AbortSignal.timeout(15_000) });
    const got = (await r.json().catch(() => null)) as { accepted?: unknown; message?: unknown } | null;
    const why = typeof got?.message === "string" ? got.message.slice(0, 300) : `The server answered ${r.status}.`;
    if (!r.ok || got?.accepted === false) return { say: answer(failed("The test event was not delivered"), { notes: [why] }) };
    return { say: answer(done(`Test event sent to ${n}: ${ev}`), { notes: ["Your agent gets it as an event of this webhook. Watch what it does."] }) };
  } catch {
    return { say: answer(failed("The test event did not reach the server"), { notes: ["Check the internet connection, then try again."] }) };
  }
}
