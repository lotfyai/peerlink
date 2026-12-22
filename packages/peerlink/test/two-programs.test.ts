// Two programs named peerlink on one computer (finding A of the 0.3.0 user test): the launcher that setup writes, and a
// global npm install (npm install -g peerlink-cli). What each one is and which version it has, the one command that
// leaves one version, `peerlink setup` from an older launcher (A2: it never sets up its own old files again), setup run
// from a global npm install (A1: no red cross for itself, one calm screen), and `peerlink --version` / doctor. Every
// program, PATH and folder is the test's own; npx is a stand-in (no network).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { PKG } from "./fixtures/global-setup.ts";
import { CLI } from "./fixtures/peer.ts";
import { MIN_CLAUDE } from "../src/setup.ts";
import { SETUP_LINE, VERSION, npmTag, setupLine } from "../src/version.ts";
import { bashLauncher, cmdLauncher, launcherScript } from "../src/install.ts";
import { oneVersionFix, otherVersionLine, peerlinkPrograms, programAt, programsProblem, type Program } from "../src/one-peerlink.ts";

const TTY = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/tty.mjs");
const OLD = "0.3.0-rc.17";
const NEWER = "99.0.0";

let relay: LocalRelay;
let tmp: string;
let claude: string;

interface Out {
  code: number | string | null;
  out: string;
  err: string;
}
function exec(file: string, args: string[], env: Record<string, string>): Promise<Out> {
  return new Promise((resolve) => {
    const c = execFile(file, args, { env: { ...process.env, ...env }, timeout: 60_000 }, (e, out, err) => resolve({ code: e ? ((e as { code?: number | string }).code ?? null) : 0, out, err }));
    c.stdin?.end();
  });
}
const cli = (args: string[], env: Record<string, string>, script = CLI): Promise<Out> => exec(process.execPath, [script, ...args], env);
/** The same command as a person at a terminal sees it. */
const screen = (args: string[], env: Record<string, string>, script = CLI): Promise<Out> => cli(args, { ...env, TERM: "xterm", NO_COLOR: "1", NODE_OPTIONS: `--import=${TTY}` }, script);
/** What stays on a terminal: each line as its last redraw left it, the test's folders as <tmp>. */
const lastScreen = (out: string): string =>
  out
    .split("\n")
    .map((l) => l.split("\r").at(-1)!.replace(/\x1b\[[0-9;]*[A-Za-z]/g, ""))
    .join("\n")
    .replaceAll(tmp, "<tmp>")
    // (Only this version as a whole: a release "0.3.0" is also the start of an older test version "0.3.0-rc.17".)
    .replace(new RegExp(`${VERSION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![-.]?[0-9A-Za-z])`, "g"), "<version>")
    .replace(/\n{3,}/g, "\n\n");

/** One test person: own peerlink folder, own command folder, own agents' folders, and PATH = what the test gives. */
const envFor = (name: string, pathDirs: string[]) => {
  const at = (p: string) => path.join(tmp, name, p);
  return {
    PEERLINK_HOME: at(".peerlink"),
    PEERLINK_BIN_DIR: at("bin"),
    PEERLINK_CLAUDE_BIN: claude,
    FAKE_CLAUDE_DIR: at("claude-state"),
    PEERLINK_CLAUDE_SETTINGS: at("claude-settings.json"),
    CLAUDE_CONFIG_DIR: at("claude-config"),
    PEERLINK_CODEX_BIN: at("no-codex"),
    CODEX_HOME: at("codex-home"),
    XDG_CONFIG_HOME: at("xdg"),
    PEERLINK_ZSH_DIRS: at("no-zsh"),
    PEERLINK_OPENCODE_BIN: at("no-opencode"),
    PEERLINK_DEFAULT_RELAY: relay.url,
    PEERLINK_NPX: at("npx"),
    // (This Node.js's folder for "#!/usr/bin/env node": its own peerlink, if any, is hidden by PEERLINK_TEST_OTHER_DIRS.)
    PATH: [...pathDirs, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
  };
};

/** A stand-in npx: it says what it was asked to run. */
async function fakeNpx(file: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '#!/bin/sh\necho "npx $*"\n', { mode: 0o755 });
}

/**
 * A global npm install of peerlink in `prefix` (bin/peerlink is npm's link into lib/node_modules/peerlink-cli). `version`
 * given: a small stand-in of that version that says what it was asked; else a real copy of this package.
 */
async function npmInstall(prefix: string, version?: string): Promise<string> {
  const pkg = path.join(prefix, "lib", "node_modules", "peerlink-cli");
  await fs.mkdir(path.join(pkg, "dist"), { recursive: true });
  if (version) {
    await fs.writeFile(path.join(pkg, "package.json"), JSON.stringify({ name: "peerlink-cli", version }));
    await fs.writeFile(path.join(pkg, "dist", "cli.js"), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(`peerlink ${version}:`)}, process.argv.slice(2).join(" "));\n`, { mode: 0o755 });
  } else for (const p of ["dist", "claude-plugin", "plugin-anywhere", "package.json", "LICENSE"]) if (existsSync(path.join(PKG, p))) await fs.cp(path.join(PKG, p), path.join(pkg, p), { recursive: true });
  await fs.mkdir(path.join(prefix, "bin"), { recursive: true });
  await fs.symlink(path.join("..", "lib", "node_modules", "peerlink-cli", "dist", "cli.js"), path.join(prefix, "bin", "peerlink"));
  return path.join(prefix, "bin", "peerlink");
}

/** The launcher of an older setup (0.3.0-rc.17 wrote this form), with its app copy (a stand-in that says what it was asked). */
async function oldLauncher(env: { PEERLINK_HOME: string; PEERLINK_BIN_DIR: string }): Promise<string> {
  const app = path.join(env.PEERLINK_HOME, "app", OLD);
  await fs.mkdir(path.join(app, "dist"), { recursive: true });
  await fs.writeFile(path.join(app, "package.json"), JSON.stringify({ name: "peerlink-cli", version: OLD }));
  await fs.writeFile(path.join(app, "dist", "cli.js"), `console.log(${JSON.stringify(`peerlink ${OLD}:`)}, process.argv.slice(2).join(" "));\n`);
  await fs.mkdir(env.PEERLINK_BIN_DIR, { recursive: true });
  const file = path.join(env.PEERLINK_BIN_DIR, "peerlink");
  await fs.writeFile(
    file,
    `#!/bin/sh\n# peerlink launcher (written by "peerlink setup")\n\nAPP='${app}'\nNODE='${process.execPath}'\n[ -x "$NODE" ] || { echo "peerlink: the Node.js that setup used is gone ($NODE). Run: npx -y peerlink-cli@next setup" >&2; exit 1; }\nexec "$NODE" "$APP/dist/cli.js" "$@"\n`,
    { mode: 0o755 },
  );
  await fs.writeFile(path.join(env.PEERLINK_HOME, "install.json"), JSON.stringify({ v: 1, version: OLD, app, launcher: file, agents: ["claude-code"] }));
  return file;
}

