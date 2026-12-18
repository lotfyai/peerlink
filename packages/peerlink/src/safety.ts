// Content safety on the helper:
//  - neutralize harness-tag lookalikes and invisible characters before
//    anything reaches Claude (do not rely on Claude Code's own escaping);
//  - refuse outgoing text that looks like it carries a secret.

/**
 * Bidirectional overrides and isolates, marks, and zero-width/invisible characters; also the tag letters and the
 * variation selectors (U+E0000..U+E0FFF, U+FE00..U+FE0F), which can carry hidden text, as the owner's screen does
 * (access.ts shownText).
 */
const INVISIBLE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u200B-\u200D\u2060-\u2064\uFEFF\u180E\u00AD\u034F\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u{E0000}-\u{E0FFF}\p{Cf}\uFFFC\uD800-\uDFFF]/gu;

/** Characters that look like "<". */
const LT_LIKE = "<\uFF1C\uFE64\u3008\u2039\u1438\u2329\u27E8\u276E\u02C2\u276C\u2770\u29FC\u1433";

/** Tag names that the Claude Code harness or the model treat as structure (separators removed). */
const TAG_NAMES = new Set([
  "channel", "systemreminder", "system", "functioncalls", "functionresults", "function", "invoke", "parameter",
  "tooluse", "toolresult", "toolresults", "human", "assistant", "user", "commandname", "commandmessage", "commandargs",
  "pastedcontent", "localcommandstdout", "localcommandcaveat", "peerlinkevent", "peerlink",
  "userpromptsubmithook", "tasknotification", "persistedoutput", "bashinput", "bashstdout", "bashstderr", "toolusererror", "commandoutput",
]);
const TAG_PREFIXES = ["peerlink", "antml", "untrusted", "localcommand", "functionresult", "systemreminder", "userprompt", "tasknotif", "hookoutput", "toolresult", "pastedcontent"];

/** Fold common homoglyphs (Cyrillic, Greek, fullwidth) to ASCII for matching only. */
function fold(s: string): string {
  const map: Record<string, string> = {
    а: "a", с: "c", е: "e", һ: "h", і: "i", ј: "j", ӏ: "l", о: "o", р: "p", ѕ: "s", у: "y", х: "x", ԁ: "d", ո: "n", ν: "v", ο: "o", α: "a", ε: "e", ι: "i", τ: "t", κ: "k", μ: "m", ρ: "p",
  };
  return s
    // Combining marks ("c\u0301hannel", also when composed into one letter) do not hide a tag name.
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/./gu, (ch) => map[ch] ?? ch);
}

/** Does the text right after a "<"-like character start a structural tag name? */
function tagLike(after: string): boolean {
  const w = fold(after).replace(/^\s*\/?\s*/, "");
  // Letter-spaced names: "c h a n n e l".
  const spaced = /^((?:[a-z][ \t]+){2,}[a-z])(?![a-z])/.exec(w);
  const raw = spaced ? spaced[1]!.replace(/\s+/g, "") : (/^[a-z][a-z0-9_\-:]*/.exec(w)?.[0] ?? "");
  const tok = raw.replace(/[-_:]/g, "");
  if (!tok) return false;
  return TAG_NAMES.has(tok) || TAG_PREFIXES.some((p) => tok.startsWith(p));
}

/**
 * Neutralize every opening or closing tag lookalike of <channel, <system-reminder,
 * <function..., </function_results ... (any case, Unicode brackets, inserted
 * spaces, invisible characters, homoglyphs): the bracket becomes "[".
 */
export function neutralize(input: string): string {
  const s = input.replace(INVISIBLE, "");
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (LT_LIKE.includes(ch) && tagLike(s.slice(i + 1, i + 80))) {
      out += "[";
      continue;
    }
    out += ch;
  }
  return out;
}

export interface SecretHit {
  kind: string;
}

