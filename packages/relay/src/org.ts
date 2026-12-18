// An org, as one person's mailbox sees it (DESIGN-org). An account is Individual or Org: an org member checked a work mail
// address, and the accounts with a checked address at the same company domain see each other's usernames.
//
// THE RULES THAT EVERY LINE HERE KEEPS:
//   - The org list is a phone book, not a permission: nothing here opens a session, a share or a contact.
//   - An org field is only in the answers of org_get and org_list (and of the join itself), and only for the member itself.
//     No request takes another account's code and answers something that depends on that account's org.
//   - The relay keeps a keyed hash of the domain and of the address (HMAC with the Worker secret EMAIL_KEY), never the
//     domain or the address. NEVER log or throw an address, a domain of a person, or a code.
//   - Every answer before the mail depends on the kind of the domain and on the day's mails to it, never on its members.
//     "Full" and "3 accounts" are said only after the code: else anybody could test a domain or an address.
//
// A step that touches two objects has one order (as usernames have one):
//   join:   this mailbox checks the code and writes "pending"; the org's object writes the member row (the same row a
//           second time changes nothing); this mailbox writes "active". A stop in the middle leaves "pending": the next
//           org_get (or the same code again) asks the org's object and ends it one way or the other. No second mail.
//   leave:  the org's object deletes first, then this mailbox forgets. When the first step fails, nothing changed.
//   unregister: the org's delete must work before the mailbox deletes itself.
import { ab, emailHashInput, emailOf, leadingZeroBits, mailCodeOf, orgHashInput, orgWork, powInput, toHex, usernameOf, utf8, type Limits } from "@peerlink/protocol";
import { AGAIN_MS, CODE_MS, CODE_TRIES, KEY_VERSION, computerName, emailOn, sendMail } from "./email.ts";
import { LIST_RULE, domainKind, mailServers } from "./org-domains.ts";
import { LIST_PAGES, type JoinResult, type OrgAsk } from "./org-book.ts";
import { again, global, orgs } from "./shards.ts";
import { RelayError, hmacSha256, timingSafeEqual, utcDay, type Env } from "./util.ts";

const WORK_MS = 10 * 60_000;
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
/** Requests that the operator's sweep makes in one step. */
const SWEEP_SHARDS = 8;

/** What this mailbox knows of its own org. "proved": the code was right, and the address has all its accounts: for the life of the code, this account can remove one of them and then joins. */
interface Mine {
  id: string;
  state: "pending" | "active" | "proved";
  /** The keyed hashes of the address, only until the member row is written. */
  exact?: string;
  base?: string;
  /** Until then, the same code a second time gets the same answer (a lost answer). */
  until?: number;
  used?: string;
}

/** The part of the mailbox that this file needs. */
export interface OrgHost {
  sql: SqlStorage;
  env: Env;
  limits: Limits;
  code(): string;
  username(): string | null;
  /** An old code goes away (email.ts keeps the purpose of the ended one). */
  purge(): void;
}

type Args = Record<string, unknown>;
/**
 * The org mails of this account that nobody answered (DESIGN-org, "after the audit"): how many, the last one, and what the
 * right code gives back (the keyed hash of the mailbox for the count of mails, the hashed networks of that day). Keyed
 * hashes and numbers only; gone after a right code, and 7 days after the last mail.
 */
interface Unanswered {
  n: number;
  last: number;
  /** The keyed hash (exact) of the address of the last one: a "new" for it is no new unanswered mail. */
  addr: string;
  to: string;
  net: string;
  day: string;
}
interface CodeRow extends Record<string, SqlStorageValue> {
  exact: string;
  base: string;
  hash: string;
  tries: number;
  until: number;
  sent: number;
  org: string;
}

/** The mail with an org code: what it is for, and no link. */
export function orgMail(code: string, computer: string): { subject: string; text: string } {
  const shown = `${code.slice(0, 4)} ${code.slice(4)}`;
  return {
    subject: `${shown} is your peerlink code`,
    text: [
      `Your code: ${shown}`,
      `It works for 15 minutes, only on the computer where you asked for it.\nYou asked for: joining the org of this address's domain in peerlink${computer ? `, on the computer "${computer}"` : ""}. Then the accounts with a checked address at the same domain see your username.`,
      "Do not give this code to anybody. Nobody from peerlink asks for it.\nNot you? Do nothing. Without the computer that asked, the code opens nothing.",
    ].join("\n\n"),
  };
}

