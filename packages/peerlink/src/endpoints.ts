// Session access (contacts vs sessions). A contact is trust between two people; it gives no access to any
// session. Each project's peerlink session is an endpoint: a random id (the only thing the relay sees),
// a name the owner picks (default: the folder name), and the contacts it is shared with. Default: shared
// with nobody. The same project gets the same endpoint after a restart.
import { randomBytes } from "node:crypto";
import path from "node:path";
import { sessionNameFromFolder } from "@peerlink/protocol";
import { homeFile, readJson, updateJson } from "./fsutil.ts";

export interface Endpoint {
  /** Random, opaque: "e" + 19 characters [a-z0-9]. */
  id: string;
  /** Visible name, 1-40 characters. */
  name: string;
  dir: string;
  /** Contact codes that may reach this session. */
  shares: string[];
  created_at: number;
  /** Named by the person from the terminal (`peerlink invite my-codex`, accepted here): their terminal and
   * their other sessions can send it messages by that name. */
  named?: number;
}

interface EndpointsFile {
  v: 1;
  byDir: Record<string, Endpoint>;
}

const empty = (): EndpointsFile => ({ v: 1, byDir: {} });
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export function newEndpointId(): string {
  const b = randomBytes(19);
  return `e${[...b].map((x) => ALPHABET[x % 36]).join("")}`;
}

export const isEndpointId = (s: unknown): s is string => typeof s === "string" && /^e[a-z0-9]{19}$/.test(s);

/** A clean visible name: 1-40 characters, no line breaks, quotes or angle brackets. */
/** A session name: letters, digits, spaces and . _ - only (it is shown to other people's agents). */
export function cleanSessionName(s: string): string {
  return s
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N} ._-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

/** The agent of this helper when it is not Claude Code (set by peerlink's own install for Codex and OpenCode). */
function otherAgent(): string | null {
  const a = process.env.PEERLINK_AGENT?.trim().toLowerCase();
  return a && a !== "claude-code" && a !== "claude" && /^[a-z]{2,20}$/.test(a) ? a : null;
}

/**
 * The session of a project folder. Claude Code keeps the folder's own entry; another agent in the same
 * folder (Codex, OpenCode) gets its own session, so the two can link and talk to each other.
 */
export async function endpointForDir(dir: string, agent = otherAgent()): Promise<Endpoint> {
  const abs = path.resolve(dir);
  const key = agent ? `${abs}#${agent}` : abs;
  const now = await readJson<EndpointsFile>(homeFile("endpoints.json"));
  const hit = now?.byDir[key];
  if (hit) return hit;
  let out: Endpoint | null = null;
  await updateJson<EndpointsFile>("endpoints", empty, (f) => {
    const base = sessionNameFromFolder(path.basename(abs)) || "session";
    f.byDir[key] ??= { id: newEndpointId(), name: cleanSessionName(agent ? `${base}-${agent}` : base) || "session", dir: abs, shares: [], created_at: Date.now() };
    out = f.byDir[key]!;
  });
  return out!;
}

/** Every session of this person on this computer. */
export async function allEndpoints(): Promise<Endpoint[]> {
  const f = await readJson<EndpointsFile>(homeFile("endpoints.json"));
  return Object.values(f?.byDir ?? {});
}

export async function endpointById(id: string): Promise<Endpoint | null> {
  const f = await readJson<EndpointsFile>(homeFile("endpoints.json"));
  return Object.values(f?.byDir ?? {}).find((e) => e.id === id) ?? null;
}

export async function updateEndpoint(id: string, fn: (e: Endpoint) => void): Promise<Endpoint | null> {
  let out: Endpoint | null = null;
  await updateJson<EndpointsFile>("endpoints", empty, (f) => {
    const e = Object.values(f.byDir).find((x) => x.id === id);
    if (e) {
      fn(e);
      out = e;
    }
  });
  return out;
}
