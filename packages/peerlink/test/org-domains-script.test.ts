// scripts/update-org-domains.mjs: the lists of mail domains that are never an org (ORG-046, ORG-047). No network here: the
// script gets a fetch that answers from memory.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error a plain script with no types
import { GENERATED, SOURCES, build, cleanDomain, companyMx, merge, readGenerated, render } from "../../../scripts/update-org-domains.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
type Lists = Record<"disposable" | "public" | "school", Set<string>>;
const lists = (p: string[], d: string[], s: string[]): Lists => ({ public: new Set(p), disposable: new Set(d), school: new Set(s) });
const many = (word: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${word}${i}.example`);

/** The three sources and the DNS, from memory. `mx`: the mail server of a domain. */
function net(src: { public: string[]; disposable: string[]; school: string[] }, mx: Record<string, string> = {}) {
  const asked: string[] = [];
  const fetch_ = async (url: string) => {
    asked.push(url);
    const json = (x: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(x), json: async () => x });
    if (url.includes("cloudflare-dns.com")) {
      const name = new URL(url).searchParams.get("name")!;
      return json({ Status: 0, Answer: mx[name] ? [{ type: 15, data: mx[name] }] : [] });
    }
    if (url.includes("free-email-domains")) return json(src.public);
    if (url.includes("disposable-email-domains")) return { ok: true, status: 200, text: async () => src.disposable.join("\n") };
    if (url.includes("university-domains-list")) return json(src.school.map((d) => ({ name: "A school", domains: [d] })));
    return { ok: false, status: 404, text: async () => "" };
  };
  return { fetch_, asked };
}

describe("org domains: the update script", () => {
  it("ORG-046, only added: a domain that an upstream list dropped stays, and a new one comes in", async () => {
    const first = await build({ ...net({ public: ["gmail.com", ...many("pub", 60)], disposable: many("trash", 60), school: many("uni", 60) }), mx: false });
    expect(first.rule).toBe(1);
    expect(first.lists.public.has("gmail.com")).toBe(true);
    // Upstream drops one domain of each list and adds one.
    const second = await build({ ...net({ public: ["newmail.example", ...many("pub", 60)], disposable: [...many("trash", 59), "newtrash.example"], school: [...many("uni", 59), "newuni.example"] }), before: first.text, mx: false });
    expect(second.lists.public.has("gmail.com")).toBe(true);
    expect(second.lists.disposable.has("trash59.example")).toBe(true);
    expect(second.lists.school.has("uni59.example")).toBe(true);
    expect(second.added).toEqual({ public: ["newmail.example"], disposable: ["newtrash.example"], school: ["newuni.example"] });
    expect(second.lost).toEqual({ public: ["gmail.com"], disposable: ["trash59.example"], school: ["uni59.example"] });
    expect(second.rule).toBe(2);
    // Nothing new: the number of the list stays (no org is checked again for nothing).
    const third = await build({ ...net({ public: ["newmail.example", ...many("pub", 60)], disposable: [...many("trash", 59), "newtrash.example"], school: [...many("uni", 59), "newuni.example"] }), before: second.text, mx: false });
    expect([third.rule, third.changed]).toEqual([2, false]);
    expect(readGenerated(third.text).lists.public.has("gmail.com")).toBe(true);
  });

  it("ORG-046: it stops when a source is empty, much smaller, or lost more than a small part; --force is said in the error", async () => {
    const before = render(3, lists(many("pub", 200), many("trash", 200), many("uni", 200)));
    const src = { public: many("pub", 200), disposable: many("trash", 200), school: many("uni", 200) };
    await expect(build({ ...net({ ...src, school: [] }), before, mx: false })).rejects.toThrow(/"school".*Nothing was written/s);
    await expect(build({ ...net({ ...src, public: many("pub", 90) }), before, mx: false })).rejects.toThrow(/"public" has 90 entries and lost 110 of the 200.*--force/s);
    await expect(build({ ...net({ ...src, disposable: many("trash", 190) }), before, mx: false })).rejects.toThrow(/"disposable".*lost 10 of the 200/s);
    // A small loss is normal (2% and less): the entries stay.
    const ok = await build({ ...net({ ...src, disposable: many("trash", 197) }), before, mx: false });
    expect(ok.lists.disposable.size).toBe(200);
    // A source that does not answer: nothing is written.
    const { fetch_ } = net(src);
    await expect(build({ fetch_: async (u: string) => (u.includes("university") ? { ok: false, status: 503, text: async () => "" } : fetch_(u)), before, mx: false })).rejects.toThrow(/answered 503\. Nothing was written/);
    // The first file ever has nothing to lose.
    expect((await build({ ...net(src), mx: false })).rule).toBe(1);
    expect(() => merge({ rule: 3, lists: lists(many("pub", 200), [], []) }, lists(many("pub", 10), ["a.example"], ["b.example"]), { force: true })).not.toThrow();
  });

  it("ORG-046: new entries with a company mail server are named, for a person to read one by one", async () => {
    const before = render(1, lists(many("pub", 60), many("trash", 60), many("uni", 60)));
    const n = net(
      { public: [...many("pub", 60), "realcompany.example", "freemail.example"], disposable: many("trash", 60), school: [...many("uni", 60), "office365school.example"] },
      { "realcompany.example": "1 aspmx.l.google.com.", "freemail.example": "10 mx.freemail.example.", "office365school.example": "0 school-example.mail.protection.outlook.com." },
    );
    const r = await build({ ...n, before });
    expect(r.company.hits).toEqual([
      { domain: "freemail.example", mx: undefined },
      { domain: "realcompany.example", mx: "aspmx.l.google.com." },
      { domain: "office365school.example", mx: "school-example.mail.protection.outlook.com." },
    ].filter((h) => h.mx));
    // Only the NEW entries were asked, and only their domain left the computer.
    const dns = n.asked.filter((u) => u.includes("cloudflare-dns.com")).map((u) => new URL(u).searchParams.get("name"));
    expect(dns.sort()).toEqual(["freemail.example", "office365school.example", "realcompany.example"]);
    for (const h of ["1 aspmx.l.google.com.", "5 alt2.aspmx.l.google.com.", "1 smtp.google.com.", "0 contoso-com.mail.protection.outlook.com."]) expect(companyMx(h), h).toBe(true);
    for (const h of ["5 gmail-smtp-in.l.google.com.", "10 x.olc.protection.outlook.com.", "10 mx.example."]) expect(companyMx(h), h).toBe(false);
  });

  it("each list is clean, sorted text, and one domain is in one list (disposable wins over public)", async () => {
    const r = await build({ ...net({ public: ["B.example", "a.example", "trash.example", " c.example ", "not a domain", "x", "127.0.0.1", "a.example"], disposable: ["# a comment", "trash.example", "", "TRASH2.example"], school: ["uni.example"] }), mx: false });
    expect([...r.lists.public].sort()).toEqual(["a.example", "b.example", "c.example"]);
    expect([...r.lists.disposable].sort()).toEqual(["trash.example", "trash2.example"]);
    expect(r.text).toContain('export const PUBLIC =\n  "a.example\\nb.example\\nc.example";');
    expect(r.text).toContain("export const LIST_COUNTS = { disposable: 2, public: 3, school: 1 };");
    for (const bad of ["", "x", "a b.example", "a@b.example", "http://a.example/", "a..example", "-a.example", "1.2.3.4", null, 5]) expect(cleanDomain(bad), String(bad)).toBeNull();
    expect(cleanDomain("  MAIL.Example.COM. ")).toBe("mail.example.com");
  });

  it("the file in the repository is the script's own form: it reads back whole, and each source is pinned to a commit", () => {
    const text = readFileSync(GENERATED, "utf8");
    const got = readGenerated(text);
    expect(got.rule).toBeGreaterThan(0);
    expect(got.lists.public.size).toBeGreaterThan(20_000);
    expect(got.lists.disposable.size).toBeGreaterThan(10_000);
    expect(got.lists.school.size).toBeGreaterThan(9_000);
    expect(render(got.rule, got.lists)).toBe(text);
    for (const s of SOURCES) {
      expect(s.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(text).toContain(`github.com/${s.repo} at ${s.commit} (${s.licence})`);
    }
    // No request for a list leaves the relay: the lists are a part of its code.
    expect(readFileSync(path.join(ROOT, "packages/relay/src/org-domains.ts"), "utf8")).not.toMatch(/githubusercontent|github\.com\/[a-z]/);
  });

  it("ORG-047, notices name every source: the repository, the licence and the commit that is in the file", () => {
    const notices = readFileSync(path.join(ROOT, "THIRD_PARTY_NOTICES.md"), "utf8");
    expect(SOURCES.map((s: { licence: string }) => s.licence)).toEqual(["MIT", "CC0-1.0", "MIT"]);
    for (const s of SOURCES) {
      expect(notices, s.repo).toContain(`https://github.com/${s.repo}`);
      expect(notices, s.repo).toContain(s.commit);
    }
    expect(notices).toMatch(/free-email-domains.*MIT License/s);
    expect(notices).toMatch(/disposable-email-domains.*CC0/s);
    expect(notices).toMatch(/university-domains-list.*MIT License/s);
  });
});