/** The two columns that say what an open code is for. A mailbox from before gets them here (a real ALTER TABLE), one time. */
export function codeColumns(sql: SqlStorage): void {
  if (sql.exec("SELECT 1 FROM pragma_table_info('mail_code') WHERE name = 'purpose'").toArray().length) return;
  sql.exec("ALTER TABLE mail_code ADD COLUMN purpose TEXT NOT NULL DEFAULT 'email'");
  sql.exec("ALTER TABLE mail_code ADD COLUMN org TEXT");
}

/** The TXT records of a name, or null for no answer. Only the name leaves the relay. */
export async function txtRecords(name: string): Promise<string[] | null> {
  try {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(3000) });
    const j = (await r.json()) as { Status?: number; Answer?: Array<{ type: number; data: string }> };
    if (j.Status !== 0 && j.Status !== 3) return null;
    // A long record comes in parts, each in quotes.
    return (j.Answer ?? []).filter((a) => a.type === 16).map((a) => String(a.data).replace(/"\s+"/g, "").replace(/^"|"$/g, ""));
  } catch {
    return null;
  }
}

export class OrgDesk {
  constructor(private box: OrgHost) {}

  private get sql() {
    return this.box.sql;
  }
  private get env() {
    return this.box.env;
  }
  private get limits() {
    return this.box.limits;
  }

  private off(): RelayError {
    return new RelayError(501, "email_off", "this peerlink server has no orgs");
  }

  /** Orgs need mail and the secret key. Another key than the one that made the saved hashes: off, and the log says so. */
  private async need(): Promise<void> {
    if (!emailOn(this.env, this.limits)) throw this.off();
    if (!(await global(this.env).emailKey(toHex(await hmacSha256(this.env.EMAIL_KEY!, emailHashInput("check", "")))))) {
      console.error("EMAIL_KEY is not the key that made the saved hashes: orgs and the verified email are off until the old key is back");
      throw this.off();
    }
  }

  private async hash(kind: "domain" | "exact" | "base" | "proof", value: string): Promise<string> {
    return toHex(await hmacSha256(this.env.EMAIL_KEY!, orgHashInput(kind, value)));
  }

  private book(id: string) {
    return orgs(this.env, id);
  }
  private ask(id: string, a: OrgAsk): Promise<unknown> {
    return Promise.resolve(this.book(id).org(a));
  }

  // ------------------------------------------------------------------ this mailbox's own row

  private mine(): Mine | null {
    const v = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'org'").toArray()[0]?.v;
    if (!v) return null;
    try {
      const m = JSON.parse(v) as Mine;
      return typeof m.id === "string" && /^(?:pending|active|proved)$/.test(m.state) ? m : null;
    } catch {
      return null;
    }
  }
  private save(m: Mine): void {
    this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('org', ?)", JSON.stringify(m));
  }
  private forget(): void {
    this.sql.exec("DELETE FROM meta WHERE k = 'org'");
  }

  /** The row without what is over: a proof of 15 minutes ago, and the mark of a used code. */
  private fresh(): Mine | null {
    const m = this.mine();
    if (!m || !m.until || m.until > Date.now()) return m;
    if (m.state === "proved") return this.forget(), null;
    if (m.state === "active" && m.used) this.save({ id: m.id, state: "active" });
    return m;
  }

  /** The org of this account when it is a member now, else null. For the one check of a first notice (mailbox.ts, deliver): no other object is asked. */
  activeId(): string | null {
    const m = this.mine();
    return m?.state === "active" ? m.id : null;
  }

  /** Another object of this relay took this account off the list (an account of the same address, or the operator). */
  forgotten(id: string): void {
    if (this.mine()?.id === id) this.forget();
  }

  /** A number of this account for one UTC day, in its own mailbox: checked before any other object is asked. */
  private today(kind: string, max: number, add = true): boolean {
    const k = `${kind}:${utcDay()}`;
    const n = this.sql.exec<{ n: number }>("SELECT n FROM counters WHERE k = ?", k).toArray()[0]?.n ?? 0;
    if (n >= max) return false;
    if (add) this.sql.exec("INSERT INTO counters (k, n, exp) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = n + 1", k, Date.now() + 2 * DAY_MS);
    return true;
  }

