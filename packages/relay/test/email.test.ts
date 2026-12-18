// The verified email (UEM-*: cases of the design). The mail company and the DNS are test/outside.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { DEFAULT_LIMITS, mailPartOf, HDR_CODE, HDR_SIG, HDR_TIME, emailOf, emailTypo, emailWork, fromB64, fromUtf8, leadingZeroBits, mailCodeOf, maskEmail, openSealBox, powInput, requestMessage, toHex, utf8, type SystemPlain } from "@peerlink/protocol";
import { sha256 } from "@noble/hashes/sha2.js";
import { EmailDesk, codeMail, computerName, domainTakesMail, emailOn, publicMailbox, sendMail } from "../src/email.ts";
import { ORIGIN, connect, newClient, postJson, randomIp, register, sig, signedPost, solvePow, type Client } from "./helpers.ts";
import { OP_BOX_SK, OP_SIGN_SK } from "./operator.ts";
import type { Mail } from "./outside.ts";

interface Answer {
  status: number;
  error?: string;
  message?: string;
  data?: { email?: boolean; at?: number; off_at?: number; ok?: boolean; until?: number; work?: number; can?: boolean };
}
let tick = 0;
async function op(c: Client, name: string, args: Record<string, unknown> = {}, ip = randomIp()): Promise<Answer> {
  const body = { op: name, args, net: "client-made" };
  const ts = Date.now() + (tick = (tick + 1) % 1000);
  const msg = requestMessage("POST", ORIGIN, "/op", ts, toHex(sha256(utf8(JSON.stringify(body)))));
  const r = await postJson("/op", body, { [HDR_CODE]: c.code, [HDR_TIME]: String(ts), [HDR_SIG]: sig(c, msg), "cf-connecting-ip": ip });
  return { status: r.status, ...((await r.json()) as object) };
}
let names = 0;
async function person(): Promise<Client> {
  const c = newClient();
  await register(c);
  expect((await op(c, "username_claim", { name: `mail-user-${String.fromCharCode(97 + (names % 26))}${String.fromCharCode(97 + (Math.floor(names / 26) % 26))}q${++names}` })).status).toBe(200);
  return c;
}
/** Ask for a code, with the work done. */
function start(c: Client, address: string, more: Record<string, unknown> = {}, ip?: string): Promise<Answer> {
  const ts = Date.now();
  const nonce = solvePow(emailWork(c.code, emailOf(address)?.exact ?? "", ts), 4);
  return op(c, "email_start", { address, ts, nonce, ...more }, ip);
}
const outside = async (path: string): Promise<Mail[]> => (await (await fetch(`http://outside.test${path}`)).json()) as Mail[];
const mailsTo = (to: string): Promise<Mail[]> => outside(`/?to=${encodeURIComponent(to)}`);
const codeIn = (m: Mail): string => /^Your code: (\d{4} \d{4})$/m.exec(m.text)![1]!;
const newestCode = async (to: string): Promise<string> => codeIn((await mailsTo(to)).at(-1)!);
const mailbox = (c: Client) => env.MAILBOX.getByName(c.code);
const directory = () => env.DIRECTORY.getByName("global");
/** The last code was sent this long ago. */
const later = (c: Client, ms: number) => runInDurableObject(mailbox(c), (_m, s) => void s.storage.sql.exec("UPDATE mail_code SET sent = sent - ?, until = until - ?", ms, ms));
const rows = <T>(q: string, ...a: Array<string | number>) => runInDurableObject(directory(), (_d, s) => s.storage.sql.exec(q, ...a).toArray() as unknown as T[]);
/** A person with a checked address. */
async function verified(address: string, c?: Client): Promise<Client> {
  const p = c ?? (await person());
  const s = await start(p, address);
  expect(s.status, JSON.stringify(s)).toBe(200);
  expect((await op(p, "email_code", { code: await newestCode(emailOf(address)!.exact) })).data).toMatchObject({ email: true });
  return p;
}
const DAY = 24 * 3600_000;
let box = 0;
const fresh = (domain = "mail.example"): string => `box${++box}@${domain}`;

afterEach(async () => void (await outside("/down?on=0")));

