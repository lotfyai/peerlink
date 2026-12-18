// People, codes and rows for the org tests. No real mail is sent: the mail company and the DNS are test/outside.ts.
import { expect } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { HDR_CODE, HDR_SIG, HDR_TIME, emailOf, orgHashInput, orgWork, requestMessage, toHex, utf8 } from "@peerlink/protocol";
import { sha256 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { orgShard } from "../src/shards.ts";
import { ORIGIN, newClient, postJson, randomIp, register, sig, solvePow, type Client } from "./helpers.ts";
import type { Mail } from "./outside.ts";

export interface Answer {
  status: number;
  error?: string;
  message?: string;
  data?: Record<string, unknown> & { org?: unknown; members?: Array<{ name: string; code: string; same?: boolean }> };
}
export type Person = Client & { name: string };

let tick = 0;
/** One signed request, as a helper sends it. `ip`: the network it comes from (a new one each time, unless given). */
export async function op(c: Client, name: string, args: Record<string, unknown> = {}, ip = randomIp()): Promise<Answer> {
  const body = { op: name, args, net: "client-made" };
  const ts = Date.now() + (tick = (tick + 1) % 1000);
  const msg = requestMessage("POST", ORIGIN, "/op", ts, toHex(sha256(utf8(JSON.stringify(body)))));
  const r = await postJson("/op", body, { [HDR_CODE]: c.code, [HDR_TIME]: String(ts), [HDR_SIG]: sig(c, msg), "cf-connecting-ip": ip });
  return { status: r.status, ...((await r.json()) as object) };
}

let names = 0;
const letters = (n: number): string => String.fromCharCode(97 + (n % 26)) + String.fromCharCode(97 + (Math.floor(n / 26) % 26)) + String.fromCharCode(97 + (Math.floor(n / 676) % 26));
/** A registered account with a username (`as`: that name; else a new one). */
export async function person(as?: string): Promise<Person> {
  const c = newClient();
  await register(c);
  // (A name of random letters can be a word that nobody may have, or look like a taken one: then another one.)
  for (let tries = 0; ; tries++) {
    const name = as ?? `pers-${letters(++names)}-${Array.from({ length: 6 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("")}`;
    const r = await op(c, "username_claim", { name });
    if (r.status === 200) return { ...c, name };
    if (as !== undefined || r.error !== "name_unavailable" || tries >= 5) expect(r.status, JSON.stringify(r)).toBe(200);
  }
}

/**
 * Ask for an org code, with the work done. When the relay asks for more work (an account or a network with codes that
 * nobody used, a kept place of the day), the request comes again with it, as the helper does. `bits`: the first work.
 */
export async function startOrg(c: Client, address: string, more: Record<string, unknown> = {}, ip?: string, bits = 4): Promise<Answer> {
  for (let round = 0; ; round++) {
    const ts = Date.now();
    const nonce = solvePow(orgWork(c.code, emailOf(address)?.exact ?? "", ts), bits);
    const r = await op(c, "org_start", { address, ts, nonce, ...more }, ip);
    if (r.error !== "work_needed" || round >= 2 || !(Number(r.message) > bits)) return r;
    bits = Number(r.message);
  }
}

export const outside = async (path: string): Promise<Mail[]> => (await (await fetch(`http://outside.test${path}`)).json()) as Mail[];
export const mailsTo = (to: string): Promise<Mail[]> => outside(`/?to=${encodeURIComponent(to)}`);
export const codeIn = (m: Mail): string => /^Your code: (\d{4} \d{4})$/m.exec(m.text)![1]!;
export const newestCode = async (to: string): Promise<string> => codeIn((await mailsTo(to)).at(-1)!);

/** Join: the mail, then its code. The answer of the code. */
export async function join(c: Client, address: string): Promise<Answer> {
  const s = await startOrg(c, address);
  expect(s.status, JSON.stringify(s)).toBe(200);
  return op(c, "email_code", { code: await newestCode(emailOf(address)!.exact) });
}
/** A new account that is a member of the org of this address's domain. */
export async function member(address: string, as?: string): Promise<Person> {
  const p = await person(as);
  const r = await join(p, address);
  expect(r.status, JSON.stringify(r)).toBe(200);
  return p;
}

const KEY = "test-email-key-0123456789-0123456789";
/** The keyed hashes, as the relay makes them (the key of vitest.config.ts). */
export const orgId = (domain: string): string => toHex(hmac(sha256, utf8(KEY), orgHashInput("domain", domain)));
export const addressHash = (kind: "exact" | "base", address: string): string => toHex(hmac(sha256, utf8(KEY), orgHashInput(kind, address)));

export const mailbox = (c: Client) => env.MAILBOX.getByName(c.code);
export const book = (domain: string) => env.DIRECTORY.getByName(orgShard(orgId(domain)));
/**
 * Rows of ONE org in the object that holds it (an object holds many orgs: every statement here sees only the org of this
 * domain). SELECT: the four tables are that org's rows. UPDATE and DELETE: the org is added to the condition.
 */
export function bookRows<T>(domain: string, q: string, ...a: Array<string | number>): Promise<T[]> {
  const id = orgId(domain);
  const col = (t: string) => (t === "orgs" ? "id" : "org");
  let sql = q;
  if (/^\s*SELECT/i.test(q)) sql = q.replace(/\b(org_members|org_days|org_joined|orgs)\b/g, (t) => `(SELECT * FROM ${t} WHERE ${col(t)} = '${id}')`);
  else if (/^\s*(?:UPDATE|DELETE)/i.test(q)) {
    const t = /\b(org_members|org_days|org_joined|orgs)\b/.exec(q)![1]!;
    sql = /\bWHERE\b/i.test(q) ? q.replace(/\bWHERE\b/i, `WHERE ${col(t)} = '${id}' AND`) : `${q} WHERE ${col(t)} = '${id}'`;
  }
  return runInDurableObject(book(domain), (_d, s) => s.storage.sql.exec(sql, ...a).toArray() as unknown as T[]);
}
export const boxRows = <T>(c: Client, q: string, ...a: Array<string | number>) => runInDurableObject(mailbox(c), (_m, s) => s.storage.sql.exec(q, ...a).toArray() as unknown as T[]);
export const globalRows = <T>(q: string, ...a: Array<string | number>) => runInDurableObject(env.DIRECTORY.getByName("global"), (_d, s) => s.storage.sql.exec(q, ...a).toArray() as unknown as T[]);

/** Every row of every table of an object, as one text. */
export function dump(st: DurableObjectState): string {
  const tables = st.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").toArray();
  return JSON.stringify(tables.map((t) => [t.name, st.storage.sql.exec(`SELECT * FROM "${t.name}"`).toArray().map((r) => Object.values(r).map((v) => (v instanceof ArrayBuffer ? "" : v)))]));
}
export const dumpBook = (domain: string) => runInDurableObject(book(domain), (_d, s) => dump(s));
export const dumpBox = (c: Client) => runInDurableObject(mailbox(c), (_m, s) => dump(s));
export const dumpGlobal = () => runInDurableObject(env.DIRECTORY.getByName("global"), (_d, s) => dump(s));

let fills = 0;
/** `n` more mailboxes in the org of this domain, written as rows (each its own address): no mails, no accounts. */
export async function fill(domain: string, n: number, o: { since?: number } = {}): Promise<void> {
  const id = orgId(domain);
  const day = Math.floor(Date.now() / 86_400_000);
  await runInDurableObject(book(domain), (_d, s) => {
    for (let i = 0; i < n; i++) {
      const tag = String(++fills).padStart(5, "0");
      s.storage.sql.exec("INSERT INTO org_members (org, code, name, exact, base, key_version, since) VALUES (?, ?, ?, ?, ?, 1, ?)", id, `fk-${tag}`, `fill-${tag}`, `e-${tag}`, `b-${tag}`, o.since ?? day);
    }
  });
}

let domains = 0;
/** A company domain of its own for one test: its limits and its list meet no other test. */
export const company = (word = "corp"): string => `${word}${++domains}-${Math.random().toString(36).slice(2, 7)}.example`;