  // ------------------------------------------------------------------ the code

  private row(): CodeRow | null {
    return this.sql.exec<CodeRow>("SELECT exact, base, hash, tries, until, sent, org FROM mail_code WHERE id = 1 AND purpose = 'org'").toArray()[0] ?? null;
  }
  private clearCode(): void {
    this.sql.exec("DELETE FROM mail_code");
    this.sql.exec("DELETE FROM meta WHERE k = 'mail_ended'");
  }

  /** Is the code that the person types now an org code? (One open code at a time: the newest mail decides.) */
  takesCode(): boolean {
    this.box.purge();
    if (this.row()) return true;
    if (this.sql.exec("SELECT 1 FROM mail_code WHERE id = 1").toArray().length) return false;
    const ended = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'mail_ended'").toArray()[0]?.v;
    if (ended) return ended === "org";
    // No open code: the same org code a second time (the first answer was lost), or the end of a join that stopped in the middle.
    const m = this.fresh();
    return Boolean(m && (m.state === "pending" || m.used));
  }

  private busy = false;

  /**
   * Send a code to a work mail address. One answer for every case that depends on the address ("it comes when this address
   * can be used"). By the domain only: org_public, org_school, org_domain_limit.
   */
  async start(args: Args, net: string): Promise<{ ok: true; until: number; from: string }> {
    // Two windows in the same second: one mail.
    if (this.busy) throw new RelayError(429, "code_wait", String(AGAIN_MS / 1000));
    this.busy = true;
    try {
      return await this.send(args, net);
    } finally {
      this.busy = false;
    }
  }

