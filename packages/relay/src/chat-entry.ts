// What the chat Worker (packages/chat) can do at the relay: a named entrypoint, reached through a service binding
// inside Cloudflare. It has no public route. Each call names one address, or one link for a file, BY ITS HASH: the chat
// Worker never gives the plain value. Nothing here lists or looks up.
//
// Every number of one day is counted here, in memory, before any mailbox is asked: what is over a limit, and an address
// that nobody opened, cost a Worker request and no object.
import { WorkerEntrypoint } from "cloudflare:workers";
import { countKey, countNets, countWorker, levelFor } from "./budget.ts";
import { FILES, outsideStops, sentence } from "./month.ts";
import { again, keys as addresses } from "./shards.ts";
import { limitsFromEnv, networksOf, type Env } from "./util.ts";
import type { AddrInfo, AppAuth, LinkInfo, ReadAnswer, SendAnswer, SharedSession } from "./chat-apps.ts";

/**
 * Address -> owner code, for 60 s in each isolate: a chat app asks often. An address that was closed meanwhile opens nothing:
 * the mailbox checks it each time. "No such address" is remembered for the same time, so many tries of one made-up
 * address ask the Directory one time.
 */
const known = new Map<string, { code: string | null; t: number }>();
const KNOWN_MS = 60_000;
const HASH = /^[0-9a-f]{64}$/;

/** The person of an address left in the last minute, and this isolate still has it in memory: the same as "no such address". */
const gone = (e: Error): null => {
  if (/^not_found/.test(e.message)) return null;
  throw e;
};

/** `look`: a page with no token (the sign-in, a link for a file). `call`: a chat app with its token. */
type Kind = "look" | "call";

export class ChatDoor extends WorkerEntrypoint<Env> {
  /** The owner of an address or a link, from memory or from the Directory. No mailbox is asked. */
  private async owner(hash: string): Promise<string | null> {
    if (typeof hash !== "string" || !HASH.test(hash)) return null;
    const hit = known.get(hash);
    if (hit && Date.now() - hit.t < KNOWN_MS) return hit.code;
    const code = await again(async () => addresses(this.env, hash).getMcp(hash));
    if (known.size > 5000) known.clear();
    known.set(hash, { code, t: Date.now() });
    return code;
  }

  /** The mailbox behind an address, or null. Throws when a number of today is used up: before the mailbox. */
  private async find(hash: string, kind: Kind) {
    const code = await this.owner(hash);
    if (!code) return null;
    const l = limitsFromEnv(this.env);
    // A look needs no token, so it has its own small number: somebody with a copy of an address cannot use up the calls of the real app.
    if (kind === "look" ? countKey(this.env, this.ctx, "chat-look", hash, l.chatLooksPerDay) : countKey(this.env, this.ctx, "chat", hash, l.chatCallsPerDay))
      throw new Error(kind === "look" ? "rate_limited: this address was opened too often today" : "rate_limited: this chat app asked too often today");
    // All chat apps of one account together.
    if (countKey(this.env, this.ctx, "chat-account", code, l.chatAccountCallsPerDay)) throw new Error("rate_limited: the chat apps of this account asked too often today");
    countWorker(this.env, this.ctx, "outside");
    return this.env.MAILBOX.getByName(code);
  }

  private async need(hash: string, kind: Kind) {
    const box = await this.find(hash, kind);
    if (!box) throw new Error("not_found: this address of a chat app is not open");
    return box;
  }

  private async needLink(hash: string) {
    const box = await this.find(hash, "look");
    if (!box) throw new Error("link_used: this link does not work any more");
    return box;
  }

  /** Near the end of the month nothing new comes from a chat app; what is there already can still be read. */
  private async monthAllows(what: "files" | "messages of chat apps"): Promise<void> {
    const l = await levelFor(this.env, this.ctx);
    const stops = what === "files" && l.step >= FILES ? l : outsideStops(l);
    if (stops) throw new Error(`server_limit: ${sentence(what, stops)}`);
  }

