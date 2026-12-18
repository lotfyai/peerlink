// "Ask first": the messages that wait for the owner's yes, and the screen that shows one of them to the owner.
//
// The text of such a message lives only here, in the memory of the session's helper: not in a file, not in a tool
// result, not at the relay. So it ends with the session, and nothing can hand it to the agent before the owner's yes.
// One message is shown at a time: its two rows (yes, no) always mean the message that the owner sees.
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
  screen(session: string, whole: boolean): { say: string; rows: string[] } | null {
    const m = this.first();
    if (!m) return null;
    const { text, hidden } = shownText(m.text);
    const lines = text.split("\n");
    const fits = text.length <= SCREEN_MAX && lines.length <= LINES * 2;
    const more = this.list.length - 1;
    const notes = [
      m.sentAt ? "It came late, so it asks you first." : null,
      hidden ? `${count(hidden, "sign")} that you cannot see ${hidden === 1 ? "was" : "were"} taken out.` : null,
      more ? `${count(more, "more message")} ${more === 1 ? "waits" : "wait"}. ${more === 1 ? "It comes" : "They come"} after your yes or no.` : null,
    ].filter((x): x is string => Boolean(x));
    const head = `${m.name} wrote to "${session}"${m.sentAt ? `, ${ago(m.sentAt)}` : ""}`;
    if (!fits && !whole) {
      const cut = lines.slice(0, LINES).join("\n").slice(0, SCREEN_MAX);
      const rest = lines.length - cut.split("\n").length;
      return { say: [`${head}: ${count(lines.length, "line")}`, "", barred(cut), `  │ (${rest > 0 ? `${count(rest, "more line")}` : "more text"})`, "", ...notes.map((n) => `  ${n}`), "  To read all of it: peerlink inbox"].join("\n"), rows: [] };
    }
    this.shown = m.id;
    const ref = m.id.slice(-8);
    return {
      say: [head, "", barred(text), "", "    1  Yes, do it", "    2  No", "", ...notes.map((n) => `  ${n}`), "  Type the number: peerlink 1"].join("\n"),
      rows: [`yes #${ref}`, `no #${ref}`],
    };
  }

  /** The list of all that waits, for "peerlink inbox" with more than one message. */
  listing(): string[] {
    return this.list.map((m, i) => `${i === 0 ? "Now" : "Next"}   ${m.name}, ${ago(m.sentAt ?? m.at)}`);
  }

  /**
   * The owner's yes or no. `ref`: the end of the id from the row ("#AB12CD34"); none: the message on the screen. Only
   * the message whose whole text was shown can be answered. null: nothing to answer.
   */
  answer(ref: string | null): Asked | "not_shown" | null {
    const m = this.first();
    if (!m) return null;
    const r = ref?.replace(/^#/, "").toUpperCase();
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
