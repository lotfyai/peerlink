// The org mails of the whole relay, in the object "global" (directory.ts gives it its counters). DESIGN-org, "after the
// audit": an outsider must not be able to use up the org mails of a company, or of the relay, every day and cheaply, and
// the same real inboxes must not get our mails again and again.
//
//   - A mailbox that never answered an org code gets at most `orgMailsPerNewAddressWeek` org mails in 7 days (the first one
//     and one "new"). A mailbox that answered in the last 90 days has the limits of every mail (3 an hour, 5 a day).
//   - A network has at most `orgOpenMailsPerIpDay` org mails that nobody answered yet today; a right code gives its place
//     back. From 4 of them each mail needs 1 more bit of work, from 8 of them 2 more.
//   - Of the relay's org part of the day, `orgKeptPercent` is kept for a clean request: an account with no unanswered org
//     mail (org.ts knows it), from a network with no unanswered org mail today, with `orgKeptWorkBits` more work.
//
// What is kept: the keyed hash of a mailbox (the hash of mails_to, never the address) with the time of its first mail, a
// number, and the time of its last answer: 7 days after the first mail, or 90 days after the answer. Numbers for one day.
import { mailPartOf, openPartOf, type Limits } from "@peerlink/protocol";
import { utcDay } from "./util.ts";

const DAY_MS = 24 * 3600 * 1000;
const WEEK_MS = 7 * DAY_MS;
const ANSWERED_MS = 90 * DAY_MS;
/** Mails to one mailbox, for every mail: nobody can fill a stranger's mailbox. */
const MAILS_TO_HOUR = 3;
const MAILS_TO_DAY = 5;

/** What the object "global" lends to this file. */
export interface OrgMailHost {
  sql: SqlStorage;
  limits(): Limits;
  /** Today's count of a key. */
  countOf(k: string): number;
  /** One more for each network (/64, /56, /48: the limit, 2 and 4 times); false (and not counted) when one is full. */
  countNets(prefix: string, nets: string, max: number, add?: boolean): boolean;
  countToday(k: string, max: number): boolean;
  /** One mail of the org part of the day (false: used up, and the operator hears it). */
  mailCount(): Promise<boolean>;
  alert(level: 70 | 100): Promise<void>;
}

export type OrgMailAnswer =
  /** `clean`: the account and its network have no unanswered org mail. `kept`: and the work of a kept place is done. */
  | { r: "ok" | "address"; clean: boolean; kept: boolean }
  | { r: "code" }
  | { r: "network" }
  | { r: "budget" }
  | { r: "work"; bits: number };

export function orgMailTables(sql: SqlStorage): void {
  sql.exec("CREATE TABLE IF NOT EXISTS org_mailboxes (base TEXT PRIMARY KEY, first INTEGER NOT NULL, n INTEGER NOT NULL, answered INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;");
}

export class OrgMail {
  constructor(private h: OrgMailHost) {}

  private get sql() {
    return this.h.sql;
  }

