// The relay and the owner's helper in one object, with the same rules on the outside (the real ones: packages/relay).
import { fromB64, fromUtf8, openSealBox, randomBytes, sealBox, toB64, toHex, utf8, ulid } from "@peerlink/protocol";
import { x25519 } from "@noble/curves/ed25519.js";
import { xsalsa20poly1305 } from "@noble/ciphers/salsa.js";
import type { AppAuth, ReadResult, Relay, SessionState } from "../src/door.ts";

const hex = async (b: Uint8Array): Promise<string> => toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>)));

export class FakeRelay implements Relay {
  open = true;
  session: SessionState = "open";
  label = "payments";
  sk = randomBytes(32);
  asked: Array<{ name: string; host: string; known: boolean }> = [];
  pairs = new Map<string, { number: number; pagePk: string; state: "open" | "no" | "yes"; app?: string; box?: string }>();
  apps = new Map<string, { hash: string; key: Uint8Array }>();
  msgs = new Map<string, { app: string; dedupe: string; state: ReadResult["state"]; text: string; raw: string; answers: string[] }>();
  /** What the session does with a message: the answer, or null for none. */
  onMessage: (text: string, id: string) => string | null = () => null;

  private need(a?: AppAuth): void {
    if (!this.open) throw new Error("not_found: this MCP address is not open");
    if (a && this.apps.get(a.app)?.hash !== a.keyHash) throw new Error("unauthorized: this app is not connected any more");
  }
  async exists(): Promise<boolean> {
    return this.open;
  }
  async pairStart(_id: string, a: { name: string; host: string; known: boolean; pagePk: string }): Promise<{ pair: string; number: number }> {
    this.need();
    if (this.session === "closed") throw new Error("session_closed: the session is closed");
    const pair = `${ulid()}${ulid()}`;
    this.asked.push({ name: a.name, host: a.host, known: a.known });
    this.pairs.set(pair, { number: 47, pagePk: a.pagePk, state: "open" });
    return { pair, number: 47 };
  }
  async pairState(_id: string, pair: string): Promise<{ state: "open" | "no" | "yes"; app?: string; box?: string }> {
    const p = this.pairs.get(pair);
    return p ? { state: p.state, ...(p.app ? { app: p.app, box: p.box } : {}) } : { state: "no" };
  }
  /** The owner picks a number in the session. */
  async pick(number: number): Promise<void> {
    const [, p] = [...this.pairs].at(-1)!;
    if (number !== p.number) return void (p.state = "no");
    const key = randomBytes(32);
    p.app = ulid();
    this.apps.set(p.app, { hash: await hex(key), key });
    p.box = toB64(await sealBox(utf8(JSON.stringify({ key: toB64(key), label: this.label })), fromB64(p.pagePk)));
    p.state = "yes";
  }
  async boxPk(_id: string, a: AppAuth): Promise<string> {
    this.need(a);
    return toB64(x25519.getPublicKey(this.sk));
  }
  async send(_id: string, a: AppAuth, m: { id: string; dedupe: string; ciphertext: string }): Promise<{ id: string; repeated: boolean }> {
    this.need(a);
    const same = [...this.msgs].find(([, x]) => x.app === a.app && x.dedupe === m.dedupe);
    if (same) return { id: same[0], repeated: true };
    const plain = JSON.parse(fromUtf8(openSealBox(fromB64(m.ciphertext), x25519.getPublicKey(this.sk), this.sk))) as { text: string };
    this.msgs.set(m.id, { app: a.app, dedupe: m.dedupe, state: "sent", text: plain.text, raw: m.ciphertext, answers: [] });
    const answer = this.onMessage(plain.text, m.id);
    if (answer !== null) this.answer(m.id, answer);
    return { id: m.id, repeated: false };
  }
  answer(id: string, text: string, done = true): void {
    const m = this.msgs.get(id)!;
    const nonce = randomBytes(24);
    const ct = xsalsa20poly1305(this.apps.get(m.app)!.key, nonce).encrypt(utf8(text));
    const out = new Uint8Array(24 + ct.length);
    out.set(nonce);
    out.set(ct, 24);
    m.answers.push(toB64(out));
    m.state = done ? "done" : "working";
  }
  async read(_id: string, a: AppAuth, msg: string | null): Promise<ReadResult | null> {
    this.need(a);
    const hit = [...this.msgs].find(([id, m]) => m.app === a.app && (msg === null ? m.answers.length > 0 : id === msg));
    return hit ? { id: hit[0], state: hit[1].state, answers: hit[1].answers, session: this.session } : null;
  }
  async state(_id: string, a: AppAuth): Promise<SessionState> {
    this.need(a);
    return this.session;
  }
}
