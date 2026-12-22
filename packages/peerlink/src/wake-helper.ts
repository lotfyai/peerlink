// A closed session opens by itself (WAKE): the side of a window's helper, of the run's helper, and of the terminal.
// (The service: service-core.ts. The files: wake-store.ts. Starting an agent: wake.ts, and only the service does it.)
//
// The life of a strong row with WAKE:
//   1. The owner chooses "Always allow" or "It's me" in a window. The helper of that window holds the grant
//      (access.ts: Grant.by is that helper's process). peerlink makes the session's second address and tells it to that
//      sender only, end to end. The first strong row on this computer installs the background service, with one line.
//   2. The window closes in the normal way. Its helper writes the hand-over record: the grants that it holds itself, the
//      conversation, the folder. A helper that is killed writes nothing: its rows end, as before.
//   3. The service holds the session. It never makes a grant; it only keeps the record.
//   4. A helper of the SAME conversation takes the grants back: the helper of a run that the service started, or the
//      helper of a window that opens that conversation again. It gets them from the service, which checks the
//      conversation, and writes them with its own process (the same `since` and `key`).
//   5. It ends by: unshare, block, remove, "ask first" (the record loses the grant, and the session gets a new second
//      address, so a former strong sender cannot open it any more), a new conversation in that folder, or
//      `peerlink service stop`.
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { Envelope } from "@peerlink/protocol";
import { isGrantRow, type GrantRow } from "./access.ts";
import { allEndpoints, updateEndpoint, type Endpoint } from "./endpoints.ts";
import { testNumber, pidAlive } from "./fsutil.ts";
import { loadState, updateState, type OutgoingRecord } from "./store.ts";
import * as parent from "./parent.ts";
import { windowPid } from "./parent.ts";
import { startedAt } from "./window.ts";
import { claudeBin, codexBin, opencodeBin, packageRoot, readRecord, whichBin } from "./install.ts";
import { answer, done, failed, step, type Row } from "./say.ts";
import { installService, readServiceFile, removeService, serviceHost, serviceProgram, serviceState, waitService, type ServiceHost } from "./service-install.ts";
import { CAN_WAKE, CODEX_UNTRUSTED, WAKE_PROMPT, canWake } from "./wake.ts";
import { RUN_ENV, askService, clock, isHeld, loadWake, newWakeId, runDir, runIn, runLineText, runLines, runsNow, serviceInfo, takeEnded, updateWake, type HeldGrant, type RunMark, type WakeAgent, type WakeRecord } from "./wake-store.ts";

/** The commands of this part, in one place (their final form comes from the command names of the release). */
export const CMD = {
  service: "peerlink service",
  stop: "peerlink service stop",
  start: "peerlink service start",
  stopWork: "peerlink stop work",
} as const;

type Rows = Record<string, { row?: unknown; since?: unknown; key?: unknown; by?: unknown }>;
const rowsOf = (e: Endpoint | null | undefined): Rows => ((e as (Endpoint & { rows?: Rows }) | null | undefined)?.rows ?? {}) as Rows;
const isStrong = (r: Rows[string] | undefined): r is { row: GrantRow; since: number; key: string; by?: number } =>
  Boolean(r && isGrantRow(r.row) && typeof r.since === "number" && typeof r.key === "string");

/**
 * The grants that this helper process holds in this session now: of people, and of chat apps ("mcp:<app id>", while the
 * session is shared with that app: nd-chat `chats`). Not an own session.
 */
export function ownGrants(e: Endpoint | null | undefined, helper = process.pid): Record<string, HeldGrant> {
  const out: Record<string, HeldGrant> = {};
  if (!e) return out;
  const chats = ((e as { chats?: unknown }).chats ?? []) as unknown[];
  const sharedWith = (code: string): boolean => (code.startsWith("mcp:") ? chats.includes(code.slice(4)) : e.shares.includes(code));
  for (const [code, r] of Object.entries(rowsOf(e))) {
    if (code.startsWith("local:") || !sharedWith(code) || !isStrong(r) || r.by !== helper) continue;
    out[code] = { row: r.row, since: r.since, key: r.key };
  }
  return out;
}

/** A session with its agent (endpointById does not give the agent: it is in the file's key). */
export const sessionById = async (id: string): Promise<Endpoint | null> => (await allEndpoints()).find((e) => e.id === id) ?? null;

/** The agent of a session, as wake.ts names it. */
export const wakeAgentOf = (agent: string | null | undefined): WakeAgent | null =>
  agent === "claude-code" || agent === "claude" || agent === null || agent === undefined ? "claude-code" : agent === "codex" || agent === "opencode" || agent === "antigravity" ? agent : null;

// ------------------------------------------------------------------ the background service: there only when needed

/** Does any session of this computer need the service now? A record with a grant: held, or with a living helper. */
async function needed(): Promise<{ needed: boolean; off: boolean }> {
  const f = await loadWake();
  if (f.off) return { needed: false, off: true };
  const live = (r: WakeRecord): boolean => Object.keys(r.grants ?? {}).length > 0 && canWake(r.agent) && ((isHeld as (x: WakeRecord) => boolean)(r) || (typeof r.holder === "number" && pidAlive(r.holder)));
  return { needed: Object.values(f.sessions).some(live), off: false };
}