describe("the form of an address and of a code", () => {
  it("UEM-036/040/041: one clean form; everything that could be a second receiver or a header is refused", () => {
    expect(emailOf("  Sara@Example.COM ")).toEqual({ exact: "sara@example.com", base: "sara@example.com", domain: "example.com" });
    expect(emailOf("a@münchen.example")!.exact).toBe("a@xn--mnchen-3ya.example");
    expect(emailOf("a@💌.example")!.domain).toMatch(/^xn--/);
    for (const bad of ["", "sara", "@x.example", "a@b", "a@@b.example", "a@b@c.example", '"a b"@x.example', "a b@x.example", "a@x.example,b@y.example", "a@x.example\nBcc: b@y.example", "a@x.example\r\n", "a@x.example;", "<a@x.example>", "a..b@x.example", ".a@x.example", "a.@x.example", "a@-x.example", "a@x..example", "a@127.0.0.1", "a@[::1]", "a@x.example:25", "a@x.example/y", "سارة@x.example", "a​@x.example", "a@x‮.example", `${"a".repeat(65)}@x.example`, `a@${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(60)}.example.example`, null, 5])
      expect(emailOf(bad), JSON.stringify(bad)).toBeNull();
  });

  it("UEM-037/039: base is the mailbox (no +tag, no dots at Gmail), exact is what was typed", () => {
    expect(emailOf("sara.ali+work@gmail.com")).toMatchObject({ exact: "sara.ali+work@gmail.com", base: "saraali@gmail.com" });
    expect(emailOf("sara.ali@googlemail.com")).toMatchObject({ base: "saraali@gmail.com" });
    expect(emailOf("sara.ali+x@mail.example")).toMatchObject({ base: "sara.ali@mail.example" });
    expect(emailOf("+x@mail.example")).toMatchObject({ base: "+x@mail.example" });
  });

  it("UEM-042: a typing mistake in a famous domain; the masked form shows one letter", () => {
    expect(emailTypo(emailOf("sara@gmial.com")!)).toBe("sara@gmail.com");
    expect(emailTypo(emailOf("sara@gmail.com")!)).toBeNull();
    expect(maskEmail(emailOf("sara.ali@gmail.com")!)).toBe("s···@gmail.com");
  });

  it("UEM-035: spaces, a hyphen and Arabic or Persian digits in the code", () => {
    for (const t of ["48217730", "4821 7730", "4821-7730", " 4821 7730\n", "٤٨٢١٧٧٣٠", "۴۸۲۱ ۷۷۳۰", "‎4821 7730"]) expect(mailCodeOf(t), t).toBe("48217730");
    for (const t of ["4821773", "482177301", "4821x7730", "", 48217730, null]) expect(mailCodeOf(t), String(t)).toBeNull();
  });

  it("UEM-044: mailboxes that everybody can open, also below them", () => {
    for (const d of ["mailinator.com", "x.mailinator.com", "yopmail.com"]) expect(publicMailbox(d), d).toBe(true);
    for (const d of ["gmail.com", "notmailinator.com", "mailinator.com.example"]) expect(publicMailbox(d), d).toBe(false);
  });

  it("a computer's name in the mail never becomes a link", () => {
    expect(computerName("  Office PC  ")).toBe("Office PC");
    expect(computerName("http://evil.example/login now")).toBe("http evil example login now");
    expect(computerName("a\nb<b>‮")).toBe("a b b");
    expect(computerName("x".repeat(50))).toHaveLength(30);
    expect(codeMail("48217730", "").text).not.toContain('""');
  });
});