  /**
   * One org mail more, when every limit allows it (counted in one step). "address": do not send, and do not say it.
   * `work`: the bits that the request's work has; `need`: what the account must do (org.ts: the base and the account's part).
   */
  async reserve(person: string, base: string, nets: string, o: { work: number; need: number; cleanAccount: boolean }): Promise<OrgMailAnswer> {
    const l = this.h.limits();
    const now = Date.now();
    this.sql.exec("DELETE FROM mails_to WHERE at < ?", now - DAY_MS);
    this.sql.exec("DELETE FROM org_mailboxes WHERE first < ? AND answered < ?", now - WEEK_MS, now - ANSWERED_MS);
    if (this.h.countOf(`mail-code:${person}`) >= l.mailsPerCodeDay) return { r: "code" };
    if (!this.h.countNets("mail-org-ip:", nets, l.orgMailsPerIpDay, false)) return { r: "network" };
    if (!this.h.countNets("mail-org-open:", nets, l.orgOpenMailsPerIpDay, false)) return { r: "network" };
    // More work for a network with mails that nobody answered: a few honest ones wait for their code at the same time.
    const open = this.h.countOf(`mail-org-open:${nets.split(",")[0]}`);
    const netBits = open >= 8 ? 2 : open >= 4 ? 1 : 0;
    const keptBits = l.mailPowBits + l.orgKeptWorkBits;
    const need = Math.min(keptBits, o.need + netBits);
    if (o.work < need) return { r: "work", bits: need };
    const clean = o.cleanAccount && this.h.countNets("mail-org-open:", nets, 1, false);
    const kept = clean && o.work >= keptBits;
    // The relay's org part of the day: the last places only for a clean request.
    const all = mailPartOf(l.mailsPerDay, "org");
    const sent = this.h.countOf("mail:org");
    if (sent >= all) {
      await this.h.alert(100);
      return { r: "budget" };
    }
    if (sent >= openPartOf(all, l.orgKeptPercent) && !kept) return clean ? { r: "work", bits: keptBits } : { r: "budget" };
    this.h.countToday(`mail-code:${person}`, Infinity);
    this.h.countNets("mail-org-ip:", nets, l.orgMailsPerIpDay);
    if (this.quiet(base, now) || this.full(base, now)) return { r: "address", clean, kept };
    this.sql.exec("INSERT INTO mails_to (base, at) VALUES (?, ?)", base, now);
    this.h.countNets("mail-org-open:", nets, l.orgOpenMailsPerIpDay);
    await this.h.mailCount();
    return { r: "ok", clean, kept };
  }

  /** A mailbox that never answered: one more mail in 7 days only up to the number. Counted when it goes. */
  private quiet(base: string, now: number): boolean {
    const row = this.sql.exec<{ first: number; n: number; answered: number }>("SELECT first, n, answered FROM org_mailboxes WHERE base = ?", base).toArray()[0];
    if (row && row.answered > now - ANSWERED_MS) return false;
    if (row && row.first > now - WEEK_MS && row.n >= this.h.limits().orgMailsPerNewAddressWeek) return true;
    if (!row || row.first <= now - WEEK_MS) this.sql.exec("INSERT INTO org_mailboxes (base, first, n) VALUES (?, ?, 1) ON CONFLICT(base) DO UPDATE SET first = excluded.first, n = 1", base, now);
    else this.sql.exec("UPDATE org_mailboxes SET n = n + 1 WHERE base = ?", base);
    return false;
  }

  /** The limits of every mail to one mailbox. */
  private full(base: string, now: number): boolean {
    const to = this.sql.exec<{ at: number }>("SELECT at FROM mails_to WHERE base = ?", base).toArray();
    return to.length >= MAILS_TO_DAY || to.filter((r) => r.at > now - 3600_000).length >= MAILS_TO_HOUR;
  }

  /** The mail did not go out (the domain said no, the mail company is down): this try does not count. `real`: it was counted as a mail. */
  refund(person: string, base: string, nets: string, real: boolean): void {
    const day = utcDay();
    const keys = [`mail-code:${person}`, ...nets.split(",").map((h) => `mail-org-ip:${h}`), ...(real ? ["mail:org", ...nets.split(",").map((h) => `mail-org-open:${h}`)] : [])];
    for (const k of keys) this.sql.exec("UPDATE ip_codes SET n = MAX(0, n - 1) WHERE k = ?", `${day}:${k}`);
    if (!real) return;
    this.sql.exec("DELETE FROM mails_to WHERE rowid = (SELECT MAX(rowid) FROM mails_to WHERE base = ?)", base);
    this.sql.exec("UPDATE org_mailboxes SET n = MAX(0, n - 1) WHERE base = ?", base);
    this.sql.exec("DELETE FROM org_mailboxes WHERE base = ? AND n = 0 AND answered = 0", base);
  }

  /** The right code came: the mailbox answered (90 days of the normal limits), and the network gets its place back. `day`: of the mail. */
  answered(base: string, nets: string, day: string): void {
    const now = Date.now();
    this.sql.exec("INSERT INTO org_mailboxes (base, first, n, answered) VALUES (?, ?, 0, ?) ON CONFLICT(base) DO UPDATE SET answered = excluded.answered", base, now, now);
    if (day !== utcDay()) return;
    for (const h of nets.split(",").filter(Boolean)) this.sql.exec("UPDATE ip_codes SET n = MAX(0, n - 1) WHERE k = ?", `${day}:mail-org-open:${h}`);
  }
}