  /**
   * The chat Worker counts one request of a network that cost it a storage call for nothing (S5 of the sixth review):
   * "miss" (a made-up address, link or grant, and every call of the route that ends an address), "token" (a token that did
   * not hold), "register" (a new registration of a chat app, counted before it is written). true: this network is over the
   * number of today, and the chat Worker refuses it before its next storage call. No object is asked (only the counters,
   * about 50 times before the number).
   */
  async net(kind: "miss" | "token" | "register", ip: string): Promise<boolean> {
    if ((kind !== "miss" && kind !== "token" && kind !== "register") || typeof ip !== "string" || !ip || ip.length > 64) return false;
    const l = limitsFromEnv(this.env);
    const limit = kind === "register" ? l.chatRegistrationsPerDay : kind === "token" ? l.chatBadTokensPerDay : l.chatMissesPerDay;
    return limit > 0 && countNets(this.env, this.ctx, `chat-${kind}`, ip, networksOf(ip), limit);
  }

  /** Does the relay know this address (or link) at all? Only the Directory is asked. For the route that deletes sign-in records. */
  async exists(hash: string): Promise<boolean> {
    if (typeof hash !== "string" || !HASH.test(hash)) return false;
    // (Not from memory: an address that was stopped a moment ago must be "gone" at once, or its records would stay.)
    const code = await again(async () => addresses(this.env, hash).getMcp(hash));
    known.set(hash, { code, t: Date.now() });
    return code !== null;
  }

  /** What the sign-in page shows. Null: no such address. */
  async look(hash: string): Promise<AddrInfo | null> {
    const box = await this.find(hash, "look");
    return box ? box.mcpLook(hash).catch(gone) : null;
  }

  async ownerPk(hash: string): Promise<string> {
    return (await this.need(hash, "look")).mcpOwnerPk(hash);
  }

  /** The sign-in of one chat app. Gives the id that the owner's computer made for it. */
  async letIn(hash: string, a: { keyHash: string; host: string; known: boolean; box: string }): Promise<{ app: string }> {
    return (await this.need(hash, "look")).mcpLetIn(hash, a);
  }

  async boxPk(hash: string, a: AppAuth): Promise<string> {
    return (await this.need(hash, "call")).mcpBoxPk(hash, a);
  }

  /** The sessions that are shared with this chat app. One request to the person's mailbox. */
  async sessions(hash: string, a: AppAuth): Promise<{ account: string | null; sessions: SharedSession[] }> {
    return (await this.need(hash, "call")).mcpSessions(hash, a);
  }

  async send(hash: string, a: AppAuth, m: { id: string; tag: string; ciphertext: string }): Promise<SendAnswer> {
    await this.monthAllows("messages of chat apps");
    return (await this.need(hash, "call")).mcpSend(hash, a, m);
  }

  async read(hash: string, a: AppAuth, msg: { id: string; tag: string } | null, waitMs: number): Promise<ReadAnswer | null> {
    return (await this.need(hash, "call")).mcpRead(hash, a, msg, waitMs);
  }

  // Links for one file. A link is an id of the same form as an address; it opens nothing but its own file.

  /** A message that comes with a file: the session gets the message now, and the link (by its hash) leads to that session. */
  async fileOpen(hash: string, a: AppAuth, m: { id: string; tag: string; link: string; ciphertext: string }): Promise<SendAnswer & { until?: number; maxBytes?: number }> {
    await this.monthAllows("files");
    if (!HASH.test(m.link)) throw new Error("bad_request: link is not valid");
    return (await this.need(hash, "call")).mcpSend(hash, a, { id: m.id, tag: m.tag, ciphertext: m.ciphertext, link: { hash: m.link } });
  }

  async fileInfo(link: string): Promise<LinkInfo | null> {
    const box = await this.find(link, "look");
    return box ? box.mcpLinkInfo(link).catch(gone) : null;
  }

  /** The sealed file: it goes to the session's helper through its open connection. Nothing is stored. */
  async filePut(link: string, sealed: Uint8Array): Promise<{ ok: true }> {
    await this.monthAllows("files");
    return (await this.needLink(link)).mcpFilePut(link, sealed);
  }

  async fileTake(link: string): Promise<Uint8Array> {
    return (await this.needLink(link)).mcpFileTake(link);
  }

  async fileTaken(link: string): Promise<void> {
    const box = await this.find(link, "look").catch(() => null);
    if (box) await box.mcpFileTaken(link);
  }
}