/** The one line that says that peerlink put a background program on this computer, and how to stop it. */
export const INSTALLED_LINE = (name: string | null): string =>
  `peerlink now works in the background for ${name ?? "them"} while the window is closed. To turn it off: ${CMD.stop}`;

let syncing: Promise<string | null> | null = null;
/**
 * Put the service on this computer when the first strong row is there, and take it off when none is left. Returns the
 * one line for the person when it was installed in this call, or a sentence that says why it could not be installed.
 */
export function syncService(forName: string | null = null, host: ServiceHost = serviceHost()): Promise<string | null> {
  syncing = (syncing ?? Promise.resolve(null))
    .catch(() => null)
    .then(async () => {
      const n = await needed();
      const st = await serviceState(host);
      if (n.needed) {
        if (st.installed && st.pid) return null;
        const r = await installService(host);
        if (!r.ok) return `${r.why} "Read only", "Always allow" and "It's me" work only while the window is open.`;
        await waitService(6000, host);
        return r.fresh ? INSTALLED_LINE(forName) : null;
      }
      if (st.installed || st.pid) await removeService(host);
      return null;
    });
  return syncing;
}

/**
 * Setup put a version in place (`app`: its folder). The service's file names the folder of the version before, and setup
 * deletes that folder: with the old file the system starts a program that is gone, every 30 seconds, for ever (698 times on
 * the owner's Mac, 2026-12-22). So the old service ends here, and the one of this version starts when a session needs it.
 */
export async function refreshService(app: string, host: ServiceHost = serviceHost()): Promise<void> {
  if (readServiceFile(host) === null) return;
  await removeService(host);
  if ((await needed()).needed) await installService(host, serviceProgram(app));
}

// ------------------------------------------------------------------ the second address of a session

/**
 * The second address of this session, made when the first strong row is given in it. Only senders with a strong row get it
 * (app.ts tells them, end to end). null: this agent cannot be woken, or the background work is off.
 */
export async function wakeAddress(e: Endpoint, conv: string | null): Promise<string | null> {
  const agent = wakeAgentOf(e.agent);
  if (!agent || !canWake(agent)) return null;
  let address: string | null = null;
  await updateWake((f) => {
    if (f.off) return;
    const r = (f.sessions[e.id] ??= { endpoint: e.id, name: e.name, conv: conv ?? "", dir: e.dir, agent, wake: newWakeId(), grants: {} });
    r.name = e.name;
    if (conv) r.conv = conv;
    address = r.wake;
  });
  return address;
}

/**
 * A strong row was taken away from somebody in this session: the session gets a new second address, so the old one opens
 * nothing. Returns the new address for the senders that still have a strong row, or null when the session has no record.
 */
export async function newWakeAddress(endpoint: string, lost: string[] = []): Promise<string | null> {
  let address: string | null = null;
  await updateWake((f) => {
    const r = f.sessions[endpoint];
    if (!r) return;
    for (const code of lost) delete r.grants[code];
    r.wake = address = newWakeId();
    if (!Object.keys(r.grants).length) {
      delete r.held;
      delete r.holder;
    }
  });
  void askService({ event: "Sync", endpoint }, 1500);
  return address;
}

/**
 * What a share notice to this person carries beside the session: the second address, when this person has a strong row
 * there now (held by a living helper, or handed over by one that closed). Everybody else gets a notice with no address,
 * which takes an older one away.
 */
export async function wakeFor(endpoint: string, code: string): Promise<{ wake?: string; row?: GrantRow }> {
  const e = await sessionById(endpoint);
  if (!e || !e.shares.includes(code)) return {};
  const rec = (await loadWake()).sessions[endpoint];
  // (Held by the background service: the row lives there, also while a helper of this session starts.)
  if (rec && isHeld(rec) && Object.hasOwn(rec.grants, code)) return { wake: rec.wake, row: rec.grants[code]!.row };
  const r = rowsOf(e)[code];
  if (!isStrong(r) || typeof r.by !== "number" || !pidAlive(r.by)) return {};
  // (The helper that gave the row is the one that tells its sender: its grants go into the record now.)
  if (r.by === process.pid) {
    await noteGrants(endpoint, e.agent);
    installedLine = (await syncService(null).catch(() => null)) ?? installedLine;
  }
  const address = await wakeAddress(e, e.convs?.[0] ?? null);
  return address ? { wake: address } : {};
}

let installedLine: string | null = null;
/** The line "peerlink now works in the background ...", when this helper installed it since the last call. */
export function takeInstalledLine(name: string | null): string | null {
  const l = installedLine;
  installedLine = null;
  return l ? l.replace(" for them ", ` for ${name ?? "them"} `) : null;
}

