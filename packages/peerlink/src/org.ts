// Two kinds of account: Individual (as before) and Org. An org member checked a work mail address; the accounts with a
// checked address at the same company domain see each other's usernames. This file has the requests and every text.
//
// The rules that each line keeps:
//   - The org list is a phone book, not a permission. Nothing here shares a session or makes a contact.
//   - The address and the code from the mail are lines that the person types. An agent never handles them. They are in no
//     file and no log; this computer keeps the domain and the masked form ("o···@example.com").
//   - The list is never written to a file. A session's helper keeps it in memory for 10 minutes; a terminal asks each time.
//   - Every answer has the one form of say.ts: the result, the facts, at most one next step.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { emailOf, emailTypo, mailCodeOf, maskEmail, normalizeCode, orgWork, usernameOf } from "@peerlink/protocol";
import { homeFile } from "./fsutil.ts";
import type { Identity } from "./identity.ts";
import { MAX_POW_BITS, RelayCallError, RelayHttp, solvePow } from "./relay-client.ts";
import { punycodeNote, shownDomain } from "./org-names.ts";
import { and, answer, done, failed, groups, step, waits } from "./say.ts";
import { isPerson, loadContacts, loadState, updateContacts, updateState, type Contact } from "./store.ts";

export const NO_ORGS = "This peerlink server has no orgs. To connect with a person: peerlink invite";
export const ORG_LINE = "peerlink org <your work mail address>";
export const NOT_TYPED = `For your privacy, the agent does not handle your address or its code, and nothing was changed. Type the line yourself: ${ORG_LINE}`;
/** OpenCode and Antigravity: a typed line stays in the conversation with the model there. */
export const IN_A_TERMINAL = `Type this line in a terminal: ${ORG_LINE}`;
export const NOT_REACHED = "peerlink did not reach the server, so nothing was changed.";
/** OpenCode and Antigravity, while a code of a mail waits: a typed line there stays in the conversation with the model. */
export const CODE_NOT_HERE = "A code from a mail waits. Type it in the terminal where you asked for it (or alone in a Claude Code or Codex session), not here: here the agent reads every typed line.";
const LATER = "You can finish in the next 15 minutes: peerlink <the 8 digits>";
const NEW_CODE = `To get a new one: ${ORG_LINE}`;
/** The list in memory, and how many rows a screen shows. */
export const LIST_KEEP_MS = 10 * 60_000;
export const LIST_ROWS = 20;

export interface Member {
  name: string;
  code: string;
  /** An account that checked the same mail address as this one. */
  same?: boolean;
}
export interface OrgInfo {
  domain: string;
  others: number;
  state: "open" | "paused";
  /** Prepared for the paid extras: the member who manages the org, or null. */
  managedBy: string | null;
  proved: boolean;
  members: Member[];
}

export interface OrgAnswer {
  say: string;
  /** False: nothing happened. */
  ok: boolean;
  /** A code is on its way; `until`: it works until then. */
  sent?: boolean;
  until?: number;
  /** The person is in an org now. */
  joined?: boolean;
  /** Another word in the same place can be right (another address, another code). */
  again?: boolean;
  /** The question for the code ends here (full, 3 accounts, a mail limit). */
  end?: boolean;
  /** The server was not reached, or it failed: the same line can be right a moment later. */
  lost?: boolean;
  /** The code is over (old, or too many tries). */
  dead?: boolean;
}

const no = (say: string, more: Partial<OrgAnswer> = {}): OrgAnswer => ({ say, ok: false, ...more });
const http = (id: Identity): RelayHttp => new RelayHttp(id.relay!, id);
const text = (x: unknown): string => (typeof x === "string" ? x : "");

// ------------------------------------------------------------------ what this computer remembers

/** `open`: a code waits until then, and the account is an individual until it is used. */
export type Mine = { domain: string; hint: string; since: number; open?: number };

export async function mine(): Promise<Mine | null> {
  const o = (await loadState()).org;
  return o && typeof o.domain === "string" && emailOf(`a@${o.domain}`) ? o : null;
}
/** The org of this account, or null: an individual (also while a code waits). */
export async function memberOf(): Promise<Mine | null> {
  const o = await mine();
  return o && !o.open ? o : null;
}
async function remember(o: Mine | null): Promise<void> {
  let email = false;
  await updateState((s) => {
    if (o) s.org = o;
    else delete s.org;
    // One open code at a time: the code of a username's mail that waited is replaced by this one.
    if (o?.open && s.email?.open) {
      delete s.email.open;
      if (!s.email.hint) delete s.email;
    }
    email = Boolean(s.email?.open);
  });
  // The marker of the account: while a code waits, a typed line of only 8 digits in Claude Code or Codex is that code.
  if (o?.open) markCodeOpen(o.open);
  else if (!email) clearCodeOpen();
  if (!o) cache = null;
}

