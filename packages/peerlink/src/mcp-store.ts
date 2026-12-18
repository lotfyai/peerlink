// mcp.json: which sessions have an open MCP ("peerlink mcp", mcp.ts), and the chat apps in each. It holds the apps' keys, so
// it is private like hooks.json (and the guard blocks this whole folder in a turn with somebody else's message).
import { existsSync } from "node:fs";
import { CHAT_CODE } from "../../../plugin/hooks/approval.mjs";
import { homeFile, readJson, updateJson } from "./fsutil.ts";

interface McpApp {
  /** 32 bytes, base64. The chat app's token holds the same key; the relay has only its hash. */
  key: string;
  name: string;
  at: number;
}
export interface McpDoor {
  url: string;
  at: number;
  apps: Record<string, McpApp>;
  /** One new app may connect until then ("mcp start"); 0 after it came. This computer checks it too, not only the server. */
  until?: number;
  /**
   * The strong row that the owner chose for the chat apps of this session (access.ts), and when. None: the owner is
   * asked first for each message. It ends with the session, like every strong row.
   */
  row?: "always" | "me";
  row_since?: number;
  /** The helper process that the row was given in (access.ts Grant.by). */
  row_by?: number;
}
interface McpFile {
  v: 1;
  /** By session id. */
  doors: Record<string, McpDoor>;
}

const FILE = "mcp.json";
/** Is there a file at all? Most people never open an MCP: then nothing is asked at the server. */
export const usedMcp = (): boolean => existsSync(homeFile(FILE));
const load = async (): Promise<McpFile> => {
  const f = await readJson<McpFile>(homeFile(FILE));
  return f && typeof f.doors === "object" && f.doors ? f : { v: 1, doors: {} };
};
export const changeMcp = (fn: (f: McpFile) => void): Promise<McpFile> => updateJson<McpFile>("mcp", () => ({ v: 1, doors: {} }), fn);

export const and = (xs: string[]): string => (xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : (xs[0] ?? ""));

export const mcpDoorOf = async (session: string): Promise<McpDoor | null> => (await load()).doors[session] ?? null;

/** Every session with an open MCP, and the names of the apps in it. */
export const openMcps = async (): Promise<Array<{ session: string; apps: string[] }>> => Object.entries((await load()).doors).map(([session, d]) => ({ session, apps: names(d) }));

/** The apps of one session, each name one time. */
export const names = (d: McpDoor): string[] => [...new Set(Object.values(d.apps).map((a) => a.name))];

/** One line for status, sessions and the start of a session; null: it is off. */
export async function mcpLine(session: string): Promise<string | null> {
  const d = await mcpDoorOf(session);
  if (!d) return null;
  const who = names(d);
  return who.length ? `${and(who)} can ask this session (chat). To stop it: peerlink mcp stop` : "this session is open for a chat app, and none is connected. To close it: peerlink mcp stop";
}

/** The strong row of this session's chat apps now, or null (asked first). */
export async function chatRow(session: string, helper?: number): Promise<{ row: "always" | "me"; since: number } | null> {
  const d = await mcpDoorOf(session);
  // (`helper`: the session's helper that asks. A row that another process gave is over: access.ts Grant.by.)
  if (helper !== undefined && d?.row_by !== helper) return null;
  return d && (d.row === "always" || d.row === "me") && typeof d.row_since === "number" ? { row: d.row, since: d.row_since } : null;
}

/** Choose the row for this session's chat apps ("ask": none), or end it with the session. true: there was a door. */
export async function setChatRow(session: string, row: "always" | "me" | "ask"): Promise<boolean> {
  let had = false;
  if (!(await mcpDoorOf(session))) return had;
  await changeMcp((f) => {
    const d = f.doors[session];
    if (!d) return;
    had = true;
    if (row === "ask") (delete d.row, delete d.row_since, delete d.row_by);
    else (d.row = row), (d.row_since = Date.now()), (d.row_by = process.pid);
  });
  return had;
}

/** The chat app behind "mcp:<app>" in this session. */
export async function chatApp(session: string, code: string): Promise<{ name: string; key: string } | null> {
  const d = await mcpDoorOf(session);
  const a = CHAT_CODE.test(code) ? d?.apps[code.slice(4)] : undefined;
  return d && a ? { name: `${a.name} chat`, key: a.key } : null;
}

/** These sessions ended for good (a further window closed). The next connection tells the server. */
export async function forgetMcp(sessions: Iterable<string>): Promise<void> {
  if (!usedMcp()) return;
  await changeMcp((f) => {
    for (const id of sessions) delete f.doors[id];
  });
}

/** New keys: the server closed every address, because the old key could not read new messages. */
export const forgetAllMcp = async (): Promise<number> => {
  const n = (await openMcps()).length;
  if (n) await changeMcp((f) => void (f.doors = {}));
  return n;
};