beforeAll(async () => {
  relay = await startRelay();
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-two-")));
  claude = path.join(tmp, "claude");
  await fs.writeFile(
    claude,
    `#!/bin/sh
d=$FAKE_CLAUDE_DIR
mkdir -p "$d"
echo "$*" >> "$d/calls"
case "$1 $2 $3" in
  "--version  ") echo "${MIN_CLAUDE} (Claude Code)"; exit 0 ;;
  "plugin marketplace list") [ -f "$d/market" ] && echo "  peerlink-local"; exit 0 ;;
  "plugin marketplace add") touch "$d/market"; exit 0 ;;
  "plugin marketplace remove") rm -f "$d/market"; exit 0 ;;
esac
case "$1 $2" in
  "plugin list") ls "$d" | sed -n 's/^plugin-/  /p'; exit 0 ;;
  "plugin install") touch "$d/plugin-$3"; exit 0 ;;
  "plugin uninstall") rm -f "$d/plugin-$3"; exit 0 ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
}, 120_000);

afterAll(async () => {
  await relay?.dispose();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("the one line that installs and updates peerlink", () => {
  it("one exact version: 0.3 and newer from the website, each at its own address (npx keeps one copy for each address); older ones from npm", () => {
    expect(setupLine("0.3.6")).toBe("npx -y https://peerlink-cli.com/dl/peerlink-cli-0.3.6.tgz setup");
    expect(setupLine("0.3.0-rc.20")).toBe("npx -y https://peerlink-cli.com/dl/peerlink-cli-0.3.0-rc.20.tgz setup");
    expect(setupLine("0.2.6")).toBe("npx -y peerlink-cli@0.2.6 setup");
    expect(npmTag("1.2.3")).toBe("latest");
    expect(SETUP_LINE).toBe("npx -y https://peerlink-cli.com setup");
  });

  it("every document that tells a person how to set up or update says the same line", async () => {
    const root = path.resolve(PKG, "../..");
    for (const f of ["README.md", "docs/GUIDE.md", "docs/TROUBLESHOOTING.md", "docs/CODING-AGENTS.md", "packages/peerlink/README.md"]) {
      const text = await fs.readFile(path.join(root, f), "utf8");
      expect(text, f).toContain(SETUP_LINE);
      expect(text, f).not.toMatch(/npx -y peerlink-cli setup|peerlink-cli@next setup/);
    }
  });
});

describe("what a program named peerlink is (read, never started)", () => {
  it("every form: the launcher (sh, Windows .cmd, Git Bash), a global npm install (link, Windows .cmd and .ps1), another program", async () => {
    const dir = path.join(tmp, "forms");
    const app = path.join(dir, "home", "app", OLD);
    await fs.mkdir(path.join(app, "dist"), { recursive: true });
    await fs.writeFile(path.join(app, "package.json"), JSON.stringify({ version: OLD }));
    const sh = path.join(dir, "sh", "peerlink");
    await fs.mkdir(path.dirname(sh), { recursive: true });
    await fs.writeFile(sh, launcherScript(app), { mode: 0o755 });
    expect(await programAt(sh)).toEqual({ file: sh, kind: "launcher", root: app, version: OLD });
    // Windows: the .cmd writes a path under %LOCALAPPDATA% as the variable; the sh script for Git Bash has / in it.
    const local = path.join(dir, "home");
    const cmdFile = path.join(dir, "cmd", "peerlink.cmd");
    await fs.mkdir(path.dirname(cmdFile), { recursive: true });
    const cmdText = cmdLauncher(app, path.dirname(cmdFile)).replaceAll(path.win32.join(local), "%LOCALAPPDATA%");
    expect(cmdText).toContain("%LOCALAPPDATA%");
    await fs.writeFile(cmdFile, cmdText);
    expect(await programAt(cmdFile, { ...process.env, LOCALAPPDATA: local })).toMatchObject({ kind: "launcher", version: OLD });
    await fs.writeFile(path.join(dir, "cmd", "peerlink"), bashLauncher(app), { mode: 0o755 });
    expect(await programAt(path.join(dir, "cmd", "peerlink"))).toMatchObject({ kind: "launcher", version: OLD });
    // npm: a link (macOS, Linux), and npm's small scripts beside node_modules (Windows: C:\Users\nogli\AppData\Roaming\npm).
    const linked = await npmInstall(path.join(dir, "npm-link"), "0.3.0-rc.19");
    expect(await programAt(linked)).toMatchObject({ kind: "npm", version: "0.3.0-rc.19" });
    const roaming = path.join(dir, "Roaming", "npm");
    await fs.mkdir(path.join(roaming, "node_modules", "peerlink-cli"), { recursive: true });
    await fs.writeFile(path.join(roaming, "node_modules", "peerlink-cli", "package.json"), JSON.stringify({ version: "0.3.0-rc.19" }));
    await fs.writeFile(path.join(roaming, "peerlink.cmd"), '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%_prog%"  "%dp0%\\node_modules\\peerlink-cli\\dist\\cli.js" %*\r\n');
    await fs.writeFile(path.join(roaming, "peerlink.ps1"), '#!/usr/bin/env pwsh\n$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n& "node$exe"  "$basedir/node_modules/peerlink-cli/dist/cli.js" $args\n');
    for (const f of ["peerlink.cmd", "peerlink.ps1"]) expect(await programAt(path.join(roaming, f)), f).toMatchObject({ kind: "npm", root: path.join(roaming, "node_modules", "peerlink-cli"), version: "0.3.0-rc.19" });
    const other = path.join(dir, "other", "peerlink");
    await fs.mkdir(path.dirname(other), { recursive: true });
    await fs.writeFile(other, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(await programAt(other)).toEqual({ file: other, kind: "other", root: null, version: null });
  });

  it("PATH order, in both orders; folders that npx adds for one run do not count; Windows: the .cmd in each folder of a ; list", async () => {
    const dir = path.join(tmp, "order");
    const a = await npmInstall(path.join(dir, "a"), OLD);
    const b = await npmInstall(path.join(dir, "b"), NEWER);
    const npxRun = path.join(dir, "_npx", "1", "node_modules", ".bin");
    await fs.mkdir(npxRun, { recursive: true });
    await fs.symlink(path.join(path.dirname(a), "peerlink"), path.join(npxRun, "peerlink"));
    const ab = await peerlinkPrograms({ PATH: [npxRun, path.dirname(a), path.dirname(b)].join(path.delimiter) }, false);
    expect(ab.map((p) => p.version)).toEqual([OLD, NEWER]);
    const ba = await peerlinkPrograms({ PATH: [path.dirname(b), path.dirname(a)].join(path.delimiter) }, false);
    expect(ba.map((p) => p.version)).toEqual([NEWER, OLD]);
    // Windows: a ; list, and the file is peerlink.cmd.
    const win = path.join(dir, "win");
    await fs.mkdir(path.join(win, "node_modules", "peerlink-cli"), { recursive: true });
    await fs.writeFile(path.join(win, "node_modules", "peerlink-cli", "package.json"), JSON.stringify({ version: OLD }));
    await fs.writeFile(path.join(win, "peerlink.cmd"), '"%_prog%"  "%dp0%\\node_modules\\peerlink-cli\\dist\\cli.js" %*\r\n');
    const w = await peerlinkPrograms({ PATH: `${win};${path.dirname(b)}` }, true);
    expect(w.map((p) => [path.basename(p.file), p.version])).toEqual([["peerlink.cmd", OLD]]);
  });
});

describe("the one command that leaves one version", () => {
  const npm = (version: string, file = "/opt/homebrew/bin/peerlink"): Program & { version: string } => ({ file, kind: "npm", root: "/x", version });
  const launcher = (version: string, file = "/Users/omar/.local/bin/peerlink"): Program & { version: string } => ({ file, kind: "launcher", root: "/y", version });
  it("an older npm install goes; a newer npm install gives the launcher its version; of two launchers, the older file goes", () => {
    // The launcher is new, the npm install old (before or after it on PATH).
    expect(oneVersionFix(npm(OLD), { version: VERSION, kind: "launcher" }, false)).toBe("npm uninstall -g peerlink-cli");
    // The npm install is newer than the launcher (A2): setup of exactly that version.
    expect(oneVersionFix(npm(NEWER), { version: VERSION, kind: "launcher" }, false)).toBe(`npx -y https://peerlink-cli.com/dl/peerlink-cli-${NEWER}.tgz setup`);
    // This program is the npm install: the same two cases from its side.
    expect(oneVersionFix(launcher(NEWER), { version: VERSION, kind: "npm" }, false)).toBe("npm uninstall -g peerlink-cli");
    expect(oneVersionFix(launcher(OLD), { version: VERSION, kind: "npm" }, false)).toBe(`npx -y https://peerlink-cli.com/dl/peerlink-cli-${VERSION}.tgz setup`);
    // Two launchers (an older setup wrote one in another folder).
    expect(oneVersionFix(launcher(OLD, "/usr/local/bin/peerlink"), { version: VERSION, kind: "launcher", file: "/Users/omar/.local/bin/peerlink" }, false)).toBe("rm /usr/local/bin/peerlink");
    expect(oneVersionFix(launcher(OLD, "C:\\Users\\nogli\\AppData\\Roaming\\npm\\peerlink.cmd"), { version: VERSION, kind: "launcher", file: "x" }, true)).toBe("del C:\\Users\\nogli\\AppData\\Roaming\\npm\\peerlink.cmd");
  });

  it("one line each, B1 words, with the place, the two versions and the command; a program of the same version is no problem", () => {
    const ref = { version: VERSION, kind: "launcher" as const, file: "/Users/omar/.local/bin/peerlink" };
    expect(otherVersionLine(npm(OLD), ref, true, false)).toBe(`Your terminal starts another peerlink first: ${OLD} at /opt/homebrew/bin/peerlink (an npm install). This one is ${VERSION}. To keep one version, run: npm uninstall -g peerlink-cli`);
    expect(otherVersionLine(npm(OLD), ref, false, false)).toBe(`Another peerlink is on this computer: ${OLD} at /opt/homebrew/bin/peerlink (an npm install). This one is ${VERSION}. To keep one version, run: npm uninstall -g peerlink-cli`);
    const mine = launcher(VERSION, ref.file);
    expect(programsProblem([npm(VERSION), mine], ref, false)).toBeNull();
    expect(programsProblem([mine, npm(OLD)], ref, false)).toContain("Another peerlink is on this computer");
    expect(programsProblem([{ file: "/x/peerlink", kind: "other", root: null, version: null }, mine], ref, false)).toBe(`Your terminal starts another program named peerlink first: /x/peerlink. Move or delete it, or put peerlink's command in another folder: PEERLINK_BIN_DIR=<folder> ${SETUP_LINE}`);
  });
});

