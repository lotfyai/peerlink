// The verified email of my username (optional): the flow and its texts, for a session and for the terminal.
//
// The address and the code from the mail are typed commands, never a request to the agent. They are not kept on this
// computer, in no file and no log; only the masked form ("s···@gmail.com") is.
import { emailOf, emailTypo, emailWork, mailCodeOf, maskEmail, type EmailAddress } from "@peerlink/protocol";
import type { Identity } from "./identity.ts";
import { MAX_POW_BITS, RelayCallError, RelayHttp, solvePow } from "./relay-client.ts";
import { updateState } from "./store.ts";
import { answer, done, failed, step } from "./say.ts";
import { MAIL_BUDGET, MAIL_DOWN, NETWORK_LIMIT, NOT_TYPED, PUBLIC_BOX, clearCodeOpen, codeOnItsWay, codeWait, markCodeOpen, mine as orgMine, noMailThere, orgCodeError, orgCodeProblem, orgJoined, wrongCode } from "./org.ts";

export interface EmailNow {
  email: boolean;
  at: number;
  /** The server removes it then (0: no). */
  off_at: number;
  work: number;
  /** This server sends mail. */
  can: boolean;
}

/** (No numbered list here: "peerlink 1: <address>" would not be one of the private lines that the hooks keep from the model.) */
export interface EmailAnswer {
  say: string;
  /** False: nothing happened, and a retry makes sense. */
  ok: boolean;
  /** A code is on its way. */
  sent?: boolean;
  /** Another word in the same place can be right (another address, another code). */
  again?: boolean;
  /** The domain that looks like a typing mistake. */
  typo?: string;
}

export const NO_MAIL = answer("This peerlink server sends no mail", { notes: ["Your username works on this computer only."], next: step("move it, in a terminal", "peerlink backup") });
const USE = "To check an address: peerlink email <your address>";
const no = (say: string): EmailAnswer => ({ say, ok: false });
const day = (t: number): string => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

/** The masked form, for the memory of the person. `open`: the address that waits for its code. */
async function remember(fn: (s: { hint?: string; open?: string }) => void): Promise<{ hint?: string; open?: string }> {
  let out: { hint?: string; open?: string } = {};
  await updateState((s) => {
    const e = { ...s.email };
    fn(e);
    out = e;
    if (e.hint || e.open) s.email = e;
    else delete s.email;
  });
  return out;
}

export async function emailNow(id: Identity): Promise<EmailNow | null> {
  try {
    const r = (await new RelayHttp(id.relay!, id).op("email_get", {})) as Record<string, unknown>;
    const now = { email: r.email === true, at: Number(r.at) || 0, off_at: Number(r.off_at) || 0, work: Math.min(Number(r.work) || 0, MAX_POW_BITS), can: r.can === true };
    if (!now.email) await remember((e) => void delete e.hint);
    return now;
  } catch (e) {
    // A server that is older than this feature.
    if (e instanceof RelayCallError && (e.code === "email_off" || (e.code === "bad_request" && /email_get/.test(e.message)))) return null;
    throw e;
  }
}

/** "peerlink email": what is there, and the next step. */
export async function emailReport(id: Identity, username: string | null | undefined): Promise<EmailAnswer> {
  const now = await emailNow(id);
  if (!now || (!now.can && !now.email)) return no(NO_MAIL);
  if (!username && !now.email) return no("First choose a username: peerlink username <name>");
  if (!now.email) return { ok: true, say: answer(`${username} has no checked email yet`, { notes: ["peerlink does not keep the address, and never sends news."], next: USE }) };
  const { hint } = await remember(() => {});
  return {
    ok: true,
    say: answer(`Your email ${hint ? `${hint} ` : ""}is checked`, {
      notes: [now.off_at ? `It will be removed on ${day(now.off_at)}.` : `Checked on ${day(now.at)}.`],
      next: now.off_at ? step("keep it", "peerlink email <the same address>") : step("remove it", "peerlink email off"),
    }),
  };
}

const CLEAR: Record<string, string> = {
  email_off: NO_MAIL,
  need_username: "First choose a username: peerlink username <name>",
  public_mailbox: PUBLIC_BOX,
  mail_down: MAIL_DOWN,
  mail_budget: MAIL_BUDGET,
  no_code: answer(failed("No code waits on this computer"), { next: step("get one", "peerlink email <your address>") }),
  code_old: answer(failed("The code is older than 15 minutes"), { next: step("get a new one", "peerlink email <your address>") }),
  code_dead: answer(failed("Too many wrong codes: this code is dead"), { next: step("get a new one", "peerlink email <your address>") }),
  email_taken: answer(failed("This address belongs to another username"), { notes: ["Use another address."] }),
};

