// A closed session opens by itself (WAKE): what one helper does for it. session-app.ts calls this file at a few places
// and nothing of it lives there. A helper is in one of three positions:
//
//   the helper of a run   The background service started the agent with no window in this conversation. At the service's
//                         own prompt this helper takes the messages from the service's memory, takes the handed-over
//                         grants back, and gives the messages to the turn through the prompt hook (no monitor and no
//                         channel exist in such a run). They wait in this process's memory, never in a file.
//   a window beside a run The person opened the conversation while a run works in it. This helper starts after the run
//                         ended, and peerlink's hook holds the person's prompt until then (signal.mjs reads the run's
//                         mark itself). So one conversation never has two turns at one time, and a session never has
//                         two helpers.
//   any other window      Nothing here, until it closes: then its own strong rows are handed over (wake-helper.ts).
import type { Envelope } from "@peerlink/protocol";
import { processAncestors, type HookSignal } from "./bridge.ts";
import { endpointById } from "./endpoints.ts";
import type { StateFile } from "./store.ts";
import { RunSide, begin, forgetWake, handOver, learnRun, noteGrants, sessionById, syncService } from "./wake-helper.ts";
import { isHeld, loadWake, runIn } from "./wake-store.ts";

type Held = NonNullable<StateFile["held"]>[number];

/** What this file needs of the helper (session-app.ts gives it). */
export interface WakeHost {
  session(): string;
  agent(): Promise<string>;
  log(msg: string): void;
  /** One envelope through the helper's own path (keys, sender, row, receipts), in the order of its queue. */
  feed(env: Envelope): Promise<void>;
  /** The turn takes what waits, as the hook of an agent that pulls (session-app.ts pull). */
  pull(s: HookSignal): Promise<{ context?: string; events: Array<{ text: string }> }>;
  turnInfo(): object;
  /** The session's second address: a message for it is a message for this session. */
  setAddress(address: string | null): void;
}

/** The context of a hook is cut at 8000 characters (signal.mjs): a longer message is cut here, and it says so. */
const CONTEXT_MAX = 7000;

export class WakeSession {
  private side: RunSide | null = null;
  private held: Held[] | null = null;
  private conv: string | null = null;

  constructor(private h: WakeHost) {}

  /** This helper serves a run with no window. */
  get inRun(): boolean {
    return this.side?.run != null;
  }

  /** Before the helper connects: which position is it in? */
  async begin(): Promise<void> {
    // (A helper that served a run through Codex's own background program serves no run any more: a new start or a new
    // front asks again. The helper of a run that peerlink started keeps its run.)
    if (!process.env.PEERLINK_WAKE_RUN) {
      this.side = null;
      this.held = null;
    }
    const session = this.h.session();
    if (!/^e[a-z0-9]{19}$/.test(session)) return;
    this.conv = (await endpointById(session))?.convs?.[0] ?? null;
    const b = await begin(session, this.conv).catch((e) => (this.h.log(`wake: ${(e as Error).message}`), null));
    if (!b) return;
    if (b.over) {
      // (Started for a run that is over: it would connect as the session with no window and no run. 0: its keeper ends too.
      // Not in Codex: its own background program keeps this helper for its windows and serves the next run through it.)
      if ((await this.h.agent()) === "codex") return;
      this.h.log("wake: the run of this helper is over, so it ends");
      process.exit(0);
    }
    if (b.run) {
      this.side = new RunSide(session, this.conv, b.run);
      this.held = [];
    }
    // (A window that took its rows back: the service is there only when it is needed.)
    else if (b.adopted.length) void syncService().catch(() => null);
  }

  /**
   * Before this helper opens its session: while a run with no window works in this conversation, and this is not that
   * run's helper, it waits. (Claude Code names the conversation at the start. Codex locks such a window itself, and
   * peerlink's launcher starts OpenCode only after the run.)
   */
  async afterRun(conv: string | null, tickMs = 500): Promise<void> {
    // (The helper of a plain `codex exec` run has no variable that names its run: it learns it from the run's mark.)
    const mine = await learnRun(conv, () => processAncestors());
    for (let m = runIn(conv); m && m.run !== mine; m = runIn(conv)) await new Promise((r) => setTimeout(r, tickMs));
  }

  /**
   * The service's own prompt: this helper takes the messages (an answer for the hook, with the messages as the hook's
   * context). null: an ordinary prompt.
   */
  prompt(s: HookSignal & { wake?: boolean }, ordinary: () => unknown): unknown | null {
    return s.wake === true || RunSide.isPrompt(s.said) ? this.take(s).then((r) => r ?? ordinary()) : null;
  }

