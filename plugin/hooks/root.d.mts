export declare const ROOT: { claude: string; opencode: string; antigravity: string; codex: string; terminal: string };
export declare const ROOT_TAKEN: string;
export declare const ROWS: string[];
export declare const WORDS: string[];
/** Words that peerlink had and has no more (the task words), after the root. */
export declare const GONE: RegExp;
export declare const TERMINAL_WORDS: string[];
export declare const PROGRAMS: string[];
export declare function shown<T>(text: T, root: string | null | undefined, terminal?: string): T;
/** A link that does not fit behind its label stands alone on the next line, from the left edge. */
export declare function linksApart<T>(text: T, columns?: number): T;
export declare function shownInTerminal<T>(text: T, terminal: string, under?: { head: number | null }): T;
export declare function typedRoot(text: unknown, roots?: { slash?: string[]; dollar?: string[] }): { sign: string; root: string; sep: string; name: string; rest: string } | null;
export declare const SIGNED: Record<"claude" | "opencode" | "antigravity" | "codex" | "terminal", { slash?: string[]; dollar?: string[] }>;
/** A whole invite link, in each form that peerlink makes. */
export declare const INVITE_LINK: RegExp;
/** The line of an invite that a paste broke in two, as one line again (when the parts make one whole link). */
export declare function joinedInvite(text: string): string;
/** The answer to a word that peerlink does not know after the root (plain form). */
export declare function unknownWord(word: string, rest?: string): string;
/** Is this a first word after the root that peerlink knows? */
export declare function knownFirstWord(word: string): boolean;
/** A prompt that is only the secret of a service, while a webhook waits for it: the line that gives it, or null. */
export declare function secretLine(prompt: unknown, marker: unknown, now?: number): string | null;
