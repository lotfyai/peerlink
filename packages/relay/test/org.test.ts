// Two kinds of account, Individual and Org (cases ORG-*). The mail company and the DNS are test/outside.ts: no real mail.
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { CONTROL_SESSION, DEFAULT_LIMITS, emailHashInput, emailWork, leadingZeroBits, mailPartOf, openPartOf, orgWork, powInput, randomBytes, toHex, utf8 } from "@peerlink/protocol";
import { sha256 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { LIST_RULE } from "../src/org-domains.ts";
import { orgMail } from "../src/org.ts";
import { NONE, learn, NEW_PEOPLE } from "../src/month.ts";
import { ORIGIN, call, connect, newClient, peerEnvelope, randomIp, register, signedPost, sleep, solvePow, type Client } from "./helpers.ts";
import { OP_BOX_SK, OP_SIGN_SK } from "./operator.ts";
import { addressHash, book, bookRows, boxRows, codeIn, company, dumpBook, dumpBox, dumpGlobal, fill, globalRows, join, mailbox, mailsTo, member, newestCode, op, orgId, outside, person, startOrg, type Answer } from "./org-helpers.ts";

const dns = (q: string) => fetch(`http://outside.test/dns?${q}`).then((r) => r.arrayBuffer());
const down = (on: boolean) => fetch(`http://outside.test/down?on=${on ? 1 : 0}`).then((r) => r.arrayBuffer());
afterEach(async () => {
  await down(false);
  learn(NONE);
});
const DAY = 86_400_000;
const today = () => Math.floor(Date.now() / DAY);
/** The last code was sent this long ago. */
const later = (c: Client, ms: number) => boxRows(c, "UPDATE mail_code SET sent = sent - ?, until = until - ?", ms, ms);
const names = (r: Answer): string[] => (r.data?.members ?? []).map((m) => m.name).sort();
const operator = async (): Promise<Client> => {
  const o = newClient({ signSk: OP_SIGN_SK, boxSk: OP_BOX_SK });
  await register(o).catch(() => {});
  return o;
};
/** A hidden notice (a share, a request for access): only the two helpers read it. */
const notice = (from: Client, to: Client) => signedPost(from, "/send", { env: peerEnvelope(from, to, "control", CONTROL_SESSION) }).then(async (r) => ({ status: r.status, ...((await r.json()) as { status?: string; session?: unknown; hidden?: unknown; error?: string }) }));

describe("joining an org", () => {
  it("ORG-005, start: one answer for every address at a domain that can be an org; ORG-117, the mail text", async () => {
    const d = company();
    const [a, b] = [await person(), await person()];
    const r = await startOrg(a, `omar@${d}`, { computer: "Office PC" });
    expect(r.data).toEqual({ ok: true, until: expect.any(Number), from: "login@relay.test" });
    // An address that somebody else joined with gets the same answer (and a real code: several accounts can share one).
    expect((await startOrg(b, `omar@${d}`)).data).toEqual({ ok: true, until: expect.any(Number), from: "login@relay.test" });
    const [m] = await mailsTo(`omar@${d}`);
    const code = codeIn(m!);
    expect(m).toMatchObject({ from: "peerlink <login@relay.test>", to: [`omar@${d}`], subject: `${code} is your peerlink code` });
    expect(m!.text).toContain("joining the org of this address's domain");
    expect(m!.text).toContain("15 minutes");
    expect(m!.text).toContain("only on the computer where you asked for it");
    expect(m!.text).toContain('on the computer "Office PC"');
    expect(m!.text).toContain("Not you? Do nothing.");
    // No link, no username, no domain as a name.
    expect(m!.text + m!.html).not.toMatch(/https?:|www\.|pers-/);
    expect(orgMail("48217730", "").text).not.toContain('""');
  });

  it("ORG-006, code: join. The answer names who sees the username; ORG-007: many, and the first one", async () => {
    const d = company();
    const omar = await person();
    const first = await join(omar, `omar@${d}`);
    expect(first.data).toEqual({ org: { names: [], others: 0, managed_by: null } });
    const sara = await member(`sara@${d}`);
    const ali = await person();
    const third = await join(ali, `ali@${d}`);
    expect(third.status).toBe(200);
    expect((third.data!.org as { names: string[] }).names.sort()).toEqual([omar.name, sara.name].sort());
    expect(third.data!.org).toMatchObject({ others: 2, managed_by: null });
    await fill(d, 10);
    const many = (await join(await person(), `lina@${d}`)).data!.org as { names: string[]; others: number };
    // At most 3 names travel; the number is the number of accounts.
    expect(many.names).toHaveLength(3);
    expect(many.others).toBe(13);
  });

  it("ORG-009, start: need_username. No mail", async () => {
    const none = newClient();
    await register(none);
    const d = company();
    expect((await startOrg(none, `omar@${d}`)).error).toBe("need_username");
    expect(await mailsTo(`omar@${d}`)).toEqual([]);
  });

  it("ORG-015: a wrong form and no work are refused before a mail", async () => {
    const c = await person();
    expect((await startOrg(c, "not an address")).error).toBe("bad_address");
    expect((await startOrg(c, "omar@example.com.")).error).toBe("bad_address");
    const d = company();
    expect((await op(c, "org_start", { address: `omar@${d}`, ts: Date.now(), nonce: "x".repeat(70) })).error).toBe("work_needed");
    // The work of the username's mail does not count for an org mail (another challenge).
    const ts = Date.now();
    let wrong = 0;
    for (let i = 0; i < 6; i++) if ((await op(c, "org_start", { address: `omar${i}@${d}`, ts, nonce: solvePow(emailWork(c.code, `omar${i}@${d}`, ts), 4) })).error === "work_needed") wrong += 1;
    expect(wrong).toBeGreaterThan(2);
  });

  it("ORG-012, code: wrong. ORG-194, five tries. ORG-195, a dead code, an old code", async () => {
    const d = company();
    const c = await person();
    expect((await startOrg(c, `omar@${d}`)).status).toBe(200);
    const right = (await newestCode(`omar@${d}`)).replace(" ", "");
    const wrong = right === "11111111" ? "22222222" : "11111111";
    for (const left of [4, 3, 2, 1]) expect(await op(c, "email_code", { code: wrong })).toMatchObject({ error: "code_wrong", message: String(left) });
    // Not 8 digits: no try is used (the helper never sends it; a changed client gets this).
    expect((await op(c, "email_code", { code: "1234" })).error).toBe("bad_request");
    const dead = await op(c, "email_code", { code: wrong });
    expect(dead).toMatchObject({ error: "code_dead" });
    expect(dead.message).toMatch(/^org:/);
    // The right code after the fifth wrong one joins nothing; the answer still says that it was an org code.
    const after = await op(c, "email_code", { code: right });
    expect([after.error, after.message?.slice(0, 4)]).toEqual(["code_old", "org:"]);
    expect((await op(c, "org_get")).data).toEqual({ org: false });
    // A right code after 15 minutes.
    const e = await person();
    expect((await startOrg(e, `sara@${d}`)).status).toBe(200);
    const code = await newestCode(`sara@${d}`);
    await later(e, 16 * 60_000);
    const old = await op(e, "email_code", { code });
    expect([old.error, old.message?.slice(0, 4)]).toEqual(["code_old", "org:"]);
    expect((await op(e, "org_get")).data).toEqual({ org: false });
    expect(await bookRows(d, "SELECT * FROM org_members")).toEqual([]);
  });

  it("ORG-013: the code typed on another computer opens nothing; the purpose of an ended code is remembered", async () => {
    const d = company();
    const [c, other] = [await person(), await person()];
    expect((await startOrg(c, `omar@${d}`)).status).toBe(200);
    const code = await newestCode(`omar@${d}`);
    expect((await op(other, "email_code", { code })).error).toBe("no_code");
    expect((await op(other, "org_get")).data).toEqual({ org: false });
    expect((await op(c, "email_code", { code })).status).toBe(200);
  });

  it("ORG-017, one open code, two purposes: the newest mail decides what the 8 digits finish", async () => {
    const d = company();
    const c = await person();
    const ts = Date.now();
    const mail = `box-${Math.random().toString(36).slice(2, 8)}@mail.example`;
    expect((await op(c, "email_start", { address: mail, ts, nonce: solvePow(emailWork(c.code, mail, ts), 4) })).status).toBe(200);
    const emailCode = await newestCode(mail);
    await later(c, 61_000);
    expect((await startOrg(c, `omar@${d}`)).status).toBe(200);
    // The code of the older mail is dead; it does not make the username's mail.
    expect((await op(c, "email_code", { code: emailCode })).error).toBe("code_wrong");
    const done = await op(c, "email_code", { code: await newestCode(`omar@${d}`) });
    expect(done.data).toHaveProperty("org");
    expect((await op(c, "email_get")).data).toMatchObject({ email: false });
    // The other way round: an org code waits, and the person asks for the mail of the username.
    const e = await person();
    expect((await startOrg(e, `sara@${d}`)).status).toBe(200);
    const orgCode = await newestCode(`sara@${d}`);
    await later(e, 61_000);
    const mail2 = `box-${Math.random().toString(36).slice(2, 8)}@mail.example`;
    const ts2 = Date.now();
    expect((await op(e, "email_start", { address: mail2, ts: ts2, nonce: solvePow(emailWork(e.code, mail2, ts2), 4) })).status).toBe(200);
    expect((await op(e, "email_code", { code: orgCode })).error).toBe("code_wrong");
    expect((await op(e, "email_code", { code: await newestCode(mail2) })).data).toMatchObject({ email: true });
    expect((await op(e, "org_get")).data).toEqual({ org: false });
  });

  it("ORG-018, three accounts, one mailbox. ORG-055, same: only for the same address. ORG-054, no mailbox count leaves the relay", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    const pc = await member(`omar@${d}`);
    const old = await member(`omar@${d}`);
    const sara = await member(`sara@${d}`);
    const mine = await op(omar, "org_list");
    expect(mine.data!.members).toEqual(expect.arrayContaining([{ name: pc.name, code: pc.code, same: true }, { name: old.name, code: old.code, same: true }, { name: sara.name, code: sara.code }]));
    // A colleague sees the three names with no mark, and no number tells that they have one mailbox.
    const hers = await op(sara, "org_list");
    expect(hers.data!.members!.every((m) => m.same === undefined)).toBe(true);
    expect(names(hers)).toEqual([omar.name, pc.name, old.name].sort());
    expect(hers.data).toMatchObject({ org: true, others: 3 });
    expect(JSON.stringify(hers.data)).not.toMatch(/mailbox|boxes|base|exact|since/);
    expect((await op(sara, "org_get")).data).toEqual({ org: true, others: 3, state: "open", plan: "free", managed_by: null, proved: false });
    // The limit of mailboxes counts two.
    expect(await bookRows<{ n: number }>(d, "SELECT COUNT(DISTINCT base) AS n FROM org_members WHERE org = ?", orgId(d))).toEqual([{ n: 2 }]);
  });

  it("ORG-019, code: org_address_full, with the names. ORG-096, three dead accounts: remove one and join, with no second mail", async () => {
    const d = company();
    const three = [await member(`omar@${d}`), await member(`omar@${d}`), await member(`omar@${d}`)];
    // (3 mails an hour go to one mailbox: this is the next hour.)
    const nextHour = () => globalRows("DELETE FROM mails_to");
    await nextHour();
    const fresh = await person();
    const full = await join(fresh, `omar@${d}`);
    expect(full.error).toBe("org_address_full");
    expect(full.message!.split(",").sort()).toEqual(three.map((p) => p.name).sort());
    expect((await op(fresh, "org_get")).data).toEqual({ org: false });
    // It just proved the same address: its leave with a name works, and the join ends in the same step.
    const before = (await mailsTo(`omar@${d}`)).length;
    const r = await op(fresh, "org_leave", { name: three[2]!.name });
    expect(r.data).toMatchObject({ ok: true, removed: three[2]!.name, joined: { others: 2 } });
    expect((await mailsTo(`omar@${d}`)).length).toBe(before);
    expect(names(await op(fresh, "org_list"))).toEqual([three[0]!.name, three[1]!.name].sort());
    // The removed account's own mailbox forgot the org too.
    expect((await op(three[2]!, "org_get")).data).toEqual({ org: false });
    expect(await boxRows(three[2]!, "SELECT 1 FROM meta WHERE k = 'org'")).toEqual([]);
    // A stranger who only knows the names cannot do this: it proved nothing.
    const stranger = await person();
    expect((await op(stranger, "org_leave", { name: three[0]!.name })).error).toBe("org_not_yours");
    // After 15 minutes the proof is over.
    const late = await person();
    await nextHour();
    expect((await join(late, `omar@${d}`)).error).toBe("org_address_full");
    await boxRows(late, "UPDATE meta SET v = json_set(v, '$.until', ?) WHERE k = 'org'", Date.now() - 1000);
    expect((await op(late, "org_leave", { name: three[0]!.name })).error).toBe("org_not_yours");
    expect(names(await op(fresh, "org_list"))).toContain(three[0]!.name);
  });

  it("ORG-020, plus tag is one mailbox: it counts as the same address for the 3 accounts and for the limit", async () => {
    const d = company();
    const a = await member(`omar@${d}`);
    const b = await member(`omar+x@${d}`);
    expect((await op(a, "org_list")).data!.members).toEqual([{ name: b.name, code: b.code, same: true }]);
    expect(await bookRows<{ n: number }>(d, "SELECT COUNT(DISTINCT base) AS n FROM org_members")).toEqual([{ n: 1 }]);
    expect(await bookRows<{ n: number }>(d, "SELECT COUNT(*) AS n FROM org_joined")).toEqual([{ n: 1 }]);
  });

  it("ORG-021, org address and username mail are apart; ORG-110, one mailbox, one count of mails", async () => {
    const d = company();
    const sara = await person();
    const address = `sara@${d}`;
    // The mail of a username at this address, by another account.
    const owner = await person();
    const ts = Date.now();
    expect((await op(owner, "email_start", { address, ts, nonce: solvePow(emailWork(owner.code, address, ts), 4) })).status).toBe(200);
    expect((await op(owner, "email_code", { code: await newestCode(address) })).data).toMatchObject({ email: true });
    // The same address joins an org with another account: the two tables do not touch.
    expect((await join(sara, address)).status).toBe(200);
    expect((await op(owner, "email_get")).data).toMatchObject({ email: true });
    expect((await op(sara, "email_get")).data).toMatchObject({ email: false });
    expect((await op(owner, "org_get")).data).toEqual({ org: false });
    // 3 an hour to one mailbox, counted together: two went out; the third is the last of this hour.
    const sent = async () => (await mailsTo(address)).length;
    expect(await sent()).toBe(2);
    expect((await startOrg(await person(), address)).status).toBe(200);
    expect(await sent()).toBe(3);
    // The fourth: the same answer, and no mail goes. Its code is one that nobody can know.
    const fourth = await person();
    expect((await startOrg(fourth, address)).data).toEqual({ ok: true, until: expect.any(Number), from: "login@relay.test" });
    expect(await sent()).toBe(3);
    expect((await op(fourth, "email_code", { code: await newestCode(address) })).error).toBe("code_wrong");
    // The mail of a username to this mailbox meets the same count.
    const fifth = await person();
    const ts5 = Date.now();
    expect((await op(fifth, "email_start", { address, ts: ts5, nonce: solvePow(emailWork(fifth.code, address, ts5), 4) })).status).toBe(200);
    expect(await sent()).toBe(3);
  });

  it("ORG-023, the org is the exact domain: eng.<domain> and <domain> are two orgs", async () => {
    const d = company();
    const omar = await member(`omar@eng.${d}`);
    const sara = await member(`sara@${d}`);
    expect((await op(omar, "org_list")).data).toMatchObject({ org: true, members: [] });
    expect((await op(sara, "org_list")).data).toMatchObject({ org: true, members: [] });
    expect(orgId(`eng.${d}`)).not.toBe(orgId(d));
  });

  it("ORG-016: one org for one account (the same domain again, another domain). No mail", async () => {
    const [d, other] = [company(), company()];
    const omar = await member(`omar@${d}`);
    expect((await startOrg(omar, `omar@${d}`)).error).toBe("org_same");
    expect((await startOrg(omar, `o.other@${d}`)).error).toBe("org_same");
    expect((await startOrg(omar, `omar@${other}`)).error).toBe("org_other");
    expect(await mailsTo(`omar@${other}`)).toEqual([]);
    expect(await mailsTo(`o.other@${d}`)).toEqual([]);
  });

  it("ORG-024, join: a step fails in the middle. The mailbox has pending; the next org_get ends it, with no second mail", async () => {
    const d = company();
    const omar = await person();
    expect((await startOrg(omar, `omar@${d}`)).status).toBe(200);
    const code = await newestCode(`omar@${d}`);
    // The code was right and the write in the org's object did not happen: this is the state after such a stop.
    const row = (await boxRows<{ exact: string; base: string; hash: string; until: number; org: string }>(omar, "SELECT exact, base, hash, until, org FROM mail_code"))[0]!;
    await boxRows(omar, "INSERT OR REPLACE INTO meta (k, v) VALUES ('org', ?)", JSON.stringify({ id: row.org, state: "pending", exact: row.exact, base: row.base, until: row.until, used: row.hash }));
    await boxRows(omar, "DELETE FROM mail_code");
    expect(await bookRows(d, "SELECT * FROM org_members")).toEqual([]);
    expect((await op(omar, "org_get")).data).toMatchObject({ org: true, others: 0 });
    expect(await bookRows<{ code: string }>(d, "SELECT code FROM org_members")).toEqual([{ code: omar.code }]);
    expect((await mailsTo(`omar@${d}`)).length).toBe(1);
    // ORG-201, the same code again: the first answer was lost, the second one is the good answer, and no try is lost.
    expect((await op(omar, "email_code", { code })).data).toEqual({ org: { names: [], others: 0, managed_by: null } });
    // Pending, and the org is full meanwhile: it ends the other way, and nothing stays half done.
    const late = await person();
    expect((await startOrg(late, `late@${d}`)).status).toBe(200);
    const r2 = (await boxRows<{ exact: string; base: string; hash: string; until: number; org: string }>(late, "SELECT exact, base, hash, until, org FROM mail_code"))[0]!;
    await boxRows(late, "INSERT OR REPLACE INTO meta (k, v) VALUES ('org', ?)", JSON.stringify({ id: r2.org, state: "pending", exact: r2.exact, base: r2.base, until: r2.until, used: r2.hash }));
    await boxRows(late, "DELETE FROM mail_code");
    await fill(d, DEFAULT_LIMITS.orgOpenPeople);
    expect((await op(late, "org_get")).data).toEqual({ org: false });
    expect(await boxRows(late, "SELECT 1 FROM meta WHERE k = 'org'")).toEqual([]);
  });

  it("ORG-215, a used code is dead: it joins one time, and it is the key to nothing", async () => {
    const d = company();
    const omar = await person();
    expect((await startOrg(omar, `omar@${d}`)).status).toBe(200);
    const code = await newestCode(`omar@${d}`);
    expect((await op(omar, "email_code", { code })).status).toBe(200);
    expect((await op(omar, "org_leave")).data).toEqual({ ok: true, was: true });
    // After the leave the same code opens nothing: not on this computer, not on another.
    expect((await op(omar, "email_code", { code })).error).toBe("no_code");
    expect((await op(await person(), "email_code", { code })).error).toBe("no_code");
    expect((await op(omar, "org_get")).data).toEqual({ org: false });
  });
});