/** What the server said, as one sentence for the person. Never the address. */
function problem(e: unknown): EmailAnswer {
  if (!(e instanceof RelayCallError)) throw e;
  const m = e.message;
  const again = (say: string): EmailAnswer => ({ ...no(say), again: true });
  if (e.code === "public_mailbox" || e.code === "email_taken") return again(CLEAR[e.code]!);
  if (CLEAR[e.code]) return no(CLEAR[e.code]!);
  if (e.code === "code_wrong") return again(wrongCode(Number(m)));
  if (e.code === "code_wait") return no(codeWait(Number(m)));
  if (e.code === "mail_limit")
    return no(/network/.test(m) ? NETWORK_LIMIT : /wrong/.test(m) ? answer(failed("You typed a wrong address 5 times today"), { notes: ["Try again tomorrow."] }) : "You asked for many codes today. Try again tomorrow.");
  if (e.code === "no_mail_there") return again(noMailThere(m));
  if (e.code === "bad_address") return again("This is not a mail address, so nothing was sent.");
  if (e.code === "same_email") return { ok: true, say: "This address is checked already. It stays." };
  if (e.code === "old_wrong") return no(answer(failed("The old address is not right"), { notes: ["You have 5 tries a day."] }));
  return no(`Nothing was changed: ${m}`);
}

/** Send a code to an address. `old`: needed when the username has an address already. `sure`: not a typing mistake. */
export async function emailStart(id: Identity, typed: string, old?: string, sure = false): Promise<EmailAnswer> {
  const a = emailOf(typed);
  if (!a) return { ...no("This is not a mail address, so nothing was sent. Type one address, for example: peerlink email sara@example.com"), again: true };
  const right = emailTypo(a);
  if (right && !sure) return { ...no(`Did you mean ${right.slice(right.indexOf("@") + 1)}? Nothing was sent.\nIf yes, type the address again. If ${a.domain} is right, type: peerlink email <address> yes`), again: true, typo: a.domain };
  const oldAddress = old === undefined ? undefined : emailOf(old);
  if (old !== undefined && !oldAddress) return no("The old address is not a mail address, so nothing was sent.\nTo change the email: peerlink email <new address> <old address>");
  try {
    const now = await emailNow(id);
    if (!now?.can) return no(NO_MAIL);
    const hint = maskEmail(a);
    if (now.email && !old) {
      const { hint: have } = await remember(() => {});
      // (The same address again, or the one from before the last change, needs no old address: the server knows.)
      const r = await send(id, a, now.work).catch((e: unknown) => {
        if (e instanceof RelayCallError && e.code === "old_needed") return no(`Your username has an email already${have ? ` (${have})` : ""}, so nothing was sent.\nTo change it: peerlink email <new address> <old address>`);
        return problem(e);
      });
      if (r.sent) await opened(hint);
      return r;
    }
    const r = await send(id, a, now.work, oldAddress?.exact);
    await opened(hint);
    return r;
  } catch (e) {
    return problem(e);
  }
}

/** A code waits now: the masked address for the person, and the account's marker (a line of only 8 digits is the code, org.ts). */
async function opened(hint: string): Promise<void> {
  await remember((e) => void (e.open = hint));
  markCodeOpen(Date.now() + 15 * 60_000);
}

async function send(id: Identity, a: EmailAddress, bits: number, old?: string): Promise<EmailAnswer> {
  const ts = Date.now();
  const nonce = solvePow(emailWork(id.code, a.exact, ts), bits);
  await new RelayHttp(id.relay!, id).op("email_start", { address: a.exact, ts, nonce, ...(old ? { old } : {}) });
  // One open code at a time: an org code that waited is replaced by this one.
  await updateState((s) => {
    if (s.org?.open) delete s.org;
  });
  return {
    ok: true,
    sent: true,
    // (One answer in peerlink's form: the head, the facts, the next step last. The same as the org's mail, org.ts.)
    say: codeOnItsWay(maskEmail(a)),
  };
}

/**
 * The 8 digits from the mail ("4821 7730"). One code is open at a time: the server knows what the newest mail was for, and
 * its answer says it (the mail of a username, or an org: org.ts has those texts). `bare`: the line was only the digits.
 */
