// The one-time code of the shared address (door.ts sharedUrl): "peerlink mcp start" makes an address, as before, and asks
// here for a short code for it. The person types the code at the sign-in of the shared address, so nobody copies a long
// address into a phone. A code works 24 hours, one time, and only while its address lets an app in.
//
//   POST /code   {"addr": "<address id>"}  ->  {"code": "K7QM-4XPZ", "expires_in": 86400}
//
// Stored: under a hash of the code, the address sealed with a key from the code (AES-GCM), for 24 hours. Without the
// code the record says nothing; a used code is deleted at once. 8 signs of 32 are 40 bits, and every wrong try counts in
// the number of one day of its network (index.ts "miss"), so a code cannot be guessed in its day.
import { CHAT_START_MS, fromB64, toB64, utf8 } from "@peerlink/protocol";
import { ADDR, addrOf, hashOf, type Env } from "./door.ts";

export const CODE_TTL_S = CHAT_START_MS / 1000;
/** Crockford's base 32: no I, L, O or U, so nothing is read as another sign. */
const SIGNS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A new code: 8 signs, shown as XXXX-XXXX. (256 is a multiple of 32: every sign is as likely as every other.) */
export function newCode(): string {
  const b = crypto.getRandomValues(new Uint8Array(8));
  const s = [...b].map((x) => SIGNS[x % 32]).join("");
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** What the person typed, as a code: capitals, no space or dash, O as 0 and I or L as 1. null: it is no code. */
export function normalCode(typed: string): string | null {
  const s = typed.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(s) ? s : null;
}

const sha256 = async (text: string): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(text) as Uint8Array<ArrayBuffer>));
const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const recordOf = async (code: string): Promise<string> => `code:${hex(await sha256(`peerlink chat code|${code}`))}`;
const keyOf = async (code: string): Promise<CryptoKey> => crypto.subtle.importKey("raw", (await sha256(`peerlink chat code key|${code}`)) as Uint8Array<ArrayBuffer>, "AES-GCM", false, ["encrypt", "decrypt"]);

/** Keeps the address under a new code for 24 hours. */
export async function saveCode(env: Env, addr: string): Promise<string> {
  for (;;) {
    const shown = newCode();
    const code = normalCode(shown)!;
    const record = await recordOf(code);
    // (Two equal codes at one moment: 1 in 2^40. Then another one.)
    if ((await env.OAUTH_KV.get(record)) !== null) continue;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyOf(code), utf8(addr) as Uint8Array<ArrayBuffer>));
    await env.OAUTH_KV.put(record, toB64(new Uint8Array([...iv, ...sealed])), { expirationTtl: CODE_TTL_S });
    return shown;
  }
}

/**
 * The address of what the person typed at the sign-in: a code of the last 24 hours, the whole address, or its id. null:
 * nothing. `use` deletes the code: call it only when the app is in.
 */
export async function addrOfTyped(env: Env, typed: string): Promise<{ addr: string; use: () => Promise<void> } | null> {
  const t = typed.trim();
  const whole = addrOf(env, t);
  if (whole) return { addr: whole, use: async () => {} };
  if (ADDR.test(t)) return { addr: t, use: async () => {} };
  const code = normalCode(t);
  if (!code) return null;
  const record = await recordOf(code);
  const sealed = await env.OAUTH_KV.get(record);
  if (!sealed) return null;
  try {
    const b = fromB64(sealed);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b.slice(0, 12) }, await keyOf(code), b.slice(12));
    const addr = new TextDecoder().decode(plain);
    return ADDR.test(addr) ? { addr, use: () => env.OAUTH_KV.delete(record) } : null;
  } catch {
    return null;
  }
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/**
 * "POST /code": the person's helper asks for a code for an address that it made a moment ago. The address is the proof
 * (128 random bits, only that helper has it), so this needs no other one. An address that lets no app in gets no code.
 */
export async function makeCode(req: Request, env: Env): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const body = (await req.json().catch(() => null)) as { addr?: unknown } | null;
  const addr = typeof body?.addr === "string" ? body.addr : "";
  if (!ADDR.test(addr)) return json({ error: "not_found" }, 404);
  const info = await env.RELAY.look(hashOf(addr)).catch(() => null);
  if (!info || info.used || !info.takes) return json({ error: "not_open", message: "This address lets no chat app in now. In a coding session, type: peerlink mcp start" }, 404);
  return json({ code: await saveCode(env, addr), expires_in: CODE_TTL_S });
}
