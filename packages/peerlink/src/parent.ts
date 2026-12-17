// The process that started peerlink for a window. Behind the keeper (keeper.ts) the helper's own parent is the keeper, so the
// keeper says who the agent is. Read once and taken out of the environment: what this helper starts is not behind the keeper.
const said = Number(process.env.PEERLINK_AGENT_PID);
delete process.env.PEERLINK_AGENT_PID;
const given = Number.isInteger(said) && said > 1 ? said : null;

/** The agent (or what it used to start us). Use this and never process.ppid. */
export const agentPpid = (): number => given ?? process.ppid;
/** Is this helper the child of a keeper? */
export const kept = (): boolean => given !== null && typeof process.send === "function";
