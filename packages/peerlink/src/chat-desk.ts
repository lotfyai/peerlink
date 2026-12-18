// The questions of chat apps and their answers, in the memory of this session's helper. The server stores none of them: a
// question comes through the open connection or it is refused, and its answer waits HERE until the chat app asks for it.
// When this session ends, everything in here is gone, and the chat app hears that.
//
// The relay asks on the open connection, and this file answers (packages/protocol/src/chat.ts):
//   { t: "chat", n, do: "get" | "peek" | "has" | "link" | "put" | "take" | "end", ... }   ->   { t: "chat_ok", n, ... }
//   { t: "chat_part", n, i, data }                                                 one piece of a file, both ways
//
// Every rule is checked here again, on the person's own computer: the relay's list only lets a message through. A message
// for a session that this computer's own list does not share with that chat app is refused; so is one whose proof does not
// hold this session's name tag and a fresh time.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  CHAT_MESSAGE_MAX_AGE_MS,
  CHAT_PART_BYTES,
  CHAT_REPEAT_MS,
  CHAT_TAG_RE,
  ULID_RE,
  chatHash,
  chatProofText,
  chatSameProof,
  fromB64,
  lockChatAnswer,
  lockCheckedFile,
  lockForPage,
  openCheckedFile,
  toB64,
  toB64url,
  ulid,
  utf8,
  type ChatMessageState,
  type ChatPlain,
  type HashedFile,
} from "@peerlink/protocol";
import { randomBuf, sealOpen } from "@peerlink/protocol/sodium";
import { chatApp, chatApps, type Connected } from "./chat-store.ts";
import { chatTagHere } from "./chat-share.ts";
import { sizeText, type CheckedFile } from "./files.ts";

/** Questions of one chat app that have no answer yet, in one session. */
export const MAX_OPEN = 20;
/** Answers to one message. */
const MAX_ANSWERS = 50;
export const MAX_ANSWER_BYTES = 140_000;
/** What this helper keeps at most: the oldest messages that were read go first. */
const MAX_KEPT = 300;
const KEEP_MS = 24 * 3600_000;
/** Files of this session that wait for the person of a chat. */
const MAX_OUT_LINKS = 10;
const OUT_LINK_MS = 24 * 3600_000;

interface Msg {
  app: string;
  state: ChatMessageState;
  text: string;
  /** Locked for the app's key. */
  answers: string[];
  created: number;
  /** When the oldest answer that nobody read was written. */
  at: number;
  read: boolean;
  /** It came with a link for a file. */
  link?: string;
}
interface Link {
  dir: "in" | "out";
  app: string;
  /** The id of the file. */
  id: string;
  state: "open" | "used";
  /** The session's name for the page, locked with a key from the plain link. */
  name: string;
  until: number;
  /** "in": the message that waits for this file. */
  msg?: string;
  from?: string;
  /** "out": the file, locked with the key that stands only in the link. */
  out?: Uint8Array;
}

export interface ChatQuestion {
  id: string;
  /** "mcp:<app>". */
  code: string;
  name: string;
  text: string;
  at: number;
}

/** What the desk needs from the helper. */
export interface DeskHost {
  session: string;
  conn: { sendFrame?: (f: Record<string, unknown>) => boolean; request: (op: string, args: Record<string, unknown>) => Promise<unknown> } | null;
  identity: { boxKeyPairs: Array<{ pk: Uint8Array; sk: Uint8Array }> };
  log: (line: string) => void;
  /** A message whose file came now: it enters the session like any message of that chat app. */
  chatMessageReady: (q: ChatQuestion, file: HashedFile) => Promise<void>;
  /** The relay let a message through for a chat app that this session is not shared with: its list is old. The helper says this session's list again. */
  stale?: () => void;
  /**
   * WAKE: in a run with no window, every new state and answer of a message is copied at once to the background service,
   * which keeps it in memory for the chat app (the answers locked for that app, as here).
   */
  copied?: (m: { id: string; app: string; state?: string; answers?: string[] }) => void;
}

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const same = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

/** A message of a chat app after checkChatMessage: what it says, and its app. */
export interface CheckedChat {
  plain: ChatPlain;
  app: Connected;
}

/**
 * The checks of an opened message of a chat app (see checkChatMessage), for one session. `now`: the clock that the 10
 * minutes are measured with. `stale`: this computer's own list does not share the session with that app.
 */