describe("proving an address", () => {
  it("UEM-030: the right code in time: checked; only two keyed hashes are kept; ready says it", async () => {
    const [c, to] = [await person(), fresh()];
    expect((await op(c, "email_get")).data).toEqual({ email: false, work: 4, can: true });
    const before = await connect(c, "one");
    before.close();
    const s = await start(c, to, { computer: "Office PC" });
    expect(s.data).toEqual({ ok: true, until: expect.any(Number), from: "login@relay.test" });
    const [m, ...more] = await mailsTo(to);
    expect(more).toEqual([]);
    const code = codeIn(m!);
    expect(m).toMatchObject({ from: "peerlink <login@relay.test>", to: [to], subject: `${code} is your peerlink code` });
    expect(m!.text).toContain('on the computer "Office PC"');
    expect(m!.text + m!.html).not.toMatch(/https?:|www\.|mail-user/);
    expect((await op(c, "email_code", { code })).data).toEqual({ email: true, at: expect.any(Number) });
    expect((await op(c, "email_get")).data).toMatchObject({ email: true });
    // Nothing in any table holds the address or the code.
    const all = await runInDurableObject(directory(), (_d, st) => dump(st)).then(async (d) => d + (await runInDurableObject(mailbox(c), (_m, st) => dump(st))));
    expect(all).not.toContain(to.split("@")[0]);
    expect(all).not.toContain("mail.example");
    expect(all).not.toContain(code.replace(" ", ""));
    const ws = await call_ready(c);
    expect(ws.email).toBe(true);
    // The same code again: it is used up.
    expect((await op(c, "email_code", { code })).error).toBe("no_code");
    expect((await start(c, to)).error).toBe("same_email");
  });

  it("no username: first choose one. A wrong address, a public mailbox and no work: refused before a mail", async () => {
    const none = newClient();
    await register(none);
    expect((await start(none, fresh())).error).toBe("need_username");
    const c = await person();
    expect((await start(c, "not an address")).error).toBe("bad_address");
    expect((await start(c, "a@x.example,b@y.example")).error).toBe("bad_address");
    expect((await start(c, fresh("mailinator.com"))).error).toBe("public_mailbox");
    const to = fresh();
    // A nonce that does not fit (with 4 bits, one in 16 does).
    const ts = Date.now();
    const bits = (nonce: string) => leadingZeroBits(sha256(powInput(emailWork(c.code, to, ts), nonce)));
    const nonce = ["a", "b", "c", "d"].find((n) => bits(n) < 4)!;
    for (const bad of [{ ts, nonce }, { ts: ts - 3600_000 }, { nonce: undefined }]) expect((await start(c, to, bad)).error, JSON.stringify(bad)).toBe("work_needed");
    expect((await start(c, to, { ts, nonce })).message).toBe("4");
    expect(await mailsTo(to)).toEqual([]);
    // The server adds the network itself, so this works over signed HTTP only.
    const ws = await connect(c, "one");
    expect(await ws.req("email_start", { address: to })).toMatchObject({ ok: false });
    ws.close();
  });

  it("UEM-043: a domain that gets no mail; with no DNS answer the mail goes out", async () => {
    const c = await person();
    for (const d of ["nomail.example", "null.example", "empty.example"]) expect((await start(c, fresh(d))).error, d).toBe("no_mail_there");
    expect(await domainTakesMail("aonly.example")).toBe(true);
    expect(await domainTakesMail("quiet.example")).toBe(true);
    const to = fresh("aonly.example");
    expect((await start(c, to)).status).toBe(200);
    expect(await mailsTo(to)).toHaveLength(1);
  });

  it("UEM-031: five wrong codes: dead, also for the right one; UEM-032: the code is useless in another person's hands", async () => {
    const [c, other, to] = [await person(), await person(), fresh()];
    await start(c, to);
    const code = await newestCode(to);
    expect((await op(other, "email_code", { code })).error).toBe("no_code");
    const wrong = code.startsWith("1") ? "20000000" : "10000000";
    const left = [];
    for (let i = 0; i < 4; i++) left.push((await op(c, "email_code", { code: wrong })).message);
    expect(left).toEqual(["4", "3", "2", "1"]);
    expect((await op(c, "email_code", { code: "12" })).status).toBe(400);
    expect((await op(c, "email_code", { code: wrong })).error).toBe("code_dead");
    expect((await op(c, "email_code", { code })).error).toBe("no_code");
    expect((await op(c, "email_get")).data).toMatchObject({ email: false });
  });

  it("guesses at the same moment are counted one by one", async () => {
    const [c, to] = [await person(), fresh()];
    await start(c, to);
    const r = await Promise.all(Array.from({ length: 8 }, (_, i) => op(c, "email_code", { code: `0000000${i}` })));
    expect(r.filter((x) => x.error === "code_wrong").length).toBeLessThanOrEqual(4);
    expect((await op(c, "email_code", { code: await newestCode(to) })).error).toBe("no_code");
  });

  it("UEM-033: too late; UEM-034: only the newest code; UEM-050: two windows get one mail", async () => {
    const [c, to] = [await person(), fresh()];
    const both = await Promise.all([start(c, to), start(c, to)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 429]);
    expect(both.find((r) => r.status === 429)!.error).toBe("code_wait");
    expect(await mailsTo(to)).toHaveLength(1);
    const first = await newestCode(to);
    const wait = await start(c, to);
    expect([wait.error, Number(wait.message) > 0 && Number(wait.message) <= 60]).toEqual(["code_wait", true]);
    await later(c, 61_000);
    expect((await start(c, to)).status).toBe(200);
    const second = await newestCode(to);
    if (first !== second) expect((await op(c, "email_code", { code: first })).error).toBe("code_wrong");
    await later(c, 16 * 60_000);
    expect((await op(c, "email_code", { code: second })).error).toBe("code_old");
    expect((await op(c, "email_code", { code: second })).error).toBe("code_old");
    expect((await start(c, to)).status).toBe(200);
  });

  it("15 minutes after the mail nothing of the code is left, also when the person never comes back", async () => {
    const one = fresh();
    const c = await verified(one);
    await start(c, fresh(), { old: one });
    const open = () => runInDurableObject(mailbox(c), (_m, s) => [...s.storage.sql.exec<{ old_enc: string | null }>("SELECT old_enc FROM mail_code")].map((r) => typeof r.old_enc));
    expect(await open()).toEqual(["string"]);
    expect(await runInDurableObject(mailbox(c), async (_m, s) => Math.round(((await s.storage.getAlarm())! - Date.now()) / 60_000))).toBe(15);
    await later(c, 15 * 60_000);
    expect(await runDurableObjectAlarm(mailbox(c))).toBe(true);
    expect(await open()).toEqual([]);
  });

  it("UEM-047: an address of another username: the same answer, the mail says it, and no code can be right", async () => {
    const to = fresh();
    const owner = await verified(to);
    const c = await person();
    const a = await start(c, to);
    expect(a.data).toEqual({ ok: true, until: expect.any(Number), from: "login@relay.test" });
    const m = (await mailsTo(to)).at(-1)!;
    expect(m.text).toContain("belongs to a peerlink username already. Nothing was changed.");
    expect(m.text + m.subject).not.toMatch(/\d{4} \d{4}|mail-user/);
    expect((await op(c, "email_code", { code: "12345678" })).error).toBe("code_wrong");
    expect((await op(owner, "email_get")).data).toMatchObject({ email: true });
  });

  it("UEM-037/039: one mailbox has one username, also with +tag and with dots at Gmail", async () => {
    await verified("dots.one@gmail.com");
    for (const same of ["dots.one+b@gmail.com", "d.ots.one@gmail.com"]) {
      const c = await person();
      expect((await start(c, same)).status).toBe(200);
      expect((await mailsTo(same)).at(-1)!.text, same).toContain("belongs to a peerlink username already");
    }
  });

  it("two people prove one new address at the same moment: one gets it", async () => {
    const [a, b, to] = [await person(), await person(), fresh()];
    await start(a, to);
    const first = await newestCode(to);
    await start(b, to);
    expect((await op(a, "email_code", { code: first })).status).toBe(200);
    expect((await op(b, "email_code", { code: await newestCode(to) })).error).toBe("email_taken");
  });
});

