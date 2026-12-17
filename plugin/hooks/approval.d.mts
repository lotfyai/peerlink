// Types for approval.mjs (the helper, the OpenCode plugin and the Gemini hook bundle it).
export type Level = "ask" | "trusted" | "auto";
export type Source = { kind: "peer"; code: string } | { kind: "hook"; name: string } | { kind: "unknown" };
export interface Approval {
  v: 1;
  level: Level;
  contacts: Record<string, Level>;
  hooks: Record<string, Level>;
  ci: { contacts: Record<string, true>; hooks: Record<string, true> };
  /** Per contact code: may it send tasks, and the exact commands its tasks may run in level "ask". */
  tasks: { contacts: Record<string, { on: boolean; allow: string[] }> };
}
/** A chat app as the sender of a message: "mcp:<app>" (peerlink mcp). */
export const CHAT_CODE: RegExp;
export const LEVELS: readonly Level[];
export const LEVEL_HELP: Record<Level, string>;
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
export function readContactList(dir?: string): Array<Record<string, unknown>>;
export function sourceLevel(src: Source, approval: Approval, contacts: Array<Record<string, unknown>>): "ask" | "auto";
export function turnLevel(sources: Source[] | undefined, approval?: Approval, contacts?: Array<Record<string, unknown>>): "ask" | "auto";
export function looser(next: Level, cur: Level): boolean;
export function turnCiAllowed(sources: Source[] | undefined, approval?: Approval): boolean;
export function configuredAuto(sources: Source[] | undefined, approval?: Approval): boolean;
export function sourcesOfTags(tags: Array<Record<string, unknown>>): Source[];