describe("the limits of an org with no proof", () => {
  it("ORG-037, code: org_full. Mailbox number 26 is refused after the code, and the members keep their list", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    await fill(d, DEFAULT_LIMITS.orgOpenPeople - 1);
    const next = await person();
    const r = await join(next, `n26@${d}`);
    expect([r.status, r.error, r.message]).toEqual([409, "org_full", "25"]);
    expect((await op(next, "org_get")).data).toEqual({ org: false });
    expect((await op(omar, "org_list")).data!.members).toHaveLength(24);
    // A mailbox that is in the org can add its second account.
    expect((await join(await person(), `omar@${d}`)).status).toBe(200);
  });

  it("ORG-038, 25 new mailboxes in 30 days: places that came back are not free until the oldest join is 30 days old; the answer says when", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    // 24 more mailboxes joined 29 days ago and left again.
    const id = orgId(d);
    for (let i = 0; i < 24; i++) await bookRows(d, "INSERT INTO org_joined (org, base, day) VALUES (?, ?, ?)", id, `left-${i}`, today() - 29);
    const r = await join(await person(), `sara@${d}`);
    expect([r.error, r.message]).toEqual(["org_full_new", `25 ${(today() + 1) * DAY}`]);
    // A second account of a mailbox that is in the org is no new mailbox.
    expect((await join(await person(), `omar+pc@${d}`)).status).toBe(200);
    // The day goes out of the 30: the next mailbox gets in.
    await bookRows(d, "UPDATE org_joined SET day = ? WHERE base LIKE 'left-%'", today() - 30);
    expect((await join(await person(), `sara@${d}`)).status).toBe(200);
    // ORG-100: back in after a leave with ANOTHER mailbox is a new one. Kept: the keyed hash of each mailbox, never a code.
    expect((await op(omar, "org_leave")).data).toMatchObject({ was: true });
    expect((await join(omar, `omar-new@${d}`)).status).toBe(200);
    expect((await bookRows<{ n: number }>(d, "SELECT COUNT(*) AS n FROM org_joined"))[0]!.n).toBe(3);
    expect(JSON.stringify(await bookRows(d, "SELECT * FROM org_joined"))).not.toContain(omar.code);
  });

  it("ORG-036, the limits bound a missed public domain: 25 mailboxes with 3 accounts each, and nothing but names and codes", async () => {
    const d = company("smallisp");
    const id = orgId(d);
    // The worst case as rows: 25 mailboxes, each with 3 accounts.
    await runInDurableObject(book(d), async (b) => void (await b.org({ op: "state", org: id, state: "open" })));
    for (let i = 0; i < 25; i++) await bookRows(d, "INSERT INTO org_members (org, code, name, exact, base, key_version, since) VALUES (?, ?, ?, ?, ?, 1, ?), (?, ?, ?, ?, ?, 1, ?), (?, ?, ?, ?, ?, 1, ?)", ...[0, 1, 2].flatMap((k) => [id, `pl-w${String(i).padStart(3, "0")}-${k}aaa`, `stranger-${i}-${k}`, `e${i}`, `b${i}`, today()]));
    await bookRows(d, "INSERT INTO orgs (id, state, checked, list_rule) VALUES (?, 'open', ?, ?) ON CONFLICT(id) DO NOTHING", id, today(), LIST_RULE);
    expect((await bookRows<{ n: number }>(d, "SELECT COUNT(*) AS n FROM org_members"))[0]!.n).toBe(75);
    // Number 26 does not get in, whatever address it has.
    expect((await join(await person(), `another@${d}`)).error).toBe("org_full");
    // A fourth account of a mailbox there does not get in either.
    await bookRows(d, "UPDATE org_members SET base = ? WHERE name LIKE 'stranger-0-%'", addressHash("base", `known@${d}`));
    expect((await join(await person(), `known@${d}`)).error).toBe("org_address_full");
  });

  it("ORG-122, the last place: two people at the same moment, one gets it and the other reads full", async () => {
    const d = company();
    await member(`first@${d}`);
    await fill(d, DEFAULT_LIMITS.orgOpenPeople - 2);
    const [a, b] = [await person(), await person()];
    expect((await startOrg(a, `a@${d}`)).status).toBe(200);
    expect((await startOrg(b, `b@${d}`)).status).toBe(200);
    const [ca, cb] = [await newestCode(`a@${d}`), await newestCode(`b@${d}`)];
    const got = await Promise.all([op(a, "email_code", { code: ca }), op(b, "email_code", { code: cb })]);
    expect(got.map((r) => r.error ?? "ok").sort()).toEqual(["ok", "org_full"]);
    expect((await bookRows<{ n: number }>(d, "SELECT COUNT(DISTINCT base) AS n FROM org_members"))[0]!.n).toBe(25);
  });

  it("ORG-039, no answer tells if a domain has people: before the mail, an empty and a full domain answer the same", async () => {
    const [empty, full] = [company(), company()];
    await member(`first@${full}`);
    await fill(full, DEFAULT_LIMITS.orgOpenPeople - 1);
    for (let i = 0; i < 3; i++) await bookRows(full, "INSERT INTO org_members (org, code, name, exact, base, key_version, since) VALUES (?, ?, ?, 'e', ?, 1, ?)", orgId(full), `pl-same-${i}aaa`, `taken-${i}`, addressHash("base", `taken@${full}`), today());
    const a = await startOrg(await person(), `x@${empty}`);
    const b = await startOrg(await person(), `x@${full}`);
    const c = await startOrg(await person(), `taken@${full}`);
    for (const r of [a, b, c]) expect(r.data).toEqual({ ok: true, until: expect.any(Number), from: "login@relay.test" });
    // Each got a real mail: "full" and "3 accounts" come only after the code.
    expect((await mailsTo(`x@${full}`)).length).toBe(1);
    expect((await mailsTo(`taken@${full}`)).length).toBe(1);
  });
});

