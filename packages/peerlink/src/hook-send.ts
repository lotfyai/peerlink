// `peerlink hook send`: one event, and maybe one file, for a webhook of a peerlink session. It runs where the event
// happens: in a person's own script, or in a step of a GitHub Actions job. It needs no peerlink account and no setup.
//
// The event is sealed here, for the public key of the person who owns the webhook, before it leaves this computer
// (hook-sealed.ts). So the peerlink server passes sealed bytes on and reads nothing. Who sends is proved inside the seal:
// with the webhook's signing secret (PEERLINK_HOOK_SECRET), or, in GitHub Actions, with the token that GitHub signs for the
// run (the job needs `permissions: id-token: write`).
//
// The server stores nothing: when the session of the webhook is closed, the answer is 503 and this command says so.
// With --wait it tries again for that many seconds. Exit code 0: the session has the event. 1: it does not. 2: wrong use.
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fromB64, toB64url } from "@peerlink/protocol";
import { SEALED_TEXT_MAX, SEALED_TYPE, audienceOf, macOf, sealEvent, sha256Hex, type SealedHead } from "./hook-sealed.ts";

const MAX_FILE = 10_000_000;
const TRY_EVERY_MS = 15_000;

export interface SendIo {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
  fetch: typeof fetch;
  /** The text of stdin (for --data -). */
  stdin: () => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const realIo = (): SendIo => ({
  env: process.env,
  out: (l) => void process.stdout.write(`${l}\n`),
  err: (l) => void process.stderr.write(`${l}\n`),
  fetch: (...a) => fetch(...a),
  stdin: async () => {
    let text = "";
    for await (const c of process.stdin) text += String(c);
    return text;
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
});

const USE = [
  "peerlink hook send: send one event to a webhook of a peerlink session. The event is sealed on this computer.",
  "",
  "  peerlink hook send --data '<text or JSON>' [--file <path>] [--wait <seconds>]",
  "",
  "  It reads from the environment:",
  "    PEERLINK_HOOK_URL      the address of the webhook",
  "    PEERLINK_HOOK_KEY      the public key of its owner",
  "    PEERLINK_HOOK_SECRET   the signing secret of the webhook (not in GitHub Actions: GitHub's own token is the proof)",
  "    PEERLINK_HOOK_STATUS, PEERLINK_HOOK_TEXT   a status word and a short text, in place of --data",
  "",
  "  --data -   reads the event from standard input.",
  "  --wait     when the session is closed: try again for this many seconds (at most 900).",
  "  The peerlink server stores nothing. A closed session gets nothing, and this command says so.",
].join("\n");

class Usage extends Error {}

function parse(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const m = /^--(url|key|data|file|status|text|wait)(?:=(.*))?$/s.exec(args[i]!);
    if (!m) throw new Usage(`peerlink hook send does not know "${args[i]}".`);
    const v = m[2] ?? args[++i];
    if (v === undefined) throw new Usage(`--${m[1]} needs a value.`);
    out[m[1]!] = v;
  }
  return out;
}

/** The answer of the peerlink server for one try. */
interface Reply {
  status: number;
  body: { ok?: unknown; accepted?: unknown; duplicate?: unknown; ignored?: unknown; message?: unknown; error?: unknown };
}

const words = (v: unknown): string => (typeof v === "string" ? v.replace(/[^\x20-\x7e]/g, " ").slice(0, 300) : "");

/** `args`: what stands after "peerlink hook". Returns the exit code. */
export async function hookSendMain(args: string[], io: SendIo = realIo()): Promise<number> {
  if (args[0] !== "send") {
    io.err(USE);
    return 2;
  }
  try {
    return await send(parse(args.slice(1)), io);
  } catch (e) {
    if (!(e instanceof Usage)) throw e;
    io.err(`Nothing was sent: ${e.message}\n\n${USE}`);
    return 2;
  }
}

async function send(a: Record<string, string>, io: SendIo): Promise<number> {
  const url = (a.url ?? io.env.PEERLINK_HOOK_URL ?? "").trim();
  const keyText = (a.key ?? io.env.PEERLINK_HOOK_KEY ?? "").trim();
  const secret = io.env.PEERLINK_HOOK_SECRET ?? "";
  let where: URL;
  try {
    where = new URL(url);
  } catch {
    throw new Usage("the address of the webhook is missing (PEERLINK_HOOK_URL).");
  }
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(where.hostname);
  if (!/^\/h\/[A-Za-z0-9_-]{22}\/?$/.test(where.pathname) || where.search || where.hash || (where.protocol !== "https:" && !(where.protocol === "http:" && local)))
    throw new Usage("the address of the webhook is not complete (PEERLINK_HOOK_URL): it looks like https://<server>/h/<22 characters>.");
  let key: Uint8Array;
  try {
    key = fromB64(keyText);
  } catch {
    key = new Uint8Array();
  }
  if (key.length !== 32) throw new Usage("the public key of the webhook's owner is missing or not complete (PEERLINK_HOOK_KEY).");
  const wait = a.wait === undefined ? 0 : Number(a.wait);
  if (!Number.isFinite(wait) || wait < 0 || wait > 900) throw new Usage("--wait takes a number of seconds, at most 900.");

  const status = a.status ?? io.env.PEERLINK_HOOK_STATUS;
  const note = a.text ?? io.env.PEERLINK_HOOK_TEXT;
  const text = a.data !== undefined ? (a.data === "-" ? await io.stdin() : a.data) : status !== undefined || note !== undefined ? JSON.stringify({ ...(status !== undefined ? { status } : {}), ...(note !== undefined ? { text: note } : {}) }) : "{}";
  if (Buffer.byteLength(text) > SEALED_TEXT_MAX) throw new Usage(`the event is too long: at most ${SEALED_TEXT_MAX / 1024} KB of text. Send a long text as a file: --file <path>`);

  let file: { name: string; bytes: Uint8Array } | null = null;
  if (a.file !== undefined) {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await fs.readFile(a.file));
    } catch {
      throw new Usage(`the file ${a.file} cannot be read.`);
    }
    if (!bytes.length) throw new Usage(`the file ${a.file} is empty.`);
    if (bytes.length > MAX_FILE) throw new Usage(`the file ${a.file} is too big: a file can be at most 10 MB.`);
    file = { name: path.basename(a.file), bytes };
  }

  const github = !secret && io.env.ACTIONS_ID_TOKEN_REQUEST_URL && io.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ? { url: io.env.ACTIONS_ID_TOKEN_REQUEST_URL, token: io.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN } : null;
  if (!secret && !github)
    throw new Usage("no proof of who sends. In a script: put the signing secret of the webhook into PEERLINK_HOOK_SECRET. In GitHub Actions: give the job `permissions: id-token: write`.");

  // One id for all tries: an event that arrived, and whose answer was lost, arrives one time.
  const id = toB64url(new Uint8Array(randomBytes(16)));
  const about = file ? { file: { name: file.name, size: file.bytes.length, sha256: sha256Hex(file.bytes) } } : {};
  const target = `${where.origin}${where.pathname.replace(/\/$/, "")}`;
  const end = io.now() + wait * 1000;
  for (;;) {
    const base = { id, ts: Math.floor(io.now() / 1000), text, ...about };
    let reply: Reply | string;
    try {
      const proof: SealedHead["proof"] = github ? { kind: "github", token: await githubToken(github, audienceOf(target, base), io) } : { kind: "hmac", mac: macOf(secret, base) };
      const body = await sealEvent({ v: 1, ...base, proof }, file?.bytes ?? null, key);
      const r = await io.fetch(file ? `${target}?file=sealed` : target, { method: "POST", headers: { "content-type": SEALED_TYPE, "user-agent": "peerlink-hook-send" }, body: body as Uint8Array<ArrayBuffer>, signal: AbortSignal.timeout(60_000) });
      reply = { status: r.status, body: ((await r.json().catch(() => ({}))) ?? {}) as Reply["body"] };
    } catch (e) {
      reply = e instanceof GithubTokenError ? e.message : `the peerlink server cannot be reached (${where.host})`;
    }
    if (typeof reply !== "string" && reply.status === 200 && reply.body.ok === true && reply.body.accepted !== false) {
      io.out(reply.body.duplicate === true ? "Sent: the session had this event already." : reply.body.ignored === true ? `Sent. The session did not wake up: ${words(reply.body.message) || "it takes no event of this kind"}.` : `Sent: the session has the event${file ? ` and the file ${file.name}` : ""}.`);
      return 0;
    }
    // Only "closed" and "no answer" can change by themselves: everything else would fail the same way again.
    const again = typeof reply === "string" ? !reply.startsWith("GitHub") : reply.status === 503 || reply.status === 429;
    if (again && io.now() + TRY_EVERY_MS <= end) {
      await io.sleep(TRY_EVERY_MS);
      continue;
    }
    io.err(`Not sent: ${why(reply)}`);
    return 1;
  }
}

