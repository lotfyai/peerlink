export const AZURE: string;
export function pieces(line: string, first?: boolean): Array<[text: string, style: Record<string, unknown> | null]>;
export function markOf(line: string): { sign: string; color: string; line: string };