describe("the list, and who sees what", () => {
  it("ORG-053, a list row has the name, the code and the own mark only", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    const sara = await member(`sara@${d}`);
    const r = await op(sara, "org_list");
    expect(r.data).toEqual({ org: true, others: 1, state: "open", plan: "free", managed_by: null, proved: false, members: [{ name: omar.name, code: omar.code }] });
  });

  it("ORG-056, no row, no list. ORG-228, a stranger and a contact of a member get the same answer, with the same work", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    const lina = await person();
    // lina is omar's contact by a link (ORG-220): that gives her no door.
    const made = (await (await signedPost(omar, "/invite", { payload: toHex(randomBytes(32)), expires_in_hours: 1 })).json()) as { token: string };
    expect((await signedPost(lina, "/invite/accept", { token: made.token, relay: ORIGIN, payload: toHex(randomBytes(32)) })).status).toBe(200);
    const stranger = await person();
    const asked: string[] = [];
    const real = env.DIRECTORY.getByName.bind(env.DIRECTORY);
    const spy = vi.spyOn(env.DIRECTORY, "getByName").mockImplementation((n: string) => (asked.push(n), real(n)));
    try {
      for (const who of [lina, stranger])
        for (const args of [{}, { domain: d }, { domain: "other.example" }, { domain: "gmail.com" }, { domain: 5 }, { after: "a" }]) {
          expect((await op(who, "org_get", args)).data, JSON.stringify(args)).toEqual({ org: false });
          expect((await op(who, "org_list", args)).data, JSON.stringify(args)).toEqual({ org: false });
        }
    } finally {
      spy.mockRestore();
    }
    // No object of an org was asked for either of them (the proof is the member row, and they have none).
    expect(asked.filter((n) => n.startsWith("o-"))).toEqual([]);
    // ORG-220, the list has members only; ORG-235, contacts of a member are nobody's business.
    expect((await op(omar, "org_list")).data!.members).toEqual([]);
    expect(await dumpBook(d)).not.toContain(lina.code);
  });

  it("ORG-060, lists per day: the 11th look is refused until the next day, before the org's object is asked", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    for (let i = 0; i < DEFAULT_LIMITS.orgListsPerCodeDay; i++) expect((await op(omar, "org_list")).status).toBe(200);
    const asked: string[] = [];
    const real = env.DIRECTORY.getByName.bind(env.DIRECTORY);
    const spy = vi.spyOn(env.DIRECTORY, "getByName").mockImplementation((n: string) => (asked.push(n), real(n)));
    try {
      expect(await op(omar, "org_list")).toMatchObject({ status: 429, error: "org_list_limit", message: "10" });
    } finally {
      spy.mockRestore();
    }
    expect(asked.filter((n) => n.startsWith("o-"))).toEqual([]);
    // ORG-153, a list call writes one count, and nothing about what was shown.
    expect(await boxRows<{ k: string; n: number }>(omar, "SELECT k, n FROM counters WHERE k LIKE 'org-list:%'")).toEqual([{ k: expect.stringMatching(/^org-list:\d{4}-\d\d-\d\d$/), n: 10 }]);
    // The org itself still answers.
    expect((await op(omar, "org_get")).data).toMatchObject({ org: true });
  });

  it("a long list comes in pages of 100", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    await bookRows(d, "UPDATE orgs SET proved_at = 1");
    await fill(d, 130);
    const first = await op(omar, "org_list");
    expect(first.data!.members).toHaveLength(100);
    expect(first.data).toMatchObject({ others: 130, next: expect.any(String) });
    const second = await op(omar, "org_list", { after: first.data!.next });
    expect(second.data!.members).toHaveLength(30);
    expect(second.data!.next).toBeUndefined();
    expect(new Set([...first.data!.members!, ...second.data!.members!].map((m) => m.name)).size).toBe(130);
  });

  it("ORG-121, a list of more than 1,000 members ends: a look is its first page, the next pages are counted apart and bounded", async () => {
    /** One whole look, as the helper reads it: page after page. The names, and the number of pages. */
    const look = async (who: Client): Promise<{ names: Set<string>; pages: number }> => {
      const seen = new Set<string>();
      let after: string | undefined;
      let pages = 0;
      do {
        const r = await op(who, "org_list", after ? { after } : {});
        expect(r.status, JSON.stringify(r).slice(0, 200)).toBe(200);
        for (const m of r.data!.members!) seen.add(m.name);
        after = r.data!.next as string | undefined;
        pages++;
      } while (after);
      return { names: seen, pages };
    };
    for (const n of [1_001, 2_500]) {
      const d = company();
      const omar = await member(`omar@${d}`);
      await bookRows(d, "UPDATE orgs SET proved_at = 1");
      await fill(d, n);
      const one = await look(omar);
      expect(one).toEqual({ names: expect.any(Set), pages: Math.ceil(n / 100) });
      expect(one.names.size).toBe(n);
      // One look of the day, whatever the length of the list; its next pages have a number of their own.
      expect(await boxRows<{ k: string; n: number }>(omar, "SELECT k, n FROM counters WHERE k LIKE 'org-list%' ORDER BY k")).toEqual([
        { k: expect.stringMatching(/^org-list-page:\d{4}-\d\d-\d\d$/), n: Math.ceil(n / 100) - 1 },
        { k: expect.stringMatching(/^org-list:\d{4}-\d\d-\d\d$/), n: 1 },
      ]);
      // The 10 looks of a day stay: the 11th first page is refused, also for a long list.
      for (let i = 1; i < DEFAULT_LIMITS.orgListsPerCodeDay; i++) expect((await op(omar, "org_list")).status).toBe(200);
      expect(await op(omar, "org_list")).toMatchObject({ status: 429, error: "org_list_limit", message: "10" });
      // The next pages are bounded too: 50 for each look of the day, then refused.
      await boxRows(omar, "UPDATE counters SET n = ? WHERE k LIKE 'org-list-page:%'", DEFAULT_LIMITS.orgListsPerCodeDay * 50);
      expect(await op(omar, "org_list", { after: "fill-00001" })).toMatchObject({ status: 429, error: "org_list_limit" });
    }
  }, 120_000);
});

