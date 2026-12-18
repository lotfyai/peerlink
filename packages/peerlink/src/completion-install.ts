// The Tab key for the `peerlink` command in zsh, bash and fish: one small script for each shell, which asks
// "peerlink __complete". `peerlink setup` writes them where each shell looks by itself; it never edits a startup
// file, and never replaces or deletes a file without peerlink's marker.
// The second name, `peer`, gets the same rows, but only where setup added that name: on a computer where another program
// is named peer, the Tab key of that program stays as it is.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHome, homeFile, writeFileAtomic } from "./fsutil.ts";
import { readRecord, updateRecord, writable } from "./install.ts";

export type Shell = "zsh" | "bash" | "fish";

/** Marks a completion file that setup wrote. */
export const COMPLETION_MARKER = '# peerlink completion (written by "peerlink setup")';

/**
 * The script of one shell. A candidate ends with a space (or "/") when more can follow, so the shell must not add
 * its own. Where a file name follows (send, restore, backup), the shell completes files as usual.
 * `short`: also for the second name, `peer` (the line that peerlink gets always starts with the word peerlink).
 */
export function completionScript(shell: Shell, short = false): string {
  const names = short ? "peerlink peer" : "peerlink";
  if (shell === "zsh")
    return `#compdef ${names}
${COMPLETION_MARKER}
_peerlink() {
  local line="peerlink \${(j: :)words[2,CURRENT-1]} $PREFIX" row
  local -a rows
  case $line in
    ("peerlink send "*" the file "*|"peerlink send "*" the files "*|"peerlink restore "*|"peerlink backup "*) _files; return ;;
  esac
  # A word in quotes is the person's own text.
  [[ -z $compstate[quote] ]] || return 1
  for row in \${(f)"$(command peerlink __complete "$line" 2>/dev/null)"}; do
    # _describe reads "word:description".
    rows+=("\${\${row%%$'\\t'*}//:/\\\\:}:\${row#*$'\\t'}")
  done
  (( $#rows )) || return 1
  # -V: in peerlink's order. -U: the word can replace what is typed (SARA -> sara). -Q, -S '': exactly this word.
  _describe -V peerlink rows -U -Q -S ''
}
if [[ $funcstack[1] == _peerlink ]]; then
  _peerlink "$@"
else
  # Read by a line in ~/.zshrc, not found by zsh itself.
  (( $+functions[compdef] )) || { autoload -Uz compinit && compinit -i }
  compdef _peerlink ${names}
fi
`;
  if (shell === "bash")
    return `${COMPLETION_MARKER}
_peerlink() {
  local line="\${COMP_LINE:0:COMP_POINT}" cur sign part skip= row
  cur="\${line##*[[:space:]]}"
  COMPREPLY=()${short ? `
  case "$line" in "peer "*) line="peerlink \${line#peer }" ;; esac` : ""}
  case "$line" in
    *"peerlink send "*" the file "*|*"peerlink send "*" the files "*|*"peerlink restore "*|*"peerlink backup "*)
      # bash 3 (macOS) has no compopt.
      compopt -o default +o nospace 2>/dev/null || while IFS= read -r row; do COMPREPLY+=("$row"); done < <(compgen -f -- "$cur")
      return ;;
  esac
  # bash replaces only what follows the last ":" or "@" (COMP_WORDBREAKS): the part before it is not repeated.
  for sign in : @; do
    case "$COMP_WORDBREAKS" in *"$sign"*) ;; *) continue ;; esac
    case "$cur" in *"$sign"*) part="\${cur%"$sign"*}$sign" ;; *) continue ;; esac
    [ "\${#part}" -gt "\${#skip}" ] && skip="$part"
  done
  while IFS= read -r row; do
    row="\${row%%$'\\t'*}"
    COMPREPLY+=("\${row:\${#skip}}")
  done < <(command peerlink __complete "$line" 2>/dev/null)
}
complete -o nospace -F _peerlink ${names}
`;
  return `${COMPLETION_MARKER}
function __peerlink_complete
    set -l line (commandline -cp)${short ? `
    set line (string replace -r '^peer ' 'peerlink ' -- "$line")` : ""}
    if string match -qr 'peerlink (send .* the files?|restore|backup) ' -- "$line"
        __fish_complete_path (commandline -ct)
        return
    end
    command -q peerlink; or return
    # fish escapes a candidate and adds the space by itself, so it gets one word at a time, with no escapes.
    command peerlink __complete "$line" 2>/dev/null | string replace -r '^((?:\\\\\\\\.|[^ \\t\\\\\\\\])+) [^\\t]*' '$1' | string replace -ra '\\\\\\\\(.)' '$1'
end
complete -c peerlink -f -k -a '(__peerlink_complete)'${short ? `
complete -c peer -f -k -a '(__peerlink_complete)'` : ""}
`;
}

/** The login shell of this person ($SHELL; without it, from the user database). */
function loginShell(): string {
  let shell = process.env.SHELL;
  try {
    shell ||= os.userInfo().shell ?? "";
  } catch {
    /* no entry for this user */
  }
  return path.basename(shell ?? "");
}

