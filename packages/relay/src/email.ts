// The verified email of a username (one per person, optional). It proves later that a person may ask to use the
// username on another computer; alone it opens nothing.
//
// What is kept: two keyed hashes of the address in the Directory (EMAIL_KEY is a Worker secret, so a stolen database
// shows no address), and in the person's own mailbox for 15 minutes the keyed hash of the code. The address itself is
// in memory only while the mail goes out. One exception: while an address is being changed, the old one waits in the
// same mailbox, encrypted, for the warning mail.
// NEVER log or throw an address, a code or a mail company's own error text (it can hold the address).
import { ab, emailHashInput, emailOf, emailWork, fromB64, fromUtf8, leadingZeroBits, mailCodeOf, powInput, toB64, toHex, utf8, type Limits } from "@peerlink/protocol";
import { global } from "./shards.ts";
import { RelayError, hmacSha256, timingSafeEqual, type Env } from "./util.ts";

export const CODE_MS = 15 * 60_000;
export const CODE_TRIES = 5;
/** A new code for the same person only after this time. */
export const AGAIN_MS = 60_000;
const WORK_MS = 10 * 60_000;
export const KEY_VERSION = 1;

// ------------------------------------------------------------------ sending

export type MailResult = "sent" | "down" | "undeliverable";
type MailEnv = Pick<Env, "EMAIL" | "RESEND_API_KEY" | "EMAIL_KEY" | "MAIL_FROM">;

/** The address is the problem, not the mail company: another company would not help. */
const UNDELIVERABLE = new Set(["E_RECIPIENT_SUPPRESSED", "E_DELIVERY_FAILED", "E_VALIDATION_ERROR"]);

/** One mail with one receiver: Cloudflare first, then Resend when it is set up. Says how it ended, never why in words. */
export async function sendMail(env: MailEnv, to: string, subject: string, text: string): Promise<MailResult> {
  const from = { email: env.MAIL_FROM ?? "", name: "peerlink" };
  const html = text
    .split("\n\n")
    .map((p) => `<p>${p.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>")}</p>`)
    .join("\n");
  if (env.EMAIL) {
    try {
      await env.EMAIL.send({ to, from, subject, text, html });
      return "sent";
    } catch (e) {
      const code = String((e as { code?: unknown } | null)?.code ?? "");
      if (UNDELIVERABLE.has(code)) return "undeliverable";
      // Only the company's own error code, never its message: that can hold the address.
      console.error(`mail: Cloudflare did not send (${/^E_[A-Z_]{1,60}$/.test(code) ? code : "no code"})`);
    }
  }
  if (env.RESEND_API_KEY) {
    try {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ from: `${from.name} <${from.email}>`, to: [to], subject, text, html }),
        signal: AbortSignal.timeout(10_000),
      });
      await r.body?.cancel();
      if (r.ok) return "sent";
      console.error(`mail: Resend did not send (status ${r.status})`);
      return r.status === 422 ? "undeliverable" : "down";
    } catch {
      console.error("mail: Resend did not answer");
    }
  }
  return "down";
}

let warned = false;

/** Can this relay check mail addresses? A missing EMAIL_KEY turns it off, and the operator's log says so once. */
export function emailOn(env: MailEnv, limits: Limits): boolean {
  if ((!env.EMAIL && !env.RESEND_API_KEY) || limits.mailsPerDay <= 0 || limits.newUsernamesPerIpDay <= 0) return false;
  const missing = (env.EMAIL_KEY ?? "").length < 32 ? "the secret EMAIL_KEY (32 characters or more)" : env.MAIL_FROM ? null : "the variable MAIL_FROM";
  if (missing && !warned) {
    warned = true;
    console.warn(`mail is set up, but ${missing} is missing: the verified email is off`);
  }
  return missing === null;
}

// ------------------------------------------------------------------ where mail can go

/** Mailboxes that everybody can open by their name: a stranger could read the code. (Other short-lived mail is allowed.) */
const PUBLIC = new Set(
  (
    "mailinator.com mailinator.net mailinator.org mailinator2.com sogetthis.com suremail.info thisisnotmyrealemail.com binkmail.com bobmail.info chammy.info devnullmail.com letthemeatspam.com spamherelots.com reallymymail.com " +
    "yopmail.com yopmail.fr yopmail.net cool.fr.nf jetable.fr.nf courriel.fr.nf maildrop.cc mailnesia.com mailcatch.com tempr.email discard.email discardmail.com spambog.com getnada.com inboxkitten.com mailsac.com mytrashmail.com " +
    "guerrillamail.com guerrillamail.net guerrillamail.org guerrillamail.biz guerrillamail.de guerrillamailblock.com sharklasers.com grr.la pokemail.net spam4.me dispostable.com fakeinbox.com harakirimail.com mailnull.com spamgourmet.com"
  ).split(" "),
);