function why(reply: Reply | string): string {
  if (typeof reply === "string") return `${reply}.`;
  const said = words(reply.body.message);
  if (reply.status === 503 && reply.body.error === "session_closed") return "the session of this webhook is closed. Nothing was saved. Send it again when the session is open.";
  if (reply.status === 503 && reply.body.error === "no_answer") return "the session of this webhook did not answer in time. It is not known if it has the event. If you send it again, it arrives one time.";
  if (reply.status === 401) return `the session did not accept the proof of the sender (${said || "bad signature"}). Check the secret, the key and the address: they must be the ones that peerlink showed for this webhook.`;
  if (reply.status === 404) return "no webhook has this address (it was stopped, or the address is not complete).";
  if (reply.status === 410) return "this webhook was turned off, because it got too many events.";
  if (reply.status === 429) return `too many events for now${said ? ` (${said})` : ""}. Try again later.`;
  return `${said || "the peerlink server refused it"} (HTTP ${reply.status}).`;
}

class GithubTokenError extends Error {}

/** The identity token of this GitHub Actions run, made for one audience (docs.github.com/actions/reference/security/oidc). */
async function githubToken(g: { url: string; token: string }, audience: string, io: SendIo): Promise<string> {
  let value: unknown;
  try {
    const r = await io.fetch(`${g.url}&audience=${encodeURIComponent(audience)}`, { headers: { authorization: `bearer ${g.token}` }, signal: AbortSignal.timeout(20_000) });
    value = r.ok ? ((await r.json()) as { value?: unknown }).value : undefined;
  } catch {
    value = undefined;
  }
  if (typeof value !== "string" || !value) throw new GithubTokenError("GitHub gave no identity token for this run. The job needs `permissions: id-token: write`, and a pull request from a fork gets none");
  return value;
}
