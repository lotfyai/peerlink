// The process that started peerlink for a window. Behind the keeper (keeper.ts) the helper's own parent is the keeper, so the
// keeper says who the agent is. Read once and taken out of the environment: what this helper starts is not behind the keeper.
const said = Number(process.env.PEERLINK_AGENT_PID);
delete process.env.PEERLINK_AGENT_PID;
const given = Number.isInteger(said) && said > 1 ? said : null;

/** The agent (or what it used to start us). Use this and never process.ppid. */
export const agentPpid = (): number => given ?? process.ppid;
/**
 * The number of this window's peerlink for hooks, other windows and files (run/h-<n>.json, run/t-<conversation>). Behind the
 * keeper it is the keeper's: it stays the same while helpers come and go. (Only a pipe or a temporary file is the helper's own.)
 */
// (Read now: when the keeper ends, the system gives this process another parent.)
const keeper = process.ppid;
export const windowPid = (): number => (kept() ? keeper : process.pid);
/** Is this helper the child of a keeper? */
export const kept = (): boolean => given !== null && typeof process.send === "function";

/** Started again by the keeper: what the helper before this one said about its window. null: the first start. */
export const again: { note: unknown } | null = ((): { note: unknown } | null => {
  const t = process.env.PEERLINK_AGAIN;
  delete process.env.PEERLINK_AGAIN;
  if (t === undefined || given === null) return null;
  try {
    return { note: JSON.parse(t) as unknown };
  } catch {
    return { note: null };
  }
})();
