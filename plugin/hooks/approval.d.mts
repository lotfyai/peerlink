// Types for approval.mjs (the helper, the OpenCode plugin and the Antigravity hook bundle it).
export type Source = { kind: "peer"; code: string } | { kind: "hook"; name: string } | { kind: "unknown" };
/** The settings file of earlier versions. Nothing is in it now. */
export interface Approval {
  v: 2;
}
/** A chat app as the sender of a message: "mcp:<app>" (peerlink mcp). */
export const CHAT_CODE: RegExp;
export function emptyApproval(): Approval;
export function readApproval(dir?: string): Approval;
export function writeApproval(a: Approval, dir?: string): void;
/** Read, change and write the settings under a lock. */
export function updateApproval(change: (a: Approval) => void, dir?: string): Approval;
/** The levels and the task settings of earlier versions leave the file, one time. True when the person had chosen levels. */
export function dropOldLevels(dir?: string): boolean;
export function readContactList(dir?: string): Array<Record<string, unknown>>;
export function sourcesOfTags(tags: Array<Record<string, unknown>>): Source[];
