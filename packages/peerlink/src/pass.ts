// The server's pass for my code (docs/PROTOCOL.md, "Pass"): it tells a registered code from a made-up one, so the server
// opens a mailbox only for real people. No secret: a login and every request still need the signature.
import { readFileSync } from "node:fs";
import { homeFile } from "./fsutil.ts";
import { updateState } from "./store.ts";

const known = new Map<string, string>();
const file = (): string => homeFile("state.json");
const keyOf = (origin: string, code: string): string => `${origin} ${code}`;
const PASS = /^[A-Za-z0-9_-]{8,64}$/;

/** The pass of this code at this server, or null (an older server, or not signed up yet). */
export function passOf(origin: string, code: string): string | null {
  const k = `${file()}|${keyOf(origin, code)}`;
  if (!known.has(k)) {
    try {
      const p = (JSON.parse(readFileSync(file(), "utf8")) as { passes?: Record<string, unknown> }).passes?.[keyOf(origin, code)];
      if (typeof p !== "string" || !PASS.test(p)) return null;
      known.set(k, p);
    } catch {
      return null;
    }
  }
  return known.get(k)!;
}

/** The server gives the same pass at each login: it is written only when it is new. */
export async function keepPass(origin: string, code: string, pass: unknown): Promise<void> {
  if (typeof pass !== "string" || !PASS.test(pass) || passOf(origin, code) === pass) return;
  known.set(`${file()}|${keyOf(origin, code)}`, pass);
  await updateState((s) => {
    s.passes = { ...s.passes, [keyOf(origin, code)]: pass };
  }).catch(() => {});
}
