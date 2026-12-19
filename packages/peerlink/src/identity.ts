// identity.json keeps PUBLIC data only. Private keys live in the key store
// (OS credential store, or a passphrase-encrypted file): see keystore.ts.
import os from "node:os";
import { promises as fs } from "node:fs";
import { deriveCode, fromB64, keyDigits, keyFingerprint, toB64, type PublicKeys } from "@peerlink/protocol";
import { genBoxKeyPair, genSignKeyPair, sodiumReady } from "@peerlink/protocol/sodium";
import { ensureHome, homeFile, readJson, withLock, writeFileAtomic } from "./fsutil.ts";
import { openKeyStore, type KeyStore, type Secrets } from "./keystore.ts";
import { SETUP_LINE } from "./version.ts";

export interface IdentityFile {
  v: 2;
  code: string;
  display_name: string;
  /** Home relay origin, e.g. https://relay.example.com */
  relay: string | null;
  sign_pk: string;
  box_pk: string;
  /** Where the private keys are. */
  keystore: "os" | "file";
  created_at: number;
}

/** Version 1 kept the private keys inside identity.json. */
interface IdentityFileV1 {
  v: 1;
  code: string;
  display_name: string;
  relay: string | null;
  sign: { pk: string; sk: string };
  box: { pk: string; sk: string };
  previous?: Array<{ sign: { pk: string; sk: string }; box: { pk: string; sk: string }; until: number }>;
  created_at: number;
}

export class Identity {
  constructor(
    public file: IdentityFile,
    public secrets: Secrets,
    public store: KeyStore,
  ) {}

  get code(): string {
    return this.file.code;
  }
  get relay(): string | null {
    return this.file.relay;
  }
  get displayName(): string {
    return this.file.display_name;
  }
  get signPk(): Uint8Array {
    return fromB64(this.file.sign_pk);
  }
  get signSk(): Uint8Array {
    return fromB64(this.secrets.sign_sk);
  }
  get boxPk(): Uint8Array {
    return fromB64(this.file.box_pk);
  }
  get boxSk(): Uint8Array {
    return fromB64(this.secrets.box_sk);
  }
  get publicKeys(): PublicKeys {
    return { sign: this.signPk, box: this.boxPk };
  }
  get publicKeysB64(): { sign_pk: string; box_pk: string } {
    return { sign_pk: this.file.sign_pk, box_pk: this.file.box_pk };
  }
  /** Box key pairs that can open incoming messages: current first, then unexpired old ones. */
  get boxKeyPairs(): Array<{ pk: Uint8Array; sk: Uint8Array }> {
    const now = Date.now();
    return [
      { pk: this.boxPk, sk: this.boxSk },
      ...(this.secrets.previous ?? []).filter((p) => p.until > now).map((p) => ({ pk: fromB64(p.box_pk), sk: fromB64(p.box_sk) })),
    ];
  }
  fingerprint(): string {
    return keyFingerprint(this.publicKeys);
  }
  digits(): string {
    return keyDigits(this.publicKeys);
  }
  /** Never include private keys. */
  toJSON(): unknown {
    return { code: this.code, relay: this.relay, display_name: this.displayName, ...this.publicKeysB64 };
  }
}

/** This computer's login name (a container can run with a user id that has no name). */
export function loginName(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER || "peerlink user";
  }
}

export const identityPath = (): string => homeFile("identity.json");

export function normalizeRelay(url: string): string {
  const u = new URL(url);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && /^(localhost|127\.0\.0\.1)$/.test(u.hostname))) {
    throw new Error("relay URL must use https (http is allowed only for localhost)");
  }
  return `${u.protocol}//${u.host}`;
}

/** Warnings from the key store (shown once by the CLI). */
export const keystoreWarnings: string[] = [];

export async function loadIdentity(): Promise<Identity | null> {
  await sodiumReady();
  const raw = await readJson<IdentityFile | IdentityFileV1>(identityPath());
  if (!raw) return null;
  const st = await fs.stat(identityPath());
  if ((st.mode & 0o077) !== 0) await fs.chmod(identityPath(), 0o600);
  if (raw.v === 1) return migrateV1(raw);
  const { store } = await openKeyStore(raw.code, raw.keystore);
  const sandbox = raw.keystore === "os" && Boolean(process.env.CODEX_SANDBOX || process.env.CODEX_SANDBOX_NETWORK_DISABLED);
  const secrets = await store.load().catch((e: unknown) => {
    if (sandbox) return null;
    throw e;
  });
  if (!secrets) {
    // Inside an agent's sandbox (for example a Codex shell command) the OS credential store is closed:
    // the keys are not missing, peerlink only cannot read them there.
    if (sandbox)
      throw new Error("peerlink cannot read its keys inside the Codex sandbox (the sandbox closes the system keychain). Use peerlink in Codex through its tools: type a peerlink command in a Codex session, then start Codex again in that folder.");
    throw new Error(
      `peerlink could not read the private keys for ${raw.code} from the ${raw.keystore === "os" ? "OS credential store" : "key file"}. If this runs inside a sandbox, run it in a normal terminal. If the keys are really gone, restore a backup: peerlink restore <file>. With no backup, start again with a new code: peerlink uninstall --yes --local, then: ${SETUP_LINE}`,
    );
  }
  return new Identity(raw, secrets, store);
}

