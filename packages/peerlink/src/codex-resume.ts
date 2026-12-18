// Codex: the start of a helper that slept (codex-sleeper.ts).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolResultSchema, type JSONRPCMessage, type RequestId } from "@modelcontextprotocol/sdk/types.js";
import { asleepAnswer, callElsewhere, conversationOf } from "./codex-sleeper.ts";
import { allEndpoints } from "./endpoints.ts";
import { homeFile, readJson } from "./fsutil.ts";
import { LINE_MAX, input } from "./keep.ts";
import { mcpDoorOf } from "./mcp-store.ts";
import { loadContacts } from "./store.ts";

/**
 * Codex, a helper for one window. Codex started this server while it slept, and got its answer to "initialize". The real server hears the same hello again,
 * and its own answer goes nowhere. (`lines`: the initialize line.)
 */
export class ResumedTransport extends StdioServerTransport {
  private hello: { id?: unknown } | null = null;
  /** `lines`: see above. `mine`: the conversation that this helper serves. */
  constructor(
    private lines: string[],
    private mine: () => string | null,
    /** Another conversation is in front in this window: a turn that still runs here reaches nobody through peerlink. */
    private away: () => boolean = () => false,
    /** false: the agent has no answer to its hello yet (a helper died before it answered). */
    private swallow = true,
    private initialized = true,
  ) {
    super(input(), process.stdout, { maxBufferSize: LINE_MAX });
  }
  override async start(): Promise<void> {
    // One Codex process with several windows: a call of another window's conversation goes to the helper that has it.
    const up = this.onmessage;
    this.onmessage = (m) => {
      const call = m as { id?: RequestId; method?: string; params?: Record<string, unknown> };
      const thread = call.method === "tools/call" ? conversationOf((call.params?._meta ?? {}) as Record<string, unknown>) : null;
      if (thread && thread === this.mine() && this.away()) return void super.send({ jsonrpc: "2.0", id: call.id!, result: asleepAnswer } as JSONRPCMessage);
      if (!thread || !this.mine() || thread === this.mine()) return up?.(m);
      void callElsewhere(call.params).then((result) => super.send({ jsonrpc: "2.0", id: call.id!, result } as JSONRPCMessage));
    };
    const first = this.lines[0];
    // Woken before Codex said hello: then it comes as usual.
    if (!first) return super.start();
    const hello = JSON.parse(first) as { id?: unknown };
    this.hello = this.swallow ? hello : null;
    this.onmessage?.(hello as JSONRPCMessage);
    if (this.initialized) this.onmessage?.({ jsonrpc: "2.0", method: "notifications/initialized" });
    await super.start();
    // The Node.js loop paused it while this server loaded.
    input().resume();
  }
  override async send(m: JSONRPCMessage): Promise<void> {
    if (this.hello && !("method" in m) && "id" in m && m.id === this.hello.id) return void (this.hello = null);
    await super.send(m);
  }
}

/** Tool calls from another window's sleeping helper (codex-sleep.ts): the same tools, through a second door to them. */
export function callsFromOtherWindow(server: () => McpServer): (call: unknown) => Promise<unknown> {
  let client: Promise<Client> | null = null;
  const open = async (): Promise<Client> => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server().connect(b);
    const c = new Client({ name: "codex", version: "0" });
    await c.connect(a);
    return c;
  };
  return async (call) => {
    const { name, arguments: args, _meta } = (call ?? {}) as { name?: unknown; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> };
    if (typeof name !== "string") return null;
    const { progressToken: _p, ...meta } = _meta ?? {};
    return (await (client ??= open())).request({ method: "tools/call", params: { name, arguments: args ?? {}, _meta: meta } }, CallToolResultSchema, { timeout: 600_000 });
  };
}

/** Can somebody reach this Codex conversation, because the person opened it before (a share, its chat link, a webhook)? */
export async function reachable(conv: string): Promise<boolean> {
  const e = (await allEndpoints()).find((x) => x.agent === "codex" && x.convs?.includes(conv));
  if (!e) return false;
  const blocked = new Set((await loadContacts()).filter((c) => c.blocked).map((c) => c.code));
  if (e.shares.some((code) => !blocked.has(code)) || (await mcpDoorOf(e.id))) return true;
  const hooks = (await readJson<{ hooks?: Record<string, { session?: unknown }> }>(homeFile("hooks.json")))?.hooks ?? {};
  return Object.values(hooks).some((h) => h.session === e.id);
}