describe("a colleague is a name in a list, never a permission", () => {
  it("ORG-070, a colleague is no access: a message is a contact request, as from a stranger. ORG-071, nothing is written on the other side", async () => {
    const d = company();
    const [omar, sara] = [await member(`omar@${d}`), await member(`sara@${d}`)];
    const before = await dumpBox(sara);
    const ws = await connect(sara, "main");
    const r = await signedPost(omar, "/send", { env: peerEnvelope(omar, sara, "hi", "main") });
    expect(((await r.json()) as { status: string }).status).toBe("request_sent");
    // It comes as a request, as from every stranger (the helper keeps it on the person's computer and gives it to no
    // session by itself), and the server keeps nothing of it (nothing stored, step 3c).
    const f = await ws.next((x) => x.t === "env");
    expect(f).toMatchObject({ request: 1 });
    expect((f.env as { from: string }).from).toBe(omar.code);
    expect(await boxRows(sara, "SELECT 1 FROM contacts UNION ALL SELECT 1 FROM envelopes")).toEqual([]);
    expect((await ws.req("list_requests")).data).toMatchObject({ requests: [] });
    // omar names sara on his own side (his helper allows her code at home): sara's rows do not change.
    expect((await op(omar, "allow", { code: sara.code })).status).toBe(200);
    expect(await boxRows(sara, "SELECT 1 FROM contacts")).toEqual([]);
    expect(before).not.toContain(omar.code);
    ws.close();
  });

  it("ORG-073/ORG-087, both must be members: a first notice passes only between two members of one org; ORG-229, every answer is the same", async () => {
    const [d, other] = [company(), company()];
    const [omar, ali] = [await member(`omar@${d}`), await member(`ali@${d}`)];
    const outsider = await member(`x@${other}`);
    const individual = await person();
    const ws = await connect(ali, "main");
    // From a member of the same org: it arrives at the open session.
    const ok = await notice(omar, ali);
    const f = await ws.next((x) => x.t === "env");
    expect((f.env as { from: string; session: string }).from).toBe(omar.code);
    expect(f.seq as number).toBeLessThan(0);
    // From a member of another org, from an individual: dropped, as today.
    const a = await notice(outsider, ali);
    const b = await notice(individual, ali);
    // To an individual, to a member of another org: dropped.
    const wsI = await connect(individual, "main");
    const wsO = await connect(outsider, "main");
    const c = await notice(omar, individual);
    const e = await notice(omar, outsider);
    await sleep(150);
    expect([...ws.frames, ...wsI.frames, ...wsO.frames].filter((x) => x.t === "env")).toEqual([]);
    // The sender reads one answer in every case, with no org field in it.
    const strip = (r: Record<string, unknown>) => ({ ...r, id: "" });
    for (const r of [a, b, c, e]) expect(strip(r)).toEqual(strip(ok));
    expect(JSON.stringify(ok)).not.toMatch(/org/i);
    expect(ok).toMatchObject({ status: "request_sent", session: null });
    // Nothing is written at the receiver: no contact, no stored envelope (and no table of requests: nothing stored, step 3c).
    expect(await boxRows(ali, "SELECT 1 FROM contacts UNION ALL SELECT 1 FROM envelopes")).toEqual([]);
    expect(await boxRows(ali, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'requests'")).toEqual([]);
    for (const w of [ws, wsI, wsO]) w.close();
  });

  it("ORG-076, a notice to a closed colleague is not kept", async () => {
    const d = company();
    const [omar, ali] = [await member(`omar@${d}`), await member(`ali@${d}`)];
    expect((await notice(omar, ali)).status).toBe("request_sent");
    expect(await boxRows(ali, "SELECT 1 FROM envelopes")).toEqual([]);
    expect(await boxRows(ali, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'requests'")).toEqual([]);
    const ws = await connect(ali, "main");
    await sleep(150);
    expect(ws.frames.filter((x) => x.t === "env")).toEqual([]);
    ws.close();
  });

  it("ORG-084, new colleagues per day: the 11th is dropped, with the same answer for the sender; ORG-154, the one number", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    const others = [];
    for (let i = 0; i < 11; i++) others.push(await member(`c${i}@${d}`));
    const sockets = await Promise.all(others.map((p) => connect(p, "main")));
    const answers = [];
    for (const p of others) answers.push(await notice(omar, p));
    await sleep(200);
    const got = sockets.map((w) => w.frames.filter((x) => x.t === "env").length);
    expect(got).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0]);
    expect(new Set(answers.map((r) => JSON.stringify({ ...r, id: "" }))).size).toBe(1);
    expect(await boxRows<{ n: number }>(omar, "SELECT n FROM counters WHERE k LIKE 'org-new:%'")).toEqual([{ n: 10 }]);
    // The same colleague again does not count again, and a contact is not counted at all.
    expect((await op(others[0]!, "allow", { code: omar.code })).status).toBe(200);
    await notice(omar, others[0]!);
    expect(await boxRows<{ n: number }>(omar, "SELECT n FROM counters WHERE k LIKE 'org-new:%'")).toEqual([{ n: 10 }]);
    // On the colleague's side: nothing but what that colleague did.
    expect(await boxRows(others[1]!, "SELECT 1 FROM contacts UNION ALL SELECT 1 FROM envelopes")).toEqual([]);
    for (const w of sockets) w.close();
  });

  it("ORG-085, block wins, and it is not told: also by a list name, before the colleague ever wrote", async () => {
    const d = company();
    const [omar, sara, ali] = [await member(`omar@${d}`), await member(`sara@${d}`), await member(`ali@${d}`)];
    expect((await op(sara, "block", { code: omar.code })).status).toBe(200);
    const [wsS, wsA] = [await connect(sara, "main"), await connect(ali, "main")];
    const blocked = await notice(omar, sara);
    const open = await notice(omar, ali);
    await sleep(150);
    expect(wsS.frames.filter((x) => x.t === "env")).toEqual([]);
    expect(wsA.frames.filter((x) => x.t === "env")).toHaveLength(1);
    expect({ ...blocked, id: "" }).toEqual({ ...open, id: "" });
    wsS.close();
    wsA.close();
  });
});

describe("leaving", () => {
  it("ORG-090, leave deletes the row; ORG-091, gone at once on the server; ORG-156, after a leave: no row; ORG-123, every org request can come again", async () => {
    const d = company();
    const [omar, sara] = [await member(`omar@${d}`), await member(`sara@${d}`)];
    expect(names(await op(sara, "org_list"))).toEqual([omar.name]);
    expect((await op(omar, "org_leave")).data).toEqual({ ok: true, was: true });
    expect(names(await op(sara, "org_list"))).toEqual([]);
    expect((await op(omar, "org_get")).data).toEqual({ org: false });
    expect(await dumpBook(d)).not.toContain(omar.code);
    expect(await boxRows(omar, "SELECT 1 FROM meta WHERE k = 'org'")).toEqual([]);
    // The numbers of the org's days stay (no code, no hash). For 30 days the keyed hash of each mailbox that joined stays
    // too (no code, no name): a mailbox that leaves and comes back takes no new place (F-O03).
    expect(await bookRows(d, "SELECT mails FROM org_days")).toEqual([{ mails: 2 }]);
    expect(await bookRows<{ base: string }>(d, "SELECT base FROM org_joined ORDER BY base")).toEqual([addressHash("base", `omar@${d}`), addressHash("base", `sara@${d}`)].sort().map((base) => ({ base })));
    // A second time: the same good answer, and nothing happens twice.
    expect((await op(omar, "org_leave")).data).toEqual({ ok: true, was: false });
    expect(names(await op(sara, "org_list"))).toEqual([]);
    // Get, list and a wrong name can come again too.
    for (let i = 0; i < 2; i++) expect((await op(sara, "org_get")).data).toMatchObject({ org: true, others: 0 });
    for (let i = 0; i < 2; i++) expect((await op(sara, "org_leave", { name: "nobody-here" })).error).toBe("org_not_yours");
  });

  it("ORG-095, an account of the same address removes another; a username of another address is refused", async () => {
    const d = company();
    const [omar, old, sara] = [await member(`omar@${d}`), await member(`omar@${d}`), await member(`sara@${d}`)];
    expect(await op(omar, "org_leave", { name: sara.name })).toMatchObject({ status: 403, error: "org_not_yours" });
    expect(await op(sara, "org_leave", { name: old.name })).toMatchObject({ status: 403, error: "org_not_yours" });
    expect((await op(omar, "org_leave", { name: old.name })).data).toEqual({ ok: true, removed: old.name });
    expect(names(await op(sara, "org_list"))).toEqual([omar.name]);
    // The removed account's mailbox forgot the org (the org's object first).
    expect(await boxRows(old, "SELECT 1 FROM meta WHERE k = 'org'")).toEqual([]);
    // The own name is a normal leave.
    expect((await op(omar, "org_leave", { name: omar.name })).data).toEqual({ ok: true, was: true });
    expect((await op(omar, "org_leave", { name: "Not A Name" })).error).toBe("bad_request");
  });

  it("ORG-093, unregister leaves the org first", async () => {
    const d = company();
    const [omar, sara] = [await member(`omar@${d}`), await member(`sara@${d}`)];
    expect((await op(omar, "unregister")).data).toEqual({ deleted: true });
    expect(names(await op(sara, "org_list"))).toEqual([]);
    expect(await dumpBook(d)).not.toContain(omar.code);
    // When the org's object does not answer, nothing of the account is deleted, and the uninstall says so.
    const real = env.DIRECTORY.getByName.bind(env.DIRECTORY);
    const spy = vi.spyOn(env.DIRECTORY, "getByName").mockImplementation((n: string) => {
      if (n.startsWith("o-")) throw new Error("the object is away");
      return real(n);
    });
    try {
      expect((await op(sara, "unregister")).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect((await op(sara, "org_get")).data).toMatchObject({ org: true });
    expect((await (await call(`/keys/${sara.code}`)).json()) as { ok: boolean }).toMatchObject({ ok: true });
  });

  it("ORG-101, leave with mail off: leaving needs no mail. ORG-103, leave: a lost answer", async () => {
    const d = company();
    const [omar, sara] = [await member(`omar@${d}`), await member(`sara@${d}`)];
    await down(true);
    expect((await op(omar, "org_leave")).data).toEqual({ ok: true, was: true });
    await down(false);
    // The org's object deleted the row, and the mailbox still has its own: the next org_get clears it.
    await bookRows(d, "DELETE FROM org_members WHERE code = ?", sara.code);
    expect(await boxRows(sara, "SELECT 1 FROM meta WHERE k = 'org'")).toHaveLength(1);
    expect((await op(sara, "org_get")).data).toEqual({ org: false });
    expect(await boxRows(sara, "SELECT 1 FROM meta WHERE k = 'org'")).toEqual([]);
    expect((await op(sara, "org_leave")).data).toEqual({ ok: true, was: false });
  });

  it("ORG-102: the org's object does not answer: not done, and nothing changed", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    const real = env.DIRECTORY.getByName.bind(env.DIRECTORY);
    const spy = vi.spyOn(env.DIRECTORY, "getByName").mockImplementation((n: string) => {
      if (n.startsWith("o-")) throw new Error("the object is away");
      return real(n);
    });
    try {
      expect((await op(omar, "org_leave")).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect((await op(omar, "org_get")).data).toMatchObject({ org: true });
    expect(await bookRows<{ code: string }>(d, "SELECT code FROM org_members")).toEqual([{ code: omar.code }]);
  });

  it("ORG-098, until is 0: no new check of the address. ORG-099, until in the past is left out (prepared)", async () => {
    const d = company();
    const [omar, sara] = [await member(`omar@${d}`), await member(`sara@${d}`)];
    expect(await bookRows(d, "SELECT DISTINCT until FROM org_members")).toEqual([{ until: 0 }]);
    expect(DEFAULT_LIMITS.orgRecheckDays).toBe(0);
    await bookRows(d, "UPDATE org_members SET until = ? WHERE code = ?", today() - 1, omar.code);
    expect(names(await op(sara, "org_list"))).toEqual([]);
    expect((await op(omar, "org_get")).data).toEqual({ org: false });
    expect(await dumpBook(d)).not.toContain(omar.code);
  });
});

describe("a wrong org, and the operator", () => {
  it("ORG-043, org_close and org_open, operator only: paused at once, open again with all rows", async () => {
    const d = company();
    const [omar, sara] = [await member(`omar@${d}`), await member(`sara@${d}`)];
    const boss = await operator();
    for (const o of ["org_close", "org_open", "org_reset", "org_remove", "org_sweep"]) expect(await op(omar, o, { domain: d, name: sara.name }), o).toMatchObject({ status: 403, error: "forbidden" });
    expect((await op(boss, "org_close", { domain: d })).data).toEqual({ ok: true, changed: true, members: 2 });
    // Paused: the list is hidden, and nobody can join.
    expect((await op(omar, "org_get")).data).toMatchObject({ org: true, state: "paused" });
    expect((await op(omar, "org_list")).data).toMatchObject({ org: true, state: "paused", members: [] });
    const late = await person();
    expect((await join(late, `late@${d}`)).error).toBe("org_paused");
    expect((await op(late, "org_get")).data).toEqual({ org: false });
    expect((await op(boss, "org_open", { domain: d.toUpperCase() })).data).toEqual({ ok: true, changed: true, members: 2 });
    expect(names(await op(omar, "org_list"))).toEqual([sara.name]);
    expect((await op(boss, "org_open", { domain: "not a domain" })).error).toBe("bad_request");
  });

  it("ORG-040, operator: remove, reset. One person with many addresses took many places", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    const aliases = [await member(`info@${d}`), await member(`sales@${d}`), await member(`jobs@${d}`)];
    const boss = await operator();
    expect((await op(boss, "org_remove", { domain: d, name: aliases[0]!.name })).data).toEqual({ ok: true, removed: 1 });
    expect((await op(boss, "org_remove", { domain: d, name: aliases[0]!.name })).data).toEqual({ ok: true, removed: 0 });
    expect(names(await op(omar, "org_list"))).toEqual([aliases[1]!.name, aliases[2]!.name].sort());
    expect(await boxRows(aliases[0]!, "SELECT 1 FROM meta WHERE k = 'org'")).toEqual([]);
    expect((await op(boss, "org_reset", { domain: d })).data).toEqual({ ok: true, removed: 3 });
    expect(await dumpBook(d)).not.toContain(orgId(d));
    for (const p of [omar, ...aliases]) expect((await op(p, "org_get")).data).toEqual({ org: false });
    // The org is empty and open: a person joins again.
    expect((await join(omar, `omar@${d}`)).data).toEqual({ org: { names: [], others: 0, managed_by: null } });
  });

  it("ORG-042, recheck: the domain travels only then. ORG-041, a newer list pauses an org, and the operator gets an alert with the domain", async () => {
    const d = company();
    const [omar, sara] = [await member(`omar@${d}`), await member(`sara@${d}`)];
    // The normal case: no domain travels.
    expect((await op(omar, "org_get")).data).toMatchObject({ org: true, state: "open" });
    // The org's row has an older list version.
    await bookRows(d, "UPDATE orgs SET list_rule = ?", LIST_RULE - 1);
    expect((await op(omar, "org_get")).data).toEqual({ recheck: true });
    expect((await op(omar, "org_list")).data).toEqual({ recheck: true });
    // A domain that does not fit the row: the answer of a stranger, and the row is not touched.
    expect((await op(omar, "org_get", { domain: "other.example" })).data).toEqual({ org: false });
    expect((await op(omar, "org_get", { domain: "gmail.com" })).data).toEqual({ org: false });
    expect(await bookRows(d, "SELECT list_rule, state FROM orgs")).toEqual([{ list_rule: LIST_RULE - 1, state: "open" }]);
    // The right domain: the look is done, and the org goes on.
    expect((await op(omar, "org_get", { domain: d })).data).toMatchObject({ org: true, state: "open", others: 1 });
    expect(await bookRows(d, "SELECT list_rule, checked FROM orgs")).toEqual([{ list_rule: LIST_RULE, checked: today() }]);
    expect((await op(sara, "org_get")).data).toMatchObject({ org: true });
    // Without a look that is due, a wrong domain still gets the answer of a stranger.
    expect((await op(omar, "org_get", { domain: "other.example" })).data).toEqual({ org: false });
  });

  it("ORG-041/ORG-044, filter 2 again: the mail server of an org's domain is a consumer one now. The org is paused, not deleted", async () => {
    const d = company();
    const [omar, sara] = [await member(`omar@${d}`), await member(`sara@${d}`)];
    const boss = await operator();
    const ws = await connect(boss, "op");
    // The daily look is due.
    await bookRows(d, "UPDATE orgs SET checked = ?", today() - 1);
    // No DNS answer: the org stays as it is, and the look stays due.
    await dns(`type=MX&name=${d}&data=quiet`);
    expect((await op(omar, "org_get", { domain: d })).data).toMatchObject({ org: true, state: "open" });
    expect((await bookRows<{ checked: number }>(d, "SELECT checked FROM orgs"))[0]!.checked).toBe(today() - 1);
    // The domain moved to the servers of gmail.com.
    await dns(`type=MX&name=${d}&data=${encodeURIComponent("5 gmail-smtp-in.l.google.com.")}`);
    expect((await op(omar, "org_get")).data).toEqual({ recheck: true });
    expect((await op(omar, "org_get", { domain: d })).data).toMatchObject({ org: true, state: "paused" });
    // The operator hears it one time, with the domain.
    const f = await ws.next((x) => x.t === "env");
    expect(f.t).toBe("env");
    await sleep(100);
    expect((await op(sara, "org_get", { domain: d })).data).toMatchObject({ org: true, state: "paused" });
    await sleep(100);
    expect(ws.frames.filter((x) => x.t === "env")).toEqual([]);
    // The rows stay: a mistake of a list costs no new mails.
    expect((await bookRows<{ n: number }>(d, "SELECT COUNT(*) AS n FROM org_members"))[0]!.n).toBe(2);
    expect((await op(sara, "org_list")).data).toMatchObject({ state: "paused", members: [] });
    await dns(`type=MX&name=${d}`);
    expect((await op(boss, "org_open", { domain: d })).data).toMatchObject({ changed: true });
    expect(names(await op(sara, "org_list"))).toEqual([omar.name]);
    ws.close();
  });

  it("ORG-041, a newer list pauses an org: the domain of an org is on the bundled list now. Paused, not deleted, and nobody can join", async () => {
    // An org at a domain that a newer list has (here: rows that were written before the list had it).
    const d = "gmail.com";
    const id = orgId(d);
    const omar = await person();
    // (The tables of that object come with its first question.)
    await runInDurableObject(book(d), async (o) => void (await o.org({ op: "state", org: id, state: "open" })));
    await bookRows(d, "INSERT INTO orgs (id, state, checked, list_rule) VALUES (?, 'open', ?, ?)", id, today(), LIST_RULE - 1);
    await bookRows(d, "INSERT INTO org_members (org, code, name, exact, base, key_version, since) VALUES (?, ?, ?, 'e', 'b', 1, ?)", id, omar.code, omar.name, today());
    await boxRows(omar, "INSERT OR REPLACE INTO meta (k, v) VALUES ('org', ?)", JSON.stringify({ id, state: "active" }));
    await fill(d, 2);
    expect((await op(omar, "org_get")).data).toEqual({ recheck: true });
    expect((await op(omar, "org_get", { domain: d })).data).toMatchObject({ org: true, state: "paused", others: 2 });
    expect((await op(omar, "org_list")).data).toMatchObject({ org: true, state: "paused", members: [] });
    // The rows stay, and the look is done (it is not asked for again today).
    expect(await bookRows(d, "SELECT state, list_rule, checked FROM orgs")).toEqual([{ state: "paused", list_rule: LIST_RULE, checked: today() }]);
    expect((await bookRows<{ n: number }>(d, "SELECT COUNT(*) AS n FROM org_members"))[0]!.n).toBe(3);
    // A member can still leave a paused org.
    expect((await op(omar, "org_leave")).data).toEqual({ ok: true, was: true });
    await bookRows(d, "DELETE FROM org_members");
    await bookRows(d, "DELETE FROM orgs");
  });

  it("ORG-182, sweep after a rollback: members whose account does not exist any more are removed", async () => {
    const d = company();
    const [omar, gone] = [await member(`omar@${d}`), await member(`gone@${d}`)];
    // The account was deleted while an older relay ran: its member row is still there.
    await boxRows(gone, "DELETE FROM meta WHERE k = 'org'");
    expect((await op(gone, "unregister")).data).toEqual({ deleted: true });
    expect(names(await op(omar, "org_list"))).toEqual([gone.name]);
    const boss = await operator();
    const shard = parseInt(orgId(d).slice(0, 2), 16);
    const r = await op(boss, "org_sweep", { from: shard });
    // (Rows that other tests wrote for accounts that never existed go too.)
    expect(r.data).toMatchObject({ ok: true });
    expect((r.data as { removed: number }).removed).toBeGreaterThanOrEqual(1);
    expect((r.data as { checked: number }).checked).toBeGreaterThanOrEqual(2);
    expect(await dumpBook(d)).toContain(omar.code);
    expect(await dumpBook(d)).not.toContain(gone.code);
    expect(names(await op(omar, "org_list"))).toEqual([]);
    expect((await op(boss, "org_sweep", { from: 248 })).data).not.toHaveProperty("next");
    expect((await op(boss, "org_sweep", { from: 0 })).data).toMatchObject({ next: 8 });
  });
});

describe("mail: limits, abuse, failure, cost", () => {
  it("ORG-111, one office: 30 for a network, 20 for a domain; colleagues who use their code join one after the other. ORG-112, mails per domain", async () => {
    const d = company();
    const office = randomIp();
    const got: Array<string | undefined> = [];
    // 20 colleagues of one office get their mail, each uses the code (the limit of 10 for the mails of usernames would stop
    // number 11). The last 8 of a domain's day are kept places: a clean request with more work (the helper does it).
    for (let i = 0; i < 20; i++) {
      const p = await person();
      const r = await startOrg(p, `p${i}@${d}`, {}, office);
      got.push(r.error);
      if (!r.error) expect((await op(p, "email_code", { code: await newestCode(`p${i}@${d}`) }, office)).status).toBe(200);
    }
    expect(got.every((e) => e === undefined)).toBe(true);
    for (let i = 20; i < 22; i++) got.push((await startOrg(await person(), `p${i}@${d}`, {}, office)).error);
    expect(got.slice(20)).toEqual(["org_domain_limit", "org_domain_limit"]);
    expect((await mailsTo(`p20@${d}`)).length).toBe(0);
    // Members are not touched, and another company goes on from the same office until its network number.
    const other = company();
    for (let i = 0; i < 10; i++) expect((await startOrg(await person(), `q${i}@${other}`, {}, office)).status, String(i)).toBe(200);
    expect((await startOrg(await person(), `q10@${other}`, {}, office)).error).toBe("mail_limit");
    // The refused tries of the domain limit took no place of the network or of the day.
    expect((await globalRows<{ n: number }>("SELECT n FROM ip_codes WHERE k LIKE '%:mail-org-ip:%' ORDER BY n DESC LIMIT 1"))[0]!.n).toBe(30);
    expect(await bookRows(d, "SELECT mails FROM org_days")).toEqual([{ mails: 20 }]);
  }, 120_000);

  it("ORG-113, three parts of a day: the org part is used up, the mail of a username still works, and the operator hears it", async () => {
    const boss = await operator();
    const ws = await connect(boss, "op");
    const day = new Date().toISOString().slice(0, 10);
    const part = mailPartOf(JSON.parse(env.LIMITS as unknown as string).mailsPerDay, "org");
    const set = (n: number) => globalRows("INSERT INTO ip_codes (k, n, day) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n", `${day}:mail:org`, n, day);
    const was = (await globalRows<{ n: number }>("SELECT n FROM ip_codes WHERE k = ?", `${day}:mail:org`))[0]?.n ?? 0;
    try {
      const d = company();
      await set(part);
      const c = await person();
      expect(await startOrg(c, `omar@${d}`)).toMatchObject({ status: 429, error: "mail_budget" });
      expect(await mailsTo(`omar@${d}`)).toEqual([]);
      // Nothing is half done: no code is open, and the try took no place of the domain (it was not asked).
      expect((await op(c, "email_code", { code: "12345678" })).error).toBe("no_code");
      await runInDurableObject(book(d), async (o) => void (await o.org({ op: "codes" })));
      expect(await bookRows(d, "SELECT mails FROM org_days")).toEqual([]);
      // The mail of a username has its own part.
      const address = `box-${Math.random().toString(36).slice(2, 8)}@mail.example`;
      const ts = Date.now();
      expect((await op(c, "email_start", { address, ts, nonce: solvePow(emailWork(c.code, address, ts), 4) })).status).toBe(200);
      const f = await ws.next((x) => x.t === "env");
      expect(f.t).toBe("env");
      // A member notices nothing: the list needs no mail.
      await set(was);
      const m = await member(`m@${d}`);
      await set(part);
      expect((await op(m, "org_list")).status).toBe(200);
    } finally {
      await set(was);
      ws.close();
    }
    // Of 90 a day: 25, 40 and 25. 31 days of 90 stay under the 3,000 that the plan includes.
    expect([mailPartOf(90, "new"), mailPartOf(90, "org"), mailPartOf(90, "login")]).toEqual([25, 40, 25]);
    expect(DEFAULT_LIMITS.mailsPerDay).toBe(90);
    expect(31 * (mailPartOf(90, "new") + mailPartOf(90, "org") + mailPartOf(90, "login"))).toBeLessThan(3000);
  });

  it("ORG-114, no mail without a count: every mail that left has a place in a part of the day, also the warning to an old address", async () => {
    const day = new Date().toISOString().slice(0, 10);
    const counted = async () => (await globalRows<{ n: number }>("SELECT COALESCE(SUM(n), 0) AS n FROM ip_codes WHERE k IN (?, ?, ?)", `${day}:mail:new`, `${day}:mail:org`, `${day}:mail:login`))[0]!.n;
    const sent = async () => (await outside("/all")).length;
    const [c0, s0] = [await counted(), await sent()];
    const d = company();
    const c = await person();
    // An org mail.
    expect((await startOrg(c, `omar@${d}`)).status).toBe(200);
    // The mail of a username, then a change of it: a code mail to the new address and a warning to the old one.
    const [a1, a2] = [`one-${Math.random().toString(36).slice(2, 8)}@mail.example`, `two-${Math.random().toString(36).slice(2, 8)}@mail.example`];
    const e = await person();
    const start = async (address: string, more: Record<string, unknown> = {}) => {
      const ts = Date.now();
      return op(e, "email_start", { address, ts, nonce: solvePow(emailWork(e.code, address, ts), 4), ...more });
    };
    expect((await start(a1)).status).toBe(200);
    expect((await op(e, "email_code", { code: await newestCode(a1) })).data).toMatchObject({ email: true });
    await later(e, 61_000);
    expect((await start(a2, { old: a1 })).status).toBe(200);
    expect((await op(e, "email_code", { code: await newestCode(a2) })).data).toMatchObject({ email: true });
    expect((await mailsTo(a1)).at(-1)!.subject).toMatch(/was changed/);
    const [c1, s1] = [await counted(), await sent()];
    expect(s1 - s0).toBe(4);
    expect(c1 - c0).toBe(4);
    // The part of the day is used up before a change: no code mail and no warning goes, and nothing is half done.
    const part = mailPartOf(JSON.parse(env.LIMITS as unknown as string).mailsPerDay, "new");
    const was = (await globalRows<{ n: number }>("SELECT n FROM ip_codes WHERE k = ?", `${day}:mail:new`))[0]!.n;
    const set = (n: number) => globalRows("UPDATE ip_codes SET n = ? WHERE k = ?", n, `${day}:mail:new`);
    try {
      await set(part - 1);
      await later(e, 61_000);
      const a3 = `three-${Math.random().toString(36).slice(2, 8)}@mail.example`;
      expect((await start(a3, { old: a2 })).error).toBe("mail_budget");
      expect(await mailsTo(a3)).toEqual([]);
      expect((await globalRows<{ n: number }>("SELECT n FROM ip_codes WHERE k = ?", `${day}:mail:new`))[0]!.n).toBe(part - 1);
    } finally {
      await set(was);
    }
  });

  it("ORG-115, mail down: the try does not count. ORG-116, bounce counts", async () => {
    const d = company();
    const c = await person();
    await down(true);
    expect(await startOrg(c, `omar@${d}`)).toMatchObject({ status: 502, error: "mail_down" });
    await down(false);
    expect(await bookRows(d, "SELECT mails FROM org_days")).toEqual([{ mails: 0 }]);
    expect((await op(c, "email_code", { code: "12345678" })).error).toBe("no_code");
    // At once again, with no wait of a minute: nothing was sent.
    expect((await startOrg(c, `omar@${d}`)).status).toBe(200);
    // An address that does not exist: today's answer, and the try counts.
    const e = await person();
    const before = (await globalRows<{ n: number }>("SELECT COALESCE(SUM(n), 0) AS n FROM ip_codes WHERE k LIKE ?", `%:mail-code:${e.code}`))[0]!.n;
    expect((await startOrg(e, "nobody@bounce.example")).error).toBe("no_mail_there");
    expect((await globalRows<{ n: number }>("SELECT COALESCE(SUM(n), 0) AS n FROM ip_codes WHERE k LIKE ?", `%:mail-code:${e.code}`))[0]!.n).toBe(before + 1);
  });

  it("an account has a number of tries for one day, counted in its own mailbox before the DNS or another object is asked", async () => {
    const c = await person();
    const asked: string[] = [];
    const real = env.DIRECTORY.getByName.bind(env.DIRECTORY);
    // 10 tries at domains with no mail: each asked the DNS, none sent a mail.
    for (let i = 0; i < DEFAULT_LIMITS.mailsPerCodeDay * 2; i++) expect((await startOrg(c, `omar@nomail.c${i}.example`)).error).toBe("no_mail_there");
    const spy = vi.spyOn(env.DIRECTORY, "getByName").mockImplementation((n: string) => (asked.push(n), real(n)));
    try {
      expect(await startOrg(c, `omar@${company()}`)).toMatchObject({ status: 429, error: "mail_limit" });
    } finally {
      spy.mockRestore();
    }
    expect(asked).toEqual([]);
    // A code that was sent less than a minute ago: the same, with no object asked.
    const e = await person();
    const d = company();
    expect((await startOrg(e, `omar@${d}`)).status).toBe(200);
    expect(await startOrg(e, `omar@${d}`)).toMatchObject({ status: 429, error: "code_wait" });
    // 5 mails a day for an account, shared with the mail of its username (an org mail that nobody answers has its own,
    // smaller number: see "after the audit").
    for (let i = 0; i < 4; i++) {
      await later(e, 61_000);
      const address = `box${i}-${Math.random().toString(36).slice(2, 8)}@mail.example`;
      const ts = Date.now();
      expect((await op(e, "email_start", { address, ts, nonce: solvePow(emailWork(e.code, address, ts), 4) })).status, String(i)).toBe(200);
    }
    await later(e, 61_000);
    expect(await startOrg(e, `omar@${d}`)).toMatchObject({ status: 429, error: "mail_limit" });
  });

  it("ORG-119, another key: off, and said. Every org request answers that this server has no orgs, and no row is written with another key", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    const saved = (await globalRows<{ check_hash: string }>("SELECT check_hash FROM email_key"))[0]!.check_hash;
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await globalRows("UPDATE email_key SET check_hash = 'made-with-another-key'");
      const c = await person();
      expect(await startOrg(c, `sara@${d}`)).toMatchObject({ status: 501, error: "email_off" });
      expect(await mailsTo(`sara@${d}`)).toEqual([]);
      expect(await op(omar, "email_code", { code: "12345678" })).toMatchObject({ status: 501 });
    } finally {
      await globalRows("UPDATE email_key SET check_hash = ?", saved);
      said.mockRestore();
    }
    expect((await bookRows<{ n: number }>(d, "SELECT COUNT(*) AS n FROM org_members"))[0]!.n).toBe(1);
  });

  it("ORG-120, soft stop: joining waits as other new things do; a list and a leave still answer", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    const next = await person();
    const ts = Date.now();
    const args = { address: `sara@${d}`, ts, nonce: solvePow(orgWork(next.code, `sara@${d}`, ts), 4) };
    type Door = { op(op: string, args: Record<string, unknown>, att: null): Promise<unknown> };
    // (The step as the mailbox knows it: the Worker learns the real one again with each request.)
    const tried = await runInDurableObject(mailbox(next), async (m) => {
      learn({ ...NONE, step: NEW_PEOPLE, percent: 86, until: Date.now() + DAY, fresh: Date.now() + DAY });
      try {
        await (m as unknown as Door).op("_http", { op: "org_start", args, net: "n" }, null);
        return "no stop";
      } catch (e) {
        return (e as Error).message;
      } finally {
        learn(NONE);
      }
    });
    expect(tried).toMatch(/^server_limit: .*new org members/);
    expect(await mailsTo(`sara@${d}`)).toEqual([]);
    const still = await runInDurableObject(mailbox(omar), async (m) => {
      learn({ ...NONE, step: NEW_PEOPLE, percent: 86, until: Date.now() + DAY, fresh: Date.now() + DAY });
      try {
        return [await (m as unknown as Door).op("org_list", {}, null), await (m as unknown as Door).op("org_leave", {}, null)];
      } finally {
        learn(NONE);
      }
    });
    expect(still).toMatchObject([{ org: true, members: [] }, { ok: true, was: true }]);
  });

  it("ORG-118, nothing with an address is logged: a whole join, a wrong code and a refusal write no address, domain or code to the log", async () => {
    const lines: string[] = [];
    const spies = (["log", "warn", "error", "info"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" "))));
    const d = company("secretcorp");
    try {
      const c = await person();
      expect((await startOrg(c, `private.person@${d}`)).status).toBe(200);
      const code = (await newestCode(`private.person@${d}`)).replace(" ", "");
      expect((await op(c, "email_code", { code: code === "11111111" ? "22222222" : "11111111" })).error).toBe("code_wrong");
      expect((await op(c, "email_code", { code })).status).toBe(200);
      expect((await startOrg(await person(), "private.person@gmail.com")).error).toBe("org_public");
      await down(true);
      expect((await startOrg(await person(), `other.person@${d}`)).error).toBe("mail_down");
      const all = lines.join("\n");
      expect(all).not.toContain("private.person");
      expect(all).not.toContain("other.person");
      expect(all).not.toContain(d);
      expect(all).not.toContain(code);
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});

describe("what the server stores", () => {
  it("ORG-150, the stored rows, read as text, hold no domain and no address. ORG-151, a plain hash of the domain is not there", async () => {
    const d = company("storedcorp");
    const omar = await member(`omar.private@${d}`);
    await member(`sara.private@${d}`);
    const all = (await dumpBook(d)) + (await dumpBox(omar)) + (await dumpGlobal());
    expect(all).not.toContain(d);
    expect(all).not.toContain("storedcorp");
    expect(all).not.toContain("omar.private");
    expect(all).not.toContain("sara.private");
    // What is there: the org's id (a keyed hash), the code, the username, two keyed hashes, the day, the role.
    const row = (await bookRows<Record<string, unknown>>(d, "SELECT * FROM org_members WHERE code = ?", omar.code))[0]!;
    expect(row).toEqual({ org: orgId(d), code: omar.code, name: omar.name, exact: addressHash("exact", `omar.private@${d}`), base: addressHash("base", `omar.private@${d}`), key_version: 1, since: today(), until: 0, role: "member", sig: null });
    // Without the secret key no guess can be tested: the plain hashes of the domain and of the address are nowhere.
    const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    for (const guess of [d, `omar.private@${d}`, `peerlink-org-v1\ndomain\n${d}`]) expect(all).not.toContain(await sha(guess));
    // In the member's own mailbox: the org's id and "active", and nothing of the address after the join.
    expect(await boxRows(omar, "SELECT v FROM meta WHERE k = 'org'")).toEqual([{ v: expect.stringContaining(`"id":"${orgId(d)}","state":"active"`) }]);
    expect(JSON.stringify(await boxRows(omar, "SELECT v FROM meta WHERE k = 'org'"))).not.toMatch(/exact|base/);
    expect(await boxRows(omar, "SELECT 1 FROM mail_code")).toEqual([]);
  });

  it("ORG-158, the shard of an org: its rows live in the object o-<xx> of its id, and nothing new is in global but the day's mail counts", async () => {
    const d = company();
    const omar = await person();
    const before = await dumpGlobal();
    expect((await join(omar, `omar@${d}`)).status).toBe(200);
    const id = orgId(d);
    expect(await runInDurableObject(env.DIRECTORY.getByName(`o-${id.slice(0, 2)}`), (_d, s) => s.storage.sql.exec("SELECT code FROM org_members WHERE org = ?", id).toArray())).toEqual([{ code: omar.code }]);
    const after = await dumpGlobal();
    expect(after).not.toContain(id);
    // The account's code is in one place there: the key of its day's count of mails, as for the mail of a username.
    const withCode = (JSON.parse(after) as Array<[string, unknown[][]]>).flatMap(([name, rows]) => rows.filter((r) => JSON.stringify(r).includes(omar.code)).map((r) => `${name} ${String(r[0]).replace(/^\d{4}-\d\d-\d\d:/, "").replace(omar.code, "<code>")}`));
    const had = (JSON.parse(before) as Array<[string, unknown[][]]>).flatMap(([name, rows]) => rows.filter((r) => JSON.stringify(r).includes(omar.code)).map(() => name));
    expect(withCode.filter((x) => !had.includes(x.split(" ")[0]!))).toEqual(["ip_codes mail-code:<code>"]);
    // (The counts of the day, by kind: the part "org", the account, the network; and one row of mails to the mailbox.)
    const tables = (s: string) => (JSON.parse(s) as Array<[string, unknown[]]>).filter(([, rows]) => rows.length).map(([name]) => name);
    expect(tables(after).filter((t) => !tables(before).includes(t) && !["ip_codes", "mails_to", "email_key", "moved"].includes(t))).toEqual([]);
    // An object that is no o-.. holds no org and answers no question about one.
    await expect(runInDurableObject(env.DIRECTORY.getByName("global"), (g) => g.org({ op: "leave", org: id, code: omar.code }))).rejects.toThrow(/holds no orgs/);
  });

  it("ORG-170, prepared fields: the columns for the paid extras exist with their start values, and the answers have plan and managed_by", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    expect(await bookRows(d, "SELECT state, plan, paid_by, paid_until, proved_at, policy FROM orgs")).toEqual([{ state: "open", plan: "free", paid_by: null, paid_until: 0, proved_at: 0, policy: null }]);
    expect(await bookRows(d, "SELECT role, sig, until FROM org_members")).toEqual([{ role: "member", sig: null, until: 0 }]);
    expect((await op(omar, "org_get")).data).toMatchObject({ plan: "free", managed_by: null });
    // ORG-172, later: a paid org names the member who manages it (the first payer). No payment system writes this now.
    const sara = await member(`sara@${d}`);
    await bookRows(d, "UPDATE orgs SET plan = 'paid', paid_by = ?", omar.code);
    expect((await op(sara, "org_get")).data).toMatchObject({ plan: "paid", managed_by: omar.name });
    expect(((await join(await person(), `ali@${d}`)).data!.org as { managed_by: string }).managed_by).toBe(omar.name);
  });

  it("ORG-181, old client: an account that never asks is in no list, and nobody can name it from one", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    const old = await person();
    expect(names(await op(omar, "org_list"))).toEqual([]);
    expect(await boxRows(old, "SELECT 1 FROM meta WHERE k = 'org'")).toEqual([]);
    // A relay from before this feature: the op is unknown there, and a client says "this server has no orgs".
    expect((await op(omar, "org_unknown_thing")).error).toBe("bad_request");
  });
});