export async function emailCode(id: Identity, typed: string, ctx: { bare?: boolean; question?: boolean } = {}): Promise<EmailAnswer> {
  const code = mailCodeOf(typed);
  if (!code) return { ...no("A code has 8 digits. Type: peerlink <the 8 digits>"), again: true };
  const orgWaits = Boolean((await orgMine())?.open);
  try {
    const r = (await new RelayHttp(id.relay!, id).op("email_code", { code })) as { org?: unknown } | null;
    if (r?.org !== undefined) return await orgJoined(r.org);
  } catch (e) {
    if (orgCodeError(e) || (orgWaits && e instanceof RelayCallError && /^(?:code_wrong|code_old|code_dead|no_code)$/.test(e.code))) return orgCodeProblem(e, ctx);
    const r = problem(e);
    if (e instanceof RelayCallError && /^(?:code_old|code_dead|no_code|email_taken)$/.test(e.code)) {
      await remember((x) => void delete x.open);
      clearCodeOpen();
    }
    return r;
  }
  const { hint } = await remember((e) => {
    if (e.open) e.hint = e.open;
    delete e.open;
  });
  clearCodeOpen();
  // (What it gives today: nothing more yet. No line about a later version: GUIDE.md says it.)
  return { ok: true, say: `✓ Your email ${hint ? `${hint} ` : ""}is checked` };
}

/** Remove the email: at once with the address; `later`: without it, in 7 days. */
export async function emailOff(id: Identity, typed: string | null, later = false): Promise<EmailAnswer> {
  try {
    const now = await emailNow(id);
    if (!now?.email) return { ok: true, say: "Your username has no email, so nothing was changed." };
    if (typed === null && !later) {
      const { hint } = await remember(() => {});
      return {
        ok: true,
        say: answer(`To remove your email${hint ? ` ${hint}` : ""}, type it`, {
          facts: [
            ["Now", "peerlink email off <address>"],
            ["Forgot it", "peerlink email off later"],
          ],
        }),
      };
    }
    const a = typed === null ? null : emailOf(typed);
    if (typed !== null && !a) return no("This is not a mail address, so nothing was changed.");
    const r = (await new RelayHttp(id.relay!, id).op("email_off", a ? { address: a.exact } : {})) as { email?: unknown; off_at?: unknown };
    if (r.email === true) return { ok: true, say: answer(done(`Your email will be removed on ${day(Number(r.off_at))}`), { next: step("keep it", "peerlink email <the same address>") }) };
    await remember((e) => {
      delete e.hint;
      delete e.open;
    });
    return { ok: true, say: answer(done("Your email is removed"), { notes: ["The server deleted it. Your username stays, on this computer only."] }) };
  } catch (e) {
    return problem(e);
  }
}

/**
 * The words after "peerlink email", or 8 digits alone. `typed`: the person typed the line (not the agent): an address
 * or a code from the agent would be in its context already, so it is refused with the line to type.
 */
export async function emailCommand(id: Identity, words: string, username: string | null | undefined, typed: boolean, ctx: { bare?: boolean } = {}): Promise<EmailAnswer> {
  const w = words.trim();
  if (!w) return emailReport(id, username);
  const digits = /^[\d\s٠-٩۰-۹-]+$/.test(w);
  // Never a question with yes or no instead: the agent would have to say the address.
  if (!typed && digits && (await orgMine())?.open) return no(NOT_TYPED);
  if (!typed) return no(answer(failed("For your privacy, type this line yourself"), { notes: ["The agent never handles your address or its code."], next: `peerlink email ${/^off\b/i.test(w) ? "off" : "<your address>"}` }));
  if (/^later$/i.test(w)) return no(USE);
  const off = /^off(?:\s*:)?(?:\s+(.*))?$/is.exec(w);
  if (off) {
    const rest = off[1]?.trim() ?? "";
    return emailOff(id, rest && !/^later$/i.test(rest) ? rest : null, /^later$/i.test(rest));
  }
  if (digits) return emailCode(id, w, ctx);
  const parts = w.split(/\s+/);
  const sure = parts.length > 1 && /^yes$/i.test(parts.at(-1)!);
  if (sure) parts.pop();
  if (parts.length > 2) return no(`Type one address, for example: peerlink email sara@example.com`);
  return emailStart(id, parts[0]!, parts[1], sure);
}
