// Always on, in every approval level: the contents of secret files on this machine are never sent
// to anyone. Before a message goes out, the helper reads the secret files it knows (small files
// only) and blocks the message when it contains one of their secret values.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { projectDir } from "./session-name.ts";

const MAX_FILE = 256 * 1024;
const SECRET_KEY = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|PWD|AUTH|PRIVATE|CREDENTIAL|DSN|DATABASE_URL|CONNECTION_STRING|SIGNING|WEBHOOK)/i;
/** Example files hold no real secrets. */
const EXAMPLE = /\.(example|sample|template|dist|defaults?)$/i;

function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function readSmall(f: string): string | null {
  try {
    const st = statSync(f);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    return readFileSync(f, "utf8");
  } catch {
    return null;
  }
}

/** KEY=VALUE files (.env, .dev.vars): values of secret-looking keys, and any long random value. */
function envValues(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]\s*(.*)$/.exec(line);
    if (!m) continue;
    const v = m[2]!.trim().replace(/^(['"])(.*)\1$/, "$2").replace(/\s+#.*$/, "");
    if (v.length >= 8 && (SECRET_KEY.test(m[1]!) || (v.length >= 16 && entropy(v) >= 3.5))) out.push(v);
  }
  return out;
}

/** Any other credential file: every long, random-looking token, and the base64 lines of PEM blocks. */
function tokenValues(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/[A-Za-z0-9+/=_\-.~:@]{16,}/g)) {
    const t = m[0].replace(/^[:@]+|[:@]+$/g, "");
    if (t.length >= 16 && entropy(t) >= 3.5 && !/^(https?|ssh|git):/i.test(t)) out.push(t);
  }
  for (const line of text.split(/\r?\n/)) if (/^[A-Za-z0-9+/=]{40,}$/.test(line.trim())) out.push(line.trim());
  return out;
}

/** The secret files peerlink knows on this machine: in the project folder and in the home folder. */
export function secretFiles(dir = projectDir(), home = os.homedir()): Array<{ file: string; kind: "env" | "token" }> {
  const out: Array<{ file: string; kind: "env" | "token" }> = [];
  try {
    for (const n of readdirSync(dir)) {
      if ((/^\.env(\..+)?$/.test(n) || /^\.dev\.vars(\..+)?$/.test(n)) && !EXAMPLE.test(n)) out.push({ file: path.join(dir, n), kind: "env" });
    }
  } catch {
    /* no folder */
  }
  try {
    for (const n of readdirSync(path.join(home, ".ssh"))) {
      if (/^id_[A-Za-z0-9_]+$/.test(n) || /\.pem$|\.key$/.test(n)) out.push({ file: path.join(home, ".ssh", n), kind: "token" });
    }
  } catch {
    /* no ~/.ssh */
  }
  for (const rel of [
    ".aws/credentials",
    ".config/gcloud/application_default_credentials.json",
    ".azure/accessTokens.json",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
    ".docker/config.json",
    ".kube/config",
    ".config/gh/hosts.yml",
  ]) {
    const f = path.join(home, rel);
    if (existsSync(f)) out.push({ file: f, kind: "token" });
  }
  return out;
}

/** The secret file whose content appears in `text`, or null. */
export function findSecretFileContent(text: string, files = secretFiles()): string | null {
  const squeezed = text.replace(/\s+/g, "");
  for (const { file, kind } of files) {
    const body = readSmall(file);
    if (!body) continue;
    const values = kind === "env" ? envValues(body) : tokenValues(body);
    for (const v of values.slice(0, 500)) {
      if (text.includes(v) || (v.length >= 24 && squeezed.includes(v))) return file;
    }
  }
  return null;
}

/** How a secret file is named to the user: relative to the project or to the home folder. */
export function shownPath(file: string, dir = projectDir(), home = os.homedir()): string {
  // Shown to the user: "/" on every system, also on Windows ("~/.ssh/id_ed25519").
  const slash = (p: string) => p.split(path.sep).join("/");
  if (file.startsWith(dir + path.sep)) return slash(path.relative(dir, file));
  if (file.startsWith(home + path.sep)) return `~/${slash(path.relative(home, file))}`;
  return path.basename(file);
}
