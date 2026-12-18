// The relay with a mail company and a DNS that live in its own memory, for the tests of the peerlink client: a real
// helper joins an org at a real local relay, and no real mail is ever sent and no name is ever looked up. The mails of one
// address are at GET /__test/?to=<address> (test/outside.ts). Never a part of the deployed Worker.
import relay from "../src/index.ts";
import type { Env } from "../src/util.ts";
import { outside } from "./outside.ts";

export * from "../src/index.ts";

const real = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as RequestInfo, init);
  const host = new URL(req.url).hostname;
  return host === "api.resend.com" || host === "cloudflare-dns.com" ? outside(req) : real(input as RequestInfo, init);
}) as typeof fetch;

export default {
  async fetch(req: Request<unknown, IncomingRequestCfProperties>, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/__test/")) return outside(new Request(`http://outside.test/${url.pathname.slice("/__test/".length)}${url.search}`));
    return relay.fetch(req, env, ctx);
  },
} satisfies ExportedHandler<Env>;