// ------------------------------------------------------------------ the markers "a code waits"
//
// While a code of a mail waits for this ACCOUNT (asked in any conversation, in a terminal, or at setup), a typed prompt of
// only 8 digits is taken by peerlink's hook in every conversation of Claude Code and Codex, and never given to the model.
// The marker of the account is run/code-open with the end time; the marker of one conversation (run/code-<conversation>)
// is the older form of the same thing. Neither holds a code.

const SESSION_ID = /^[A-Za-z0-9_-]{1,100}$/;
export const codeMarker = (session: string): string => path.join(homeFile("run"), `code-${session}`);
export const accountMarker = (): string => path.join(homeFile("run"), "code-open");

/** A code of a mail waits for this account until then (org.ts and email.ts write it when the server sent the mail). */
export function markCodeOpen(until: number): void {
  try {
    mkdirSync(homeFile("run"), { recursive: true, mode: 0o700 });
    writeFileSync(accountMarker(), String(Math.floor(until)), { mode: 0o600 });
  } catch {
    /* the later way works: peerlink <the 8 digits> */
  }
}
/** No code waits for this account any more (used, dead, old): the account's marker and every conversation's marker go. */
export function clearCodeOpen(): void {
  try {
    for (const f of readdirSync(homeFile("run"))) if (f === "code-open" || /^code-[A-Za-z0-9_-]{1,100}$/.test(f)) rmSync(path.join(homeFile("run"), f), { force: true });
  } catch {
    /* no run folder: no marker */
  }
}
const markerFresh = (file: string, now: number): boolean => {
  try {
    if (!existsSync(file)) return false;
    const until = Number(readFileSync(file, "utf8").trim());
    if (Number.isFinite(until) && until > now && until < now + 16 * 60_000) return true;
    rmSync(file, { force: true });
  } catch {
    /* not readable: it takes nothing */
  }
  return false;
};
/** The end time in the account's marker (0: none). */
export function codeOpenUntil(): number {
  try {
    return Number(readFileSync(accountMarker(), "utf8").trim()) || 0;
  } catch {
    return 0;
  }
}
/** Does a code of a mail wait for this account now (in any conversation)? A broken or old marker takes nothing. */
export const accountWaits = (now = Date.now()): boolean => markerFresh(accountMarker(), now);

/** A small file with the end time and no code: while it is there, a typed line of only 8 digits in that session is the code. */
export function markWaiting(session: string | null | undefined, until: number): void {
  if (!session || !SESSION_ID.test(session)) return;
  try {
    mkdirSync(homeFile("run"), { recursive: true, mode: 0o700 });
    writeFileSync(codeMarker(session), String(Math.floor(until)), { mode: 0o600 });
  } catch {
    /* the later way works: peerlink <the 8 digits> */
  }
}
export function unmark(session: string | null | undefined): void {
  if (session && SESSION_ID.test(session)) rmSync(codeMarker(session), { force: true });
}
/** Does a code wait for this account, or for this conversation (the older marker)? A broken or old marker takes nothing (and goes away). */
export function waitsForCode(session: unknown, now = Date.now()): boolean {
  if (accountWaits(now)) return true;
  if (typeof session !== "string" || !SESSION_ID.test(session)) return false;
  return markerFresh(codeMarker(session), now);
}
/** Is this whole prompt 8 digits and nothing else ("4821 7730", "4821-7730")? A number in a sentence is no code. */
export const onlyCode = (prompt: unknown): string | null => (typeof prompt === "string" && /^[\s\d٠-٩۰-۹-]{8,40}$/u.test(prompt) && (prompt.match(/-/g) ?? []).length <= 1 ? mailCodeOf(prompt.trim()) : null);

// ------------------------------------------------------------------ the texts

const refused = (domain: string, why: string): string => answer(failed(`No org for ${shownDomain(domain)}`), { notes: [why], next: step("connect with a person", "peerlink invite") });
export const publicText = (domain: string): string => refused(domain, `${shownDomain(domain)} is a public mail service: its people are strangers.`);
export const schoolText = (domain: string): string => refused(domain, "A school or university has too many people for one list.");
export const pausedText = (domain: string): string => `The org ${shownDomain(domain)} is paused: its domain is on our list of public mail services.`;