/** The people that still have a strong row in this session (they must learn its new second address). */
export async function strongIn(endpoint: string): Promise<string[]> {
  const e = await sessionById(endpoint);
  const rec = (await loadWake()).sessions[endpoint];
  const held = rec && isHeld(rec) ? Object.keys(rec.grants) : [];
  const live = Object.entries(rowsOf(e))
    .filter(([code, r]) => !code.startsWith("local:") && e!.shares.includes(code) && isStrong(r) && typeof r.by === "number" && pidAlive(r.by))
    .map(([code]) => code);
  return [...new Set([...held, ...live])];
}

/** Does this session have a second address at all? (Only then a lost row changes something here.) */
export const hasWake = async (endpoint: string): Promise<boolean> => Boolean((await loadWake()).sessions[endpoint]);

/** This session is over for the service: a new conversation in its folder, or the session was removed. */
export async function forgetWake(endpoint: string): Promise<void> {
  let had = false;
  await updateWake((f) => {
    had = Boolean(f.sessions[endpoint]);
    delete f.sessions[endpoint];
  });
  if (had) void askService({ event: "Sync", endpoint }, 1500);
}

/** A person lost every session here (block, remove): no record keeps a grant of them, and each such session moves. */
export async function forgetPerson(code: string): Promise<string[]> {
  const moved: string[] = [];
  await updateWake((f) => {
    for (const r of Object.values(f.sessions)) {
      if (!Object.hasOwn(r.grants, code)) continue;
      delete r.grants[code];
      r.wake = newWakeId();
      if (!Object.keys(r.grants).length) {
        delete r.held;
        delete r.holder;
      }
      moved.push(r.endpoint);
    }
  });
  if (moved.length) void askService({ event: "Sync" }, 1500);
  return moved;
}

// ------------------------------------------------------------------ hand-over and take-back

/** What a run needs to start the same agent again: its program and peerlink's own launcher (paths, never a key). */
async function runFacts(agent: WakeAgent): Promise<{ bin?: string; app?: string; env: Record<string, string> }> {
  const env: Record<string, string> = {};
  for (const k of RUN_ENV) if (process.env[k]) env[k] = process.env[k]!;
  const rec = await readRecord().catch(() => null);
  if (rec?.launcher) env.PEERLINK_LAUNCHER = rec.launcher;
  let bin: string | undefined;
  try {
    const name = agent === "claude-code" ? claudeBin() : agent === "codex" ? codexBin() : agent === "opencode" ? opencodeBin() : null;
    bin = name ? whichBin(name) : undefined;
  } catch {
    /* not found now: the run looks for it by its name */
  }
  let app = rec?.app;
  try {
    app ??= packageRoot();
  } catch {
    /* the source tree of a test */
  }
  return { ...(bin ? { bin } : {}), ...(app ? { app } : {}), env };
}

/** This window's keeper: its process, its start time, and its mark (parent.ts keepId, when this peerlink has it). */
function keeperNow(): { keeper: number; keeper_started?: string; keeper_id?: string } {
  const k = windowPid();
  const started = startedAt(k);
  const id = (parent as { keepId?: () => string | null }).keepId?.() ?? null;
  return { keeper: k, ...(started ? { keeper_started: started } : {}), ...(id ? { keeper_id: id } : {}) };
}

/** The agent's own process, as this window's registration has it (bridge.ts setAgentPid, from the SessionStart hook). */
function ownAgentPid(): number | null {
  try {
    const r = JSON.parse(readFileSync(`${runDir()}/h-${windowPid()}.json`, "utf8")) as { agent_pid?: unknown };
    return Number.isInteger(r.agent_pid) && (r.agent_pid as number) > 1 ? (r.agent_pid as number) : null;
  } catch {
    return null;
  }
}

/**
 * The strong rows of people that THIS helper holds in this session, written into the session's record (it is the only
 * writer of grants there). Called whenever they can have changed, so that the record is true while the window is open.
 * `agent`: the helper's own agent, when the session's entry does not say it. Returns the codes.
 */
export async function noteGrants(endpoint: string, agentHint?: string | null, helper = process.pid): Promise<string[]> {
  const e = await sessionById(endpoint);
  const agent = wakeAgentOf(e?.agent ?? agentHint);
  if (!e || !agent) return [];
  const grants = canWake(agent) && e.convs?.[0] ? ownGrants(e, helper) : {};
  const facts = Object.keys(grants).length ? await runFacts(agent) : null;
  await updateWake((f) => {
    const r = f.sessions[e.id];
    if (f.off || !facts) {
      // No strong row of this helper (any more): a record that it wrote has none either.
      if (r && (r.holder === helper || r.holder === undefined) && !r.held) {
        r.grants = {};
        delete r.holder;
      }
      return;
    }
    const rr = (f.sessions[e.id] ??= { endpoint: e.id, name: e.name, conv: e.convs![0]!, dir: e.dir, agent, wake: newWakeId(), grants: {} });
    Object.assign(rr, { name: e.name, conv: e.convs![0]!, dir: e.dir, agent, grants, holder: helper, ...facts });
    // (The window: its keeper, and the agent's own process. Only for this helper's own record.)
    if (helper === process.pid) {
      // (A helper that its keeper started again gets no SessionStart: the agent of the same window is still the one before.)
      const now = keeperNow();
      const sameWindow = rr.keeper === now.keeper && rr.keeper_started === now.keeper_started && rr.keeper_id === now.keeper_id;
      rr.keeper = now.keeper;
      if (now.keeper_started) rr.keeper_started = now.keeper_started;
      else delete rr.keeper_started;
      if (now.keeper_id) rr.keeper_id = now.keeper_id;
      else delete rr.keeper_id;
      const a = ownAgentPid();
      if (a) rr.agent_pid = a;
      else if (!sameWindow) delete rr.agent_pid;
    }
    delete rr.held;
  });
  return Object.keys(grants);
}

