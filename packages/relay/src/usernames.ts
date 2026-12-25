// Names that nobody can have. The list can grow: a person who has such a name already keeps it.
import { usernameSkeleton } from "@peerlink/protocol";
import { OFFENSIVE, OFFENSIVE_PART, OFFENSIVE_SHORT, WORDS_NO_NAMES } from "./blocked-words.ts";

/** peerlink itself, agents, companies and official words. Compared by the look-alike form, also as a part between hyphens ("claude-support", "0penai"). */
const BRANDS = new Set(
  ("peerlink anthropic claude codex openai chatgpt gemini google opencode copilot cursor github gitlab stripe slack linear sentry cloudflare vscode microsoft admin support security " +
    "official relay root system postmaster noreply billing payment payments invoice")
    .split(" ")
    .map(usernameSkeleton),
);

/** Compared exactly: words of peerlink's commands and sentences ("ali" must stay free although it looks like "all"). */
const WORDS = new Set(
  (
    // commands
    "accept account add agent agents allow ask backup block cancel channel code codes computer computers connect contact contacts deny device devices disallow doctor email file files get " +
    "help hook hooks invite invites level link local login logout mail message messages mute name names off operator peer peers read recovery refuse remove rename reply request " +
    "requests restore send server session sessions setup share shared status stop task tasks team tell terminal test unblock uninstall unshare update user username usernames verify approve version webhook webhooks whoami " +
    // the words of the command table after the root ("/peer inbox"), and the row words, long and short
    "inbox msg save org mcp list always always-allow ask-first its-me mine myself service chat-app " +
    // words inside commands, and words for nobody in particular
    "again all and anybody anyone everybody everyone for from her him new nobody none not old one person run she someone somebody the them they this to who with yes you your " +
    // words of an org ("peerlink org leave")
    "orgs company leave join member members colleague individual paid plan " +
    // fake mail, and file names that Windows cannot make
    "abuse no-reply aux con nul prn"
  ).split(" "),
);

/** peerlink reads these words as a code (parseAddress in the client): "pl-abcd-efgh", and also "playmaker1". */
const LIKE_A_CODE = /^pl-?[0-9a-z]{4}-?[0-9a-z]{4}$/;
const WINDOWS_PORT = /^(?:com|lpt)[1-9]$/;

/** Digits read as letters ("f4ck"), and no hyphens: for the offensive words and the plain words. */
const plain = (name: string): string => name.replace(/-/g, "").replace(/0/g, "o").replace(/1/g, "i").replace(/3/g, "e").replace(/4/g, "a").replace(/5/g, "s").replace(/7/g, "t").replace(/8/g, "b");
/** "boooss" is "boss": a letter more than two times counts one time. */
const short = (name: string): string => name.replace(/(.)\1{2,}/g, "$1");
const NO_NAMES = new Set([...WORDS_NO_NAMES, ...OFFENSIVE].map((w) => w.replace(/-/g, "")));
const BAD_PARTS = new Set([...OFFENSIVE, ...OFFENSIVE_SHORT]);
/** A row of keys, the alphabet, or one letter again and again. */
const KEYS = /qwert|azert|asdf|sdfg|zxcv|abcde|^(.)\1+$|(.)\2{3}/;

/** A word that is no name, an offensive word, or only keys. */
function noName(name: string): boolean {
  if ((name.match(/[a-z]/g) ?? []).length < 3 || KEYS.test(name)) return true;
  // "boss123" and "test-2" are the word with a number.
  const base = name.replace(/[-0-9]+$/, "");
  for (const x of new Set([name, base].flatMap((n) => [n.replace(/-/g, ""), plain(n), short(plain(n))]))) if (NO_NAMES.has(x) || OFFENSIVE_PART.some((w) => x.includes(w))) return true;
  return name.split("-").some((part) => BAD_PARTS.has(plain(part)));
}

export function reservedUsername(name: string): boolean {
  if (noName(name) || WORDS.has(name) || LIKE_A_CODE.test(name) || WINDOWS_PORT.test(name)) return true;
  const skel = usernameSkeleton(name);
  return skel.includes(usernameSkeleton("peerlink")) || BRANDS.has(skel) || name.split("-").some((part) => BRANDS.has(usernameSkeleton(part)));
}