/** The join result. It is the consent text too: who sees the username, that no session is reached, and how to leave. */
export function joinedText(domain: string, names: string[], others: number, me: string | null, managedBy: string | null = null): string {
  const who =
    others <= 0
      ? [`You are the first one here. A colleague who joins sees your username${me ? `: ${me}` : "."}`, "A colleague reaches no session of yours until you share one."]
      : others > 3 || names.length < others
        ? [`${others} accounts there see your username now.`, "They reach no session of yours until you share one."]
        : [`${and(names)} ${names.length === 1 ? "sees" : "see"} your username now.`, `${names.length === 1 ? `${names[0]} reaches` : "They reach"} no session of yours until you share one.`];
  return answer(done(`You are in the org ${shownDomain(domain)}`), { notes: [punycodeNote(domain), ...who, managedBy ? `Your org is managed by ${managedBy}.` : null], next: step("leave the org", "peerlink org leave") });
}

export const individualText = (): string =>
  answer("You use peerlink as an individual", { notes: ["With a work mail address you see the usernames of your colleagues, and they see yours."], next: step("join your org", ORG_LINE) });

/** The list: the usernames in one group, each with its mark, and one next step. `all`: every row. */
export function listText(o: OrgInfo, contacts: Contact[], all: boolean): string {
  const head = [shownDomain(o.domain), o.others > 0 ? `you and ${o.others} ${o.others === 1 ? "other" : "others"}` : "only you yet", o.managedBy ? `managed by ${o.managedBy}` : ""].filter(Boolean).join("   ");
  if (o.state === "paused") return answer(head, { notes: [pausedText(o.domain)] });
  // (Marks go by the code, never by the name.)
  const mark = (m: Member): string | null => (m.same ? "same mail address" : contacts.some((c) => isPerson(c, m.code) && !c.blocked) ? "contact" : null);
  const rows = o.members.map((m) => [m.name, mark(m)] as const);
  const first = o.members.find((m) => !m.same && !contacts.some((c) => isPerson(c, m.code))) ?? o.members.find((m) => !m.same);
  if (!rows.length) return answer(head, { notes: [punycodeNote(o.domain), "A colleague who joins sees your username, and you see theirs.", STAYS], next: step("leave the org", "peerlink org leave") });
  // More names than one screen: the first 20, then "+5" (say.ts cuts a group so); `all` prints every name.
  const cut = !all && rows.length > LIST_ROWS;
  const next = cut ? step("see all", "peerlink org all") : first ? step("share this session with one", `peerlink share with ${first.name}`) : null;
  if (!all) return answer(head, { groups: [{ title: "In your org", rows }], next });
  return [head, "", ...groups([{ title: "In your org", rows }], rows.length)[0]!, ...(next ? ["", `  ${next}`] : [])].join("\n");
}
/** The one honest line. */
export const STAYS = "You stay in this org until you leave it or delete the account.";

const leftText = (domain: string): string => answer(done(`You left the org ${shownDomain(domain)}`), { notes: ["Your username is off its list now. Your contacts and your shares stay as they are."] });

