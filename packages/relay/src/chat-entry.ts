// What the chat Worker (packages/chat) can do at the relay: a named entrypoint, reached through a service binding
// inside Cloudflare. It has no public route. Each call names one address by its hash; nothing here lists or looks up.
import { WorkerEntrypoint } from "cloudflare:workers";
import { sha256Hex, type Env } from "./util.ts";
import type { AppAuth, ReadResult } from "./mcp-door.ts";

const DOOR_ID = /^[A-Za-z0-9_-]{22}$/;

export class ChatDoor extends WorkerEntrypoint<Env> {
  /** The mailbox behind an address, or null. */
  private async find(id: string) {
    if (!DOOR_ID.test(id)) return null;
    const hash = await sha256Hex(id);
    const code = await this.env.DIRECTORY.getByName("global").getMcp(hash);
    return code ? { hash, box: this.env.MAILBOX.getByName(code) } : null;
  }

  private async need(id: string) {
    const d = await this.find(id);
    if (!d) throw new Error("not_found: this MCP address is not open");
    return d;
  }

  async exists(id: string): Promise<boolean> {
    const d = await this.find(id);
    return d !== null && (await d.box.mcpExists(d.hash));
  }

  async pairStart(id: string, a: { name: string; host: string; known: boolean; pagePk: string }): Promise<{ pair: string; number: number }> {
    const d = await this.need(id);
    return d.box.mcpPairStart(d.hash, a);
  }

  async pairState(id: string, pair: string): Promise<{ state: "open" | "no" | "yes"; app?: string; box?: string }> {
    const d = await this.need(id);
    return d.box.mcpPairState(d.hash, pair);
  }

  async boxPk(id: string, a: AppAuth): Promise<string> {
    const d = await this.need(id);
    return d.box.mcpBoxPk(d.hash, a);
  }

  async send(id: string, a: AppAuth, m: { id: string; dedupe: string; ciphertext: string }): Promise<{ id: string; repeated: boolean }> {
    const d = await this.need(id);
    return d.box.mcpSend(d.hash, a, m);
  }

  async read(id: string, a: AppAuth, msg: string | null): Promise<ReadResult | null> {
    const d = await this.need(id);
    return d.box.mcpRead(d.hash, a, msg);
  }

  async state(id: string, a: AppAuth): Promise<ReadResult["session"]> {
    const d = await this.need(id);
    return d.box.mcpState(d.hash, a);
  }
}
