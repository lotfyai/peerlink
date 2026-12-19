// `peerlink hook send` (src/hook-send.ts): the sender that peerlink gives people for a script and for GitHub Actions. It
// seals the event for the owner's public key before anything leaves the computer, so a server in between sees sealed bytes
// only. Here the "server" is a function that keeps what it got, and hands it to a real helper check (src/hook-events.ts).
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openSealBox, toB64, utf8, type HookAnswerFrame } from "@peerlink/protocol";
import { genBoxKeyPair, sodiumReady, type KeyPair } from "@peerlink/protocol/sodium";
import { HookEvents } from "../src/hook-events.ts";
import { setLocalHook } from "../src/hook-local.ts";
import { hookSendMain, type SendIo } from "../src/hook-send.ts";
import { SEALED_TYPE, readOpened } from "../src/hook-sealed.ts";
import { fakeGithub, type FakeGithub } from "./fixtures/github-token.ts";

const SECRET = ["send", "signing", "secret", "1234567890"].join("-"); // fake; split so secret scanners skip it
const URL = "https://relay.test/h/AAAAAAAAAAAAAAAAAAAAAA";
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

let home: string;
let oldHome: string | undefined;
let kp: KeyPair;
let gh: FakeGithub;

interface Seen {
  url: string;
  type: string;
  body: Uint8Array;
}
/** A run of the command: what it printed, its exit code, and what left the computer. `server`: the answer for each try. */
async function run(args: string[], env: Record<string, string>, server: (req: Seen, n: number) => { status: number; body: unknown } | Error, more: { stdin?: string; github?: boolean } = {}) {
  const [out, err, seen, slept]: [string[], string[], Seen[], number[]] = [[], [], [], []];
  let now = Date.now();
  const io: SendIo = {
    env: { ...env, ...(more.github ? { ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.test/token?api-version=2", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-token" } : {}) },
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
    stdin: async () => more.stdin ?? "",
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
    },
    now: () => now,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith("https://actions.test/")) {
        // GitHub's own service in a job: it signs a token for the audience that the step asks for.
        expect(new Headers(init?.headers).get("authorization")).toBe("bearer runner-token");
        return new Response(JSON.stringify({ value: await gh.token(new globalThis.URL(u).searchParams.get("audience")!) }));
      }
      const req = { url: u, type: new Headers(init?.headers).get("content-type") ?? "", body: new Uint8Array(init?.body as Uint8Array) };
      seen.push(req);
      const r = server(req, seen.length);
      if (r instanceof Error) throw r;
      return new Response(JSON.stringify(r.body), { status: r.status });
    }) as typeof fetch,
  };
  return { code: await hookSendMain(args, io), out, err, seen, slept };
}
const ENV = () => ({ PEERLINK_HOOK_URL: URL, PEERLINK_HOOK_KEY: toB64(kp.pk), PEERLINK_HOOK_SECRET: SECRET });
const ok = () => ({ status: 200, body: { ok: true } });
const closed = () => ({ status: 503, body: { ok: false, error: "session_closed", message: "The session of this webhook is closed. Nothing was saved. Send it again when the session is open." } });

