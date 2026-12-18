// The org in a terminal: the two questions (setup, `peerlink org`, `peerlink org <address>`), and the operator's commands.
// A terminal is where a typed line is the person's own, and where a question can stay open: so the address and the code are
// asked here, and neither is in the shell's history when the person answers the questions.
import { emailOf, usernameOf } from "@peerlink/protocol";
import { loadIdentity, type Identity } from "./identity.ts";
import { RelayCallError, RelayHttp } from "./relay-client.ts";
import { NO_ORGS, canJoin, orgQuestions, orgReport, type OrgIo } from "./org.ts";
import { sodiumReady } from "@peerlink/protocol/sodium";

/**
 * `peerlink org` and `peerlink org <address>` typed by a person in a terminal. A member sees the list; an individual gets
 * the two questions. `io`: how this terminal asks and shows (ui.ts in the program, a script of answers in tests).
 */
export async function orgScreen(io: OrgIo, address?: string, id?: Identity | null): Promise<void> {
  await sodiumReady();
  const me = id ?? (await loadIdentity());
  if (!me?.relay) throw new Error("peerlink is not set up on this computer yet. Run: npx -y peerlink-cli setup");
  if (!address) {
    const now = await orgReport(me, false);
    // A member (or a server with no orgs, or no answer): the list, or the one sentence. An individual: the questions.
    if (!/^You use peerlink as an individual/.test(now.say)) return io.show(now.say);
    io.show("With a work mail address you see the usernames of your colleagues, and they see yours.");
  }
  await orgQuestions(me, io, address);
}

/**
 * The one new line of setup, after the username: "Work mail address, to see your colleagues (Enter: skip)". It is not shown
 * with no terminal, on a server with no orgs, and for an account that is in an org already. Setup never fails because of it:
 * every problem is one sentence, and setup goes on as Individual.
 */
export async function orgAtSetup(io: OrgIo, tty: boolean, id?: Identity | null): Promise<boolean> {
  if (!tty) return false;
  try {
    const me = id ?? (await loadIdentity());
    if (!me?.relay || !(await canJoin(me))) return false;
    return await orgQuestions(me, io);
  } catch {
    return false;
  }
}

/** The line that `peerlink uninstall --local` adds for a member: the account stays on the server, so it stays in the list. */
export const localStays = (username: string | null | undefined): string =>
  `This account stays in the list of your org. To take it off, type with another account of the same mail address: peerlink org leave ${username ?? "<that username>"}`;

const OPERATOR_HELP = `For the operator of a peerlink server (the code of OPERATOR_CODE):
  peerlink operator org close <domain>             pause an org: its list is hidden, nobody can join; the rows stay
  peerlink operator org open <domain>              undo it
  peerlink operator org remove <domain> <username> take one member off the list
  peerlink operator org reset <domain>             delete all rows of an org: it is empty and open
  peerlink operator org sweep                      remove members whose account does not exist any more`;

/** `peerlink operator org <close|open|reset|remove|sweep> ...`: one signed request each (sweep: a few, in steps). */
export async function operatorCommand(words: string[], out: (line: string) => void, id?: Identity | null): Promise<number> {
  const [area, verb, domain, name] = words;
  if (area !== "org" || !verb || !/^(?:close|open|reset|remove|sweep)$/.test(verb)) return out(OPERATOR_HELP), 2;
  await sodiumReady();
  const me = id ?? (await loadIdentity());
  if (!me?.relay) return out("peerlink is not set up on this computer yet. Run: npx -y peerlink-cli setup"), 1;
  const http = new RelayHttp(me.relay, me);
  try {
    if (verb === "sweep") {
      let [checked, removed] = [0, 0];
      for (let from: number | undefined = 0; from !== undefined; ) {
        const r = (await http.op("org_sweep", { from })) as { checked?: number; removed?: number; next?: number };
        checked += Number(r.checked) || 0;
        removed += Number(r.removed) || 0;
        from = typeof r.next === "number" && r.next > from ? r.next : undefined;
      }
      return out(`Checked ${checked} members. Removed ${removed} whose account does not exist any more.`), 0;
    }
    const d = emailOf(`a@${domain ?? ""}`)?.domain;
    if (!d) return out(`Type the mail domain: peerlink operator org ${verb} <domain>`), 2;
    if (verb === "remove") {
      const who = usernameOf(name ?? "");
      if (!who) return out("Type the username: peerlink operator org remove <domain> <username>"), 2;
      const r = (await http.op("org_remove", { domain: d, name: who })) as { removed?: number };
      return out(r.removed ? `${who} is off the list of ${d}.` : `${who} is not in the list of ${d}, so nothing was changed.`), 0;
    }
    if (verb === "reset") {
      const r = (await http.op("org_reset", { domain: d })) as { removed?: number };
      return out(`The org ${d} is empty and open. ${Number(r.removed) || 0} members were removed.`), 0;
    }
    const r = (await http.op(`org_${verb}`, { domain: d })) as { changed?: boolean; members?: number };
    const n = Number(r.members) || 0;
    if (verb === "close") return out(r.changed ? `The org ${d} is paused: its list is hidden, and nobody can join. Its ${n} rows stay.` : `The org ${d} was paused already, or it has no members.`), 0;
    return out(r.changed ? `The org ${d} is open again, with its ${n} members.` : `The org ${d} was open already, or it has no members.`), 0;
  } catch (e) {
    if (e instanceof RelayCallError && e.code === "forbidden") return out("Only the operator of this peerlink server can do this (the code of OPERATOR_CODE)."), 1;
    if (e instanceof RelayCallError && (e.code === "email_off" || e.code === "bad_request")) return out(NO_ORGS), 1;
    return out(`Nothing was changed: ${(e as Error).message}`), 1;
  }
}
