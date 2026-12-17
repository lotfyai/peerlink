// Sign-up with a server that forgets, knows other keys, is older, or never answers. Unit tests: fetch is a stand-in.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { genBoxKeyPair, genSignKeyPair } from "@peerlink/protocol/sodium";
import { applyRotation, loadOrCreateIdentity, type Identity } from "../src/identity.ts";
import { RelayHttp } from "../src/relay-client.ts";

let dir: string;
let id: Identity;
let server: Server | null = null;
const calls: Array<{ path: string; body: Record<string, unknown> }> = [];

/** Answer each request with the function; what was asked is in `calls`. */
function answer(fn: (p: string, n: number) => { status?: number; body: Record<string, unknown> }): void {
  vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
    const p = new URL(url).pathname;
    calls.push({ path: p, body: init?.body ? JSON.parse(init.body) : {} });
    const r = fn(p, calls.filter((c) => c.path === p).length);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  });
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-http-"));
  process.env.PEERLINK_HOME = path.join(dir, ".peerlink");
  id = (await loadOrCreateIdentity({ relay: "https://relay.example.com" })).identity;
  calls.length = 0;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  delete process.env.PEERLINK_HOME;
  delete process.env.PEERLINK_TEST_HTTP_MS;
  server?.closeAllConnections();
  server?.close();
  server = null;
  await fs.rm(dir, { recursive: true, force: true });
});

const start = () => ({ body: { ok: true, code: id.code, challenge: "c", pow: 0 } });

describe("sign-up", () => {
  it("a forgotten challenge is asked again once; a second one is an error", async () => {
    const lost = { status: 401, body: { ok: false, error: "unauthorized", message: "unknown or expired challenge" } };
    answer((p, n) => (p === "/register" ? start() : n === 1 ? lost : { body: { ok: true, created: false } }));
    expect(await new RelayHttp(id.relay!, id).register()).toEqual({ created: false });
    expect(calls.map((c) => c.path)).toEqual(["/register", "/register/verify", "/register", "/register/verify"]);
    answer((p) => (p === "/register" ? start() : lost));
    await expect(new RelayHttp(id.relay!, id).register()).rejects.toThrow("unknown or expired challenge");
  });

  it("a server that did not know this code learns the saved contacts again (blocked ones as blocked)", async () => {
    answer((p) => (p === "/register" ? start() : { body: { ok: true, created: true, data: {} } }));
    await new RelayHttp(id.relay!, id).register([{ code: "pl-AAAA-AAAA" }, { code: "pl-BBBB-BBBB", blocked: true }]);
    expect(calls.filter((c) => c.path === "/op").map((c) => c.body)).toEqual([
      { op: "allow", args: { code: "pl-AAAA-AAAA" } },
      { op: "block", args: { code: "pl-BBBB-BBBB" } },
    ]);
    calls.length = 0;
    answer((p) => (p === "/register" ? start() : { body: { ok: true, created: false } }));
    await new RelayHttp(id.relay!, id).register([{ code: "pl-AAAA-AAAA" }]);
    expect(calls.some((c) => c.path === "/op")).toBe(false);
  });

  it("after a key change: the server that knows the new keys gives no new code; another server is refused with the reason", async () => {
    applyRotation(id, { sign: genSignKeyPair(), box: genBoxKeyPair() });
    const other = { body: { ok: true, code: "pl-ZZZZ-ZZZZ", challenge: "c", pow: 0 } };
    answer((p) => (p === "/register" ? other : { body: { ok: true, code: id.code, ...id.publicKeysB64 } }));
    expect(await new RelayHttp(id.relay!, id).register()).toEqual({ created: false });
    expect(calls.map((c) => c.path)).toEqual(["/register", `/keys/${id.code}`]);
    answer((p) => (p === "/register" ? other : { status: 404, body: { ok: false } }));
    await expect(new RelayHttp(id.relay!, id).register()).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("works only on the servers that knew it before its keys were changed") });
  });
});

describe("the server's answers", () => {
  it("an older server that does not know a request: says who must update", async () => {
    answer(() => ({ status: 400, body: { ok: false, error: "bad_request", message: "unknown op new_thing" } }));
    await expect(new RelayHttp(id.relay!, id).op("new_thing", {})).rejects.toThrow("the peerlink server (relay.example.com) is older than this peerlink");
  });

  it("a server that takes the request and never answers: an error, not an endless wait", async () => {
    server = createServer(() => {});
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    process.env.PEERLINK_TEST_HTTP_MS = "200";
    const http = new RelayHttp(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, id);
    await expect(http.register()).rejects.toThrow(/^fetch failed: the peerlink server \(127\.0\.0\.1:\d+\) did not answer/);
  });
});
