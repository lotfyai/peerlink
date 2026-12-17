// Antigravity CLI: the start of a helper that slept (antigravity-sleep.ts).
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

/** agy said hello to the sleeping server and has its answer. The real server hears the same hello, and its own answer goes nowhere. */
export class WokenTransport extends StdioServerTransport {
  private hello: { id?: unknown } | null;
  constructor(line: string) {
    super();
    this.hello = JSON.parse(line) as { id?: unknown };
  }
  override async start(): Promise<void> {
    this.onmessage?.(this.hello as JSONRPCMessage);
    this.onmessage?.({ jsonrpc: "2.0", method: "notifications/initialized" });
    await super.start();
    process.stdin.resume();
  }
  override async send(m: JSONRPCMessage): Promise<void> {
    if (this.hello && !("method" in m) && "id" in m && m.id === this.hello.id) return void (this.hello = null);
    await super.send(m);
  }
}
