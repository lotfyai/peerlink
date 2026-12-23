// contacts.json and state.json under ~/.peerlink (mode 600). Several sessions
// share these files, so every change goes through a lock.
import { type Envelope, normalizeCode, keysFromB64, safetyNumber, type PublicKeys } from "@peerlink/protocol";
import { homeFile, readJson, updateJson } from "./fsutil.ts";

export interface Contact {
  name: string;
  code: string;
  /** When the server said that this person deleted their account (peerlink uninstall): a deleted account never comes back. */
  left?: number;
  /** Relay where this contact receives messages. */
  relay: string;
  sign_pk: string;
  box_pk: string;
  added_at: number;
  /** How the keys were checked: "invite" (fingerprint in the link, automatic) or "unverified" (added by code). */
  verified: "invite" | "unverified" | "compared";
  blocked?: boolean;
  /** The relay returned other keys than the pinned ones: sending is refused until the user verifies. */
  key_mismatch?: { sign_pk: string; box_pk: string; at: number };
  /** Name the contact chose for itself. Not trusted. */
  display_name?: string;
  key_changed_at?: number;
  /** The keys changed (signed rotation or relay mismatch): every send is blocked until the user confirms the new safety number. */
  key_confirm?: { since: number; kind: "rotated" | "relay_mismatch" };
  /** A colleague: this code is in my own org list (org.ts), with the org's mail domain. Set by the code in that list only, never by a name or by what a sender says. */
  org?: string;
}

interface ContactsFile {
  v: 1;
  contacts: Contact[];
}

export async function loadContacts(): Promise<Contact[]> {
  return (await readJson<ContactsFile>(homeFile("contacts.json")))?.contacts ?? [];
}

export async function updateContacts(fn: (list: Contact[]) => Contact[] | void): Promise<Contact[]> {
  const f = await updateJson<ContactsFile>("contacts", () => ({ v: 1, contacts: [] }), (cur) => {
    const next = fn(cur.contacts);
    if (next) cur.contacts = next;
  });
  return f.contacts;
}

/** "pl-XXXX-XXXX@relay.example.com" -> { code, host } */
export function parseAddress(input: string): { code: string; host: string | null } | null {
  const t = input.trim();
  // A raw code must carry the "pl" prefix, so a name like "mohammed" is never read as a code.
  if (!/^pl-?[0-9a-z]{4}-?[0-9a-z]{4}(@[a-z0-9.:-]+)?$/i.test(t)) return null;
  const [left, host] = t.split("@");
  const code = normalizeCode(left ?? "");
  if (!code) return null;
  return { code, host: host ? host.toLowerCase() : null };
}

/**
 * Is this saved contact the person behind this code? Every check of a person goes through here: one person can get
 * more than one computer later, and so more than one code.
 */
export const isPerson = (c: { code?: unknown }, code: string | null | undefined): boolean => c.code === code;

/** Find by exact name (case-insensitive), by code, or by code@host. */
export function findContact(list: Contact[], query: string): Contact | null {
  const q = query.trim();
  const byName = list.find((c) => c.name.toLowerCase() === q.toLowerCase());
  if (byName) return byName;
  const addr = parseAddress(q);
  if (addr) return list.find((c) => isPerson(c, addr.code)) ?? null;
  return null;
}

export function contactKeys(c: Pick<Contact, "sign_pk" | "box_pk">): PublicKeys {
  return keysFromB64(c);
}

export function contactSafety(c: Pick<Contact, "sign_pk" | "box_pk">, mine: PublicKeys): string {
  return safetyNumber(contactKeys(c), mine);
}

// ---------------------------------------------------------------- state.json

export interface InboxEntry {
  from: string;
  relay: string;
  from_session: string | null;
  /** The sender's name of that session ("payments"), when the message named it. */
  from_session_name?: string;
  thread: string;
  hop: number;
  received_at: number;
  /** The last word that a session of this computer said to the sender about this message (a receipt): said again when the sender was closed. */
  last?: { state: string; at: number; why?: string; ask?: string };
}

