// The relay and the owner's helper in one object, with the same rules on the outside (the real ones: packages/relay and
// packages/peerlink). One account ("omar"), its chat apps, and its sessions with the apps that each one is shared with.
import { CHAT_REPEAT_MS, chatHash, chatKeyHash, chatNameTag, chatProof, fromB64, fromUtf8, lockChatAnswer, lockChatName, openCheckedFile, openSealBox, randomBytes, toB64, toB64url, ulid, type ChatMessageState, type ChatPlain } from "@peerlink/protocol";
import { x25519 } from "@noble/curves/ed25519.js";
import type { AddrInfo, AppAuth, LinkInfo, ReadAnswer, Relay, SendAnswer, SessionState, SharedSession } from "../src/door.ts";

interface Session {
  name: string;
  state: SessionState;
  /** Not reachable: no connection, and no goodbye. */
  lost?: boolean;
  /** The app ids that the owner shared it with. */
  with: Set<string>;
}
interface Msg {
  app: string;
  session: Session;
  state: ChatMessageState;
  text: string;
  answers: string[];
  at: number;
  read: boolean;
  file?: string;
  link?: string;
}

export class FakeRelay implements Relay {
  sk = randomBytes(32);
  pk = x25519.getPublicKey(this.sk);
  account: string | null = "omar";
  /** The addresses that the owner made: hash -> what the relay knows. */
  addrs = new Map<string, { takes: boolean; used: boolean; closed: boolean; first: string; app: string }>();
  apps = new Map<string, { hash: string; key: Uint8Array; host: string; local: boolean; addr: string }>();
  list: Session[] = [];
  msgs = new Map<string, Msg>();
  /** Every first value of every call: all of them must be hashes. */
  firsts: string[] = [];
  calls: string[] = [];
  /** What a session does with a message: the answer, or null for none. */
  onMessage: (text: string, id: string, session: string) => string | null = () => null;

  /** "peerlink mcp start": a fresh address. `first`: the locked words of "mcp start <row>". */
  start(first = ""): string {
    const id = toB64url(randomBytes(16));
    this.addrs.set(chatHash(id), { takes: true, used: false, closed: false, first, app: toB64url(randomBytes(16)) });
    return id;
  }
  /** "peerlink share with <app>" in a session. */
  share(name: string, app: string, state: SessionState = "open"): Session {
    let s = this.list.find((x) => x.name === name);
    if (!s) this.list.push((s = { name, state, with: new Set() }));
    s.state = state;
    s.with.add(app);
    return s;
  }
  session(name: string): Session {
    return this.list.find((x) => x.name === name)!;
  }

  private said(name: string, hash: string): void {
    this.calls.push(name);
    this.firsts.push(hash);
  }
  private addr(hash: string) {
    const a = this.addrs.get(hash);
    if (!a) throw new Error("not_found: this address of a chat app is not open");
    return a;
  }
  private need(hash: string, a: AppAuth): { key: Uint8Array } {
    this.addr(hash);
    const app = this.apps.get(a.app);
    if (!app || app.hash !== a.keyHash || app.addr !== hash) throw new Error("unauthorized: this chat app is not connected any more");
    return app;
  }
  private shared(app: string, key: Uint8Array): SharedSession[] {
    return this.list.filter((s) => s.with.has(app)).map((s) => ({ label: lockChatName(key, s.name), state: s.lost ? "closed" : s.state }));
  }
  private byTag(app: string, key: Uint8Array, tag: string, part = false): Session | undefined {
    return this.list.find((s) => s.with.has(app) && (part ? chatNameTag(key, s.name).slice(0, 16) === tag : chatNameTag(key, s.name) === tag));
  }

  async exists(hash: string): Promise<boolean> {
    this.said("exists", hash);
    return this.addrs.has(hash);
  }
  async look(hash: string): Promise<AddrInfo | null> {
    this.said("look", hash);
    const a = this.addrs.get(hash);
    return a ? { takes: a.takes, used: a.used, closed: a.closed, account: this.account, first: a.used ? "" : a.first } : null;
  }
  async ownerPk(hash: string): Promise<string> {
    this.said("ownerPk", hash);
    this.addr(hash);
    return toB64(this.pk);
  }
  async letIn(hash: string, a: { keyHash: string; host: string; known: boolean; box: string }): Promise<{ app: string }> {
    this.said("letIn", hash);
    const addr = this.addr(hash);
    if (addr.used) throw new Error("door_used: this address was used already");
    if (!addr.takes) throw new Error("door_shut: this address is not open any more");
    if (addr.closed) throw new Error("session_closed: the session is closed");
    const v = JSON.parse(fromUtf8(openSealBox(fromB64(a.box), this.pk, this.sk))) as { key: string; host: string; local: boolean };
    if (chatKeyHash(fromB64(v.key)) !== a.keyHash) throw new Error("wrong hash");
    [addr.takes, addr.used] = [false, true];
    this.apps.set(addr.app, { hash: a.keyHash, key: fromB64(v.key), host: v.host, local: v.local, addr: hash });
    return { app: addr.app };
  }
  async boxPk(hash: string, a: AppAuth): Promise<string> {
    this.said("boxPk", hash);
    this.need(hash, a);
    return toB64(this.pk);
  }
  async sessions(hash: string, a: AppAuth): Promise<{ account: string | null; sessions: SharedSession[] }> {
    this.said("sessions", hash);
    const app = this.need(hash, a);
    return { account: this.account, sessions: this.shared(a.app, app.key) };
  }

