// Types for approval.mjs (the helper, the OpenCode plugin and the Antigravity hook bundle it).
export type Source = { kind: "peer"; code: string } | { kind: "hook"; name: string } | { kind: "unknown" };
export interface Approval {
  v: 2;
  /** Per contact code: may it send tasks, and the exact commands its tasks may run. */
  tasks: { contacts: Record<string, { on: boolean; allow: string[] }> };
}
/** A chat app as the sender of a message: "mcp:<app>" (peerlink mcp). */
export const CHAT_CODE: RegExp;
export const TASK_COMMANDS_MAX: number;
export const TASK_COMMAND_CHARS: number;
export function emptyApproval(): Approval;
export function cleanTaskCommand(raw: unknown): string | null;
export function tasksOn(code: string, approval?: Approval): boolean;
export function taskCommands(code: string, approval?: Approval): string[];
export function readApproval(dir?: string): Approval;
export function writeApproval(a: Approval, dir?: string): void;
/** Read, change and write the settings under a lock. */
export function updateApproval(change: (a: Approval) => void, dir?: string): Approval;
/** The levels of peerlink 0.3 and earlier leave the file, one time. True when the person had chosen some. */
export function dropOldLevels(dir?: string): boolean;
export function readContactList(dir?: string): Array<Record<string, unknown>>;
export function sourcesOfTags(tags: Array<Record<string, unknown>>): Source[];
