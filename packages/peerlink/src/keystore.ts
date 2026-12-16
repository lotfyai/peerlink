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
}

export interface KeyStore {
  kind: "os" | "file";
  load(): Promise<Secrets | null>;
  save(s: Secrets): Promise<void>;
  remove(): Promise<void>;
}

const SERVICE = "peerlink";

/** One credential per code and data folder (several PEERLINK_HOME folders can coexist). */
function account(code: string): string {
  return `${code}:${createHash("sha256").update(peerlinkHome()).digest("hex").slice(0, 12)}`;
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
    const v = this.entry().getPassword();
    return v ? (JSON.parse(v) as Secrets) : null;
  }
  async save(s: Secrets): Promise<void> {
    this.entry().setPassword(JSON.stringify(s));
  }
  async remove(): Promise<void> {
    try {
      this.entry().deletePassword();
    } catch {
      /* none */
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
    await fs.unlink(this.path).catch(() => {});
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
  if (!wantFile) {
    const mod = await keyring();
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
    throw new KeyStoreError("No OS credential store was found. Set PEERLINK_PASSPHRASE to a strong passphrase (the private keys are kept in a file encrypted with it), then run the command again.");
  }
  return {
    store: new FileKeyStore(pass),
    warning: forced === "file" ? null : "No OS credential store was found: the private keys are in a file encrypted with PEERLINK_PASSPHRASE. Keep that passphrase safe.",
  };
}