describe("an org member invites a person from outside", () => {
  it("ORG-221, an invite and its answers have no org field: the same fields as for an inviter who is an individual", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    const plain = await person();
    const lina = await person();
    const invite = async (from: Client, by: Client) => {
      const made = (await (await signedPost(from, "/invite", { payload: toHex(randomBytes(32)), expires_in_hours: 1 })).json()) as Record<string, unknown>;
      const got = (await (await signedPost(by, "/invite/accept", { token: made.token, relay: ORIGIN, payload: toHex(randomBytes(32)) })).json()) as Record<string, unknown>;
      return { made, got };
    };
    const a = await invite(omar, lina);
    const b = await invite(plain, await person());
    expect(Object.keys(a.made).sort()).toEqual(Object.keys(b.made).sort());
    expect(Object.keys(a.got).sort()).toEqual(Object.keys(b.got).sort());
    expect(a.got).toMatchObject({ ok: true, code: omar.code, username: omar.name });
    for (const x of [a.made, a.got]) {
      expect(Object.keys(x).filter((k) => /org|member|other|domain|colleague/i.test(k))).toEqual([]);
      expect(JSON.stringify(x)).not.toMatch(new RegExp(`${d}|${orgId(d)}`, "i"));
    }
    // ORG-225, no way into an org but the own check: the link put nobody into the org, and it opens no list.
    expect((await op(lina, "org_get")).data).toEqual({ org: false });
    expect((await op(lina, "org_list", { domain: d })).data).toEqual({ org: false });
    expect(await dumpBook(d)).not.toContain(lina.code);
    expect(await boxRows(lina, "SELECT 1 FROM meta WHERE k = 'org'")).toEqual([]);
    // ORG-227, the link works one time: a second person who got it passed on learns nothing, also not of the org.
    const second = await signedPost(await person(), "/invite/accept", { token: a.made.token, relay: ORIGIN, payload: toHex(randomBytes(32)) });
    expect(second.status).toBe(410);
    expect(await second.text()).not.toMatch(new RegExp(`\\borgs?\\b|${d}`, "i"));
  });

  it("ORG-229, no request tells if a code is in an org: the answers for a member and for an individual have the same fields", async () => {
    const d = company();
    const [omar, plain, lina] = [await member(`omar@${d}`), await person(), await person()];
    const keys = async (c: Client) => (await (await call(`/keys/${c.code}`)).json()) as Record<string, unknown>;
    const shape = (x: Record<string, unknown>) => Object.keys(x).sort();
    // GET /keys/<code>
    expect(shape(await keys(omar))).toEqual(shape(await keys(plain)));
    expect(shape(await keys(omar))).toEqual(["box_pk", "code", "ok", "sign_pk"]);
    // A message, a hidden notice (also an access request): one answer.
    const send = async (to: Client, session: string | null) => (await (await signedPost(lina, "/send", { env: peerEnvelope(lina, to, "x", session) })).json()) as Record<string, unknown>;
    for (const session of ["main", CONTROL_SESSION]) expect({ ...(await send(omar, session)), id: "" }).toEqual({ ...(await send(plain, session)), id: "" });
    // The lists of sessions and the state: refused for a stranger with the same words.
    for (const o of ["list_sessions", "get_status"]) {
      const [x, y] = [await op(lina, o, { code: omar.code }), await op(lina, o, { code: plain.code })];
      expect([x.status, x.error, x.message]).toEqual([y.status, y.error, y.message]);
    }
    // whoami of a member has no org field (an org field is only in org_get and org_list).
    expect(JSON.stringify((await op(omar, "whoami")).data)).not.toMatch(/org/i);
    expect(shape((await op(omar, "whoami")).data!)).toEqual(shape((await op(plain, "whoami")).data!));
    expect(shape((await op(omar, "username_get")).data!)).toEqual(shape((await op(plain, "username_get")).data!));
    expect(shape((await op(omar, "email_get")).data!)).toEqual(shape((await op(plain, "email_get")).data!));
  });
});

