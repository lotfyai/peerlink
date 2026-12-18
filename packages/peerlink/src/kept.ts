// The agent closed the pipe of this helper. That has two meanings: the window is closed, or peerlink was only loaded again
// (/reload-plugins, /mcp reconnect, an update). Only the first one is a goodbye, because people who write to this session then
// hear that it is closed. The agent kills the keeper some seconds after it closed the pipe (the MCP client library: 2 s, TERM,
// 2 s, KILL), but not this helper: it has the time to find out.
import { TEST_BUILD } from "./test-build.ts";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { askHelper, type Registry } from "./bridge.ts";
import { homeFile } from "./fsutil.ts";
import { note } from "./keep.ts";
import { agentPpid, keeperOwns, kept, windowPid } from "./parent.ts";

// (In tests the agent is the test runner, which never ends: no wait, if a test does not ask for one.)
const WAIT_MS = TEST_BUILD ? Number(process.env.PEERLINK_KEPT_WAIT_MS ?? 1) : 30_000;
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export interface KeptSession {
  /** The agent's SessionEnd hook came. */
  windowEnded(): boolean;
  /** The name and the conversation that this helper serves. */
  session: string;
  /** What the next helper of this window must know (the keeper's file holds it). */
  noteForNext(): unknown;
  /** The agent's own process, when a hook named it (a launcher such as npx can stand between it and the keeper). */
  agentProcess(): number | null;
  /** A newer helper of this window asked for the note. */
  handedOver(): boolean;
}

/** Another helper, started after `since`, that serves the same session of the same agent. */
async function tookOver(session: string, since: number, agent: number): Promise<boolean> {
  const dir = homeFile("run");
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    if (!/^h-\d+\.json$/.test(f)) continue;
    try {
      const r = JSON.parse(await readFile(path.join(dir, f), "utf8")) as Registry;
      if (r.pid !== windowPid() && r.session === session && r.started_at >= since && (r.agent_pid === agent || r.ancestors.includes(agent)) && alive(r.pid)) return true;
    } catch {
      /* being written, or gone */
    }
  }
  return false;
}

/** Which of the two it was: `goodbye` (say it, then end) or `handover` (end without a word). */
export async function whyClosed(app: () => KeptSession | null, waitMs = WAIT_MS): Promise<{ what: "goodbye" | "handover"; why: string }> {
  const since = Date.now() - 1000;
  const handover = { what: "handover", why: "another helper of this window took over" } as const;
  for (const end = Date.now() + waitMs; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
    const a = app();
    const agent = a?.agentProcess() ?? agentPpid();
    if (a?.windowEnded()) return { what: "goodbye", why: "the agent said that the session ended" };
    // The new helper of this window asked for what this one knows (noteOfOlder), before the other helpers could see it.
    if (a?.handedOver()) return handover;
    if (!alive(agent)) return { what: "goodbye", why: "the agent's process ended" };
    if (a && (await tookOver(a.session, since, agent))) return handover;
  }
  return { what: "goodbye", why: "nobody came back" };
}

/**
 * The first helper behind a new keeper: is an older helper of the same window still there (the agent loaded peerlink again)?
 * Then it gives what it knows. null: there is none.
 */
export async function noteOfOlder(session: string, agent: number): Promise<unknown> {
  const dir = homeFile("run");
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    if (!/^h-\d+\.json$/.test(f)) continue;
    try {
      const r = JSON.parse(await readFile(path.join(dir, f), "utf8")) as Registry;
      // (Its keeper can be gone already: the agent ends it some seconds after it closed the pipe. The helper lives on.)
      if (r.pid === windowPid() || r.session !== session || !(r.agent_pid === agent || r.ancestors.includes(agent)) || !alive(r.helper ?? r.pid)) continue;
      const got = await askHelper(r.sock, { event: "HandOver" }, 1500);
      if (got?.ok === true) return got.note ?? null;
    } catch {
      /* being written, or gone */
    }
  }
  return null;
}

export function behindKeeper(app: () => KeptSession | null, shutdown: (why: string) => Promise<void>): { closed: () => void } {
  setInterval(() => note(app()?.noteForNext() ?? null), 200).unref();
  let deciding = false;
  const closed = (): void => {
    if (deciding) return;
    deciding = true;
    void whyClosed(app).then(({ what, why }) => {
      if (what === "goodbye") return shutdown(why);
      process.stderr.write(`[peerlink] ${why}\n`);
      process.exit(0);
    });
  };
  // The keeper is gone and the pipe is still open (somebody killed it): nothing would start this helper again, and no hook
  // finds it under the window's number. So peerlink is off in this window, and says so.
  if (kept())
    setInterval(() => {
      if (!deciding && (!alive(windowPid()) || !keeperOwns())) void shutdown("the keeper of this window is gone");
    }, 2000).unref();
  return { closed };
}
