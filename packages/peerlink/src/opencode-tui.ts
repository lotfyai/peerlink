// peerlink's part of OpenCode's screen (TUI plugin, OpenCode 2.5.1+): a "peerlink tasks" section in the
// session sidebar, and a toast when a task gets a result or fails. It never starts a model turn: it reads
// ~/.peerlink/state.json and endpoints.json every 2 seconds (again only when they changed) and draws.
// Nothing here throws into OpenCode.
//
// How OpenCode loads it: the plugin folder's package.json "exports"["./tui"] (dist/opencode-tui.js). The
// module default-exports { id, setup }; setup claims a place with ctx.ui.slot({ append: "sidebar.content" }).
// Elements come from "@opentui/solid" and signals from "solid-js": OpenCode maps both bare imports to its
// own bundled copies, so the build keeps them external (tsup.config.ts) and this file imports them only
// inside setup. The pure part (taskRows, taskToasts) loads and runs without OpenCode (tests).
//
// One row per task, newest first, at most 8:   ● started · Sara · run the payment tests · 2m
// A dot in one of the five session status colors and a word, never color alone (TASK_STATUS in
// plugin/hooks/colors.mjs says which state gets which color).
import { agentPpid } from "./parent.ts";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { STATUS_COLORS, TASK_STATUS, TASK_WORDS } from "../../../plugin/hooks/colors.mjs";

type Status = "online" | "working" | "closed" | "lost" | "failed";

/** One sidebar row. */
export interface TaskRow {
  id: string;
  /** One of the five session status words: the color of the dot. */
  status: Status;
  /** The task's last state in words ("started", "queued #2"). */
  word: string;
  /** Who got the task. */
  name: string;
  /** The task's text, when the record keeps one ("" when not). */
  text: string;
  /** Time since the last state ("now", "2m", "3h", "2d"). */
  age: string;
}

/** One toast: a task got a result, or it will not run. */
export interface TaskToast {
  /** "<task id>:result" or "<task id>:<state>": each outcome is shown once. */
  key: string;
  /** The sending session (endpoint id), when the record keeps it. */
  owner: string | null;
  at: number;
  title: string;
  message: string;
  variant: "success" | "warning" | "error";
}

const MAX_ROWS = 8;
const DAY = 24 * 3_600_000;
const WEEK = 7 * DAY;
/** A task in one of these states is over. */
const OVER = new Set(["done", "replied", "refused", "failed", "expired"]);
/** A task in one of these states will not run. */
const FAILED = new Set(["refused", "failed", "expired"]);
/** state.json over this size is not read (it is kept small; a huge one is not peerlink's). */
const MAX_BYTES = 8 * 1024 * 1024;

interface Step {
  state: string;
  at: number;
  pos?: unknown;
  note?: unknown;
}

