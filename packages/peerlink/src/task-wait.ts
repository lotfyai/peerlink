// The sender follows one task (Claude Code: the task-watch subagent calls wait_task in a loop). Each
// call waits until the task's record changes (a receipt, a place in line, the result), at most `ms`.
import { loadState } from "./store.ts";

export interface TaskView {
  id: string;
  to: string;
  state: string;
  /** Place in the receiver's line and the estimate (when the last receipt carried them). */
  pos?: number;
  eta_s?: number;
  result?: { at: number; preview: string; msg_id?: string };
  /** Why it was refused or stopped. */
  note?: string;
  /** Nothing changed for long: the watcher ends (each further wait costs a model turn). */
  quiet?: true;
  done: boolean;
}

const FINAL = new Set(["replied", "refused", "failed", "expired"]);
/** Their session ended, closed or is not open: nothing may come for hours. */
const IDLE = new Set(["done", "closed", "lost", "waiting_open", "waiting_connection"]);
const QUIET_MS = 30 * 60_000;
const QUIET_IDLE_MS = 10 * 60_000;

type Outgoing = {
  id: string;
  name?: string;
  task?: boolean;
  sent_at?: number;
  timeline?: Array<{ state: string; at: number; pos?: number; eta_s?: number; note?: string }>;
  result?: { at: number; preview?: string; msg_id?: string };
};

/** The sender's record of a task (by its full id or the last 6+ characters), as the watcher shows it. */
export async function taskView(ref: string): Promise<TaskView | null> {
  const r = ref.trim().replace(/^#/, "");
  const list = ((await loadState()).outgoing ?? []) as Outgoing[];
  const o = list.find((x) => x.task === true && (x.id === r || (r.length >= 6 && x.id.endsWith(r))));
  if (!o) return null;
  const last = o.timeline?.at(-1);
  const state = o.result ? "replied" : (last?.state ?? "sent");
  const final = Boolean(o.result) || FINAL.has(state);
  const since = last?.at ?? o.sent_at;
  const quiet = !final && since !== undefined && Date.now() - since > (IDLE.has(state) ? QUIET_IDLE_MS : QUIET_MS);
  return {
    id: o.id,
    to: o.name ?? "the other person",
    state,
    ...(typeof last?.pos === "number" ? { pos: last.pos } : {}),
    ...(typeof last?.eta_s === "number" ? { eta_s: last.eta_s } : {}),
    ...(o.result ? { result: { at: o.result.at, preview: o.result.preview ?? "", ...(o.result.msg_id ? { msg_id: o.result.msg_id } : {}) } } : {}),
    ...(state === "refused" && last?.note ? { note: last.note } : {}),
    ...(quiet ? { quiet: true as const } : {}),
    done: final || quiet,
  };
}

/** Wait until the task's view differs from `seen` (or it is done), at most `ms`. null: no such task. */
export async function waitTask(ref: string, seen: string | null, ms = 240_000, every = 1000): Promise<TaskView | null> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await taskView(ref);
    if (!v) return null;
    const key = JSON.stringify([v.state, v.pos ?? null, v.result?.at ?? null]);
    if (v.done || (seen !== null && key !== seen) || Date.now() >= end) return v;
    if (seen === null) return v; // the first call answers at once with the current state
    await new Promise((res) => setTimeout(res, every));
  }
}

/** The key a watcher passes back to wait for the next change. */
export const viewKey = (v: TaskView): string => JSON.stringify([v.state, v.pos ?? null, v.result?.at ?? null]);