describe("A2: an older launcher stands first on PATH", () => {
  it("the launcher's setup and update never run its own copy: a newer peerlink later on PATH does it, else the newest of the website (npx)", async () => {
    const env0 = envFor("a2-handover", []);
    const npmBin = path.dirname(await npmInstall(path.join(tmp, "a2-handover", "global"), NEWER));
    const env = { ...envFor("a2-handover", [env0.PEERLINK_BIN_DIR, npmBin]) };
    await fakeNpx(env.PEERLINK_NPX);
    expect((await cli(["setup", "--agent", "claude-code"], env)).code).toBe(0);
    const launcher = path.join(env.PEERLINK_BIN_DIR, "peerlink");
    // The npm install (99.0.0) comes after the launcher (this version): it does the setup, with the same words.
    expect((await exec(launcher, ["setup", "--agent", "codex"], env)).out).toBe(`peerlink ${NEWER}: setup --agent codex\n`);
    expect((await exec(launcher, ["update"], env)).out).toBe(`peerlink ${NEWER}: setup\n`);
    // No newer one on PATH: the newest of the website, at its own address.
    const alone = { ...env, PATH: [env.PEERLINK_BIN_DIR, "/usr/bin", "/bin"].join(path.delimiter), PEERLINK_TEST_NEWEST: "98.0.0" };
    expect((await exec(launcher, ["setup", "--no-anywhere"], alone)).out).toBe(`${setupLine("98.0.0")} --no-anywhere\n`);
    // In a terminal, one line first says what runs.
    expect(lastScreen((await screen(["setup"], alone, path.join(env.PEERLINK_HOME, "app", VERSION, "dist", "cli.js"))).out)).toBe(`\n  Getting the newest peerlink, 98.0.0\n${setupLine("98.0.0")}\n`);
    // The copy of this launcher is gone (a Node.js switch): the file of this version on the website does the setup.
    await fs.writeFile(launcher, (await fs.readFile(launcher, "utf8")).replace(/^NODE=.*$/m, "NODE='/gone/node'"));
    const npxDir = path.join(tmp, "a2-handover", "npx-dir");
    await fakeNpx(path.join(npxDir, "npx"));
    expect((await exec(launcher, ["setup", "--agent", "codex"], { ...alone, PATH: `${alone.PATH}${path.delimiter}${npxDir}` })).out).toBe(`${SETUP_LINE} --agent codex\n`);
    expect((await exec(launcher, ["status"], alone)).err).toBe(`peerlink: the Node.js that setup used is gone (/gone/node). Run: ${SETUP_LINE}\n`);
  }, 120_000);

  it("setup run from the new global npm install replaces the old launcher: then `peerlink` is the new version, and the screen is calm", async () => {
    const env0 = envFor("a2", []);
    const old = await oldLauncher(env0);
    const npmPeerlink = await npmInstall(path.join(tmp, "a2", "global"));
    // His Mac: ~/.local/bin (the old launcher) before the folder of the global npm install.
    const env = envFor("a2", [env0.PEERLINK_BIN_DIR, path.dirname(npmPeerlink)]);
    expect((await exec(old, ["--version"], env)).out).toBe(`peerlink ${OLD}: --version\n`);
    const r = await screen(["setup", "--name", "Omar"], env, npmPeerlink);
    expect(r.code, r.out + r.err).toBe(0);
    const shown = lastScreen(r.out);
    expect(shown).not.toMatch(/[✗!] /);
    expect(shown).toContain("✓ Ready");
    expect(shown).toMatchSnapshot();
    // The word peerlink in a new terminal: the version that was just set up, and nothing more to say.
    const v = await exec(old, ["--version"], env);
    expect(v).toEqual({ code: 0, out: `${VERSION}\n`, err: "" });
    expect((await cli(["doctor"], env, npmPeerlink)).out).not.toContain("One version of peerlink");
  }, 120_000);
});

