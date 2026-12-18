// Which mail domain can be an org (DESIGN-org, section 4). No complete list of public mail domains exists, so there are
// three filters, and behind them a hard limit (org-book.ts):
//
//   1. the bundled lists (org-domains.gen.ts: public and disposable mail, schools) and our own two lists (org-own.ts);
//   2. the mail server of the domain: the servers of gmail.com, outlook.com and Yahoo are public, also when no list
//      has the domain;
//   3. at most 25 mailboxes in an org, and 25 new ones in 30 days.
//
// Everything here depends on the domain only, never on who is in an org: so an answer tells nobody if a domain has
// people. No request with user data leaves the relay for a list. Only the domain goes to the DNS service.
import { emailOf, emailTypo } from "@peerlink/protocol";
import { DISPOSABLE, LIST_RULE, PUBLIC, SCHOOL } from "./org-domains.gen.ts";
import { ADD, ALLOW } from "./org-own.ts";
import { publicMailbox } from "./email.ts";

export { LIST_RULE };

/** "disposable": everybody can open such a mailbox. "public": a mail service for everybody. "school": too many people for one list. */
export type DomainKind = "disposable" | "public" | "school";

/** Is this exact line in a sorted text of lines? (Binary search in the text: no array of 50,000 strings in memory.) */
export function inList(list: string, domain: string): boolean {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const start = mid === 0 ? 0 : list.lastIndexOf("\n", mid - 1) + 1;
    let end = list.indexOf("\n", start);
    if (end < 0) end = list.length;
    const line = list.slice(start, end);
    if (line === domain) return true;
    if (line < domain) lo = end + 1;
    else hi = start;
  }
  return false;
}

/** The domain and its parents, the longest first, down to two parts: "mail.gmail.com", "gmail.com". */
const withParents = (domain: string): string[] => {
  const labels = domain.split(".");
  return labels.slice(0, -1).map((_, i) => labels.slice(i).join("."));
};

/** Famous public domains with a typing mistake: "gmial.com" is refused at once as gmail.com, with no question. (The table of the protocol package: the client reads an address the same way.) */
export function typoOf(domain: string): string | null {
  const a = emailOf(`a@${domain}`);
  const right = a && emailTypo(a);
  return right ? right.slice(right.indexOf("@") + 1) : null;
}

/** A school or university by the form of its domain: .edu, .edu.eg, .ac.uk, .sch.uk, k12.ca.us. */
export function schoolForm(domain: string): boolean {
  const l = domain.split(".");
  const last = l.at(-1)!;
  if (last === "edu") return true;
  if (l.length >= 3 && /^[a-z]{2}$/.test(last) && /^(?:edu|ac|sch)$/.test(l.at(-2)!)) return true;
  return l.length >= 4 && last === "us" && /^[a-z]{2}$/.test(l.at(-2)!) && l.at(-3) === "k12";
}

/**
 * Filter 1, with no request to anybody: the kind of a domain that can never be an org, or null. `domain`: lower case and
 * punycode (emailOf). A domain is on a list when it, or a parent of it, is an entry.
 */
export function domainKind(domain: string, own: { add: readonly string[]; allow: readonly string[] } = { add: ADD, allow: ALLOW }): DomainKind | null {
  const names = withParents(domain);
  if (names.some((d) => own.allow.includes(d))) return null;
  // (A typing mistake of a famous public domain is that domain, also when a list of disposable mail has the wrong form.)
  if (typoOf(domain)) return "public";
  if (publicMailbox(domain) || names.some((d) => inList(DISPOSABLE, d))) return "disposable";
  if (names.some((d) => own.add.includes(d) || inList(PUBLIC, d))) return "public";
  if (schoolForm(domain) || names.some((d) => inList(SCHOOL, d))) return "school";
  return null;
}

/**
 * Filter 2: mail servers that only a public mail service uses (seen by DNS on 2026-12-18). A company's own domain at
 * Google has aspmx.l.google.com or smtp.google.com, at Microsoft <name>.mail.protection.outlook.com: these pass.
 * Proton, iCloud, Zoho and Yandex use one server for both: this rule cannot see them; the lists must.
 */
export function consumerMx(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\d+\s+/, "").replace(/\.$/, "");
  return /(?:^|\.)gmail-smtp-in\.l\.google\.com$/.test(h) || /\.olc\.protection\.outlook\.com$/.test(h) || /(?:^|\.)yahoodns\.net$/.test(h) || /\.mail\.yahoo\.com$/.test(h);
}

/** What the DNS says about the mail of a domain. `null`: no answer (for an org that is "not now", never "yes"). */
export interface MailServers {
  /** The domain takes mail. */
  takes: boolean;
  /** Its mail server is the one of a public mail service. */
  consumer: boolean;
}

/** One question for the MX records (and for the address of the domain when it has none). Only the domain leaves the relay. */
export async function mailServers(domain: string): Promise<MailServers | null> {
  const ask = async (type: "MX" | "A" | "AAAA"): Promise<Array<{ type: number; data: string }> | null> => {
    try {
      const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(3000) });
      const j = (await r.json()) as { Status?: number; Answer?: Array<{ type: number; data: string }> };
      return j.Status === 0 ? (j.Answer ?? []) : j.Status === 3 ? [] : null;
    } catch {
      return null;
    }
  };
  const mx = await ask("MX");
  if (mx === null) return null;
  const hosts = mx.filter((a) => a.type === 15).map((a) => String(a.data));
  // "0 .": this domain says itself that it takes no mail.
  if (hosts.length) return { takes: hosts.some((h) => !/^\d+\s+\.$/.test(h)), consumer: hosts.some(consumerMx) };
  const [a, aaaa] = await Promise.all([ask("A"), ask("AAAA")]);
  if (a === null || aaaa === null) return null;
  return { takes: [...a, ...aaaa].some((x) => x.type === 1 || x.type === 28), consumer: false };
}
