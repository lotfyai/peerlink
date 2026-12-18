// peerlink relay: Cloudflare Worker entry. Routes HTTP requests to the
// Mailbox (one per code) and Directory (global index) Durable Objects.
import {
  CHALLENGE_TTL_MS,
  HDR_CODE,
  HDR_PASS,
  HDR_SIG,
  HDR_TIME,
  deriveCode,
  isCode,
  keysFromB64,
  leadingZeroBits,
  normalizeCode,
  originOf,
  powInput,
  registerMessage,
  requestMessage,
  toB64,
} from "@peerlink/protocol";
import { Mailbox } from "./presence.ts";
import { Directory, powExtraBits } from "./directory.ts";
import { countKey, countRequest, countWorker, levelFor, refuseSocket } from "./budget.ts";
import { ALL, NEW_PEOPLE, STRANGERS, outsideStops, sentence, type Level } from "./month.ts";
import { again, keys as addresses, nets as networks } from "./shards.ts";
import { RelayError, countHash, errorResponse, goodPass, ipHash, json, limitsFromEnv, makeChallenge, networksOf, nextUtcDay, parseRelayError, passFor, readBodyLimited, readPass, readChallenge, sha256Hex, verifyEd25519, type Env } from "./util.ts";
import { fileRequest, hookHeaders, limitAnswer, type HookAnswer } from "./hooks.ts";
import { HookGate, sourceOf, type Source } from "./hook-gate.ts";

let limiterWarned = false;

/** Fails open (the exact limits live in the Durable Objects), but the operator's log says it, once per isolate. */
async function limited(rl: RateLimit | undefined, key: string): Promise<boolean> {
  try {
    if (rl) return !(await rl.limit({ key })).success;
  } catch {
    /* reported below */
  }
  if (!limiterWarned) console.warn("the rate limiter (RL_IP, RL_CODE in wrangler.jsonc) is missing or failed: no limit per network or per code");
  limiterWarned = true;
  return false;
}

/** Hook secret hash -> owner code, cached per isolate for 60 s (revocation is also checked in the Mailbox). */
const hookCache = new Map<string, { code: string; t: number }>();
const HOOK_CACHE_MS = 60_000;
/** Addresses that are no webhook, for 60 s: the same made-up address again asks no directory object. */
const noHook = new Map<string, number>();
/** What this isolate learned about the senders of webhook requests (hook-gate.ts): what it can refuse alone costs no object. */
const hookGate = new HookGate();

/** A webhook answer as an HTTP answer. */
const hookJson = (a: HookAnswer): Response => json(a.body, a.status, a.headers ?? {});

/** A source as a daily hash: the mailbox keeps pauses under it, never the network itself. */
async function sourceId(env: Env, key: string): Promise<string> {
  try {
    return (await countHash(env, "hooksrc", key)).slice(0, 24);
  } catch {
    return (await sha256Hex(`hooksrc:${key}`)).slice(0, 24);
  }
}

/** What a provider may ask back when it checks a webhook URL: one plain token, never markup or a sentence. */
const CHALLENGE = /^[A-Za-z0-9._~+/=-]{1,200}$/;

export { Mailbox, Directory };
// For the chat Worker (packages/chat), through a service binding only.
export { ChatDoor } from "./chat-entry.ts";