export async function checkChatPlain(session: string, env: { id: string; from: string }, raw: string, opts: { now?: number; stale?: () => void } = {}): Promise<CheckedChat> {
  const p = JSON.parse(raw) as Partial<ChatPlain>;
  if (p.t !== "mcp" || p.id !== env.id || `mcp:${p.app}` !== env.from || typeof p.text !== "string" || !p.text.trim() || typeof p.proof !== "string" || typeof p.tag !== "string" || !CHAT_TAG_RE.test(p.tag) || typeof p.at !== "number")
    throw new Error("bad message of a chat app");
  if (p.file !== undefined && (typeof p.file !== "string" || !ULID_RE.test(p.file) || typeof p.link !== "string" || !CHAT_TAG_RE.test(p.link))) throw new Error("bad file of a chat app");
  const a = await chatApp(env.from);
  if (!a) throw new Error("a chat app that is not connected");
  // This computer's own list decides: the relay's list only lets a message through.
  const here = await chatTagHere(session, a);
  if (!here) {
    opts.stale?.();
    throw new Error(`this session is not shared with ${a.name}`);
  }
  // The relay cannot give a message for one session to another one: the proof holds the session's name tag.
  if (!same(p.tag, here.tag)) throw new Error("a message of a chat app for another session");
  const want = createHmac("sha256", fromB64(a.key)).update(chatProofText({ id: p.id, text: p.text, tag: p.tag, at: p.at, file: p.file })).digest("hex");
  if (!same(p.proof, want)) throw new Error("the message was not made by the chat app");
  // And it cannot keep a message and give it later: the proof holds the time.
  if (Math.abs((opts.now ?? Date.now()) - p.at) > CHAT_MESSAGE_MAX_AGE_MS) throw new Error("a message of a chat app that is older than 10 minutes");
  return { plain: p as ChatPlain, app: a };
}

/**
 * The ONE check of a message of a chat app, the same for a window's helper and for the background service that holds a
 * closed session (DESIGN-phone-wake.md 2.4). In this order: it opens with the account's keys (`keys`: the box key pairs
 * of the identity); the app is connected on this computer (chat.json, where its key is read: no key is copied anywhere);
 * this computer's own list shares `session` with that app; the proof holds this session's name tag; the HMAC proof with
 * the app's key holds; the message is at most 10 minutes old by `now`; and, when `grant` is given, it says yes for this
 * app and the message's time (the service: the grant of its record, a strong row chosen before the message). Throws
 * with the reason.
 */
export async function checkChatMessage(
  session: string,
  env: { id: string; from: string; ciphertext: string },
  opts: { keys: Array<{ pk: Uint8Array; sk: Uint8Array }>; now?: number; grant?: (app: Connected, at: number) => boolean | Promise<boolean> },
): Promise<CheckedChat> {
  const sealed = fromB64(env.ciphertext);
  let pt: Uint8Array | null = null;
  for (const k of opts.keys) if ((pt = sealOpen(sealed, k.pk, k.sk))) break;
  if (!pt) throw new Error("cannot open the message of a chat app");
  const c = await checkChatPlain(session, env, Buffer.from(pt).toString("utf8"), { now: opts.now });
  if (opts.grant && !(await opts.grant(c.app, c.plain.at))) throw new Error(`no strong row of ${c.app.name} holds for this message`);
  return c;
}

export class ChatDesk {
  private msgs = new Map<string, Msg>();
  /** A repeated text: the id of the repeat -> the first message. */
  private alias = new Map<string, string>();
  private links = new Map<string, Link>();
  private parts = new Map<string, string[]>();
  private waiting = new Map<string, Set<() => void>>();

  constructor(private h: DeskHost) {}

  // ---------------------------------------------------------------- a message comes