  private async send(args: Args, net: string): Promise<{ ok: true; until: number; from: string }> {
    if (!emailOn(this.env, this.limits)) throw this.off();
    const me = this.box.code();
    if (!this.box.username()) throw new RelayError(409, "need_username", "choose a username first");
    const a = emailOf(args.address);
    if (!a) throw new RelayError(400, "bad_address", "this is not a mail address");
    // Filter 1, with no request to anybody.
    const kind = domainKind(a.domain);
    if (kind === "disposable") throw new RelayError(400, "public_mailbox", "everybody can open this mailbox");
    if (kind === "public") throw new RelayError(400, "org_public", "a public mail service is never an org");
    if (kind === "school") throw new RelayError(400, "org_school", "a school or university has too many people for one list");
    const id = await this.hash("domain", a.domain);
    // One org for one account.
    const mine = this.fresh();
    if (mine?.state === "active") throw mine.id === id ? new RelayError(409, "org_same", "you are in this org already") : new RelayError(409, "org_other", "leave your org first");
    const ts = Number(args.ts);
    const now = Date.now();
    const l = this.limits;
    // The work of the request, in bits (-1: none, or not for this address and moment).
    const bits = await this.workOf(me, a.exact, ts, args.nonce, now);
    if (bits < l.mailPowBits) throw new RelayError(400, "work_needed", String(l.mailPowBits));
    const last = this.sql.exec<{ sent: number }>("SELECT sent FROM mail_code WHERE id = 1").toArray()[0];
    if (last && now - last.sent < AGAIN_MS) throw new RelayError(429, "code_wait", String(Math.ceil((last.sent + AGAIN_MS - now) / 1000)));
    // The org mails of this account that nobody answered: more work for each, a wait of an hour before the last one, then no
    // org mail for 7 days. A "new" for the same address is no new one. (In its own mailbox: no other object is asked.)
    const exact = await this.hash("exact", a.exact);
    const u = this.unanswered(now);
    const prior = !u ? 0 : u.addr === exact ? u.n - 1 : u.n;
    if (u && prior >= l.orgUnansweredPerCode) throw new RelayError(429, "org_wait", String(u.last + WEEK_MS));
    if (u && u.addr !== exact && prior >= l.orgUnansweredPerCode - 1 && now - u.last < HOUR_MS) throw new RelayError(429, "org_wait", String(u.last + HOUR_MS));
    const need = l.mailPowBits + Math.min(prior, 2);
    if (bits < need) throw new RelayError(400, "work_needed", String(need));
    // From here on other objects and the DNS are asked: this account has a number for that, counted in its own mailbox.
    if (!this.today("org-start", l.mailsPerCodeDay * 2)) throw new RelayError(429, "mail_limit", "you asked for many codes today");
    await this.need();
    // Filter 2: the mail server. No answer: no join now (for the mail of a username no answer counts as yes; here that
    // would skip this filter).
    const dns = await mailServers(a.domain);
    if (dns === null) throw new RelayError(502, "mail_down", "the DNS gave no answer");
    if (!dns.takes) throw new RelayError(400, "no_mail_there", "this domain gets no mail");
    if (dns.consumer) throw new RelayError(400, "org_public", "a public mail service is never an org");
    // The limits of the relay, of the network and of the mailbox (org-mail.ts), then the day's mails to this domain. (The
    // mailbox hash of the username's mail: so "peerlink email" and "peerlink org" share the number of mails to one mailbox.)
    const to = toHex(await hmacSha256(this.env.EMAIL_KEY!, emailHashInput("base", a.base)));
    const dir = global(this.env);
    const may = await dir.orgMailReserve(me, to, net, { work: bits, need, cleanAccount: !u });
    if (may.r === "work") throw new RelayError(400, "work_needed", String(may.bits));
    if (may.r === "budget") throw new RelayError(429, "mail_budget", "this server cannot send more mail today");
    if (may.r === "code" || may.r === "network") throw new RelayError(429, "mail_limit", may.r === "code" ? "you asked for many codes today" : "many codes were asked from this network today");
    // This mailbox got many mails, or never answered one: the same steps, with a code that nobody can know, and no mail.
    const real = may.r === "ok";
    const refund = () => Promise.resolve(dir.orgMailRefund(me, to, net, real)).catch(() => {});
    const domain = await Promise.resolve(this.ask(id, { op: "mail", org: id, kept: may.kept, clean: may.clean })).catch(async (e: unknown) => {
      await refund();
      throw e;
    });
    if (domain !== "ok") {
      await refund();
      if (domain === "work") throw new RelayError(400, "work_needed", String(l.mailPowBits + l.orgKeptWorkBits));
      throw new RelayError(429, "org_domain_limit", "many mails went to this domain today");
    }
    const giveBack = () => this.ask(id, { op: "mail_back", org: id }).catch(() => {});
    // (No mail goes to the domain: it keeps its place of the day.)
    if (!real) await giveBack();
    const code = [...crypto.getRandomValues(new Uint32Array(8))].map((n) => n % 10).join("");
    const until = now + CODE_MS;
    const hash = toHex(await hmacSha256(this.env.EMAIL_KEY!, emailHashInput("code", `${me}\n${real ? code : crypto.randomUUID()}`)));
    const base = await this.hash("base", a.base);
    this.clearCode();
    this.sql.exec("INSERT INTO mail_code (id, exact, base, hash, tries, until, sent, old_enc, purpose, org) VALUES (1, ?, ?, ?, ?, ?, ?, NULL, 'org', ?)", exact, base, hash, CODE_TRIES, until, now, id);
    this.noteSent({ n: u && u.addr === exact ? u.n : (u?.n ?? 0) + 1, last: now, addr: exact, to, net, day: utcDay() });
    if (!real) {
      await new Promise((r) => setTimeout(r, 200 + Math.random() * 600));
      return { ok: true, until, from: this.env.MAIL_FROM! };
    }
    const mail = orgMail(code, computerName(args.computer));
    const sent = await sendMail(this.env, a.exact, mail.subject, mail.text);
    if (sent !== "sent") {
      // Nothing half done: no code is open. When the mail company did not work, this try does not count. (An address that
      // does not exist counts: bounces cost money and the good name of the sender, and nobody answers it.)
      this.sql.exec("DELETE FROM mail_code WHERE hash = ?", hash);
      if (sent === "down") {
        await refund();
        await giveBack();
        this.noteSent(u);
      }
      throw sent === "down" ? new RelayError(502, "mail_down", "the mail could not be sent") : new RelayError(400, "no_mail_there", "mail to this address does not arrive");
    }
    return { ok: true, until, from: this.env.MAIL_FROM! };
  }

