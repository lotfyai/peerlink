// Load test of the relay: many simulated people with real keys, signed requests and WebSockets.
//
//   pnpm --filter @peerlink/relay load                          a local relay (workerd), 300 people
//   ... load -- --people 1000 --rate 100 --seconds 30           more
//   ... load -- --object-rps 40                                 each shared object does only 40 requests a second
//   ... load -- --url https://<a test relay> --people 2000      a relay made for this test (load/README.md); never the live one
//
// It prints the speed, p50/p95/p99, the errors, and how often each action calls a shared object.
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign as edSign, type KeyObject } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HDR_CODE, HDR_PASS, HDR_SIG, HDR_TIME, deriveCode, registerMessage, requestMessage, ulid, wsAuthMessage } from "@peerlink/protocol";

const arg = (name: string, d: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : d;
};
const PEOPLE = Math.floor(Number(arg("people", "300")) / 2) * 2;
const RATE = Number(arg("rate", "50"));
const SECONDS = Number(arg("seconds", "20"));
const HOOK_EVENTS = Number(arg("hook-events", String(PEOPLE * 2)));
const AT_ONCE = Number(arg("at-once", "50"));
const OBJECT_RPS = arg("object-rps", "0");
const SRC = path.dirname(fileURLToPath(import.meta.url));

let base = arg("url", "");
if (/(^|\.)peerlink-cli\.com/.test(base ? new URL(base).hostname : "")) throw new Error("This is the live relay. The load test never runs against it.");
const local = !base;
let stop = async () => {};
if (local) {
  const { unstable_dev } = createRequire(import.meta.url)("wrangler") as { unstable_dev: (p: string, o: object) => Promise<{ port: number; stop: () => Promise<void> }> };
  const w = await unstable_dev(path.join(SRC, "meter.ts"), {
    config: path.join(SRC, "wrangler.jsonc"),
    ip: "127.0.0.1",
    port: Number(arg("port", "8897")),
    inspectorPort: 0,
    persist: false,
    logLevel: "error",
    vars: { IP_HASH_KEY: randomBytes(16).toString("hex"), OBJECT_RPS, LIMITS: arg("limits", JSON.stringify({ powBits: 4 })) },
    experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
  });
  base = `http://127.0.0.1:${w.port}`;
  stop = () => w.stop();
}
const origin = new URL(base).origin;

interface Person {
  code: string;
  key: KeyObject;
  pub: { sign_pk: string; box_pk: string };
  ip: string;
  pass: string;
  session: string;
  ws: WebSocket | null;
  rid: number;
  wait: Map<string, (f: Frame) => void>;
  hook: string;
}
type Frame = Record<string, unknown> & { t: string };

const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest();
const raw = (k: KeyObject) => Buffer.from((k.export({ format: "jwk" }) as { x: string }).x, "base64url");
const signed = (p: Person, m: Uint8Array) => edSign(null, m, p.key).toString("base64");

function person(i: number): Person {
  const s = generateKeyPairSync("ed25519");
  const box = randomBytes(32);
  const pk = raw(s.publicKey);
  return {
    code: deriveCode({ sign: pk, box }), key: s.privateKey, pub: { sign_pk: pk.toString("base64"), box_pk: box.toString("base64") },
    ip: `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`, pass: "", session: `e${randomBytes(10).toString("hex").slice(0, 19)}`, ws: null, rid: 0, wait: new Map(), hook: "",
  };
}