/** What the server said, as an answer for the person. Never the address. `domain`: of the address that was typed, or of the org. */
function problem(e: unknown, domain: string, ctx: { question?: boolean; bare?: boolean } = {}): OrgAnswer {
  if (!(e instanceof RelayCallError)) return no(NOT_REACHED, { lost: true });
  const m = e.message;
  const names = (s: string): string[] => s.split(",").map((x) => usernameOf(x)).filter((x): x is string => Boolean(x));
  switch (e.code) {
    case "email_off":
      return no(NO_ORGS, { end: true });
    case "bad_request":
      return /org_|does not know|unknown op|not available/.test(m) ? no(NO_ORGS, { end: true }) : no(`Nothing was changed: ${m}`, { end: true });
    case "need_username":
      return no("First choose a username: peerlink username <name>", { end: true });
    case "bad_address":
      return no("This is not a mail address, so nothing was sent.", { again: true });
    case "public_mailbox":
      return no("Everybody can open this mailbox. Use a mailbox that only you can open.", { again: true });
    case "org_public":
      return no(publicText(domain), { again: true });
    case "org_school":
      return no(schoolText(domain), { again: true });
    case "no_mail_there":
      return no(/domain/.test(m) ? "This address cannot get mail: its domain (the part after @) takes none. Check the address." : "Mail to this address does not arrive. Check it, or use another address.", { again: true });
    case "org_same":
      return { ok: true, say: `You are in the org ${shownDomain(domain)} already.`, end: true };
    case "org_other":
      return no(`You are in the org ${shownDomain(domain)}. To change, leave it first: peerlink org leave`, { end: true });
    case "org_domain_limit":
      return no(answer(failed("No mail sent"), { notes: [`peerlink cannot send more mail to ${shownDomain(domain)} today. Try again tomorrow.`] }), { end: true });
    case "org_wait":
      return no(answer(failed("No mail sent"), { notes: ["This account asked for codes that nobody used.", `It can ask for a new one ${when(Number(m))}.`] }), { end: true });
    case "work_needed":
      return no("The server asked for more work than peerlink does, so nothing was sent. Try again in a few minutes.", { end: true });
    case "mail_budget":
      return no("peerlink cannot send more mail today. Try again tomorrow. Everything else works.", { end: true });
    case "mail_limit":
      return no(/network/.test(m) ? "Many codes were asked from this network today. Try again tomorrow." : "You asked for many codes today. Try again tomorrow.", { end: true });
    case "mail_down":
    case "dns_down":
      return no("The mail could not be sent, so nothing was changed. Try again in a few minutes.", { lost: true });
    case "code_wait":
      return no(`A code was sent less than a minute ago. Look in your mail, or ${ctx.question ? "type new again" : "try again"} in ${Number(m) || 60} seconds.`);
    case "code_wrong": {
      const left = Number(m) === 1 ? "1 try is left." : `${Number(m) || "Some"} tries are left.`;
      return no(ctx.bare ? `peerlink took this line as the code from the mail, and it is not the code. ${left} For your agent, write the number in a sentence.` : `This is not the code from the newest mail. ${left}`, { again: true });
    }
    case "code_old":
    case "code_dead":
    case "no_code":
      if (ctx.question) return no("This code does not work any more. For a new mail, type: new", { again: true, dead: true });
      return no(
        e.code === "code_old" ? `The code is older than 15 minutes, so nothing was changed. ${NEW_CODE}` : e.code === "code_dead" ? `Too many wrong codes, so this code does not work any more. ${NEW_CODE}` : `There is no open code on this computer, so nothing was changed. ${NEW_CODE}`,
        { dead: true },
      );
    case "org_full":
      return no(answer(failed(`The org ${shownDomain(domain)} is full`), { notes: [`It has ${Number(m) || 25} mailboxes, and that is the limit for now.`], next: step("connect with a person", "peerlink invite") }), { end: true });
    case "org_full_new": {
      // "25 <ms>": the number of new mailboxes in 30 days, and when the next one can join.
      const [n, at] = m.split(" ").map(Number);
      return no(answer(failed(`The org ${shownDomain(domain)} is full for now`), { notes: [`${n || 25} new mailboxes joined it in the last 30 days, and that is the limit for now.`, `The next one can join ${when(at ?? 0)}.`], next: step("connect with a person", "peerlink invite") }), { end: true });
    }
    case "org_address_full": {
      const n = names(m);
      return no(answer(failed("Not joined"), { notes: [`This address has ${n.length} accounts in the org: ${n.join(", ")}.`], next: step("remove one", `peerlink org leave ${n.at(-1) ?? "<username>"}`) }), { end: true });
    }
    case "org_paused":
      return no(pausedText(domain), { end: true });
    case "org_list_limit":
      return no(listLimitText(Number(m)), { end: true });
    case "rate_limited":
    case "server_limit":
      return no(`Nothing was changed: ${m}.`, { end: true });
    default:
      // The server is busy, or it failed: nothing was changed, and the same line can work in a moment.
      return e.status >= 500 || e.status === 0 ? no(NOT_REACHED, { lost: true }) : no(`Nothing was changed: ${m}`, { end: true });
  }
}

/** A time for a person: "on 17 January 2027" for another day, "at 14:05 UTC (in 3 hours)" for today. */
export function when(at: number, now = Date.now()): string {
  if (!Number.isFinite(at) || at <= now) return "now";
  const d = new Date(at);
  const hours = Math.ceil((at - now) / 3_600_000);
  if (at - now < 24 * 3_600_000) return `at ${d.toISOString().slice(11, 16)} UTC (in ${hours === 1 ? "1 hour" : `${hours} hours`})`;
  return `on ${d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}`;
}

/** The day's looks at the org list are used up: it works again at 00:00 UTC. */
export function listLimitText(n: number, now = Date.now()): string {
  const midnight = Math.floor(now / 86_400_000 + 1) * 86_400_000;
  return answer(failed("Your org list cannot be read now"), { notes: [`It was read ${Number(n) || 10} times today, the most for one day.`, `It works again ${when(midnight, now)}.`] });
}