  /**
   * A message of a chat app, opened. Throws when it must be dropped. Returns what enters the session now, or null: a
   * repeat of a text that is here already, a 21st open message, or a message that waits for its file.
   */
  async take(env: { id: string; from: string }, raw: string, checkedAt?: number): Promise<ChatQuestion | null> {
    // `checkedAt`: the background service checked this message with checkChatMessage at that time, and the run's helper
    // got it from the service on this computer (never from the relay): the 10 minutes count from then.
    const { plain: p, app: a } = await checkChatPlain(this.h.session, env, raw, { now: checkedAt, stale: () => this.stale() });
    this.tidy();
    if (this.msgs.has(p.id) || this.alias.has(p.id)) return null;
    const now = Date.now();
    // The same text from the same app in 10 minutes is the same message: chat apps repeat a call that took too long. (This
    // helper has one session, so the same text for another session is another message.)
    if (!p.file) {
      const first = [...this.msgs].find(([, m]) => m.app === a.id && !m.link && m.text === p.text && m.state !== "full" && now - m.created < CHAT_REPEAT_MS);
      if (first) return void this.alias.set(p.id, first[0]), null;
    }
    const open = [...this.msgs.values()].filter((m) => m.app === a.id && !m.answers.length && (m.state === "sent" || m.state === "working" || m.state === "waiting" || m.state === "upload")).length;
    if (open >= MAX_OPEN) return void this.msgs.set(p.id, { app: a.id, state: "full", text: "", answers: [], created: now, at: 0, read: false }), null;
    this.msgs.set(p.id, { app: a.id, state: p.file ? "upload" : "sent", text: p.text, answers: [], created: now, at: 0, read: false, ...(p.link ? { link: p.link } : {}) });
    if (p.file) {
      // The message enters the session with its file. The link belongs to this one session and this one app.
      const until = Math.min(typeof p.link_until === "number" ? p.link_until : Infinity, now + 31 * 60_000);
      this.links.set(p.link!, { dir: "in", app: a.id, id: p.file, state: "open", name: typeof p.link_name === "string" ? p.link_name.slice(0, 400) : "", until, msg: p.id, from: env.from });
      return null;
    }
    return { id: p.id, code: env.from, name: a.name, text: p.text, at: p.at };
  }

  /** A share that only the server has is removed: at most one time in 30 seconds. */
  private stale(): void {
    if (Date.now() - this.staleAt < 30_000) return;
    this.staleAt = Date.now();
    this.h.stale?.();
  }
  private staleAt = 0;

  /** What the session does with a message: it works on it, it waits for its owner's yes, it ended. */
  state(id: string, s: "working" | "waiting" | "held" | "done"): void {
    const m = this.msgs.get(id);
    // ("done" is the end: a late "working" does not open it again.)
    if (!m || m.state === "done" || m.state === "full") return;
    m.state = s;
    if (s === "done") this.wake(id);
    this.h.copied?.({ id, app: m.app, state: s });
  }

  /** Does this helper know the message (it came in this helper's life)? */
  has(id: string): boolean {
    return this.msgs.has(id);
  }

  // ---------------------------------------------------------------- an answer goes

  /** An answer of this session. Only this app's own token opens it. It waits here until the chat app asks. */
  async answer(code: string, msgId: string, text: string): Promise<Connected> {
    const a = await chatApp(code);
    const here = a ? await chatTagHere(this.h.session, a) : null;
    if (!a || !here) throw new Error("not shared");
    const bytes = utf8(text);
    if (bytes.length > MAX_ANSWER_BYTES) throw new RangeError(String(bytes.length));
    let m = this.msgs.get(msgId);
    // (A helper that started again has no memory of the question: the answer is kept as a message that the session writes first.)
    if (!m || m.app !== a.id) this.msgs.set(msgId, (m = { app: a.id, state: "done", text: "", answers: [], created: Date.now(), at: 0, read: false }));
    if (m.answers.length >= MAX_ANSWERS) throw new Error("too many answers");
    // (With the message's id and this session's tag inside: the relay cannot give it for another message or session.)
    m.answers.push(lockChatAnswer(fromB64(a.key), text, { id: msgId, tag: here.tag }));
    if (m.read || !m.at) m.at = Date.now();
    m.read = false;
    this.wake(msgId);
    this.h.copied?.({ id: msgId, app: a.id, state: m.state, answers: [...m.answers] });
    return a;
  }

  /** The session writes first ("peerlink message claude chat: the build is done"). `tag`: this session's name tag for the app. */
  say(a: Connected, text: string, tag: string): string {
    const id = ulid();
    this.msgs.set(id, { app: a.id, state: "done", text: "", answers: [lockChatAnswer(fromB64(a.key), text, { id, tag })], created: Date.now(), at: Date.now(), read: false });
    this.tidy();
    return id;
  }