export const publicMailbox = (domain: string): boolean => domain.split(".").some((_, i, all) => PUBLIC.has(all.slice(i).join(".")));

/** Can this domain get mail at all? Only the domain leaves the relay. No answer from the DNS counts as yes. */
export async function domainTakesMail(domain: string): Promise<boolean> {
  const ask = async (type: "MX" | "A" | "AAAA"): Promise<Array<{ type: number; data: string }> | null> => {
    try {
      const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(3000) });
      const j = (await r.json()) as { Status?: number; Answer?: Array<{ type: number; data: string }> };
      // 0: an answer (maybe empty). 3: no such domain.
      return j.Status === 0 ? (j.Answer ?? []) : j.Status === 3 ? [] : null;
    } catch {
      return null;
    }
  };
  const mx = await ask("MX");
  if (mx === null) return true;
  const hosts = mx.filter((a) => a.type === 15);
  // "0 .": this domain says itself that it takes no mail. No MX at all: the address of the domain counts.
  if (hosts.length) return hosts.some((a) => !/^\d+\s+\.$/.test(a.data));
  const [a, aaaa] = await Promise.all([ask("A"), ask("AAAA")]);
  return a === null || aaaa === null || [...a, ...aaaa].some((x) => x.type === 1 || x.type === 28);
}

// ------------------------------------------------------------------ the texts

const shown = (code: string): string => `${code.slice(0, 4)} ${code.slice(4)}`;

/** A computer's name comes from the person who asks, maybe a stranger: no dots and no signs, so it never becomes a link. */
export const computerName = (typed: unknown): string =>
  (typeof typed === "string" ? typed : "")
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N} -]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 30)
    .trim();

export function codeMail(code: string, computer: string): { subject: string; text: string } {
  return {
    subject: `${shown(code)} is your peerlink code`,
    text: [
      `Your code: ${shown(code)}`,
      `It works for 15 minutes, only on the computer where you asked for it.\nYou asked for: this address for your peerlink username${computer ? `, on the computer "${computer}"` : ""}.`,
      "Do not give this code to anybody. Nobody from peerlink asks for it.\nNot you? Do nothing. Without the computer that asked, the code opens nothing.",
    ].join("\n\n"),
  };
}

export const takenMail = {
  subject: "Nothing was changed at peerlink",
  text: "Somebody typed this address in peerlink.\n\nThis address belongs to a peerlink username already. Nothing was changed.\n\nNot you? Do nothing.",
};

export const changedMail = {
  subject: "The email of your peerlink username was changed",
  text: "The email of your peerlink username was changed. This address is not used any more.\n\nNot you? On your computer, type: peerlink email\nThen type this address again. This works for 7 days.",
};

// ------------------------------------------------------------------ one person's flow (inside that person's mailbox)

/** What the Directory answers about an address for one person. */
export type EmailPlace = "free" | "same" | "back" | "taken" | "needs_old" | "old_wrong" | "old_limit";
export interface EmailState {
  email: boolean;
  /** When the address was checked. */
  at?: number;
  /** It will be removed at this time (removed without the address). */
  off_at?: number;
}

type Args = Record<string, unknown>;
interface CodeRow extends Record<string, SqlStorageValue> {
  exact: string;
  base: string;
  hash: string;
  tries: number;
  until: number;
  sent: number;
  old_enc: string | null;
}

export class EmailDesk {
  constructor(
    private sql: SqlStorage,
    private env: Env,
    private limits: Limits,
  ) {}

  private get dir() {
    return global(this.env);
  }

  on(): boolean {
    return emailOn(this.env, this.limits);
  }

  private async need(): Promise<void> {
    const off = new RelayError(501, "email_off", "this peerlink server sends no mail");
    if (!this.on()) throw off;
    // Another key than the one that made the saved hashes: nobody would be found again. Nothing is written with it.
    if (!(await this.dir.emailKey(await this.hash("check", "")))) {
      console.error("EMAIL_KEY is not the key that made the saved hashes: the verified email is off until the old key is back");
      throw off;
    }
  }

  private async hash(kind: "exact" | "base" | "code" | "check", value: string): Promise<string> {
    return toHex(await hmacSha256(this.env.EMAIL_KEY!, emailHashInput(kind, value)));
  }

