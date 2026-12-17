export const AZURE: string;
export const STATUS_COLORS: { light: Record<"online" | "working" | "closed" | "lost" | "failed", string>; dark: Record<"online" | "working" | "closed" | "lost" | "failed", string> };
export const TASK_STATUS: Record<string, "online" | "working" | "closed" | "lost" | "failed">;
export const TASK_WORDS: Record<string, string>;
export function lightBackground(env?: NodeJS.ProcessEnv): boolean;
export function paint(hex: string, text: string): string;