describe("the proof by the company (a DNS record): it lifts the limit of 25", () => {
  it("a member asks for the record; the company adds it; the next check finds it, and mailbox number 26 gets in", async () => {
    const d = company();
    const omar = await member(`omar@${d}`);
    await fill(d, DEFAULT_LIMITS.orgOpenPeople - 1);
    expect((await join(await person(), `n26@${d}`)).error).toBe("org_full");
    const ask = await op(omar, "org_prove", { domain: d });
    expect(ask.data).toEqual({ proved: false, name: `_peerlink.${d}`, value: expect.stringMatching(/^peerlink-org=[0-9a-f]{40}$/) });
    const value = (ask.data as { value: string }).value;
    // The same value for every member and each time: nothing is stored for the question.
    expect(((await op(await memberOfFull(d), "org_prove", { domain: d })).data as { value: string }).value).toBe(value);
    // A wrong record does not prove; the right one does.
    await dns(`type=TXT&name=_peerlink.${d}&data=${encodeURIComponent("peerlink-org=0000")}&data=${encodeURIComponent("v=spf1 -all")}`);
    expect((await op(omar, "org_prove", { domain: d })).data).toMatchObject({ proved: false });
    await dns(`type=TXT&name=_peerlink.${d}&data=${encodeURIComponent("v=spf1 -all")}&data=${encodeURIComponent(value)}`);
    expect((await op(omar, "org_prove", { domain: d })).data).toEqual({ proved: true });
    expect((await op(omar, "org_get")).data).toMatchObject({ org: true, proved: true });
    const r = await join(await person(), `n27@${d}`);
    expect(r.status).toBe(200);
    expect((r.data!.org as { others: number }).others).toBe(DEFAULT_LIMITS.orgOpenPeople + 1);
    // The record is taken away: at the next daily look the proof is gone, the members stay, and the limit is back.
    await dns(`type=TXT&name=_peerlink.${d}`);
    await bookRows(d, "UPDATE orgs SET checked = ?", today() - 1);
    expect((await op(omar, "org_get", { domain: d })).data).toMatchObject({ org: true, proved: false, others: DEFAULT_LIMITS.orgOpenPeople + 1 });
    expect((await join(await person(), `n28@${d}`)).error).toBe("org_full");
  });

  it("only a member can ask, and only for the domain of the own org; no DNS answer changes nothing; the value of another relay key or domain does not fit", async () => {
    const [d, other] = [company(), company()];
    const omar = await member(`omar@${d}`);
    const sara = await member(`sara@${other}`);
    const stranger = await person();
    expect(await op(stranger, "org_prove", { domain: d })).toMatchObject({ status: 409, error: "org_none" });
    expect(await op(sara, "org_prove", { domain: d })).toMatchObject({ status: 409, error: "org_none" });
    expect(await op(omar, "org_prove", {})).toMatchObject({ status: 409, error: "org_none" });
    const mine = ((await op(omar, "org_prove", { domain: d })).data as { value: string }).value;
    const hers = ((await op(sara, "org_prove", { domain: other })).data as { value: string }).value;
    expect(mine).not.toBe(hers);
    // The record of another domain at this domain proves nothing.
    await dns(`type=TXT&name=_peerlink.${d}&data=${encodeURIComponent(hers)}`);
    expect((await op(omar, "org_prove", { domain: d })).data).toMatchObject({ proved: false });
    await dns(`type=TXT&name=_peerlink.${d}&data=quiet`);
    expect(await op(omar, "org_prove", { domain: d })).toMatchObject({ status: 502, error: "dns_down" });
    expect(await bookRows(d, "SELECT proved_at FROM orgs")).toEqual([{ proved_at: 0 }]);
    await dns(`type=TXT&name=_peerlink.${d}`);
    // A proof gives no admin and no payment: the prepared fields stay as they are.
    await dns(`type=TXT&name=_peerlink.${d}&data=${encodeURIComponent(mine)}`);
    expect((await op(omar, "org_prove", { domain: d })).data).toEqual({ proved: true });
    expect(await bookRows(d, "SELECT plan, paid_by FROM orgs")).toEqual([{ plan: "free", paid_by: null }]);
    expect((await op(omar, "org_get")).data).toMatchObject({ managed_by: null, plan: "free", proved: true });
    await dns(`type=TXT&name=_peerlink.${d}`);
  });
});

