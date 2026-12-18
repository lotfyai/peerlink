// PowerShell and cmd write paths and commands in ways that the guard's rules for sh do not read: `$env:USERPROFILE`,
// .s`sh, ^, \, registry keys, profiles, scheduled tasks. A guarded turn runs no such command without its user. This file
// says which ones read secrets or change what runs later (they are refused for good), and which ones hide what they do
// (encoded, made from pieces, or loaded from the network). Refusing a harmless command is fine here.

/** The text without the signs that change nothing: ` in PowerShell, ^ in cmd, quotes, "+" between strings; / for \. */
const plain = (text) => text.replace(/[`^]/g, "").replace(/["']\s*\+\s*["']/g, "").replace(/["'“”‘’]/g, "").replace(/\\/g, "/").replace(/\/{2,}/g, "/").toLowerCase();

const SECRET =
  /(?:^|[\s/(={,;])\.(?:ssh|aws|azure|kube|docker|gnupg|claude|peerlink|password-store|netrc|npmrc|pypirc|git-credentials|pgpass|claude\.json|vault-token|env(?:\.\w+)?)(?=$|[\s/)},;*])|\.codex\/(?:auth\.json|sessions|history)|consolehost_history|psreadline|microsoft\/(?:credentials|protect|vault|systemcertificates|crypto)|\/(?:google\/chrome|microsoft\/edge|bravesoftware|mozilla)\/|1password|gcloud|github cli|\bcmdkey\b|vaultcmd|get-storedcredential|get-secret\b|convertfrom-securestring|\bcert:|\breg(?:\.exe)?\s+(?:save|export)\b|\b(?:sam|security|ntds\.dit)\b.*\b(?:copy|save)\b|get-clipboard|get-(?:childitem|item|content)\s+env:|\bgci\s+env:|\bls\s+env:|\bdir\s+env:/;

const LATER =
  /\$profile\b|profile\.ps1|start menu\/programs\/startup|shell:startup|currentversion\/(?:run|runonce|policies\/explorer\/run|winlogon)|scheduledtask|schtasks|\bat(?:\.exe)?\s+\d|new-service|set-service|\bsc(?:\.exe)?\s+(?:create|config)|register-(?:wmi|cim|object|engine)\w*event|set-wmiinstance|commandprocessor.*autorun|set-executionpolicy|\.(?:claude|codex|gemini|opencode|agents?|husky|githooks)(?:\/|\b)|agents\.override\.md|\.mcp\.json|\.git\/(?:hooks|config)|setenvironmentvariable|\bsetx\b|hk(?:cu|lm):?\/environment|\.(?:bashrc|bash_profile|profile|zshrc)\b/;

const HIDDEN = /-e(?:nc|ncodedcommand|c)?\s+[a-z0-9+/=]{16,}|frombase64string|\biex\b|invoke-expression|\[scriptblock\]::create|downloadstring|downloadfile|invoke-webrequest[^|]*\|[^|]*(?:iex|invoke)|\[char\]\s*\d|-join\s*\(|-f\s*\(|\[system\.reflection|add-type\b|assembly\]::load/;

/** What is wrong with a PowerShell or cmd command in a guarded turn: "secret", "always", "hidden", or null. */
export function windowsDanger(text) {
  const t = plain(String(text));
  return SECRET.test(t) ? "secret" : LATER.test(t) ? "always" : HIDDEN.test(t) ? "hidden" : null;
}

/** Files that Windows or PowerShell runs by itself (a path in lower case, with "/"). */
export const WINDOWS_AUTOSTART = /\/start menu\/programs\/startup(\/|$)|\/(windows)?powershell\/([^/]+\/)*[^/]*profile\.ps1$|\/system32\/(tasks|grouppolicy)(\/|$)/;

/** Further places with secrets under the user's folder. */
export const WINDOWS_SECRET_DIRS = [
  "AppData/Roaming/Microsoft/Credentials", "AppData/Local/Microsoft/Credentials", "AppData/Roaming/Microsoft/Protect", "AppData/Roaming/Microsoft/Crypto", "AppData/Local/Microsoft/Vault", "AppData/Roaming/Microsoft/Vault",
  "AppData/Roaming/Microsoft/Windows/PowerShell/PSReadLine", "AppData/Roaming/gcloud", "AppData/Roaming/GitHub CLI", "AppData/Roaming/BraveSoftware", "AppData/Local/BraveSoftware", "AppData/Local/1Password", "AppData/Roaming/npm/etc",
];

/** A drive as Git Bash writes it: /c/Users/x (and /cygdrive/c/Users/x) is c:/Users/x. */
export const drivePath = (p) => p.replace(/^[\\/](?:cygdrive[\\/])?([a-z])(?=[\\/]|$)/i, (_, d) => `${d}:/`).replace(/^([a-z]:)\/[\\/]/i, "$1/");