/** Was this the answer of a code that belongs to an org (and not to the mail of a username)? */
export const orgCodeError = (e: unknown): boolean => e instanceof RelayCallError && (/^org_/.test(e.code) || (/^(?:code_old|code_dead)$/.test(e.code) && /^org:/.test(e.message)));

// ------------------------------------------------------------------ the requests

/** Can this server check a work mail address? null: it has no orgs (it sends no mail, or it is older). */
async function work(id: Identity): Promise<number | null> {
  try {
    const r = (await http(id).op("email_get", {})) as Record<string, unknown>;
    return r.can === true ? Math.min(Number(r.work) || 0, MAX_POW_BITS) : null;
  } catch (e) {
    if (e instanceof RelayCallError && (e.code === "email_off" || e.code === "bad_request")) return null;
    throw e;
  }
}

/** Does this server have orgs, and is this account in none? (For the one line in setup.) */
export async function canJoin(id: Identity): Promise<boolean> {
  try {
    if ((await work(id)) === null) return false;
    const r = (await http(id).op("org_get", {})) as Record<string, unknown>;
    return r.org === false;
  } catch {
    return false;
  }
}

/**
 * Send a code to a work mail address. `how`: where the person reads the answer. "session": the next typed line is the code.
 * "terminal": a question follows. "plain": no terminal (a script): the later way.
 */
export async function orgStart(id: Identity, typed: string, how: "session" | "terminal" | "plain" = "plain"): Promise<OrgAnswer> {
  const a = emailOf(typed);
  // "josé@example.com": a real address, but the mail company takes only plain letters before the @.
  if (!a && /^[^@\s]*[^\x00-\x7f][^@\s]*@[^@\s]+$/u.test(typed.trim())) return no("peerlink cannot send to an address with such letters before the @ yet, so nothing was sent. Use another address of the same domain.", { again: true });
  if (!a) return no(`This is not a mail address, so nothing was sent. Type one address, for example: peerlink org omar@example.com`, { again: true });
  // A typing mistake of a public domain is that public domain: no "did you mean" step.
  const typo = emailTypo(a);
  const shown = typo ? typo.slice(typo.indexOf("@") + 1) : a.domain;
  const have = await memberOf();
  try {
    let bits = await work(id);
    if (bits === null) return no(NO_ORGS, { end: true });
    let ts = Date.now();
    let r: { until?: unknown; from?: unknown } = {};
    // The server can ask for more work: for an account or a network with codes that nobody used, and for the last places of
    // a day, which are kept for a request with more work (DESIGN-org, "after the audit").
    for (let round = 0; ; round++) {
      ts = Date.now();
      const nonce = solvePow(orgWork(id.code, a.exact, ts), bits);
      try {
        r = (await http(id).op("org_start", { address: a.exact, ts, nonce })) as { until?: unknown; from?: unknown };
        break;
      } catch (e) {
        const more = e instanceof RelayCallError && e.code === "work_needed" ? Number(e.message) : 0;
        if (round >= 2 || !(more > bits && more <= MAX_POW_BITS)) throw e;
        bits = more;
      }
    }
    const until = Number(r.until) || ts + 15 * 60_000;
    const hint = maskEmail(a);
    await remember({ domain: a.domain, hint, since: ts, open: until });
    const from = emailOf(r.from)?.exact;
    const sender = from ? ` The sender is ${from}.` : "";
    const say =
      how === "terminal"
        ? `A mail with a code is on its way to ${hint}. It can take a minute. Look in spam too.`
        : codeOnItsWay(sender);
    return { ok: true, sent: true, until, say };
  } catch (e) {
    // (The org that this account is in, for "you are in the org ... already".)
    return problem(e, e instanceof RelayCallError && /^org_(?:same|other)$/.test(e.code) ? (have?.domain ?? shown) : shown);
  }
}

/**
 * The one text while the code of a mail waits (an org's work mail, and the mail of a username: email.ts): where it comes
 * from, its 15 minutes, the true rule for a line of only digits (lib.mjs codeWaits: in any session of this account), and
 * how to use it.
 */
export const codeOnItsWay = (sender: string): string =>
  answer(waits("Look in your mail for a code"), {
    notes: [`It comes when this address can be used.${sender}`, "It works for 15 minutes. No mail after a minute? Look in spam too.", "Meanwhile a line of only 8 digits, in any session, is taken as the code."],
    next: "To use the code: peerlink <the 8 digits>",
  });

