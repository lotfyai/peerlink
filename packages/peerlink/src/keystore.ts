// Where private keys live: the OS credential store (macOS Keychain,
// Windows Credential Manager, Linux Secret Service) through @napi-rs/keyring.
// Without one (headless Linux, containers), a file encrypted with a
// passphrase (crypto_pwhash Argon2id + crypto_secretbox).
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { fromB64, fromUtf8, toB64, utf8 } from "@peerlink/protocol";
import { pwhashKey, secretOpen, secretSeal, sodiumReady } from "@peerlink/protocol/sodium";
import { homeFile, peerlinkHome, readJson, writeFileAtomic } from "./fsutil.ts";
import { TEST_BUILD } from "./test-build.ts";
import { SETUP_LINE } from "./version.ts";

export interface Secrets {
  sign_sk: string;
  box_sk: string;
  /** Old key pairs after rotation, kept 7 days to open messages already in flight. */
  previous?: Array<{ sign_pk: string; sign_sk: string; box_pk: string; box_sk: string; until: number }>;
  /** New keys of a rotation that the server did not confirm yet: saved first, so they are never lost. */
  next?: { sign_pk: string; sign_sk: string; box_pk: string; box_sk: string; at: number };
}

export interface KeyStore {
  kind: "os" | "file";
  load(): Promise<Secrets | null>;
  save(s: Secrets): Promise<void>;
  remove(): Promise<void>;
}

const SERVICE = "peerlink";
/** The service name of peerlink's item in the OS credential store. */
export const KEYCHAIN_SERVICE = SERVICE;

/** One credential per code and data folder (several PEERLINK_HOME folders can coexist). */
function account(code: string): string {
  return `${code}:${createHash("sha256").update(peerlinkHome()).digest("hex").slice(0, 12)}`;
}

/** The account name of the OS credential store item for this code (in this PEERLINK_HOME). */
export const keychainAccount = (code: string): string => account(code);

/** The credential store says there was no item (not an error for a delete). */
const noEntry = (e: unknown): boolean => /no (matching )?(entry|item|credential)|not found|could not be found|does not exist/i.test(String((e as Error)?.message ?? e));

/**
 * Delete one item from the OS credential store by its account name, without reading it first (uninstall
 * works even when the keys cannot be read). An item that is already gone is fine; any other error is thrown.
 */
export async function removeKeychainItem(acct: string): Promise<void> {
  const mod = await keyring();
  if (!mod) throw new Error("peerlink cannot open the system password store from here");
  try {
    deleteParts(mod, acct);
    new mod.Entry(SERVICE, acct).deletePassword();
  } catch (e) {
    if (!noEntry(e)) throw new Error((e as Error).message || String(e));
  }
}

type KeyringModule = { Entry: new (service: string, account: string) => { getPassword(): string | null; setPassword(p: string): void; deletePassword(): boolean } };

async function keyring(): Promise<KeyringModule | null> {
  try {
    return (await import("@napi-rs/keyring")) as unknown as KeyringModule;
  } catch {
    return null;
  }
}

/**
 * Windows Credential Manager holds at most 1,280 characters in one item, and keys that were changed some times are longer.
 * Then the text is in several items ("<account>:a1", ":a2", ...) and the main item names them: "#parts:a:2". The new parts
 * are written before the main item changes (letters a and b take turns), so a stop in the middle loses nothing.
 */
const PART = 1200;
const isParts = (v: string | null): { turn: string; n: number } | null => {
  const m = /^#parts:([ab]):(\d{1,2})$/.exec(v ?? "");
  return m ? { turn: m[1]!, n: Number(m[2]) } : null;
};
const partNames = (acct: string, p: { turn: string; n: number } | null): string[] => (p ? Array.from({ length: p.n }, (_, i) => `${acct}:${p.turn}${i + 1}`) : []);