describe("limits", () => {
  it("UEM-045/046/049: a mail that cannot go out leaves no open code, and does not count", async () => {
    const [c, to] = [await person(), fresh()];
    const ip = randomIp();
    await outside("/down?on=1");
    for (let i = 0; i < 7; i++) expect((await start(c, to, {}, ip)).error).toBe("mail_down");
    expect((await op(c, "email_code", { code: "12345678" })).error).toBe("no_code");
    await outside("/down?on=0");
    const bounce = await start(c, fresh("bounce.example"), {}, ip);
    expect([bounce.error, bounce.message]).toEqual(["no_mail_there", "mail to this address does not arrive"]);
    expect((await start(c, to, {}, ip)).status).toBe(200);
    // An address that does not exist counts, so nobody can try them without end.
    await later(c, 61_000);
    for (let i = 0; i < 3; i++) expect((await start(c, fresh("bounce.example"), {}, ip)).error).toBe("no_mail_there");
    expect((await start(c, fresh("bounce.example"), {}, ip)).error).toBe("mail_limit");
  });

  it("5 mails a day for one computer; 10 for one network", async () => {
    const [c, ip] = [await person(), randomIp()];
    for (let i = 0; i < 5; i++) {
      expect((await start(c, fresh(), {}, ip)).status).toBe(200);
      await later(c, 61_000);
    }
    expect((await start(c, fresh(), {}, ip)).error).toBe("mail_limit");
    const d = await person();
    for (let i = 0; i < 5; i++) {
      expect((await start(d, fresh(), {}, ip)).status).toBe(200);
      await later(d, 61_000);
    }
    const e = await person();
    expect((await start(e, fresh(), {}, ip)).message).toContain("this network");
    expect((await start(e, fresh())).status).toBe(200);
  });

  it("a stranger's mailbox gets 3 mails an hour and 5 a day, also as +1, +2; the one who asks sees no difference", async () => {
    const name = `victim${++box}`;
    const send = async (i: number) => (await start(await person(), `${name}+${i}@mail.example`)).status;
    for (let i = 0; i < 5; i++) expect(await send(i)).toBe(200);
    const got = async () => (await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map((i) => mailsTo(`${name}+${i}@mail.example`)))).flat().length;
    expect(await got()).toBe(3);
    await rows("UPDATE mails_to SET at = at - ?", 3601_000);
    for (let i = 5; i < 8; i++) expect(await send(i)).toBe(200);
    expect(await got()).toBe(5);
  });

  it("UEM-048: the daily budget: the operator hears at 70% and at the end, once each; nothing is half done", async () => {
    const operator = newClient({ signSk: OP_SIGN_SK, boxSk: OP_BOX_SK });
    await register(operator).catch(() => {});
    const ws = await connect(operator, "op");
    const day = new Date().toISOString().slice(0, 10);
    const half = mailPartOf(JSON.parse(env.LIMITS as string).mailsPerDay, "new");
    const set = (n: number) => rows("INSERT INTO ip_codes (k, n, day) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET n = excluded.n", `${day}:mail:new`, n, day);
    const was = (await rows<{ n: number }>("SELECT n FROM ip_codes WHERE k = ?", `${day}:mail:new`))[0]?.n ?? 0;
    try {
      await set(half * 0.7 - 1);
      expect((await start(await person(), fresh())).status).toBe(200);
      expect((await start(await person(), fresh())).status).toBe(200);
      await set(half);
      const [c, to] = [await person(), fresh()];
      expect((await start(c, to)).error).toBe("mail_budget");
      expect((await start(c, to)).error).toBe("mail_budget");
      expect(await mailsTo(to)).toEqual([]);
      expect((await op(c, "email_code", { code: "12345678" })).error).toBe("no_code");
      const heard: string[] = [];
      for (let i = 0; i < 2; i++) {
        const f = await ws.next((x) => x.t === "env");
        const p = JSON.parse(fromUtf8(openSealBox(fromB64((f.env as { ciphertext: string }).ciphertext), operator.boxPk, operator.boxSk))) as SystemPlain;
        heard.push(`${p.event} ${String(p.data?.percent)} ${String(p.data?.metric)}`);
      }
      expect(heard).toEqual(["usage_alert 70 mails_new", "usage_alert 100 mails_new"]);
      await new Promise((r) => setTimeout(r, 200));
      expect(ws.frames.filter((x) => x.t === "env")).toEqual([]);
    } finally {
      await set(was);
      ws.close();
    }
  });
});

