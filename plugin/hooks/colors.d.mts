export const AZURE: string;
export const STATUS_COLORS: { light: Record<"online" | "working" | "closed" | "lost" | "failed", string>; dark: Record<"online" | "working" | "closed" | "lost" | "failed", string> };
export function lightBackground(env?: NodeJS.ProcessEnv): boolean;
export function paint(hex: string, text: string): string;
export const BAR_ROOM: number;
export const BAR_NAME: number;
export const BAR_GOOD_MS: number;
export const BAR_WAIT_MS: number;
export type BarState = "online" | "connecting" | "lost" | "failed" | "off";
export type BarKind = "need" | "wrong" | "wait" | "good" | "quiet";
export interface BarSender {
  name: string;
  row: "read" | "always" | "me" | null;
}
export interface BarThing {
  who: string | null;
  word: string;
  kind: BarKind;
  short?: string;
  app?: string;
}
export interface BarModel {
  state: BarState;
  senders: BarSender[];
  thing: BarThing | null;
}
/** The helper's own word about its session (run/state-<session>.json). */
export interface BarLive {
  state: string;
  waits?: { who: string; more?: number };
  notice?: { text?: string; at: number; who?: string; short?: string };
  update?: true;
  /** The strong rows that the helper checked (the rows code), by code ("mcp:<id>" for a chat app). The bar shows no other. */
  rows?: Record<string, "read" | "always" | "me">;
}
export interface BarParts {
  sign: string;
  state: BarState;
  who: string;
  quiet: boolean;
  thing: { text: string; kind: BarKind } | null;
}
export function barName(name: unknown): string;
export function barModel(from?: { ep?: unknown; contacts?: unknown; state?: unknown; live?: BarLive | null; door?: unknown; now?: number }): BarModel;
/** The chat apps for the bar: those that this session is shared with (with their rows), and one that connected just now. */
export function chatDoor(ep: unknown, state: unknown, now?: number): { apps: Record<string, { name: string; at: number; row: string | null }>; fresh: { name: string; at: number } | null };
export function barParts(model: BarModel, room?: number): BarParts;
export function barText(parts: BarParts): string;
export function barLine(model: BarModel, o?: { palette?: Record<string, string> | null; room?: number }): string;
export const BAR_SIGN_COLOR: Record<BarState, "online" | "lost" | "failed" | "closed">;
export const BAR_THING_COLOR: Partial<Record<BarKind, "lost" | "failed">>;
