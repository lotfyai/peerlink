// The name of an org's domain, as a person reads it. The relay and this computer keep the punycode form
// ("xn--bcher-kva.example"): it is the one form of a domain for the hashes. A text shows the readable form beside it
// ("bücher.example (xn--bcher-kva.example)") only when that form is safe against look-alike letters; else it keeps the
// punycode form and says why in one line.
//
// Safe, label by label: only letters of ONE script that has no look-alikes of the Latin letters (Latin with its accents,
// Arabic, Hebrew, Thai, Devanagari, Hangul, and Chinese and Japanese together), digits and the hyphen. Never Cyrillic,
// Greek, Armenian and the other scripts with letters that look like Latin ones ("аррӏе.com" is not "apple.com"), never a mix
// of two scripts, and never the few Latin letters that look like other Latin letters (ı, ĸ, ſ).
import { domainToUnicode } from "node:url";

const SCRIPTS: Array<[name: string, re: RegExp]> = [
  ["latin", /^[a-zß-öø-ÿĀ-ſ]$/u],
  ["arabic", /^\p{Script=Arabic}$/u],
  ["hebrew", /^\p{Script=Hebrew}$/u],
  ["thai", /^\p{Script=Thai}$/u],
  ["devanagari", /^\p{Script=Devanagari}$/u],
  ["hangul", /^\p{Script=Hangul}$/u],
  ["cjk", /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]$/u],
];
/** Latin letters that look like other Latin letters. */
const LOOK_ALIKE = /[ıĸſŉ]/u;

const scriptOf = (ch: string): string | null => SCRIPTS.find(([, re]) => re.test(ch))?.[0] ?? null;

function safeLabel(label: string): boolean {
  if (LOOK_ALIKE.test(label)) return false;
  let script: string | null = null;
  for (const ch of label) {
    if (/^[0-9-]$/.test(ch)) continue;
    const s = scriptOf(ch);
    if (!s || (script && s !== script)) return false;
    script = s;
  }
  return true;
}

/** The readable form of a punycode domain when it is safe, else null (also for a domain with no punycode). */
export function readableDomain(domain: string): string | null {
  if (!/(?:^|\.)xn--/i.test(domain)) return null;
  const u = domainToUnicode(domain);
  if (!u || u === domain || u.normalize("NFC") !== u) return null;
  return u.split(".").every(safeLabel) ? u : null;
}

/** A domain in a text: "bücher.example (xn--bcher-kva.example)", or the form as it is. */
export const shownDomain = (domain: string): string => {
  const r = readableDomain(domain);
  return r ? `${r} (${domain})` : domain;
};

/** The one line for a domain whose readable form is not safe; null for every other domain. */
export const punycodeNote = (domain: string): string | null =>
  /(?:^|\.)xn--/i.test(domain) && !readableDomain(domain) ? "peerlink shows this name in its safe form, because some of its letters can look like other letters." : null;