describe("change and remove", () => {
  it("UEM-054/055/056: a change needs the old address, typed; the old mailbox hears it and can come back for 7 days", async () => {
    const [one, two, three] = [fresh(), fresh(), fresh()];
    const c = await verified(one);
    expect((await start(c, two)).error).toBe("old_needed");
    expect((await start(c, two, { old: three })).error).toBe("old_wrong");
    expect((await start(c, two, { old: "nonsense" })).error).toBe("old_wrong");
    // The new address gets no mail: the old one stays.
    expect((await start(c, fresh("nomail.example"), { old: one })).error).toBe("no_mail_there");
    expect((await start(c, two, { old: one })).status).toBe(200);
    expect((await op(c, "email_get")).data).toMatchObject({ email: true });
    const before = (await mailsTo(one)).length;
    expect((await op(c, "email_code", { code: await newestCode(two) })).status).toBe(200);
    const told = await mailsTo(one);
    expect(told).toHaveLength(before + 1);
    expect(told.at(-1)!.text).toContain("was changed");
    expect(told.at(-1)!.text).not.toContain(two);
    // Nobody else gets the old address in these days; its owner takes it back with a code to it, and without the new one.
    const d = await person();
    await start(d, one);
    expect((await mailsTo(one)).at(-1)!.text).toContain("belongs to a peerlink username already");
    await later(c, 61_000);
    await rows("UPDATE mails_to SET at = at - ?", DAY / 2);
    expect((await start(c, one)).status).toBe(200);
    expect((await op(c, "email_code", { code: await newestCode(one) })).status).toBe(200);
    expect((await start(c, one)).error).toBe("same_email");
    // After 7 days the old one (now "two") is gone from the database.
    await rows("UPDATE emails SET until = until - ? WHERE person = ? AND until > 0", 7 * DAY, c.code);
    expect((await op(c, "email_get")).data).toMatchObject({ email: true });
    expect(await rows("SELECT state FROM emails WHERE person = ?", c.code)).toEqual([{ state: "active" }]);
  });

  it("5 wrong old addresses a day, then also the right one waits", async () => {
    const one = fresh();
    const c = await verified(one);
    for (let i = 0; i < 5; i++) expect((await op(c, "email_off", { address: fresh() })).error).toBe("old_wrong");
    expect((await op(c, "email_off", { address: one })).error).toBe("mail_limit");
    expect((await start(c, fresh(), { old: one })).error).toBe("mail_limit");
    expect((await op(c, "email_get")).data).toMatchObject({ email: true });
  });

  it("UEM-059: removed at once with the address: no hash stays, and another person can use the address", async () => {
    const one = fresh();
    const c = await verified(one);
    expect((await op(c, "email_off", { address: one.toUpperCase() })).data).toEqual({ email: false });
    expect(await rows("SELECT * FROM emails WHERE person = ?", c.code)).toEqual([]);
    expect((await call_ready(c)).email).toBe(false);
    await verified(one);
    expect((await op(c, "email_off")).data).toEqual({ email: false }); // nothing to remove: no error
  });

  it("removed without the address: in 7 days; the address typed again keeps it", async () => {
    const one = fresh();
    const c = await verified(one);
    const off = (await op(c, "email_off")).data!;
    expect(Math.round((off.off_at! - Date.now()) / DAY)).toBe(7);
    expect((await call_ready(c)).email).toBe(true);
    expect((await start(c, one)).error).toBe("same_email");
    expect((await op(c, "email_get")).data).toEqual({ email: true, at: expect.any(Number), work: 4, can: true });
    await op(c, "email_off");
    await rows("UPDATE emails SET until = until - ? WHERE person = ?", 7 * DAY + 1000, c.code);
    expect((await op(c, "email_get")).data).toMatchObject({ email: false });
    expect(await rows("SELECT * FROM emails WHERE person = ?", c.code)).toEqual([]);
  });

  it("uninstall: the hash stays for the same address; with forget nothing stays", async () => {
    const one = fresh();
    const c = await verified(one);
    expect((await signedPost(c, "/op", { op: "unregister", args: {} })).status).toBe(200);
    expect(await rows("SELECT state FROM emails WHERE person = ?", c.code)).toEqual([{ state: "left" }]);
    // The person comes back with new keys and the same mailbox.
    const again = await verified(one);
    expect(await rows("SELECT person, prev, state FROM emails WHERE person = ?", again.code)).toEqual([{ person: again.code, prev: c.code, state: "active" }]);
    expect((await signedPost(again, "/op", { op: "unregister", args: { forget: true } })).status).toBe(200);
    expect(await rows("SELECT * FROM emails WHERE person = ?", again.code)).toEqual([]);
  });
});