export interface SessionState {
  last_seq: number;
  /** Envelope ids already handled (dedupe), id -> time. */
  seen: Record<string, number>;
  /** Recent peer messages, for reply(msg_id). */
  inbox: Record<string, InboxEntry>;
}

export interface PickList {
  at: number;
  /** The id of this list: a row is an answer to the list that it was shown with (pick.ts). */
  id?: string;
  /** The command of each row ("message sara/payments:"). */
  then: string[];
  /** The agent's own command made the list (not a line of the person). */
  agent?: true;
  /** The text that a row which ends with ":" sends ("Who gets "hi"?": the number alone sends it). */
  text?: string;
  /** The words that showed the list ("message", "share sara"): an old list names them. */
  show?: string;
  /** The words of each row, as the list showed them ("Ask first: another person. ..."). */
  labels?: string[];
  /** The question of the list, in one line ("How can sara use "shop"?"). */
  question?: string;
  /** A question with yes or no (yesno.ts): each row sends its words as they are ("no", "yes #AB12CD34"), never a number. */
  words?: true;
  /**
   * The first row of such a question, which runs nothing of peerlink: it closes the list ("Not yet: keep it waiting"), or
   * sends `prompt` to the agent as the person's own prompt (a coding task, "add stripe").
   */
  first?: { label: string; prompt?: string };
  /**
   * The agent's list of a share that the person's own prompt asked for (pick.ts savePicks): OpenCode's window offers its
   * rows for the arrow keys, and a row goes back as the person's own line. A number still takes none of it.
   */
  own?: true;
}

/** A file someone sent to one of this person's sessions. */
export interface FileIn {
  id: string;
  msg_id: string;
  from: string;
  from_name: string;
  session: string;
  name: string;
  size: number;
  type: string;
  manifest: import("@peerlink/protocol").FileManifest;
  received_at: number;
  state: "waiting" | "downloaded" | "refused" | "expired" | "failed";
  /** false: saved here, and the server does not know it yet. */
  told?: boolean;
  path?: string;
  note?: string;
  /** The file is a long message (a text over 64 KB): it downloads with no file question. */
  long_text?: boolean;
  /** The sender's session that sent it: a file between two sessions is fetched live from there (FileManifest.via). */
  from_session?: string;
}

/** A link between two sessions of the same person (see StateFile.links). */
export interface LocalLink {
  /** Endpoint ids: the session that sends with this link, and the session it reaches. */
  from: string;
  to: string;
  name: string;
  /** The agent that runs `to` (claude, codex, antigravity, opencode), when known. */
  agent?: string;
  at: number;
  /** Not linked by hand: one of my sessions on this computer, found by its name or by its agent ("codex"). */
  implicit?: true;
}

/** What a message shows that waited at the server before 0.3.0 (the update of the server dropped it). */
export const OLD_WAIT_NOTE = "not sent: it waited at the peerlink server, and the server keeps no waiting message since its update. Send it again if it still matters";

