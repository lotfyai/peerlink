// A person's computer for the tests of chat apps: one account (its keys, and the keys of its chat apps, as chat.json has
// them) and the helper of one session on a WebSocket. It does what the real helper does (packages/peerlink/src/chat-desk.ts):
// it keeps a chat app's questions and answers in its memory, checks each message, and answers the relay's questions.
import { createExecutionContext, env as testEnv } from "cloudflare:test";
import {
  CHAT_PART_BYTES,
  CHAT_PROTOCOL,
  CHAT_REPEAT_MS,
  chatHash,
  checkChatConnected,
  chatNameTag,
  chatProof,
  chatSameProof,
  fromB64,
  fromUtf8,
  lockChatAnswer,
  lockChatName,
  lockCheckedFile,
  lockForPage,
  openCheckedFile,
  openSealBox,
  randomBytes,
  toB64,
  toB64url,
  toHex,
  ulid,
  type ChatMessageState,
  type ChatPlain,
  type SystemPlain,
} from "@peerlink/protocol";
import { sha256 } from "@noble/hashes/sha2.js";
import { ChatApp, ISSUER, REDIRECT } from "../../chat/test/client.ts";
import type { Relay } from "../../chat/src/door.ts";
import { ChatDoor } from "../src/chat-entry.ts";
import type { Env } from "../src/util.ts";
import { connect, newClient, register, type Client, type Conn } from "./helpers.ts";

export const env = testEnv as unknown as Env & { OAUTH_KV: KVNamespace };
/** The entrypoint as the service binding gives it. */
export const door = (e: Env = env): Relay => new ChatDoor(createExecutionContext(), e) as unknown as Relay;
export const urlOf = (addr: string): string => `${ISSUER}/m/${addr}`;
export const CHATGPT = "https://chatgpt.com/connector/oauth/abc";

interface Msg {
  app: string;
  state: ChatMessageState;
  text: string;
  answers: string[];
  at: number;
  read: boolean;
  file?: string;
  link?: string;
}
interface Link {
  dir: "in" | "out";
  id: string;
  state: "open" | "used";
  name: string;
  msg?: string;
  out?: Uint8Array;
}

/** One account: its keys, and what its key file has for each chat app. */
export class Account {
  c: Client = newClient();
  apps = new Map<string, { key: Uint8Array; host: string; addr: string }>();
  /** The addresses that were made, and the app id of each. */
  made = new Map<string, string>();
  helpers: Helper[] = [];
  static async make(): Promise<Account> {
    const a = new Account();
    await register(a.c);
    return a;
  }
  /** A session's helper. `id`: the session's random id (all that the relay sees). `name`: what the person calls it. */
  async open(id: string, name = id): Promise<Helper> {
    const h = new Helper(this, await connect(this.c, id), id, name);
    this.helpers.push(h);
    return h;
  }
  key(app: string): Uint8Array {
    return this.apps.get(app)!.key;
  }
}

export class Helper {
  msgs = new Map<string, Msg>();
  alias = new Map<string, string>();
  links = new Map<string, Link>();
  files: Array<{ name: string; bytes: Uint8Array; sha256: string; text: string }> = [];
  /** The apps that the person shared this session with. */
  with = new Set<string>();
  /** What the session does with a message: the answer, or null for none. */
  onMessage: (text: string, id: string) => string | null = () => null;
  /** The helper does not confirm what the relay hands over (a computer that hangs). */
  silent = false;
  /** Messages that this helper refused, with the reason. */
  refused: string[] = [];
  /** Every "chat" question of the relay. */
  asked: Array<Record<string, unknown>> = [];
  private parts = new Map<string, string[]>();
  private waiting = new Map<string, Array<() => void>>();

  constructor(
    readonly account: Account,
    readonly conn: Conn,
    readonly id: string,
    public name: string,
  ) {
    conn.ws.addEventListener("message", (ev) => void this.onFrame(JSON.parse(String(ev.data)) as Record<string, any>).catch((e) => this.refused.push(String(e))));
  }

  op(op: string, args: Record<string, unknown> = {}): Promise<any> {
    return this.conn.req(op, args);
  }

  /** "peerlink mcp start", typed in this session: a fresh address. Returns its id. */
  async start(first?: string): Promise<string> {
    const [addr, app] = [toB64url(randomBytes(16)), toB64url(randomBytes(16))];
    const r = await this.op("mcp_open", { app, hash: chatHash(addr), session: this.id, v: CHAT_PROTOCOL, ...(first ? { first } : {}) });
    if (!r.ok) throw new Error(`${r.error}: ${r.message}`);
    this.account.made.set(addr, app);
    return addr;
  }

  /** The whole share list of this session, as the helper says it at each login and after each change. */
  async say(codes: string[] = []): Promise<any> {
    return this.op("set_shares", { session: this.id, codes, apps: [...this.with].flatMap((app) => (this.account.apps.has(app) ? [{ app, tag: chatNameTag(this.account.key(app), this.name), label: lockChatName(this.account.key(app), this.name) }] : [])) });
  }
  /** "peerlink share with claude chat", typed in this session. */
  async share(app: string): Promise<any> {
    this.with.add(app);
    return this.say();
  }
  async unshare(app: string): Promise<any> {
    this.with.delete(app);
    return this.say();
  }

