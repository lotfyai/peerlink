// What the chat Worker (packages/chat) can do at the relay: a named entrypoint, reached through a service binding
// inside Cloudflare. It has no public route. Each call names one address by its hash; nothing here lists or looks up.
import { WorkerEntrypoint } from "cloudflare:workers";
import { countKey, countWorker, levelFor } from "./budget.ts";
import { FILES, outsideStops, sentence } from "./month.ts";
import { again, keys as addresses } from "./shards.ts";
import { limitsFromEnv, sha256Hex, type Env } from "./util.ts";
import type { LinkInfo } from "./file-links.ts";
import type { AppAuth, DoorInfo, ReadResult } from "./mcp-door.ts";

/**
 * Address -> owner code, for 60 s in each isolate: an app that waits for an answer asks about every 3 seconds. An address that
 * was closed meanwhile opens nothing: the mailbox checks it each time.
 */
const known = new Map<string, { code: string; t: number }>();
const KNOWN_MS = 60_000;

/** The person of an address left in the last minute, and this isolate still has it in memory: the same as "no such address". */
const gone = (e: Error): null => {
  if (/^not_found/.test(e.message)) return null;
  throw e;
};

const DOOR_ID = /^[A-Za-z0-9_-]{22}$/;

export class ChatDoor extends WorkerEntrypoint<Env> {
  /** The mailbox behind an address, or null. */
  private async find(id: string) {
    if (!DOOR_ID.test(id)) return null;
    const hash = await sha256Hex(id);
    const hit = known.get(hash);
    let code = hit && Date.now() - hit.t < KNOWN_MS ? hit.code : null;
    if (!code) {
      code = await again(async () => addresses(this.env, hash).getMcp(hash));
      if (known.size > 5000) known.clear();
      if (code) known.set(hash, { code, t: Date.now() });
      else known.delete(hash);
    }
    // One address in one day: a connected app can ask for ever, and each question is a paid request.
    if (code && countKey(this.env, this.ctx, "chat", hash, limitsFromEnv(this.env).chatCallsPerDay)) throw new Error("rate_limited: this address got too many questions today");
    if (code) countWorker(this.env, this.ctx, "outside");
    return code ? { hash, box: this.env.MAILBOX.getByName(code) } : null;
  }

  private async need(id: string) {
    const d = await this.find(id);
    if (!d) throw new Error("not_found: this MCP address is not open");
    return d;
  }

  /** What the sign-in page shows. Null: no such address. */
  async look(id: string): Promise<DoorInfo | null> {
    const d = await this.find(id);
    return d ? d.box.mcpLook(d.hash).catch(gone) : null;
  }

  /** Near the end of the month nothing new comes from a chat app; what is there already can still be read. */
  private async monthAllows(what: "files" | "messages of chat apps"): Promise<void> {
    const l = await levelFor(this.env, this.ctx);
    const stops = what === "files" && l.step >= FILES ? l : outsideStops(l);
    if (stops) throw new Error(`server_limit: ${sentence(what, stops)}`);
  }

  async ownerPk(id: string): Promise<string> {
    const d = await this.need(id);
    return d.box.mcpOwnerPk(d.hash);
  }

  async letIn(id: string, a: { app: string; keyHash: string; name: string; host: string; known: boolean; box: string }): Promise<void> {
    const d = await this.need(id);
    await d.box.mcpConnect(d.hash, a);
  }

  async boxPk(id: string, a: AppAuth): Promise<string> {
    const d = await this.need(id);
    return d.box.mcpBoxPk(d.hash, a);
  }

  async send(id: string, a: AppAuth, m: { id: string; dedupe: string; ciphertext: string }): Promise<{ id: string; repeated: boolean }> {
    await this.monthAllows("messages of chat apps");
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

  // Links for one file (file-links.ts). A link is an id of the same form; it opens nothing but its own file.

  async fileOpen(id: string, a: AppAuth, m: { id: string; file: string; link: string; ciphertext: string }): Promise<{ until: number; maxBytes: number; closed: boolean }> {
    await this.monthAllows("files");
    const d = await this.need(id);
    return d.box.mcpFileOpen(d.hash, a, { ...m, link: await sha256Hex(m.link) });
  }

  async fileInfo(link: string): Promise<LinkInfo | null> {
    const d = await this.find(link);
    return d ? d.box.mcpFileInfo(d.hash).catch(gone) : null;
  }

  /** The sealed file. Stored first, then its message goes to the session. */
  async filePut(link: string, sealed: Uint8Array): Promise<{ closed: boolean }> {
    const d = await this.needLink(link);
    const { obj } = await d.box.mcpFileStart(d.hash, sealed.length);
    try {
      const r = await this.env.FILES!.put(obj, sealed);
      if (r?.size !== sealed.length) throw new Error("internal: not stored");
      return await d.box.mcpFileStored(d.hash);
    } catch (e) {
      await d.box.mcpFileBack(d.hash);
      throw e;
    }
  }

  async fileTake(link: string): Promise<Uint8Array> {
    const d = await this.needLink(link);
    const { obj } = await d.box.mcpFileTake(d.hash);
    const o = await this.env.FILES!.get(obj);
    if (!o) throw new Error("link_used: the file is not stored any more");
    return new Uint8Array(await o.arrayBuffer());
  }

  async fileTaken(link: string): Promise<void> {
    const d = await this.find(link);
    if (d) await d.box.mcpFileTaken(d.hash);
  }

  private async needLink(link: string) {
    const d = await this.find(link);
    if (!d || !this.env.FILES) throw new Error("link_used: this link does not work any more");
    return d;
  }
}
