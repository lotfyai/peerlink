export const AZURE: string;
export const STATUS_COLORS: { light: Record<"online" | "working" | "closed" | "lost" | "failed", string>; dark: Record<"online" | "working" | "closed" | "lost" | "failed", string> };
export function lightBackground(env?: NodeJS.ProcessEnv): boolean;
export function paint(hex: string, text: string): string;