/** The owner's helper for the webhook `name`: what the session got, and a server that passes each request to it. */
function helper(name: string) {
  const given: string[] = [];
  const files: Array<{ name: string; path?: string }> = [];
  const events = new HookEvents({
    session: () => "s-send-0123456789ab",
    log: () => {},
    openSealed: async (b) => {
      try {
        return openSealBox(b, kp.pk, kp.sk);
      } catch {
        return null;
      }
    },
    filesOff: async () => false,
    maxFileBytes: () => 10_000_000,
    fileTaken: async (f) => void files.push(f),
    unknownHook: () => {},
    hasAgent: () => true,
    give: (_id, _hook, content) => (given.push(content), true),
  });
  const answers: HookAnswerFrame["r"][] = [];
  /** What the server does: it passes the bytes on, and turns the helper's answer into the answer for the sender. */
  const pass = async (req: Seen): Promise<{ status: number; body: unknown }> => {
    const a = await events.take({ t: "hook", n: "1", hook: name, at: Date.now(), headers: { "content-type": req.type }, bytes: req.body.length, parts: 1, ...(req.url.includes("?file=") ? { file: { name: "sealed" } } : {}) }, req.body);
    answers.push(a.r);
    // (As the helper's frame path does: the checked event goes into the session right after its answer, f25bbfbc.)
    queueMicrotask(async () => {
      for (const run of (events as unknown as { after: Array<() => Promise<void>> }).after.splice(0)) await run();
    });
    return a.r === "taken" ? { status: 200, body: { ok: true } } : a.r === "duplicate" ? { status: 200, body: { ok: true, duplicate: true } } : a.r === "false" ? { status: 401, body: { ok: false, error: "unauthorized", message: a.message } } : { status: 400, body: { ok: false, message: a.message } };
  };
  return { given, files, answers, pass };
}
/** `run`, with a server that is the helper. (The fake fetch is not async-aware: the helper answers before the reply is read.) */
async function through(h: ReturnType<typeof helper>, args: string[], env: Record<string, string>, more: { github?: boolean } = {}) {
  const replies = new Map<number, { status: number; body: unknown }>();
  const [out, err, seen]: [string[], string[], Seen[]] = [[], [], []];
  const io: SendIo = {
    env: { ...env, ...(more.github ? { ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.test/token?api-version=2", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-token" } : {}) },
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
    stdin: async () => "",
    sleep: async () => {},
    now: () => Date.now(),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith("https://actions.test/")) return new Response(JSON.stringify({ value: await gh.token(new globalThis.URL(u).searchParams.get("audience")!) }));
      const req = { url: u, type: new Headers(init?.headers).get("content-type") ?? "", body: new Uint8Array(init?.body as Uint8Array) };
      seen.push(req);
      const r = await h.pass(req);
      replies.set(seen.length, r);
      return new Response(JSON.stringify(r.body), { status: r.status });
    }) as typeof fetch,
  };
  return { code: await hookSendMain(args, io), out, err, seen };
}

beforeAll(async () => {
  await sodiumReady();
  kp = genBoxKeyPair();
  home = await fs.mkdtemp(path.join(os.tmpdir(), "pl-hook-send-"));
  oldHome = process.env.PEERLINK_HOME;
  process.env.PEERLINK_HOME = home;
  gh = await fakeGithub();
  await setLocalHook("deploy", { provider: "hmac-sha256", signing_secret: SECRET, session: "s-send-0123456789ab", instruction: "Tell me what happened.", header: "X-Signature", ts_header: "X-Timestamp" });
  await setLocalHook("ci", { provider: "github-actions", signing_secret: null, session: "s-send-0123456789ab", url: URL, actions: { repo: "sara/shop" } });
});
afterAll(async () => {
  gh.restore();
  if (oldHome === undefined) delete process.env.PEERLINK_HOME;
  else process.env.PEERLINK_HOME = oldHome;
  await fs.rm(home, { recursive: true, force: true });
});