const fishDir = (): string => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "fish");
const bashDir = (): string => path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "bash-completion");
const fishFile = (): string => path.join(fishDir(), "completions", "peerlink.fish");
const bashFile = (): string => path.join(bashDir(), "completions", "peerlink");
/** fish and bash load a file by the name of the command: the second name has its own file, with the same script. */
const fishPeerFile = (): string => path.join(fishDir(), "completions", "peer.fish");
const bashPeerFile = (): string => path.join(bashDir(), "completions", "peer");
/** Folders that zsh searches by itself. PEERLINK_ZSH_DIRS (a list like PATH) replaces them. */
const zshDirs = (): string[] => (process.env.PEERLINK_ZSH_DIRS ?? ["/opt/homebrew/share/zsh/site-functions", "/usr/local/share/zsh/site-functions"].join(path.delimiter)).split(path.delimiter).filter(Boolean);
/** No zsh folder fits: here, and ~/.zshrc reads it with one line. */
const zshOwnFile = (): string => homeFile(path.join("completions", "_peerlink"));

const isDir = (dir: string): Promise<boolean> => fs.stat(dir).then((s) => s.isDirectory(), () => false);

/** "own": peerlink's completion file. "foreign": anything else there, also a link. */
async function slot(file: string): Promise<"absent" | "own" | "foreign"> {
  const st = await fs.lstat(file).catch(() => null);
  if (!st) return "absent";
  const text = st.isFile() ? await fs.readFile(file, "utf8").catch(() => "") : "";
  return text.split("\n").includes(COMPLETION_MARKER) ? "own" : "foreign";
}

/** Where each shell of this person gets its file. `second`: a file for the name `peer` alone (written only with that name). */
async function targets(): Promise<Array<{ shell: Shell; file: string; second?: boolean }>> {
  const login = loginShell();
  const out: Array<{ shell: Shell; file: string; second?: boolean }> = [];
  if (await isDir(fishDir())) out.push({ shell: "fish", file: fishFile() }, { shell: "fish", file: fishPeerFile(), second: true });
  if (login === "bash" || (await isDir(bashDir()))) out.push({ shell: "bash", file: bashFile() }, { shell: "bash", file: bashPeerFile(), second: true });
  if (login === "zsh") {
    let file = zshOwnFile();
    for (const d of zshDirs())
      if ((await isDir(d)) && (await writable(d))) {
        file = path.join(d, "_peerlink");
        break;
      }
    out.push({ shell: "zsh", file });
  }
  return out;
}

/** The line for ~/.zshrc that reads peerlink's own zsh file, or null when it is there already. */
async function zshLine(file: string): Promise<{ file: string; line: string } | null> {
  const dir = process.env.ZDOTDIR || os.homedir();
  const rc = await fs.readFile(path.join(dir, ".zshrc"), "utf8").catch(() => "");
  const short = file.startsWith(`${os.homedir()}${path.sep}`) ? file.slice(os.homedir().length + 1) : null;
  // 2>/dev/null: after an uninstall the line does nothing, also when it stays.
  const line = `source ${short && /^[\w./-]+$/.test(short) ? `~/${short}` : `'${file.replace(/'/g, "'\\''")}'`} 2>/dev/null`;
  if (rc.split("\n").some((l) => l.trim() === line)) return null;
  return { file: process.env.ZDOTDIR ? path.join(dir, ".zshrc") : "~/.zshrc", line };
}

/**
 * Write the files of the shells that this person has. The answer: the line that zsh still needs, or null.
 * `short`: setup added the second name, `peer`. Without it no file names `peer`, and a file of an earlier setup for that
 * name is taken away (never a file without peerlink's marker: another program named peer can have its own).
 */
export async function installCompletions(short = false): Promise<{ file: string; line: string } | null> {
  if (process.platform === "win32") return null;
  let need: { file: string; line: string } | null = null;
  for (const { shell, file, second } of await targets()) {
    const is = await slot(file);
    if (is === "foreign") continue;
    if (second && !short) {
      if (is === "own") await fs.rm(file, { force: true }).catch(() => {});
      continue;
    }
    try {
      // Recorded before the file is there, so uninstall always knows it.
      const before = (await readRecord())?.completions;
      await updateRecord({ completions: [...new Set([...(Array.isArray(before) ? before : []), file])] });
      if (file === zshOwnFile()) await ensureHome();
      await fs.mkdir(path.dirname(file), { recursive: true });
      await writeFileAtomic(file, completionScript(shell, short), { mode: 0o644 });
      if (file === zshOwnFile()) need = await zshLine(file);
    } catch {
      /* a closed folder: that shell has no Tab for peerlink, and the rest works */
    }
  }
  return need;
}

/** Delete the files that setup recorded; with no record, the ones with peerlink's marker in the usual places. */
export async function removeCompletions(recorded: unknown): Promise<string[]> {
  const notes: string[] = [];
  const known = Array.isArray(recorded) ? recorded.filter((f): f is string => typeof f === "string" && path.isAbsolute(f)) : null;
  for (const file of known ?? [fishFile(), bashFile(), fishPeerFile(), bashPeerFile(), ...zshDirs().map((d) => path.join(d, "_peerlink"))]) {
    const is = await slot(file);
    if (is === "foreign" && known) notes.push(`${file} is not peerlink's completion file any more, so peerlink did not delete it.`);
    if (is === "own") await fs.rm(file, { force: true }).catch((e: Error) => notes.push(`peerlink could not delete ${file} (${e.message}). Delete it yourself.`));
  }
  return notes;
}