/**
 * This helper closes its window in the normal way and has the time to say so itself (Codex keeps the helper; a terminal that
 * closes): the record is the service's from now on. Returns the codes that were handed over.
 */
export async function handOver(endpoint: string, agentHint?: string | null, helper = process.pid): Promise<Set<string>> {
  const codes = await noteGrants(endpoint, agentHint, helper);
  if (!codes.length) return new Set();
  const kept = new Set<string>();
  await updateWake((f) => {
    const r = f.sessions[endpoint];
    if (!r || f.off || r.holder !== helper) return;
    r.held = Date.now();
    delete r.holder;
    for (const c of Object.keys(r.grants)) kept.add(c);
  });
  if (!kept.size) return kept;
  // The service must run to hold it. It reads the file by itself; the call only makes it faster.
  if (!serviceInfo()) await syncService().catch(() => null);
  // With no service on this computer (it could not be installed) the rows end at the close (W-05): nothing is held.
  const st = await serviceState().catch(() => null);
  if (!serviceInfo() && !st?.installed) {
    await updateWake((f) => {
      const r = f.sessions[endpoint];
      if (r && r.held) {
        delete r.held;
        r.grants = {};
      }
    });
    return new Set();
  }
  await askService({ event: "Sync", endpoint }, 2000);
  return kept;
}

/** Write grants that the service gave back into the session, as this helper's own (the same `since` and `key`). */
export async function adopt(endpoint: string, grants: unknown, helper = process.pid): Promise<string[]> {
  const got: string[] = [];
  if (!grants || typeof grants !== "object") return got;
  await updateEndpoint(endpoint, (e) => {
    const rows: Rows = { ...rowsOf(e) };
    const chats = ((e as { chats?: unknown }).chats ?? []) as unknown[];
    for (const [code, g] of Object.entries(grants as Record<string, HeldGrant>)) {
      if (!(code.startsWith("mcp:") ? chats.includes(code.slice(4)) : e.shares.includes(code)) || !isStrong(g)) continue;
      rows[code] = { row: g.row, since: g.since, key: g.key, by: helper };
      got.push(code);
    }
    if (got.length) (e as { rows?: unknown }).rows = rows;
  });
  return got;
}

export interface Begin {
  /** This helper serves a run that the service started. */
  run: string | null;
  /** A run works in this conversation now, and this helper is a window's: who it works for, since when. */
  busy: { for: string; since: number } | null;
  /** The codes whose strong rows this helper took back. */
  adopted: string[];
  /** This helper was started for a run that is over (its keeper started it again): it has nothing to do. */
  over?: true;
}

/**
 * Is this helper the helper of the run that works in this conversation, with no variable that says so? Codex gives
 * peerlink's server only the variables named in its settings (its hooks get them all), so PEERLINK_WAKE_RUN does not reach
 * the helper of a plain `codex exec` run. The service wrote the run's agent process into the run's mark: when that process
 * is one of this helper's parents, this helper is that run's, exactly as with the variable (it sets it, for the rest).
 * Another window of the conversation is no child of the run's agent, so it learns nothing.
 */
export async function learnRun(conv: string | null, ancestors: () => Promise<number[]>): Promise<string | null> {
  if (process.env.PEERLINK_WAKE_RUN) return process.env.PEERLINK_WAKE_RUN;
  let m = runIn(conv);
  // (The service writes the agent's process just after it started it.)
  for (let i = 0; m && !m.agent_pid && i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    m = runIn(conv);
  }
  if (!m?.agent_pid || !(await ancestors().catch(() => [] as number[])).includes(m.agent_pid)) return null;
  process.env.PEERLINK_WAKE_RUN = m.run;
  process.env.PEERLINK_WAKE_CONV = m.conv;
  return m.run;
}

/**
 * A helper starts for a session. The run's own helper (the service gave the run's id to the agent) is told so. A window
 * that opens the conversation of a held session again takes the grants back, and the service lets the session go. A
 * window that opens it while a run works takes nothing: it waits for the run's end.
 */
