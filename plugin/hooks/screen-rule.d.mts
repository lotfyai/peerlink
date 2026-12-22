// Types for screen-rule.mjs.
export const HEAD_MAX: number;
export const LINE_MAX: number;
export interface Shape {
  head: string;
  notes: string[];
  steps: string[];
}
/** Where a new screen starts in a text with several. */
export const NEXT_SCREEN: RegExp;
export function isRow(l: string): boolean;
export function isStep(l: string): boolean;
export function broken(s: Shape): string[];
export function shapeOf(text: string): Shape;
export function shapeLog(): string | null;
export function logBroken(origin: string, kind: string | null | undefined, text: string, why: string[]): void;
export function screenLine<T>(text: T, where: string): T;
