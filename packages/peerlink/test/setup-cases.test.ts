// Setup, update, uninstall and the terminal commands in the cases that go wrong for real people: no agent,
// wrong options, no network, a folder that cannot be written, an update under open sessions, two peerlink
// commands, a Node.js that is gone. The real CLI with fake agents and a local relay.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { PKG } from "./fixtures/global-setup.ts";
import { CLI } from "./fixtures/peer.ts";
import { CODEX_PROFILE_HEADER } from "../src/install.ts";
import { MIN_CLAUDE, MIN_CODEX, VERSION, diskProblem, olderRelease } from "../src/setup.ts";
import { SETUP_LINE, setupLine } from "../src/version.ts";

const TTY = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/tty.mjs");
const isRoot = process.getuid?.() === 0;

let relay: LocalRelay;
let tmp: string;
let claude: string;
let codex: string;
const kids: ChildProcess[] = [];

interface Out {
  code: number | string | null;
  out: string;
  err: string;
}

function exec(file: string, args: string[], env: Record<string, string>, cwd?: string): Promise<Out> {
  return new Promise((resolve) => {
    const c = execFile(file, args, { env: { ...process.env, ...env }, timeout: 60_000, ...(cwd ? { cwd } : {}) }, (e, out, err) =>
      resolve({ code: e ? ((e as { code?: number | string }).code ?? null) : 0, out, err }),
    );
    c.stdin?.end();
  });
}
const cli = (args: string[], env: Record<string, string> = {}, cwd?: string): Promise<Out> => exec(process.execPath, [CLI, ...args], env, cwd);
/** The same command as a person at a terminal sees it. */
const screen = (args: string[], env: Record<string, string> = {}): Promise<Out> => cli(args, { ...env, TERM: "xterm", NO_COLOR: "1", NODE_OPTIONS: `--import=${TTY}` });

/** Everything of one test person stays in its own folder. */
const envFor = (name: string, extra: Record<string, string> = {}) => ({
  PEERLINK_HOME: path.join(tmp, name, ".peerlink"),
  PEERLINK_BIN_DIR: path.join(tmp, name, "bin"),
  PEERLINK_CLAUDE_BIN: claude,
  FAKE_CLAUDE_DIR: path.join(tmp, name, "claude-state"),
  PEERLINK_CLAUDE_SETTINGS: path.join(tmp, name, "claude-settings.json"),
  PEERLINK_CODEX_BIN: path.join(tmp, name, "no-codex"),
  CODEX_HOME: path.join(tmp, name, "codex-home"),
  XDG_CONFIG_HOME: path.join(tmp, name, "xdg"),
  XDG_DATA_HOME: path.join(tmp, name, "xdg-data"),
  PEERLINK_ZSH_DIRS: path.join(tmp, name, "no-zsh"),
  GEMINI_CLI_HOME: path.join(tmp, name, "gemini-home"),
  PEERLINK_OPENCODE_BIN: path.join(tmp, name, "no-opencode"),
  PEERLINK_DEFAULT_RELAY: relay.url,
  PATH: `${path.join(tmp, name, "bin")}:${process.env.PATH}`,
  ...extra,
});
const read = async (f: string) => JSON.parse(await fs.readFile(f, "utf8"));
const identity = (env: { PEERLINK_HOME: string }) => read(path.join(env.PEERLINK_HOME, "identity.json"));