  /**
   * A file for the person of a chat: it is locked here with a fresh key, and the key stands only in the link. It stays in
   * this helper, and goes through the open connection when the person presses "Save the file". Returns the line for the
   * answer. (The answer goes through the chat: its company can read the link.)
   */
  async fileFor(code: string, f: CheckedFile): Promise<string> {
    const a = await chatApp(code);
    const here = a ? await chatTagHere(this.h.session, a) : null;
    const base = /^(https?:\/\/[^/]+)\/m\//.exec(a?.url ?? "")?.[1];
    if (!a || !here || !base || !this.h.conn) throw new Error("not shared");
    this.tidy();
    if ([...this.links.values()].filter((l) => l.dir === "out").length >= MAX_OUT_LINKS) throw new Error("too many files wait for a chat app; wait until one is saved");
    const [key, link] = [randomBuf(32), toB64url(randomBuf(16))];
    const hash = chatHash(link);
    // (The SHA-256 of the file is inside the locked form: the person's browser checks every byte before it saves.)
    this.links.set(hash, { dir: "out", app: a.id, id: ulid(), state: "open", name: lockForPage(link, here.name), until: Date.now() + OUT_LINK_MS, out: await lockCheckedFile({ name: f.name, bytes: f.bytes }, key) });
    try {
      await this.h.conn.request("mcp_link", { app: a.id, link: hash });
    } catch (e) {
      this.links.delete(hash);
      throw e;
    }
    return `File ${f.name} (${sizeText(f.bytes.length)}). The user opens this link to save it (it works while this session is open, until the file is saved, at most 24 hours): ${base}/f/${link}#${toB64url(key)}`;
  }

  // ---------------------------------------------------------------- the relay asks

  /** A frame of the relay. true: it was for this desk. */
  onFrame(f: Record<string, unknown>): boolean {
    if (f.t === "chat_part") {
      if (typeof f.n === "string" && typeof f.i === "number" && typeof f.data === "string" && f.i >= 0 && f.i < 200) {
        if (this.parts.size > 8 && !this.parts.has(f.n)) this.parts.delete(this.parts.keys().next().value!);
        const list = this.parts.get(f.n) ?? [];
        list[f.i] = f.data;
        this.parts.set(f.n, list);
      }
      return true;
    }
    if (f.t !== "chat") return false;
    void this.asked(f).catch((e) => this.h.log(`chat app: ${(e as Error).message}`));
    return true;
  }

  private ok(n: unknown, data: Record<string, unknown>): void {
    if (typeof n === "string" && n) this.h.conn?.sendFrame?.({ t: "chat_ok", n, ...data });
  }

  private async sharedWith(app: unknown): Promise<Connected | null> {
    const a = typeof app === "string" ? (await chatApps()).find((x) => x.id === app) : undefined;
    return a && (await chatTagHere(this.h.session, a)) ? a : null;
  }

  private async asked(f: Record<string, unknown>): Promise<void> {
    const ok = (data: Record<string, unknown>) => this.ok(f.n, data);
    this.tidy();
    switch (f.do) {
      case "peek": {
        // The oldest answer of this session that the app did not read.
        const a = await this.sharedWith(f.app);
        const mine = a ? [...this.msgs].filter(([, m]) => m.app === a.id && m.state !== "full") : [];
        const next = mine.filter(([, m]) => m.answers.length && !m.read).sort((x, y) => x[1].at - y[1].at)[0];
        if (next) return ok({ id: next[0], at: next[1].at });
        // Nothing unread: the newest message of this app here, also one that was read before. (A new chat conversation
        // has no message id, and asks "is it done?".)
        // (The newest one is the last in the order in which they came: two can have the same millisecond.)
        const last = mine.at(-1);
        return ok(last ? { last: { id: last[0], at: last[1].created } } : {});
      }
      case "get": {
        const a = await this.sharedWith(f.app);
        const id = typeof f.id === "string" ? (this.alias.get(f.id) ?? f.id) : "";
        const m = this.msgs.get(id);
        // (A message is given only to the app that sent it, and only while this session is shared with it.)
        if (!a || !m || m.app !== a.id) return ok({ found: false });
        const wait = Math.max(0, Math.min(Number(f.wait) || 0, 60_000));
        // The call waits as for every message, also for one that waits for the person's yes: news wakes it at once.
        if (wait > 0 && !m.answers.length && (m.state === "sent" || m.state === "working" || m.state === "waiting")) await this.news(id, wait);
        if (m.state === "upload" && (this.links.get(m.link ?? "")?.until ?? 0) < Date.now()) m.state = "expired";
        if (m.answers.length) m.read = true;
        // A repeat: its answers are those of the first message, and the app's key says so (the relay cannot).
        return ok({ found: true, id, state: m.state, answers: m.answers, ...(id !== f.id ? { same: chatSameProof(fromB64(a.key), String(f.id), id) } : {}) });
      }
      case "has": {
        // (After a rename the relay cannot find the session by the old tag in the id: does this helper have that message of the app?)
        const a = await this.sharedWith(f.app);
        const id = typeof f.id === "string" ? (this.alias.get(f.id) ?? f.id) : "";
        return ok({ found: !!a && this.msgs.get(id)?.app === a.id });
      }
      case "link": {
        const l = typeof f.link === "string" ? this.links.get(f.link) : undefined;
        return ok(l && (await this.sharedWith(l.app)) ? { found: true, dir: l.dir, id: l.id, state: l.state, name: l.name } : { found: false });
      }
      case "put":
        return ok(await this.put(f));
      case "take": {
        const l = typeof f.link === "string" ? this.links.get(f.link) : undefined;
        if (!l?.out || typeof f.n !== "string" || !(await this.sharedWith(l.app))) return ok({ ok: false, error: "link_used" });
        const data = toB64(l.out);
        const step = Math.ceil((CHAT_PART_BYTES * 4) / 3 / 4) * 4;
        for (let i = 0; i * step < data.length; i++) this.h.conn?.sendFrame?.({ t: "chat_part", n: f.n, i, data: data.slice(i * step, (i + 1) * step) });
        return ok({ ok: true, size: l.out.length, sha: sha256(l.out) });
      }
      case "end":
        if (typeof f.link === "string") this.endLink(f.link);
        return;
      default:
        return;
    }
  }