/** The answer of the code request, when the code was an org code: the person is a member now. */
export async function orgJoined(r: unknown): Promise<OrgAnswer> {
  const o = (r ?? {}) as { names?: unknown; others?: unknown; managed_by?: unknown };
  const names = (Array.isArray(o.names) ? o.names : []).map((x) => usernameOf(x)).filter((x): x is string => Boolean(x)).slice(0, 3);
  const others = Math.max(names.length, Math.floor(Number(o.others)) || 0);
  const m = await mine();
  const domain = m?.domain ?? "of your work mail address";
  if (m) await remember({ domain: m.domain, hint: m.hint, since: Date.now() });
  cache = null;
  return { ok: true, joined: true, say: joinedText(domain, names, others, (await loadState()).username ?? null, usernameOf(o.managed_by)) };
}

/** The answer of the code request failed, and the code was an org code. */
export async function orgCodeProblem(e: unknown, ctx: { question?: boolean; bare?: boolean } = {}): Promise<OrgAnswer> {
  const m = await mine();
  const r = problem(e, m?.domain ?? "of your work mail address", ctx);
  // Nothing waits any more (a dead code; the org is full): this computer forgets the open code. ("3 accounts": the proof holds for the life of the code.)
  if (m?.open && e instanceof RelayCallError && /^(?:code_old|code_dead|no_code|org_full|org_full_new|org_paused)$/.test(e.code)) await remember(null);
  return r;
}

/** The 8 digits of an org mail. (The same request finishes the mail of a username: email.ts sends both here by the answer.) */
export async function orgCode(id: Identity, typed: string, ctx: { question?: boolean; bare?: boolean } = {}): Promise<OrgAnswer> {
  const code = mailCodeOf(typed);
  if (!code) return no("A code has 8 digits.", { again: true });
  try {
    const r = (await http(id).op("email_code", { code })) as { org?: unknown };
    if (r?.org === undefined) return no("This code was for the mail of your username, and it is checked now. To join your org: peerlink org <your work mail address>", { end: true });
    return await orgJoined(r.org);
  } catch (e) {
    return orgCodeProblem(e, ctx);
  }
}

/** The pages of 100 of one look (the relay's LIST_PAGES, packages/relay/src/org-book.ts): 5,000 members. */
const LIST_PAGES = 50;

let cache: { code: string; at: number; info: OrgInfo } | null = null;
/** The list that a session has in memory (never a file), or null. */
export const cachedList = (id: Identity): OrgInfo | null => (cache && cache.code === id.code && Date.now() - cache.at < LIST_KEEP_MS ? cache.info : null);
/** For tests, and when this account left. */
export const forgetList = (): void => void (cache = null);

/**
 * The org of this account, with its list. null: an individual (the server has no row for it). The domain travels only when
 * the server asks for it (`recheck`): a newer list of public domains, or the daily look at the mail server.
 */
export async function orgNow(id: Identity, o: { fresh?: boolean; ask?: (op: string, args: Record<string, unknown>) => Promise<unknown>; /** A look for a colleague's notice: it has its own number of the day, never the person's own. */ notice?: boolean } = {}): Promise<OrgInfo | null> {
  const had = cachedList(id);
  if (had && !o.fresh) return had;
  const m = await mine();
  // No org on this computer: the server is asked all the same when the state file is new (a restored backup has none).
  const ask = o.ask ?? ((op: string, args: Record<string, unknown>) => http(id).op(op, args));
  const members: Member[] = [];
  let head: Record<string, unknown> | null = null;
  let after: string | undefined;
  const why = o.notice ? { for: "notice" } : {};
  // (A look reads at most LIST_PAGES pages of 100, as the relay counts them: a list of more than 1,000 members ends, ORG-121.
  // A next page that does not move on is the end: a server that answers the same page again never holds this loop.)
  let prev = "";
  for (let page = 0; page < LIST_PAGES; page++) {
    let r = (await ask("org_list", { ...why, ...(after ? { after } : {}) })) as Record<string, unknown>;
    if (r.recheck === true && m) r = (await ask("org_list", { ...why, domain: m.domain, ...(after ? { after } : {}) })) as Record<string, unknown>;
    if (r.org !== true) {
      // Not a member (any more): this computer forgets the org, and a code that waits stays.
      if (m && !m.open) await remember(null);
      cache = null;
      return null;
    }
    head ??= r;
    for (const x of Array.isArray(r.members) ? r.members : []) {
      const name = usernameOf((x as { name?: unknown })?.name);
      const code = normalizeCode(text((x as { code?: unknown })?.code));
      if (name && code && code !== id.code) members.push({ name, code, ...((x as { same?: unknown }).same === true ? { same: true } : {}) });
    }
    after = typeof r.next === "string" && r.next.length <= 40 ? r.next : undefined;
    if (!after || after <= prev) break;
    prev = after;
  }
  // (The server says it; this computer knows the domain only from its own check.)
  if (!m || m.open) {
    cache = null;
    return null;
  }
  const info: OrgInfo = { domain: m.domain, others: Math.max(members.length, Math.floor(Number(head!.others)) || 0), state: head!.state === "paused" ? "paused" : "open", managedBy: usernameOf(head!.managed_by), proved: head!.proved === true, members };
  cache = { code: id.code, at: Date.now(), info };
  await syncMarks(info);
  return info;
}

