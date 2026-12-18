export declare const ROOT: { claude: string; opencode: string; antigravity: string; codex: string; terminal: string };
export declare const ROOT_TAKEN: string;
export declare const ROWS: string[];
export declare const WORDS: string[];
export declare function shown<T>(text: T, root: string | null | undefined): T;
export declare function typedRoot(text: unknown, roots?: { slash?: string[]; dollar?: string[] }): { sign: string; root: string; sep: string; name: string; rest: string } | null;
export declare const SIGNED: Record<"claude" | "opencode" | "antigravity" | "codex" | "terminal", { slash?: string[]; dollar?: string[] }>;