export async function begin(endpoint: string, conv: string | null): Promise<Begin> {
  const none: Begin = { run: null, busy: null, adopted: [] };
  // (The word of an agent's end hook that no service took yet.)
  await takeEnded().catch(() => 0);
  const f = await loadWake();
  const rec = f.sessions[endpoint];
  if (!rec) {
    // A new conversation in a folder: the conversations of that folder that the service holds are over ("a new
    // conversation in that folder ends the strong row"). Not for a run's own helper, and not before the agent said
    // which conversation this window has (it can be the held one).
    if (conv && !process.env.PEERLINK_WAKE_RUN) {
      const me = await sessionById(endpoint);
      for (const r of Object.values(f.sessions)) if (me && r.endpoint !== endpoint && r.conv !== conv && isHeld(r) && r.agent === wakeAgentOf(me.agent) && sameFolder(r.dir, me.dir)) await forgetWake(r.endpoint);
    }
    return none;
  }
  const mine = process.env.PEERLINK_WAKE_RUN;
  // (The service writes the mark as it starts the run: a moment for it.)
  for (let i = 0; mine && i < 30 && runIn(rec.conv)?.run !== mine; i++) await new Promise((r) => setTimeout(r, 100));
  const mark = runIn(rec.conv);
  if (mark && mine && mark.run === mine) {
    // The run's helper holds the record's grants from its first moment, before it connects: a message that reaches it
    // through the session's own address (a sender tries that first) is never "ask first" for a sender whose strong row
    // the service holds, also when the run's Take later finds nothing (the run was stopped, the answer was lost).
    const adopted = await adopt(endpoint, rec.grants);
    return { run: mine, busy: null, adopted };
  }
  // A helper that was started for a run that is over (its keeper started it again after the run ended) is no window: it
  // takes nothing, and the background service keeps the session.
  if (mine) return { ...none, over: true };
  if (mark && (!conv || conv === rec.conv)) return { run: null, busy: { for: mark.for, since: mark.since }, adopted: [] };
  // A keeper restart inside an open window: this helper's keeper is the keeper of the helper that held the grants, and that
  // helper is gone. The rows do not end: this helper takes them over (the same `since` and key), by the same record.
  const k = keeperNow();
  const sameKeeper = rec.keeper === k.keeper && k.keeper !== process.pid && Boolean(k.keeper_started) && rec.keeper_started === k.keeper_started && (rec.keeper_id ?? null) === (k.keeper_id ?? null);
  if (!rec.held && conv && conv === rec.conv && typeof rec.holder === "number" && rec.holder !== process.pid && !pidAlive(rec.holder) && sameKeeper && Object.keys(rec.grants ?? {}).length) {
    const adopted = await adopt(endpoint, rec.grants);
    await noteGrants(endpoint, rec.agent);
    return { run: null, busy: null, adopted };
  }
  if (!isHeld(rec) || !conv || conv !== rec.conv) {
    // A helper that held grants here is gone, and nobody said that its window ended in the normal way (it was killed with
    // its window, or another window opens the conversation now): its rows ended with it.
    if (typeof rec.holder === "number" && rec.holder !== process.pid && !pidAlive(rec.holder) && !rec.held)
      await updateWake((f) => {
        const r = f.sessions[endpoint];
        if (r && r.holder === rec.holder && !r.held) {
          r.grants = {};
          delete r.holder;
        }
      });
    return none;
  }
  // A window has the conversation again: its helper holds the rows from now on, and the service lets the session go.
  const adopted = await adopt(endpoint, rec.grants);
  await noteGrants(endpoint, rec.agent);
  void askService({ event: "Sync", endpoint }, 1500);
  return { run: null, busy: null, adopted };
}

/** The line of a window that opens a conversation in which a run works. */
export const busyLine = (b: { for: string; since: number }): string => `peerlink works in this conversation for ${b.for} right now, since ${clock(b.since)}. It ends by itself; to end it now: ${CMD.stopWork}`;

/** The same, for a prompt that the person typed in that time: it waits. */
export const waitLine = (b: { for: string; since: number }): string =>
  `peerlink works in this conversation for ${b.for} right now, since ${clock(b.since)}, so your prompt did not start.\n\n  Your text is still in the input box: press Enter when the work ended.\n  To end the work now: ${CMD.stopWork}`;

/** The run ended, and this window read the conversation before that. */
export const staleLine = (who: string): string =>
  `peerlink finished its work for ${who} in this conversation. This window opened before that, so it does not show the end of it.\n\n  To go on here: type /resume and choose this conversation again. Your text is still in the input box.`;

/**
 * The time of the hand-over in a run: the prompt hook waits 11 s for the helper's answer (plugin/hooks/signal.mjs, the
 * run's fixed line), and the helper still feeds the messages after it. One ask: at most 3 s, then the same Take again.
 */
export const TAKE_MS = 8500;
const TAKE_ASK_MS = 3000;
const CONFIRM_EXTRA_MS = 1500;

/** The run's helper: everything it needs from the service. */
export class RunSide {
  /** The session's second address: a message for it is a message for this session. Never in a text or a log. */
  address: string | null = null;
  took = false;
  private lastProgress = 0;
  constructor(
    readonly endpoint: string,
    readonly conv: string | null,
    public run: string | null,
  ) {}

