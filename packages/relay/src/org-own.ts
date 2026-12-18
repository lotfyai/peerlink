// Our own two lists for the org rule (org-domains.ts). They are small, and a person changes them by hand: one line here
// and one relay deploy, with no client update.
//
//   ADD    mail domains that are public and that no bundled list has (reported to us). The mailboxes that everybody
//          can open are in email.ts (publicMailbox): they count as added too.
//   ALLOW  company domains that a bundled list has by mistake. This list WINS over every list and over the school forms.
//          (It does not win over the mail server rule: a domain on the servers of gmail.com is public.)
//
// One domain in each entry, lower case. A domain covers its subdomains.

export const ADD: readonly string[] = [];

export const ALLOW: readonly string[] = [];