const VERSION = "0.3.0";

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
async function signedOp(req: Request, url: URL, env: Env, op: string, argsOf: (body: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>): Promise<unknown> {
  const code = normalizeCode(req.headers.get(HDR_CODE) ?? "");
  const ts = Number(req.headers.get(HDR_TIME));
  const sig = req.headers.get(HDR_SIG) ?? "";
  if (!code || !sig || !Number.isFinite(ts)) throw new RelayError(401, "unauthorized", "missing signature headers");
  const { raw, data } = req.method === "GET" ? { raw: new Uint8Array(), data: {} } : await readJsonBody(req);
  const msg = requestMessage(req.method, originOf(url), url.pathname + url.search, ts, await sha256Hex(raw));
  try {
    return await mailbox(env, code).signedOp(code, toB64(msg), sig, ts, op, await argsOf(data));
  } catch (e) {
    // The address is part of what the client signs: behind a proxy that changes the host name, every signature fails.
    const r = parseRelayError(e);
    if (r.code === "unauthorized" && r.message === "bad signature") throw new RelayError(401, "unauthorized", `bad signature (this server was reached as ${originOf(url)}; clients must use exactly this address)`);
    throw e;
  }
}


export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    countWorker(env, ctx, "worker_requests");
    const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
    const nets = networksOf(ip);
    const net = nets[0]!;
    try {
      // Cheap checks first: unknown routes and bad methods never reach a Durable Object.
      // No invite page here: invite links open a static page on peerlink-cli.com, so a relay never
      // serves the page that holds the secret after "#".
      const known = /^\/(register(\/verify)?|ws|send|op|stats|invite(\/accept)?|keys\/[^/]+|h\/[A-Za-z0-9_-]{22}\/?|f\/[^/]+\/[A-Za-z0-9_-]{20,80})?$/.test(p);
      if (!known) {
        countWorker(env, ctx, "rejected_early");
        const message = p.startsWith("/h/") ? "this webhook URL is not complete: after /h/ it has exactly 22 characters. Copy the whole URL again" : "no such route";
        return json({ ok: false, error: "not_found", message }, 404);
      }
      const hookMatch = /^\/h\/([A-Za-z0-9_-]{22})\/?$/.exec(p);
      const hookHash = hookMatch ? await sha256Hex(hookMatch[1]!) : "";
      const cached = hookCache.get(hookHash);
      const knownHook = cached !== undefined && Date.now() - cached.t <= HOOK_CACHE_MS;
      // A webhook request: who sends it (hook-gate.ts). What this isolate already knows it can refuse comes first, before any
      // limit and any object: a source paused at this address, a network that the service does not publish (on a day with false
      // events), a person whose day is full, a closed session that this source floods.
      const hookSrc: Source | null = hookMatch ? sourceOf(ip, req.headers) : null;
      if (hookMatch && hookSrc && req.method === "POST") {
        const early = hookGate.before(hookHash, hookSrc);
        if (early) {
          const n = early.why === "closed" ? 0 : hookGate.tally(hookHash);
          const owner = hookGate.codeOf(hookHash);
          // (The person's line counts them: the first one at once, then each 25th. One call for 25 refusals.)
          if (n && owner) ctx.waitUntil(Promise.resolve(mailbox(env, owner).hookRefused(hookHash, n)).catch(() => {}));
          countWorker(env, ctx, "rejected_early");
          return hookJson(early.answer);
        }
      }
      const signed = req.headers.has(HDR_SIG) || p === "/ws";
      const codeKey = normalizeCode((p === "/ws" ? url.searchParams.get("code") : req.headers.get(HDR_CODE)) ?? "");
      // A pass tells a registered code from a made-up one. Thousands of registered people can share one address, so together
      // they have a much higher limit than unknown requests (each code still has its own, RL_CODE).
      const age = req.headers.has(HDR_PASS) ? await readPass(env, codeKey || null, req.headers.get(HDR_PASS)) : null;
      const passed = age !== null;
      const people = passed && !knownHook && env.RL_KNOWN !== undefined;
      // Every route but "/" counts per network, signed ones too: a fake signature header must not skip it.
      // A webhook URL that exists has its own budget for each source: one provider (GitHub) sends the events of many
      // people from the same few addresses, and one person's events must not stop the others; and somebody else who has
      // the address must not use up the budget of the real sender.
      // (A whole IPv6 /56 and /48 have their own limits: one customer can have thousands of /64 networks.)
      if (
        p !== "/" &&
        ((people ? await limited(env.RL_KNOWN, `ip:${net}`) : await limited(env.RL_IP, knownHook ? `hook:${hookHash}:${hookSrc!.key}` : `ip:${net}`)) ||
          (!people && !knownHook && nets[1] !== undefined && env.RL_IP56 !== undefined && (await limited(env.RL_IP56, `ip:${nets[1]}`))) ||
          (!people && !knownHook && nets[2] !== undefined && env.RL_IP48 !== undefined && (await limited(env.RL_IP48, `ip:${nets[2]}`))))
      ) {
        countWorker(env, ctx, "rate_limited");
        return json({ ok: false, error: "rate_limited", message: "too many requests from this network" }, 429, { "retry-after": "60" });
      }
      // Per code AND network, on the normalized code: requests that only name a code (before any
      // signature check) cannot use up that code's budget for its owner on another network.
      if (signed && codeKey && (await limited(env.RL_CODE, `code:${codeKey}:${net}`))) {
        countWorker(env, ctx, "rate_limited");
        return json({ ok: false, error: "rate_limited", message: "too many requests for this code" }, 429, { "retry-after": "60" });
      }

      // The whole day of this network, before any mailbox opens. A pass tells a registered code from a made-up one.
      const limits = limitsFromEnv(env);
      const signUp = p.startsWith("/register");
      if (p !== "/" && !knownHook) {
        const over = countRequest(env, ctx, ip, nets, passed || (signUp && limits.unknownRequestsPerDay === 0), limits);
        if (over) {
          countWorker(env, ctx, "rate_limited");
          const message =
            over === "unknown" && limits.unknownRequestsPerDay === 0
              ? "this peerlink server needs a newer peerlink. To update it, run in a terminal: npx -y peerlink-cli setup"
              : `this network sent too many requests to the peerlink server today. The limit ends at 00:00 UTC.${over === "unknown" ? " A newer peerlink has a higher limit: npx -y peerlink-cli setup" : ""}`;
          return json({ ok: false, error: "rate_limited", message }, 429, { "retry-after": String(Math.ceil((nextUtcDay() - Date.now()) / 1000)) });
        }
      }

      if (req.method === "GET" && p === "/") {
        return new Response(`peerlink relay ${VERSION}\nhttps://github.com/lotfyai/peerlink\n`, { headers: { "content-type": "text/plain; charset=utf-8" } });
      }

      // Near the end of the month (month.ts) the Worker answers alone, so a refused request costs no object. What closes or ends
      // something, and /stats, always goes on.
      const month = await levelFor(env, ctx);
      const refuse = (what: string, l: Level = month): Response =>
        json({ ok: false, error: "server_limit", message: sentence(what, l) }, 503, { "retry-after": String(Math.min(86_400, Math.max(60, Math.ceil((l.until - Date.now()) / 1000)))) });
      // One code in one day, before its mailbox opens: somebody can open connections again and again and never log in. The pass says
      // that it is this code, so nobody else can use up its number. (Without a pass: "unknown" above, for each network.)
      const codeMax = Math.ceil(limits.codeRequestsPerDay / (age === "young" && month.step >= STRANGERS ? 4 : 1));
      if (passed && countKey(env, ctx, "code", codeKey!, codeMax)) {
        countWorker(env, ctx, "rate_limited");
        if (p === "/ws" && req.headers.get("upgrade")?.toLowerCase() === "websocket") return refuseSocket("this computer made too many connections today; it starts again at 00:00 UTC");
        return json({ ok: false, error: "rate_limited", message: `this code sent too many requests today (${codeMax}). It starts again at 00:00 UTC` }, 429, { "retry-after": String(Math.ceil((nextUtcDay() - Date.now()) / 1000)) });
      }
      // The last part is for people who were here already.
      if (month.step >= NEW_PEOPLE && age === "young" && p === "/ws") return req.headers.get("upgrade")?.toLowerCase() === "websocket" ? refuseSocket() : refuse("new connections");
      if (month.step >= ALL && p === "/ws") return req.headers.get("upgrade")?.toLowerCase() === "websocket" ? refuseSocket() : refuse("new connections");
      // (Not /register/verify: that sign-up began before the step.)
      if (month.step >= NEW_PEOPLE && p === "/register" && !passed) return refuse("new people");
      const out = hookMatch && req.method === "POST" ? outsideStops(month) : null;
      if (out) return refuse("webhook events", out);
      if (month.step >= ALL && (p === "/send" || p.startsWith("/invite") || p.startsWith("/keys/") || (p.startsWith("/f/") && req.method === "PUT"))) return refuse("new messages");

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
        // No mailbox opens here: anybody can ask for a challenge for any keys. The same keys again (with their pass) cost no
        // work. A new code: the base work, and more on a network with many sign-ups today.
        const known = await goodPass(env, code, req.headers.get(HDR_PASS));
        const net = await ipHash(env, ip);
        const extra = known ? 0 : powExtraBits(await networks(env, net).codesToday(net).catch(() => 0), limits);
        const pow = known ? 0 : limits.powBits + extra;
        // More work needs more time: the challenge lives 60 s, doubled for each extra bit.
        const challenge = await makeChallenge(env, { code, sign_pk, box_pk, pow, exp: Date.now() + CHALLENGE_TTL_MS * 2 ** extra });
        return json({ ok: true, code, challenge, pow });
      }

      if (req.method === "POST" && p === "/register/verify") {
        const { data } = await readJsonBody(req, 4096);
        if (!isCode(data.code) || typeof data.challenge !== "string" || typeof data.sig !== "string") throw new RelayError(400, "bad_request", "need code, challenge, sig");
        const nonce = typeof data.nonce === "string" ? data.nonce.slice(0, 64) : "";
        // Everything that the Worker can check alone comes first: the relay's own challenge, the signature, the work.
        const c = await readChallenge(env, data.challenge);
        if (!c || c.code !== data.code) throw new RelayError(401, "unauthorized", "unknown or expired challenge");
        if (!(await verifyEd25519(c.sign_pk, data.sig, registerMessage(originOf(url), c.code, data.challenge)))) throw new RelayError(401, "unauthorized", "bad signature");
        const work = leadingZeroBits(new Uint8Array(await crypto.subtle.digest("SHA-256", powInput(data.challenge, nonce))));
        if (work < c.pow) throw new RelayError(401, "unauthorized", "proof of work missing or too weak");
        const r = await mailbox(env, c.code).registerFinish(c.code, c.sign_pk, c.box_pk, await ipHash(env, ip), work);
        const { since, ...answer } = r;
        return json({ ok: true, ...answer, pass: await passFor(env, c.code, since) });
      }

      if (req.method === "GET" && p === "/ws") {
        const code = normalizeCode(url.searchParams.get("code") ?? "");
        if (!code) return json({ ok: false, error: "bad_request", message: "need ?code=" }, 400);
        // The mailbox learns the network as a daily hash (for contact requests) and gives the pass at the login.
        const headers = new Headers(req.headers);
        headers.set("x-relay-net", await ipHash(env, ip).catch(() => ""));
        headers.set("x-relay-month", JSON.stringify(month));
        return mailbox(env, code).fetch(new Request(req, { headers }));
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
        const r = await signedOp(req, url, env, "send", async (b) => ({ env: b.env ?? b, net: await ipHash(env, ip).catch(() => "") }));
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

      if (hookMatch) {
        // Some providers open the URL with GET or HEAD before they save it.
        const check = req.method === "GET" || req.method === "HEAD";
        if (!check && req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405, { allow: "GET, HEAD, POST" });
        // (A file is bigger than an event: it is read only for a webhook that exists.)
        const file = check ? null : fileRequest(req, url);
        let body = check || file ? new Uint8Array() : await readBodyLimited(req, limits.maxHookBodyBytes);
        let hit = knownHook ? cached : undefined;
        if (!hit) {
          if ((noHook.get(hookHash) ?? 0) > Date.now()) return json({ ok: false, error: "not_found", message: "no webhook has this URL (it was turned off, or the URL is not complete)" }, 404);
          // (The one object that a new address costs: its line in the directory. This isolate keeps it for a minute.)
          const code = await again(async () => addresses(env, hookHash).getHook(hookHash));
          if (!code) {
            if (noHook.size > 5000) noHook.clear();
            noHook.set(hookHash, Date.now() + HOOK_CACHE_MS);
            return json({ ok: false, error: "not_found", message: "no webhook has this URL (it was turned off, or the URL is not complete)" }, 404);
          }
          hit = { code, t: Date.now() };
          if (hookCache.size > 5000) hookCache.clear();
          hookCache.set(hookHash, hit);
        }
        if (check) {
          if (req.method === "HEAD") return new Response(null, { headers: { "cache-control": "no-store" } });
          const challenge = url.searchParams.get("hub.challenge") ?? url.searchParams.get("challenge") ?? "";
          if (CHALLENGE.test(challenge)) return new Response(challenge, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
          return json({ ok: true, message: "this webhook URL works; send events with POST" });
        }
        // One source at one address in one day: every request counts here, also a false one and one for a closed session. It
        // is the number of that source only: other senders, and the person's other webhooks, go on.
        if (countKey(env, ctx, "hook", `${hookHash}|${hookSrc!.key}`, limits.hookRequestsPerDay)) {
          const n = hookGate.tally(hookHash);
          if (n) ctx.waitUntil(Promise.resolve(mailbox(env, hit.code).hookRefused(hookHash, n)).catch(() => {}));
          return hookJson(limitAnswer(hookGate.kindOf(hookHash) ?? "hmac-sha256", (nextUtcDay() - Date.now()) / 1000, "this network sent too many requests to this webhook today. It works again at 00:00 UTC. Nothing was delivered."));
        }
        countWorker(env, ctx, "outside");
        // The size limit, before anything is passed on (an event: read above; a file is bigger, and read only for a webhook that exists).
        if (file) body = await readBodyLimited(req, limits.maxFileBytes + 64 * 1024);
        const src = hookSrc!;
        const from = { id: await sourceId(env, src.key), wide: src.wide ? await sourceId(env, src.wide) : "", svcs: src.svcs };
        const { learn, ...answer } = await mailbox(env, hit.code).hookIn(hookHash, hookHeaders(req), body, file, from);
        if (learn) hookGate.after(hookHash, hit.code, src, learn, answer);
        return hookJson(answer);
      }

      if (req.method === "GET" && p === "/stats") {
        const r = await signedOp(req, url, env, "stats", () => ({}));
        return json({ ok: true, ...(r as object) });
      }

      if (req.method === "POST" && p === "/op") {
        const r = await signedOp(req, url, env, "_http", async (b) => ({ op: b.op, args: b.args, net: b.op === "username_claim" || b.op === "email_start" || b.op === "org_start" ? await ipHash(env, ip) : b.op === "send" ? await ipHash(env, ip).catch(() => "") : "" }));
        return json({ ok: true, data: r });
      }

      return json({ ok: false, error: "not_found", message: "no such route" }, 404);
    } catch (e) {
      // (For the operator: an object had too much work.)
      if (parseRelayError(e).code === "busy") countWorker(env, ctx, "busy");
      return errorResponse(e);
    }
  },
} satisfies ExportedHandler<Env>;
