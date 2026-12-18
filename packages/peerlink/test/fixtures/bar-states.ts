// Every state of the bar, as the approved table has it (option B, "names only"): the records that peerlink has on this
// computer in that state, the exact line, and its number of signs. bar.test.ts draws each one in the terminal bar and
// under an answer in Codex and Antigravity; register.test.ts gives each line to the mod's StatusLine.
import { promises as fs } from "node:fs";
import path from "node:path";

export const CODES = { sara: "pl-AAAA-AAAA", ali: "pl-AAAA-AAAB", omar: "pl-AAAA-AAAC", eve: "pl-AAAA-AAAD", laptop: "pl-AAAA-AAAE" } as const;
type Name = keyof typeof CODES;
export const SESSION = "e1";

export interface BarState {
  /** The row of the table. */
  name: string;
  /** The case of CASES.md. */
  id: string;
  /** Who can write here, in the order of the shares; "sara:always", "laptop:me". */
  senders?: string[];
  /** The helper's own word (run/state-<session>.json). "none": no helper runs; "gone": its process ended. */
  live?: Record<string, unknown> | "none" | "gone";
  /** state.json, given the time of now. */
  state?: (now: number) => Record<string, unknown>;
  /** The connected chat apps (state.json `chat_apps`), and which of them this session is shared with, with its row. */
  chats?: (now: number) => Array<{ id: string; name: string; at: number; shared?: boolean; row?: string }>;
  text: string;
  signs: number;
  /** The colour of the thing ("amber", "red", "dim"), and of the words before it ("dim"). */
  thing?: "amber" | "red" | "dim";
  quiet?: true;
}

const min = 60_000;
const sent = (to: Name, last: Record<string, unknown>, more: Record<string, unknown> = {}) => (now: number) => ({
  outgoing: [{ id: "m1", to: CODES[to], name: to, from: SESSION, own: true, sent_at: now - 3 * min, timeline: [{ state: "sent", at: now - 3 * min }, { at: now - 2 * min, ...last }], ...more }],
});
const came = (from: Name, at = 2 * min) => (now: number) => ({ sessions: { [SESSION]: { last_seq: 1, seen: {}, inbox: { in1: { from: CODES[from], relay: "r", from_session: null, thread: "t", hop: 0, received_at: now - at } } } } });

export const BAR_STATES: BarState[] = [
  { id: "CMD-101", name: "not shared", text: "peer>● not shared<link", signs: 22, quiet: true },
  { id: "CMD-102", name: "shared with one person (Ask first)", senders: ["sara"], text: "peer>● sara<link", signs: 16 },
  { id: "CMD-103", name: "shared with four", senders: ["sara", "ali", "omar", "eve"], text: "peer>● sara, ali +2<link", signs: 24 },
  { id: "CMD-104", name: "Always allow", senders: ["sara:always"], text: "peer>● sara always<link", signs: 23 },
  { id: "CMD-105", name: "It's me", senders: ["laptop:me"], text: "peer>● laptop is you<link", signs: 25 },
  { id: "CMD-106", name: "Ask first and a strong row together", senders: ["ali", "sara:always"], text: "peer>● ali ask first, sara always<link", signs: 38 },
  { id: "CMD-107", name: "a chat app", chats: (now) => [{ id: "a1", name: "claude chat", at: now - 30 * min, shared: true, row: "me" }], text: "peer>● claude chat is you<link", signs: 30 },
  { id: "CMD-108", name: "a message waits for your yes", senders: ["sara"], live: { state: "online", waits: { who: "sara", more: 0 } }, text: "peer>● sara · waits for your yes<link", signs: 37, thing: "amber" },
  { id: "CMD-109", name: "a message arrived, your agent works on it", senders: ["sara"], live: { state: "working" }, state: came("sara"), text: "peer>● sara · wrote<link", signs: 24 },
  {
    id: "CMD-110",
    name: "your agent answered it",
    senders: ["sara"],
    state: (now) => ({ ...came("sara")(now), outgoing: [{ id: "a1", to: CODES.sara, name: "sara", from: SESSION, sent_at: now - min, timeline: [{ state: "sent", at: now - min }, { state: "delivered", at: now - min + 500 }] }] }),
    text: "peer>● sara · answer sent<link",
    signs: 30,
  },
  { id: "CMD-111", name: "you sent: delivered", senders: ["sara"], state: sent("sara", { state: "delivered" }), text: "peer>● sara · delivered<link", signs: 28 },
  { id: "CMD-111", name: "you sent: read", senders: ["sara"], state: sent("sara", { state: "done" }), text: "peer>● sara · read<link", signs: 23 },
  { id: "CMD-111", name: "you sent: answered", senders: ["sara"], state: sent("sara", { state: "replied" }), text: "peer>● sara · answered<link", signs: 27 },
  { id: "CMD-112", name: "you sent: it waits for the other person's yes", senders: ["sara"], state: sent("sara", { state: "queued", note: "waits for sara's yes" }), text: "peer>● sara · waits for a yes<link", signs: 34, thing: "amber" },
  { id: "CMD-112", name: "you sent: the other person said no", senders: ["sara"], state: sent("sara", { state: "refused", note: "sara said no" }), text: "peer>● sara · said no<link", signs: 26, thing: "red" },
  { id: "CMD-133", name: "you sent: it waits, the other session is closed", senders: ["sara"], state: sent("sara", { state: "waiting_open" }), text: "peer>● sara · waits<link", signs: 24, thing: "amber" },
  { id: "CMD-134", name: "you sent: the closed session opens for it (text and data shape only)", senders: ["sara"], state: sent("sara", { state: "opening" }), text: "peer>● sara · opening<link", signs: 26, thing: "amber" },
  { id: "CMD-113", name: "you sent: not delivered", senders: ["sara"], state: sent("sara", { state: "failed" }), text: "peer>● sara · not delivered<link", signs: 32, thing: "red" },
  { id: "CMD-114", name: "you sent to a person who cannot write here", senders: ["sara"], state: sent("ali", { state: "started" }), text: "peer>● sara · ali read<link", signs: 27 },
  { id: "CMD-116", name: "a person asks for a session", senders: ["sara"], state: (now) => ({ requests_in: [{ id: "r1", from: CODES.ali, name: "ali", state: "pending", at: now - 5 * min }] }), text: "peer>● sara · ali asks<link", signs: 27, thing: "amber" },
  { id: "CMD-117", name: "a new chat app connected", senders: ["sara"], chats: (now) => [{ id: "a1", name: "claude chat", at: now - 2 * min }], text: "peer>● sara · new: claude chat<link", signs: 35, thing: "amber" },
  { id: "CMD-118", name: "the connection comes back", senders: ["sara"], live: { state: "lost" }, text: "peer>○ reconnecting<link", signs: 24 },
  { id: "CMD-118", name: "no connection", senders: ["sara"], live: { state: "failed" }, text: "peer>✗ not connected<link", signs: 25 },
  { id: "CMD-119", name: "peerlink does not run in this conversation: not on yet", senders: ["sara"], live: "none", text: "peer>– off<link", signs: 15, quiet: true },
  { id: "CMD-119", name: "peerlink does not run in this conversation: its helper stopped", senders: ["sara"], live: "gone", text: "peer>– off<link", signs: 15, quiet: true },
  { id: "CMD-120", name: "an update is ready (text and data shape only)", senders: ["sara"], live: { state: "online", update: true }, text: "peer>● sara · update ready<link", signs: 31, thing: "dim" },
];