const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ["private key block", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ["AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
  ["Stripe secret key", /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/],
  ["API key", /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ["password in a URL", /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{6,}@/i],
  [
    ".env line",
    /^\s*(?:export\s+)?[A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?|AUTH|PRIVATE|DSN|DATABASE_URL)[A-Z0-9_]*\s*=\s*["']?[^\s"']{8,}/m,
  ],
];

function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * A part of a path or a name that is a word, not random signs: "Users", "Downloads", "peerlink", "avatar", "400", "rc20",
 * "README", "GitHub", "workspaceStorage" (4 signs or more, or only digits). A key or a token is random: its parts are not.
 */
const WORD_PART = /^(?:(?:[A-Z]+|[A-Z]?[a-z]+(?:[A-Z][a-z]+)*)\d*|\d+)$/;
const isWordPart = (p: string): boolean => WORD_PART.test(p) && (p.length >= 4 || /^\d+$/.test(p));

/**
 * The part of a run of signs to check as a key: the run is cut at / + = _ - into parts. When at least half of its signs
 * are words, it is a path or a name ("/Users/lotfy/Downloads/peerlink-avatar-400"): only its longest stretch that is not
 * made of words counts (a key inside a path still counts). Else the whole run counts: a key or a base64 text, also with /
 * and + in it, has few parts that look like words, and they are short.
 */
function randomRun(tok: string): string {
  const parts = [...tok.matchAll(/[^/+=_-]+/g)];
  const words = parts.filter((m) => isWordPart(m[0])).reduce((n, m) => n + m[0].length, 0);
  if (words * 2 < parts.reduce((n, m) => n + m[0].length, 0)) return tok;
  let best = "";
  let start = -1;
  let end = -1;
  for (const m of parts) {
    if (isWordPart(m[0])) {
      start = -1;
      continue;
    }
    if (start < 0) start = m.index;
    end = m.index + m[0].length;
    // (The signs after the stretch, "=" of base64, belong to it.)
    const stretch = tok.slice(start, /^[=]*$/.test(tok.slice(end)) ? tok.length : end);
    if (stretch.length > best.length) best = stretch;
  }
  return best;
}

/** Known secret formats only (no entropy guess): for whole files, where long random strings are normal. */
export function findSecretPattern(text: string): SecretHit | null {
  for (const [kind, re] of SECRET_PATTERNS) if (re.test(text)) return { kind };
  return null;
}

/** Returns what looks like a secret in outgoing text, or null. */
export function findSecret(text: string): SecretHit | null {
  for (const [kind, re] of SECRET_PATTERNS) if (re.test(text)) return { kind };
  // High-entropy strings longer than 32 characters.
  // At most 2,048 characters a match: a longer run is read in parts (one huge run made the regex overflow).
  for (const m of text.matchAll(/[A-Za-z0-9+/=_-]{33,2048}/g)) {
    const tok = m[0];
    if (/^[0-9a-f]+$/i.test(tok)) {
      // Hex: a key or token written as hex (webhook signing secrets are 64 hex digits). A git commit
      // id (40 digits) passes; a run of one repeated digit is no secret.
      if (tok.length === 40 || entropy(tok) < 3) continue;
      return { kind: "long hex string (possible key or token)" };
    }
    // Mixed case with digits (base64 and most API tokens). One-case strings are left out: file
    // paths and URLs reach the same entropy.
    const run = randomRun(tok);
    if (run.length < 33 || !/[A-Z]/.test(run) || !/[a-z]/.test(run) || !/[0-9]/.test(run)) continue;
    if (entropy(run) >= 4.2) return { kind: "high-entropy string (possible key or token)" };
  }
  // Hex split into groups ("a1b2 c3d4 ..." or "a1:b2:c3..."), 32 digits or more.
  for (const m of text.matchAll(/(?:[0-9a-f]{2,8}[\s:-]){8,}[0-9a-f]{2,8}/gi)) {
    const digits = m[0].replace(/[^0-9a-f]/gi, "");
    if (digits.length >= 32 && entropy(digits) >= 3) return { kind: "hex bytes (possible key or token)" };
  }
  return null;
}

/**
 * Text that the relay chose (error messages, list fields): letters, digits, spaces and plain
 * punctuation only, no tags or shell characters, at most 240 characters. The relay is not trusted.
 */
export function relayText(s: unknown): string {
  return String(s ?? "")
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N} .,:;!?()/'%+=_@#-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

/** relayText for every string in a value the relay returned (objects and arrays, bounded). */
export function relaySafe(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return relayText(v);
  if (typeof v === "number" || typeof v === "boolean" || v === null || v === undefined) return v;
  if (depth > 4) return null;
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => relaySafe(x, depth + 1));
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 50)) out[relayText(k).slice(0, 40)] = relaySafe(x, depth + 1);
    return out;
  }
  return null;
}
