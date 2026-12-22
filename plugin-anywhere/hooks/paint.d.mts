export const AZURE: string;
export function pieces(line: string, first?: boolean): Array<[text: string, style: Record<string, unknown> | null]>;
/** The same pieces, each link apart with its address. */
export function links(parts: Array<[text: string, style: Record<string, unknown> | null]>): Array<[text: string, style: Record<string, unknown> | null, href?: string]>;
export function markOf(line: string): { sign: string; color: string; line: string };