  /** The bits of work of an org request (-1: no work, or work for another address or moment). */
  private async workOf(me: string, exact: string, ts: number, nonce: unknown, now: number): Promise<number> {
    if (!Number.isFinite(ts) || Math.abs(now - ts) > WORK_MS || typeof nonce !== "string" || nonce.length > 64) return -1;
    return leadingZeroBits(new Uint8Array(await crypto.subtle.digest("SHA-256", ab(powInput(orgWork(me, exact, ts), nonce)))));
  }

  /** This account's org mails that nobody answered, or null (none, or the last one is more than 7 days old). */
  private unanswered(now = Date.now()): Unanswered | null {
    const v = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'org_open'").toArray()[0]?.v;
    if (!v) return null;
    try {
      const u = JSON.parse(v) as Unanswered;
      if (Number.isFinite(u.n) && Number.isFinite(u.last) && now - u.last < WEEK_MS) return u;
    } catch {
      /* a broken row: none */
    }
    this.sql.exec("DELETE FROM meta WHERE k = 'org_open'");
    return null;
  }
  private noteSent(u: Unanswered | null): void {
    if (u) this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('org_open', ?)", JSON.stringify(u));
    else this.sql.exec("DELETE FROM meta WHERE k = 'org_open'");
  }

  /** The right code: the mailbox answered, the network gets its place back, and this account has no unanswered mail. */
  private async answered(): Promise<void> {
    const u = this.unanswered();
    this.noteSent(null);
    if (u) await Promise.resolve(global(this.env).orgMailAnswered(u.to, u.net, u.day)).catch(() => {});
  }

  /** The 8 digits of an org mail. Only in the mailbox of the computer that asked. */
  async code(args: Args): Promise<{ org: { names: string[]; others: number; managed_by: string | null } }> {
    await this.need();
    const me = this.box.code();
    const typed = mailCodeOf(args.code);
    this.box.purge();
    const r = this.row();
    if (!r) {
      const m = this.fresh();
      // The join stopped in the middle: it ends now, with no second mail.
      if (m?.state === "pending") return this.finish(m);
      // The same code a second time (the first answer was lost): the same answer, and no try is lost.
      if (m?.used && typed && timingSafeEqual(utf8(await this.codeHash(me, typed)), utf8(m.used))) {
        if (m.state === "proved") return this.finish({ ...m, state: "pending" });
        const info = (await this.ask(m.id, { op: "joined", org: m.id, code: me })) as Extract<JoinResult, { r: "ok" }> | null;
        if (info) return { org: { names: info.names, others: info.others, managed_by: info.managed_by } };
      }
      const ended = this.sql.exec("SELECT 1 FROM meta WHERE k = 'mail_ended'").toArray().length > 0;
      // ("org": the line for a new code is the org line.)
      throw ended ? new RelayError(409, "code_old", "org: the code is older than 15 minutes") : new RelayError(404, "no_code", "there is no open code");
    }
    if (!typed) throw new RelayError(400, "bad_request", "a code has 8 digits");
    // Counted before the compare: two tries at the same moment are two tries.
    const left = r.tries - 1;
    const dead = (): RelayError => {
      this.clearCode();
      this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('mail_ended', 'org')");
      return new RelayError(409, "code_dead", "org: too many tries");
    };
    if (left < 0) throw dead();
    this.sql.exec("UPDATE mail_code SET tries = ? WHERE hash = ?", left, r.hash);
    if (!timingSafeEqual(utf8(await this.codeHash(me, typed)), utf8(r.hash))) {
      if (left > 0) throw new RelayError(409, "code_wrong", String(left));
      throw dead();
    }
    // The code is used: it opens nothing a second time. From here on this mailbox knows "pending".
    await this.answered();
    const mine: Mine = { id: r.org, state: "pending", exact: r.exact, base: r.base, until: r.until, used: r.hash };
    this.save(mine);
    this.clearCode();
    return this.finish(mine);
  }

  private async codeHash(me: string, typed: string): Promise<string> {
    return toHex(await hmacSha256(this.env.EMAIL_KEY!, emailHashInput("code", `${me}\n${typed}`)));
  }