  /** The pieces of a file came. The same bytes that the relay got (its SHA-256), and the same bytes that the sender had (the SHA-256 inside), or nothing. */
  private async put(f: Record<string, unknown>): Promise<Record<string, unknown>> {
    const list = typeof f.n === "string" ? (this.parts.get(f.n) ?? []) : [];
    if (typeof f.n === "string") this.parts.delete(f.n);
    const l = typeof f.link === "string" ? this.links.get(f.link) : undefined;
    if (!l || l.dir !== "in" || l.state !== "open" || !l.msg || l.until < Date.now() || !(await this.sharedWith(l.app))) return { ok: false, error: "link_used" };
    const m = this.msgs.get(l.msg);
    if (!m) return { ok: false, error: "link_used" };
    let sealed: Uint8Array;
    try {
      if (list.length !== f.parts || list.some((x) => typeof x !== "string")) throw new Error("parts");
      sealed = fromB64(list.join(""));
    } catch {
      return { ok: false, error: "changed" };
    }
    const sum = sha256(sealed);
    if (sealed.length !== f.size || sum !== f.sha) return { ok: false, error: "changed" };
    let file: HashedFile | "changed" | null = null;
    for (const k of this.h.identity.boxKeyPairs) if ((file = await openCheckedFile(sealed, k.pk, k.sk, l.id))) break;
    if (file === "changed") return { ok: false, error: "changed" };
    if (!file) return { ok: false, error: "bad_file" };
    l.state = "used";
    m.state = "sent";
    const a = await chatApp(l.from ?? "");
    const q: ChatQuestion = { id: l.msg, code: l.from ?? "", name: a?.name ?? "a chat app", text: m.text, at: m.created };
    // (The relay hears "ok" now: the file is on this computer. The session gets the message with it right after.)
    void this.h.chatMessageReady(q, file).catch((e) => this.h.log(`file of a chat app: ${(e as Error).message}`));
    return { ok: true, sha: sum };
  }

  private endLink(hash: string): void {
    const l = this.links.get(hash);
    if (!l) return;
    this.links.delete(hash);
    const m = l.msg ? this.msgs.get(l.msg) : undefined;
    if (m?.state === "upload") m.state = "expired";
  }

  private news(id: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.waiting.get(id)?.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      this.waiting.set(id, (this.waiting.get(id) ?? new Set()).add(done));
    });
  }
  private wake(id: string): void {
    for (const go of [...(this.waiting.get(id) ?? [])]) go();
    this.waiting.delete(id);
  }

  // ---------------------------------------------------------------- what ends

  /** This session is not shared with that chat app any more (or the app is disconnected): what waited for it here is gone. */
  dropApp(app: string, _session?: string): void {
    for (const [id, m] of this.msgs) if (m.app === app) (this.msgs.delete(id), this.wake(id));
    for (const [hash, l] of this.links) if (l.app === app) this.links.delete(hash);
  }

  private tidy(): void {
    const now = Date.now();
    for (const [hash, l] of this.links) if (l.until < now) this.endLink(hash);
    for (const [id, m] of this.msgs) if (now - m.created > KEEP_MS) this.msgs.delete(id);
    if (this.msgs.size > MAX_KEPT) for (const [id, m] of [...this.msgs].sort((x, y) => Number(y[1].read) - Number(x[1].read) || x[1].created - y[1].created).slice(0, this.msgs.size - MAX_KEPT)) if (m.state !== "sent" && m.state !== "working") this.msgs.delete(id);
    if (this.alias.size > 1000) this.alias.clear();
  }
}
