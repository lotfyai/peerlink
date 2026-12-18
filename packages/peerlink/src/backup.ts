// `peerlink backup` / `peerlink restore`: the identity (with private keys)
// and contacts, encrypted with a passphrase (crypto_pwhash Argon2id + secretbox).
import { allEndpoints } from "./endpoints.ts";
import { updateState } from "./store.ts";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { fromB64, fromUtf8, toB64, utf8 } from "@peerlink/protocol";
import { pwhashKey, secretOpen, secretSeal, sodiumReady } from "@peerlink/protocol/sodium";
import { Identity, identityPath, loadIdentity, saveIdentity, type IdentityFile } from "./identity.ts";
import { KEYCHAIN_SERVICE, keychainAccount, openKeyStore, removeKeychainItem, type Secrets } from "./keystore.ts";
import { homeFile, readJson, writeFileAtomic } from "./fsutil.ts";
import { recordKeychain } from "./install.ts";
import { TEST_BUILD } from "./test-build.ts";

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
  /** The ids of the shared sessions and who they are shared with (a restore tells them that these sessions are gone). */
  shares?: Array<{ id: string; codes: string[] }>;
}

/** The shortest passphrase for a backup. */
export const MIN_PASSPHRASE = 10;

export async function backup(file: string, passphrase: string): Promise<string> {
  if (passphrase.length < MIN_PASSPHRASE) throw new Error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`);
  if (existsSync(file)) throw new Error(`${file} already exists, so nothing was written. Type another file name: peerlink backup <file>`);
  if (!existsSync(path.dirname(path.resolve(file)))) throw new Error(`The folder ${path.dirname(path.resolve(file))} does not exist.`);
  await sodiumReady();
  const id = await loadIdentity();
  if (!id) throw new Error("No identity to back up yet.");
  const body: BackupBody = { identity: id.file, secrets: id.secrets, contacts: await readJson(homeFile("contacts.json")), shares: (await allEndpoints()).filter((e) => e.shares.length).map((e) => ({ id: e.id, codes: e.shares })) };
  const fast = TEST_BUILD && process.env.PEERLINK_TEST_FAST_KDF === "1" ? { ops: 1, mem: 8 * 1024 * 1024 } : {};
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
  const text = await fs.readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => {
    throw e.code === "ENOENT" ? new Error(`${file} does not exist.`) : e;
  });
  let raw: BackupFile | null = null;
  try {
    raw = JSON.parse(text) as BackupFile | null;
  } catch {
    /* not JSON: not a backup */
  }
  if (raw?.kind !== "peerlink-backup" || raw.v !== 1 || !raw.kdf) throw new Error("This is not a peerlink backup file, or it is damaged.");
  const { key } = pwhashKey(passphrase, { ops: raw.kdf.ops, mem: raw.kdf.mem, salt: fromB64(raw.kdf.salt) });
  const pt = secretOpen(fromB64(raw.ct), key);
  if (!pt) throw new Error("Wrong passphrase, or the backup file is damaged.");
  const body = JSON.parse(fromUtf8(pt)) as BackupBody;
  // identity.json (public data) names the current identity even when its keys cannot be read.
  const current = await readJson<{ code?: unknown; keystore?: unknown; sign_pk?: unknown }>(identityPath()).catch(() => null);
  const currentCode = typeof current?.code === "string" ? current.code : null;
  if (currentCode && currentCode !== body.identity.code && !opts.force) {
    throw new Error(`This device already has identity ${currentCode}. Run restore with --force to replace it.`);
  }
  // The same code with other keys: one of the two is from before a key change, and the server takes only the newer.
  if (currentCode === body.identity.code && current?.sign_pk !== body.identity.sign_pk && !opts.force) {
    throw new Error(`This device already has ${currentCode}, with other keys than the backup (the keys were changed after one of them was saved). If peerlink works here, keep it as it is. To use the keys of the backup, run restore with --force.`);
  }
  const { store } = await openKeyStore(body.identity.code);
  const fileData: IdentityFile = { ...body.identity, keystore: store.kind };
  // Another identity: the contacts, shares, webhooks and server state of the old one do not belong to the new
  // keys. They stay next to the new files as *.old.
  if (currentCode && currentCode !== body.identity.code)
    for (const f of ["contacts.json", "state.json", "endpoints.json", "hooks.json", "mcp.json", "chat.json"])
      await fs.rename(homeFile(f), homeFile(`${f}.old`)).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      });
  // Last of these steps: a stop before it leaves the old identity, and the next restore does all of them again.
  await saveIdentity(new Identity(fileData, body.secrets, store));
  // The sessions of the other computer do not exist here: their contacts hear it, and see only the sessions shared from now on.
  if (body.shares?.length && !existsSync(homeFile("endpoints.json")))
    await updateState((s) => {
      s.control_out = [...(s.control_out ?? []), ...body.shares!.flatMap((e) => e.codes.map((code) => ({ code, op: "unshare" as const, endpoint: e.id, at: Date.now() })))].slice(-200);
    });
  if (body.contacts && !(await readJson(homeFile("contacts.json")))) await writeFileAtomic(homeFile("contacts.json"), JSON.stringify(body.contacts, null, 2));
  // The replaced identity's keys must not stay behind: its keychain item (another account name), or its
  // key file when the new keys went to the keychain. (A key file of the new identity was just overwritten.)
  if (currentCode && currentCode !== body.identity.code) {
    if (current?.keystore === "os")
      await removeKeychainItem(keychainAccount(currentCode)).catch((e: Error) => {
        throw new Error(`Restored identity ${body.identity.code}, but the keys of the replaced identity ${currentCode} stay in the system password store (${e.message}).`);
      });
    else if (current?.keystore === "file" && store.kind === "os") await fs.unlink(homeFile("secrets.enc")).catch(() => {});
  }
  await recordKeychain(store.kind === "os" ? { service: KEYCHAIN_SERVICE, account: keychainAccount(body.identity.code) } : null);
  return body.identity.code;
}