  private async take(s: HookSignal): Promise<unknown | null> {
    // (Codex's own background program serves the run with a helper that it had already: that helper learns it here.)
    this.side ??= new RunSide(this.h.session(), this.conv ?? (await endpointById(this.h.session()))?.convs?.[0] ?? null, null);
    const t = await this.side.take().catch(() => null);
    if (!t) {
      if (!this.side.run) this.side = null;
      return null;
    }
    this.held ??= [];
    this.h.setAddress(this.side.address);
    for (const env of t.envelopes) await this.h.feed(env).catch((e) => this.h.log(`wake: a message could not be taken: ${(e as Error).message}`));
    const { said: _said, ...rest } = s as HookSignal & { wake?: boolean };
    const p = await this.h.pull({ ...rest, wake: undefined, event: "Pull", then: "UserPromptSubmit", user_typed: false } as HookSignal);
    let room = CONTEXT_MAX;
    const texts: string[] = [];
    for (const e of p.events) {
      const cut = e.text.length > room;
      texts.push(cut ? `${e.text.slice(0, Math.max(0, room))}\n(peerlink: the message is longer than a run with no window can take; its end is cut. Say so in your reply.)` : e.text);
      room -= Math.min(room, e.text.length);
    }
    const context = [...texts, p.context].filter(Boolean).join("\n\n");
    return { ...this.h.turnInfo(), ...(context ? { context } : {}) };
  }

  /**
   * A chat app's message that the background service checked (its 10 minutes count from then), or null. Only the local
   * socket sets it (RunSide.take): the desk passes it to ChatDesk.take, never for a message of the server.
   */
  chatChecked(id: string): number | null {
    return this.side?.checked.get(id) ?? null;
  }

  /** The desk has an answer, or a new state, of a chat app's message in a run: the service keeps a copy (memory only). */
  chatAnswer(m: { id: string; app: string; state?: string; answers?: string[] }): void {
    this.side?.chatAnswer(m);
  }

  /** A message that could not be pushed, in a run: it waits in memory for the hook. true: taken. */
  keep(h: Held): boolean {
    if (!this.held) return false;
    if (!this.held.some((x) => x.id === h.id)) this.held.push(h);
    return true;
  }

  /** The hook takes what waits in memory. */
  takeHeld(): Held[] {
    return this.held?.splice(0) ?? [];
  }

  /** A message that came to the run's own session after the run took its messages: the service keeps it for the next run. */
  async later(env: Envelope): Promise<boolean> {
    if (!this.side || env.kind !== "peer") return false;
    return this.side.later(env).catch(() => false);
  }

  /** The agent did something. */
  progress(replied = false): void {
    this.side?.progress(replied);
  }

  /**
   * This helper ends in order and has the time to say so itself (the agent's end hook reached it, Codex's window closed,
   * the terminal closed): its own strong rows of people are the service's from now on. Returns their codes. The helper of
   * a run holds nothing of its own: the service kept the record. (Claude Code ends its helper in the moment of its end
   * hook: there the hook's own word to the service does it, signal.mjs.)
   */
  async close(): Promise<Set<string>> {
    if (this.inRun) return new Set();
    const kept = await handOver(this.h.session(), await this.h.agent()).catch((err) => (this.h.log(`wake: nothing handed over: ${(err as Error).message}`), new Set<string>()));
    if (kept.size) this.h.log(`wake: ${kept.size} strong row(s) handed over to the background service`);
    return kept;
  }

  /**
   * The strong rows that do not end at this helper's start (rows code: endStrongRows): the ones that THIS helper holds
   * (given here, or taken over by a keeper restart or from a held conversation), and the ones that the background service
   * holds for this session (the helper of a run starts while the service holds them).
   */
  async mine(): Promise<Set<string>> {
    const e = await sessionById(this.h.session()).catch(() => null);
    const rows = ((e as { rows?: Record<string, { by?: unknown }> } | null)?.rows ?? {}) as Record<string, { by?: unknown }>;
    return new Set([...Object.entries(rows).filter(([, r]) => r?.by === process.pid).map(([c]) => c), ...(await this.heldFor(this.h.session()))]);
  }

  /** The codes that the background service holds for this session now (a window that opens its conversation takes them). */
  async heldFor(endpoint: string): Promise<Set<string>> {
    const r = (await loadWake().catch(() => null))?.sessions[endpoint];
    return new Set(r && isHeld(r) ? Object.keys(r.grants) : []);
  }

  /** This helper took over the strong rows of its session (a helper that starts again in it): the hand-over record says so. */
  async rowsTaken(endpoint: string): Promise<void> {
    if (this.inRun) return;
    await noteGrants(endpoint, await this.h.agent());
  }

  /** This window went on to another conversation (the agent said which one it has): the same questions again. */
  async moved(old: string): Promise<void> {
    if (this.inRun) return;
    // (The conversation that this window had is not handed over: the window did not close, it left.)
    if (old !== this.h.session()) await forgetWake(old).catch(() => {});
    await this.begin();
  }
}
