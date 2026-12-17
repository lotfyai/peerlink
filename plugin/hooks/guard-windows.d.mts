export function windowsDanger(text: string): "secret" | "always" | "hidden" | null;
export const WINDOWS_SECRET_DIRS: string[];
export function drivePath(p: string): string;
export const WINDOWS_AUTOSTART: RegExp;
