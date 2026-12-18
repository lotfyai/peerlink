// Antigravity CLI: the start of a helper that slept (antigravity-sleep.ts).
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { LINE_MAX, input } from "./keep.ts";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

/** agy said hello to the sleeping server and has its answer. The real server hears the same hello, and its own answer goes nowhere. */
export class WokenTransport extends StdioServerTransport {
  private hello: { id?: unknown } | null;
  /** `swallow` false: the agent has no answer to its hello yet (a helper died before it answered): this one's answer goes out. */
  constructor(
    line: string,
    private swallow = true,
    private initialized = true,
  ) {
    super(input(), process.stdout, { maxBufferSize: LINE_MAX });
    this.hello = JSON.parse(line) as { id?: unknown };
  }
  override async start(): Promise<void> {
    const hello = this.hello as JSONRPCMessage;
    if (!this.swallow) this.hello = null;
    this.onmessage?.(hello);
    if (this.initialized) this.onmessage?.({ jsonrpc: "2.0", method: "notifications/initialized" });
    await super.start();
    input().resume();
  }
  override async send(m: JSONRPCMessage): Promise<void> {
    if (this.hello && !("method" in m) && "id" in m && m.id === this.hello.id) return void (this.hello = null);
    await super.send(m);
  }
}
