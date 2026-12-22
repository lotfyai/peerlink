// `peerlink org ...` in a session and in a terminal command, the line of 8 digits, and a colleague as a contact.
//
// Who may do what (DESIGN-org, section 6):
//   - `org <address>` and the code: only a line that the person typed, and only where the line is kept from the model
//     (a terminal, Claude Code, Codex). In OpenCode and Antigravity a typed line stays in the conversation: there the
//     answer is the line for a terminal. An agent never joins an org.
//   - `org leave` takes something away: the person's typed line, or the agent on the person's own words in the person's own
//     turn. Never in a turn that a text from outside started.
//   - The list belongs to the person's own turn: in a turn that another person's message started, it is not shown.
//   - A colleague becomes a contact ON THIS SIDE by the person's own line that names the colleague. The other side is not
//     changed by it; it gets at most one notice line. The keys come from the server, so they count as not checked: "Ask
//     first" works at once, and a strong row needs one invite link first.
import { fromB64, fromUtf8, normalizeCode, originOf, usernameOf, type ControlPlain, type Envelope } from "@peerlink/protocol";
import { boxBeforeNm, boxDecryptAfterNm } from "@peerlink/protocol/sodium";
import type { SessionApp } from "./session-app.ts";
import { UserError } from "./app.ts";
import { emailCommand } from "./email.ts";
import { CODE_NOT_HERE, IN_A_TERMINAL, NOT_TYPED, accountWaits, cachedList, clearCodeOpen, codeOpenUntil, listLimitText, markWaiting, memberOf, mine, onlyCode, orgLeave, orgNow, orgOthers, orgProve, orgReport, orgStart, unmark, type Member, type OrgInfo } from "./org.ts";
import { shownDomain } from "./org-names.ts";
import { RelayCallError } from "./relay-client.ts";
import { answer, done, failed, step } from "./say.ts";
import { isPerson, loadContacts, updateState, type Contact } from "./store.ts";
import { fetchUsername } from "./usernames.ts";
import { SETUP_LINE } from "./version.ts";

const NOT_SET_UP = answer(failed("peerlink is not set up yet"), { next: step("set it up, in a terminal", SETUP_LINE) });
const OUTSIDE = answer(failed("Your org is not shown here"), { notes: ["Another person's message started this turn."] });

/** In these agents the typed line stays in the conversation with the model. */
const keepsLines = (app: SessionApp): boolean => app.agentOfNow === "opencode" || app.agentOfNow === "antigravity";

/** Over this session's open connection when it has one (20 frames are one request); else one signed request. */
const asker = (app: SessionApp): ((op: string, args: Record<string, unknown>) => Promise<unknown>) | undefined => (app.conn?.state === "online" ? (op, args) => app.conn!.request(op, args) : undefined);

/** The words after "peerlink org". */
export async function orgCommand(app: SessionApp, words: string, typed: boolean): Promise<Record<string, unknown>> {
  if (!app.identity.relay) return { say: NOT_SET_UP };
  const w = words.trim();
  const id = app.identity;
  if (!w || /^all$/i.test(w)) {
    if (app.outsideTurn) return { say: OUTSIDE };
    const r = await orgReport(id, /^all$/i.test(w), asker(app));
    // (The list that "org" just read goes to the window's share list too: keepColleagues. The tour: after "/peer org",
    // "/peer share" still had no row for the colleague.)
    const seen = cachedList(id);
    if (seen) await keepColleagues(app, seen).catch(() => {});
    return { say: r.say };
  }
  if (/^prove$/i.test(w)) {
    if (app.outsideTurn) return { say: OUTSIDE };
    return { say: (await orgProve(id)).say };
  }
  const leave = /^leave(?:\s+@?(\S{1,40}))?$/i.exec(w);
  if (leave) {
    // It takes something away, as unshare does: never in a turn that a text from outside started.
    if (!app.isTypedClosing(`org ${w}`)) app.assertUserTurn("leaving the org");
    const r = await orgLeave(id, leave[1] ?? null);
    // (The window's share list has no colleague of the org that I left.)
    if (!leave[1]) await updateState((s) => void delete s.colleagues).catch(() => {});
    return { say: r.say };
  }
  if (/^leave\b/i.test(w)) return { say: answer(failed("Type one username, or none"), { next: step("leave the org", "peerlink org leave") }) };
  // A word with no "@" near a word of org ("leav", "prove", "all"): its line, not "This is not a mail address" (the tour).
  if (!w.includes("@")) {
    const word = w.split(/\s+/)[0]!.toLowerCase();
    const near = ["leave", "prove", "all"].find((x) => word.length >= 3 && (x.startsWith(word) || word.startsWith(x.slice(0, 3))) && word !== x);
    if (near) return { say: answer(failed(`peerlink org does not know "${word.slice(0, 20)}"`), { next: `Did you mean: peerlink org ${near}` }) };
  }
  // Everything else is an address (also one with a wrong form): the agent never handles it.
  if (!typed) return { say: NOT_TYPED };
  app.assertUserTurn("joining an org");
  if (keepsLines(app)) return { say: IN_A_TERMINAL };
  const session = app.hookLine?.session ?? null;
  const r = await orgStart(id, w.split(/\s+/)[0]!, session ? "session" : "plain");
  // This session waits for the code now: its next typed line of only 8 digits is the code.
  if (r.sent && session) markWaiting(session, r.until ?? Date.now() + 15 * 60_000);
  return { say: r.say };
}