/** How many other accounts are in my org, asked with no list (null: an individual). */
export async function orgOthers(id: Identity, ask?: (op: string, args: Record<string, unknown>) => Promise<unknown>): Promise<number | null> {
  const m = await memberOf();
  if (!m) return null;
  const q = ask ?? ((op: string, args: Record<string, unknown>) => http(id).op(op, args));
  let r = (await q("org_get", {})) as Record<string, unknown>;
  if (r.recheck === true) r = (await q("org_get", { domain: m.domain })) as Record<string, unknown>;
  if (r.org !== true) {
    await remember(null);
    return null;
  }
  return Math.max(0, Math.floor(Number(r.others)) || 0);
}

/** The mark of a contact ("example.com") is set by the code in my own org list, never by a name, a sender or a server answer about somebody else. */
export async function syncMarks(info: OrgInfo | null): Promise<void> {
  const codes = new Set((info?.members ?? []).map((m) => m.code));
  const list = await loadContacts();
  if (!list.some((c) => (c.org !== undefined) !== codes.has(c.code) || (c.org !== undefined && c.org !== info?.domain))) return;
  await updateContacts((all) => {
    for (const c of all) {
      if (info && codes.has(c.code)) c.org = info.domain;
      else delete c.org;
    }
  });
}

/** `peerlink org`, `peerlink org all`: the list, or the two lines of an individual. */
export async function orgReport(id: Identity, all: boolean, ask?: (op: string, args: Record<string, unknown>) => Promise<unknown>): Promise<OrgAnswer> {
  try {
    const info = await orgNow(id, { fresh: true, ...(ask ? { ask } : {}) });
    if (!info) return { ok: true, say: (await work(id).catch(() => 0)) === null ? NO_ORGS : individualText() };
    return { ok: true, say: listText(info, await loadContacts(), all) };
  } catch (e) {
    const m = await mine();
    // The day's looks are used up: a session's list in memory still shows.
    const had = e instanceof RelayCallError && e.code === "org_list_limit" ? cache?.info : null;
    if (had) return { ok: true, say: listText(had, await loadContacts(), all) };
    if (e instanceof RelayCallError && e.code === "bad_request") return no(NO_ORGS);
    return problem(e, m?.domain ?? "");
  }
}

/** `peerlink org leave`: me, at once, with no question. `peerlink org leave omar-old`: another account of my mail address. */
export async function orgLeave(id: Identity, name: string | null): Promise<OrgAnswer> {
  const m = await mine();
  const other = name === null ? null : usernameOf(name.replace(/^@/, ""));
  if (name !== null && !other) return no(answer(failed("Not done"), { notes: [`"${name.slice(0, 40)}" is not a username.`], next: step("leave the org yourself", "peerlink org leave") }));
  try {
    const r = (await http(id).op("org_leave", other ? { name: other } : {})) as { was?: unknown; removed?: unknown; joined?: unknown };
    cache = null;
    if (other && r.removed !== undefined) {
      // This account proved the same address a moment ago and the address had all its accounts: it is in now.
      if (r.joined !== undefined) return orgJoined(r.joined);
      return { ok: true, say: answer(done(`${other} is off the list of ${m?.domain ?? "your org"}`), { notes: ["Its contacts and its shares stay as they are."] }) };
    }
    if (m && !m.open) await remember(null);
    await syncMarks(null);
    if (r.was === false) return { ok: true, say: "You are in no org, so nothing was changed." };
    return { ok: true, say: leftText(m && !m.open ? m.domain : "of your work mail address") };
  } catch (e) {
    if (e instanceof RelayCallError && e.code === "org_not_yours") return no(answer(failed("Not done"), { notes: [`${other} is not an account of your mail address.`] }));
    if (e instanceof RelayCallError && e.code === "bad_request") return no(NO_ORGS);
    const r = problem(e, m?.domain ?? "");
    return r.lost ? no(answer(failed("Not done"), { notes: [NOT_REACHED] }), { lost: true }) : r;
  }
}