beforeAll(async () => {
  relay = await startRelay();
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-cases-")));
  claude = path.join(tmp, "claude");
  await fs.writeFile(
    claude,
    `#!/bin/sh
d=$FAKE_CLAUDE_DIR
mkdir -p "$d"
case "$1 $2 $3" in
  "--version  ") if [ -n "$FAKE_SLOW" ]; then touch "$d/asked"; sleep 5; fi; echo "\${FAKE_CLAUDE_VERSION:-${MIN_CLAUDE}} (Claude Code)"; exit 0 ;;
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
  codex = path.join(tmp, "codex");
  await fs.writeFile(codex, `#!/bin/sh\n[ "$1" = "--version" ] && { echo "codex-cli \${FAKE_CODEX_VERSION:-${MIN_CODEX}}"; exit 0; }\nexit 1\n`, { mode: 0o755 });
}, 120_000);

afterAll(async () => {
  for (const k of kids) k.kill("SIGKILL");
  await relay?.dispose();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("the setup screen in a terminal", () => {
  it("Claude Code and Codex connect together; the last screen says that it is ready and what to type next, and no more", async () => {
    const env = envFor("both", { PEERLINK_CODEX_BIN: codex });
    const r = await screen(["setup"], env);
    expect(r.code, r.out + r.err).toBe(0);
    expect(r.out).toContain("✓ Ready\n");
    expect(r.out).toContain("In your coding session, type:");
    for (const c of ["/peer invite  ", "/peer accept <link>", "all commands, in a list", "$peerlink invite"]) expect(r.out).toContain(c);
    // A person who is alone: the first message goes to their own second agent.
    expect(r.out).toMatch(/Nobody to invite yet\? Try it alone:\n\s*\/peer message codex: hello +from one agent to the other/);
    // Nothing about how it works inside, and no agent's name: also not in the waiting line.
    expect(r.out).not.toMatch(/trust|Claude|Codex|OpenCode|Gemini|peerlink code/);
    expect((await read(path.join(env.PEERLINK_HOME, "install.json"))).agents.sort()).toEqual(["claude-code", "codex"]);
  }, 60_000);

  it("a failure stops the spinner, shows one reason and its fix, and the command ends", async () => {
    const down = await screen(["setup", "--relay", "http://127.0.0.1:9"], envFor("tty-down"));
    expect(down.code).toBe(1);
    expect(down.out).toContain("✗ The peerlink server (127.0.0.1:9) cannot be reached.");
    expect(down.out.match(/cannot be reached/g)).toHaveLength(1);
    expect(down.out).toContain("--relay: check it");
    const none = await screen(["setup"], envFor("tty-none", { PEERLINK_CLAUDE_BIN: "/nonexistent/claude" }));
    expect(none.code).toBe(1);
    expect(none.out).toMatch(/✗ peerlink found no coding agent on this computer\n\n {2}It works in Claude Code, Codex, Antigravity CLI and OpenCode\./);
  }, 60_000);

  it("Ctrl+C in the middle: a clean last line that says how to finish, exit 130; the next setup works", async () => {
    const env = envFor("sigint", { FAKE_SLOW: "1" });
    const c = spawn(process.execPath, [CLI, "setup"], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    kids.push(c);
    let out = "";
    c.stdout!.on("data", (d) => (out += d));
    const ended = new Promise<number | null>((resolve) => c.on("close", (code) => resolve(code)));
    for (let i = 0; i < 200 && !existsSync(path.join(env.FAKE_CLAUDE_DIR, "asked")); i++) await new Promise((r) => setTimeout(r, 50));
    c.kill("SIGINT");
    expect(await ended).toBe(130);
    expect(out).toBe(`Setup stopped before its end\n\n  To finish it: ${SETUP_LINE}\n`);
    expect((await cli(["setup"], { ...env, FAKE_SLOW: "" })).code).toBe(0);
  }, 60_000);
});

describe("setup options and agents", () => {
  it("a wrong option or a missing value changes nothing and says what to type", async () => {
    const env = envFor("opts");
    const cases: Array<[string[], string]> = [
      [["setup", "--agents", "codex"], 'peerlink setup does not know "--agents".'],
      [["setup", "--agent"], "--agent needs a value, for example: --agent codex."],
      [["setup", "--name", "--relay", relay.url], "--name needs a value, for example: --name Sara."],
      [["setup", "--name", ""], "--name needs a value"],
      [["setup", "--name", "🚀"], "--name needs letters or digits"],
      [["setup", "--level", "auto"], 'peerlink setup does not know "--level".'],
      [["uninstall", "--yes", "--dry-run"], 'peerlink uninstall does not know "--dry-run".'],
      [["setup", "--relay", "http://example.com"], '"http://example.com" is not the address of a peerlink server (it must start with https://). Correct --relay'],
      [["setup", "--relay", "relay"], '"relay" is not the address of a peerlink server'],
    ];
    for (const [args, want] of cases) {
      const r = await cli(args, env);
      expect(r.out, args.join(" ")).toContain(want);
      expect(r.out.trim().split("\n"), args.join(" ")).toHaveLength(1);
      expect(r.code, args.join(" ")).not.toBe(0);
    }
    expect(existsSync(path.join(env.PEERLINK_HOME, "identity.json"))).toBe(false);
    expect(existsSync(path.join(env.PEERLINK_HOME, "approval.json"))).toBe(false);
    // "--name=x" works as "--name x".
    expect((await cli(["setup", `--relay=${relay.url}`, "--name=Sara 🚀"], env)).code).toBe(0);
    expect((await identity(env)).display_name).toBe("Sara");
  }, 60_000);

  it("a too old agent next to a good one is named; a list with a missing agent names each problem and connects the good one", async () => {
    const env = envFor("mix", { PEERLINK_CODEX_BIN: codex });
    const r = await cli(["setup"], { ...env, FAKE_CLAUDE_VERSION: "2.0.1" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Ready. In any Codex session");
    expect(r.out).toContain(`Claude Code 2.0.1 is too old for peerlink (it needs ${MIN_CLAUDE} or newer). Run: claude update. Then run setup again.\n`);
    const two = await cli(["setup", "--agent", "codex,opencode,antigravity"], env);
    expect(two.code, two.out).toBe(0);
    expect(two.out).toContain("Ready. In any Codex session");
    expect(two.out).toContain("OpenCode is not installed.");
    expect(two.out).toContain("Antigravity CLI is not installed.");
    // Both agents too old: two problems, each with its own command on its own line.
    const both = await cli(["setup"], { ...env, FAKE_CLAUDE_VERSION: "2.0.1", FAKE_CODEX_VERSION: "0.1.0" });
    expect(both.code).toBe(1);
    expect(both.out).toMatch(/^Claude Code 2\.0\.1 is too old for peerlink \([^)]+\)\.\n  Run: claude update\n\nCodex 0\.1\.0 is too old for peerlink \([^)]+\)\.\n  Run: codex update\n$/);
  }, 60_000);

  it("a second setup keeps the server, and --name changes the name", async () => {
    const env = envFor("again");
    const first = await cli(["setup", "--relay", relay.url], env);
    // (A line for a terminal has the short name of the program, which this setup added: root.mjs.)
    expect(first.out).toContain("To change it: peer setup --name <name>\n");
    // Another default server (the public one, for a person with an own server): the saved one stays.
    const r = await cli(["setup", "--name", "Mona"], { ...env, PEERLINK_DEFAULT_RELAY: "https://other.invalid", PEERLINK_RELAY: "https://other.invalid" });
    expect(r.code, r.out).toBe(0);
    expect(await identity(env)).toMatchObject({ relay: relay.url, display_name: "Mona" });
    expect(r.out).not.toContain("Your contacts see the name");
  }, 60_000);

  it("stops with a plain reason in the Codex sandbox, when the command folder is closed, and while another setup runs", async () => {
    const box = await cli(["setup"], envFor("sandbox", { CODEX_SANDBOX: "seatbelt" }));
    expect(box.out).toBe(`peerlink setup cannot run inside the Codex sandbox (it has no network and no password store). In your own terminal, run: ${SETUP_LINE}\n`);
    if (!isRoot) {
      const env = envFor("closed");
      await fs.mkdir(env.PEERLINK_BIN_DIR, { recursive: true });
      await fs.chmod(env.PEERLINK_BIN_DIR, 0o500);
      const r = await cli(["setup"], env);
      await fs.chmod(env.PEERLINK_BIN_DIR, 0o700);
      expect(r.out).toBe(`peerlink cannot write its command to ${env.PEERLINK_BIN_DIR}. Choose a folder where your user can write: PEERLINK_BIN_DIR=<folder> ${SETUP_LINE}\n`);
      const home = path.join(tmp, "readonly");
      await fs.mkdir(home, { mode: 0o500 });
      const ro = await cli(["setup"], envFor("readonly-home", { PEERLINK_HOME: path.join(home, ".peerlink") }));
      expect(ro.out).toContain(`peerlink cannot write to ${path.join(home, ".peerlink")} (this user has no permission).`);
    }
    const env = envFor("busy");
    await fs.mkdir(env.PEERLINK_HOME, { recursive: true });
    await fs.writeFile(path.join(env.PEERLINK_HOME, "setup.lock"), `${process.pid} x`);
    const busy = await cli(["setup"], env);
    expect(busy.out).toContain("another peerlink setup is running on this computer. Wait until it ends.");
    expect(existsSync(path.join(env.PEERLINK_HOME, "identity.json"))).toBe(false);
  }, 60_000);

  it("a disk error in plain words; release order with test versions", () => {
    expect(diskProblem(Object.assign(new Error("x"), { code: "ENOSPC" }))?.message).toBe("The disk is full.");
    expect(diskProblem(Object.assign(new Error("x"), { code: "EROFS", path: "/a" }))?.message).toBe("peerlink cannot write to /a (the disk is read-only).");
    expect(diskProblem(Object.assign(new Error("x"), { code: "EACCES", syscall: "spawn x", path: "/a" }))).toBeNull();
    expect(diskProblem(new Error("x"))).toBeNull();
    expect(olderRelease("0.3.0-rc.1", "0.3.0")).toBe(true);
    expect(olderRelease("0.3.0", "0.3.0-rc.1")).toBe(false);
    expect(olderRelease("0.3.0-rc.9", "0.3.0-rc.10")).toBe(true);
    expect(olderRelease("0.2.6", "0.3.0-rc.1")).toBe(true);
    expect(olderRelease("0.3.0", "0.3.0")).toBe(false);
  });
});

describe("folders, updates and the peerlink command", () => {
  it("works from a package folder and a home folder with spaces and letters such as é, started outside any project", async () => {
    const pkg = path.join(tmp, "npx é cache", "peerlink-cli");
    await fs.mkdir(pkg, { recursive: true });
    for (const p of ["dist", "claude-plugin", "plugin-anywhere", "hooks", "commands", "package.json", "gemini-extension.json", "GEMINI.md", "LICENSE"])
      if (existsSync(path.join(PKG, p))) await fs.cp(path.join(PKG, p), path.join(pkg, p), { recursive: true });
    const env = envFor("José M");
    const home = path.join(tmp, "José M");
    await fs.mkdir(home, { recursive: true });
    const r = await exec(process.execPath, [path.join(pkg, "dist", "cli.js"), "setup"], { ...env, HOME: home }, home);
    expect(r.code, r.out + r.err).toBe(0);
    expect(existsSync(path.join(env.PEERLINK_HOME, "app", VERSION, "dist", "cli.js"))).toBe(true);
    expect((await exec(path.join(env.PEERLINK_BIN_DIR, "peerlink"), ["version"], env)).out).toBe(`${VERSION}\n`);
  }, 60_000);

  it("an update from 0.2.x keeps the keys and the app folder of an open session, replaces the old command and profile; a later setup cleans up", async () => {
    const env = envFor("update", { PEERLINK_CODEX_BIN: codex });
    expect((await cli(["setup"], env)).code).toBe(0);
    const before = await identity(env);
    // What 0.2.x left: its record, its command, its Codex profile and its app folder, with one open session.
    const apps = path.join(env.PEERLINK_HOME, "app");
    for (const v of ["0.2.3", "0.2.4"]) await fs.mkdir(path.join(apps, v, "dist"), { recursive: true });
    await fs.writeFile(path.join(apps, "0.2.4", "dist", "cli.js"), "setTimeout(() => {}, 60000);\n");
    await fs.writeFile(path.join(env.PEERLINK_HOME, "install.json"), JSON.stringify({ v: 1, version: "0.2.4", app: path.join(apps, "0.2.4"), launcher: path.join(env.PEERLINK_BIN_DIR, "peerlink"), agents: ["claude-code", "codex"] }));
    await fs.writeFile(path.join(env.PEERLINK_BIN_DIR, "peerlink"), '#!/bin/sh\n# peerlink: start your coding agent with peerlink (installed by "peerlink setup"), for that session only.\nexit 0\n', { mode: 0o755 });
    const profile = path.join(env.CODEX_HOME, "peerlink.config.toml");
    await fs.writeFile(profile, `${CODEX_PROFILE_HEADER}\n`);
    const session = spawn(process.execPath, [path.join(apps, "0.2.4", "dist", "cli.js"), "serve"], { stdio: "ignore" });
    kids.push(session);
    const run = path.join(env.PEERLINK_HOME, "run");
    await fs.mkdir(run, { recursive: true });
    await fs.writeFile(path.join(run, `h-${session.pid}.json`), JSON.stringify({ pid: session.pid, cwd: tmp }));
    const r = await cli(["setup"], env);
    expect(r.code, r.out).toBe(0);
    // (An old copy is renamed to .trash-* at once and deleted by a program of its own after setup: install.ts.)
    const versions = async (): Promise<string[]> => {
      const t0 = Date.now();
      while ((await fs.readdir(apps)).some((d) => d.startsWith(".trash-")) && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 100));
      return (await fs.readdir(apps)).sort();
    };
    expect(await versions()).toEqual(["0.2.4", VERSION].sort());
    expect((await identity(env)).code).toBe(before.code);
    expect(existsSync(profile)).toBe(false);
    expect(await fs.readFile(path.join(env.PEERLINK_BIN_DIR, "peerlink"), "utf8")).toContain(`APP='${path.join(apps, VERSION)}'`);
    const gone = new Promise((resolve) => session.on("exit", resolve));
    session.kill("SIGKILL");
    await gone;
    expect((await cli(["setup"], env)).code).toBe(0);
    expect(await versions()).toEqual([VERSION]);
    // An older version over a newer one: allowed, and said.
    await fs.writeFile(path.join(env.PEERLINK_HOME, "install.json"), JSON.stringify({ ...(await read(path.join(env.PEERLINK_HOME, "install.json"))), version: "99.0.0-rc.1" }));
    expect((await cli(["setup"], env)).out).toContain(`This computer had peerlink 99.0.0-rc.1. Setup installed the older ${VERSION}. For the newest version, run: npx -y https://peerlink-cli.com/dl/peerlink-cli-99.0.0-rc.1.tgz setup\n`);
    // Setup from the installed copy never sets up its own old files: the newest version of the website does it (here a stand-in npx).
    const npx = path.join(tmp, "update", "npx");
    await fs.writeFile(npx, '#!/bin/sh\necho "npx $*"\n', { mode: 0o755 });
    expect((await exec(path.join(env.PEERLINK_BIN_DIR, "peerlink"), ["setup", "--no-anywhere"], { ...env, PEERLINK_NPX: npx, PEERLINK_TEST_NEWEST: "98.0.0" })).out).toBe(`${setupLine("98.0.0")} --no-anywhere\n`);
  }, 120_000);

  it("an update takes away the background service of the version before, whose folder it deletes", async () => {
    const env: Record<string, string> = { ...envFor("old-service"), PEERLINK_SERVICE_PLATFORM: "darwin" };
    env.PEERLINK_SERVICE_HOST = `fake-files:${path.join(env.PEERLINK_HOME!, "..", "mgr")}`;
    const { installService, readServiceFile, serviceHost } = await import("../src/service-install.ts");
    const host = serviceHost(env);
    await installService(host, { node: process.execPath, script: path.join(env.PEERLINK_HOME!, "app", "0.3.0-rc.20", "dist", "service.js") });
    expect(readServiceFile(host)).toContain("0.3.0-rc.20");
    expect((await cli(["setup"], env)).code).toBe(0);
    expect(readServiceFile(host)).toBeNull();
  }, 60_000);

  it("the command names its repair when Node.js or the app folder is gone; doctor finds both, and another peerlink that comes first", async () => {
    const env = envFor("broken");
    expect((await cli(["setup"], env)).code).toBe(0);
    expect((await cli(["doctor"], env)).code).toBe(0);
    const file = path.join(env.PEERLINK_BIN_DIR, "peerlink");
    const text = await fs.readFile(file, "utf8");
    await fs.writeFile(file, text.replace(`NODE='${process.execPath}'`, "NODE='/gone/node'"));
    const noNode = await exec(file, ["status"], env);
    expect(noNode.code).toBe(1);
    expect(noNode.err).toBe(`peerlink: the Node.js that setup used is gone (/gone/node). Run: ${SETUP_LINE}\n`);
    await fs.writeFile(file, text);
    const current = path.join(env.PEERLINK_HOME, "current.env");
    await fs.writeFile(current, (await fs.readFile(current, "utf8")).replace(/^node=.*$/m, "node=/gone/node"));
    const first = path.join(tmp, "broken", "first");
    await fs.mkdir(first, { recursive: true });
    await fs.writeFile(path.join(first, "peerlink"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const d = await cli(["doctor"], { ...env, PATH: `${first}:${env.PATH}` });
    expect(d.code).toBe(1);
    expect(d.out).toContain(`FIX   The Node.js that peerlink uses: /gone/node is gone (an update or a version switch). Run: ${SETUP_LINE}\n`);
    expect(d.out).toContain(`FIX   One version of peerlink: Your terminal starts another program named peerlink first: ${path.join(first, "peerlink")}.`);
    // Setup says it too, and a command folder that the terminal does not search.
    expect((await cli(["setup"], { ...env, PATH: `${first}:${env.PATH}` })).out).toContain("Your terminal starts another program named peerlink first");
    expect((await cli(["setup"], { ...env, PATH: process.env.PATH ?? "" })).out).toContain(`Your terminal does not find the peerlink command. Type its full path there (${file})`);
    await fs.rm(path.join(env.PEERLINK_HOME, "app"), { recursive: true });
    expect((await exec(file, ["status"], env)).err).toContain("peerlink: its files are gone");
    // Another peerlink folder takes the one command over: said once.
    const other = { ...env, PEERLINK_HOME: path.join(tmp, "broken", "second") };
    expect((await cli(["setup"], other)).out).toContain(`The peerlink command used the folder ${env.PEERLINK_HOME} before.`);
  }, 120_000);
});

describe("uninstall", () => {
  it("--agent: only that agent leaves; a failure is said; after a full uninstall, setup makes a new code", async () => {
    const agy = path.join(tmp, "agy");
    await fs.writeFile(agy, `#!/bin/sh\necho 1.5.32\n`, { mode: 0o755 });
    const cfg = path.join(tmp, "one-agy-config");
    const env = envFor("one", { PEERLINK_CODEX_BIN: codex });
    expect((await cli(["setup"], env)).code).toBe(0);
    const code = (await identity(env)).code;
    const hooks = path.join(env.CODEX_HOME, "hooks.json");
    expect(existsSync(hooks)).toBe(true);
    const r = await cli(["uninstall", "--agent", "codex"], env);
    expect(r.code).toBe(0);
    expect(r.out).toContain("peerlink is disconnected from Codex. Your account and contacts stay. Close the open sessions there.");
    expect(existsSync(hooks)).toBe(false);
    expect((await read(path.join(env.PEERLINK_HOME, "install.json"))).agents).toEqual(["claude-code"]);
    expect((await read(path.join(env.PEERLINK_HOME, "anywhere.json"))).claude).toBe(true);
    expect((await identity(env)).code).toBe(code);
    expect((await cli(["doctor"], env)).code).toBe(0);
    // The plugin's folder cannot be deleted: uninstall does not say that all is well.
    Object.assign(env, { PEERLINK_AGY_BIN: agy, PEERLINK_AGY_CONFIG: cfg });
    expect((await cli(["setup", "--agent", "antigravity"], env)).code).toBe(0);
    const ext = path.join(cfg, "plugins", "peerlink");
    await fs.chmod(ext, 0o500);
    const bad = await cli(["uninstall", "--agent", "agy"], env);
    expect(bad.code).toBe(1);
    expect(bad.out).toMatch(/^Antigravity CLI still has the peerlink plugin \(.*\)\. Delete this folder: .*one-agy-config.plugins.peerlink\n$/);
    const all = await cli(["uninstall", "--yes"], env);
    expect(all.out).toContain("peerlink is removed, except: Antigravity CLI still has the peerlink plugin");
    expect(existsSync(path.join(env.PEERLINK_HOME, "identity.json"))).toBe(false);
    await fs.chmod(ext, 0o700);
    expect((await cli(["setup"], env)).code).toBe(0);
    expect((await identity(env)).code).not.toBe(code);
  }, 120_000);
});

describe("terminal commands", () => {
  it("a typo, -v, no command, no setup yet: one clear answer each", async () => {
    const env = envFor("cmds");
    const typo = await cli(["stauts"], env);
    expect(typo).toEqual({ code: 2, out: "", err: '✗ peerlink does not know "stauts"\n\n  Did you mean: peerlink status\n' });
    expect((await cli(["-v"], env)).out).toBe(`${VERSION}\n`);
    // A person who types the command alone gets the short help (694e5924), not a silent MCP server.
    const short = (await screen([], env)).out;
    expect(short).toMatch(/^peerlink \S+: Your agent has friends now\.\n\nIn your coding session, type:\n/);
    expect(short).toContain(`  ${SETUP_LINE}   set up or update\n`);
    expect(short).toMatch(/\nEvery command: peerlink help all\n?$/);
    expect((await cli(["whoami"], env)).out).toBe(`peerlink is not set up on this computer yet\n\n  To set it up: ${SETUP_LINE}\n`);
    expect((await cli(["status"], env)).err).toBe(`peerlink: peerlink is not set up on this computer yet\n\n  To set it up: ${SETUP_LINE}\n`);
  }, 60_000);

  it('PEERLINK_HOME with "~" or a relative path means one full path', async () => {
    const env = envFor("tilde");
    const home = path.join(tmp, "tilde");
    await fs.mkdir(home, { recursive: true });
    expect((await cli(["setup"], { ...env, HOME: home, PEERLINK_HOME: "~/pl" })).code).toBe(0);
    expect(existsSync(path.join(home, "pl", "identity.json"))).toBe(true);
    expect(await fs.readFile(path.join(env.PEERLINK_BIN_DIR, "peerlink"), "utf8")).toContain(`export PEERLINK_HOME='${path.join(home, "pl")}'`);
    expect((await cli(["whoami"], { ...env, PEERLINK_HOME: "pl" }, home)).out).toContain("code: pl-");
  }, 60_000);

  it("status without the server shows what this computer knows; invite says why it stops", async () => {
    const own = await startRelay();
    const env = envFor("offline");
    expect((await cli(["setup", "--relay", own.url], env)).code).toBe(0);
    await own.dispose();
    const s = await cli(["status"], env);
    expect(s.code).toBe(0);
    expect(s.out).toMatch(/^peerlink: no contact yet {3}○ not connected/m);
    expect(s.out).toContain("To connect with a person: peer invite");
    const i = await cli(["invite", "sara"], { ...env, PEERLINK_TEST_TTY: "1" });
    expect(i.code).toBe(1);
    expect(i.err).toContain("cannot be reached");
    expect(i.err).not.toContain("keeps trying");
  }, 90_000);

  it("backup: no terminal, a short passphrase, a file that exists, a git project; restore: not a backup file", async () => {
    const env = envFor("bak");
    const dir = path.join(tmp, "bak", "project");
    await fs.mkdir(path.join(dir, ".git"), { recursive: true });
    expect((await cli(["backup"], env)).err).toContain("There is nothing to back up");
    expect((await cli(["setup"], env)).code).toBe(0);
    const pass = { ...env, HOME: path.join(tmp, "bak"), PEERLINK_BACKUP_PASSPHRASE: "correct horse battery" };
    expect((await cli(["backup"], { ...env, HOME: path.join(tmp, "bak") })).err).toBe("peerlink: Set PEERLINK_BACKUP_PASSPHRASE, or run this in a terminal.\n");
    expect((await cli(["backup"], { ...pass, PEERLINK_BACKUP_PASSPHRASE: "short" })).err).toContain("at least 10 characters");
    // Without a file name: the home folder, not the current folder.
    const r = await cli(["backup"], pass, dir);
    expect(r.code, r.err).toBe(0);
    expect(await fs.readdir(dir)).toEqual([".git"]);
    const name = (await fs.readdir(path.join(tmp, "bak"))).find((f) => /^peerlink-backup-pl-.*-\d{4}-\d\d-\d\d\.json$/.test(f));
    expect(r.out).toMatch(/^✓ Backup of pl-\S+ written\n/);
    expect(r.out).toContain(`File:   ${path.join(tmp, "bak", name!)}\n`);
    expect(r.out).toContain("Keep the file and the passphrase safe, in different places.");
    expect((await cli(["backup"], pass)).err).toContain("exists already, so nothing was written");
    expect((await cli(["backup", "b.json"], pass, dir)).out).toContain("do not commit the backup");
    const no = path.join(dir, "notes.txt");
    await fs.writeFile(no, "hello");
    expect((await cli(["restore", no], pass)).err).toBe("peerlink: This is not a peerlink backup file, or it is damaged.\n");
    // (The file is checked before the passphrase: eb20bd8b.)
    const missing = (await cli(["restore", path.join(dir, "missing")], pass)).err;
    expect(missing).toContain(`There is no file ${path.join(dir, "missing")}\n\n  Name the file of your backup: `);
    expect(missing).toMatch(/ restore <file>\n$/);
  }, 90_000);
});
