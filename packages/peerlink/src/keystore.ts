// Where private keys live: the OS credential store (macOS Keychain,
// Windows Credential Manager, Linux Secret Service) through @napi-rs/keyring.
// Without one (headless Linux, containers), a file encrypted with a
// passphrase (crypto_pwhash Argon2id + crypto_secretbox).
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { fromB64, fromUtf8, toB64, utf8 } from "@peerlink/protocol";
import { pwhashKey, secretOpen, secretSeal, sodiumReady } from "@peerlink/protocol/sodium";
import { homeFile, peerlinkHome, readJson, writeFileAtomic } from "./fsutil.ts";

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

export class OsKeyStore implements KeyStore {
  kind = "os" as const;
  constructor(
    private mod: KeyringModule,
    private code: string,
  ) {}
  private entry() {
    return new this.mod.Entry(SERVICE, account(this.code));
  }
  async load(): Promise<Secrets | null> {
    let v: string | null;
    try {
      v = this.entry().getPassword();
    } catch (e) {
      if (noEntry(e)) return null;
      throw new Error(`The system password store did not give peerlink its keys (${(e as Error).message}). Unlock it, then try again. In a sandbox or a remote session, use a normal terminal of this computer.`);
    }
    return v ? (JSON.parse(v) as Secrets) : null;
  }
  async save(s: Secrets): Promise<void> {
    this.entry().setPassword(JSON.stringify(s));
  }
  /** An item that is already gone is fine; any other error is thrown (it must not be hidden: KEY-021). */
  async remove(): Promise<void> {
    try {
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
    return process.env.VITEST && process.env.PEERLINK_TEST_FAST_KDF === "1" ? { ops: 1, mem: 8 * 1024 * 1024 } : {};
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
        "peerlink cannot open the system password store: its part for this computer is not installed (npm left out optional packages, or there is none for this processor). Run: npm config delete omit, then: npx -y peerlink-cli setup. Or set PEERLINK_PASSPHRASE to a strong passphrase (the private keys are then kept in a file encrypted with it), and run the command again.",
      );
    if (existing === "file")
      throw new KeyStoreError("Your peerlink keys are protected by the passphrase that you chose at setup, and it is not set here. Run: export PEERLINK_PASSPHRASE='<the same passphrase>'. Add that line to your shell profile, then start your coding agent again from a new terminal (Codex: first run: codex app-server daemon stop).");
    throw new KeyStoreError("This computer has no password store, so peerlink keeps your private keys in a file that a passphrase protects. Choose a long passphrase, then run: export PEERLINK_PASSPHRASE='<your passphrase>' && npx -y peerlink-cli setup. Add the export line to your shell profile too: peerlink needs it in every session.");
  }
  return {
    store: new FileKeyStore(pass),
    warning: forced === "file" ? null : "This computer has no password store: your private keys are in a file that PEERLINK_PASSPHRASE protects. Keep that passphrase, and set it in your shell profile.",
  };
}
