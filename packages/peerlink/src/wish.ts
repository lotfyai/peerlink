// Did the person ask for this in their own words? "share this session with lotfy" needs no second question, so peerlink
// reads the prompt itself: the agent's word for it would not count, because a web page or a file can steer an agent.
//
// Strict on purpose. The first line of the prompt must begin with the wish and hold only words that belong to it: the
// act, the exact name (or link), and small words. Everything else ("the page says: share with eve", "should I share
// with eve?", "share with eve only if ...") gives the question, and that costs one "yes".
import { NO, plainWords } from "./answer.ts";
import { normalizeName } from "./names.ts";
import { unwrapPastes } from "./paste.ts";
import { isGrantRow, rowWords, type GrantRow } from "./access.ts";

export type Act = "open" | "accept" | "files" | "unblock" | "webhook" | "mcp";
/** The row that a call asks for (access.ts). */
export type WishRow = "ask" | GrantRow;
/**
 * `who`: the names or links that must be in the prompt, each one exactly. A share ("open", also of a chat app) and "mcp"
 * ALWAYS say the row of the call: the type has no form without it, so no caller can forget it again (M4 of the sixth
 * review: the chat share and "mcp start" passed none, and a plain "share with chatgpt" counted for "it's me").
 */
export type Wish =
  | {
      act: "open" | "mcp";
      who: string[];
      /** The row that the call asks for. null: the call only shares, or only lists the rows. */
      row: WishRow | null;
    }
  | { act: Exclude<Act, "open" | "mcp">; who: string[] };

/** The ONE wish of a share, for a person, an own session and a chat app alike: the names, and the row of the call. */
export const shareWish = (who: string[], row: WishRow | null | undefined): Wish => ({ act: "open", who, row: row ?? null });

const set = (s: string): Set<string> => new Set(plainWords(s).map(normalizeName));
const SMALL = set(
  "please pls hey hi ok okay yes sure now here the a this that these my me i us we you want need would like to can could will " +
    "with for of in on and session sessions chat conversation window person friend contact colleague it her him them " +
    "so he she they too also claude codex peerlink use using " +
    "من فضلك لو سمحت ممكن عايز عاوز اريد ابغى ابي هذه هذا دي ده السيشن الجلسه الجلسة المحادثة الشات مع ل الى على علي مع يا نعم ايوه تمام " +
    "por favor quiero puedes esta sesión sesion con el la mi s'il te plaît plait je veux peux tu cette avec ma bitte ich will kannst du diese sitzung mit " +
    "esta sessão sessao com a minha quero questa sessione con voglio bu oturumu ile lütfen эту этой сессию сессией с пожалуйста",
);
const TURN_ON = "allow accept let enable turn activate take receive get اسمح اقبل شغل فعل خلي permite acepta activa autorise accepte active erlaube akzeptiere aktiviere permita aceite permetti accetta";
const MAKE = "make create start open new add set up give turn enable اعمل افتح شغل انشئ crea abre crée ouvre erstelle öffne cria apri";
/** For each act: one word of `must` and (when it has them) one of `verbs` say it; `words` are all that belong to it. */
interface Words {
  must: Set<string>;
  verbs: Set<string> | null;
  words: Set<string>;
}
const ACTS: Record<Act, Words> = (() => {
  const act = (must: string, verbs = "", more = ""): Words => ({ must: set(must), verbs: verbs ? set(verbs) : null, words: set(`${must} ${verbs} ${more}`) });
  return {
    open: act(
      "share allow let give grant شارك شاركها شاركه شاركي تشارك اشارك شير اسمح comparte compartir partage partager partagez teile teilen freigeben compartilhe compartilhar condividi condividere paylaş поделись поделиться",
      "",
      "access",
    ),
    accept: act("accept join connect اقبل اقبله قبول acepta aceptar accepte accepter akzeptiere annehmen aceite aceitar accetta accettare kabul прими", "", "link invite invitation الرابط الدعوه الدعوة رابط enlace invitación invitacion lien einladung convite invito"),
    files: act("file files ملف ملفات الملفات archivo archivos fichier fichiers datei dateien arquivo arquivos", TURN_ON, "send from again"),
    unblock: act("unblock desbloquea desbloquear débloque débloquer entsperre entsperren sblocca sbloccare", "", "again"),
    webhook: act("webhook webhooks ويبهوك", MAKE, "named called name"),
    mcp: act("mcp", MAKE, "server address"),
  };
})();
/** What makes a wish a condition, a question or another time. */
const DOUBT = set("if unless when until before after later tomorrow only but why how what who should did does do was were لو اذا بعدين بكره بس لكن ليه هل si cuando pero quand mais wenn aber");
/** "can you share this session with sara?" is a wish; "share with sara?" is not sure. */
const ASKS = /^(?:please|can|could|will|would|ممكن|puedes|peux|kannst|pode|puoi)(?![\p{L}])/iu;
/** "sara and omar". Before a name it goes on; before anything else the next thought begins. */
const AND = /^(?:and|و|y|et|und|e|\u0002)$/u;
/** Here the next thought begins, always: what follows does not belong to the wish. */
const NEXT = /^(?:then|so|because|ثم|عشان|علشان)$/u;

