// Codex: the rows of a question that the person's own typed line got ("$peerlink share sara") open as a list that Codex
// draws itself: an MCP form (elicitation/create) with one field to choose from. The arrow keys move, Enter takes the row.
//
// Why it is the person's act (Codex 0.178, codex-rs/codex-mcp/src/elicitation.rs and tui/.../mcp_server_elicitation.rs):
// only a window of Codex answers a form (its TUI, or an app-server client such as an editor). The model has no tool for
// it. Codex accepts a form by itself only when it has no field, and its automatic review only takes forms with no field;
// this one always has one. With approval "never" Codex declines every form at once, and `codex exec` cancels it: then
// nothing changes, and the typed number works as before.
//
// What the person sees: the question, and the rows in their order with their numbers. The row that changes nothing is
// marked from the start (the list's own "not now" row, else a last row "Not now"), so Enter by habit changes nothing.
// Esc (cancel) and F6 (decline) change nothing either. Where the form opens, the text answer is the question alone (the
// form holds the rows); where Codex declines it by itself, the text keeps its numbered rows, as before.
// The chosen row runs as its own words, exactly as if the person typed "$peerlink share sara always allow" (every
// check of a typed line: the fence, the person's words for a strong row), and only while that list is still the newest
// open question of this session (its id). A new list in its answer opens as the next form. A row that needs a text
// ("message sara/web:") runs nothing from the form: its line there says what to type.
import type { ElicitRequestFormParams, ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { processInfo } from "../../../plugin/hooks/lib.mjs";
import { codexHome } from "./install.ts";
import { agentPpid } from "./parent.ts";
import type { SessionApp } from "./session-app.ts";
import { loadState, type PickList } from "./store.ts";

/** A list is good for 10 minutes (pick.ts). */
const OPEN_MS = 10 * 60_000;
/** A form that comes back sooner was answered by Codex itself (approval "never", codex exec), not by a person. */
const BY_ITSELF_MS = 250;
/** The words of a list's own row that changes nothing. */
// ("not now", and a list's own forms of it: "not now share", "not now inbox", "not now save <file>".)
const NOTHING = /^not (?:now|yet)\b/i;
/** The value of the row that changes nothing. */
const NOT_NOW = "0";

/** What the form needs of the MCP server (server.ts: mcp.server). */
export interface FormHost {
  /** Does the client draw forms (initialize: capabilities.elicitation.form)? */
  canForm(): boolean;
  elicit(params: ElicitRequestFormParams, signal: AbortSignal): Promise<ElicitResult>;
}

type Run = SessionApp["runFromHook"];/** A question with yes or no (yesno.ts): its rows are words, and its own first row runs nothing. */
type YesNo = PickList & { words?: true; first?: { label: string; prompt?: string } };

/** One line of text that another person can have written (a name of a session): no sign of a terminal. */
const clean = (t: unknown): string =>
  String(t ?? "")
    .replace(/\u001b(?:\[[0-9;:?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|.)?/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .trim();

/** The open list of the person's own line in this session, made at `since` or later; null: none. */
export async function personList(session: string | null, since = 0): Promise<(PickList & { id: string; labels: string[] }) | null> {
  if (!session) return null;
  const p = (await loadState()).picks?.[session];
  if (!p || p.agent || typeof p.id !== "string" || typeof p.at !== "number" || p.at < since || Date.now() - p.at > OPEN_MS) return null;
  if (!Array.isArray(p.then) || !p.then.length || !Array.isArray(p.labels) || p.labels.length !== p.then.length) return null;
  return p as PickList & { id: string; labels: string[] };
}

/** The form of a list: one field, its rows in the order and with the numbers of the text, and the row that changes nothing. */
export function listForm(list: PickList & { labels: string[] }, root = "peerlink"): ElicitRequestFormParams {
  const { words, first } = list as YesNo;
  const rows = list.then.map((_, i) => {
    const title = clean(list.labels[i]).slice(0, 200) || String(i + 1);
    // (A row that needs a text: the form has no place for it, so the row says what to type.)
    return { const: String(i + 1), title: needsText(list, i) ? `${title} (type it: ${root} ${i + 1}: <text>)` : title };
  });
  // The row that changes nothing is the marked one, so Enter by habit changes nothing. A list that has one of its own
  // keeps it in its place ("Not now: share nothing.", the words "not now"). A question with yes or no has its own first
  // row that runs nothing ("Not yet: keep it waiting"); its text has no numbers, so that row stays first. (A first row
  // that would send a prompt to the agent cannot do that here: it says so.) Any other list gets "Not now" as its first row.
  const own = list.then.findIndex((t) => NOTHING.test(t));
  const safe = { const: NOT_NOW, title: first ? (first.prompt ? "No: this is not for peerlink. To give it to Codex, type it again." : clean(first.label).slice(0, 200)) : "Not now: change nothing" };
  // (The row that changes nothing is always the first one: the owner's order, access.ts safeFirst.)
  const oneOf = first || words ? [safe, ...rows] : own >= 0 ? [rows[own]!, ...rows.filter((_, i) => i !== own)] : [safe, ...rows];
  return {
    mode: "form",
    message: clean(list.question).slice(0, 300) || "Choose one:",
    requestedSchema: {
      type: "object",
      properties: { row: { type: "string", title: "Your answer", oneOf, default: !first && !words && own >= 0 ? String(own + 1) : NOT_NOW } },
      required: ["row"],
    },
  };
}

/** A row whose line needs a text that the list does not keep ("message sara/web:"). */
export const needsText = (list: PickList, i: number): boolean => !(list as YesNo).words && (list.then[i] ?? "").endsWith(":") && !list.text;

/** The row that a form answer chose: its index in the list, or null (not now, declined, cancelled, not a row). */
export function chosenRow(r: ElicitResult | null, list: PickList): number | null {
  if (r?.action !== "accept") return null;
  const v = (r.content as { row?: unknown } | undefined)?.row;
  if (typeof v !== "string" || !/^\d{1,2}$/.test(v) || v === NOT_NOW) return null;
  const i = Number(v) - 1;
  return i >= 0 && i < list.then.length ? i : null;
}

/** The text of a question whose form opens: the question alone (the form holds the rows). */
export function shortSay(list: PickList, say: string): string {
  return clean(list.question) || clean(say.split("\n")[0]) || "Choose one:";
}

/**
 * Does this Codex decline every form by itself (approval "never": --yolo, -a never, or the config)? Read from the Codex
 * process and its config.toml; a mistake is corrected by the next answer (codexForms).
 */
export function codexNeverAsks(args: string | null = null, config: string | null = null): boolean {
  let a = args;
  let c = config;
  if (a === null) {
    try {
      a = processInfo(agentPpid()).args;
    } catch {
      a = "";
    }
  }
  if (c === null) {
    try {
      c = readFileSync(path.join(codexHome(), "config.toml"), "utf8");
    } catch {
      c = "";
    }
  }
  if (/(?:^|\s)(?:--dangerously-bypass-approvals-and-sandbox|--yolo)(?:\s|$)|(?:^|\s)(?:-a|--ask-for-approval)(?:\s+|=)["']?never\b/.test(a ?? "")) return true;
  // (Only the top of the file, before the first table: that is the setting of every session.)
  const top = (c ?? "").split(/^\s*\[/m)[0] ?? "";
  const policy = /^\s*approval_policy\s*=\s*(.+)$/m.exec(top)?.[1] ?? "";
  return /^["']never["']/.test(policy.trim()) || (/granular/.test(policy) && !/mcp_elicitations\s*=\s*true/.test(policy));
}

/**
 * Codex's forms for this session's questions. Wraps the session's runFromHook (the hook's way in for a typed line): a
 * line that ends with a list of the person opens its form. Returns a function that stops it.
 */
export function codexForms(app: SessionApp, host: FormHost, neverAsks: () => boolean = () => codexNeverAsks()): () => void {
  const run: Run = app.runFromHook.bind(app);
  /** The form that is open now: a newer question, or a line that the person typed, closes it. */
  let open: AbortController | null = null;
  /** The last form came back sooner than any person answers: Codex declined or cancelled it by itself. */
  let byCodex = false;
  const close = () => {
    open?.abort();
    open = null;
  };

  const ask = async (params: ElicitRequestFormParams, until: number): Promise<ElicitResult | null> => {
    close();
    const ac = new AbortController();
    open = ac;
    const timer = setTimeout(() => ac.abort(), Math.max(1000, until - Date.now()));
    const t = Date.now();
    try {
      const r = await host.elicit(params, ac.signal);
      if (ac.signal.aborted) return null;
      byCodex = r.action !== "accept" && Date.now() - t < BY_ITSELF_MS;
      return r;
    } catch {
      byCodex = Date.now() - t < BY_ITSELF_MS;
      return null;
    } finally {
      clearTimeout(timer);
      if (open === ac) open = null;
    }
  };

  /** The person's own line, as if typed. A new list of its answer opens as the next form. */
  const runLine = async (words: string): Promise<void> => {
    const t0 = Date.now();
    await run(words, { prefixed: true }).catch(() => null);
    const next = await personList(app.session, t0);
    if (next) await offer(next);
  };

  /** Open the form of a list; its row runs while that list is still the newest open question here. */
  const offer = async (list: PickList & { id: string; labels: string[] }, first: (shown: boolean) => void = () => {}): Promise<void> => {
    // (Only the newest question: a line typed meanwhile made another one, or ended it.)
    if (!host.canForm() || (await personList(app.session))?.id !== list.id) return first(false);
    const r = await ask(listForm(list, app.rootHere()), list.at + OPEN_MS);
    first(!byCodex);
    const i = chosenRow(r, list);
    // (A row that needs a text runs nothing here: its line in the form says what to type.)
    if (i === null || needsText(list, i)) return;
    // The question must still be open: a newer list (also one of the agent), or the end of its 10 minutes, ends it.
    const now = await personList(app.session);
    if (!now || now.id !== list.id) return;
    const row = list.then[i]!;
    await runLine(!(list as YesNo).words && row.endsWith(":") && list.text ? `${row} ${list.text}` : row);
  };

  app.runFromHook = async (raw, opts = {}) => {
    // The person typed a line: the form of the question before it ends.
    close();
    const t0 = Date.now();
    const r = await run(raw, opts);
    if (!r.handled || !r.say) return r;
    const list = await personList(app.session, t0).catch(() => null);
    // (No form here: the whole text with the numbers, as before.)
    if (!list || !host.canForm() || neverAsks()) return r;
    // The form goes out before this answer, so that the answer can be true: Codex declines or cancels a form by itself at
    // once (approval "never", a window that draws none), and then the text keeps its rows. A form that is still open
    // after that moment is on the screen: the text is the question alone, and the form holds the rows.
    let settle: (shown: boolean) => void = () => {};
    const shown = new Promise<boolean>((resolve) => (settle = resolve));
    const timer = setTimeout(() => settle(true), BY_ITSELF_MS + 50);
    void offer(list, (s) => settle(s)).catch(() => settle(false));
    const open = await shown;
    clearTimeout(timer);
    return open ? { ...r, say: shortSay(list, r.say) } : r;
  };
  return () => {
    close();
    app.runFromHook = run;
  };
}