async function http(p: Person, path_: string, body: string, headers: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const r = await fetch(base + path_, { method: "POST", body, headers: { "content-type": "application/json", "x-load-ip": p.ip, ...(p.pass ? { [HDR_PASS]: p.pass, [HDR_CODE]: p.code } : {}), ...headers }, signal: AbortSignal.timeout(30_000) });
  const t = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${t.slice(0, 120)}`);
  return JSON.parse(t) as Record<string, unknown>;
}
const op = (p: Person, name: string, args: object) => {
  const body = JSON.stringify({ op: name, args });
  const ts = Date.now();
  return http(p, "/op", body, { [HDR_CODE]: p.code, [HDR_TIME]: String(ts), [HDR_SIG]: signed(p, requestMessage("POST", origin, "/op", ts, sha(body).toString("hex"))) });
};

async function signUp(p: Person): Promise<void> {
  const c = (await http(p, "/register", JSON.stringify(p.pub))) as { challenge: string; pow: number };
  let nonce = 0;
  const zero = (b: Buffer) => b.readUInt32BE(0) >>> (32 - c.pow) === 0;
  if (c.pow) while (!zero(sha(`${c.challenge}:${nonce}`))) nonce += 1;
  const r = await http(p, "/register/verify", JSON.stringify({ code: p.code, challenge: c.challenge, nonce: String(nonce), sig: signed(p, registerMessage(origin, p.code, c.challenge)) }));
  p.pass = String(r.pass ?? "");
}

const arrived = new Map<string, (t: number) => void>();
function connect(p: Person): Promise<void> {
  return new Promise((ok, fail) => {
    const inst = randomBytes(3).toString("hex");
    const q = new URLSearchParams({ code: p.code, session: p.session, instance: inst, machine: "", folder: "", loadip: p.ip });
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws?${q}`);
    const late = setTimeout(() => (fail(new Error("login timeout")), ws.close()), 30_000);
    ws.onerror = () => (clearTimeout(late), fail(new Error("socket error")));
    ws.onclose = (e) => (clearTimeout(late), fail(new Error(`closed ${e.code} ${e.reason}`)));
    ws.onmessage = (e) => {
      const f = JSON.parse(String(e.data)) as Frame;
      if (f.t === "probe") ws.send(JSON.stringify({ t: "probe_ok", n: f.n }));
      else if (f.t === "challenge") ws.send(JSON.stringify({ t: "auth", sig: signed(p, wsAuthMessage(origin, p.code, `${p.session}~${inst}`, String(f.nonce))), last_seq: 0 }));
      else if (f.t === "ready") (clearTimeout(late), (p.ws = ws), ok());
      else if (f.t === "res") (p.wait.get(String(f.rid))?.(f), p.wait.delete(String(f.rid)));
      else if (f.t === "env") {
        ws.send(JSON.stringify({ t: "ack", seqs: [f.seq] }));
        const env = f.env as { id: string; kind: string; from: string };
        arrived.get(env.id)?.(performance.now());
        // As the real helper: three small receipts for each message (it came, the agent started, the agent is done).
        if (env.kind === "peer") for (const ms of [0, 1500, 4000]) setTimeout(() => void ask(p, "send", { env: envelope(p, env.from, "receipt", 200) }).catch(() => (errors.receipts = (errors.receipts ?? 0) + 1)), ms);
      }
    };
  });
}
function ask(p: Person, name: string, args: object): Promise<unknown> {
  return new Promise((ok, fail) => {
    if (p.ws?.readyState !== WebSocket.OPEN) return fail(new Error("not connected"));
    const rid = String(++p.rid);
    const late = setTimeout(() => (p.wait.delete(rid), fail(new Error(`${name}: no answer in 15 s`))), 15_000);
    p.wait.set(rid, (f) => (clearTimeout(late), f.ok ? ok(f.data) : fail(new Error(`${String(f.error)}: ${String(f.message)}`))));
    p.ws.send(JSON.stringify({ t: "req", rid, op: name, args }));
  });
}
const envelope = (from: Person, to: string, kind: "peer" | "receipt", bytes: number, session: string | null = null) => ({ v: 1, id: ulid(), kind, from: from.code, to, session, hop: 0, ts: Date.now(), nonce: randomBytes(24).toString("base64"), ciphertext: randomBytes(bytes).toString("base64") });

// ---------------------------------------------------------------- the numbers

const errors: Record<string, number> = {};
const pct = (a: number[], q: number) => (a.length ? a[Math.min(a.length - 1, Math.floor(a.length * q))]! : NaN);
const meter = async () => (local || process.argv.includes("--meter") ? ((await (await fetch(`${base}/__load?reset`)).json()) as { calls: Record<string, number>; rows: Record<string, number>; waitedMs: number; refused: number }) : null);

async function phase(name: string, what: string, jobs: Array<() => Promise<unknown>>, o: { atOnce?: number; every?: number; settleMs?: number } = {}): Promise<void> {
  await meter();
  const times: number[] = [];
  const why = new Map<string, number>();
  const t0 = performance.now();
  const one = async (j: () => Promise<unknown>) => {
    const t = performance.now();
    try {
      const at = await j();
      times.push((typeof at === "number" ? at : performance.now()) - t);
    } catch (e) {
      const m = (e as Error).message.slice(0, 90);
      why.set(m, (why.get(m) ?? 0) + 1);
    }
  };
  if (o.every) {
    const running: Array<Promise<void>> = [];
    for (let i = 0; i < jobs.length; i++) {
      const due = t0 + i * o.every;
      if (due > performance.now()) await new Promise((r) => setTimeout(r, due - performance.now()));
      running.push(one(jobs[i]!));
    }
    await Promise.all(running);
  } else {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(o.atOnce ?? AT_ONCE, jobs.length) }, async () => {
      while (i < jobs.length) await one(jobs[i++]!);
    }));
  }
  const s = (performance.now() - t0) / 1000;
  await new Promise((r) => setTimeout(r, o.settleMs ?? 6000));
  const m = await meter();
  times.sort((a, b) => a - b);
  const n = jobs.length;
  console.log(`\n${name}: ${n} ${what} in ${s.toFixed(1)} s (${(n / s).toFixed(0)}/s), p50 ${pct(times, 0.5).toFixed(0)} ms, p95 ${pct(times, 0.95).toFixed(0)} ms, p99 ${pct(times, 0.99).toFixed(0)} ms, errors ${n - times.length}`);
  for (const [w, k] of why) console.log(`    ${k} x ${w}`);
  if (!m) return;
  const shared = new Map<string, { n: number; by: Map<string, number> }>();
  let boxes = 0;
  for (const [k, c] of Object.entries(m.calls)) {
    const [kind, obj, method] = k.split(" ") as [string, string, string | undefined];
    if (kind === "MAILBOX") boxes += c;
    else {
      const e = shared.get(obj) ?? { n: 0, by: new Map() };
      e.n += c;
      e.by.set(method!, (e.by.get(method!) ?? 0) + c);
      shared.set(obj, e);
    }
  }
  const all = [...shared.values()].reduce((x, y) => x + y.n, 0);
  const top = [...shared].sort((a, b) => b[1].n - a[1].n)[0];
  console.log(`    for each: ${(boxes / n).toFixed(2)} calls to people's own objects, ${(all / n).toFixed(2)} to shared objects (${shared.size} of them), rows written ${(((m.rows.mailboxes ?? 0) + (m.rows.directory ?? 0)) / n).toFixed(1)}`);
  if (top) console.log(`    the busiest shared object: "${top[0]}", ${(top[1].n / n).toFixed(3)} calls for each (${[...top[1].by].map(([a, b]) => `${a} ${b}`).join(", ")})`);
  if (m.waitedMs || m.refused) console.log(`    waited for a shared object: ${(m.waitedMs / 1000).toFixed(0)} s in all; refused by it: ${m.refused}`);
}