  /** The second and third step of a join. A failure of the org's object leaves "pending" (and throws): the next question ends it. */
  private async finish(m: Mine): Promise<{ org: { names: string[]; others: number; managed_by: string | null } }> {
    const me = this.box.code();
    const name = this.box.username();
    if (!name || !m.exact || !m.base) {
      this.forget();
      throw new RelayError(409, "need_username", "choose a username first");
    }
    const r = (await this.ask(m.id, { op: "join", org: m.id, code: me, name, exact: m.exact, base: m.base, key_version: KEY_VERSION, list_rule: LIST_RULE })) as JoinResult;
    if (r.r === "ok") {
      this.save({ id: m.id, state: "active", ...(m.used && m.until ? { used: m.used, until: m.until } : {}) });
      return { org: { names: r.names, others: r.others, managed_by: r.managed_by } };
    }
    if (r.r === "address_full") {
      // This account just proved the same address: for the life of the code it can take one of the others off the list
      // (leave, with a name), and then it joins with no second mail. So three lost computers never lock an address out.
      this.save({ ...m, state: "proved" });
      throw new RelayError(409, "org_address_full", r.names.join(","));
    }
    this.forget();
    if (r.r === "full_new") throw new RelayError(409, "org_full_new", `${this.limits.orgJoinsPer30Days} ${r.next}`);
    throw r.r === "paused" ? new RelayError(409, "org_paused", "this org is paused") : new RelayError(409, "org_full", String(this.limits.orgOpenPeople));
  }

  // ------------------------------------------------------------------ the member's questions

  /** The domain as the helper sends it when the relay asked for it. It counts only when it is the domain of this member's own org. */
  private async fits(m: Mine, domain: unknown): Promise<string | null> {
    const a = typeof domain === "string" ? emailOf(`a@${domain}`) : null;
    return a && (await this.hash("domain", a.domain)) === m.id ? a.domain : null;
  }

  /**
   * The look at the domain that is due: the list of public domains (it may be newer than the org), then the mail server.
   * A domain that is public now pauses the org (its rows stay), and the operator gets an alert with the domain. No DNS
   * answer: the org stays as it is.
   */
  private async recheck(m: Mine, domain: string): Promise<void> {
    let isPublic = domainKind(domain) !== null;
    if (!isPublic) {
      const dns = await mailServers(domain);
      if (dns === null) return;
      isPublic = dns.consumer;
    }
    const r = (await this.ask(m.id, { op: "checked", org: m.id, list_rule: LIST_RULE, public: isPublic })) as { now: boolean };
    if (r.now) await this.tellOperator("org_paused", `The org of ${domain} is paused: its domain is a public mail service now (a newer list, or its mail server). Its rows stay. To open it again: peerlink operator org open ${domain}`, { domain }, m.id);
    if (isPublic) return;
    // A proof by the company (org_prove) holds while its DNS record is there.
    const info = (await this.ask(m.id, { op: "get", org: m.id, code: this.box.code(), list_rule: 0, quiet: true })) as { proved?: boolean };
    if (info.proved) {
      const txt = await txtRecords(`_peerlink.${domain}`);
      if (txt !== null && !txt.includes(await this.proofValue(domain))) await this.ask(m.id, { op: "prove", org: m.id, proved: false });
    }
  }

  /**
   * The alert goes to an open helper of the operator, and nothing keeps it (it names the domain). The Worker's log never
   * gets a domain: when no operator got the alert, the log names the keyed id of the org only.
   */
  private async tellOperator(event: string, text: string, data: Record<string, string | number>, id: string): Promise<void> {
    const operator = this.env.OPERATOR_CODE ?? "";
    const told = operator !== "" && (await Promise.resolve(this.env.MAILBOX.getByName(operator).operatorNotice(event, text, data)).catch(() => false));
    if (!told) console.warn(`an org was paused (${event}): its domain is a public mail service now. No operator got the alert, so the domain is not known here: set OPERATOR_CODE. Org id: ${id}`);
  }