/**
 * The 8 digits from a mail: "peerlink 4821 7730" anywhere, or the digits alone as the next typed line of a Claude Code or
 * Codex session that waits for a code. Never from the agent, never in a turn that a text from outside started.
 */
export async function codeLine(app: SessionApp, digits: string, typed: boolean): Promise<Record<string, unknown>> {
  if (!app.identity.relay) return { say: NOT_SET_UP };
  const open = (await mine())?.open;
  // Only a prompt that a hook reported as typed counts. No try is used.
  if (!typed) return { say: open ? NOT_TYPED : (await emailCommand(app.identity, digits, null, false)).say };
  app.assertUserTurn("the code from a mail");
  if (app.outsideTurn) return { say: answer(failed("The code from a mail is not taken here"), { notes: ["Another person's message started this turn."] }) };
  const session = app.hookLine?.session ?? null;
  const bare = app.hookLine?.bare === true;
  const r = await emailCommand(app.identity, digits, (await fetchUsername(app.identity)).name, true, { bare });
  // The markers go away when the code is used, dead or old. A wrong code leaves them: the next line can be the right one.
  // (No answer from the server: the code may still wait.)
  if ((r.ok || !r.again) && (r as { lost?: boolean }).lost !== true) {
    if (session) unmark(session);
    clearCodeOpen();
  }
  return { say: r.say };
}

/**
 * OpenCode and Antigravity cannot hold a typed line back from the model. While a code of a mail waits, the person reads
 * there where to type it: once for each code, and again for each typed line of only 8 digits. null: nothing to say.
 */
const reminded = new WeakMap<object, number>();
export function codeNotHere(app: SessionApp, said: unknown): string | null {
  if (!keepsLines(app) || !accountWaits()) return null;
  const digits = onlyCode(said) !== null;
  const until = codeOpenUntil();
  if (!digits && reminded.get(app) === until) return null;
  reminded.set(app, until);
  return CODE_NOT_HERE;
}

// ------------------------------------------------------------------ a colleague as a contact

/** `save`: the person's own line (typed, or their yes): the colleague is saved as a contact. Else only looked at: nothing is written. */
const saves = new WeakMap<object, boolean>();
export const ownLine = (app: SessionApp, own: boolean): void => void saves.set(app, own);

/**
 * The list that this session has in memory, or a look at it. `notice`: the look is for a colleague's notice, and it has its
 * own number of the day: a colleague's notices never use up the person's own looks. When the person's own looks of the day
 * are used up, the answer says so, with the time when the list works again (never "not a contact yet").
 */