describe("peerlink hook send, from a script", () => {
  it("the event is sealed before it leaves: the server gets sealed bytes only, and the owner's helper opens them and checks the sender", async () => {
    const h = helper("deploy");
    const r = await through(h, ["send", "--data", '{"event":"deploy","status":"failed","note":"ONLY-FOR-THE-SESSION"}'], ENV());
    expect([r.code, r.out, r.err]).toEqual([0, ["Sent: the session has the event."], []]);
    expect(r.seen).toHaveLength(1);
    expect(r.seen[0]!.url).toBe(URL);
    expect(r.seen[0]!.type).toBe(SEALED_TYPE);
    // What the server has: no text of the event, no secret, and nothing that says who signed.
    const wire = Buffer.from(r.seen[0]!.body).toString("latin1");
    for (const word of ["ONLY-FOR-THE-SESSION", "deploy", "failed", SECRET, "hmac", "proof"]) expect(wire.includes(word), word).toBe(false);
    // Only the owner's key opens it.
    const other = genBoxKeyPair();
    expect(() => openSealBox(r.seen[0]!.body, other.pk, other.sk)).toThrow();
    expect(readOpened(openSealBox(r.seen[0]!.body, kp.pk, kp.sk))!.head).toMatchObject({ v: 1, text: '{"event":"deploy","status":"failed","note":"ONLY-FOR-THE-SESSION"}', proof: { kind: "hmac" } });
    expect(h.answers).toEqual(["taken"]);
    // (The event goes into the session right after the answer "taken": f25bbfbc.)
    await vi.waitFor(() => expect(h.given).toHaveLength(1));
    expect(h.given[0]).toContain("ONLY-FOR-THE-SESSION");
    expect(h.given[0]).toContain("Owner instruction: Tell me what happened.");
  });

  it("a file goes the same way, byte for byte: its name and its content are sealed, and the helper checks the sender's SHA-256 before it saves", async () => {
    const h = helper("deploy");
    const file = path.join(home, "report.md");
    const text = "# 1 failed\nFILE-ONLY-FOR-THE-SESSION\n";
    await fs.writeFile(file, text);
    const r = await through(h, ["send", "--file", file, "--data", '{"status":"failed"}'], ENV());
    expect([r.code, r.out]).toEqual([0, ["Sent: the session has the event and the file report.md."]]);
    expect(r.seen[0]!.url).toBe(`${URL}?file=sealed`);
    const wire = Buffer.from(r.seen[0]!.body).toString("latin1");
    for (const word of ["report.md", "FILE-ONLY-FOR-THE-SESSION", "1 failed"]) expect(wire.includes(word), word).toBe(false);
    const opened = readOpened(openSealBox(r.seen[0]!.body, kp.pk, kp.sk))!;
    expect(opened.head.file).toEqual({ name: "report.md", size: Buffer.byteLength(text), sha256: sha(utf8(text)) });
    expect(h.files).toHaveLength(1);
    expect(await fs.readFile(h.files[0]!.path!, "utf8")).toBe(text);
    // (The event goes into the session right after the answer "taken": f25bbfbc.)
    await vi.waitFor(() => expect(h.given).toHaveLength(1));
    expect(h.given[0]).toMatch(/File: report\.md \(\d+ bytes, text\), from the webhook "deploy"/);
  });

  it("a closed session: the command says that nothing was sent, and exits with 1; with --wait it tries again, with the same event id", async () => {
    const one = await run(["send", "--data", "{}"], ENV(), closed);
    expect([one.code, one.out, one.seen.length]).toEqual([1, [], 1]);
    expect(one.err).toEqual(["Not sent: the session of this webhook is closed. Nothing was saved."]);
    // The session opens after half a minute.
    const waited = await run(["send", "--data", "{}", "--wait", "300"], ENV(), (_req, n) => (n < 3 ? closed() : ok()));
    expect([waited.code, waited.out, waited.seen.length, waited.slept]).toEqual([0, ["Sent: the session has the event."], 3, [15_000, 15_000]]);
    const ids = waited.seen.map((s) => readOpened(openSealBox(s.body, kp.pk, kp.sk))!.head.id);
    expect(new Set(ids).size).toBe(1);
    // It stays closed: the tries end with the time.
    const never = await run(["send", "--data", "{}", "--wait", "40"], ENV(), closed);
    expect([never.code, never.seen.length, never.slept]).toEqual([1, 3, [15_000, 15_000]]);
    expect(never.err[0]).toMatch(/^Not sent: the session of this webhook is closed\./);
  });

  it("what the session's helper refuses is told one time, and not tried again: a wrong secret, a webhook that is gone", async () => {
    const h = helper("deploy");
    const wrong = await through(h, ["send", "--data", "{}", "--wait", "300"], { ...ENV(), PEERLINK_HOOK_SECRET: "another-secret-0123456789" });
    expect([wrong.code, wrong.seen.length, h.answers]).toEqual([1, 1, ["false"]]);
    expect(wrong.err).toEqual(["Not sent: the session refused the proof (bad signature).\n  Use the secret, key and URL that peerlink showed for this webhook."]);
    expect(h.given).toEqual([]);
    const gone = await run(["send", "--data", "{}", "--wait", "300"], ENV(), () => ({ status: 404, body: { ok: false, error: "not_found" } }));
    expect([gone.code, gone.seen.length, gone.err]).toEqual([1, 1, ["Not sent: no webhook has this address (stopped, or not complete)."]]);
    const down = await run(["send", "--data", "{}"], ENV(), () => new Error("fetch failed"));
    expect([down.code, down.err]).toEqual([1, ["Not sent: the peerlink server cannot be reached (relay.test)."]]);
    const dup = await run(["send", "--data", "{}"], ENV(), () => ({ status: 200, body: { ok: true, duplicate: true } }));
    expect([dup.code, dup.out]).toEqual([0, ["Sent: the session had this event already."]]);
    const lost = await run(["send", "--data", "{}"], ENV(), () => ({ status: 200, body: { ok: true, accepted: false, message: "The session of this webhook is closed." } }));
    expect(lost.code).toBe(1);
  });

  it("wrong use sends nothing and says what is missing: no address, no key, no proof, a file that is not there, plain http to another computer", async () => {
    const never = () => {
      throw new Error("something was sent");
    };
    const cases: Array<[string[], Record<string, string>, RegExp]> = [
      [["send"], { ...ENV(), PEERLINK_HOOK_URL: "" }, /the address of the webhook is missing \(PEERLINK_HOOK_URL\)/],
      [["send"], { ...ENV(), PEERLINK_HOOK_URL: "https://relay.test/h/short" }, /the address of the webhook is not complete/],
      [["send"], { ...ENV(), PEERLINK_HOOK_URL: URL.replace("https:", "http:") }, /the address of the webhook is not complete/],
      [["send"], { ...ENV(), PEERLINK_HOOK_KEY: "abc" }, /the public key of the webhook's owner is missing or not complete \(PEERLINK_HOOK_KEY\)/],
      [["send"], { ...ENV(), PEERLINK_HOOK_SECRET: "" }, /no proof of who sends\.\n {2}Set PEERLINK_HOOK_SECRET, or in GitHub Actions: permissions: id-token: write/],
      [["send", "--file", path.join(home, "not-there.md")], ENV(), /cannot be read/],
      [["send", "--secret", "x"], ENV(), /does not know "--secret"/],
      [["send", "--wait", "5000"], ENV(), /--wait takes a number of seconds, at most 900/],
    ];
    for (const [args, env, why] of cases) {
      const r = await run(args, env, never);
      expect([r.code, r.seen.length], String(why)).toEqual([2, 0]);
      expect(r.err[0], String(why)).toMatch(/^Nothing was sent: /);
      expect(r.err[0]).toMatch(why);
    }
    expect((await run(["nonsense"], ENV(), never)).code).toBe(2);
    // The secret never stands in the arguments (other users of a computer can read them): only in the environment.
    expect((await run(["send", "--data", "-"], ENV(), ok, { stdin: '{"from":"stdin"}' })).code).toBe(0);
  });
});

describe("peerlink hook send, in a step of GitHub Actions", () => {
  it("no secret: GitHub's token for this address and this one event is sealed with the event, and the helper checks the repository", async () => {
    const h = helper("ci");
    const { PEERLINK_HOOK_SECRET: _none, ...env } = ENV();
    const r = await through(h, ["send", "--wait", "300"], { ...env, PEERLINK_HOOK_STATUS: "failure", PEERLINK_HOOK_TEXT: "ACTIONS-ONLY-FOR-THE-SESSION" }, { github: true });
    expect([r.code, r.out]).toEqual([0, ["Sent: the session has the event."]]);
    const wire = Buffer.from(r.seen[0]!.body).toString("latin1");
    for (const word of ["ACTIONS-ONLY-FOR-THE-SESSION", "failure", "eyJ", "Sara/Shop"]) expect(wire.includes(word), word).toBe(false);
    expect(h.answers).toEqual(["taken"]);
    // (The event goes into the session right after the answer "taken": f25bbfbc.)
    await vi.waitFor(() => expect(h.given).toHaveLength(1));
    expect(h.given[0]).toContain('"repository": "Sara/Shop"');
    expect(h.given[0]).toContain('"status": "failure"');
    expect(h.given[0]).toContain("ACTIONS-ONLY-FOR-THE-SESSION");
  });

  it("a job with no token from GitHub (no permission, or a pull request from a fork): nothing is sent, and the log says why", async () => {
    const { PEERLINK_HOOK_SECRET: _none, ...env } = ENV();
    const io = await run(["send", "--wait", "300"], env, ok);
    expect(io.code).toBe(2);
    const [out, err]: [string[], string[]] = [[], []];
    const code = await hookSendMain(["send", "--wait", "300"], {
      env: { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.test/token?api-version=2", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-token" },
      out: (l) => void out.push(l),
      err: (l) => void err.push(l),
      stdin: async () => "",
      sleep: async () => {},
      now: () => Date.now(),
      fetch: (async () => new Response("{}", { status: 403 })) as typeof fetch,
    });
    expect([code, out]).toEqual([1, []]);
    expect(err).toEqual(["Not sent: GitHub gave no identity token for this run.\n  Needs `permissions: id-token: write`. A pull request from a fork gets none."]);
  });
});