  /** As the background service: this connection holds closed sessions for chat apps (frame "chat_hold", the whole list). */
  hold(sessions: Array<{ session: string; apps: string[]; word: string }>): void {
    this.send({ t: "chat_hold", sessions });
  }

  status(s: "busy" | "idle" | "waiting_permission"): void {
    this.conn.ws.send(JSON.stringify({ t: "status", status: s, since: Date.now() }));
  }

  private send(f: Record<string, unknown>): void {
    this.conn.ws.send(JSON.stringify(f));
  }

  private open(ct: string): string {
    return fromUtf8(openSealBox(fromB64(ct), this.account.c.boxPk, this.account.c.boxSk));
  }

  private async onFrame(f: Record<string, any>): Promise<void> {
    if (f.t === "env") {
      if (this.silent) return;
      if (f.env.kind === "system") {
        const p = JSON.parse(this.open(f.env.ciphertext)) as SystemPlain;
        if (p.event === "mcp_connected") {
          const d = p.data as Record<string, any>;
          const addr = [...this.account.made].find(([, app]) => app === d.app)?.[0] ?? "";
          // As the real helper: only a box with the chat Worker's proof for this app's own address (M5 of the sixth review).
          const v = checkChatConnected(addr, JSON.parse(this.open(d.box)));
          if (v) this.account.apps.set(d.app, { key: fromB64(v.key), host: v.host, addr });
          else this.refused.push("a sign-in with no proof of the chat Worker");
        }
      } else if (f.env.kind === "mcp") {
        // Refused messages are confirmed too (the helper has them: it drops them itself).
        try {
          this.take(f.env);
        } catch (e) {
          this.refused.push((e as Error).message);
        }
      }
      return this.send({ t: "ack", seqs: [f.seq] });
    }
    if (f.t === "chat_part") {
      const list = this.parts.get(f.n) ?? [];
      list[f.i] = f.data;
      return void this.parts.set(f.n, list);
    }
    if (f.t !== "chat") return;
    this.asked.push(f);
    const ok = (data: Record<string, unknown>) => this.send({ t: "chat_ok", n: f.n, ...data });
    if (f.do === "peek") {
      const next = [...this.msgs].filter(([, m]) => m.app === f.app && m.answers.length && !m.read).sort((x, y) => x[1].at - y[1].at)[0];
      if (next) return ok({ id: next[0], at: next[1].at });
      // Nothing unread: the newest message of this app, also one that was read (the real desk does the same).
      const last = [...this.msgs].filter(([, m]) => m.app === f.app).sort((x, y) => y[1].at - x[1].at)[0];
      return ok(last ? { last: { id: last[0], at: last[1].at } } : {});
    }
    if (f.do === "get") {
      const id = this.alias.get(f.id) ?? f.id;
      const m = this.msgs.get(id);
      if (!m || m.app !== f.app || !this.with.has(f.app)) return ok({ found: false });
      if (!m.answers.length && (m.state === "sent" || m.state === "working") && f.wait > 0) await new Promise<void>((done) => (this.waiting.set(id, [...(this.waiting.get(id) ?? []), done]), setTimeout(done, f.wait)));
      if (m.answers.length) m.read = true;
      return ok({ found: true, id, state: m.state, answers: m.answers, ...(id !== f.id ? { same: chatSameProof(this.account.key(m.app), f.id, id) } : {}) });
    }
    if (f.do === "has") return ok({ found: this.with.has(f.app) && this.msgs.get(this.alias.get(f.id) ?? f.id)?.app === f.app });
    if (f.do === "link") {
      const l = this.links.get(f.link);
      return ok(l ? { found: true, dir: l.dir, id: l.id, state: l.state, name: l.name } : { found: false });
    }
    if (f.do === "put") {
      const l = this.links.get(f.link);
      const sealed = fromB64((this.parts.get(f.n) ?? []).join(""));
      this.parts.delete(f.n);
      if (!l || l.dir !== "in" || l.state !== "open") return ok({ ok: false, error: "link_used" });
      const sha = toHex(sha256(sealed));
      if (sealed.length !== f.size || sha !== f.sha) return ok({ ok: false, error: "changed" });
      const file = await openCheckedFile(sealed, this.account.c.boxPk, this.account.c.boxSk, l.id);
      if (file === "changed" || !file) return ok({ ok: false, error: file === "changed" ? "changed" : "bad_file" });
      l.state = "used";
      const m = this.msgs.get(l.msg!)!;
      this.files.push({ ...file, text: m.text });
      m.state = "sent";
      const answer = this.onMessage(m.text, l.msg!);
      if (answer !== null) this.answer(l.msg!, answer);
      return ok({ ok: true, sha });
    }
    if (f.do === "take") {
      const l = this.links.get(f.link);
      if (!l?.out) return ok({ ok: false, error: "link_used" });
      const data = toB64(l.out);
      const step = Math.ceil((CHAT_PART_BYTES * 4) / 3 / 4) * 4;
      for (let i = 0; i * step < data.length; i++) this.send({ t: "chat_part", n: f.n, i, data: data.slice(i * step, (i + 1) * step) });
      return ok({ ok: true, size: l.out.length, sha: toHex(sha256(l.out)) });
    }
    if (f.do === "end") this.links.delete(f.link);
  }