/** An account that is a member of an org which is full: its row is written (no place is left for a join). */
async function memberOfFull(domain: string) {
  const p = await person();
  const id = orgId(domain);
  const base = (await bookRows<{ base: string }>(domain, "SELECT base FROM org_members WHERE code LIKE 'fk-%' LIMIT 1"))[0]!.base;
  await bookRows(domain, "INSERT INTO org_members (org, code, name, exact, base, key_version, since) VALUES (?, ?, ?, 'e', ?, 1, ?)", id, p.code, p.name, base, today());
  await boxRows(p, "INSERT OR REPLACE INTO meta (k, v) VALUES ('org', ?)", JSON.stringify({ id, state: "active" }));
  return p;
}

// ------------------------------------------------------------------ after the audit (audit/FINDINGS-org.md)

/** Work with exactly this many bits (solvePow gives at least that many: one more by chance would hide a "work_needed"). */
const exactPow = (challenge: string, bits: number): string => {
  for (let n = 0; ; n++) if (leadingZeroBits(sha256(powInput(challenge, String(n)))) === bits) return String(n);
};

describe("after the audit: org mails that outsiders cannot use up (F-O02)", () => {
  const keptBits = () => JSON.parse(env.LIMITS as unknown as string).mailPowBits + DEFAULT_LIMITS.orgKeptWorkBits;
  const work = (r: Answer) => [r.error, r.message];

  it("F-O02, a company's day: outsiders fill the 12 open places; the 13th asks from a dirty network and is refused; the employee from a clean network does more work and still joins", async () => {
    const d = company("victim");
    const [netA, netB] = [randomIp(), randomIp()];
    // Accounts that are in no org ask for codes to addresses that never answer. One network: 10 open mails a day.
    const got: string[] = [];
    for (let i = 0; i < 11; i++) got.push((await startOrg(await person(), `nobody${i}@${d}`, {}, netA)).error ?? "ok");
    expect(got).toEqual([...Array(10).fill("ok"), "mail_limit"]);
    // A second network: 2 more fill the 12 places of the domain that any request can use.
    for (let i = 11; i < 13; i++) expect((await startOrg(await person(), `nobody${i}@${d}`, {}, netB)).status, String(i)).toBe(200);
    expect(await bookRows(d, "SELECT mails FROM org_days")).toEqual([{ mails: 12 }]);
    // The next outsider from that network is not clean (its network has mails that nobody answered): no mail. Its try took
    // no place of the account, the network or the day.
    expect((await startOrg(await person(), `nobody13@${d}`, {}, netB)).error).toBe("org_domain_limit");
    expect(await bookRows(d, "SELECT mails FROM org_days")).toEqual([{ mails: 12 }]);
    // The real employee: a new account from a clean network. The relay asks for more work (a kept place), the helper does it.
    const sam = await person();
    const first = await startOrg(sam, `sam@${d}`, {}, randomIp(), 4);
    expect(first.status).toBe(200);
    expect((await mailsTo(`sam@${d}`)).length).toBe(1);
    expect((await op(sam, "email_code", { code: await newestCode(`sam@${d}`) })).status).toBe(200);
    // Without the work, a clean request hears that more is needed, and nothing was counted.
    const quick = await person();
    const ts = Date.now();
    const lazy = await op(quick, "org_start", { address: `quick@${d}`, ts, nonce: exactPow(orgWork(quick.code, `quick@${d}`, ts), 4) });
    expect(work(lazy)).toEqual(["work_needed", String(keptBits())]);
    expect(await bookRows(d, "SELECT mails FROM org_days")).toEqual([{ mails: 13 }]);
  }, 120_000);

  it("F-O02, the kept places: each one costs a clean account AND a clean network; 20 a day stays the end for a domain", async () => {
    const d = company("kept");
    const net = randomIp();
    for (let i = 0; i < 10; i++) expect((await startOrg(await person(), `a${i}@${d}`, {}, net)).status).toBe(200);
    for (let i = 10; i < 12; i++) expect((await startOrg(await person(), `a${i}@${d}`, {}, randomIp())).status).toBe(200);
    // An outsider with a fresh account on a fresh network does the work and takes a kept place ...
    const ip = randomIp();
    expect((await startOrg(await person(), `k0@${d}`, {}, ip)).status).toBe(200);
    // ... but the second fresh account on the same network does not: that network has a mail that nobody answered.
    expect((await startOrg(await person(), `k1@${d}`, {}, ip)).error).toBe("org_domain_limit");
    // 7 more fresh networks use up the day of the domain: 20, and not one more, also for a clean request.
    for (let i = 2; i < 9; i++) expect((await startOrg(await person(), `k${i}@${d}`, {}, randomIp())).status, String(i)).toBe(200);
    expect(await bookRows(d, "SELECT mails FROM org_days")).toEqual([{ mails: 20 }]);
    expect((await startOrg(await person(), `late@${d}`, {}, randomIp())).error).toBe("org_domain_limit");
  }, 120_000);

  it("F-O02, one account: each org mail that nobody answered costs more work, the third waits an hour, then no org mail for 7 days; a right code ends it", async () => {
    const d = company("acct");
    const eve = await person();
    const base = JSON.parse(env.LIMITS as unknown as string).mailPowBits as number;
    const quick = async (address: string) => {
      const ts = Date.now();
      return op(eve, "org_start", { address, ts, nonce: exactPow(orgWork(eve.code, address, ts), base) });
    };
    expect((await quick(`x0@${d}`)).status).toBe(200);
    await later(eve, 61_000);
    // A second address: one more bit of work.
    expect(work(await quick(`x1@${d}`))).toEqual(["work_needed", String(base + 1)]);
    expect((await startOrg(eve, `x1@${d}`)).status).toBe(200);
    await later(eve, 61_000);
    // A third address: an hour after the last one, and two more bits.
    const wait = await startOrg(eve, `x2@${d}`);
    expect(wait.error).toBe("org_wait");
    expect(Number(wait.message) - Date.now()).toBeGreaterThan(58 * 60_000);
    // A "new" for the address of the open code is no new address: no wait.
    expect((await startOrg(eve, `x1@${d}`)).status).toBe(200);
    await boxRows(eve, "UPDATE meta SET v = json_set(v, '$.last', ?) WHERE k = 'org_open'", Date.now() - 3_700_000);
    await later(eve, 61_000);
    expect(work(await quick(`x2@${d}`))).toEqual(["work_needed", String(base + 2)]);
    expect((await startOrg(eve, `x2@${d}`)).status).toBe(200);
    // Three that nobody answered: no org mail from this account for 7 days.
    await boxRows(eve, "UPDATE meta SET v = json_set(v, '$.last', ?) WHERE k = 'org_open'", Date.now() - 3_700_000);
    await later(eve, 61_000);
    const out = await startOrg(eve, `x3@${d}`);
    expect(out.error).toBe("org_wait");
    expect(Number(out.message) - Date.now()).toBeGreaterThan(6 * DAY);
    // What is kept for it: numbers and keyed hashes, no address.
    const row = (await boxRows<{ v: string }>(eve, "SELECT v FROM meta WHERE k = 'org_open'"))[0]!.v;
    expect(row).not.toContain(d);
    expect(JSON.parse(row)).toMatchObject({ n: 3, addr: addressHash("exact", `x2@${d}`) });
    // A right code: the account proved that it reads the mail, and the number is 0.
    const sara = await person();
    expect((await startOrg(sara, `sara@${d}`)).status).toBe(200);
    expect((await op(sara, "email_code", { code: await newestCode(`sara@${d}`) })).status).toBe(200);
    expect(await boxRows(sara, "SELECT v FROM meta WHERE k = 'org_open'")).toEqual([]);
  });

  it("F-O02, one mailbox that never answered: 2 org mails in 7 days, then the same answer and no mail; a mailbox that answered has the limits of every mail", async () => {
    const d = company("inbox");
    const target = `real.person@${d}`;
    for (let i = 0; i < 3; i++) expect((await startOrg(await person(), target, {}, randomIp())).data).toEqual({ ok: true, until: expect.any(Number), from: "login@relay.test" });
    expect((await mailsTo(target)).length).toBe(2);
    // The quiet one took no place of the domain's day and of the relay's day.
    expect(await bookRows(d, "SELECT mails FROM org_days")).toEqual([{ mails: 2 }]);
    // 7 days later: one more.
    await globalRows("UPDATE org_mailboxes SET first = first - ? WHERE base = ?", 7 * DAY + 1000, toHex(hmac(sha256, utf8("test-email-key-0123456789-0123456789"), emailHashInput("base", target))));
    expect((await startOrg(await person(), target, {}, randomIp())).status).toBe(200);
    expect((await mailsTo(target)).length).toBe(3);
    // A mailbox that answered: 3 an hour, as every mail.
    const known = `known@${d}`;
    const omar = await person();
    expect((await startOrg(omar, known)).status).toBe(200);
    expect((await op(omar, "email_code", { code: await newestCode(known) })).status).toBe(200);
    for (let i = 0; i < 2; i++) expect((await startOrg(await person(), known, {}, randomIp())).status).toBe(200);
    expect((await mailsTo(known)).length).toBe(3);
  });

  it("F-O02, the relay's org part of the day: the last 40% only for a clean request with more work", async () => {
    const day = new Date().toISOString().slice(0, 10);
    const all = mailPartOf(JSON.parse(env.LIMITS as unknown as string).mailsPerDay, "org");
    const open = openPartOf(all, DEFAULT_LIMITS.orgKeptPercent);
    const set = (n: number) => globalRows("INSERT INTO ip_codes (k, n, day) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n", `${day}:mail:org`, n, day);
    const was = (await globalRows<{ n: number }>("SELECT n FROM ip_codes WHERE k = ?", `${day}:mail:org`))[0]?.n ?? 0;
    try {
      const d = company("relayday");
      await set(open - 1);
      // The last open place; then an account that is not clean (it sent a mail that nobody answered) finds the day used up.
      const dirty = await person();
      expect((await startOrg(dirty, `d0@${d}`)).status).toBe(200);
      await later(dirty, 61_000);
      expect((await startOrg(dirty, `d1@${d}`)).error).toBe("mail_budget");
      // A clean one does more work and gets a kept place.
      expect((await startOrg(await person(), `c0@${d}`, {}, randomIp())).status).toBe(200);
      await set(all);
      expect((await startOrg(await person(), `c1@${d}`, {}, randomIp())).error).toBe("mail_budget");
    } finally {
      await set(was);
    }
    expect([openPartOf(40, 40), openPartOf(20, 40)]).toEqual([24, 12]);
  });
});