/** The further items of one account (Windows only; there a read asks nobody anything). */
function partsOf(mod: KeyringModule, acct: string): string[] {
  try {
    return partNames(acct, isParts(new mod.Entry(SERVICE, acct).getPassword()));
  } catch (e) {
    if (noEntry(e)) return [];
    throw e;
  }
}

/** Delete the further items first: the main item names them, so a run that stopped can be done again. */
function deleteParts(mod: KeyringModule, acct: string, split = process.platform === "win32"): void {
  if (!split) return;
  for (const a of partsOf(mod, acct))
    try {
      new mod.Entry(SERVICE, a).deletePassword();
    } catch (e) {
      if (!noEntry(e)) throw e;
    }
}

export class OsKeyStore implements KeyStore {
  kind = "os" as const;
  constructor(
    private mod: KeyringModule,
    private code: string,
    private max = process.platform === "win32" ? PART : Infinity,
  ) {}
  private entry() {
    return new this.mod.Entry(SERVICE, account(this.code));
  }
  /** The text of all parts that a main item names; null when one is not there. */
  private joined(main: string | null): string | null {
    try {
      const all = partNames(account(this.code), isParts(main)).map((a) => new this.mod.Entry(SERVICE, a).getPassword());
      return all.every((x) => x !== null) ? all.join("") : null;
    } catch (e) {
      if (noEntry(e)) return null;
      throw e;
    }
  }
  async load(): Promise<Secrets | null> {
    let v: string | null;
    try {
      v = this.entry().getPassword();
      // Another peerlink process can save in the same moment: then the named parts are gone, and the main item names new ones.
      for (let i = 0; isParts(v); i++) {
        const whole = this.joined(v);
        if (whole !== null) v = whole;
        else if (i >= 5) throw new Error("a part of them is missing");
        else {
          await new Promise((done) => setTimeout(done, 50));
          v = this.entry().getPassword();
        }
      }
    } catch (e) {
      if (noEntry(e)) return null;
      throw new Error(`The system password store did not give peerlink its keys (${(e as Error).message}). Unlock it, then try again. In a sandbox or a remote session, use a normal terminal of this computer.`);
    }
    return v ? (JSON.parse(v) as Secrets) : null;
  }
  async save(s: Secrets): Promise<void> {
    const text = JSON.stringify(s);
    if (this.max === Infinity) return void this.entry().setPassword(text);
    const acct = account(this.code);
    let old: ReturnType<typeof isParts> = null;
    try {
      old = isParts(this.entry().getPassword());
    } catch {
      /* no item yet */
    }
    const p = text.length > this.max ? { turn: old?.turn === "a" ? "b" : "a", n: Math.ceil(text.length / this.max) } : null;
    partNames(acct, p).forEach((a, i) => new this.mod.Entry(SERVICE, a).setPassword(text.slice(i * this.max, (i + 1) * this.max)));
    this.entry().setPassword(p ? `#parts:${p.turn}:${p.n}` : text);
    for (const a of partNames(acct, old))
      try {
        new this.mod.Entry(SERVICE, a).deletePassword();
      } catch {
        /* it was gone */
      }
  }
  /** An item that is already gone is fine; any other error is thrown (it must not be hidden: KEY-021). */
  async remove(): Promise<void> {
    try {
      deleteParts(this.mod, account(this.code), this.max !== Infinity);
      this.entry().deletePassword();
    } catch (e) {
      if (!noEntry(e)) throw new Error(`The system password store refused to delete peerlink's keys: ${(e as Error).message}`);
    }
  }
}

interface EncFile {
  v: 1;
  alg: "argon2id13+xsalsa20poly1305";
  salt: string;
  ops: number;
  mem: number;
  ct: string;
}