export function wishes(said: string, wish: Wish, people: readonly string[] = []): boolean {
  let line = (unwrapPastes(said).typed.trim().split("\n")[0] ?? "").trim();
  line = line.replace(/^[/$]?peerlink(?:[\s:]+|-(?=\p{L}))/iu, "");
  const { act, who } = wish;
  // (A caller that is no TypeScript can still leave the row out: then the call asks for no row.)
  const row = "row" in wish ? (wish.row ?? null) : null;
  // "لو سمحت" is "please"; "لو" alone is "if".
  line = line.replace(/لو سمحت[ي]?/g, " ");
  // "share with sara, always allow": the row in the person's own words. A row that needs no yes needs them: with no row in the
  // prompt, only "Ask first" is what the person asked for. "mcp start <row>" also shares this session with the first app:
  // every row of it needs the person's own row words ("start mcp" connects, and shares nothing).
  if (act === "open" || act === "mcp") {
    const said = rowWords(line);
    if (said.row && said.names) {
      if (row !== said.row) return false;
      line = said.names;
    } else if (isGrantRow(row) || (act === "mcp" && row !== null)) return false;
  }
  if (!line || line.length > 200) return false;
  if (/[?؟？]/.test(line) && !ASKS.test(line)) return false;
  const { words, must, verbs } = ACTS[act];
  const common = (n: string): boolean => n.split(" ").every((x) => SMALL.has(x) || words.has(x) || NO.has(x) || DOUBT.has(x));
  // A link counts letter by letter; a name as people write it.
  const marks = new Map<string, number>();
  for (const [i, w] of who.entries()) {
    const exact = act === "accept";
    if (!w.trim()) return false;
    if (exact) {
      const at = line.indexOf(w);
      if (at < 0 || /\S/.test(line.charAt(at + w.length).replace(/[.,!]/, ""))) return false;
      line = `${line.slice(0, at)} \u0001${i} ${line.slice(at + w.length)}`;
      continue;
    }
    const n = normalizeName(w);
    // A name that is also a small word ("session", "me"): nobody can tell which one the person means.
    if (common(n)) return false;
    marks.set(n, i);
  }
  const others = people.map(normalizeName).filter((n) => n && !marks.has(n) && !common(n));
  const tokens = line.replace(/([,،.;؛!]+)(?=\s|$)/g, " \u0002 ").split(/\s+/).filter(Boolean);
  const plain = tokens.map((t) => (/^[\u0001\u0002]/.test(t) ? t : normalizeName(t)));
  if (plain.some((t, i) => DOUBT.has(t) && !(i === 0 && ASKS.test(line))) || plainWords(line).some((t) => NO.has(t) && t !== "la")) return false;
  const found = new Set<number>();
  let names = 0;
  let named = false;
  let verb = verbs === null;
  const did = () => named && verb;
  /** The name that starts here: how many words it has, and whose it is. */
  const nameAt = (i: number): { size: number; who: number | null } | null => {
    for (let size = 4; size > 0; size--) {
      const n = plain.slice(i, i + size).join(" ");
      if (i + size <= plain.length && marks.has(n)) return { size, who: marks.get(n)! };
      if (i + size <= plain.length && others.includes(n)) return { size, who: null };
    }
    return null;
  };
  for (let i = 0; i < plain.length; ) {
    const t = plain[i]!;
    const name = nameAt(i);
    if (name) {
      // "sara and omar", never "share sara's session with omar". (A webhook's two words are its service and its own name:
      // "make a github webhook named muse". Both are in `who`, so both are the person's own words.)
      if (names && !AND.test(plain[i - 1]!) && !(act === "webhook" && name.who !== null)) return false;
      names++;
      if (name.who !== null) found.add(name.who);
      i += name.size;
    } else if (t.startsWith("\u0001")) (found.add(Number(t.slice(1))), i++);
    else if (AND.test(t) || NEXT.test(t)) {
      if (did() && found.size === who.length) break;
      // A comma after "please" or "hey claude" is nothing.
      if (NEXT.test(t) || (did() && !nameAt(i + 1))) return false;
      i++;
    } else if (act === "open" && /^(?:me|us)$/.test(t)) return false; // "give me access to sara's session"
    else if (SMALL.has(t) || words.has(t)) {
      if (must.has(t)) named = true;
      if (verbs?.has(t)) verb = true;
      i++;
    } else return false;
  }
  return did() && found.size === who.length;
}