export interface StateFile {
  /** 1: the records of messages that waited at the server before 0.3.0 say that they were not sent (see updateState). */
  nothing_stored?: number;
  v: 1;
  /** Relays where this identity is registered. */
  relays: Record<string, { registered_at: number }>;
  /**
   * Invite links of another peerlink server that wait for the person's own yes (`peerlink yes <host>`, a line of its
   * own). At most 10 minutes; a yes counts only some seconds after the question (app.ts answerServer).
   */
  server_asks?: Array<{ host: string; link: string; at: number }>;
  /** The pass of my code at each server (pass.ts). */
  passes?: Record<string, string>;
  sessions: Record<string, SessionState>;
  /** Receiver budgets per sender key (contact code or hook:<name>). */
  budgets?: Record<string, { times: number[]; noticed_at: number }>;
  /** Messages kept back by the budget. */
  /** Events kept on this machine: over the receiver budget, or not pushed (the agent cannot receive). */
  held?: Array<{
    id: string;
    key: string;
    name: string;
    content: string;
    meta: Record<string, string>;
    at: number;
    why?: "budget" | "not_pushed";
    session?: string;
    /** The helper (process id) that took it: while it runs, another window of the project does not announce it too. */
    by?: number;
  }>;
  /**
   * Messages that the agent or the person was given, kept until that is sure: "line" until its turn starts (the
   * session may close first), "tool" until the turn that read it ends (Esc can stop the answer).
   */
  shown?: Array<NonNullable<StateFile["held"]>[number] & { via: "line" | "tool"; shown_at: number }>;
  /** Prompts (SHA-256 of their text) that an agent scheduled for later: such a prompt is never the person's typed line. */
  scheduled?: Array<{ h: string; at: number }>;
  /** Steps at the server that wait for a connection. */
  server_todo?: Array<{ code: string; op: "block" | "allow" | "forget" }>;
  /** "My keys changed" notices (made with the old keys) that did not go out yet. */
  /** (`sent`: it went out one time; it stays for 7 days, see app.ts sendKeyNotices.) */
  key_notices?: Array<{ code: string; env: Envelope; at: number; sent?: true }>;
  /**
   * The newest request for access and the newest answer to one, for each person, of the last 7 days, sealed as they went.
   * The server keeps no notice and does not say if the other person's helper took it: when that person was closed, the
   * server tells this computer at their next login ("again"), and the helper sends these again (app.ts, onAgain). The
   * same id arrives one time.
   */
  notices_out?: Array<{ code: string; op: string; env: Envelope; at: number }>;
  /** When a helper of this computer last sent everything again for a person (all open helpers hear the same call). */
  again_at?: Record<string, number>;
  /** Messages that the server passed on to a session not shared with their sender, refused here (for doctor). */
  refused_unshared?: { n: number; at: number; code: string };
  /** When the helpers of this computer last sent their kept notices again at a login (at most every 10 minutes). */
  notices_again_at?: number;
  /** Messages that were typed while there was no connection: sealed already, they go out at the next connection (session-app.ts). */
  waiting_out?: Array<{ env: Envelope; code: string; from: string; at: number }>;
  /**
   * Contact requests: the newest message of each person who is no contact yet, as it came (sealed). The server keeps none:
   * a request reaches a helper that is open, and waits here for the person's answer, at most 7 days.
   */
  contact_requests?: Array<{ env: Envelope; from: string; at: number }>;
  /** Messages this identity sent (newest last; see updateState for how many), each with its timeline, for message_status. */
  outgoing?: OutgoingRecord[];
  /** "invisible": this identity sends only "delivered" receipts (no queued, started or done). */
  share_status?: "contacts" | "invisible";
  /** When this person last changed share_status here (setStatusSharing): a login that started before it does not overwrite it. */
  share_status_at?: number;
  /** Sessions that ended while somebody could reach them (a closed further window): the server has their list still. */
  shares_ended?: string[];
  /** My username at the server: null for none yet; absent when the server has no usernames. */
  username?: string | null;
  /** sha256 of invite tokens this identity accepted (last 50), to say "you already accepted this link". */
  accepted_invites?: Array<{ h: string; code: string }>;
  /** Files received (0.2.0): waiting on the relay, downloaded to the quarantine folder, or refused. */
  files_in?: FileIn[];
  /** Files turned off by the receiver: for contacts (codes, all sessions) and for sessions (endpoint ids, everyone). */
  files_off?: { contacts: string[]; sessions: string[] };
  /** Files this person sent (newest last, max 500): written before the message goes, so an early answer finds them. */
  /**
   * Files this person sent. `live`: its encrypted copy is in the outbox on this computer (file-transfer.ts), for the receiver
   * to fetch from `session` while that session is open; `csize`: its size there. ("uploaded": not taken yet.)
   */
  files_sent?: Array<{ id: string; msg_id: string; name: string; size: number; to: string; to_name: string; state: "uploaded" | "downloaded" | "expired" | "refused"; note?: string; at: number; live?: true; session?: string; csize?: number }>;
  /** Invites this identity created: token hash -> the saved contact it is for (new keys; else null), the link secret, and the
   * session (endpoint id) it was made in: accepting it shares that session with the new contact. */
  invites: Record<string, { name: string | null; created: number; expires: number; secret?: string; endpoint?: string; agent?: string; used_local?: boolean; /** Taken back by its owner: whoever uses it is not connected. */ cancelled?: boolean; /** A helper connects the person now (time). */ claimed?: number; /** The session that used it. */ used_by?: string }>;
  /** Links between two sessions of this person (an own invite link accepted in another session):
   * `from` calls `to` by `name`. Each link is saved in both directions. Their messages go on this
   * computer (helper to helper, or a waiting file in run/), never through the relay; the receiver
   * writes its receipts into the sender's outgoing record here. */
  links?: LocalLink[];
  /** The connected chat apps with no keys (chat-store.ts): the id, the name, and when it connected. The Tab key and the bar read this file, and no key file. */
  chat_apps?: Array<{ id: string; name: string; at: number }>;
  /** The named chat apps that did not sign in yet: until when the link works, and the sessions that the person chose for them. */
  chat_waits?: Array<{ id: string; name: string; until: number; sessions: string[] }>;
  /** The usernames of my org that are no contact yet, as the last look at the org list saw them (the share list of a window). */
  colleagues?: { names: string[]; at: number };
  /** The last numbered list of each session (pick.ts): "peerlink 2: hello" takes a row of it. */
  picks?: Record<string, PickList>;
  /** The verified email (email.ts), in its masked form only ("s···@gmail.com"). `open`: the one that waits for its code. */
  email?: { hint?: string; open?: string };
  /** My org (org.ts): its mail domain and the masked form of the address that I checked. `open`: a code waits until then, and I am an individual until it is used. */
  org?: { domain: string; hint: string; since: number; open?: number };
  /** Sessions that contacts shared with this identity (encrypted control messages): who, endpoint id, name. */
  /**
   * Second addresses of sessions that their owners let open for me while their window is closed (a strong row there):
   * "<code>|<endpoint>" -> address. Never shown.
   */
  wake_to?: Record<string, string>;
  /** The number of the server's list "what other people share with me" that `reachable` was made from (app.ts, syncShared). */
  shared_rev?: number;
  reachable?: Array<{ code: string; endpoint: string; name: string; at: number; since?: number; /** The row that its owner chose for me there; none: the owner is asked first. */ access?: "read" | "always" | "me" }>;
  /** Access requests from contacts. They never enter a session; the owner answers with /peerlink requests. */
  requests_in?: Array<{ id: string; from: string; name: string; at: number; state: "pending" | "allowed" | "denied"; session_name?: string; /** Asked again within a day after a deny: only status and "requests" list it. */ quiet?: boolean }>;
  /** Access requests this identity sent, and the answer. */
  requests_out?: Array<{ to: string; name: string; at: number; state: "sent" | "allowed" | "denied" | "expired"; session_name?: string }>;
  /** Share, unshare and access answers that could not go out (offline, or the contact's keys changed): sent
   * at the next connection. Share and unshare then say what is true at that moment. */
  /** Share and unshare notices that went out: one that nobody took in 7 days goes again. */
  control_sent?: Array<{ id: string; code: string; op: "share" | "unshare"; endpoint: string; at: number }>;
  control_out?: Array<{ code: string; op: "share" | "unshare" | "access_answer"; endpoint?: string; name?: string; allowed?: boolean; at: number }>;
  /** Notices for the person that came while only a terminal command ran: the next session that starts shows them. */
  notices?: Array<{ text: string; at: number }>;
}

