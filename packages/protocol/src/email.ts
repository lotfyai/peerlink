// The verified email of a username: the form of an address, and of the code in the mail. The relay and the client use
// the same rules, so the client can say what is wrong before anything leaves the computer. An address is never stored
// in this form: the relay keeps two keyed hashes, the client a masked form.
import { utf8 } from "./encoding.ts";

export interface EmailAddress {
  /** The address after the clean-up: the mail goes here, and the hash "exact" is made from it. */
  exact: string;
  /** The same mailbox, as well as one can know: no +tag, and no dots at Gmail. For limits only, never to let somebody in. */
  base: string;
  domain: string;
}

const LOCAL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const GMAIL = new Set(["gmail.com", "googlemail.com"]);

/** One typed address, or null: one "@", no quotes, commas, line breaks or other signs that could name a second receiver. */
export function emailOf(typed: unknown): EmailAddress | null {
  if (typeof typed !== "string" || typed.length > 1000) return null;
  const s = typed.replace(/^[ \t]+|[ \t]+$/g, "");
  const at = s.indexOf("@");
  if (at < 1 || s.indexOf("@", at + 1) >= 0 || /[\s\p{C}]/u.test(s)) return null;
  const local = s.slice(0, at).toLowerCase();
  if (local.length > 64 || !LOCAL.test(local)) return null;
  let domain: string;
  try {
    // Lower case and punycode. Nothing but letters, digits, hyphens and dots goes in, so no port, path or user.
    const raw = s.slice(at + 1);
    if (/[/\\:?#@[\]%]/.test(raw)) return null;
    domain = new URL(`http://${raw}`).hostname;
  } catch {
    return null;
  }
  const labels = domain.split(".");
  // At least two parts, and the last one is no number (an IP address is no mail domain here).
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l)) || /^\d+$/.test(labels.at(-1)!)) return null;
  const exact = `${local}@${domain}`;
  if (exact.length > 254) return null;
  const plain = local.replace(/\+.*$/, "") || local;
  const base = GMAIL.has(domain) ? `${plain.replace(/\./g, "")}@gmail.com` : `${plain}@${domain}`;
  return { exact, base, domain };
}

const TYPOS: Record<string, string> = Object.fromEntries(
  (
    "gmial.com gmail.com|gmai.com gmail.com|gamil.com gmail.com|gmal.com gmail.com|gmil.com gmail.com|gmail.co gmail.com|gmail.con gmail.com|gmail.cm gmail.com|gmaill.com gmail.com|gnail.com gmail.com|" +
    "hotmial.com hotmail.com|hotmal.com hotmail.com|hotmai.com hotmail.com|hotmail.con hotmail.com|hotmail.co hotmail.com|outlok.com outlook.com|outloo.com outlook.com|outlook.con outlook.com|" +
    "yaho.com yahoo.com|yahooo.com yahoo.com|yahoo.con yahoo.com|iclod.com icloud.com|icloud.con icloud.com|icoud.com icloud.com|protonmial.com protonmail.com"
  )
    .split("|")
    .map((x) => x.split(" ") as [string, string]),
);

/** The address with a famous domain in place of a typing mistake ("gmial.com"), or null. */
export function emailTypo(a: EmailAddress): string | null {
  const right = TYPOS[a.domain];
  return right ? `${a.exact.slice(0, a.exact.indexOf("@"))}@${right}` : null;
}

/** "s···@gmail.com": enough to remember it by, not enough to use it. */
export function maskEmail(a: EmailAddress): string {
  return `${a.exact[0]}···@${a.domain}`;
}

/** The 8 digits in what a person typed or pasted ("4821 7730", "4821-7730", "٤٨٢١٧٧٣٠"), or null. */
export function mailCodeOf(typed: unknown): string | null {
  if (typeof typed !== "string" || typed.length > 60) return null;
  const s = typed
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0))
    .replace(/[\s‎‏⁦-⁩-]/g, "");
  return /^\d{8}$/.test(s) ? s : null;
}

/** The challenge of the proof of work for one mail: bound to the person, the address and the time, so work cannot be kept. */
export function emailWork(code: string, exact: string, ts: number): string {
  return `peerlink-email-v1\n${code}\n${exact}\n${ts}`;
}

/** Bytes for a keyed hash of an address ("exact" or "base"), of a mail code, or of the key itself ("check"). */
export function emailHashInput(kind: "exact" | "base" | "code" | "check", value: string): Uint8Array {
  return utf8(`peerlink-email-v1\n${kind}\n${value}`);
}

/** The same for an org (org.ts on the relay): the challenge of the work for one mail, and the bytes for a keyed hash of a domain or an address. */
export function orgWork(code: string, exact: string, ts: number): string {
  return `peerlink-org-v1\n${code}\n${exact}\n${ts}`;
}
/** The challenge of the work for one username claim from a busy network (usernames.ts on the relay, `work_needed`). */
export function nameWork(code: string, name: string, ts: number): string {
  return `peerlink-name-v1\n${code}\n${name}\n${ts}`;
}
export function orgHashInput(kind: "domain" | "exact" | "base" | "proof", value: string): Uint8Array {
  return utf8(`peerlink-org-v1\n${kind}\n${value}`);
}