/** The records of one state in a peerlink folder, as the helper and the commands write them. `pid`: a process that runs. */
export async function writeBarState(home: string, dir: string, s: BarState, pid = process.pid, now = Date.now()): Promise<Record<string, unknown> | null> {
  const names = Object.keys(CODES) as Name[];
  const senders = (s.senders ?? []).map((x) => x.split(":") as [Name, string?]);
  await fs.mkdir(path.join(home, "run"), { recursive: true });
  await fs.writeFile(path.join(home, "contacts.json"), JSON.stringify({ v: 1, contacts: names.map((name) => ({ name, code: CODES[name] })) }));
  const chats = s.chats?.(now) ?? [];
  const rows = Object.fromEntries([...senders.filter(([, row]) => row).map(([n, row]) => [CODES[n], { row, since: now - 60 * min }]), ...chats.filter((c) => c.shared && c.row).map((c) => [`mcp:${c.id}`, { row: c.row, since: now - 30 * min }])]);
  const shared = chats.filter((c) => c.shared).map((c) => c.id);
  await fs.writeFile(path.join(home, "endpoints.json"), JSON.stringify({ v: 1, byDir: { [dir]: { id: SESSION, name: "shop", dir, created: now - 60 * min, shares: senders.map(([n]) => CODES[n]), ...(shared.length ? { chats: shared } : {}), ...(Object.keys(rows).length ? { rows } : {}) } } }));
  // (One connector for the account: the apps with no key are in state.json, chat-store.ts.)
  const apps = chats.length ? { chat_apps: chats.map((c) => ({ id: c.id, name: c.name, at: c.at })) } : {};
  await fs.writeFile(path.join(home, "state.json"), JSON.stringify({ v: 1, relays: {}, sessions: {}, invites: {}, ...apps, ...(s.state?.(now) ?? {}) }));
  const file = path.join(home, "run", `state-${SESSION}.json`);
  // (The helper writes the strong rows that it checked, and its own process: the bar shows no other row.)
  const checked = Object.fromEntries(Object.entries(rows).map(([code, r]) => [code, (r as { row: string }).row]));
  const base = s.live === "none" ? null : s.live === "gone" ? { state: "online" } : (s.live ?? { state: "online" });
  const live = base ? { ...base, rows: checked } : null;
  if (live) await fs.writeFile(file, JSON.stringify({ ...live, pid: s.live === "gone" ? 999_999 : pid, helper: s.live === "gone" ? 999_999 : pid, at: now }));
  else await fs.rm(file, { force: true });
  // (What the helper itself would hand to the line under an answer: null when no helper runs.)
  return s.live === "none" || s.live === "gone" ? null : live;
}
