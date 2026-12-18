// OpenCode: a share list that the person's own prompt asked for opens in the window as OpenCode's own list (tui.js
// peerlinkLists, install.ts). Then the tool's answer holds the question alone: the list holds the rows, and the agent
// does not print them a second time. Where that list cannot open (no window of this folder, a window part of an older
// setup, a list of the agent's own call), the answer stays as it is.
import { readFileSync } from "node:fs";
import path from "node:path";
import { endpointById } from "./endpoints.ts";
import { peerlinkHome } from "./fsutil.ts";
import { opencodePluginDir } from "./install.ts";
import { windowOpen } from "./opencode-plugin.ts";
import type { SessionApp } from "./session-app.ts";
import { loadState } from "./store.ts";

/** The one line under the question while the window shows its list. */
export const IN_WINDOW_NOTE = "Choose in the list that OpenCode shows.";

/** Does the window part of this setup offer lists (tui.js with peerlinkLists)? */
function windowLists(): boolean {
  try {
    return readFileSync(path.join(opencodePluginDir(), "tui.js"), "utf8").includes("peerlinkLists(ctx, dir)");
  } catch {
    return false;
  }
}

/** The command tool's answer in OpenCode: the question alone when the window opens its rows as a list. */
export async function inWindow(app: SessionApp, r: unknown): Promise<unknown> {
  const x = r as { choose?: { question?: unknown; options?: Array<{ then?: unknown }> }; say?: unknown } | null;
  if (app.agentOfNow !== "opencode" || !app.session || !x?.choose || !Array.isArray(x.choose.options)) return r;
  const then = x.choose.options.map((o) => o.then);
  const p = (await loadState()).picks?.[app.session];
  if (!p?.own || p.then.length !== then.length || p.then.some((t, i) => t !== then[i])) return r;
  const ep = await endpointById(app.session);
  if (!ep || !windowOpen(peerlinkHome(), ep.dir) || !windowLists()) return r;
  const { choose: _rows, ...rest } = x as Record<string, unknown>;
  const question = (p.question ?? (typeof x.say === "string" ? x.say.split("\n")[0] : "")) || "Choose one:";
  return { ...rest, say: `${question}\n${IN_WINDOW_NOTE}` };
}
