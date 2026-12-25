// Types for lib.mjs (bundled into the Antigravity hook).
export function home(): string;
export function receivedHome(peerHome?: string): string;
export function runDir(): string;
export function readInput(timeoutMs?: number): Promise<Record<string, unknown> | null>;
export function out(obj: unknown): void;
/** The summary Claude Code writes for peerlink's monitor events. */
export const MONITOR_SUMMARY: string;
export const WAKE_PROMPT: string;
export function runBeside(conversation: unknown): { for: string; since: number; run: string } | null;
export function staleFor(conversation: string): string | null;
export function markStale(conversation: string, who: string): void;
export function clearStale(conversation: string): void;
export const besideLine: (b: { for: string; since: number }) => string;
export const besideWait: (b: { for: string; since: number }) => string;
export const besideOld: (who: string) => string;
/** Lines from peerlink's monitor in a task-notification prompt, shaped like channelTags. */
export function monitorTags(prompt: unknown): Array<{ kind: string; kinds: string[]; from_name?: string; hook_name?: string; msg_id?: string; monitor: true }>;
/** The prompt has text besides channel tags and task notifications: the user typed something. */
export function userTyped(prompt: unknown): boolean;
/** A prompt made only of peerlink lines ("peerlink: ..."), as Codex shows a queued peerlink notice. */
export function peerlinkLinesOnly(prompt: unknown): boolean;
/** The hook runs for Codex ("--codex" argument). */
export function isCodexHook(): boolean;
/** The Codex process among the parents in a `ps -A -o pid=,ppid=,comm=` listing, starting at pid (Codex runs hooks through $SHELL -lc). */
export function codexAmongParents(ps: string, pid: number): number | null;
/** The helpers of this session (normally one), found by the agent's process id. */
export function findHelpers(sessionId?: string): Array<{ pid: number; sock: string; session?: string }>;
export function waitForHelpers(sessionId: string | undefined, ms: number): Promise<Array<{ pid: number; sock: string; session?: string }>>;
/** One process: its parent and its command line (Linux: from /proc, without ps). Throws when it cannot be read. */
export function processInfo(pid: number): { ppid: number; args: string };
/** Claude Code: what the person's newest "!" commands printed, since their last prompt. */
export function shellScreen(file: unknown, prompt?: string): string;
/** Did the user stop the last turn (Esc)? Read from the agent's own record of the session (its transcript file). */
export function lastTurnStopped(file: unknown, since?: number): boolean;
/** Send one JSON line to the helper; its answer, null (no helper, or it ended), or `onTimeout` after waitMs. */
export function request(helper: { sock?: string } | null, msg: unknown, waitMs?: number, onTimeout?: unknown): Promise<unknown>;
/** How well a helper fits a Codex conversation: 3 its own, 2 the same folder, 1 a folder inside the other, 0 not its helper. */
export function codexFit(r: { thread?: unknown; cwd?: unknown }, thread: string | null | undefined, cwd: string | null | undefined): number;
/** Does this command line run the agent without a screen (claude -p, codex exec)? */
export function withoutScreen(args: string, agent: "claude" | "codex"): boolean;
/** The process id space of this computer or container. */
export function pidSpace(): string;
/** Commands that run with no model after the word peerlink. */
export const PREFIXED_COMMAND: RegExp;
export function holdsPeerlinkLine(text: unknown): boolean;
export function fastLine(prompt: unknown): string | null;
/** Does this line (as typedCommand gives it) start with peerlink's root? Only such a line is a command. */
export function rooted(line: unknown): boolean;
/** What happened first; each thing to do on a line of its own. */
export function clearLines(say: string, width?: number): string;
/** A line (after the word peerlink) with a mail address or a mail code: never for the model. */
export const PRIVATE_LINE: RegExp;
export function bareCode(prompt: unknown): boolean;
export function bareSecret(prompt: unknown): string | null;
export function codeWaits(sessionId: unknown, now?: number): boolean;
/** A typed command in any of its forms ("/peerlink x", "$peerlink-x"), as "peerlink x". `say`: the answer when it cannot run. */
export function typedCommand(prompt: unknown, place?: "" | "antigravity"): { text: string; say?: string };
export { ROOT, ROOT_TAKEN, linksApart } from "./root.mjs";
export declare const LAUNCHER_MARKER: string;
export declare function terminalRoot(homeDir?: string): string;
export declare function terminalRootChanged(): void;
export declare function shown<T>(text: T, root: string | null | undefined, terminal?: string): T;
export declare function inTerminal<T>(text: T, under?: { head: number | null }, terminal?: string): T;
export function rootHere(input?: unknown, codex?: boolean, pid?: number): string;
/** The Claude Code process above pid, for a version that does not give CLAUDE_PID to its hooks. */
export function claudeAmongParents(pid?: number, info?: (pid: number) => { ppid: number; args: string }): number | null;
/** One JSON line for an agent (on Windows in plain ASCII). */
export function hookJson(obj: unknown): string;
export function personLine(text: string): string;
/** The coding agent's process above this hook (Codex with "--codex"; Windows: one number for all Codex windows). */
export function claudePid(): number | null;
/** The guard state of this session's current turn, or null when the turn is not guarded. A file that cannot be read counts as guarded. */
export function readTaint(): { tainted: true; from: string; hook?: string | null; [key: string]: unknown } | null;
export function writeTaint(t: Record<string, unknown>): void;
export function clearTaint(): void;
export const FAST: RegExp;
export const AFTER_PEERLINK: RegExp;
export function fastCommand(line: string): { args: string; prefixed: boolean } | null;
/** A line with a word that peerlink has no more (the task words), after the root: its words. Else null. */
export function goneLine(line: unknown): string | null;
/** The file that a shell here runs for a program name (PATH; on Windows the current folder first), or null. */
export function firstOnPath(name: string, env?: Record<string, string | undefined>, cwd?: string): string | null;