  static isPrompt(said: unknown): boolean {
    return typeof said === "string" && said.trim() === WAKE_PROMPT;
  }

  /** Chat apps' messages that the service checked, and when (from the local socket only). */
  checked = new Map<string, number>();

  /** The messages that the run was started for, and the grants (taken back at once). */
  async take(timeMs = TAKE_MS): Promise<{ envelopes: Envelope[]; for: string } | null> {
    const end = Date.now() + timeMs;
    const left = (): number => end - Date.now();
    // The service gives the same messages and grants for every Take until this helper confirms them, so a busy computer's
    // late answer, or a lost one, is asked for again: nothing is lost, and nothing comes two times.
    let r: Record<string, unknown> | null = null;
    while (left() > 0) {
      const a = await askService({ event: "Take", endpoint: this.endpoint, ...(this.run ? { run: this.run } : {}), ...(this.conv ? { conv: this.conv } : {}) }, Math.max(200, Math.min(TAKE_ASK_MS, left())));
      if (a && typeof a.run === "string") {
        r = a;
        break;
      }
      // (The service answered: no run here. Asking again changes nothing.)
      if (a && a.run === null) return null;
    }
    if (!r) return null;
    const envelopes = Array.isArray(r.envelopes) ? (r.envelopes as Envelope[]).filter((e) => e && typeof e.id === "string") : [];
    // Confirmed before the messages go into the turn: then no other Take gets them. With no confirmation in time the
    // messages stay at the service, and a new run gets them.
    let ok = false;
    while (!ok && left() > -CONFIRM_EXTRA_MS) ok = (await askService({ event: "Took", endpoint: this.endpoint, run: r.run, ids: envelopes.map((e) => e.id) }, Math.max(200, Math.min(TAKE_ASK_MS, left() + CONFIRM_EXTRA_MS))))?.ok === true;
    if (!ok) return null;
    this.run = r.run as string;
    this.took = true;
    this.address = typeof r.address === "string" ? r.address : null;
    if (r.checked && typeof r.checked === "object") for (const [id, at] of Object.entries(r.checked as Record<string, unknown>)) if (typeof at === "number") this.checked.set(id, at);
    // (The same grants every time: written once, as this helper's own.)
    if (!this.adopted) {
      await adopt(this.endpoint, r.grants);
      this.adopted = true;
    }
    return { envelopes, for: typeof r.for === "string" ? r.for : "" };
  }
  private adopted = false;

  /** A message that came to this session after the run took its own: does it wait at the service for the next run? */
  async later(env: Envelope): Promise<boolean> {
    // (Every message of a strong sender that reaches the run's helper through its own connection goes back to the
    // service, also before or without a Take: a run has one turn, and that turn took what the service gave it.)
    if (env.kind !== "peer") return false;
    const r = await askService({ event: "Later", endpoint: this.endpoint, env }, 4000);
    return r?.mine === true;
  }

  /** An answer (or a state) of a chat app's message in this run: a copy goes to the service at once. */
  chatAnswer(m: { id: string; app: string; state?: string; answers?: string[] }): void {
    if (!this.run) return;
    void askService({ event: "ChatAnswer", endpoint: this.endpoint, ...m }, 2000);
  }

  /** The agent did something (a tool call, a reply): the run is not stuck. At most one call in 5 seconds. */
  progress(replied = false): void {
    if (!this.run) return;
    const now = Date.now();
    if (!replied && now - this.lastProgress < 5000) return;
    this.lastProgress = now;
    void askService({ event: "Progress", endpoint: this.endpoint, ...(replied ? { replied: true } : {}) }, 1000);
  }
}

// ------------------------------------------------------------------ the terminal and the status

const mb = (n: number | null | undefined): string => (typeof n === "number" ? `${n} MB` : "");

/** How long a message to a closed session may stay at "delivered" with no word of a run (a run says "started" or why not). */
const NOT_KNOWN_MS = testNumber("PEERLINK_WAKE_NOT_KNOWN_MS", 5 * 60_000);

/**
 * The sender's side of WAKE-006: a message that the background service of a closed session took ("delivered"), and after
 * that nothing came: no "waiting", no "started", no answer, no refusal. A run always says one of them within about two
 * minutes, so that service stopped with the message in its memory. The sender reads it on the delivered line.
 */
export async function notKnownLines(now = Date.now()): Promise<void> {
  const later = ["queued", "started", "done", "replied", "refused", "waiting_approval", "dropped"];
  const due = (o: OutgoingRecord): boolean => {
    const got = o.via_wake ? (o.timeline ?? []).find((e) => e.state === "delivered") : undefined;
    return Boolean(got && !got.note && now - got.at > NOT_KNOWN_MS && !(o.timeline ?? []).some((e) => later.includes(e.state)));
  };
  if (!((await loadState()).outgoing ?? []).some(due)) return;
  await updateState((s) => {
    for (const o of s.outgoing ?? []) if (due(o)) (o.timeline ?? []).find((e) => e.state === "delivered")!.note = `It is not known if ${o.name} read it.`;
  });
}