/** `peerlink org prove`: the DNS record that the company adds, and the check of it. The proof lifts the limit of 25 mailboxes. */
export async function orgProve(id: Identity): Promise<OrgAnswer> {
  const m = await memberOf();
  if (!m) return no(individualText());
  try {
    const r = (await http(id).op("org_prove", { domain: m.domain })) as { proved?: unknown; name?: unknown; value?: unknown };
    cache = null;
    if (r.proved === true) return { ok: true, say: answer(done(`The domain ${m.domain} is proved`), { notes: ["Your company's DNS record is there. The org has no limit of 25 mailboxes now.", "Keep the record: without it the limit comes back."] }) };
    const [name, value] = [text(r.name), text(r.value)];
    if (!/^_peerlink\.[a-z0-9.-]{1,253}$/.test(name) || !/^peerlink-org=[0-9a-f]{20,64}$/.test(value)) return no(NOT_REACHED, { lost: true });
    return {
      ok: true,
      say: answer(waits(`The domain ${m.domain} is not proved yet`), {
        notes: ["Your company adds one DNS record of the type TXT. Then the org has no limit of 25 mailboxes."],
        facts: [
          ["Name", name],
          ["Value", value],
        ],
        next: step("check it then", "peerlink org prove"),
      }),
    };
  } catch (e) {
    if (e instanceof RelayCallError && e.code === "org_none") return no(individualText());
    if (e instanceof RelayCallError && e.code === "dns_down") return no("The DNS gave no answer, so nothing was changed. Try again in a few minutes.", { lost: true });
    return problem(e, m.domain);
  }
}

// ------------------------------------------------------------------ the two questions of a terminal

export interface OrgIo {
  /** One line from the person. "": Enter alone. null: Ctrl+C, or the input ended. */
  ask(question: string): Promise<string | null>;
  show(text: string): void;
  /** Something that takes a moment (a spinner). */
  busy?<T>(label: string, work: Promise<T>): Promise<T>;
}
export const ADDRESS_QUESTION = "Work mail address, to see your colleagues (Enter: skip):";
export const CODE_QUESTION = "Code from the mail (Enter: later):";

/**
 * The address (when it was not given), then the code, in an open terminal: setup, `peerlink org` and `peerlink org <address>`.
 * The code question stays open and has no time limit of its own. Enter, Ctrl+C and a closed window all mean "later": nothing
 * is half done, and the code works for its 15 minutes with `peerlink <the 8 digits>`. Returns true when the person joined.
 */
export async function orgQuestions(id: Identity, io: OrgIo, first?: string): Promise<boolean> {
  const busy = <T>(label: string, w: Promise<T>): Promise<T> => (io.busy ? io.busy(label, w) : w);
  let address = first?.trim() ?? "";
  // A refusal (a public domain, a school, a wrong form): the address question comes one time more. Enter keeps Individual.
  let sent: OrgAnswer | null = null;
  for (let tries = 0; tries < 2 && !sent; tries++) {
    if (!address) {
      const typed = await io.ask(ADDRESS_QUESTION);
      if (!typed) return false;
      address = typed.trim();
    }
    const r = await busy("Asking for a code…", orgStart(id, address, "terminal"));
    io.show(r.say);
    if (r.sent) sent = r;
    else if (!r.again) return false;
    else address = "";
  }
  if (!sent) return false;
  const typedAddress = address;
  for (;;) {
    const typed = await io.ask(CODE_QUESTION);
    if (!typed?.trim()) {
      io.show(LATER);
      return false;
    }
    if (/^new$/i.test(typed.trim())) {
      // A new mail and a new code; the old one stops working. (Not before a minute after the last mail.)
      const r = await busy("Asking for a new code…", orgStart(id, typedAddress, "terminal"));
      io.show(r.sent ? r.say.replace(/^A mail/, "A new mail") : /less than a minute ago/.test(r.say) ? r.say.replace("try again", "type new again") : r.say);
      if (!r.sent && (r.end || r.again)) return false;
      continue;
    }
    // Not 8 digits (a word, a part of the mail's text): no try is used, and nothing goes to the server.
    if (!mailCodeOf(typed)) {
      io.show("A code has 8 digits.");
      continue;
    }
    const r = await busy("Checking the code…", orgCode(id, typed, { question: true }));
    io.show(r.say);
    if (r.joined) return true;
    if (r.end) return false;
  }
}
