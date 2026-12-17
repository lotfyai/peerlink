// mcp.json: which sessions have an open MCP ("peerlink mcp", mcp.ts), and the chat apps in each. It holds the apps' keys, so
// it is private like hooks.json (and the guard blocks this whole folder in a turn with somebody else's message).
import { existsSync } from "node:fs";
import { CHAT_CODE } from "../../../plugin/hooks/approval.mjs";
import { homeFile, readJson, updateJson } from "./fsutil.ts";

/** answer: it answers by itself. ask: each answer waits for a yes. work: it also does what the chat asks, with no question. */
export type McpLevel = "answer" | "ask" | "work";

interface McpApp {
  /** 32 bytes, base64. The chat app's token holds the same key; the relay has only its hash. */
  key: string;
  name: string;
  at: number;
}
/** A chat app waits: its page shows one of these numbers. */
export interface McpAsk {
  pair: string;
  name: string;
  numbers: number[];
  page_pk: string;
  until: number;
}
export interface McpDoor {
  url: string;
  at: number;
  level: McpLevel;
  apps: Record<string, McpApp>;
  asks?: McpAsk[];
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
  return who.length ? `${and(who)} can ask this session questions (MCP${d.level === "answer" ? "" : `, level ${d.level}`}). To stop it, type: peerlink mcp stop` : "The MCP of this session is open, and no chat app is connected. To close it, type: peerlink mcp stop";
}

/** The chat app behind "mcp:<app>" in this session. */
export async function chatApp(session: string, code: string): Promise<{ name: string; level: McpLevel; key: string } | null> {
  const d = await mcpDoorOf(session);
  const a = CHAT_CODE.test(code) ? d?.apps[code.slice(4)] : undefined;
  return d && a ? { name: `${a.name} chat`, level: d.level, key: a.key } : null;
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