/** "Background work: on, 71 MB, 2 sessions" for the status, or null when there is nothing to say. */
export async function statusRows(all = false): Promise<Row[]> {
  await notKnownLines().catch(() => {});
  const f = await loadWake();
  const info = serviceInfo();
  const st = info ? await askService({ event: "State" }, 1500) : null;
  const rows: Row[] = [];
  const held = Object.values(f.sessions).filter((r) => isHeld(r));
  if (f.off) rows.push(["Background work", `off   To turn it on: ${CMD.start}`]);
  else if (info) {
    const names = ((st?.sessions as Array<{ name: string }> | undefined) ?? []).map((s) => s.name);
    rows.push(["Background work", [`on, ${mb(typeof st?.rss_mb === "number" ? st.rss_mb : null) || "memory not known"}`, names.length ? `closed sessions that can open: ${names.join(", ")}` : "no closed session to open now"].join("   ")]);
  } else if (held.length) rows.push(["Background work", `not running   To start it: ${CMD.start}`]);
  const now = runsNow();
  if (now.length) rows.push(["Works now", now.map((m: RunMark) => `for ${m.for} since ${clock(m.since)}   To end it: ${CMD.stopWork}`)]);
  const lines = await runLines();
  const since = Date.now() - (all ? 7 * 86_400_000 : 86_400_000);
  const shown = lines.filter((l) => l.at > since).slice(all ? -20 : -3);
  if (shown.length) rows.push(["Work while the window was closed", shown.map(runLineText).reverse()]);
  return rows;
}

/** `peerlink service`: what runs in the background now. */
export async function serviceReport(host: ServiceHost = serviceHost()): Promise<string> {
  const f = await loadWake();
  const s = await serviceState(host);
  const st = s.pid ? await askService({ event: "State" }, 1500) : null;
  const sessions = (st?.sessions as Array<{ name: string; online: boolean; waiting: number }> | undefined) ?? [];
  const lines = await runLines();
  if (f.off) return answer("Background work: off", { notes: ["A closed session stays closed for everybody."], next: step("turn it on", CMD.start) });
  // (On, and not started yet: the same words as "service on" says, the tour: "on", then "not installed".)
  if (!s.pid && !s.installed) return answer("Background work: on, not started yet", { notes: ["It starts by itself with the rows Read only, Always allow and It's me."] });
  if (!s.pid) return answer(failed("Background work is installed, and it does not run"), { next: step("start it", CMD.start) });
  return answer(`Background work: on, ${mb(typeof st?.rss_mb === "number" ? st.rss_mb : s.rssMb) || "memory not known"}`, {
    facts: [
      ["Closed sessions that can open", sessions.length ? sessions.map((x) => `${x.name}${x.online ? "" : " (not connected)"}`).join(", ") : "none now"],
      ...runsNow().map((m): Row => ["Works now", `for ${m.for}, since ${clock(m.since)}`]),
      ...lines.slice(-5).reverse().map((l): Row => ["Last runs", `${l.session}: ${runLineText(l)}`]),
      ["Not held (4 at most)", ((st?.over as string[] | undefined) ?? []).join(", ")],
    ],
    next: step("turn it off", CMD.stop),
  });
}

/** `peerlink service stop`: every run ends, no closed session opens, the background program leaves this computer. */
export async function serviceStop(host: ServiceHost = serviceHost()): Promise<string> {
  const runs = runsNow().length;
  await updateWake((f) => {
    f.off = true;
    // The grants of closed windows were only in these records: they end here. Each session gets a new second address.
    for (const r of Object.values(f.sessions)) {
      r.grants = {};
      delete r.held;
      delete r.holder;
      r.wake = newWakeId();
    }
  });
  await removeService(host);
  return answer(done("Background work: off"), {
    notes: [`${runs ? `${runs === 1 ? "1 run" : `${runs} runs`} ended. ` : ""}A closed session stays closed for everybody now.`],
  });
}

/** `peerlink service start`. */
export async function serviceStart(host: ServiceHost = serviceHost()): Promise<string> {
  await updateWake((f) => void delete f.off);
  const n = await needed();
  if (!n.needed)
    return answer(done("Background work: on"), { notes: ["It starts by itself with the rows Read only, Always allow and It's me."] });
  const r = await installService(host);
  if (!r.ok) return answer(failed("Background work did not start"), { notes: [r.why] });
  const up = await waitService(8000, host);
  return up ? answer(done("Background work: on"), { notes: ["A closed session can open now for Read only, Always allow and It's me."] }) : answer(failed("Background work is installed, and it did not answer"), { next: step("see it", CMD.service) });
}

