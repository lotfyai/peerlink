// Is this prompt a yes? Only a short prompt that says yes and nothing else, in the languages people use here. "Yes, but
// first fix the test" is no yes to a question of peerlink: then nothing is sent or opened.

export type Answer = "yes" | "no" | null;

const set = (s: string) => new Set(s.split(/\s+/));
/** One of these must be there. */
const YES = set(
  "yes y yep yeah yup sure ok okay k confirm confirmed approve approved agreed correct go send " +
    "نعم ايوه ايوا ايوة اه اها اجل تمام ماشي موافق موافقه موافقة اكيد اوكي اوك حاضر طبعا ارسل ارسلها ارسله ابعت ابعتها ابعته ابعث صح بلي " +
    "aywa aiwa aywah eywa naam na3am tamam tmam mashy mashi mwafe2 akeed akid ab3at eb3at " +
    "oui ouais daccord si sí claro vale ja jawohl jep sim evet tamam tak да ага haan haanji ji हाँ हां はい うん ええ 네 예 응 是 是的 好 好的 可以 行 ya iya ναι כן 👍 ✅ 👌",
);
/** These can be beside it. */
const BESIDE = set("please pls it that this the message reply file task now to them her him do ahead thanks thank you peerlink is fine good for me i من فضلك لو سمحت يا شكرا الرساله الرسالة الرد بها به send go s'il te plait bitte por favor lütfen");
/** Also for a wish (wish.ts): one of them in it makes it none. */
export const NO = set("no n nope nah not dont don't never cancel stop wait لا لأ مش لا تقم الغ الغي الغيها استني استنى وقف la la2 non nein hayir hayır não nao nie нет नहीं いいえ 아니 아니요 不 不要 不是 👎");

/** The words of a text, as these lists have them. */
export const plainWords = (said: string): string[] =>
  said
    .normalize("NFC")
    .toLowerCase()
    .replace(/[ً-ْـ️\u{1f3fb}-\u{1f3ff}​-‏]/gu, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/[’`]/g, "'")
    .replace(/[.,!;:،؛。！、…"“”()\-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

/** "yes" or "no" when the prompt says that and nothing else (at most 6 words, no question mark). */
export function answerOf(said: string): Answer {
  if (said.length > 80 || /[?؟？\n]/.test(said.trim())) return null;
  const w = plainWords(said.trim().replace(/^[/$]?peerlink\s+/i, ""));
  if (!w.length || w.length > 6) return null;
  const no = w.filter((x) => NO.has(x));
  if (no.length) return w.every((x) => NO.has(x) || BESIDE.has(x)) ? "no" : null;
  return w.some((x) => YES.has(x)) && w.every((x) => YES.has(x) || BESIDE.has(x)) ? "yes" : null;
}

/** Text for a comparison: no spaces, quote marks, "…" or Markdown signs (an agent shows a question in its own layout). */
export const bareText = (s: string): string => s.normalize("NFC").toLowerCase().replace(/[\s>*_`~#"'“”‘’|\\•…-]+/g, "");