  /** What the owner's helper does with a message that the relay handed over: every check of the real one. */
  private take(a: AppAuth, key: Uint8Array, s: Session, m: { id: string; tag: string; ciphertext: string }): void {
    const p = JSON.parse(fromUtf8(openSealBox(fromB64(m.ciphertext), this.pk, this.sk))) as ChatPlain;
    if (p.id !== m.id || p.app !== a.app || p.tag !== chatNameTag(key, s.name) || p.proof !== chatProof(key, { id: p.id, text: p.text, tag: p.tag, at: p.at, file: p.file }) || Math.abs(Date.now() - p.at) > 600_000) throw new Error("the helper refused the message");
    // The same text for the same session in 10 minutes is the same message.
    const same = [...this.msgs].find(([, x]) => x.app === a.app && x.session === s && x.text === p.text && !p.file && Date.now() - x.at < CHAT_REPEAT_MS);
    if (same) return void this.alias.set(m.id, same[0]);
    this.msgs.set(m.id, { app: a.app, session: s, state: p.file ? "upload" : "sent", text: p.text, answers: [], at: 0, read: false, ...(p.file ? { file: p.file, link: p.link } : {}) });
    if (p.file) return void this.links.set(p.link!, { dir: "in", id: p.file, state: "open", until: p.link_until ?? 0, maxBytes: 10_000, boxPk: toB64(this.pk), name: p.link_name ?? "", msg: m.id });
    const answer = this.onMessage(p.text, m.id, s.name);
    if (answer !== null) this.answer(m.id, answer);
  }
  alias = new Map<string, string>();

  async send(hash: string, a: AppAuth, m: { id: string; tag: string; ciphertext: string }): Promise<SendAnswer> {
    this.said("send", hash);
    const app = this.need(hash, a);
    const s = this.byTag(a.app, app.key, m.tag);
    if (!s) return { status: "not_shared", session: "closed", sessions: this.shared(a.app, app.key), account: this.account };
    if (s.lost) return { status: "offline", session: "closed", account: this.account };
    if (s.state === "closed") return { status: "closed", session: "closed", account: this.account };
    const before = s.state;
    this.take(a, app.key, s, m);
    return { status: "sent", session: before, account: this.account };
  }
  /** The session writes an answer (or writes first: no id). */
  answer(id: string | null, text: string, done = true, from?: { app: string; session: string }): string {
    if (id === null) {
      id = ulid();
      this.msgs.set(id, { app: from!.app, session: this.session(from!.session), state: "done", text: "", answers: [], at: 0, read: false });
    }
    const m = this.msgs.get(id)!;
    m.answers.push(lockChatAnswer(this.apps.get(m.app)!.key, text));
    m.at ||= Date.now() + this.msgs.size;
    m.read = false;
    m.state = done ? "done" : "working";
    return id;
  }
  async read(hash: string, a: AppAuth, msg: { id: string; tag: string } | null, _waitMs: number): Promise<ReadAnswer | null> {
    this.said("read", hash);
    const app = this.need(hash, a);
    let id: string;
    if (msg) {
      if (!this.byTag(a.app, app.key, msg.tag, true)) return null;
      id = this.alias.get(msg.id) ?? msg.id;
    } else {
      const next = [...this.msgs].filter(([, m]) => m.app === a.app && m.session.with.has(a.app) && m.session.state !== "closed" && m.answers.length && !m.read).sort((x, y) => x[1].at - y[1].at)[0];
      if (!next) return null;
      id = next[0];
    }
    const m = this.msgs.get(id);
    const s = msg ? this.byTag(a.app, app.key, msg.tag, true)! : m!.session;
    const label = lockChatName(app.key, s.name);
    if (s.state === "closed" || s.lost) return { gone: s.lost ? "offline" : "closed", label, session: "closed", account: this.account };
    if (!m || m.app !== a.app || m.session !== s) return null;
    if (m.answers.length) m.read = true;
    return { got: { id, state: m.state, answers: m.answers }, label, session: s.state, account: this.account };
  }

  links = new Map<string, LinkInfo & { msg: string; out?: Uint8Array }>();
  files: Array<{ name: string; bytes: Uint8Array; sha256: string; text: string; session: string }> = [];
  async fileOpen(hash: string, a: AppAuth, m: { id: string; tag: string; link: string; ciphertext: string }): Promise<SendAnswer> {
    this.said("fileOpen", hash);
    this.firsts.push(m.link);
    const r = await this.send(hash, a, m);
    return r.status === "sent" ? { ...r, until: Date.now() + 60_000, maxBytes: 10_000 } : r;
  }
  async fileInfo(link: string): Promise<LinkInfo | null> {
    this.said("fileInfo", link);
    const l = this.links.get(link);
    return l && this.msgs.get(l.msg)?.session.state !== "closed" ? l : null;
  }
  async filePut(link: string, sealed: Uint8Array): Promise<{ ok: true }> {
    this.said("filePut", link);
    const l = this.links.get(link);
    if (!l || l.state !== "open") throw new Error("link_used: this link does not work any more");
    const m = this.msgs.get(l.msg)!;
    const f = await openCheckedFile(sealed, this.pk, this.sk, l.id);
    if (f === "changed") throw new Error("file_refused: the file did not arrive complete; try again");
    if (!f) throw new Error("file_refused: the session did not take this file");
    l.state = "used";
    this.files.push({ ...f, text: m.text, session: m.session.name });
    m.state = "sent";
    const answer = this.onMessage(m.text, l.msg, m.session.name);
    if (answer !== null) this.answer(l.msg, answer);
    return { ok: true };
  }
  async fileTake(link: string): Promise<Uint8Array> {
    this.said("fileTake", link);
    const l = this.links.get(link);
    if (!l?.out) throw new Error("link_used: this link does not work any more");
    return l.out;
  }
  async fileTaken(link: string): Promise<void> {
    this.said("fileTaken", link);
    this.links.delete(link);
  }
}
