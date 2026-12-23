// Types for guard.mjs (the OpenCode plugin and the Antigravity hook bundle the same rules).
/** A refusal, or (Always allow, Claude Code) a yes, with the command inside the system's sandbox. */
export type GuardDecision = { permissionDecision: "ask" | "deny" | "allow"; permissionDecisionReason: string; updatedInput?: Record<string, unknown> };
export function realPath(p: string, cwd?: string): string;
export function isSecretPath(p: unknown, cwd?: string): boolean;
export function mentionsSecret(text: unknown): boolean;
export function isPersistentPath(p: unknown, cwd?: string): boolean;
export function persistentKind(p: unknown, cwd?: string): "always" | "later" | null;
/** Where a file edit of a guarded turn goes: null (the project, the temporary folder), "outside", or "runs" (files that run or act later). */
export function outsideProject(p: string, cwd?: string): "outside" | "runs" | null;
/** Is this path in the project (also after links)? A guarded turn reads only there. */
export function inProject(p: string, cwd?: string, home?: string): boolean;
export function wideFolder(dir: string, homes?: string[], windows?: boolean): "disk" | "home" | null;
export function noProject(cwd?: string): "disk" | "home" | null;
export function noProjectText(cwd?: string): string;
export function isOutbound(cmd: unknown): boolean;
export function isSafeCommand(cmd: unknown, cwd?: string, opts?: { git?: boolean | "strict"; missing?: boolean }): boolean;
/** A path that a write must not create or change in a guarded turn: git's own names, a .git file, a .git folder. */
export function gitInternal(p: unknown, cwd?: string): boolean;
/** The files that turns from outside wrote in this project (or a folder of it, or above it). */
export function outsideWrites(cwd: string, homeDir?: string): Array<{ path: string; shown?: string; at: number; from: string }>;
/** A turn with the data guard wrote these files. */
export function noteOutsideWrite(cwd: string, files: unknown[], from: string, homeDir?: string): void;
export function noteOwnWork(cwd: string, files: unknown[], homeDir?: string): void;
export function inOwnWork(p: string, cwd: string, homeDir?: string): boolean;
export function localGitOnly(command: string): boolean;
/** The person looked: the list of this project ends. Returns how many files were on it. */
export function clearOutsideWrites(cwd: string, homeDir?: string): number;
/** The refusal of an allowed command while the project has such files. */
export function outsideReason(cmd: string, from: string, list: Array<{ path: string; shown?: string }>): string;
/** A path as Windows opens it: no trailing dots or spaces in a name, no stream after ":" (S7). */
export function windowsName(p: string): string;
/** Does this shell command run git? */
export function runsGit(command: unknown): boolean;
/** The strict proof for git with no question (no link, no git tell on the way up; a real .git folder stops the walk). */
export function gitRepoStrict(cwd: string): boolean;
/** Does git open a real repository from this folder (a .git folder, found as git finds it; no bare-repository form)? */
export function gitRepoProven(cwd: string): boolean;
export function ownTool(tool: unknown): string | null;
/** One of the four tools of peerlink's server for chat apps, under the name that any MCP server has in any agent. */
export function isChatTool(tool: unknown): boolean;
export function chatToolRefusal(from: string): string;
export function exposes(tool: unknown): boolean;
export function outgoingOf(tool: string, input: Record<string, unknown> | null | undefined): { text: string; to: string } | null;
export function textHash(text: string): string;
export function hookCommands(name: unknown, homeDir?: string): string[];
export function decide(
  tool: string,
  input: Record<string, unknown> | null | undefined,
  from: string,
  cwd: string,
  /** canRewrite: Claude Code (the hook changes the command and answers its question). oneShell: all commands share one shell (Claude Code): a reading command starts in the checked folder. canBox: the agent runs the sandbox line that the refusal names. */
  turn?: { exposed?: boolean; allowed?: string[]; access?: string; canRewrite?: boolean; oneShell?: boolean; canBox?: boolean },
): GuardDecision | null;
/** The line that runs a command in macOS's sandbox, only for this project; null: no sandbox here. */
export function sandboxedCommand(command: string, cwd: string, tool?: string, homeDir?: string): string | null;
/** The command inside such a line, only when peerlink would make exactly this line. */
export function insideSandbox(line: unknown, cwd: string, tool?: string): string | null;
/** What the person's own Claude Code rules say about a command. */
export function ownRule(command: string, cwd: string, files?: string[]): "deny" | "ask" | null;
export function ruleFits(rule: string, command: string): boolean;
/** Codex runs this turn's commands with no sandbox of its own. */
export function codexUnboxed(input: unknown, max?: number): boolean;
/** The files a Codex apply_patch names. */
export function patchPaths(input: unknown): string[];
/** A Codex patch in a guarded turn: the strictest answer for any of its files. */
export function decidePatch(input: unknown, from: string, cwd: string, turn: { exposed?: boolean; allowed?: string[]; access?: string; canRewrite?: boolean; oneShell?: boolean; canBox?: boolean }): GuardDecision | { permissionDecision: string; permissionDecisionReason: string } | null;
export function folderHoldsSecret(dir: string, cwd?: string): boolean;
export function folderProblem(dir: string, cwd?: string, how?: { only?: ((name: string) => boolean) | null; git?: boolean; skip?: string[] }): "secret" | "big" | null;
/** The agent opens a file in peerlink's inbox of received files (a read tool, or a shell command that names it). */
export function opensInbox(input: unknown, cwd?: string): boolean;
export function inboxPathOf(input: unknown, cwd?: string): string | null;
/** A shell command that schedules something for later (crontab, at, launchctl load, ...). */
export function schedulesLater(command: unknown): boolean;
export function runsPeerlink(command: unknown, cwd?: string, ps?: boolean): boolean;
export function makesProgramName(command: unknown): boolean;
export function peerlinkLineWhy(command: unknown, cwd?: string, ps?: boolean): string | null;
export function readingLine(command: unknown, ps?: boolean): boolean;
export function yesTurnRuns(from: string): { permissionDecision: string; permissionDecisionReason: string };
/** The refusal in a turn of a sender with "Read only", with what the agent does instead. */
export function readTurnOnly(from: string): { permissionDecision: string; permissionDecisionReason: string };
export function programByPattern(command: unknown): boolean;
export function reachesPeerlinkPlace(command: unknown, cwd?: string): boolean;
export function shellTouchesSecret(cmd: string, cwd?: string): boolean;
export function shellSecretKind(cmd: string, cwd?: string): "path" | "folder" | "big" | null;
/** What a guarded turn can do in the shell, in words for the agent. */
export const READING_WORKS: string;
export function isInboxPath(p: string, cwd?: string): boolean;
export function writesReceived(cmd: string, cwd?: string): boolean;
export function startsAgent(command: unknown, cwd?: string, ps?: boolean): boolean;
/** A turn of "It's me": the reason why this call is refused (only peerlink's own commands and folder), or null. */
export function meTurnRefuses(tool: string, input: unknown, cwd?: string): string | null;
/** Does this shell command start a program that goes on after the turn (tmux, screen, nohup, setsid, at, launchctl)? */
export function startsDetached(command: unknown): boolean;

export function sandboxedCommand(command: string, cwd: string, tool?: string, homeDir?: string): string | null;
