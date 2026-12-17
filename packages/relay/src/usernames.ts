// Names that nobody can have. The list can grow: a person who has such a name already keeps it.
import { usernameSkeleton } from "@peerlink/protocol";

/** peerlink itself, agents, companies and official words. Compared by the look-alike form, also as a part between hyphens ("claude-support", "0penai"). */
const BRANDS = new Set(
  ("peerlink anthropic claude codex openai chatgpt gemini google opencode copilot cursor github gitlab stripe slack linear cloudflare vscode microsoft admin support security " +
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
    // words inside commands, and words for nobody in particular
    "again all and anybody anyone everybody everyone for from her him new nobody none not old one person run she someone somebody the them they this to who with yes you your " +
    // fake mail, and file names that Windows cannot make
    "abuse no-reply aux con nul prn"
  ).split(" "),
);

/** peerlink reads these words as a code (parseAddress in the client): "pl-abcd-efgh", and also "playmaker1". */
const LIKE_A_CODE = /^pl-?[0-9a-z]{4}-?[0-9a-z]{4}$/;
const WINDOWS_PORT = /^(?:com|lpt)[1-9]$/;

export function reservedUsername(name: string): boolean {
  if (WORDS.has(name) || LIKE_A_CODE.test(name) || WINDOWS_PORT.test(name)) return true;
  const skel = usernameSkeleton(name);
  return skel.includes(usernameSkeleton("peerlink")) || BRANDS.has(skel) || name.split("-").some((part) => BRANDS.has(usernameSkeleton(part)));
}