  private async aes(): Promise<CryptoKey> {
    return crypto.subtle.importKey("raw", ab(await hmacSha256(this.env.EMAIL_KEY!, utf8("peerlink-email-v1\nkeep"))), "AES-GCM", false, ["encrypt", "decrypt"]);
  }
  private async seal(s: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    return `${toB64(iv)}.${toB64(new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.aes(), ab(utf8(s)))))}`;
  }
  private async open(s: string): Promise<string | null> {
    try {
      const [iv, body] = s.split(".") as [string, string];
      return fromUtf8(new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: ab(fromB64(iv)) }, await this.aes(), ab(fromB64(body)))));
    } catch {
      return null;
    }
  }

  private row(): CodeRow | null {
    return this.sql.exec<CodeRow>("SELECT exact, base, hash, tries, until, sent, old_enc FROM mail_code WHERE id = 1").toArray()[0] ?? null;
  }
  private clear(): void {
    this.sql.exec("DELETE FROM mail_code");
    this.sql.exec("DELETE FROM meta WHERE k = 'mail_ended'");
  }

  /** Nothing of an old code stays, also not the encrypted old address: only that there was one, for a clear answer. */
  purge(): void {
    if (!this.sql.exec("SELECT 1 FROM mail_code WHERE until < ?", Date.now()).toArray().length) return;
    const purpose = this.sql.exec<{ purpose: string | null }>("SELECT purpose FROM mail_code WHERE id = 1").toArray()[0]?.purpose ?? "email";
    this.clear();
    // What the ended code was for ("email" or "org"): the answer to a late code names the right line for a new one.
    this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('mail_ended', ?)", purpose);
  }
  /** When the open code ends (the mailbox's alarm then calls purge). */
  nextEnd(): number | null {
    return this.sql.exec<{ t: number | null }>("SELECT MIN(until) AS t FROM mail_code").one().t;
  }

  /** The state, and the work that a mail costs. It answers also on a relay that sends no mail (any more). */
  async state(me: string): Promise<EmailState & { work: number; can: boolean }> {
    return { ...(await this.dir.emailState(me)), work: this.limits.mailPowBits, can: this.on() };
  }

  /**
   * Send a code to an address. One answer for every case that depends on the address ("if this address can be used, a
   * mail is on its way"): nobody can test which addresses use peerlink. The difference is in the mail.
   */
  async start(me: string, username: string | null, args: Args, net: string): Promise<{ ok: true; until: number; from: string }> {
    // Two windows in the same second: one mail.
    if (this.busy) throw new RelayError(429, "code_wait", String(AGAIN_MS / 1000));
    this.busy = true;
    try {
      return await this.send(me, username, args, net);
    } finally {
      this.busy = false;
    }
  }
  private busy = false;

  private async send(me: string, username: string | null, args: Args, net: string): Promise<{ ok: true; until: number; from: string }> {
    await this.need();
    if (!username) throw new RelayError(409, "need_username", "choose a username first");
    const a = emailOf(args.address);
    if (!a) throw new RelayError(400, "bad_address", "this is not a mail address");
    if (publicMailbox(a.domain)) throw new RelayError(400, "public_mailbox", "everybody can open this mailbox");
    const ts = Number(args.ts);
    const now = Date.now();
    const worked = async (): Promise<boolean> => {
      const bits = this.limits.mailPowBits;
      if (!Number.isFinite(ts) || Math.abs(now - ts) > WORK_MS || typeof args.nonce !== "string" || args.nonce.length > 64) return false;
      return leadingZeroBits(new Uint8Array(await crypto.subtle.digest("SHA-256", ab(powInput(emailWork(me, a.exact, ts), args.nonce))))) >= bits;
    };
    if (!(await worked())) throw new RelayError(400, "work_needed", String(this.limits.mailPowBits));
    const last = this.row();
    if (last && now - last.sent < AGAIN_MS) throw new RelayError(429, "code_wait", String(Math.ceil((last.sent + AGAIN_MS - now) / 1000)));
    const old = args.old === undefined ? null : emailOf(args.old);
    const [exact, base, oldExact] = [await this.hash("exact", a.exact), await this.hash("base", a.base), old ? await this.hash("exact", old.exact) : args.old === undefined ? null : "-"];
    const place = await this.dir.emailPlace(me, exact, base, oldExact);
    if (place === "same") throw new RelayError(409, "same_email", "this is the address of this username already");
    if (place === "needs_old") throw new RelayError(409, "old_needed", "type the old address first");
    if (place === "old_wrong") throw new RelayError(409, "old_wrong", "this is not the address of this username");
    if (place === "old_limit") throw new RelayError(429, "mail_limit", "you typed a wrong old address 5 times today");
    if (!(await domainTakesMail(a.domain))) throw new RelayError(400, "no_mail_there", "this domain gets no mail");
    const may = await this.dir.mailReserve("new", me, base, net);
    if (may === "code" || may === "network") throw new RelayError(429, "mail_limit", may === "code" ? "you asked for many codes today" : "many codes were asked from this network today");
    if (may === "budget") throw new RelayError(429, "mail_budget", "this server cannot send more mail today");
    const code = [...crypto.getRandomValues(new Uint32Array(8))].map((n) => n % 10).join("");
    const until = now + CODE_MS;
    // The address belongs to somebody else, or got many mails: the same steps, with a code that nobody can know.
    const real = may === "ok" && place !== "taken";
    const hash = await this.hash("code", `${me}\n${real ? code : crypto.randomUUID()}`);
    // A change of the address ends with a warning to the old one. That mail is counted now, with the first one: no mail
    // ever leaves without a place in the day's budget, and the warning cannot be the one that finds the day used up.
    const warns = Boolean(old && real);
    if (warns && !(await this.dir.mailCount("new"))) {
      await this.dir.mailRefund("new", me, base, net);
      throw new RelayError(429, "mail_budget", "this server cannot send more mail today");
    }
    this.clear();
    this.sql.exec("INSERT INTO mail_code (id, exact, base, hash, tries, until, sent, old_enc) VALUES (1, ?, ?, ?, ?, ?, ?, ?)", exact, base, hash, CODE_TRIES, until, now, old && real ? await this.seal(old.exact) : null);
    if (may === "address") {
      await new Promise((r) => setTimeout(r, 200 + Math.random() * 600));
      return { ok: true, until, from: this.env.MAIL_FROM! };
    }
    const mail = place === "taken" ? takenMail : codeMail(code, computerName(args.computer));
    const sent = await sendMail(this.env, a.exact, mail.subject, mail.text);
    if (sent !== "sent") {
      // Nothing half done: no code is open. When the company did not work, this try does not count. (An address that does not
      // exist counts: many of them would cost money and the good name of the sender.)
      this.sql.exec("DELETE FROM mail_code WHERE hash = ?", hash);
      if (sent === "down") await this.dir.mailRefund("new", me, base, net);
      if (warns) await this.dir.mailBack("new");
      throw sent === "down" ? new RelayError(502, "mail_down", "the mail could not be sent") : new RelayError(400, "no_mail_there", "mail to this address does not arrive");
    }
    return { ok: true, until, from: this.env.MAIL_FROM! };
  }

  /** The code from the newest mail. Only in the mailbox of the computer that asked, so it is useless anywhere else. */
  async code(me: string, args: Args): Promise<EmailState> {
    await this.need();
    const typed = mailCodeOf(args.code);
    this.purge();
    const r = this.row();
    if (!r) {
      const ended = this.sql.exec("SELECT 1 FROM meta WHERE k = 'mail_ended'").toArray().length > 0;
      throw ended ? new RelayError(409, "code_old", "the code is older than 15 minutes") : new RelayError(404, "no_code", "there is no open code");
    }
    if (!typed) throw new RelayError(400, "bad_request", "a code has 8 digits");
    // Counted before the compare: two tries at the same moment are two tries.
    const left = r.tries - 1;
    if (left < 0) throw new RelayError(409, "code_dead", "too many tries");
    this.sql.exec("UPDATE mail_code SET tries = ? WHERE hash = ?", left, r.hash);
    if (!timingSafeEqual(utf8(await this.hash("code", `${me}\n${typed}`)), utf8(r.hash))) {
      if (left > 0) throw new RelayError(409, "code_wrong", String(left));
      this.clear();
      throw new RelayError(409, "code_dead", "too many tries");
    }
    this.clear();
    // (Somebody else can have proved the same address in these minutes.)
    if (!(await this.dir.emailSet(me, r.exact, r.base, KEY_VERSION))) throw new RelayError(409, "email_taken", "this address belongs to another username");
    const old = r.old_enc ? await this.open(r.old_enc) : null;
    // (Counted when the code was asked for.)
    if (old) await sendMail(this.env, old, changedMail.subject, changedMail.text).catch(() => {});
    return this.dir.emailState(me);
  }

  /** Remove the email: at once with the address, without it in 7 days. Works also when this relay sends no mail any more. */
  async off(me: string, args: Args): Promise<EmailState> {
    const a = args.address === undefined ? null : emailOf(args.address);
    const exact = args.address === undefined ? null : a && (this.env.EMAIL_KEY ?? "").length >= 32 ? await this.hash("exact", a.exact) : "-";
    const r = await this.dir.emailOff(me, exact);
    if (r === "wrong") throw new RelayError(409, "old_wrong", "this is not the address of this username");
    if (r === "limit") throw new RelayError(429, "mail_limit", "you typed a wrong address 5 times today");
    this.clear();
    return this.dir.emailState(me);
  }
}
