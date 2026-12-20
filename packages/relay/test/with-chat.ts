// The relay and the chat Worker (packages/chat) in one test server: the tests of peerlink itself connect a chat app to a
// real session. In production they are two Workers, and the chat Worker reaches ChatDoor through a service binding.
import chat from "../../chat/src/index.ts";
import type { Env as ChatEnv } from "../../chat/src/door.ts";
import { ChatDoor } from "../src/chat-entry.ts";
import relay from "../src/index.ts";
import type { Env } from "../src/util.ts";

export * from "../src/index.ts";

export default {
  async fetch(req: Request<unknown, IncomingRequestCfProperties>, env: Env & { OAUTH_KV: KVNamespace }, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    // (The relay's own file addresses begin with a code, "/f/pl-...".)
    if (!/^\/(?:m\/|s\/|mcp$|code$|f\/[A-Za-z0-9_-]{22}(?:\/|$)|authorize|oauth\/|\.well-known\/oauth)/.test(url.pathname)) return relay.fetch(req, env, ctx);
    const chatEnv = { OAUTH_KV: env.OAUTH_KV, ISSUER: url.origin, RELAY: new ChatDoor(ctx, env), WAIT_MS: (env as unknown as { CHAT_WAIT_MS?: string }).CHAT_WAIT_MS } as unknown as ChatEnv;
    return chat.fetch(req, chatEnv, ctx);
  },
} satisfies ExportedHandler<Env & { OAUTH_KV: KVNamespace }>;
