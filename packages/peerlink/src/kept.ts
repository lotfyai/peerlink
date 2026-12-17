// The helper's side of the keeper (keeper.ts). The keeper says when the agent closed the pipe, and that has two meanings: the
// window is closed, or peerlink was only loaded again (/reload-plugins, /mcp reconnect, an update). Only the first one is a
// goodbye, because people who write to this session then hear that it is closed.
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { Registry } from "./bridge.ts";
import { homeFile } from "./fsutil.ts";
import { agentPpid } from "./parent.ts";

const WAIT_MS = process.env.PEERLINK_TEST_KEEPER ? Number(process.env.PEERLINK_KEPT_WAIT_MS) || 30_000 : 30_000;
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export interface Kept {
  /** The agent's SessionEnd hook came. */
  windowEnded(): boolean;
  /** The name and the conversation that this helper serves. */
  session: string;
}

/** Another helper, started after `since`, that serves the same session of the same agent. */
async function tookOver(session: string, since: number): Promise<boolean> {
  const dir = homeFile("run");
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    if (!/^h-\d+\.json$/.test(f)) continue;
    try {
      const r = JSON.parse(await readFile(path.join(dir, f), "utf8")) as Registry;
      if (r.pid !== process.pid && r.session === session && r.started_at >= since && r.ancestors.includes(agentPpid()) && alive(r.pid)) return true;
    } catch {
      /* being written, or gone */
    }
  }
  return false;
}

/** Which of the two it was: `goodbye` (say it, then end) or `handover` (end without a word). */
export async function whyClosed(app: () => Kept | null, waitMs = WAIT_MS): Promise<{ what: "goodbye" | "handover"; why: string }> {
  const since = Date.now() - 1000;
  for (const end = Date.now() + waitMs; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
    const a = app();
    if (a?.windowEnded()) return { what: "goodbye", why: "the agent said that the session ended" };
    if (!alive(agentPpid())) return { what: "goodbye", why: "the agent's process ended" };
    if (a && (await tookOver(a.session, since))) return { what: "handover", why: "another helper of this window took over" };
  }
  return { what: "goodbye", why: "nobody came back" };
}

export function behindKeeper(app: () => Kept | null, shutdown: (why: string) => Promise<void>): void {
  process.on("message", (m: { t?: string }) => {
    if (m?.t === "ping") process.send?.({ t: "pong" });
    if (m?.t === "pipe-closed")
      void whyClosed(app).then(async ({ what, why }) => {
        if (what === "goodbye") return shutdown(why);
        process.stderr.write(`[peerlink] ${why}\n`);
        await new Promise<void>((r) => process.send!({ t: "bye" }, () => r()));
        process.exit(0);
      });
  });
}
