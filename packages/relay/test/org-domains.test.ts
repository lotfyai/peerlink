// Which mail domain can be an org (ORG-014, ORG-022, ORG-030 to ORG-035, ORG-045, ORG-048). The DNS is test/outside.ts.
import { afterEach, describe, expect, it } from "vitest";
import { emailOf } from "@peerlink/protocol";
import { DISPOSABLE, LIST_COUNTS, LIST_RULE, PUBLIC, SCHOOL } from "../src/org-domains.gen.ts";
import { consumerMx, domainKind, inList, mailServers, schoolForm, typoOf } from "../src/org-domains.ts";
import { ADD, ALLOW } from "../src/org-own.ts";
import { person, startOrg } from "./org-helpers.ts";

const dns = (q: string) => fetch(`http://outside.test/dns?${q}`).then((r) => r.arrayBuffer());
afterEach(async () => void (await dns("type=MX&name=quiet-later.example")));

describe("the bundled lists", () => {
  it("each list is sorted text with one clean domain in a line, and the search finds the first, the last and every one between", () => {
    for (const [list, n] of [[DISPOSABLE, LIST_COUNTS.disposable], [PUBLIC, LIST_COUNTS.public], [SCHOOL, LIST_COUNTS.school]] as const) {
      const lines = list.split("\n");
      expect(lines).toHaveLength(n);
      expect(lines.every((d, i) => /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(d) && (i === 0 || lines[i - 1]! < d))).toBe(true);
      for (const d of [lines[0]!, lines[1]!, lines[Math.floor(n / 2)]!, lines.at(-2)!, lines.at(-1)!]) expect(inList(list, d), d).toBe(true);
      // Every 97th entry, and a text that is in no line.
      for (let i = 0; i < n; i += 97) expect(inList(list, lines[i]!)).toBe(true);
      for (const d of ["", "a", "zzzzzzzz.zz", lines[5]!.slice(1), `${lines[5]!}x`, lines[5]!.slice(0, -1)]) expect(inList(list, d) && !lines.includes(d), d).toBe(false);
    }
    expect(LIST_RULE).toBeGreaterThan(0);
    // A domain is in one list only.
    expect(inList(PUBLIC, "mailinator.com")).toBe(false);
    expect(inList("", "a.example")).toBe(false);
  });

  it("ORG-030, the list: public services", () => {
    for (const d of ["gmail.com", "outlook.com", "yahoo.com", "icloud.com", "proton.me", "gmx.de", "qq.com", "mail.ru", "hotmail.co.uk", "comcast.net"]) expect(domainKind(d), d).toBe("public");
    for (const d of ["example.com", "example.net", "eng.example.com", "peerlink-cli.com"]) expect(domainKind(d), d).toBeNull();
  });

  it("ORG-031, disposable: refused as a mailbox that everybody can open, from our own 46 and from the open list", () => {
    for (const d of ["mailinator.com", "yopmail.com", "guerrillamail.com", "x.mailinator.com", "10minutemail.com"]) expect(domainKind(d), d).toBe("disposable");
  });

  it("ORG-032, a parent on the list: a subdomain is refused as its parent; a name that only ends like one is not", () => {
    expect(domainKind("mail.gmail.com")).toBe("public");
    expect(domainKind("a.b.gmail.com")).toBe("public");
    expect(domainKind("notgmail.example")).toBeNull();
    expect(domainKind("gmail.com.example")).toBeNull();
    // One part alone ("com") is never looked up.
    expect(domainKind("xn--unknown-tld-domain.com")).toBeNull();
  });

  it("ORG-033, schools by list and by form", () => {
    for (const d of ["cs.example.edu", "example.edu", "cu.edu.eg", "ox.ac.uk", "cs.ox.ac.uk", "st-marys.sch.uk", "district.k12.ca.us", "school.k12.ny.us", "harvard.edu", "tum.de"]) expect(domainKind(d), d).toBe("school");
    for (const d of ["education.example", "edu.example.com", "ac.example.com", "k12.example.com", "academy.example"]) expect(schoolForm(d), d).toBe(false);
    for (const d of ["x.edu", "x.edu.au", "x.ac.jp", "x.sch.id", "a.k12.tx.us"]) expect(schoolForm(d), d).toBe(true);
  });

  it("ORG-014, a typing mistake of a public domain: refused at once as that public domain, with no question", () => {
    expect(typoOf("gmial.com")).toBe("gmail.com");
    expect(domainKind("gmial.com")).toBe("public");
    expect(domainKind("hotmial.com")).toBe("public");
    expect(typoOf("example.com")).toBeNull();
  });

  it("ORG-022, one form of a domain: lower case and punycode, so the same domain is the same org", () => {
    expect(emailOf("Omar@ENG.Example.COM")!.domain).toBe("eng.example.com");
    expect(emailOf("omar@MÜNCHEN.example")!.domain).toBe(emailOf("omar@münchen.example")!.domain);
    expect(emailOf("omar@münchen.example")!.domain).toBe("xn--mnchen-3ya.example");
    expect(domainKind(emailOf("x@GMAIL.com")!.domain)).toBe("public");
    // A dot at the end is no part of a domain.
    expect(emailOf("omar@example.com.")).toBeNull();
  });

  it("ORG-048, our allow file wins over the lists and over the school forms; our add file adds", () => {
    expect(domainKind("gmail.com", { add: [], allow: ["gmail.com"] })).toBeNull();
    expect(domainKind("staff.example.edu", { add: [], allow: ["example.edu"] })).toBeNull();
    expect(domainKind("example.edu", { add: [], allow: ["staff.example.edu"] })).toBe("school");
    expect(domainKind("smallisp.example", { add: ["smallisp.example"], allow: [] })).toBe("public");
    expect(domainKind("mail.smallisp.example", { add: ["smallisp.example"], allow: [] })).toBe("public");
    // The two lists as they ship: entries are clean domains.
    for (const d of [...ADD, ...ALLOW]) expect(emailOf(`a@${d}`)?.domain).toBe(d);
  });
});

