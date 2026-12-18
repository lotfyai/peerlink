// "Ask first": the messages that wait for the owner's yes, and the screen that shows one of them to the owner.
//
// The text of such a message lives only here, in the memory of the session's helper: not in a file, not in a tool
// result, not at the relay. So it ends with the session, and nothing can hand it to the agent before the owner's yes.
// One message is shown at a time: its two rows (yes, no) always mean the message that the owner sees.
import type { FileIn } from "./store.ts";
import { SCREEN_MAX, barred, shownText } from "./access.ts";
import { ago, count } from "./say.ts";

export interface Asked {
  id: string;
  /** The sender's code (a contact, or a chat app). */
  code: string;
  name: string;
  text: string;
  at: number;
  /** The sender's session: the reply goes back there. */
  session: string | null;
  /** It was sent long before it arrived (it waited at the relay, or it is older than the row): when. */
  sentAt?: number;
  /** The session that it was sent to (a helper takes the session of its conversation a moment after its start). */
  to?: string;
  /** The facts of its event (who, which session, the id): after the yes the message goes on with them. In memory only. */
  meta?: Record<string, string>;
  /** The sender's own text, when files came with it (`text` is then what the screen shows: this text and one line for each file). */
  body?: string;
  /** Files of the message: their descriptions only. Nothing of them is on this computer before the yes. */
  files?: FileIn[];
  /** The message is one long text (over 64 KB) that is still at the server: "peerlink inbox" fetches it into memory. */
  long?: boolean;
  /** That long text, after the owner opened it (kept in memory; saved for the agent only after the yes). */
  longBytes?: Uint8Array;
  /** A chat app's file, still at the server. */
  outside?: { id: string; name: string };
  /** It came in as a reply in a thread that this session started, not by a share (the helper's own note). */
  byThread?: boolean;
}

/** What the owner said yes to: exactly the signs that the screen showed. */
export interface Handover {
  id: string;
  code: string;
  name: string;
  text: string;
  session: string | null;
}

const LINES = 15;

/** The last line of a message's screen: its answer has its own words, never a number. */
export const ASK_LINE = "  To answer: peerlink yes   or   peerlink no";

export class Asks {
  private list: Asked[] = [];
  /** The message whose whole text the owner was shown: only for it a yes counts. */
  private shown: string | null = null;

  add(m: Asked): void {
    if (!this.list.some((x) => x.id === m.id)) this.list.push(m);
  }
  has(id: string): boolean {
    return this.list.some((x) => x.id === id);
  }
  /** The message that the owner decides now: the oldest one. */
  first(): Asked | null {
    return this.list[0] ?? null;
  }
  /** Is the whole text of the first message on the owner's screen (so a yes can be for it)? */
  isShown(): boolean {
    return this.shown !== null && this.list[0]?.id === this.shown;
  }
  get size(): number {
    return this.list.length;
  }
  all(): readonly Asked[] {
    return this.list;
  }
  /** Everything ends (the session ends): what waited, for the notices to their senders. */
  clear(): Asked[] {
    const was = this.list;
    this.list = [];
    this.shown = null;
    return was;
  }
  /** This helper has another session from now on: what waited for a session that it leaves ends. */
  keepFor(session: string): Asked[] {
    const gone = this.list.filter((x) => x.to !== undefined && x.to !== session);
    this.list = this.list.filter((x) => !gone.includes(x));
    if (gone.some((x) => x.id === this.shown)) this.shown = null;
    return gone;
  }
  /** The screen was not shown after all (the place cut it): no yes is possible for it. */
  hide(): void {
    this.shown = null;
  }
  /** One message ends. */
  drop(id: string): void {
    this.list = this.list.filter((x) => x.id !== id);
    if (this.shown === id) this.shown = null;
  }
  /** All messages of a sender end (unshare, block). */
  dropFrom(code: string): Asked[] {
    const gone = this.list.filter((x) => x.code === code);
    this.list = this.list.filter((x) => x.code !== code);
    if (gone.some((x) => x.id === this.shown)) this.shown = null;
    return gone;
  }