/** What happened to a sent message, in order. "done" means the turn ended, not that the work is done. */
export type TimelineState =
  | "waiting_connection"
  | "sent"
  | "waiting_open"
  | "delivered"
  | "queued"
  | "started"
  | "waiting_approval"
  | "done"
  | "replied"
  | "closed"
  | "lost"
  | "refused"
  | "expired";

export interface TimelineEntry {
  state: TimelineState;
  at: number;
  /** A short fixed note (for example why it was refused). Never message text. */
  note?: string;
  /** From the receipt: the message's place in the recipient's queue (1 = next). */
  pos?: number;
  /** From the receipt: about how many seconds until the recipient's session starts it. */
  eta_s?: number;
}

export interface OutgoingRecord {
  id: string;
  to: string;
  name: string;
  relay: string;
  session: string | null;
  /** The visible name of the session it went to, when known ("payments"). */
  session_name?: string;
  /** The sending session (endpoint id): a reply to this message may reach that session. */
  from?: string;
  /** WAKE: it went to the second address of a closed session (the owner's background service took it). */
  via_wake?: true;
  sent_at: number;
  /** Several recipients from one send share this id; each has its own record and timeline. */
  group?: string;
  /** How many answers to this message came into a session that is not shared with that person, or as data (access.ts). */
  answers?: number;
  /** The owner started this message in their own turn (it is no reply): a reply to it is what they asked for. */
  own?: true;
  timeline?: TimelineEntry[];
  /** Files sent with this message, each with its own state. */
  files?: Array<{ id: string; name: string; size: number; state: "uploaded" | "downloaded" | "expired" | "refused"; note?: string }>;
}

