// The fence. While a turn that another person's message started can start programs (a sender with a strong row, or a
// message after the owner's yes: the guard's strongRow lets the shell run), a program of that turn can do what a person
// at this computer does: run peerlink under any name, type keys into an agent's input or a terminal (tmux, screen,
// AppleScript), or write to a helper's socket. None of these can be told from the person. So while such a turn runs in
// any session of this computer, and for a moment after it (an agent gives the lines that were typed during a turn when
// it has ended), peerlink takes no line that claims to be the person's (a typed line, a terminal) for what opens or
// changes access, answers a message that waits, or sends. What only reads, and what takes access away, runs always.
// What stays open is written in docs/SECURITY.md.
import net from "node:net";
import { PeerApp } from "./app.ts";
import { allHelpers } from "./bridge.ts";
import { chatApps, chosenFor, usedChat, waitingChats } from "./chat-store.ts";
import { allEndpoints } from "./endpoints.ts";
import { normalizeName } from "./names.ts";
import { answer, failed, step } from "./say.ts";
import { loadContacts } from "./store.ts";
import { TEST_BUILD } from "./test-build.ts";

/**
 * After such a turn has ended: lines that the agent kept while it ran come now (Claude Code runs a command that was typed
 * during a turn when the turn has ended). (The test build has none, unless a test sets it: test-build.ts.)
 */
export const FENCE_AFTER_MS = TEST_BUILD ? Math.max(0, Number(process.env.PEERLINK_TEST_FENCE_AFTER_MS ?? 0) || 0) : 5_000;

/** Lines that only show something to the person (no list with rows, nothing changes). */
export const READS_ONLY = /^(?:status(?: all)?|sessions(?:\s+\S{1,40})?|help(?:\s+\S{1,40})?|requests)$/i;

/**
 * Lines of the other parts that only take something away, so they run as the closing lines do: a webhook stopped, a chat
 * app disconnected by its name, the background service stopped, a run with no window stopped. (Everything else of them
 * stays behind the fence: `org ...` (it has its own rule for a turn from outside), `webhook list` (it shows addresses),
 * `mcp`, `service`, `service start`, a webhook or a chat app that is made. `hook send` is no line of a session.)
 */
export const CLOSES_TOO = /^(?:webhooks?\s+(?:stop|off)\s+\S.*|mcp\s+stop\s+\S.*|service\s+(?:stop|off)|stop\s+work)$/i;

/** A line (after the word peerlink) that the fence lets through: it only reads, or it takes access away. */
export const passesFence = (line: string): boolean => {
  const l = line.trim().replace(/^peerlink\s+/i, "");
  return READS_ONLY.test(l) || /^doctor$/i.test(l) || PeerApp.CLOSING.test(l) || CLOSES_TOO.test(l);
};

const ASK_SHARE = /^share\s+(?:with\s+)?(\S.*?)\s+ask(?: first)?$/i;
/** The same words for one name, whatever its signs are ("Ali & Sons", "ali-sons"). */
const plain = (s: string): string => normalizeName(s).replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
/**
 * "share sara ask first" takes something away only when Sara has this session already. For somebody who does not have it,
 * for a chat app whose link waits, or for a new one ("share a chat app mostafa ask first": it makes a link), the same words
 * open the session: then the line is no closing line. `session` null: a terminal, or a project where peerlink starts now.
 */
export async function onlyTakes(line: string, session: string | null): Promise<boolean> {
  const said = ASK_SHARE.exec(line.trim().replace(/^[/$]?peerlink\s+/i, ""))?.[1];
  if (!said) return true;
  const all = await allEndpoints();
  const ep = all.find((e) => e.id === session);
  if (!ep) return false;
  const people = (await loadContacts()).filter((c) => !c.blocked);
  const chats = [...(usedChat() ? await chatApps() : []).map((a) => ({ name: a.name, has: ep.chats?.includes(a.id) === true })), ...(await waitingChats()).map((a) => ({ name: a.name, has: chosenFor(a).some((s) => s.session === ep.id) }))];
  const names = [...people.flatMap((c) => [c.name, c.code].map((name) => ({ name, has: ep.shares.includes(c.code) }))), ...chats].map((x) => ({ name: plain(x.name), has: x.has })).filter((x) => x.name);
  // (Another session of mine: these words only take its row away. A person or a chat app with that name comes first.)
  const own = all.filter((e) => e.id !== ep.id).map((e) => plain(e.name)).filter((n) => n && !names.some((x) => x.name === n));
  const words = ` ${plain(said)} `;
  if (names.some((x) => !x.has && words.includes(` ${x.name} `))) return false;
  let left = words;
  for (const n of [...names.map((x) => x.name), ...own].sort((a, b) => b.length - a.length)) left = left.replaceAll(` ${n} `, "  ");
  return left.replace(/\sand(?=\s)/g, " ").trim() === "";
}

