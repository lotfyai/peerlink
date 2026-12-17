// "peerlink webhook ...": the webhooks of this session, for services (GitHub, GitHub Actions, Stripe, GitLab, Slack, Linear
// and any other that can sign what it sends). "start" makes one, "stop" ends one; each belongs to one session.
import { UserError } from "./app.ts";
import { copyToClipboard } from "./clipboard.ts";
import { allEndpoints } from "./endpoints.ts";
import { actionsYaml, COMMANDS_SENTENCE, createHook, hmacTestCommand, listHooks, revokeHook, rotateHook, takeHookHere, type Provider } from "./hooks.ts";
import type { SessionApp } from "./session-app.ts";

type Say = Record<string, unknown>;
interface Service {
  word: string;
  name: string;
  provider: Provider;
  /** The service makes the signing secret itself: where it is. */
  secret?: string;
}
export const SERVICES: readonly Service[] = [
  { word: "github", name: "GitHub (events of a repository)", provider: "github" },
  { word: "github-actions", name: "GitHub Actions (a step in a workflow, no secret)", provider: "github-actions" },
  { word: "stripe", name: "Stripe", provider: "stripe", secret: "In Stripe open Developers > Webhooks, and add an endpoint with any https URL for now. Copy its signing secret (whsec_...)." },
  { word: "gitlab", name: "GitLab", provider: "gitlab" },
  { word: "slack", name: "Slack", provider: "slack", secret: "In your Slack app open Basic Information > App Credentials. Copy the Signing Secret." },
  { word: "linear", name: "Linear", provider: "linear", secret: "In Linear open Settings > API > Webhooks, and add a webhook with any https URL for now. Copy its signing secret." },
  { word: "other", name: "Another service or script (you sign with curl)", provider: "hmac-sha256" },
];
const serviceOf = (word: string): Service | undefined => SERVICES.find((s) => s.word === word.toLowerCase());

/** Does this command only look or close? Everything else opens a way into the session, so it needs the person. */
export const webhookOpens = (rest: string): boolean => rest !== "" && !/^(?:list|start|off|delete|remove|stop|rotate|new)$/i.test(rest) && !/^(?:off|delete|remove|stop)\s/i.test(rest);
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
    return { say: [`New URL of the webhook ${String(r.name)}: ${String(r.url)}`, "The old URL works for 24 more hours.", ...[r.note, r.github].filter((x) => typeof x === "string")].join("\n") };
  }
  return signed(app, rest);
}

const mine = async (app: SessionApp): Promise<{ here: string[]; elsewhere: number }> => {
  const all = await listHooks(app);
  const here = all.filter((h) => h.session === app.session).map((h) => String(h.name));
  return { here, elsewhere: all.length - here.length };
};

async function report(app: SessionApp): Promise<Say> {
  if (app.outsideTurn) return { say: "This turn handles a message from outside, so peerlink does not show your webhooks in it." };
  const { here, elsewhere } = await mine(app);
  const more = elsewhere ? `\n${elsewhere} more ${elsewhere === 1 ? "is" : "are"} in your other sessions. To see all, type: peerlink webhook list` : "";
  return {
    say: `${here.length ? `Open webhooks of this session ("${app.sessionLabel}"): ${here.join(", ")}.` : `This session ("${app.sessionLabel}") has no webhook. With one, a service (GitHub, Stripe, your own script) can wake this session.`}${more}`,
    choose: {
      question: "What do you want to do?",
      multi: false,
      options: [{ label: "Start a webhook", then: "webhook start" }, ...here.slice(0, 8).map((n) => ({ label: `Stop ${n}`, then: `webhook stop ${n}` })), ...here.slice(0, 8).map((n) => ({ label: `New URL for ${n}`, then: `webhook rotate ${n}` }))],
    },
  };
}

/** A free name: "github", then "github-2" (the names are for all sessions together). */
async function freeName(app: SessionApp, word: string): Promise<string> {
  const used = new Set((await listHooks(app)).map((h) => String(h.name)));
  for (let i = 1; ; i++) if (!used.has(i === 1 ? word : `${word}-${i}`)) return i === 1 ? word : `${word}-${i}`;
}