describe("a relay without mail, and the key", () => {
  it("UEM-060: no mail company, no key, a short key or the switch: off, as a relay without this feature", async () => {
    const full = { RESEND_API_KEY: "x", EMAIL_KEY: "k".repeat(32), MAIL_FROM: "login@x.example" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(emailOn(full, DEFAULT_LIMITS)).toBe(true);
    expect(emailOn({}, DEFAULT_LIMITS)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(emailOn({ ...full, EMAIL_KEY: "short" }, DEFAULT_LIMITS)).toBe(false);
    expect(emailOn({ ...full, EMAIL_KEY: undefined }, DEFAULT_LIMITS)).toBe(false);
    expect(warn.mock.calls.flat().join("\n")).toMatch(/EMAIL_KEY.*missing/);
    expect(emailOn({ ...full, MAIL_FROM: "" }, DEFAULT_LIMITS)).toBe(false);
    expect(emailOn(full, { ...DEFAULT_LIMITS, mailsPerDay: 0 })).toBe(false);
    // The state between the deploy and the secret (docs/RELEASING.md): the binding of Cloudflare Email is there, EMAIL_KEY not.
    const binding = { send: async () => ({ messageId: "1" }) };
    expect(emailOn({ EMAIL: binding as never, MAIL_FROM: "login@peerlink-cli.com" }, DEFAULT_LIMITS)).toBe(false);
    expect(emailOn({ EMAIL: binding as never, MAIL_FROM: "login@peerlink-cli.com", EMAIL_KEY: "k".repeat(32) }, DEFAULT_LIMITS)).toBe(true);
    warn.mockRestore();
    // The operations say it, and removing still works.
    const one = fresh();
    const c = await verified(one);
    await runInDurableObject(mailbox(c), async (_m, st) => {
      // (No mail company at all; and the binding with no EMAIL_KEY: the same answer, "this server sends no mail".)
      const noKey = new EmailDesk(st.storage.sql, { ...env, RESEND_API_KEY: undefined, EMAIL: { send: async () => ({}) }, EMAIL_KEY: undefined } as never, DEFAULT_LIMITS);
      expect(noKey.on()).toBe(false);
      await expect(noKey.start(c.code, "x", { address: one }, "net")).rejects.toThrow(/^email_off: this peerlink server sends no mail$/);
      const desk = new EmailDesk(st.storage.sql, { ...env, RESEND_API_KEY: undefined, EMAIL: undefined } as never, DEFAULT_LIMITS);
      expect(desk.on()).toBe(false);
      await expect(desk.start(c.code, "x", { address: one }, "net")).rejects.toThrow(/^email_off: this peerlink server sends no mail$/);
      await expect(desk.code(c.code, { code: "12345678" })).rejects.toThrow(/^email_off/);
      expect(await desk.state(c.code)).toMatchObject({ email: true, can: false });
      expect(await desk.off(c.code, { address: one })).toEqual({ email: false });
    });
  });

  it("UEM-060: another key than before: off, and nothing is written with it", async () => {
    const one = fresh();
    const c = await verified(one);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const n = (await rows("SELECT * FROM emails")).length;
    await runInDurableObject(mailbox(c), async (_m, st) => {
      const desk = new EmailDesk(st.storage.sql, { ...env, EMAIL_KEY: "another-key-0123456789-0123456789-01" } as never, DEFAULT_LIMITS);
      await expect(desk.start(c.code, "x", { address: fresh() }, "net")).rejects.toThrow(/^email_off/);
    });
    expect(error.mock.calls.flat().join("\n")).toContain("EMAIL_KEY is not the key");
    error.mockRestore();
    expect(await rows("SELECT * FROM emails")).toHaveLength(n);
  });

  it("the mail company: Cloudflare first, Resend when Cloudflare cannot; a bad address is not tried twice; UEM-062: no address in a log", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const seen: unknown[] = [];
    const cf = (fail?: string) => ({
      send: async (m: unknown) => {
        if (fail) throw Object.assign(new Error(`cannot send to secret-person@mail.example`), { code: fail });
        seen.push(m);
        return { messageId: "1" };
      },
    });
    const base = { EMAIL_KEY: "k".repeat(32), MAIL_FROM: "login@relay.test" };
    const to = "secret-person@mail.example";
    expect(await sendMail({ ...base, EMAIL: cf() as never, RESEND_API_KEY: "x" }, to, "s", "a\n\nb <c>")).toBe("sent");
    expect(seen).toEqual([{ to, from: { email: "login@relay.test", name: "peerlink" }, subject: "s", text: "a\n\nb <c>", html: "<p>a</p>\n<p>b &lt;c&gt;</p>" }]);
    expect(await mailsTo(to)).toEqual([]);
    expect(await sendMail({ ...base, EMAIL: cf("E_DAILY_LIMIT_EXCEEDED") as never, RESEND_API_KEY: "x" }, to, "s", "t")).toBe("sent");
    expect(await mailsTo(to)).toHaveLength(1);
    expect(await sendMail({ ...base, EMAIL: cf("E_RECIPIENT_SUPPRESSED") as never, RESEND_API_KEY: "x" }, to, "s", "t")).toBe("undeliverable");
    expect(await sendMail({ ...base, EMAIL: cf("E_RECIPIENT_PLAN_RESTRICTED") as never }, to, "s", "t")).toBe("down");
    expect(await sendMail(base, to, "s", "t")).toBe("down");
    expect(await mailsTo(to)).toHaveLength(1);
    const log = error.mock.calls.flat().map(String).join("\n");
    expect(log).toContain("E_RECIPIENT_PLAN_RESTRICTED");
    expect(log).not.toContain("secret-person");
    error.mockRestore();
  });

  it("UEM-062: a whole flow with every error writes no address and no code to the log", async () => {
    const logs: string[] = [];
    const spies = (["log", "warn", "error", "info", "debug"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void logs.push(a.map((x) => (x instanceof Error ? `${x.message}\n${x.stack}` : String(x))).join(" "))));
    const one = `hidden${++box}@mail.example`;
    const c = await person();
    await outside("/down?on=1");
    await start(c, one);
    await outside("/down?on=0");
    await start(c, one);
    const code = (await newestCode(one)).replace(" ", "");
    await op(c, "email_code", { code: "00000000" });
    await op(c, "email_code", { code });
    await start(c, fresh(), { old: "hidden-other@mail.example" });
    await op(c, "email_off", { address: one });
    for (const s of spies) s.mockRestore();
    expect(logs.join("\n")).not.toMatch(/hidden|mail\.example/);
    expect(logs.join("\n")).not.toContain(code);
  });
});

/** Every value in every table, as one text. */
function dump(st: DurableObjectState): string {
  const tables = st.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").toArray();
  return JSON.stringify(tables.map((t) => st.storage.sql.exec(`SELECT * FROM "${t.name}"`).toArray().map((r) => Object.values(r).map((v) => (v instanceof ArrayBuffer ? "" : v)))));
}

/** What a login tells this person. */
async function call_ready(c: Client): Promise<{ email?: boolean }> {
  const { call, newInstance } = await import("./helpers.ts");
  const { wsAuthMessage } = await import("@peerlink/protocol");
  const instance = newInstance();
  const res = await call(`/ws?${new URLSearchParams({ code: c.code, session: "ready", instance, folder: "f", machine: "m", p: "3" })}`, { headers: { Upgrade: "websocket" } });
  const ws = res.webSocket!;
  ws.accept();
  return new Promise((resolve) =>
    ws.addEventListener("message", (ev) => {
      const f = JSON.parse(String(ev.data)) as { t: string; nonce?: string; email?: boolean };
      if (f.t === "challenge") ws.send(JSON.stringify({ t: "auth", sig: sig(c, wsAuthMessage(ORIGIN, c.code, `ready~${instance}`, f.nonce!)), last_seq: 0 }));
      if (f.t === "ready") {
        ws.close(1000, "bye");
        resolve(f);
      }
    }),
  );
}