describe("the mail server rule (filter 2)", () => {
  it("ORG-034, consumer mail servers: gmail.com, outlook.com and Yahoo", () => {
    for (const h of ["5 gmail-smtp-in.l.google.com.", "10 alt1.gmail-smtp-in.l.google.com.", "10 hotmail-co-uk.olc.protection.outlook.com.", "5 outlook-com.olc.protection.outlook.com.", "1 mta5.am0.yahoodns.net.", "1 mx-aol.mail.gm0.yahoodns.net.", "10 mx1.mail.yahoo.com."]) expect(consumerMx(h), h).toBe(true);
  });

  it("ORG-035, company mail servers pass: Google Workspace, Microsoft 365, an own server", () => {
    for (const h of ["1 aspmx.l.google.com.", "5 alt1.aspmx.l.google.com.", "1 smtp.google.com.", "0 contoso-com.mail.protection.outlook.com.", "10 mx.example.", "10 mail.protonmail.ch.", "10 gmail-smtp-in.l.google.com.example."]) expect(consumerMx(h), h).toBe(false);
  });

  it("what the DNS says: takes mail or not, a public service or not, and no answer is no answer", async () => {
    expect(await mailServers("corp.example")).toEqual({ takes: true, consumer: false });
    expect(await mailServers("workspace.corp.example")).toEqual({ takes: true, consumer: false });
    expect(await mailServers("m365.corp.example")).toEqual({ takes: true, consumer: false });
    expect(await mailServers("gmailmx.isp.example")).toEqual({ takes: true, consumer: true });
    expect(await mailServers("outlookmx.isp.example")).toEqual({ takes: true, consumer: true });
    expect(await mailServers("yahoomx.isp.example")).toEqual({ takes: true, consumer: true });
    expect(await mailServers("nomail.corp.example")).toEqual({ takes: false, consumer: false });
    expect(await mailServers("null.corp.example")).toEqual({ takes: false, consumer: false });
    expect(await mailServers("aonly.corp.example")).toEqual({ takes: true, consumer: false });
    expect(await mailServers("quiet.corp.example")).toBeNull();
  });
});

describe("a join meets the rules before any mail", () => {
  it("ORG-030/031/033/014: a public service, a disposable mailbox, a school and a typing mistake send no mail", async () => {
    const c = await person();
    for (const [address, error] of [
      ["omar@gmail.com", "org_public"],
      ["omar@mail.gmail.com", "org_public"],
      ["omar@gmial.com", "org_public"],
      ["omar@mailinator.com", "public_mailbox"],
      ["omar@cs.example.edu", "org_school"],
      ["omar@ox.ac.uk", "org_school"],
    ] as const) {
      const r = await startOrg(c, address);
      expect(r.error, address).toBe(error);
      // (Never the domain in the relay's own words: the helper has the text.)
      expect(r.message).not.toContain("@");
    }
    const all = (await (await fetch("http://outside.test/all")).json()) as Array<{ to: string[] }>;
    // (Only the addresses of this test: other test files send mail to their own.)
    expect(all.filter((m) => /^omar@(?:gmail\.com|mail\.gmail\.com|gmial\.com|mailinator\.com|cs\.example\.edu|ox\.ac\.uk)$/.test(m.to[0]!))).toEqual([]);
  });

  it("ORG-034, a public domain that is in no list, with the mail server of gmail, of outlook.com or of Yahoo: refused, and no mail", async () => {
    const c = await person();
    for (const d of ["gmailmx.smallisp.example", "outlookmx.smallisp.example", "yahoomx.smallisp.example"]) expect((await startOrg(c, `omar@${d}`)).error, d).toBe("org_public");
  });

  it("ORG-035, a company at Google Workspace or Microsoft 365 can be an org", async () => {
    expect((await startOrg(await person(), "omar@workspace.corp-a.example")).status).toBe(200);
    expect((await startOrg(await person(), "omar@m365.corp-b.example")).status).toBe(200);
  });

  it("ORG-045, no DNS answer: no join now (for an org, no answer is never a yes); a domain with no mail is said", async () => {
    const c = await person();
    const r = await startOrg(c, "omar@quiet.corp-c.example");
    expect([r.status, r.error]).toEqual([502, "mail_down"]);
    expect((await startOrg(c, "omar@nomail.corp-c.example")).error).toBe("no_mail_there");
    expect((await startOrg(c, "omar@null.corp-c.example")).error).toBe("no_mail_there");
    // It answers again: the same person joins with no wait (the tries before sent no mail).
    await dns("type=MX&name=quiet-later.example&data=quiet");
    expect((await startOrg(c, "omar@quiet-later.example")).error).toBe("mail_down");
    await dns("type=MX&name=quiet-later.example");
    expect((await startOrg(c, "omar@quiet-later.example")).status).toBe(200);
  });
});
