// Stable session names: the project folder name, plus a short hash of the
// absolute path when another folder with the same name already uses it.
import { createHash } from "node:crypto";
import path from "node:path";
import { isSessionName, sessionNameFromFolder } from "@peerlink/protocol";
import { homeFile, readJson, updateJson } from "./fsutil.ts";

interface Registry {
  v: 1;
  /** session name -> absolute folder */
  names: Record<string, string>;
}

export function projectDir(): string {
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

export async function stableSessionName(dir = projectDir()): Promise<string> {
  const env = process.env.PEERLINK_NAME;
  if (env) {
    if (!isSessionName(env)) throw new Error(`PEERLINK_NAME "${env}" is not valid: use 1-40 lowercase letters, digits, "-" or "_"`);
    return env;
  }
  const abs = path.resolve(dir);
  const base = sessionNameFromFolder(path.basename(abs));
  const reg = (await readJson<Registry>(homeFile("sessions.json"))) ?? { v: 1, names: {} };
  for (const [name, p] of Object.entries(reg.names)) if (p === abs) return name;
  let name = base;
  if (reg.names[base] && reg.names[base] !== abs) {
    name = `${base}-${createHash("sha256").update(abs).digest("hex").slice(0, 4)}`;
  }
  await updateJson<Registry>("sessions", () => ({ v: 1, names: {} }), (r) => {
    r.names[name] ??= abs;
  });
  return name;
}
