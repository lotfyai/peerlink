// What Windows has in place of `ps`: one question to Windows PowerShell (about a quarter of a second, the first time up to
// three). So the hooks use it only where nothing else tells the answer; Claude Code gives its process id in CLAUDE_PID.
import { execFile, execFileSync } from "node:child_process";
import path from "node:path";

export const WINDOWS = process.platform === "win32";

/**
 * Codex on Windows: its hooks run in a shell of their own, so finding the Codex process would cost that question at every
 * tool call. All Codex windows count as one process there, as with Codex's shared process on macOS and Linux; the
 * conversation tells them apart. The number is the process id of Windows itself: it always runs and is nobody's window.
 */
export const CODEX_ON_WINDOWS = 4;

// Through .NET, with no PowerShell module: in the small environment that Codex gives its helper, loading one never ends.
const QUERY =
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8;([wmisearcher]'SELECT ProcessId,ParentProcessId,CommandLine,CreationDate FROM Win32_Process').Get()|%{\"$($_.ProcessId)`t$($_.ParentProcessId)`t$(if($_.CreationDate){[Management.ManagementDateTimeConverter]::ToDateTime($_.CreationDate).ToFileTimeUtc()})`t$($_.CommandLine -replace '[\\r\\n\\t]',' ')\"}";
// By its full path: never another program with that name on PATH.
const call = () => [path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", QUERY], { encoding: "utf8", windowsHide: true, timeout: 10_000, maxBuffer: 32 << 20 }];

/**
 * A command line as `ps` would show it: "C:\x\claude.exe" -p  is  C:/x/claude -p
 * A space in the path of the program is "_" here ("C:\Program Files\Git\bin\bash.exe"): the first word is the program.
 */
export const plainCommand = (line) => String(line).replace(/^\s*"([^"]*)"/, (_, program) => program.replace(/\s/g, "_")).replace(/\\/g, "/").replace(/"/g, "").replace(/\.(?:exe|cmd)(?=\s|$)/gi, "").trim();

/** The answer as a map: process id -> its parent, its start and its command line. */
export function parseProcesses(text) {
  const all = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const [pid, ppid, started, ...args] = line.split("\t");
    if (/^\d+$/.test(pid ?? "")) all.set(Number(pid), { ppid: Number(ppid), started: started ?? "", args: plainCommand(args.join(" ")) });
  }
  // A parent that ended leaves its number, and another program can have it now: a parent is never younger than its child.
  for (const p of all.values()) {
    const up = all.get(p.ppid);
    if (up?.started && p.started && BigInt(up.started) > BigInt(p.started)) p.ppid = 0;
  }
  return all;
}

let table = null;
let at = 0;
let failed = 0;
const keep = (text) => ((at = Date.now()), (table = parseProcesses(text)));

/** All processes, not older than maxAge (and with `pid` in it, when it runs). Throws when Windows does not answer. */
export function processes(maxAge = 3000, pid = 0) {
  if (table && Date.now() - at < maxAge && (!pid || table.has(pid))) return table;
  // Windows did not answer a moment ago: never wait for it again and again (a person waits for the answer).
  if (Date.now() - failed < 60_000) throw new Error("Windows did not list its processes");
  try {
    return keep(execFileSync(...call()));
  } catch (e) {
    failed = Date.now();
    throw e;
  }
}

export function processesSoon() {
  return new Promise((resolve, reject) => execFile(...call(), (e, out) => (e ? ((failed = Date.now()), reject(e)) : resolve(keep(out)))).stdin?.end());
}

/** The parents of a process, nearest first. */
export function parentsIn(all, pid) {
  const out = [];
  let p = all.get(pid)?.ppid ?? 0;
  while (p > 4 && out.length < 16 && !out.includes(p) && all.has(p)) {
    out.push(p);
    p = all.get(p).ppid;
  }
  return out;
}