const people = Array.from({ length: PEOPLE }, (_, i) => person(i + 1));
const pairs = Array.from({ length: PEOPLE / 2 }, (_, i) => [people[2 * i]!, people[2 * i + 1]!] as const);
const letters = (i: number) => `${[0, 1, 2, 3].map((k) => "bdfgkmprtz"[Math.floor(i / 10 ** k) % 10]).join("a")}ok`;
try {
  console.log(`${PEOPLE} people, ${RATE} messages a second for ${SECONDS} s, ${local ? "a local relay" : base}${Number(OBJECT_RPS) ? `, each shared object does ${OBJECT_RPS} requests a second` : ""}`);
  if (local || process.argv.includes("--meter")) await fetch(`${base}/__load/warm`).then((r) => r.text());
  await phase("Sign-up", "people", people.map((p) => () => signUp(p)));
  await phase("Login", "sessions", people.map((p) => () => connect(p)));
  await phase("Username", "names", people.map((p, i) => () => op(p, "username_claim", { name: letters(i) })));
  await phase("Invite and accept", "pairs", pairs.map(([a, b]) => async () => {
    const inv = (await ask(a, "create_invite", { payload: "sealed", expires_in_hours: 1 })) as { token: string };
    await ask(b, "accept_invite", { token: inv.token, relay: base, payload: "sealed" });
    for (const [x, y] of [[a, b], [b, a]] as const) await ask(x, "set_shares", { session: x.session, codes: [y.code] });
  }));
  let k = 0;
  await phase("Messages", "messages (with 3 receipts each)", Array.from({ length: RATE * SECONDS }, () => () => {
    const [a, b] = pairs[k++ % pairs.length]!;
    const [x, y] = k % 2 ? [a, b] : [b, a];
    const env = envelope(x, y.code, "peer", 1200, y.session);
    return new Promise<number>((ok, fail) => {
      const late = setTimeout(() => (arrived.delete(env.id), fail(new Error("did not arrive in 15 s"))), 15_000);
      arrived.set(env.id, (t) => (clearTimeout(late), arrived.delete(env.id), ok(t)));
      ask(x, "send", { env }).catch((e: Error) => (clearTimeout(late), arrived.delete(env.id), fail(e)));
    });
  }), { every: 1000 / RATE, settleMs: 12_000 });
  for (const p of people) {
    if (p.ws) p.ws.onclose = null;
    p.ws?.close(1000, "bye");
    p.ws = null;
  }
  await new Promise((r) => setTimeout(r, 1500));
  // As the real helper: when the connection fails, again after a random wait.
  let second = 0;
  await phase("Reconnect storm (all at the same moment)", "sessions", people.map((p) => async () => {
    for (let i = 0; ; i++) {
      try {
        return await connect(p);
      } catch (e) {
        if (i >= 4) throw e;
        second += 1;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** i * (0.5 + Math.random())));
      }
    }
  }), { atOnce: PEOPLE });
  if (second) console.log(`    ${second} connections needed another try (a Mac takes only 128 new connections at one moment)`);
  const secret = randomBytes(16).toString("hex");
  const hooked = people.slice(0, Math.min(PEOPLE, 100));
  await phase("Webhook made", "webhooks", hooked.map((p) => async () => void (p.hook = ((await ask(p, "create_hook", { name: "load", session: p.session, signing: "hmac-sha256", signing_secret: secret })) as { url_path: string }).url_path)));
  await phase("Webhook burst", "events", Array.from({ length: HOOK_EVENTS }, (_, i) => () => {
    const p = hooked[i % hooked.length]!;
    const ts = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ n: i, text: "build finished" });
    return http(p, p.hook, body, { "x-timestamp": ts, "x-signature": `sha256=${createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex")}` });
  }));
  if (Object.keys(errors).length) console.log(`\nother errors: ${JSON.stringify(errors)}`);
} finally {
  for (const p of people) p.ws?.close();
  await stop();
  process.exit(0);
}