async function list(app: SessionApp, notice = false): Promise<OrgInfo | null> {
  // An individual: nothing is asked, so the name of a stranger gets the answer that it always got.
  if (!(await memberOf())) return null;
  // (What starts a look at the list: `peerlink org`, the first name in a session that is no contact, a share or an access request from a code that is no contact.)
  const had = cachedList(app.identity);
  if (had) return had;
  try {
    const info = await orgNow(app.identity, { ...(asker(app) ? { ask: asker(app)! } : {}), ...(notice ? { notice } : {}) });
    // (The window's share list reads files only: the colleagues who are no contact go there too, the tour: "/peer share"
    // had no row for sara of the same org.)
    // It is waited for: a terminal command that ends in the middle of this write leaves the lock of the state file behind.
    if (info) await keepColleagues(app, info).catch(() => {});
    return info;
  } catch (e) {
    if (!notice && e instanceof RelayCallError && e.code === "org_list_limit") throw new UserError(listLimitText(Number(e.message)));
    return null;
  }
}

const found = (info: OrgInfo, words: string): Member[] => {
  const name = usernameOf(words.trim().replace(/^@/, ""));
  const code = normalizeCode(words.trim());
  return info.members.filter((m) => (name !== null && m.name === name) || (code !== null && m.code === code));
};

/** What a contact from the list looks like before it is saved (no keys yet: they come from the server at the save). */
const asContact = (m: Member, info: OrgInfo, relay: string): Contact => ({ name: m.name, code: m.code, relay, sign_pk: "", box_pk: "", added_at: 0, verified: "unverified", org: info.domain });

/**
 * A name (or a code) of my org list that is no contact yet. In the person's own line the colleague becomes a contact on this
 * side, with the mark of the org and keys that nobody checked. null: no such colleague (then the caller says what it always
 * said: "ali is not a contact yet"). Nothing tells an individual, or a member of another org, that a name is in some org.
 */
export async function colleague(app: SessionApp, words: string, look = false): Promise<Contact | null> {
  if (app.outsideTurn) return null;
  const info = await list(app);
  if (!info || info.state === "paused") return null;
  const hit = found(info, words);
  if (hit.length !== 1) return null;
  const m = hit[0]!;
  const have = (await loadContacts()).find((c) => isPerson(c, m.code));
  if (have) return have.blocked ? null : have;
  if (look || !saves.get(app)) return asContact(m, info, app.identity.relay!);
  const saved = await app.saveColleague(m.name, m.code, info.domain);
  // The colleague may share a session with me already, told while no helper of mine was open (nothing is kept for a closed
  // one): ask one time for what is shared with me. It changes nothing on the other side.
  await app.askShares(saved).catch(() => {});
  return saved;
}

/**
 * The colleagues of my org list that are no contact yet, for the bare share list: after the contacts, marked, and only
 * "Ask first" (their keys come from the server until a link checks them). An individual, a paused org, a turn that another
 * person started, or a list that cannot be read now: none.
 */
export async function colleaguesToShare(app: SessionApp): Promise<string[]> {
  if (app.outsideTurn) return [];
  const info = await list(app).catch(() => null);
  if (!info || info.state === "paused") return [];
  const contacts = await loadContacts();
  return info.members.filter((m) => m.code !== app.identity.code && !contacts.some((c) => isPerson(c, m.code))).map((m) => m.name);
}

/**
 * A saved contact has this name, and a colleague with another code has it as a username: peerlink never guesses. (Only with
 * the list that this session has in memory: a name that is a contact starts no look at the list.)
 */
export function sameName(app: SessionApp, c: Contact, words: string): void {
  const info = cachedList(app.identity);
  const other = info ? found(info, words).find((m) => m.code !== c.code) : undefined;
  if (other) throw new UserError(answer(failed(`"${words}" is two people: ${c.name} and ${other.name}`), { notes: [`Nothing was done. Type the code: ${c.code} or ${other.code}`] }));
}

/** The answers for a colleague whose keys nobody checked. */
export const uncheckedText = (name: string): string =>
  answer(failed(`Not changed: nobody checked ${name}'s keys yet`), { notes: [`Send ${name} one link, then choose the row again.`], next: step("make the link", "peerlink invite") });
export const askedText = (name: string): string => answer(done(`${name} is asked`), { notes: [`${name} sees it when a session of ${name} is online.`] });
export const colleagueSaved = (c: Contact): string => answer(done(`${c.name} is a contact now`), { notes: [`The server gave ${c.name}'s keys. One link that you send yourself checks them.`], next: step("share this session", `peerlink share with ${c.name}`) });

