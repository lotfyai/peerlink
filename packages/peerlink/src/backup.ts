// `peerlink backup` / `peerlink restore`: the identity (with private keys)
// and contacts, encrypted with a passphrase (crypto_pwhash Argon2id + secretbox).
import { promises as fs } from "node:fs";
import { fromB64, fromUtf8, toB64, utf8 } from "@peerlink/protocol";
import { pwhashKey, secretOpen, secretSeal, sodiumReady } from "@peerlink/protocol/sodium";
import { Identity, loadIdentity, saveIdentity, type IdentityFile } from "./identity.ts";
import { openKeyStore, type Secrets } from "./keystore.ts";
import { homeFile, readJson, writeFileAtomic } from "./fsutil.ts";

interface BackupFile {
  kind: "peerlink-backup";
  v: 1;
  code: string;
  created_at: number;
  kdf: { alg: "argon2id13"; salt: string; ops: number; mem: number };
  ct: string;
}

interface BackupBody {
  identity: IdentityFile;
  secrets: Secrets;
  contacts: unknown;
}

export async function backup(file: string, passphrase: string): Promise<string> {
  if (passphrase.length < 10) throw new Error("Use a passphrase of at least 10 characters.");
  await sodiumReady();
  const id = await loadIdentity();
  if (!id) throw new Error("No identity to back up yet.");
  const body: BackupBody = { identity: id.file, secrets: id.secrets, contacts: await readJson(homeFile("contacts.json")) };
  const fast = process.env.VITEST && process.env.PEERLINK_TEST_FAST_KDF === "1" ? { ops: 1, mem: 8 * 1024 * 1024 } : {};
  const { key, params } = pwhashKey(passphrase, fast);
  const out: BackupFile = {
    kind: "peerlink-backup",
    v: 1,
    code: id.code,
    created_at: Date.now(),
    kdf: { alg: "argon2id13", salt: toB64(params.salt), ops: params.ops, mem: params.mem },
    ct: toB64(secretSeal(utf8(JSON.stringify(body)), key)),
  };
  await writeFileAtomic(file, JSON.stringify(out, null, 2));
  return id.code;
}

export async function restore(file: string, passphrase: string, opts: { force?: boolean } = {}): Promise<string> {
  await sodiumReady();
  const raw = JSON.parse(await fs.readFile(file, "utf8")) as BackupFile;
  if (raw.kind !== "peerlink-backup" || raw.v !== 1) throw new Error("This is not a peerlink backup file.");
  const { key } = pwhashKey(passphrase, { ops: raw.kdf.ops, mem: raw.kdf.mem, salt: fromB64(raw.kdf.salt) });
  const pt = secretOpen(fromB64(raw.ct), key);
  if (!pt) throw new Error("Wrong passphrase, or the backup file is damaged.");
  const body = JSON.parse(fromUtf8(pt)) as BackupBody;
  const current = await loadIdentity().catch(() => null);
  if (current && current.code !== body.identity.code && !opts.force) {
    throw new Error(`This device already has identity ${current.code}. Run restore with --force to replace it.`);
  }
  const { store } = await openKeyStore(body.identity.code);
  const fileData: IdentityFile = { ...body.identity, keystore: store.kind };
  await saveIdentity(new Identity(fileData, body.secrets, store));
  if (body.contacts && !(await readJson(homeFile("contacts.json")))) await writeFileAtomic(homeFile("contacts.json"), JSON.stringify(body.contacts, null, 2));
  return body.identity.code;
}