describe("A1: setup from a global npm install, with npm's folder first on PATH", () => {
  it("the same version: no line about itself, Ready; `peerlink --version` and doctor see one version", async () => {
    const env0 = envFor("a1", []);
    const npmPeerlink = await npmInstall(path.join(tmp, "a1", "npm"));
    // Windows: npm's folder (AppData\Roaming\npm) comes before the folder of peerlink's command on PATH.
    const env = envFor("a1", [path.dirname(npmPeerlink), env0.PEERLINK_BIN_DIR]);
    await fs.mkdir(env.PEERLINK_BIN_DIR, { recursive: true });
    const r = await screen(["setup", "--name", "Nogli"], env, npmPeerlink);
    expect(r.code, r.out + r.err).toBe(0);
    const shown = lastScreen(r.out);
    expect(shown).not.toMatch(/[✗!] |another peerlink|another program/i);
    expect(shown).toMatchSnapshot();
    expect(existsSync(path.join(env.PEERLINK_BIN_DIR, "peerlink"))).toBe(true);
    expect(await exec(npmPeerlink, ["--version"], env)).toEqual({ code: 0, out: `${VERSION}\n`, err: "" });
    const d = await cli(["doctor"], env, npmPeerlink);
    expect(d.out).toContain("ok    The peerlink command\n");
    expect(d.out).not.toContain("One version of peerlink");
    // Non-terminal output of setup: still the one Ready line first.
    expect((await cli(["setup", "--agent", "claude-code"], env, npmPeerlink)).out.split("\n")[0]).toMatch(/^Ready\. /);
  }, 120_000);

  it("another version first on PATH: Ready first, then one '!' line with the one command; --version and doctor say the same", async () => {
    const env0 = envFor("a1-old", []);
    const npmPeerlink = await npmInstall(path.join(tmp, "a1-old", "npm"), OLD);
    const env = envFor("a1-old", [path.dirname(npmPeerlink), env0.PEERLINK_BIN_DIR]);
    const r = await screen(["setup", "--name", "Nogli"], env);
    expect(r.code, r.out + r.err).toBe(0);
    const shown = lastScreen(r.out);
    expect(shown).not.toContain("✗");
    const line = `Your terminal starts another peerlink first: ${OLD} at ${npmPeerlink} (an npm install). This one is ${VERSION}. To keep one version, run: npm uninstall -g peerlink-cli`;
    expect(shown.indexOf("✓ Ready")).toBeLessThan(shown.indexOf("! Your terminal starts another peerlink first"));
    expect(shown.match(/^ {2}! /gm)).toHaveLength(1);
    expect(shown.replaceAll("<tmp>", tmp).replaceAll("<version>", VERSION).replace(/\n {4}/g, " ")).toContain(line);
    expect(shown).toContain("To keep one version, run:\n    npm uninstall -g peerlink-cli\n");
    expect(shown).toMatchSnapshot();
    // Without a terminal: the same line, after the Ready line.
    const plain = await cli(["setup", "--agent", "claude-code"], env);
    expect(plain.out.split("\n")[0]).toMatch(/^Ready\. /);
    expect(plain.out).toContain(`${line}\n`);
    // The launcher first, the old npm install later: the launcher's --version says it in one line; doctor too.
    const launcher = path.join(env.PEERLINK_BIN_DIR, "peerlink");
    const later = { ...env, PATH: [env.PEERLINK_BIN_DIR, path.dirname(npmPeerlink), path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) };
    const v = await exec(launcher, ["--version"], later);
    expect(v.out).toBe(`${VERSION}\n`);
    expect(v.err).toBe(`Another peerlink is on this computer: ${OLD} at ${npmPeerlink} (an npm install). This one is ${VERSION}. To keep one version, run: npm uninstall -g peerlink-cli\n`);
    const d = await exec(launcher, ["doctor"], later);
    expect(d.out).toContain(`FIX   One version of peerlink: Another peerlink is on this computer: ${OLD} at ${npmPeerlink}`);
    expect(d.code).toBe(1);
    // The other order: the old npm install first.
    expect((await exec(launcher, ["--version"], env)).err).toBe(`${line}\n`);
  }, 120_000);
});