  /** One question to the org's object, for the member itself. `{ recheck: true }`: the helper asks again with the domain. */
  private async member(op: "get" | "list", args: Args): Promise<Record<string, unknown>> {
    let m = this.fresh();
    // No row here: the answer of every account that is in no org, with no other object asked.
    if (!m || m.state === "proved") return { org: false };
    if (m.state === "pending") {
      try {
        await this.finish(m);
      } catch (e) {
        // (Full, paused, the address has its accounts: it ended the other way. An object that does not answer: the error.)
        if (!(e instanceof RelayError)) throw e;
        return { org: false };
      }
      m = this.fresh()!;
    }
    const me = this.box.code();
    const q = (quiet: boolean): Promise<unknown> =>
      this.ask(m.id, op === "get" ? { op: "get", org: m.id, code: me, list_rule: LIST_RULE, quiet } : { op: "list", org: m.id, code: me, list_rule: LIST_RULE, quiet, ...(typeof args.after === "string" && args.after.length <= 40 ? { after: args.after } : {}) });
    let r = (await q(false)) as Record<string, unknown>;
    if (r.recheck === true) {
      if (args.domain === undefined) return { recheck: true };
      const domain = await this.fits(m, args.domain);
      // A domain that does not fit the row: the answer of a stranger.
      if (!domain) return { org: false };
      await this.recheck(m, domain);
      r = (await q(true)) as Record<string, unknown>;
    } else if (args.domain !== undefined && !(await this.fits(m, args.domain))) return { org: false };
    // The member row is gone (a leave whose answer was lost, another account or the operator removed it).
    if (r.org === false) this.forget();
    return r;
  }

  get(args: Args): Promise<Record<string, unknown>> {
    return this.member("get", args);
  }

  /**
   * The list. A look is two object requests for each page of 100: an account has a number of looks for one day, counted here
   * first. A look is its first page; the next pages of a long list (`after`) have their own number, LIST_PAGES for each look
   * of the day, so a list of more than 1,000 members ends (ORG-121). A look for a notice of a colleague (`for: "notice"`) has
   * its own numbers: a colleague's notices never use up the person's own looks.
   */
  async list(args: Args): Promise<Record<string, unknown>> {
    const notice = args.for === "notice";
    const [look, max] = notice ? ["org-list-notice", this.limits.orgListsPerCodeDay * 2] : ["org-list", this.limits.orgListsPerCodeDay];
    const next = typeof args.after === "string" && args.after !== "";
    const [kind, most] = next ? [`${look}-page`, max * LIST_PAGES] : [look, max];
    if (this.activeId() && !this.today(kind, most, false)) throw new RelayError(429, "org_list_limit", String(max));
    const r = await this.member("list", args);
    // Stored of a look: this one number (and one for its next pages). Nothing about what was shown.
    if (r.org === true) this.today(kind, Infinity);
    return r;
  }

  /**
   * Leave the org (no name), or take another account of the own mail address off the list (a lost computer). Leaving needs
   * no mail: it works on a relay that sends none any more.
   */
  async leave(args: Args): Promise<Record<string, unknown>> {
    const m = this.fresh();
    const me = this.box.code();
    const name = args.name === undefined ? null : usernameOf(args.name);
    if (args.name !== undefined && !name) throw new RelayError(400, "bad_request", "name must be a username");
    if (name && name !== this.box.username()) {
      const no = new RelayError(403, "org_not_yours", "this is not an account of your mail address");
      if (!m || m.state === "pending") throw no;
      const base = m.state === "proved" ? m.base : ((await this.ask(m.id, { op: "base", org: m.id, code: me })) as string | null);
      if (!base) throw no;
      const r = (await this.ask(m.id, { op: "remove", org: m.id, base, name })) as { r: "ok"; code: string } | { r: "not_yours" };
      if (r.r !== "ok") throw no;
      // (The org's object first. That account's own mailbox forgets it now, or at its next question.)
      await Promise.resolve(this.env.MAILBOX.getByName(r.code).orgForgotten(m.id)).catch(() => {});
      if (m.state !== "proved") return { ok: true, removed: name };
      const joined = await this.finish({ ...m, state: "pending" });
      return { ok: true, removed: name, joined: joined.org };
    }
    if (!m || m.state === "proved") {
      this.forget();
      return { ok: true, was: false };
    }
    await again(() => this.ask(m.id, { op: "leave", org: m.id, code: me }));
    this.forget();
    return { ok: true, was: true };
  }

  /** `peerlink uninstall`: the member row goes before the account. When the org's object does not answer, the uninstall fails and says so. */
  async gone(): Promise<void> {
    const m = this.mine();
    if (!m || m.state === "proved") return;
    await again(() => this.ask(m.id, { op: "leave", org: m.id, code: this.box.code() }));
  }

  // ------------------------------------------------------------------ the proof by the company (a DNS record)

