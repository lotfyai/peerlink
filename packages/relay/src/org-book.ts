// The members of orgs, in the Directory objects o-00 .. o-ff (shards.ts): all members of one org are in one object, so a
// list is one request, and two people who join at the same moment are decided one after the other.
//
// What is kept (DESIGN-org, 8.1): the org's id (a keyed hash of its mail domain, never the domain), the code and the
// username of each member, two keyed hashes of the member's address (never the address), the day of joining, for 30 days
// a number for each day (mails to the domain), and for 30 days the keyed hash of each mailbox that joined (so a mailbox
// that leaves and comes back takes no new place). The number of mailboxes is counted from the rows each time: no stored
// number can go wrong.
//
// Nothing here trusts a client: every question comes from a mailbox of this relay (org.ts), which checked the signature
// of its own person and made the hashes itself.
import { openPartOf } from "@peerlink/protocol";
import { limitsFromEnv, utcDay, type Env } from "./util.ts";

const DAY_MS = 24 * 3600 * 1000;
/** A page of the list. */
export const LIST_PAGE = 100;
/** The pages of one look: a look is its first page, and the pages after it are counted apart (org.ts list), up to this many for each look of a day. */
export const LIST_PAGES = 50;
/** Names that a join gives back ("sara and ali see your username now"). */
const NAMES = 3;

export interface OrgMember {
  name: string;
  code: string;
  /** The same mail address as the one who asks. */
  same?: true;
}

export type OrgState = "open" | "paused";
/** What a member learns about its org. `managed_by`, `plan`: prepared for the paid extras; the free build gives null and "free". */
export interface OrgInfo {
  org: true;
  /** Other accounts in the list (never the number of mailboxes). */
  others: number;
  state: OrgState;
  plan: "free" | "paid";
  managed_by: string | null;
  /** The company proved its domain (a DNS record): the limit of mailboxes is lifted. */
  proved: boolean;
}

export type JoinResult =
  | { r: "ok"; names: string[]; others: number; managed_by: string | null }
  | { r: "full" }
  /** The places of new mailboxes in 30 days are used: the next one can join at `next` (ms). */
  | { r: "full_new"; next: number }
  | { r: "address_full"; names: string[] }
  | { r: "paused" };

export type OrgAsk =
  /** `kept`: a clean request with the work of a kept place; `clean`: a clean request (org-mail.ts). */
  | { op: "mail"; org: string; kept?: boolean; clean?: boolean }
  | { op: "mail_back"; org: string }
  | { op: "join"; org: string; code: string; name: string; exact: string; base: string; key_version: number; list_rule: number }
  | { op: "joined"; org: string; code: string }
  | { op: "get"; org: string; code: string; list_rule: number; quiet?: boolean }
  | { op: "list"; org: string; code: string; list_rule: number; quiet?: boolean; after?: string }
  | { op: "leave"; org: string; code: string }
  | { op: "remove"; org: string; base: string; name: string }
  | { op: "base"; org: string; code: string }
  | { op: "checked"; org: string; list_rule: number; public: boolean }
  | { op: "state"; org: string; state: OrgState }
  | { op: "prove"; org: string; proved: boolean }
  | { op: "reset"; org: string }
  | { op: "remove_name"; org: string; name: string }
  | { op: "codes"; after?: string }
  | { op: "drop"; rows: Array<{ org: string; code: string }> };

interface OrgRow extends Record<string, SqlStorageValue> {
  id: string;
  state: OrgState;
  checked: number;
  list_rule: number;
  plan: "free" | "paid";
  paid_by: string | null;
  proved_at: number;
}

export class OrgBook {
  private ready = false;

  constructor(
    private sql: SqlStorage,
    private env: Env,
    private shard: string,
  ) {}