/** The fields of an outgoing record (state.json "outgoing") that a task row uses. Read as untrusted JSON. */
interface TaskRecord {
  id?: unknown;
  task?: unknown;
  name?: unknown;
  to?: unknown;
  sent_at?: unknown;
  from?: unknown;
  from_session?: unknown;
  title?: unknown;
  text?: unknown;
  timeline?: unknown;
  result?: unknown;
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** One line of plain text: no control or direction characters, at most `max` characters. */
function clean(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  const t = v
    .replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** "now", "2m", "3h", "2d". */
export function shortAge(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** The newest state of a record (its timeline is kept in time order; the latest time wins anyway). */
function lastStep(o: TaskRecord): Step | null {
  let best: Step | null = null;
  for (const e of Array.isArray(o.timeline) ? (o.timeline as unknown[]) : []) {
    const s = e as Partial<Step> | null;
    if (s && typeof s.state === "string" && num(s.at) && (!best || s.at >= best.at)) best = s as Step;
  }
  return best ?? (num(o.sent_at) ? { state: "sent", at: o.sent_at } : null);
}

/** The session that sent it: "from_session" if the record has one, else "from" (store.ts OutgoingRecord). */
function ownerOf(o: TaskRecord): string | null {
  return typeof o.from_session === "string" ? o.from_session : typeof o.from === "string" ? o.from : null;
}

function resultOf(o: TaskRecord): { at: number; preview: string } | null {
  const r = o.result as { at?: unknown; preview?: unknown } | null | undefined;
  return r && typeof r === "object" && num(r.at) ? { at: r.at, preview: clean(r.preview, 160) } : null;
}

/** This person's tasks: records with task: true, from `session` (or with no sending session saved). */
function tasksOf(state: unknown, session: string | null | undefined): Array<{ o: TaskRecord; last: Step }> {
  const out = (state as { outgoing?: unknown } | null | undefined)?.outgoing;
  if (!Array.isArray(out)) return [];
  const list: Array<{ o: TaskRecord; last: Step }> = [];
  for (const o of out as TaskRecord[]) {
    if (!o || typeof o !== "object" || o.task !== true) continue;
    const owner = ownerOf(o);
    if (session && owner && owner !== session) continue;
    const last = lastStep(o);
    if (last) list.push({ o, last });
  }
  return list;
}

const nameOf = (o: TaskRecord): string => clean(o.name, 24) || clean(o.to, 24) || "someone";
// The contract names no text field; a record that keeps the task's text in "title" or "text" shows it.
const textOf = (o: TaskRecord): string => clean(o.title, 80) || clean(o.text, 80);

function wordOf(last: Step): string {
  const w = (Object.hasOwn(TASK_WORDS, last.state) ? TASK_WORDS[last.state] : undefined) ?? (clean(last.state, 20) || "unknown");
  // A queued task: its place in the other session's queue, when the receipt says it.
  return last.state === "queued" && num(last.pos) && Number.isInteger(last.pos) && last.pos > 0 ? `${w} #${last.pos}` : w;
}

/**
 * The sidebar rows: this person's tasks, newest first (by the time they were sent), at most `max`. With
 * `session` (an endpoint id), only the tasks sent from that session, plus records with no sending session
 * saved; without it, all of this person's tasks. An open task stays while it can still arrive (7 days), a
 * task that is over (or has its result) for one day.
 */
export function taskRows(state: unknown, now: number, session?: string | null, max = MAX_ROWS): TaskRow[] {
  const rows: Array<{ sent: number; row: TaskRow }> = [];
  for (const { o, last } of tasksOf(state, session)) {
    const sent = num(o.sent_at) ? o.sent_at : last.at;
    const over = OVER.has(last.state) || resultOf(o) !== null;
    if (over ? now - last.at > DAY : now - sent > WEEK) continue;
    rows.push({
      sent,
      row: {
        id: typeof o.id === "string" ? o.id : "",
        status: (Object.hasOwn(TASK_STATUS, last.state) ? TASK_STATUS[last.state] : undefined) ?? "closed",
        word: wordOf(last),
        name: nameOf(o),
        text: textOf(o),
        age: shortAge(now - last.at),
      },
    });
  }
  rows.sort((a, b) => b.sent - a.sent);
  return rows.slice(0, Math.max(0, max)).map((r) => r.row);
}

/** The text of one row, after the dot: "started · Sara · run the payment tests · 2m". */
export function rowText(r: TaskRow): string {
  return [r.word, r.name, r.text, r.age].filter(Boolean).join(" · ");
}

/**
 * Every task outcome worth one toast: a result ("Sara replied to your task"), or a state in which the task
 * will not run (refused, failed, expired). All of this person's tasks; the caller filters by `owner` and
 * shows each key once.
 */
export function taskToasts(state: unknown): TaskToast[] {
  const list: TaskToast[] = [];
  for (const { o, last } of tasksOf(state, null)) {
    const id = typeof o.id === "string" ? o.id : "";
    if (!id) continue;
    const name = nameOf(o);
    const text = textOf(o);
    const r = resultOf(o);
    if (r) {
      list.push({ key: `${id}:result`, owner: ownerOf(o), at: r.at, title: `${name} replied to your task`, message: r.preview || text || "The answer came back.", variant: "success" });
    } else if (FAILED.has(last.state)) {
      const title = last.state === "refused" ? `${name} refused your task` : last.state === "expired" ? `Your task to ${name} expired undelivered` : `Your task to ${name} failed`;
      // A timeline note is a short fixed text from peerlink (never message text).
      list.push({ key: `${id}:${last.state}`, owner: ownerOf(o), at: last.at, title, message: clean(last.note, 160) || text || "It will not run.", variant: last.state === "expired" ? "warning" : "error" });
    }
  }
  return list;
}

/** The endpoint id of a project folder: OpenCode's own session there (`<dir>#opencode`), else the folder's. */
export function endpointFor(endpoints: unknown, dir: string | null, real: (d: string) => string = (d) => d, pids = [process.pid, agentPpid()]): string | null {
  if (!dir) return null;
  const by = (endpoints as { byDir?: unknown } | null | undefined)?.byDir;
  if (!by || typeof by !== "object") return null;
  const map = by as Record<string, { id?: unknown; dir?: unknown; window?: unknown; holder?: { pid?: unknown } } | undefined>;
  for (const d of new Set([path.resolve(dir), real(path.resolve(dir))])) {
    // A further window in this folder has its own session.
    const own = Object.entries(map).find(([k, e]) => e?.window === true && k.startsWith(`${d}#opencode#`) && pids.includes(e.holder?.pid as number))?.[1]?.id;
    if (typeof own === "string" && own) return own;
    for (const k of [`${d}#opencode`, d]) {
      const e = Object.hasOwn(map, k) ? map[k] : undefined;
      // The conversation that had this folder last is not the one of this window: nobody reaches this one.
      if (e?.holder && k !== d && !pids.includes(e.holder.pid as number)) return null;
      const id = e?.id;
      if (typeof id === "string" && id) return id;
    }
  }
  return null;
}

/** The processes of this OpenCode window: this one, and those between it and peerlink's helpers (its private server). */
export function windowPids(home: string, pid = process.pid): number[] {
  const out = [pid, agentPpid()];
  try {
    for (const f of readdirSync(path.join(home, "run")).filter((x) => /^h-\d+\.json$/.test(x))) {
      const up = (JSON.parse(readFileSync(path.join(home, "run", f), "utf8")) as { ancestors?: unknown }).ancestors;
      if (Array.isArray(up) && up.includes(pid)) out.push(...up.slice(0, up.indexOf(pid)));
    }
  } catch {
    /* no helper, or its file is being written: the next tick */
  }
  return out;
}

/** A JSON file, read again only when its size or time changed. null when it is missing, unreadable or huge. */
function jsonReader(file: string): () => unknown {
  let sig = "";
  let value: unknown = null;
  return () => {
    try {
      const s = statSync(file);
      const k = `${s.size}:${s.mtimeMs}`;
      if (k === sig) return value;
      const v = s.size > MAX_BYTES ? null : (JSON.parse(readFileSync(file, "utf8")) as unknown);
      sig = k;
      value = v;
    } catch (e) {
      // Missing: nothing to show. Half written or unreadable: keep the last good copy and try again.
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
        sig = "";
        value = null;
      }
    }
    return value;
  };
}

// ------------------------------------------------------------------ the OpenCode part

/** The small part of OpenCode's TUI plugin context that this file uses (@opencode/plugin 2.5.1 tui/context). */
export interface TuiContext {
  readonly options?: Readonly<Record<string, unknown>>;
  readonly location?: { readonly directory?: string } | undefined;
  readonly themeMode?: "dark" | "light";
  readonly theme?: { readonly text?: { readonly base?: unknown; readonly muted?: unknown } };
  readonly data?: {
    readonly session?: { get?(sessionID: string): unknown };
    readonly location?: { default?(): { readonly directory?: string } | undefined };
  };
  readonly ui: {
    slot(claim: { readonly append: "sidebar.content"; readonly render: (input: { readonly sessionID: string }) => unknown }): () => void;
    readonly toast: { show(options: { title?: string; message: string; variant?: "info" | "success" | "warning" | "error"; duration?: number }): void };
  };
}

/** The parts of "@opentui/solid" used here (OpenCode's own copy; Solid's universal renderer). */
export interface SolidUi {
  createElement(tag: string): unknown;
  createTextNode(text: string): unknown;
  insertNode(parent: unknown, node: unknown, anchor?: unknown): void;
  insert(parent: unknown, accessor: unknown, marker?: unknown): unknown;
  setProp(node: unknown, name: string, value: unknown, prev?: unknown): unknown;
  effect(fn: () => void): void;
}

/** The parts of "solid-js" used here (OpenCode's own copy, Solid 1.x). */
export interface SolidJs {
  createSignal<T>(value: T, options?: { equals?: false | ((a: T, b: T) => boolean) }): [() => T, (value: T) => void];
  createMemo<T>(fn: (prev: T) => T, value: T, options?: { equals?: false | ((a: T, b: T) => boolean) }): () => T;
}

/** The colors of the section: OpenCode's theme for the text, peerlink's status colors for the dot. */
export interface Colors {
  base(): unknown;
  muted(): unknown;
  status(s: Status): string;
}

/** One row: ● (status color) · the words (truncated when narrow) · the age (dim). */
function renderRow(ui: SolidUi, r: TaskRow, c: Colors): unknown {
  const line = ui.createElement("box");
  ui.setProp(line, "flexDirection", "row");
  ui.setProp(line, "gap", 1);
  ui.setProp(line, "minWidth", 0);
  const dot = ui.createElement("text");
  ui.insertNode(dot, ui.createTextNode("●"));
  ui.setProp(dot, "flexShrink", 0);
  const words = ui.createElement("text");
  ui.insertNode(words, ui.createTextNode([r.word, r.name, r.text].filter(Boolean).join(" · ")));
  ui.setProp(words, "wrapMode", "none");
  ui.setProp(words, "truncate", true);
  ui.setProp(words, "flexGrow", 1);
  ui.setProp(words, "flexShrink", 1);
  ui.setProp(words, "minWidth", 0);
  const age = ui.createElement("text");
  ui.insertNode(age, ui.createTextNode(`· ${r.age}`));
  ui.setProp(age, "wrapMode", "none");
  ui.setProp(age, "flexShrink", 0);
  ui.insertNode(line, dot);
  ui.insertNode(line, words);
  ui.insertNode(line, age);
  ui.effect(() => {
    ui.setProp(dot, "fg", c.status(r.status));
    const base = c.base();
    const muted = c.muted();
    if (base !== undefined) ui.setProp(words, "fg", base);
    if (muted !== undefined) ui.setProp(age, "fg", muted);
  });
  return line;
}

/** The sidebar section: nothing while there is no task, else the title and one row per task. */
export function renderSection(ui: SolidUi, solid: SolidJs, rows: () => TaskRow[], c: Colors): unknown {
  const has = solid.createMemo(() => rows().length > 0, false);
  return solid.createMemo<unknown>(() => {
    if (!has()) return null;
    const box = ui.createElement("box");
    const head = ui.createElement("text");
    const bold = ui.createElement("b");
    ui.insertNode(box, head);
    ui.insertNode(head, bold);
    ui.insertNode(bold, ui.createTextNode("peerlink tasks"));
    ui.effect(() => {
      const base = c.base();
      if (base !== undefined) ui.setProp(head, "fg", base);
    });
    ui.insert(box, () => rows().map((r) => renderRow(ui, r, c)), null);
    return box;
  }, null);
}

const sameRows = (a: TaskRow[], b: TaskRow[]): boolean => JSON.stringify(a) === JSON.stringify(b);

export async function setup(ctx: TuiContext): Promise<() => void> {
  const stops: Array<() => void> = [];
  const stop = () => {
    for (const s of stops.splice(0)) {
      try {
        s();
      } catch {
        /* already gone */
      }
    }
  };
  try {
    const [ui, solid] = (await Promise.all([import("@opentui/solid"), import("solid-js")])) as [SolidUi, SolidJs];
    const opt = ctx.options ?? {};
    const home = typeof opt.home === "string" ? opt.home : process.env.PEERLINK_HOME || path.join(os.homedir(), ".peerlink");
    const readState = jsonReader(path.join(home, "state.json"));
    const readEndpoints = jsonReader(path.join(home, "endpoints.json"));
    const reals = new Map<string, string>();
    const real = (d: string): string => {
      let r = reals.get(d);
      if (r === undefined) {
        try {
          r = realpathSync(d);
        } catch {
          r = d;
        }
        if (reals.size > 50) reals.clear();
        reals.set(d, r);
      }
      return r;
    };
    const dirOf = (sessionID: string | null): string | null => {
      try {
        const s = sessionID ? (ctx.data?.session?.get?.(sessionID) as { location?: { directory?: unknown } } | undefined) : undefined;
        const d = s?.location?.directory ?? ctx.location?.directory ?? ctx.data?.location?.default?.()?.directory;
        return typeof d === "string" && d ? d : null;
      } catch {
        return null;
      }
    };
    const colors: Colors = {
      base: () => ctx.theme?.text?.base,
      muted: () => ctx.theme?.text?.muted,
      status: (s) => STATUS_COLORS[ctx.themeMode === "light" ? "light" : "dark"][s],
    };

    const read = () => ({ state: readState(), endpoints: readEndpoints(), pids: windowPids(home), now: Date.now() });
    const [snap, setSnap] = solid.createSignal(read(), { equals: false });
    /** Sessions (endpoint ids) shown in a sidebar here, and the folder OpenCode opened: their tasks get toasts. */
    const watched = new Set<string>();
    const home0 = endpointFor(snap().endpoints, dirOf(null), real, snap().pids);
    if (home0) watched.add(home0);
    let shown = new Set<string>();
    let seeded = false;
    const tick = () => {
      try {
        const s = read();
        setSnap(s);
        if (s.state === null) return;
        // Outcomes that were there when OpenCode started are not shown; each new one once, if it is recent.
        const all = taskToasts(s.state);
        for (const t of all) {
          if (!seeded || shown.has(t.key)) continue;
          if (watched.size && t.owner && !watched.has(t.owner)) continue;
          if (s.now - t.at > 10 * 60_000) continue;
          try {
            ctx.ui.toast.show({ title: t.title, message: t.message, variant: t.variant, duration: 8000 });
          } catch {
            /* no toast */
          }
        }
        shown = new Set(all.map((t) => t.key));
        seeded = true;
      } catch {
        /* next tick */
      }
    };
    tick();
    const timer = setInterval(tick, 2000);
    timer.unref?.();
    stops.push(() => clearInterval(timer));

    stops.push(
      ctx.ui.slot({
        append: "sidebar.content",
        render: (input) => {
          try {
            const rows = solid.createMemo<TaskRow[]>(
              (prev) => {
                try {
                  const s = snap();
                  const session = endpointFor(s.endpoints, dirOf(input.sessionID), real, s.pids);
                  if (session) watched.add(session);
                  return taskRows(s.state, s.now, session);
                } catch {
                  return prev;
                }
              },
              [],
              { equals: sameRows },
            );
            return renderSection(ui, solid, rows, colors);
          } catch {
            return null;
          }
        },
      }),
    );
  } catch {
    // Not inside OpenCode's TUI, or its API changed: no sidebar section, and OpenCode keeps working.
    stop();
  }
  return stop;
}

/** OpenCode's TUI reads `id` and `setup` from the default export. */
export default { id: "peerlink", setup };