async function start(app: SessionApp, word: string, rest: string): Promise<Say> {
  const moved = rest ? null : await takeHookHere(app, word);
  if (moved) return { say: `The webhook "${moved}" comes to this session now, with the same URL. ${wakes(app)}\nTo stop it, type: peerlink webhook stop ${moved}` };
  const s = serviceOf(word);
  // "webhook start deploy": a name for a service of their own.
  if (!s) return signed(app, [word, rest].filter(Boolean).join(" "));
  if (s.provider === "hmac-sha256") return signed(app, rest || (await freeName(app, "events")));
  if (s.secret && !rest) return { say: `${s.name} makes the signing secret itself.\n1. ${s.secret}\n2. Type here: peerlink webhook start ${s.word} <the secret>` };
  app.markExposed();
  const h = await createHook(app, { name: await freeName(app, s.word), provider: s.provider, ...(s.secret ? { signing_secret: rest } : {}), ...(s.provider === "github-actions" && rest ? { repository: rest } : {}) });
  const name = String(h.name);
  const copied = s.provider === "github-actions" && (await copyToClipboard(actionsYaml(String(h.url))));
  return {
    say: [
      `Webhook "${name}" is ready${h.repository ? ` for runs of ${String(h.repository)}, and of no other repository` : ""}. ${wakes(app)}`,
      ...(h.setup as string[]),
      ...(s.provider === "github-actions" ? [...(copied ? ["The step is copied."] : []), "No GitHub repository? Any script can sign with curl: peerlink webhook start other"] : []),
      COMMANDS_SENTENCE,
      `To stop it, type: peerlink webhook stop ${name}`,
    ].join("\n"),
  };
}

const wakes = (app: SessionApp): string => (app.eventsWake() ? "When an event arrives, this session wakes up and tells you in one sentence what happened." : "Events do not wake this window by themselves: they show at your next prompt.");

async function signed(app: SessionApp, name: string): Promise<Say> {
  app.markExposed();
  const h = await createHook(app, { name, provider: "hmac-sha256" });
  const [url, secret] = [String(h.url), String(h.signing_secret)];
  return {
    say: [
      `Webhook "${String(h.name)}" is ready. ${wakes(app)}`,
      `URL: ${url}`,
      `Signing secret: ${secret}`,
      "Keep both private: anyone who has them can send events.",
      'Each request needs 2 headers: X-Timestamp (Unix time in seconds) and X-Signature (hex HMAC-SHA256 of "<timestamp>.<body>" with the secret).',
      "Test it now in a terminal (copy all 6 lines):",
      hmacTestCommand(url, secret),
      "GitHub, GitHub Actions, Stripe, GitLab, Slack and Linear sign their own way. For them, type: peerlink webhook start",
      COMMANDS_SENTENCE,
    ].join("\n"),
  };
}

async function off(app: SessionApp, name: string): Promise<Say> {
  const r = await revokeHook(app, name);
  return { say: `The webhook ${String(r.revoked)} is off. Its URL does not work any more.${r.github ? ` ${String(r.github)}` : ""}` };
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
    throw new UserError(`The webhook "${id}" belongs to ${where ? `your session "${where}"` : "another session"}. Nothing was changed. To stop it from here, type: peerlink webhook off ${id}`);
  }
  if (!here.length) return { say: `This session ("${app.sessionLabel}") has no open webhook, so nothing was changed.` };
  const question = here.length === 1 ? `Stop the webhook "${here[0]}"? Its URL then never works again.` : "Stop which webhook? Its URL then never works again.";
  return { say: question, choose: { question, multi: false, options: here.map((n) => ({ label: `Stop ${n}`, then: `webhook stop ${n}` })) } };
}

/** Every webhook of this person: the name, the session and the last event, never the URL or the secret. */
async function everyWebhook(app: SessionApp): Promise<Say> {
  const all = await listHooks(app);
  if (!all.length) return { say: "You have no webhooks. To make one, type: peerlink webhook start" };
  const names = new Map((await allEndpoints()).map((e) => [e.id, e.name]));
  return {
    say: [
      ...all.map((h) => `${String(h.name)}: ${h.enabled === false ? "turned off, " : ""}session ${names.get(String(h.session)) ?? String(h.session)}, ${typeof h.last_event === "number" ? `last event ${new Date(h.last_event).toLocaleString()}` : "no event yet"}`),
      "For a new URL, type: peerlink webhook rotate <name>. To turn one off, type: peerlink webhook off <name>",
    ].join("\n"),
  };
}