/** Add a state once (the first time it happens counts). Returns true when it is new. */
export function addToTimeline(o: OutgoingRecord, state: TimelineState, at: number, note?: string): boolean {
  o.timeline ??= [{ state: "sent", at: o.sent_at }];
  if (o.timeline.some((e) => e.state === state)) return false;
  // "Being read" that crossed with the answer (or comes from a computer with another clock) never shows as the newest state.
  const answer = state === "started" ? o.timeline.find((e) => e.state === "replied") : undefined;
  if (answer) at = Math.min(at, answer.at - 1);
  // Any later receipt, and a reply, mean the recipient's helper got it (its own receipt may be lost).
  if (["queued", "started", "waiting_approval", "done", "replied"].includes(state) && !o.timeline.some((e) => e.state === "delivered")) {
    o.timeline.push({ state: "delivered", at: Math.min(at, ...o.timeline.filter((e) => e.state !== "sent").map((e) => e.at), at) });
  }
  // A receipt that comes late but is older: "delivered" never shows after it.
  const got = o.timeline.find((e) => e.state === "delivered");
  if (got && got.at > at && ["queued", "started", "waiting_approval", "done", "replied"].includes(state)) got.at = at;
  o.timeline.push({ state, at, ...(note ? { note } : {}) });
  o.timeline.sort((a, b) => a.at - b.at);
  return true;
}

/** Save a session that a contact shared with me. Two sessions of one contact never have one name here ("web", "web-2"). */
export function addReachable(s: StateFile, code: string, endpoint: string, name: string): void {
  const before = (s.reachable ?? []).find((r) => r.code === code && r.endpoint === endpoint);
  const rest = (s.reachable ?? []).filter((r) => r !== before);
  const taken = new Set(rest.filter((r) => r.code === code).map((r) => r.name.toLowerCase()));
  let free = name;
  for (let i = 2; taken.has(free.toLowerCase()); i++) free = `${name}-${i}`;
  s.reachable = [...rest, { code, endpoint, name: free, at: Date.now(), since: before ? (before.since ?? before.at) : Date.now() }];
}

/** The note of a message that went to someone who has not accepted me yet. */
export const REQUEST_NOTE = "they have not accepted you yet: it waits as a contact request";

const emptyState = (): StateFile => ({ v: 1, relays: {}, sessions: {}, invites: {} });

export async function loadState(): Promise<StateFile> {
  const s = (await readJson<StateFile>(homeFile("state.json"))) ?? emptyState();
  s.relays ??= {};
  s.sessions ??= {};
  s.invites ??= {};
  return s;
}