async function migrateV1(v1: IdentityFileV1): Promise<Identity> {
  const { store, warning } = await openKeyStore(v1.code);
  if (warning) keystoreWarnings.push(warning);
  const secrets: Secrets = {
    sign_sk: v1.sign.sk,
    box_sk: v1.box.sk,
    previous: (v1.previous ?? []).map((p) => ({ sign_pk: p.sign.pk, sign_sk: p.sign.sk, box_pk: p.box.pk, box_sk: p.box.sk, until: p.until })),
  };
  const file: IdentityFile = { v: 2, code: v1.code, display_name: v1.display_name, relay: v1.relay, sign_pk: v1.sign.pk, box_pk: v1.box.pk, keystore: store.kind, created_at: v1.created_at };
  const id = new Identity(file, secrets, store);
  await saveIdentity(id);
  return id;
}

/** Create the identity on first run: keys in the key store, public data in identity.json (mode 600). */
export async function loadOrCreateIdentity(opts: { relay?: string | null; displayName?: string } = {}): Promise<{ identity: Identity; created: boolean }> {
  await sodiumReady();
  await ensureHome();
  return withLock("identity", async () => {
    const existing = await loadIdentity();
    if (existing) {
      if (opts.relay && !existing.file.relay) {
        existing.file.relay = normalizeRelay(opts.relay);
        await saveIdentity(existing);
      }
      return { identity: existing, created: false };
    }
    const sign = genSignKeyPair();
    const box = genBoxKeyPair();
    const code = deriveCode({ sign: sign.pk, box: box.pk });
    const { store, warning } = await openKeyStore(code);
    if (warning) keystoreWarnings.push(warning);
    const relay = opts.relay ? normalizeRelay(opts.relay) : process.env.PEERLINK_RELAY ? normalizeRelay(process.env.PEERLINK_RELAY) : null;
    const file: IdentityFile = {
      v: 2,
      code,
      display_name: opts.displayName || process.env.PEERLINK_DISPLAY_NAME || loginName(),
      relay,
      sign_pk: toB64(sign.pk),
      box_pk: toB64(box.pk),
      keystore: store.kind,
      created_at: Date.now(),
    };
    const identity = new Identity(file, { sign_sk: toB64(sign.sk), box_sk: toB64(box.sk) }, store);
    await saveIdentity(identity);
    return { identity, created: true };
  });
}

export async function saveIdentity(id: Identity, opts: { keysToo?: boolean } = { keysToo: true }): Promise<void> {
  await ensureHome();
  if (opts.keysToo !== false) await id.store.save(id.secrets);
  await writeFileAtomic(identityPath(), JSON.stringify(id.file, null, 2));
}

/**
 * A key change whose answer got lost: the keys that the server has decide. "new": the new keys are in use now.
 * "old": nothing changed. "unknown": the server cannot be reached, so both key pairs stay saved.
 */
export async function finishKeyChange(id: Identity, http: { getKeys(code: string): Promise<{ sign_pk: string; box_pk: string } | null> }): Promise<"new" | "old" | "unknown"> {
  const n = id.secrets.next;
  if (!n) return "old";
  const at = await http.getKeys(id.code).catch(() => undefined);
  if (at === undefined) return "unknown";
  const switched = at?.sign_pk === n.sign_pk && at.box_pk === n.box_pk;
  if (switched) applyRotation(id, { sign: { pk: fromB64(n.sign_pk), sk: fromB64(n.sign_sk) }, box: { pk: fromB64(n.box_pk), sk: fromB64(n.box_sk) } });
  else delete id.secrets.next;
  await saveIdentity(id);
  return switched ? "new" : "old";
}

export function applyRotation(id: Identity, next: { sign: { pk: Uint8Array; sk: Uint8Array }; box: { pk: Uint8Array; sk: Uint8Array } }): void {
  delete id.secrets.next;
  const prev = id.secrets.previous ?? [];
  prev.unshift({ sign_pk: id.file.sign_pk, sign_sk: id.secrets.sign_sk, box_pk: id.file.box_pk, box_sk: id.secrets.box_sk, until: Date.now() + 7 * 24 * 3600 * 1000 });
  id.secrets.previous = prev.slice(0, 3);
  id.file.sign_pk = toB64(next.sign.pk);
  id.file.box_pk = toB64(next.box.pk);
  id.secrets.sign_sk = toB64(next.sign.sk);
  id.secrets.box_sk = toB64(next.box.sk);
}