  /** Every check of the real helper: an app of this account, shared with this session, its own proof, this session's tag, a fresh time. */
  private take(env: { id: string; from: string; ciphertext: string }): void {
    const p = JSON.parse(this.open(env.ciphertext)) as ChatPlain;
    const app = this.account.apps.get(p.app);
    if (p.id !== env.id || `mcp:${p.app}` !== env.from || !app) throw new Error("not a message of a connected chat app");
    if (!this.with.has(p.app)) throw new Error("this session is not shared with that chat app");
    if (p.tag !== chatNameTag(app.key, this.name)) throw new Error("the message is for another session");
    if (p.proof !== chatProof(app.key, { id: p.id, text: p.text, tag: p.tag, at: p.at, file: p.file })) throw new Error("the message was not made by the chat app");
    if (Math.abs(Date.now() - p.at) > 10 * 60_000) throw new Error("the message is too old");
    const same = [...this.msgs].find(([, x]) => x.app === p.app && x.text === p.text && !p.file && !x.file && Date.now() - x.at < CHAT_REPEAT_MS);
    if (same) return void this.alias.set(p.id, same[0]);
    this.msgs.set(p.id, { app: p.app, state: p.file ? "upload" : "sent", text: p.text, answers: [], at: Date.now(), read: false, ...(p.file ? { file: p.file, link: p.link } : {}) });
    if (p.file) return void this.links.set(p.link!, { dir: "in", id: p.file, state: "open", name: p.link_name ?? "", msg: p.id });
    const answer = this.onMessage(p.text, p.id);
    if (answer !== null) this.answer(p.id, answer);
  }

  /** The session writes an answer (or writes first: no id). */
  answer(id: string | null, text: string, done = true, app?: string): string {
    if (id === null) {
      id = ulid();
      this.msgs.set(id, { app: app!, state: "done", text: "", answers: [], at: Date.now(), read: false });
    }
    const m = this.msgs.get(id)!;
    // (As the real helper: the message's id and this session's tag are inside the answer.)
    m.answers.push(lockChatAnswer(this.account.key(m.app), text, { id, tag: chatNameTag(this.account.key(m.app), this.name) }));
    m.at = Date.now();
    m.read = false;
    m.state = done ? "done" : "working";
    for (const go of this.waiting.get(id) ?? []) go();
    this.waiting.delete(id);
    return id;
  }

  /**
   * The session gives a file to a chat app with its answer, as the real helper does (packages/peerlink/src/chat-desk.ts
   * fileFor): locked with a fresh key that stands only in the link. Returns the line for the answer.
   */
  async giveFile(app: string, name: string, bytes: Uint8Array): Promise<string> {
    const [key, link] = [randomBytes(32), toB64url(randomBytes(16))];
    this.links.set(chatHash(link), { dir: "out", id: ulid(), state: "open", name: lockForPage(link, this.name), out: await lockCheckedFile({ name, bytes }, key) });
    const r = await this.op("mcp_link", { app, link: chatHash(link) });
    if (!r.ok) throw new Error(`${r.error}: ${r.message}`);
    return `File ${name} (${bytes.length} bytes). The user opens this link to save it (it works while this session is open, until the file is saved, at most 24 hours): ${ISSUER}/f/${link}#${toB64url(key)}`;
  }

  /** The session ends: its helper says goodbye. Everything that it had in its memory is gone. */
  async close(): Promise<void> {
    this.conn.ws.send(JSON.stringify({ t: "bye" }));
    await new Promise((r) => setTimeout(r, 30));
    this.conn.close();
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** A chat app signs in with this address, and the person presses Connect. The helper that made the address gets the key. */
export async function signIn(a: Account, addr: string, redirect = REDIRECT, relay: Relay = door()): Promise<ChatApp & { id: string }> {
  const app = new ChatApp(urlOf(addr), relay, "Claude", redirect) as ChatApp & { id: string };
  const p = await app.press(await app.begin());
  if (!p.next) throw new Error(`not connected: ${p.status} ${/<h1>(.*?)<\/h1>/.exec(p.html)?.[1]}`);
  await app.finish(p.next);
  app.id = a.made.get(addr)!;
  for (let i = 0; i < 100 && !a.apps.has(app.id); i++) await new Promise((r) => setTimeout(r, 10));
  return app;
}

/** "peerlink mcp start" in a session, and a chat app that connects. */
export async function connectApp(h: Helper, redirect = REDIRECT): Promise<ChatApp & { id: string }> {
  return signIn(h.account, await h.start(), redirect);
}

export const ask = (app: ChatApp, session: unknown, message = "run the tests") => app.tool("peerlink_ask_session", { ...(session === undefined ? {} : { session }), message });