/** `peerlink stop work`: end the run in this session (from a terminal: the run that works now). */
export async function stopWork(session: string | null): Promise<string> {
  const now = runsNow();
  if (!now.length) return answer("No work runs in the background now.");
  const mine = session ? now.find((m) => m.endpoint === session) : null;
  if (!mine && now.length > 1) return answer(failed(session ? "No background work runs in this session" : "More than one work runs now"), { facts: now.map((m): Row => ["Works", `for ${m.for}, since ${clock(m.since)}`]), next: step("end all of them", CMD.stop) });
  const r = await askService({ event: "StopWork", ...(mine ? { endpoint: mine.endpoint } : { all: true }) }, 4000);
  if (r?.stopped !== true) return answer(failed("The work did not stop"), { next: step("turn the background work off", CMD.stop) });
  return answer(done(`Stopped the work for ${String(r.for || "them")}`), { notes: [`${String(r.for || "They")} will read that you stopped it.`] });
}

/** `peerlink service [stop|start]` and `peerlink stop work` as typed words. null: not one of them. */
export async function wakeWords(words: string, session: string | null): Promise<string | null> {
  const w = words.trim().toLowerCase().replace(/\s+/g, " ");
  if (w === "service" || w === "service status") return serviceReport();
  if (w === "service stop" || w === "service off") return serviceStop();
  if (w === "service start" || w === "service on") return serviceStart();
  if (w === "stop work") return stopWork(session);
  return null;
}

/**
 * "The run ends first": a window of this agent is about to start in this folder. While a run with no window works there,
 * the window waits, and the person reads why and how to end the run. true: no run (any more). false: the person gave up
 * (Ctrl+C). Used by peerlink's own launcher for OpenCode, where a second program on one conversation does the run's
 * unfinished prompt again.
 */
export async function waitForRunHere(agent: string, cwd: string, o: { tickMs?: number; say?: (line: string) => void } = {}): Promise<boolean> {
  const here = (): RunMark | undefined => runsNow().find((m) => m.agent === agent && m.dir !== undefined && sameFolder(m.dir, cwd));
  let m = here();
  if (!m) return true;
  const say = o.say ?? ((l: string) => void process.stderr.write(`${l}\n`));
  say(`peerlink works in this folder for ${m.for}, since ${clock(m.since)}`);
  say("");
  say("  Your window opens when it ends. To give up: Ctrl+C");
  say(`  To end it now, in another terminal: ${CMD.stopWork}`);
  let gaveUp = false;
  const stop = (): void => void (gaveUp = true);
  process.once("SIGINT", stop);
  try {
    while (m && !gaveUp) {
      await new Promise((r) => setTimeout(r, o.tickMs ?? 500));
      m = here();
    }
  } finally {
    process.removeListener("SIGINT", stop);
  }
  if (!gaveUp) say("peerlink finished that work.");
  return !gaveUp;
}

const sameFolder = (a: string, b: string): boolean => {
  const norm = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const [x, y] = [norm(a), norm(b)];
  return process.platform === "win32" || process.platform === "darwin" ? x.toLowerCase() === y.toLowerCase() : x === y;
};

/** The agents that cannot be woken, for the documents and for a status line. */
export const NO_WAKE = Object.entries(CAN_WAKE)
  .filter(([, v]) => !v.ok)
  .map(([k, v]) => ({ agent: k, why: v.why ?? "" }));

// ------------------------------------------------------------------ the sender's side: the words for what the service said

/** The note of a timeline entry for a receipt that the service of a closed session sent. null: not one of them. */
export function wakeDropWords(why: unknown, note: unknown, name: string): string | null {
  const n = typeof note === "string" ? note.replace(/[\u0000-\u001f\u007f-\u009f`]/g, " ").trim().slice(0, 160) : "";
  switch (why) {
    case "closed":
      return `${name}'s session is closed, and it does not open for you. ${name} must be there for your messages`;
    case "not_opened":
      if (n === CODEX_UNTRUSTED) return `${name}'s computer could not open the session: Codex does not trust its folder. Nothing was done`;
      return `${name}'s computer could not open the session: ${n || "the agent did not start"}. Nothing was done`;
    case "no_progress":
      return `${name}'s session made no progress for 15 minutes and was stopped. Ask ${name} to look`;
    case "far_limit":
      return `${name}'s session worked for 6 hours and was stopped. Ask ${name} to look`;
    case "stopped":
      return `${name} stopped the work`;
    default:
      return null;
  }
}

/** A step of the run needed the person's yes. With the agent's own name of the step, or without one. */
export const needsYesWords = (name: string, note: unknown): string => {
  const n = typeof note === "string" ? note.replace(/[\u0000-\u001f\u007f-\u009f`]/g, " ").trim().slice(0, 120) : "";
  // (Nothing waits anywhere: the agent refused the step and went on or ended. Its reply, if any, says what was done.)
  return n ? `\`${n}\` needed ${name}'s yes, so it was not done` : `a step needed ${name}'s yes, so it was not done`;
};

/** The answer to a send that went to a closed session's second address. */
export const OPENING_NOTE = (name: string): string => `Its window is closed: the session is opening for you on ${name}'s computer.`;
