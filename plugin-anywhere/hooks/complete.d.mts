// Types for complete.mjs (the helper bundles it for "peerlink __complete").
/** The commands with an entry of their own in an agent's list -> one short line. */
export const SLASH: Record<string, string>;
/** The commands of the list: [the words, one short line]. */
export const COMMANDS_FOR_TEST: Array<[string, string]>;
export interface Names {
  contacts: Array<{ name: string; blocked: boolean; sessions: string[]; shared: boolean; asks: boolean }>;
  own: string[];
  /** Name of a session of mine -> its agent ("Codex"); an agent word -> "". */
  agents: Record<string, string>;
  hooks: string[];
  /** The connected chat apps; `shared`: this session (or, with no session, any session) is shared with it. */
  chats?: Array<{ name: string; shared: boolean }>;
  /** This session and who can write to it; who wrote what waits in it (home screen). */
  me?: { id: string; name: string; shared: string[] } | null;
  waits?: string[];
}
export interface Row {
  text: string;
  about: string;
  /** This row is another command: it replaces the whole line after the word peerlink. */
  line?: string;
  /** The line still needs a value from the person: what to type (the row fills the box and runs nothing). */
  need?: string;
}
/** The names in peerlink's own files (each one as parsed JSON, or null). */
export function namesFrom(files: { contacts?: unknown; state?: unknown; endpoints?: unknown; here?: string }): Names;
/** What can follow `before` (from the word peerlink on): where the replaced part starts, and the rows. null: nothing. */
export function complete(before: string, names: Names, opts?: { terminal?: boolean }): { start: number; rows: Row[]; exact: boolean } | null;
export function commonStart(rows: Row[]): string;
/** What the person can still type behind the line of a question's row ("mcp start": a name), or null. */
export function needOf(line: string): string | null;

/** Words that peerlink had and has no more (the task words), after the root. */
export const GONE: RegExp;
/** Is this line (after the word peerlink) one that peerlink answers by itself, with no model? */
export function answers(words: string): boolean;

/** The id of this window's session in a folder. */
export function hereIn(endpoints: unknown, dir: string, pid: number): string | undefined;
/** A mail address or a mail code: the model must never read this line. */
export function secret(words: string): boolean;

export interface HomeRow {
  text: string;
  about: string;
  group: string;
  /** The words of the line for the box; a space at the end: more must come. */
  go?: string | null;
  say?: string;
  all?: boolean;
}
export function homeRows(names: Names, states?: Map<string, string>): HomeRow[];
