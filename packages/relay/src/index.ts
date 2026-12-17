// peerlink relay: Cloudflare Worker entry. Routes HTTP requests to the
// Mailbox (one per code) and Directory (global index) Durable Objects.
import {
  HDR_CODE,
  HDR_SIG,
  HDR_TIME,
  deriveCode,
  isCode,
  keysFromB64,
  normalizeCode,
  originOf,
  requestMessage,
  toB64,
} from "@peerlink/protocol";
import { Mailbox } from "./presence.ts";
import { Directory } from "./directory.ts";
import { RelayError, errorResponse, ipHash, json, limitsFromEnv, networkOf, readBodyLimited, sha256Hex, utcDay, type Env } from "./util.ts";
import { hookHeaders } from "./hooks.ts";

/** Per-isolate request counters, sent to the Directory about once a minute. */
let counts: Record<string, number> = { worker_requests: 0, rejected_early: 0, rate_limited: 0 };
let lastFlush = Date.now();

function countAndMaybeFlush(env: Env, ctx: ExecutionContext): void {
  counts.worker_requests! += 1;
  // Isolates live long; flush once a minute, or after 100 requests.
  if (Date.now() - lastFlush < 60_000 && counts.worker_requests! < 100) return;
  lastFlush = Date.now();
  const deltas = { ...counts, do_requests: 1 };
  counts = { worker_requests: 0, rejected_early: 0, rate_limited: 0 };
  ctx.waitUntil(env.DIRECTORY.getByName("global").addCounters(utcDay(), deltas).catch(() => {}));
}

async function limited(rl: RateLimit | undefined, key: string): Promise<boolean> {
  if (!rl) return false;
  try {
    return !(await rl.limit({ key })).success;
  } catch {
    return false;
  }
}

/** Hook secret hash -> owner code, cached per isolate for 60 s (revocation is also checked in the Mailbox). */
const hookCache = new Map<string, { code: string; t: number }>();

export { Mailbox, Directory };

const VERSION = "0.2.5";

async function readJsonBody(req: Request, max = 128 * 1024): Promise<{ raw: Uint8Array; data: Record<string, unknown> }> {
  const raw = await readBodyLimited(req, max);
  try {
    const data = JSON.parse(new TextDecoder().decode(raw)) as unknown;
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    return { raw, data: data as Record<string, unknown> };
  } catch {
    throw new RelayError(400, "bad_request", "body must be a JSON object");
  }
}

function mailbox(env: Env, code: string) {
  return env.MAILBOX.getByName(code);
}

/** Verify a signed HTTP request inside the signer's Mailbox and run `op`. */
async function signedOp(req: Request, url: URL, env: Env, op: string, argsOf: (body: Record<string, unknown>) => Record<string, unknown>): Promise<unknown> {
  const code = normalizeCode(req.headers.get(HDR_CODE) ?? "");
  const ts = Number(req.headers.get(HDR_TIME));
  const sig = req.headers.get(HDR_SIG) ?? "";
  if (!code || !sig || !Number.isFinite(ts)) throw new RelayError(401, "unauthorized", "missing signature headers");
  const { raw, data } = req.method === "GET" ? { raw: new Uint8Array(), data: {} } : await readJsonBody(req);
  const msg = requestMessage(req.method, originOf(url), url.pathname + url.search, ts, await sha256Hex(raw));
  return mailbox(env, code).signedOp(code, toB64(msg), sig, ts, op, argsOf(data));
}


