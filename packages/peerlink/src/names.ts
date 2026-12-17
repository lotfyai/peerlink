// Fuzzy matching of contact names, Arabic and English spellings.
// "Ahmed", "Ahmad", "أحمد" and "احمد" all match the same contact.

const TASHKEEL = /[ً-ٰٟـ]/g;

export function normalizeName(s: string): string {
  const n = s
    .normalize("NFKC")
    .replace(TASHKEEL, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    // Invisible characters (joiners, direction marks, emoji style) are no part of a name.
    .replace(/[\p{Cf}\uFE00-\uFE0F\u20E3]/gu, "")
    // The vowel signs of Hindi, Thai and others stay: without them two different names are the same.
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
  // Only emoji or signs: the text itself, or all such names would be one name.
  return /[\p{L}\p{N}]/u.test(n) ? n : s.normalize("NFKC").trim();
}

const AR: Record<string, string> = {
  ا: "a", ب: "b", ت: "t", ث: "th", ج: "j", ح: "h", خ: "kh", د: "d", ذ: "dh", ر: "r", ز: "z", س: "s", ش: "sh",
  ص: "s", ض: "d", ط: "t", ظ: "z", ع: "a", غ: "gh", ف: "f", ق: "q", ك: "k", ل: "l", م: "m", ن: "n", ه: "h",
  و: "w", ي: "y", ء: "",
};

/** Consonant skeleton: transliterate Arabic, drop vowels and doubled letters, merge close sounds. */
export function skeleton(s: string): string {
  // Taa marbuta (ة) sounds like a final "a": "سارة" = "Sara(h)".
  const latin = [...normalizeName(s.replace(/ة/g, "ا"))]
    .map((ch) => AR[ch] ?? ch)
    .join("")
    // A silent final "h" after a vowel: "Sarah" = "Sara".
    .replace(/([aeiou])h\b/g, "$1");
  return latin
    .replace(/ph/g, "f")
    .replace(/q/g, "k")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/c/g, "k")
    .replace(/[aeiouyw\s]/g, "")
    .replace(/(.)\1+/g, "$1");
}

function lev(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length]![b.length]!;
}

/** Similarity 0..1 between a query and a saved name. */
export function nameScore(query: string, name: string): number {
  const q = normalizeName(query);
  const n = normalizeName(name);
  if (!q || !n) return 0;
  if (q === n) return 1;
  const qs = skeleton(query);
  const ns = skeleton(name);
  if (qs && qs === ns) return 0.95;
  // First name only ("Ahmed" for "Ahmed Ali").
  const first = n.split(" ")[0]!;
  if (q === first || (qs && qs === skeleton(first))) return 0.9;
  if (n.startsWith(q) && q.length >= 3) return 0.85;
  if (!qs || !ns) return 0;
  const sim = 1 - lev(qs, ns) / Math.max(qs.length, ns.length);
  return sim * 0.85;
}

/** What a person types for a contact: the whole name ("Sara Ali" -> "sara ali"), so it is always an exact match. */
export const typedName = (c: { name: string }): string => c.name.toLowerCase();

export interface Match<T> {
  best: T | null;
  /** Several candidates are about equally good: ask the user. */
  ambiguous: T[];
}

export function matchName<T extends { name: string }>(items: T[], query: string, min = 0.75): Match<T> {
  const scored = items.map((it) => ({ it, s: nameScore(query, it.name) })).filter((x) => x.s >= min);
  scored.sort((a, b) => b.s - a.s);
  if (scored.length === 0) return { best: null, ambiguous: [] };
  const top = scored[0]!;
  const close = scored.filter((x) => top.s - x.s < 0.05);
  if (close.length > 1) return { best: null, ambiguous: close.map((x) => x.it) };
  return { best: top.it, ambiguous: [] };
}

/** Pick a session from the words of the user's request. Clear winner only (margin >= 1). */
export function pickSession<T extends { session: string; folder: string | null; target: string }>(
  options: T[],
  about: string | undefined,
): { pick: T | null; ranked: T[] } {
  const words = new Set(
    normalizeName(about ?? "")
      .split(" ")
      .filter((w) => w.length >= 3),
  );
  const tokens = (o: T) => new Set(normalizeName(`${o.session} ${o.folder ?? ""}`).split(" ").filter(Boolean));
  const scored = options.map((o) => {
    let s = 0;
    const t = tokens(o);
    for (const w of words) {
      if (t.has(w)) s += 1;
      else if ([...t].some((x) => x.length >= 3 && (x.includes(w) || w.includes(x)))) s += 0.5;
    }
    return { o, s };
  });
  scored.sort((a, b) => b.s - a.s);
  const [a, b] = scored;
  const pick = a && a.s >= 1 && (!b || a.s - b.s >= 1) ? a.o : null;
  return { pick, ranked: scored.map((x) => x.o) };
}
