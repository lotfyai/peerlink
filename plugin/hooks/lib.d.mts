// Types for lib.mjs (bundled into the Gemini CLI hook).
export function home(): string;
export function runDir(): string;
export function readInput(timeoutMs?: number): Promise<Record<string, unknown> | null>;
export function out(obj: unknown): void;
