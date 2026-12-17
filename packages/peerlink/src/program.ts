// Find another program (claude, codex, ...) and start it. On Windows npm installs a command as "codex.cmd" next to a
// Unix script "codex"; Windows cannot start the script, and Node.js does not start a .cmd file without a shell. A shell
// would read "&" or "%" in a message as its own signs. So peerlink reads the small .cmd file that npm wrote and starts
// the program in it directly, with no shell.
import { execFile, type ExecFileOptions } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const WIN = process.platform === "win32";

const isFile = (f: string): boolean => {
  try {
    return statSync(f).isFile();
  } catch {
    return false;
  }
};

/** The endings that Windows starts, in its order (PATHEXT), without script types that need a host. */
const endings = (): string[] => {
  const all = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.trim().toLowerCase());
  const known = all.filter((e) => [".com", ".exe", ".bat", ".cmd"].includes(e));
  return known.length ? known : [".com", ".exe", ".bat", ".cmd"];
};

/** This file as Windows would start it: with its ending, or with one of PATHEXT added. */
function windowsFile(file: string): string | null {
  if (endings().includes(path.win32.extname(file).toLowerCase()) && isFile(file)) return file;
  for (const e of endings()) if (isFile(`${file}${e}`)) return `${file}${e}`;
  return null;
}

/** A command found on PATH, as an absolute path (or the name itself). `windows`: for the tests. */
export function whichBin(name: string, windows = WIN): string {
  if (path.isAbsolute(name)) return (windows && windowsFile(name)) || name;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir.replace(/^"(.*)"$/, "$1"), name);
    const found = windows ? windowsFile(f) : existsSync(f) ? f : null;
    if (found) return found;
  }
  return name;
}

/**
 * What a .cmd file of npm, pnpm or yarn starts: the last quoted file before "%*". null: another kind of .cmd file.
 * npm: "%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*      (a real program: "%dp0%\...\claude.exe" %*)
 * pnpm: node  "%~dp0\..\codex\bin\codex.js" %*
 */
export function shimTarget(text: string, dir: string): string | null {
  const all = [...text.matchAll(/"%(?:~dp0|dp0%)\\?([^"%\r\n]+)"\s+%\*/gi)];
  return all.length ? path.win32.join(dir, all.at(-1)![1]!) : null;
}

export class CannotStart extends Error {}

/** How to start this command with these arguments, with no shell in between. */
export function startable(name: string, args: string[], windows = WIN): { file: string; args: string[] } {
  if (!windows) return { file: name, args };
  const file = whichBin(name, windows);
  if (!/\.(?:cmd|bat)$/i.test(file)) return { file, args };
  const dir = path.win32.dirname(file);
  const target = shimTarget(readFileSync(file, "utf8"), dir);
  if (!target || !isFile(target)) throw new CannotStart(`peerlink cannot read what ${file} starts`);
  if (/\.(?:exe|com)$/i.test(target)) return { file: target, args };
  // A script: npm's own .cmd uses the node.exe beside it when there is one, else the one on PATH.
  const own = path.win32.join(dir, "node.exe");
  return { file: isFile(own) ? own : process.execPath, args: [target, ...args] };
}

/**
 * Run a program to its end (execFile, also for npm's commands on Windows). `answer`: one answer on stdin, which is then
 * closed, so a second question can never wait for a hidden prompt.
 */
export function runProgram(name: string, args: string[], opts: ExecFileOptions & { answer?: string } = {}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const { answer, ...rest } = opts;
    const s = startable(name, args);
    const c = execFile(s.file, s.args, { windowsHide: true, ...rest, encoding: "utf8" }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stdout, stderr })) : resolve({ stdout: String(stdout), stderr: String(stderr) })));
    if (answer === undefined) return;
    // A program that exits before it reads the answer closes the pipe: that is not an error here.
    c.stdin?.on("error", () => {});
    c.stdin?.end(answer);
  });
}

/** Why a program gave no version the last time, by its name: for the sentence on the screen. */
const noStart = new Map<string, string>();
export const whyNoVersion = (name: string): string | null => noStart.get(name) ?? null;

/** The x.y.z that `<program> --version` prints, or null (then whyNoVersion says what happened). */
export async function programVersion(name: string): Promise<string | null> {
  noStart.delete(name);
  try {
    // stdin is closed at once: a first-run question cannot wait for an answer that nobody sees.
    const { stdout } = await runProgram(name, ["--version"], { timeout: 20_000, answer: "" });
    const v = /(\d+\.\d+\.\d+)/.exec(stdout)?.[1] ?? null;
    if (!v) noStart.set(name, stdout.trim().split("\n")[0]?.slice(0, 160) || "it printed nothing");
    return v;
  } catch (e) {
    const x = e as { stderr?: string; message?: string; killed?: boolean };
    noStart.set(name, x.killed ? "no answer in 20 seconds" : (`${x.stderr ?? ""}`.trim() || `${x.message ?? e}`).split("\n").find((l) => l.trim())!.trim().slice(0, 160));
    return null;
  }
}