export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    countAndMaybeFlush(env, ctx);
    const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
    const net = networkOf(ip);
    try {
      // Cheap checks first: unknown routes and bad methods never reach a Durable Object.
      // No invite page here: invite links open a static page on peerlink-cli.com, so a relay never
      // serves the page that holds the secret after "#".
      const known = /^\/(register(\/verify)?|ws|send|op|stats|invite(\/accept)?|keys\/[^/]+|h\/[A-Za-z0-9_-]{22}|f\/[^/]+\/[A-Za-z0-9_-]{20,80})?$/.test(p);
      if (!known) {
        counts.rejected_early! += 1;
        return json({ ok: false, error: "not_found", message: "no such route" }, 404);
      }
      const signed = req.headers.has(HDR_SIG) || p === "/ws";
      // Every route but "/" counts per network, signed ones too: a fake signature header must not skip it.
      if (p !== "/" && (await limited(env.RL_IP, `ip:${net}`))) {
        counts.rate_limited! += 1;
        return json({ ok: false, error: "rate_limited", message: "too many requests from this network" }, 429, { "retry-after": "60" });
      }
      // Per code AND network, on the normalized code: requests that only name a code (before any
      // signature check) cannot use up that code's budget for its owner on another network.
      const codeKey = normalizeCode((p === "/ws" ? url.searchParams.get("code") : req.headers.get(HDR_CODE)) ?? "");
      if (signed && codeKey && (await limited(env.RL_CODE, `code:${codeKey}:${net}`))) {
        counts.rate_limited! += 1;
        return json({ ok: false, error: "rate_limited", message: "too many requests for this code" }, 429, { "retry-after": "60" });
      }

      if (req.method === "GET" && p === "/") {
        return new Response(`peerlink relay ${VERSION}\nhttps://github.com/lotfyai/peerlink\n`, { headers: { "content-type": "text/plain; charset=utf-8" } });
      }

      if (req.method === "POST" && p === "/register") {
        const { data } = await readJsonBody(req, 4096);
        const sign_pk = String(data.sign_pk ?? "");
        const box_pk = String(data.box_pk ?? "");
        let code: string;
        try {
          code = deriveCode(keysFromB64({ sign_pk, box_pk }));
        } catch {
          throw new RelayError(400, "bad_request", "sign_pk and box_pk must be base64 32-byte keys");
        }
        const { challenge, pow } = await mailbox(env, code).registerStart(code, sign_pk, box_pk, await ipHash(env, ip));
        return json({ ok: true, code, challenge, pow });
      }

      if (req.method === "POST" && p === "/register/verify") {
        const { data } = await readJsonBody(req, 4096);
        if (!isCode(data.code) || typeof data.challenge !== "string" || typeof data.sig !== "string") throw new RelayError(400, "bad_request", "need code, challenge, sig");
        const nonce = typeof data.nonce === "string" ? data.nonce.slice(0, 64) : "";
        const r = await mailbox(env, data.code).registerFinish(data.code, data.challenge, data.sig, originOf(url), nonce, await ipHash(env, ip));
        return json({ ok: true, ...r });
      }

      if (req.method === "GET" && p === "/ws") {
        const code = normalizeCode(url.searchParams.get("code") ?? "");
        if (!code) return json({ ok: false, error: "bad_request", message: "need ?code=" }, 400);
        return mailbox(env, code).fetch(req);
      }

      // Files: a token in the path authorizes one upload (its parts) or one download. Only ciphertext.
      const fileMatch = /^\/f\/([^/]+)\/([A-Za-z0-9_-]{20,80})$/.exec(p);
      if (fileMatch) {
        if (!env.FILES) throw new RelayError(501, "files_off", "this peerlink server does not store files");
        const code = normalizeCode(decodeURIComponent(fileMatch[1]!));
        if (!code) throw new RelayError(400, "bad_request", "bad code");
        const token = fileMatch[2]!;
        if (req.method === "PUT") {
          const part = Number(url.searchParams.get("part"));
          const len = Number(req.headers.get("content-length"));
          if (!Number.isInteger(len) || len <= 0 || !req.body) throw new RelayError(411, "length_required", "send the part with a Content-Length");
          const auth = await mailbox(env, code).filePartAuth(token, part, len);
          if (!auth) throw new RelayError(403, "forbidden", "this upload link is not valid for this part (wrong size, used up or expired)");
          const stored = await env.FILES.resumeMultipartUpload(auth.obj, auth.uploadId).uploadPart(part, req.body);
          await mailbox(env, code).filePartDone(token, part, stored.etag);
          return json({ ok: true, part });
        }
        if (req.method === "GET") {
          const auth = await mailbox(env, code).fileGetAuth(token);
          if (!auth) throw new RelayError(403, "forbidden", "this download link is not valid (it works one time, for 2 minutes)");
          const range = /^bytes=(\d+)-$/.exec(req.headers.get("range") ?? "");
          const offset = range ? Number(range[1]) : 0;
          if (offset >= auth.size) throw new RelayError(416, "bad_range", "the range starts after the end of the file");
          const obj = await env.FILES.get(auth.obj, offset ? { range: { offset } } : {});
          if (!obj) throw new RelayError(410, "gone", "this file is no longer on the peerlink server");
          return new Response(obj.body, {
            status: offset ? 206 : 200,
            headers: { "content-type": "application/octet-stream", "content-length": String(auth.size - offset), "cache-control": "no-store", ...(offset ? { "content-range": `bytes ${offset}-${auth.size - 1}/${auth.size}` } : {}) },
          });
        }
        throw new RelayError(405, "bad_request", "use PUT or GET");
      }

      const keysMatch = /^\/keys\/([^/]+)$/.exec(p);
      if (req.method === "GET" && keysMatch) {
        const code = normalizeCode(decodeURIComponent(keysMatch[1]!));
        if (!code) throw new RelayError(400, "bad_request", "bad code");
        const k = await mailbox(env, code).getKeys();
        if (!k) throw new RelayError(404, "unknown_code", "this code is not registered here");
        return json({ ok: true, ...k });
      }

      if (req.method === "POST" && p === "/send") {
        const r = await signedOp(req, url, env, "send", (b) => ({ env: b.env ?? b }));
        return json({ ok: true, ...(r as object) });
      }

      if (req.method === "POST" && p === "/invite") {
        const r = await signedOp(req, url, env, "create_invite", (b) => b);
        return json({ ok: true, ...(r as object) });
      }

      if (req.method === "POST" && p === "/invite/accept") {
        const r = await signedOp(req, url, env, "accept_invite", (b) => b);
        return json({ ok: true, ...(r as object) });
      }

      const hookMatch = /^\/h\/([A-Za-z0-9_-]{22})$/.exec(p);
      if (hookMatch) {
        if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405, { allow: "POST" });
        const body = await readBodyLimited(req, limitsFromEnv(env).maxHookBodyBytes);
        const hash = await sha256Hex(hookMatch[1]!);
        let hit = hookCache.get(hash);
        if (!hit || Date.now() - hit.t > 60_000) {
          const code = await env.DIRECTORY.getByName("global").getHook(hash);
          if (!code) return json({ ok: false, error: "not_found" }, 404);
          hit = { code, t: Date.now() };
          if (hookCache.size > 5000) hookCache.clear();
          hookCache.set(hash, hit);
        }
        const r = await mailbox(env, hit.code).hookIn(hash, hookHeaders(req), body);
        return json(r.body, r.status, r.status === 429 ? { "retry-after": "60" } : {});
      }

      if (req.method === "GET" && p === "/stats") {
        const r = await signedOp(req, url, env, "stats", () => ({}));
        return json({ ok: true, ...(r as object) });
      }

      if (req.method === "POST" && p === "/op") {
        const r = await signedOp(req, url, env, "_http", (b) => b);
        return json({ ok: true, data: r });
      }

      return json({ ok: false, error: "not_found", message: "no such route" }, 404);
    } catch (e) {
      return errorResponse(e);
    }
  },
} satisfies ExportedHandler<Env>;