  /** The tables, at the first question only: an object that never held an org stays empty. */
  private tables(): void {
    if (this.ready) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS orgs (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        checked INTEGER NOT NULL,
        list_rule INTEGER NOT NULL,
        plan TEXT NOT NULL DEFAULT 'free',
        paid_by TEXT,
        paid_until INTEGER NOT NULL DEFAULT 0,
        proved_at INTEGER NOT NULL DEFAULT 0,
        policy TEXT
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS org_members (
        org TEXT NOT NULL, code TEXT NOT NULL,
        name TEXT NOT NULL,
        exact TEXT NOT NULL, base TEXT NOT NULL,
        key_version INTEGER NOT NULL,
        since INTEGER NOT NULL,
        until INTEGER NOT NULL DEFAULT 0,
        role TEXT NOT NULL DEFAULT 'member',
        sig TEXT,
        PRIMARY KEY (org, code)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS org_members_base ON org_members (org, base);
      CREATE TABLE IF NOT EXISTS org_days (org TEXT NOT NULL, day TEXT NOT NULL, mails INTEGER NOT NULL, joins INTEGER NOT NULL, PRIMARY KEY (org, day)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS org_joined (org TEXT NOT NULL, base TEXT NOT NULL, day INTEGER NOT NULL, PRIMARY KEY (org, base)) WITHOUT ROWID;`);
    this.ready = true;
  }

  async run(a: OrgAsk): Promise<unknown> {
    // Only the objects o-..: a question that reached another object is a fault of this relay's code.
    if (!this.shard.startsWith("o-")) throw new Error("bad_request: this object holds no orgs");
    this.tables();
    switch (a.op) {
      case "mail":
        return this.mail(a.org, a.kept === true, a.clean === true);
      case "mail_back":
        return void this.sql.exec("UPDATE org_days SET mails = MAX(0, mails - 1) WHERE org = ? AND day = ?", a.org, utcDay());
      case "join":
        return this.join(a);
      case "joined":
        return this.joined(a.org, a.code);
      case "get":
        return this.get(a.org, a.code, a.quiet ? 0 : a.list_rule, a.quiet === true);
      case "list":
        return this.list(a.org, a.code, a.quiet ? 0 : a.list_rule, a.quiet === true, a.after);
      case "leave":
        return this.leave(a.org, a.code);
      case "remove":
        return this.remove(a.org, a.base, a.name);
      case "base":
        return this.member(a.org, a.code)?.base ?? null;
      case "checked":
        return this.checked(a.org, a.list_rule, a.public);
      case "state":
        return { changed: this.sql.exec("UPDATE orgs SET state = ? WHERE id = ? AND state != ?", a.state, a.org, a.state).rowsWritten > 0, members: this.count(a.org) };
      case "prove":
        return this.prove(a.org, a.proved);
      case "reset":
        return this.reset(a.org);
      case "remove_name":
        return this.removeName(a.org, a.name);
      case "codes":
        return this.codes(a.after);
      case "drop":
        for (const r of a.rows.slice(0, 500)) this.sql.exec("DELETE FROM org_members WHERE org = ? AND code = ?", r.org, r.code);
        return { ok: true };
    }
  }

  private get limits() {
    return limitsFromEnv(this.env);
  }

  private today(): number {
    return Math.floor(Date.now() / DAY_MS);
  }

  private row(org: string): OrgRow | null {
    return this.sql.exec<OrgRow>("SELECT id, state, checked, list_rule, plan, paid_by, proved_at FROM orgs WHERE id = ?", org).toArray()[0] ?? null;
  }

  /** Members whose time is over ("check the address again every N days", prepared): left out, and deleted at this read. */
  private expire(org: string): void {
    this.sql.exec("DELETE FROM org_members WHERE org = ? AND until > 0 AND until < ?", org, this.today());
  }

  private member(org: string, code: string): { name: string; base: string } | null {
    this.expire(org);
    return this.sql.exec<{ name: string; base: string }>("SELECT name, base FROM org_members WHERE org = ? AND code = ?", org, code).toArray()[0] ?? null;
  }

  private count(org: string): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM org_members WHERE org = ?", org).one().n;
  }

  /** The name of the admin of a paid org (prepared: the first payer manages the org). The free build has none. */
  private managedBy(o: OrgRow): string | null {
    if (o.plan !== "paid" || !o.paid_by) return null;
    return this.sql.exec<{ name: string }>("SELECT name FROM org_members WHERE org = ? AND code = ?", o.id, o.paid_by).toArray()[0]?.name ?? null;
  }

  private day(org: string, what: "mails" | "joins"): void {
    const day = utcDay();
    this.sql.exec(`INSERT INTO org_days (org, day, mails, joins) VALUES (?, ?, ?, ?) ON CONFLICT(org, day) DO UPDATE SET ${what} = ${what} + 1`, org, day, what === "mails" ? 1 : 0, what === "joins" ? 1 : 0);
    // Numbers only, and only as long as the limit of 30 days needs them.
    this.sql.exec("DELETE FROM org_days WHERE day < ?", utcDay(Date.now() - 31 * DAY_MS));
  }

  /**
   * One more mail to an address of this domain today. "limit": nobody fills the mailboxes of one company with our mails.
   * The last places of the day are kept for a clean request with more work ("work": the request is clean, and the work of
   * a kept place is missing), so outsiders cannot use up the day of a company. The answer depends on the day's mails to
   * the domain and on the request, never on the members of the domain (there may be none).
   */
  private mail(org: string, kept: boolean, clean: boolean): "ok" | "limit" | "work" {
    const l = this.limits;
    const n = this.sql.exec<{ mails: number }>("SELECT mails FROM org_days WHERE org = ? AND day = ?", org, utcDay()).toArray()[0]?.mails ?? 0;
    if (n >= l.orgMailsPerDomainDay) return "limit";
    if (n >= openPartOf(l.orgMailsPerDomainDay, l.orgKeptPercent) && !kept) return clean ? "work" : "limit";
    this.day(org, "mails");
    return "ok";
  }

  /**
   * The code from the mail was right. One step with no wait in it, so the last place goes to one person only. The same row
   * a second time changes nothing and gives the same answer (a lost answer, a request sent again).
   */
  private join(a: Extract<OrgAsk, { op: "join" }>): JoinResult {
    const l = this.limits;
    if (!this.row(a.org)) this.sql.exec("INSERT INTO orgs (id, state, checked, list_rule) VALUES (?, 'open', ?, ?)", a.org, this.today(), a.list_rule);
    const o = this.row(a.org)!;
    if (o.state === "paused") return { r: "paused" };
    this.expire(a.org);
    const done = (): JoinResult => this.joined(a.org, a.code)!;
    if (this.sql.exec("SELECT 1 FROM org_members WHERE org = ? AND code = ?", a.org, a.code).toArray().length) return done();
    // One mailbox ("omar+x@" is "omar@") carries a few accounts: one person has one account for each computer.
    const same = this.sql.exec<{ name: string }>("SELECT name FROM org_members WHERE org = ? AND base = ? ORDER BY since, name", a.org, a.base).toArray();
    if (same.length >= l.orgAccountsPerAddress) return { r: "address_full", names: same.map((x) => x.name) };
    if (!same.length) {
      // A new mailbox. With no proof by the company: a few at one time, and a few new ones in 30 days. So the worst case of a
      // public mail domain that no list has is a number, and a watcher there cannot see many people come and go. The 30
      // days count mailboxes, not joins: a mailbox that left and comes back takes no new place.
      const today = this.today();
      this.sql.exec("DELETE FROM org_joined WHERE org = ? AND day <= ?", a.org, today - 30);
      const back = this.sql.exec("SELECT 1 FROM org_joined WHERE org = ? AND base = ?", a.org, a.base).toArray().length > 0;
      if (!o.proved_at) {
        const boxes = this.sql.exec<{ n: number }>("SELECT COUNT(DISTINCT base) AS n FROM org_members WHERE org = ?", a.org).one().n;
        if (boxes >= l.orgOpenPeople) return { r: "full" };
        const recent = this.sql.exec<{ n: number; first: number | null }>("SELECT COUNT(*) AS n, MIN(day) AS first FROM org_joined WHERE org = ?", a.org).one();
        if (!back && recent.n >= l.orgJoinsPer30Days) return { r: "full_new", next: ((recent.first ?? today) + 30) * DAY_MS };
      }
      if (!back) this.sql.exec("INSERT INTO org_joined (org, base, day) VALUES (?, ?, ?)", a.org, a.base, today);
    }
    const until = l.orgRecheckDays > 0 ? this.today() + l.orgRecheckDays : 0;
    // "since" is the day, not the second: the row says less about when a person was awake.
    this.sql.exec("INSERT INTO org_members (org, code, name, exact, base, key_version, since, until) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", a.org, a.code, a.name, a.exact, a.base, a.key_version, this.today(), until);
    return done();
  }

  /** What a join answers, for an account that is in the list (the same code a second time); null: it is not. */
  private joined(org: string, code: string): JoinResult | null {
    const o = this.row(org);
    if (!o || !this.member(org, code)) return null;
    const others = this.sql.exec<{ name: string }>("SELECT name FROM org_members WHERE org = ? AND code != ? ORDER BY since DESC, name LIMIT ?", org, code, NAMES).toArray();
    return { r: "ok", names: others.map((x) => x.name), others: this.count(org) - 1, managed_by: this.managedBy(o) };
  }

  /** The list of public domains changed, or the daily look at the mail server is due: only then the domain travels. */
  private due(o: OrgRow, listRule: number, quiet: boolean): boolean {
    return !quiet && (o.list_rule < listRule || o.checked < this.today());
  }

  /** For the member itself. No row: `{ org: false }`, the answer of every account that is in no org. */
  private get(org: string, code: string, listRule: number, quiet: boolean): OrgInfo | { org: false } | { recheck: true } {
    const o = this.row(org);
    if (!o || !this.member(org, code)) return { org: false };
    return this.due(o, listRule, quiet) ? { recheck: true } : this.info(o);
  }

  private info(o: OrgRow): OrgInfo {
    return { org: true, others: Math.max(0, this.count(o.id) - 1), state: o.state, plan: o.plan, managed_by: this.managedBy(o), proved: o.proved_at > 0 };
  }

  /**
   * The list, for a member only (the proof is the member row). A row has the name, the code, and for an account of the same
   * mail address the mark `same`: nothing else leaves this object (no day, no hash, no number of mailboxes).
   */
  private list(org: string, code: string, listRule: number, quiet: boolean, after = ""): (OrgInfo & { members: OrgMember[]; next?: string }) | { org: false } | { recheck: true } {
    const o = this.row(org);
    const me = o ? this.member(org, code) : null;
    if (!o || !me) return { org: false };
    if (this.due(o, listRule, quiet)) return { recheck: true };
    // A paused org hides its list.
    if (o.state === "paused") return { ...this.info(o), members: [] };
    const rows = this.sql.exec<{ name: string; code: string; base: string }>("SELECT name, code, base FROM org_members WHERE org = ? AND code != ? AND name > ? ORDER BY name LIMIT ?", org, code, after, LIST_PAGE + 1).toArray();
    const page = rows.slice(0, LIST_PAGE);
    return { ...this.info(o), members: page.map((r) => ({ name: r.name, code: r.code, ...(r.base === me.base ? { same: true as const } : {}) })), ...(rows.length > LIST_PAGE ? { next: page.at(-1)!.name } : {}) };
  }

  private leave(org: string, code: string): { ok: true; was: boolean } {
    return { ok: true, was: this.sql.exec("DELETE FROM org_members WHERE org = ? AND code = ?", org, code).rowsWritten > 0 };
  }

  /** An account of the same mail address takes another one off the list (a lost computer). `base`: the address of the one who asks. */
  private remove(org: string, base: string, name: string): { r: "ok"; code: string } | { r: "not_yours" } {
    const hit = this.sql.exec<{ code: string }>("SELECT code FROM org_members WHERE org = ? AND name = ? AND base = ?", org, name, base).toArray()[0];
    // (No such name, and a name of another address: one answer, so nobody can test who is in the org.)
    if (!hit) return { r: "not_yours" };
    this.sql.exec("DELETE FROM org_members WHERE org = ? AND code = ?", org, hit.code);
    return { r: "ok", code: hit.code };
  }

  /** The look at the domain is done (the member's mailbox did it). A domain that is public now pauses the org: its rows stay. */
  private checked(org: string, listRule: number, isPublic: boolean): { paused: boolean; now: boolean } {
    const o = this.row(org);
    if (!o) return { paused: false, now: false };
    const now = isPublic && o.state !== "paused";
    this.sql.exec("UPDATE orgs SET checked = ?, list_rule = MAX(list_rule, ?), state = CASE WHEN ? THEN 'paused' ELSE state END WHERE id = ?", this.today(), listRule, isPublic ? 1 : 0, org);
    return { paused: isPublic || o.state === "paused", now };
  }

  /** The company proved its domain (org-proof.ts), or the proof is gone. The org's row is made when nobody joined yet. */
  private prove(org: string, proved: boolean): { ok: true } {
    if (!this.row(org)) this.sql.exec("INSERT INTO orgs (id, state, checked, list_rule) VALUES (?, 'open', ?, 0)", org, this.today());
    this.sql.exec("UPDATE orgs SET proved_at = ? WHERE id = ?", proved ? Date.now() : 0, org);
    return { ok: true };
  }

  /** The operator empties an org: all its rows go, and it is open again. The codes: their mailboxes forget the org too. */
  private reset(org: string): { codes: string[] } {
    const codes = this.sql.exec<{ code: string }>("SELECT code FROM org_members WHERE org = ?", org).toArray().map((r) => r.code);
    this.sql.exec("DELETE FROM org_members WHERE org = ?", org);
    this.sql.exec("DELETE FROM org_days WHERE org = ?", org);
    this.sql.exec("DELETE FROM org_joined WHERE org = ?", org);
    this.sql.exec("DELETE FROM orgs WHERE id = ?", org);
    return { codes };
  }

  private removeName(org: string, name: string): { code: string | null } {
    const hit = this.sql.exec<{ code: string }>("SELECT code FROM org_members WHERE org = ? AND name = ?", org, name).toArray()[0];
    if (hit) this.sql.exec("DELETE FROM org_members WHERE org = ? AND code = ?", org, hit.code);
    return { code: hit?.code ?? null };
  }

  /** For the operator's sweep: the members of this object, in pages. */
  private codes(after = ""): { rows: Array<{ org: string; code: string }>; next?: string } {
    const [org = "", code = ""] = after.split(" ");
    const rows = this.sql.exec<{ org: string; code: string }>("SELECT org, code FROM org_members WHERE (org, code) > (?, ?) ORDER BY org, code LIMIT 201", org, code).toArray();
    const page = rows.slice(0, 200);
    return { rows: page, ...(rows.length > 200 ? { next: `${page.at(-1)!.org} ${page.at(-1)!.code}` } : {}) };
  }
}