  private async proofValue(domain: string): Promise<string> {
    return `peerlink-org=${(await this.hash("proof", domain)).slice(0, 40)}`;
  }

  /**
   * The company proves its domain: it adds one TXT record that only this relay could name. A member asks for the record and
   * for the check. The proof lifts the limit of mailboxes; it is no admin and no payment. Nothing is stored for the question:
   * the value is made from the domain with the relay's secret key.
   */
  async prove(args: Args): Promise<Record<string, unknown>> {
    const m = this.fresh();
    if (m?.state !== "active") throw new RelayError(409, "org_none", "you are in no org");
    const domain = await this.fits(m, args.domain);
    if (!domain) throw new RelayError(409, "org_none", "this is not the domain of your org");
    if (!this.today("org-prove", this.limits.orgListsPerCodeDay)) throw new RelayError(429, "org_list_limit", String(this.limits.orgListsPerCodeDay));
    const [name, value] = [`_peerlink.${domain}`, await this.proofValue(domain)];
    const txt = await txtRecords(name);
    if (txt === null) throw new RelayError(502, "dns_down", "the DNS gave no answer");
    if (!txt.includes(value)) return { proved: false, name, value };
    await this.ask(m.id, { op: "prove", org: m.id, proved: true });
    return { proved: true };
  }

  // ------------------------------------------------------------------ the operator

  /** org_close, org_open, org_reset, org_remove (a domain), org_sweep. Only the operator's own code (mailbox.ts checks it). */
  async operator(op: string, args: Args): Promise<Record<string, unknown>> {
    if (op === "org_sweep") return this.sweep(args);
    if ((this.env.EMAIL_KEY ?? "").length < 32) throw this.off();
    const a = typeof args.domain === "string" ? emailOf(`a@${args.domain}`) : null;
    if (!a) throw new RelayError(400, "bad_request", "domain must be a mail domain");
    const id = await this.hash("domain", a.domain);
    const forgetAt = (code: string) => Promise.resolve(this.env.MAILBOX.getByName(code).orgForgotten(id)).catch(() => {});
    if (op === "org_close" || op === "org_open") {
      const r = (await this.ask(id, { op: "state", org: id, state: op === "org_close" ? "paused" : "open" })) as { changed: boolean; members: number };
      return { ok: true, changed: r.changed, members: r.members };
    }
    if (op === "org_reset") {
      const r = (await this.ask(id, { op: "reset", org: id })) as { codes: string[] };
      for (const c of r.codes) await forgetAt(c);
      return { ok: true, removed: r.codes.length };
    }
    if (op === "org_remove") {
      const name = usernameOf(args.name);
      if (!name) throw new RelayError(400, "bad_request", "name must be a username");
      const r = (await this.ask(id, { op: "remove_name", org: id, name })) as { code: string | null };
      if (r.code) await forgetAt(r.code);
      return { ok: true, removed: r.code ? 1 : 0 };
    }
    throw new RelayError(400, "bad_request", `unknown op ${op}`);
  }

  /**
   * Members whose account does not exist any more (the relay was rolled back and forward, and somebody uninstalled in
   * between). A few objects in each step: `next` is the place for the following one.
   */
  private async sweep(args: Args): Promise<Record<string, unknown>> {
    const from = Math.max(0, Math.min(255, Math.floor(Number(args.from) || 0)));
    let [checked, removed] = [0, 0];
    for (let i = from; i < Math.min(256, from + SWEEP_SHARDS); i++) {
      const shard = this.env.DIRECTORY.getByName(`o-${i.toString(16).padStart(2, "0")}`);
      let after: string | undefined;
      do {
        const page = (await shard.org({ op: "codes", ...(after ? { after } : {}) })) as { rows: Array<{ org: string; code: string }>; next?: string };
        const dead: Array<{ org: string; code: string }> = [];
        for (const r of page.rows) {
          checked += 1;
          if ((await Promise.resolve(this.env.MAILBOX.getByName(r.code).getKeys()).catch(() => undefined)) === null) dead.push(r);
        }
        if (dead.length) await shard.org({ op: "drop", rows: dead });
        removed += dead.length;
        after = page.next;
      } while (after);
    }
    return { ok: true, checked, removed, ...(from + SWEEP_SHARDS < 256 ? { next: from + SWEEP_SHARDS } : {}) };
  }
}