// ------------------------------------------------------------------ a notice from a colleague who is no contact

const told = new Map<string, number>();
const DAY_MS = 24 * 3_600_000;

/**
 * A hidden notice (a share, a request for access) from a code that is no contact. The relay lets it through only between
 * two members of one org; this helper checks again with its OWN list and shows one line for the person (never for the
 * model). The name and the domain in the line come from the own list, never from the sender or the envelope. Nothing is
 * saved: no contact, no key, no session. Returns true when the envelope is handled.
 */
export async function colleagueNotice(app: SessionApp, env: Envelope, show: (line: string) => void): Promise<boolean> {
  if (!(await memberOf())) return false;
  if ((await loadContacts()).some((c) => isPerson(c, env.from))) return false;
  // First: which notice is it? The keys of that code come from the server (not checked; no look at the list): only to read it.
  const keys = await app.relayFor(app.identity.relay!).getKeys(env.from).catch(() => null);
  if (!keys || !env.nonce) return false;
  let plain: ControlPlain | null = null;
  for (const kp of app.identity.boxKeyPairs) {
    const pt = boxDecryptAfterNm(fromB64(env.ciphertext), fromB64(env.nonce), boxBeforeNm(fromB64(keys.box_pk), kp.sk));
    if (!pt) continue;
    try {
      plain = JSON.parse(fromUtf8(pt)) as ControlPlain;
    } catch {
      /* not a notice */
    }
    break;
  }
  if (!plain || plain.t !== "control" || plain.from !== env.from || plain.to !== app.identity.code || plain.id !== env.id || plain.relay_origin !== originOf(app.identity.relay!)) return true;
  if (plain.op !== "share" && plain.op !== "access_request") return true;
  // One line from one colleague for one thing in a day: a notice that was shown today starts no look at the list.
  const key = `${env.from} ${plain.op}`;
  const now = Date.now();
  for (const [k, at] of told) if (now - at > DAY_MS) told.delete(k);
  if (told.has(key)) return true;
  // Then: is that code in my own org list? (The look for a notice has its own number of the day.)
  const info = await list(app, true).catch(() => null);
  const m = info?.members.find((x) => x.code === env.from);
  if (!info || !m || info.state === "paused") return false;
  told.set(key, now);
  if (plain.op === "share") {
    show(`${m.name} (${shownDomain(info.domain)}) shares a session with you. To write to it: peerlink message ${m.name}: <text>`);
    return true;
  }
  // The request waits for the person's own line (peerlink allow <name>): that line makes the colleague a contact.
  let fresh = false;
  await updateState((s) => {
    s.requests_in ??= [];
    if (s.requests_in.some((r) => r.from === m.code && r.state === "pending")) return;
    s.requests_in.push({ id: env.id, from: m.code, name: m.name, at: now, state: "pending" });
    s.requests_in = s.requests_in.slice(-50);
    fresh = true;
  });
  if (fresh) show(`${m.name} (${shownDomain(info.domain)}) asks for access to one of your sessions. In the session you want to share, type: peerlink allow ${m.name}`);
  return true;
}

/** For tests. */
export const forgetNotices = (): void => told.clear();

/** `status all` has one row for the own org. Nothing for an individual. */
export async function orgRow(app: SessionApp): Promise<string | null> {
  const m = await memberOf();
  if (!m) return null;
  // (The number of accounts, asked with no list: this is no look at the list.)
  const others = cachedList(app.identity)?.others ?? (await orgOthers(app.identity, asker(app)).catch(() => null));
  return others === null ? shownDomain(m.domain) : `${shownDomain(m.domain)}, you and ${others} ${others === 1 ? "other" : "others"}`;
}


/** The usernames of my org that are no contact yet, for the share list of a window (state.json colleagues). */
async function keepColleagues(app: SessionApp, info: OrgInfo): Promise<void> {
  const contacts = await loadContacts();
  const names = info.state === "paused" ? [] : info.members.filter((m) => m.code !== app.identity.code && !contacts.some((c) => isPerson(c, m.code))).map((m) => m.name).slice(0, 200);
  await updateState((s) => {
    s.colleagues = { names, at: Date.now() };
  });
}