describe("npm i -g peerlink-cli, peerlink setup, and later peerlink update", () => {
  it("npm's copy is the old one then: it starts the version that setup installed, with the same words, and nothing is said", async () => {
    const env0 = envFor("npm-first", []);
    const npmPeerlink = await npmInstall(path.join(tmp, "npm-first", "npm"));
    // (~/.local/bin is not on PATH: only npm's folder is.)
    const env = envFor("npm-first", [path.dirname(npmPeerlink)]);
    // The update put a newer version in peerlink's own folder, and its launcher where no terminal looks.
    const app = path.join(env0.PEERLINK_HOME, "app", NEWER);
    await fs.mkdir(path.join(app, "dist"), { recursive: true });
    await fs.writeFile(path.join(app, "package.json"), JSON.stringify({ name: "peerlink-cli", version: NEWER, type: "module" }));
    await fs.writeFile(path.join(app, "dist", "cli.js"), `console.log(${JSON.stringify(`peerlink ${NEWER}:`)}, process.argv.slice(2).join(" "));\n`);
    const record = (v: Record<string, unknown>) => fs.writeFile(path.join(env0.PEERLINK_HOME, "install.json"), JSON.stringify({ v: 1, version: NEWER, app, launcher: path.join(env0.PEERLINK_BIN_DIR, "peerlink"), agents: ["claude-code"], ...v }));
    await record({});
    for (const words of [["--version"], ["status"], ["setup", "--agent", "codex"], ["update"]]) expect(await exec(npmPeerlink, words, env), words.join(" ")).toEqual({ code: 0, out: `peerlink ${NEWER}: ${words.join(" ")}\n`, err: "" });
    // Nothing newer, a folder that is not peerlink's own, a file that is gone: npm's copy answers itself.
    const outside = path.join(tmp, "npm-first", "elsewhere");
    await fs.cp(app, outside, { recursive: true });
    for (const v of [{ app: outside }, { app: path.join(env0.PEERLINK_HOME, "app", "98.0.0") }, { app: "" }]) {
      await record(v);
      expect((await exec(npmPeerlink, ["--version"], env)).out, JSON.stringify(v)).toBe(`${VERSION}\n`);
    }
  }, 60_000);

  it("such a copy is no problem for the newer launcher; one from before 0.3.6 cannot do it and gets the one command", () => {
    const at = (kind: "npm" | "launcher", version: string): Program => ({ file: `/${kind}/peerlink`, kind, root: `/${kind}`, version });
    const ref = { version: NEWER, kind: "launcher" as const, file: "/launcher/peerlink" };
    expect(programsProblem([at("npm", "0.3.6"), at("launcher", NEWER)], ref, false)).toBeNull();
    expect(programsProblem([at("npm", "0.3.4")], ref, false)).toMatch(/run: npm uninstall -g peerlink-cli$/);
    expect(programsProblem([at("npm", "0.3.6")], { ...ref, version: "0.3.5" }, false)).toContain("another peerlink first: 0.3.6");
  });
});