/** Who holds the fence: the sender of that turn, the session's name (null: this session), and whether the turn still runs. */
export interface Fence {
  from: string;
  name: string | null;
  runs: boolean;
  /** A helper that runs did not answer: peerlink cannot see its turn (fail closed). */
  silent?: true;
}

/**
 * The answer of one helper to "Fence". "gone": no helper listens there any more. null: it runs and did not answer in time
 * (then it counts as fenced). An answer that is not about the fence (a helper of an earlier version) is "open".
 */
function ask(sock: string, ms: number): Promise<Fence | "open" | "gone" | null> {
  return new Promise((resolve) => {
    let buf = "";
    let done = false;
    let connected = false;
    const c = net.connect(sock);
    c.setEncoding("utf8");
    const finish = (v: Fence | "open" | "gone" | null) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      c.destroy();
      resolve(v);
    };
    const t = setTimeout(() => finish(connected ? null : "gone"), ms);
    c.on("connect", () => {
      connected = true;
      c.write(`${JSON.stringify({ event: "Fence" })}\n`);
    });
    c.on("data", (d) => {
      buf += d;
      const i = buf.indexOf("\n");
      if (i < 0) return buf.length > 4096 ? finish("open") : undefined;
      try {
        const v = JSON.parse(buf.slice(0, i)) as Record<string, unknown>;
        if (v && typeof v === "object" && typeof v.fenced === "boolean")
          return finish(v.fenced ? { from: String(v.from || "another person").slice(0, 60), name: String(v.name || "another session").slice(0, 60), runs: v.runs !== false } : "open");
      } catch {
        /* not a fence answer */
      }
      finish("open");
    });
    c.on("error", () => finish(connected ? null : "gone"));
    c.on("close", () => finish(connected ? (buf ? "open" : null) : "gone"));
  });
}

/** The first other session of this computer that holds the fence now; null: none does. */
export async function fencedSomewhere(ms = 1500): Promise<Fence | null> {
  const all = await allHelpers().catch(() => []);
  const answers = await Promise.all(all.map((h) => ask(h.sock, ms)));
  for (const a of answers) if (a && typeof a === "object") return a;
  if (answers.some((a) => a === null)) return { from: "another person", name: "another session", runs: true, silent: true };
  return null;
}

/** A command in a terminal or in a run that a hook started (anywhere.ts): the fence's answer, or null when it may run. */
export async function fenceInTerminal(words: string): Promise<string | null> {
  if (passesFence(words) && (await onlyTakes(words, null))) return null;
  const f = await fencedSomewhere();
  return f ? fenceSay(f, words) : null;
}

/** A name from outside in a line: at most 20 signs. */
const cut = (s: string): string => (s.length > 20 ? `${s.slice(0, 19)}…` : s);

/** The answer to a line that the fence holds back. `line`: the words after peerlink. */
export function fenceSay(f: Fence, line: string): string {
  const again = `peerlink ${line.trim().replace(/^peerlink\s+/i, "").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 120)}`;
  if (f.silent) return answer(failed("Not done"), { notes: ["Another peerlink session did not answer in time."], next: step("try again in a moment", again) });
  // (The reason, then the one step. Never "a turn is running" alone: the person must read why, and what to do.)
  if (f.runs) return answer(failed("Not done"), { notes: [`${f.name === null ? "Your agent" : `Your session "${cut(f.name)}"`} works on a message from ${cut(f.from)}. Its programs can type too.`], next: step("do it when that turn ends", again) });
  return answer(failed("Not done"), { notes: [`A turn${f.name === null ? "" : ` in "${cut(f.name)}"`} that handled a message from ${cut(f.from)} ended just now.`], next: step("do it", again) });
}

/**
 * The answer to a line that changes access, typed while a turn runs that a text from outside started (no programs in it:
 * the fence did not hold it). Such a line needs the person's own turn (session-app.ts runFastCommand).
 */
export function waitsForOwnTurn(from: string, line: string): string {
  const again = `peerlink ${line.trim().replace(/^peerlink\s+/i, "").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 120)}`;
  return answer(failed("Not done"), { notes: [`Your agent works on a message from ${cut(from)}. This needs your own turn.`], next: step("do it when this turn ends", again) });
}