const WEEK = 7 * 24 * 3600 * 1000;
/**
 * Dedupe window for envelope ids: an envelope lives at most 7 days (checkBinding refuses an older one), so the ids of the
 * opened ones are kept for 30 days (nothing-stored; more than the 8 days that INV-S6 needs), with no count limit: a server can
 * never push an id out of the list and replay it.
 */
const SEEN_MS = 30 * 24 * 3600 * 1000;

export async function updateState(fn: (s: StateFile) => void): Promise<StateFile> {
  return updateJson<StateFile>("state", emptyState, (s) => {
    s.relays ??= {};
    s.sessions ??= {};
    s.invites ??= {};
    fn(s);
    // Keep the file small.
    const now = Date.now();
    for (const sess of Object.values(s.sessions)) {
      for (const [id, t] of Object.entries(sess.seen)) if (now - t > SEEN_MS) delete sess.seen[id];
      // (No count: every id of the last 30 days stays. A message is taken only inside MAX_AGE_MS of its signed time (7 days),
      // so a copy that a bad server plays again is refused by its id inside that window and by its time after it. Before,
      // only the newest 2,000 stayed, and a copy that came after 2,000 newer messages was taken again. One list and one
      // rule, also for "an id is taken one time".)
      const inbox = Object.entries(sess.inbox).filter(([, e]) => now - e.received_at < WEEK);
      inbox.sort((a, b) => b[1].received_at - a[1].received_at);
      sess.inbox = Object.fromEntries(inbox.slice(0, 500));
    }
    for (const [h, inv] of Object.entries(s.invites)) if (inv.expires < now - WEEK) delete s.invites[h];
    // Nobody answered in 7 days: an access request ends on both sides, and the server deleted a contact request.
    if (s.requests_in) s.requests_in = s.requests_in.filter((r) => r.state !== "pending" || now - r.at < WEEK);
    if (s.contact_requests) s.contact_requests = s.contact_requests.filter((r) => now - r.at < WEEK);
    if (s.notices_out) s.notices_out = s.notices_out.filter((r) => now - r.at < WEEK);
    if (s.key_notices) s.key_notices = s.key_notices.filter((r) => now - r.at < WEEK);
    if (s.key_notices && !s.key_notices.length) delete s.key_notices;
    if (s.notices_out && !s.notices_out.length) delete s.notices_out;
    // Before 0.3.0 the server kept a message for a closed session ("waits for that session to open"). The server of 0.3.0
    // keeps none, and its update dropped what waited there: such a record never says "waits" again (one time, at the first
    // write of this version).
    if (!s.nothing_stored) {
      for (const o of s.outgoing ?? []) {
        const last = o.timeline?.at(-1)?.state;
        if ((last === "waiting_open" || last === "queued") && !o.timeline!.some((e) => e.state === "delivered")) addToTimeline(o, "refused", now, OLD_WAIT_NOTE);
      }
      s.nothing_stored = 1;
    }
    for (const r of s.requests_out ?? []) if (r.state === "sent" && now - r.at > WEEK) r.state = "expired";
    for (const o of s.outgoing ?? []) if (o.timeline?.length === 1 && o.timeline[0]!.note === REQUEST_NOTE && now - o.sent_at > WEEK) addToTimeline(o, "expired", now, "they did not accept your contact request in 7 days");
    if (s.outgoing) {
      // Not delivered in 7 days: expired. The relay says so too, but never to a sender on another relay.
      for (const o of s.outgoing) {
        const last = o.timeline?.at(-1)?.state;
        if ((last === "sent" || last === "waiting_open") && now - o.sent_at > WEEK + 3600_000) addToTimeline(o, "expired", o.sent_at + WEEK);
      }
      // The newest 200, and all of the last day (their answers may still reach this session), at most 1,000.
      const from = s.outgoing.length - 200;
      s.outgoing = s.outgoing.filter((o, i) => i >= from || now - o.sent_at < 24 * 3600_000).slice(-1000);
    }
  });
}

export function sessionState(s: StateFile, name: string): SessionState {
  s.sessions[name] ??= { last_seq: 0, seen: {}, inbox: {} };
  return s.sessions[name];
}