  /**
   * The screen of the message that waits now. `whole`: print all of it ("peerlink inbox"); else a message that does not
   * fit shows its first lines and no rows, because a yes is only for a text that was shown.
   */
  screen(session: string, whole: boolean, limit = Number.POSITIVE_INFINITY, where = "type in your own terminal: peerlink inbox"): { say: string } | null {
    const m = this.first();
    if (!m) return null;
    const { text, hidden } = shownText(m.text);
    const lines = text.split("\n");
    const fits = text.length <= SCREEN_MAX && lines.length <= LINES * 2;
    const more = this.list.length - 1;
    // (One line: what the person must know to decide.)
    const note = [
      hidden ? `${count(hidden, "hidden sign")} taken out.` : null,
      more ? `${count(more, "more message")} ${more === 1 ? "waits" : "wait"}.` : null,
      m.sentAt && !hidden && !more ? "It came late, so it asks you first." : null,
    ]
      .filter((x): x is string => Boolean(x))
      .join(" ");
    const notes = note ? [`  ${note}`] : [];
    // The id of this message stands in the head: "peerlink yes #<id>" is a yes for this message and nothing else.
    const head = `${m.name} wrote to "${session}"${m.sentAt ? `, ${ago(m.sentAt)}` : ""} (#${m.id.slice(-8)})`;
    // No yes is possible before the owner read all of it. (The no is always possible: "peerlink no #<id>".)
    //  - a long text that is still at the server ("peerlink inbox" fetches it into memory);
    if (m.long) return { say: [head, "", barred(text.slice(0, SCREEN_MAX)), "", ...notes, "  To read all of it: peerlink inbox"].join("\n") };
    //  - a text that is too long for this place (the hook's place for the person): the person's own terminal prints all of it;
    if (text.length > limit) return { say: [head, "", `  │ A long message (${count(text.length, "character")}): too long for this place.`, "", ...notes, `  To read all of it, ${where}`].join("\n") };
    //  - a text that does not fit the short screen.
    if (!fits && !whole) {
      const cut = lines.slice(0, LINES).join("\n").slice(0, SCREEN_MAX);
      const rest = lines.length - cut.split("\n").length;
      return { say: [`${head}: ${count(lines.length, "line")}`, "", barred(cut), `  │ (${rest > 0 ? `${count(rest, "more line")}` : "more text"})`, "", ...notes, "  To read all of it: peerlink inbox"].join("\n") };
    }
    this.shown = m.id;
    // No numbered rows: a number is always a row of a list (pick.ts), so a number that the person typed for a list can
    // never become a yes for a message that arrived meanwhile.
    return { say: [head, "", barred(text), "", ...notes, ASK_LINE].join("\n") };
  }

  /** The list of all that waits, for "peerlink inbox" with more than one message. */
  listing(): string[] {
    return this.list.map((m, i) => `${i === 0 ? "Now" : "Next"}   ${m.name}, ${ago(m.sentAt ?? m.at)}`);
  }

  /**
   * The owner's yes or no. `ref`: the end of the id from the row ("#AB12CD34"); none: the message on the screen. Only
   * the message whose whole text was shown can be answered. null: nothing to answer.
   */
  answer(ref: string | null, yes = true): Asked | "not_shown" | null {
    const r = ref?.replace(/^#/, "").toUpperCase();
    // A no is always possible: for any message that waits, by its id, also before its text was shown.
    if (!yes && r) {
      const x = this.list.find((y) => y.id.toUpperCase().endsWith(r));
      if (!x) return null;
      this.drop(x.id);
      return x;
    }
    const m = this.first();
    if (!m) return null;
    if (r && !m.id.toUpperCase().endsWith(r)) return this.list.some((x) => x.id.toUpperCase().endsWith(r)) ? "not_shown" : null;
    if (this.shown !== m.id) return "not_shown";
    this.list = this.list.slice(1);
    this.shown = null;
    return m;
  }

  /** What goes to the agent after the yes: the text exactly as the screen showed it. */
  static handover(m: Asked): Handover {
    return { id: m.id, code: m.code, name: m.name, text: shownText(m.text).text, session: m.session };
  }
}