export class FileKeyStore implements KeyStore {
  kind = "file" as const;
  private key: Uint8Array | null = null;
  constructor(private passphrase: string) {}
  private get path(): string {
    return homeFile("secrets.enc");
  }
  private params(): { ops?: number; mem?: number } {
    // Tests only: a cheap KDF so many short-lived helpers start fast.
    return TEST_BUILD && process.env.PEERLINK_TEST_FAST_KDF === "1" ? { ops: 1, mem: 8 * 1024 * 1024 } : {};
  }
  async load(): Promise<Secrets | null> {
    await sodiumReady();
    const f = await readJson<EncFile>(this.path);
    if (!f) return null;
    const { key } = pwhashKey(this.passphrase, { ops: f.ops, mem: f.mem, salt: fromB64(f.salt) });
    const pt = secretOpen(fromB64(f.ct), key);
    if (!pt) throw new Error("Wrong PEERLINK_PASSPHRASE: the private key file cannot be opened.");
    this.key = key;
    return JSON.parse(fromUtf8(pt)) as Secrets;
  }
  async save(s: Secrets): Promise<void> {
    await sodiumReady();
    const { key, params } = pwhashKey(this.passphrase, this.params());
    const f: EncFile = { v: 1, alg: "argon2id13+xsalsa20poly1305", salt: toB64(params.salt), ops: params.ops, mem: params.mem, ct: toB64(secretSeal(utf8(JSON.stringify(s)), key)) };
    await writeFileAtomic(this.path, JSON.stringify(f));
  }
  async remove(): Promise<void> {
    await fs.unlink(this.path).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
  }
}

export class KeyStoreError extends Error {}

/**
 * Pick the store. PEERLINK_KEYSTORE=file forces the encrypted file (tests, containers).
 * `existing` keeps the store recorded in identity.json.
 */
export async function openKeyStore(code: string, existing?: "os" | "file"): Promise<{ store: KeyStore; warning: string | null }> {
  const forced = process.env.PEERLINK_KEYSTORE;
  const wantFile = forced === "file" || existing === "file";
  let moduleMissing = false;
  if (!wantFile) {
    const mod = await keyring();
    moduleMissing = mod === null;
    if (mod) {
      const os = new OsKeyStore(mod, code);
      try {
        if (existing === "os") return { store: os, warning: null };
        // Probe: the store must accept and return a value.
        const probe = new mod.Entry(SERVICE, `${account(code)}:probe`);
        probe.setPassword("ok");
        const ok = probe.getPassword() === "ok";
        probe.deletePassword();
        if (ok) return { store: os, warning: null };
      } catch {
        /* no usable OS store: fall back */
      }
    }
    if (existing === "os") throw new KeyStoreError("The OS credential store is not available, but the private keys are stored there. Run peerlink on the same user account, or restore a backup with `peerlink restore`.");
  }
  const pass = process.env.PEERLINK_PASSPHRASE;
  if (!pass) {
    if (moduleMissing)
      throw new KeyStoreError(
        `peerlink cannot open the system password store: its part for this computer is not installed (npm left out optional packages, or there is none for this processor). Run: npm config delete omit, then: ${SETUP_LINE}. Or set PEERLINK_PASSPHRASE to a strong passphrase (the private keys are then kept in a file encrypted with it), and run the command again.`,
      );
    if (existing === "file")
      throw new KeyStoreError("Your peerlink keys are protected by the passphrase that you chose at setup, and it is not set here. Run: export PEERLINK_PASSPHRASE='<the same passphrase>'. Add that line to your shell profile, then start your coding agent again from a new terminal (Codex: first run: codex app-server daemon stop).");
    throw new KeyStoreError(`This computer has no password store, so peerlink keeps your private keys in a file that a passphrase protects. Choose a long passphrase, then run: export PEERLINK_PASSPHRASE='<your passphrase>' && ${SETUP_LINE}. Add the export line to your shell profile too: peerlink needs it in every session.`);
  }
  return {
    store: new FileKeyStore(pass),
    warning: forced === "file" ? null : "This computer has no password store: your private keys are in a file that PEERLINK_PASSPHRASE protects. Keep that passphrase, and set it in your shell profile.",
  };
}