describe("after the audit: the same mailbox again (F-O03), notices (F-O04), the log (F-O05), a code alone (F-O01)", () => {
  it("F-O03, one member who leaves and joins again takes no new place of the 25 in 30 days, and the next colleague gets in", async () => {
    const d = company("rejoin");
    const omar = await member(`omar@${d}`);
    // 23 other mailboxes joined this month and left: with omar, 24 of the 25 places are used.
    for (let i = 0; i < 23; i++) await bookRows(d, "INSERT INTO org_joined (org, base, day) VALUES (?, ?, ?)", orgId(d), `left-${i}`, today());
    for (let i = 0; i < 2; i++) {
      expect((await op(omar, "org_leave")).data).toMatchObject({ was: true });
      await later(omar, 61_000);
      expect((await join(omar, `omar@${d}`)).status, String(i)).toBe(200);
    }
    // Before the audit these two joins took two places, and sara read "It has 25 mailboxes".
    expect((await bookRows<{ n: number }>(d, "SELECT COUNT(*) AS n FROM org_joined"))[0]!.n).toBe(24);
    expect((await join(await person(), `sara@${d}`)).status).toBe(200);
    const next = await join(await person(), `ali@${d}`);
    expect([next.error, next.message]).toEqual(["org_full_new", `25 ${(today() + 30) * DAY}`]);
  }, 120_000);

  it("F-O04, a look for a colleague's notice has its own number: the person's own 10 looks stay", async () => {
    const d = company("notices");
    const ali = await member(`ali@${d}`);
    for (let i = 0; i < 2 * DEFAULT_LIMITS.orgListsPerCodeDay; i++) expect((await op(ali, "org_list", { for: "notice" })).status, String(i)).toBe(200);
    expect(await op(ali, "org_list", { for: "notice" })).toMatchObject({ status: 429, error: "org_list_limit", message: "20" });
    for (let i = 0; i < DEFAULT_LIMITS.orgListsPerCodeDay; i++) expect((await op(ali, "org_list")).status, String(i)).toBe(200);
    expect(await op(ali, "org_list")).toMatchObject({ status: 429, error: "org_list_limit", message: "10" });
  });

  it("F-O01, a code alone is useless: only the account that asked, for 15 minutes, one time, 5 tries; anybody else's try opens nothing", async () => {
    const d = company("leak");
    const [omar, eve, sara] = [await person(), await person(), await person()];
    expect((await startOrg(omar, `omar@${d}`)).status).toBe(200);
    const code = await newestCode(`omar@${d}`);
    // Another account with no code of its own; another account with an open code of its own: nothing opens.
    expect((await op(eve, "email_code", { code })).error).toBe("no_code");
    expect((await startOrg(sara, `sara@${d}`)).status).toBe(200);
    expect((await op(sara, "email_code", { code })).error).toBe("code_wrong");
    expect((await op(sara, "org_get")).data).toEqual({ org: false });
    expect((await op(eve, "org_get")).data).toEqual({ org: false });
    // The account that asked, after its 15 minutes: nothing.
    await boxRows(omar, "UPDATE mail_code SET until = ?", Date.now() - 1000);
    expect((await op(omar, "email_code", { code })).error).toBe("code_old");
    expect((await op(omar, "org_get")).data).toEqual({ org: false });
  });

  it("F-O05, nothing of an address or a domain is in any log line: a join, a list, a leave, the operator, a pause with no operator, mail and DNS down, every refusal", async () => {
    const lines: string[] = [];
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map((x) => (x instanceof Error ? `${x.message} ${x.stack}` : typeof x === "string" ? x : JSON.stringify(x))).join(" "))));
    const d = company("loggedcorp");
    const boss = await operator();
    const opBox = env.MAILBOX.getByName(boss.code);
    try {
      const omar = await member(`omar.secret@${d}`);
      const sara = await member(`sara.secret@${d}`);
      expect((await op(omar, "org_list")).status).toBe(200);
      expect((await op(omar, "org_leave")).status).toBe(200);
      expect((await join(omar, `omar.secret+pc@${d}`)).status).toBe(200);
      expect((await startOrg(await person(), `x.secret@gmail.com`)).error).toBe("org_public");
      expect((await startOrg(await person(), `x.secret@quiet.${d}`)).error).toBe("mail_down");
      await down(true);
      expect((await startOrg(await person(), `down.secret@${d}`)).error).toBe("mail_down");
      await down(false);
      expect((await op(boss, "org_close", { domain: d })).status).toBe(200);
      expect((await op(boss, "org_open", { domain: d })).status).toBe(200);
      expect((await op(boss, "org_remove", { domain: d, name: sara.name })).status).toBe(200);
      // No operator gets the alert of a pause now (its mailbox does not answer): the log is the only place left.
      await runInDurableObject(opBox, (m) => void ((m as unknown as { keyCache: unknown }).keyCache = null));
      await bookRows(d, "UPDATE orgs SET checked = ?", today() - 1);
      await dns(`type=MX&name=${d}&data=${encodeURIComponent("5 gmail-smtp-in.l.google.com.")}`);
      expect((await op(omar, "org_get", { domain: d })).data).toMatchObject({ org: true, state: "paused" });
      const all = lines.join("\n");
      // The pause was logged, with the keyed id of the org only.
      expect(all).toContain(`Org id: ${orgId(d)}`);
      for (const secret of [d, d.split(".")[0]!, "omar.secret", "sara.secret", "x.secret", "down.secret", "gmail.com", omar.name, sara.name]) expect(all, secret).not.toContain(secret);
    } finally {
      for (const s of spies) s.mockRestore();
      await runInDurableObject(opBox, (m) => void ((m as unknown as { keyCache: unknown }).keyCache = undefined));
      await dns(`type=MX&name=${d}`);
    }
  });
});
