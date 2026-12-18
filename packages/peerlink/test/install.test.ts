// Install safety (design review phase 4): atomic writes that keep symlinks and modes, the stable Codex
// hook command, the hook shim, install.json merges, the launcher marker, old app versions in use, and peerlink's
// plugin folder in OpenCode's plugins folder. Unit tests: no relay, no real agents.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile, spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { envNumber, isHomeEntry, oneSpelling, updateJson, withLock, writeFileAtomic } from "../src/fsutil.ts";
import { OsKeyStore } from "../src/keystore.ts";
import {
  CODEX_PROFILE_HEADER,
  InstallError,
  LAUNCHER_MARKER,
  OPENCODE_COMMAND,
  appsDir,
  checkLauncherSlot,
  currentEnvPath,
  hookShimPath,
  hookShimScript,
  installLauncher,
  isOwnLauncher,
  isOwnOpencodeCommand,
  launcherScript,
  liveAppDirs,
  installOpencodePlugin,
  opencodePluginDir,
  opencodeServerPart,
  opencodeTuiPart,
  removeOpencodePlugin,
  readRecord,
  removeLauncher,
  removeOldVersions,
  updateRecord,
  writeCurrent, removeSwapped } from "../src/install.ts";

const run = promisify(execFile);
let dir: string;
let home: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-inst-"));
  home = path.join(dir, ".peerlink");
  process.env.PEERLINK_HOME = home;
  process.env.CODEX_HOME = path.join(dir, "codex-home");
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
});

afterEach(async () => {
  delete process.env.PEERLINK_HOME;
  delete process.env.CODEX_HOME;
  await fs.rm(dir, { recursive: true, force: true });
});

const mode = async (f: string) => (await fs.stat(f)).mode & 0o777;
const tmpLeft = async (d: string) => (await fs.readdir(d)).filter((n) => n.endsWith(".tmp"));

describe("writeFileAtomic", () => {
  it("writes the real file behind a symlink and keeps the link and the file's mode", async () => {
    const real = path.join(dir, "real-settings.json");
    const link = path.join(dir, "settings.json");
    await fs.writeFile(real, "{}", { mode: 0o644 });
    await fs.chmod(real, 0o644);
    await fs.symlink(real, link);
    await writeFileAtomic(link, '{"a":1}');
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(real, "utf8")).toBe('{"a":1}');
    expect(await mode(real)).toBe(0o644);
    expect(await tmpLeft(dir)).toEqual([]);
  });

  it("a new file gets 600; a dangling link gets its target created; peerlink's own files are always 600", async () => {
    const fresh = path.join(dir, "new.json");
    await writeFileAtomic(fresh, "x");
    expect(await mode(fresh)).toBe(0o600);
    const target = path.join(dir, "later.json");
    const dangling = path.join(dir, "dangling.json");
    await fs.symlink(target, dangling);
    await writeFileAtomic(dangling, "y");
    expect(await fs.readFile(target, "utf8")).toBe("y");
    expect((await fs.lstat(dangling)).isSymbolicLink()).toBe(true);
    const own = path.join(home, "contacts.json");
    await fs.writeFile(own, "{}", { mode: 0o644 });
    await fs.chmod(own, 0o644);
    await writeFileAtomic(own, "{}");
    expect(await mode(own)).toBe(0o600);
    // An explicit mode wins (the launcher shim is 755).
    await writeFileAtomic(path.join(home, "x.sh"), "#!/bin/sh\n", { mode: 0o755 });
    expect(await mode(path.join(home, "x.sh"))).toBe(0o755);
  });

  it("removes its temp file when the write fails", async () => {
    // The target is a folder: the rename fails after the temp file was written.
    const target = path.join(dir, "a-folder");
    await fs.mkdir(path.join(target, "inside"), { recursive: true });
    await expect(writeFileAtomic(target, "data")).rejects.toThrow();
    expect(await tmpLeft(dir)).toEqual([]);
  });
});

describe("withLock", () => {
  const lock = () => path.join(home, "state.lock");
  const old = async (seconds: number) => fs.utimes(lock(), new Date(Date.now() - seconds * 1000), new Date(Date.now() - seconds * 1000));

  it("a slow holder keeps its lock, also after 5 seconds", async () => {
    const order: string[] = [];
    const slow = withLock("state", async () => {
      await new Promise((r) => setTimeout(r, 6500));
      order.push("slow");
    });
    await new Promise((r) => setTimeout(r, 100));
    await withLock("state", async () => void order.push("second"));
    await slow;
    expect(order).toEqual(["slow", "second"]);
    expect(existsSync(lock())).toBe(false);
  }, 20_000);

  it("the lock of a process that stopped is free after 5 seconds; a running process keeps it for a minute; a busy lock says so", async () => {
    await fs.writeFile(lock(), "999999 x");
    await old(6);
    await withLock("state", async () => {}, { waitMs: 1000 });
    await fs.writeFile(lock(), `${process.pid} x`);
    await old(30);
    await expect(withLock("state", async () => {}, { waitMs: 100, busy: "wait a moment" })).rejects.toThrow("wait a moment");
    await old(90);
    await withLock("state", async () => {}, { waitMs: 1000 });
  });

  it("many writers at the same time lose nothing", async () => {
    await Promise.all(Array.from({ length: 30 }, () => updateJson<{ n: number }>("count", () => ({ n: 0 }), (v) => void (v.n += 1))));
    expect(JSON.parse(await fs.readFile(path.join(home, "count.json"), "utf8"))).toEqual({ n: 30 });
  }, 20_000);
});

describe("numbers from the environment", () => {
  it("a value that is not a number gives the default, so a limit never goes away", () => {
    for (const [v, want] of [["abc", 20], ["", 20], ["-1", 20], ["Infinity", 20], ["0", 0], ["7", 7]] as const) {
      process.env.PEERLINK_TEST_NUMBER = v;
      expect(envNumber("PEERLINK_TEST_NUMBER", 20), v).toBe(want);
    }
    delete process.env.PEERLINK_TEST_NUMBER;
    expect(envNumber("PEERLINK_TEST_NUMBER", 20)).toBe(20);
  });
});

describe("the hook shim", () => {
  it("the shim runs the hook script of the current copy with the current Node.js, and does nothing without current.env", async () => {
    const app = path.join(home, "app", "9.9.9");
    await fs.mkdir(path.join(app, "claude-plugin", "hooks"), { recursive: true });
    await fs.writeFile(path.join(app, "claude-plugin", "hooks", "echo.mjs"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
    await writeCurrent(app);
    expect(await mode(hookShimPath())).toBe(0o755);
    expect(await fs.readFile(currentEnvPath(), "utf8")).toBe(`node=${process.execPath}\napp=${app}\n`);
    const shim = (args: string[]) =>
      new Promise<{ code: number | null; out: string }>((resolve) => {
        const c = spawn(hookShimPath(), args, { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        c.stdout.on("data", (d) => (out += d));
        c.on("close", (code) => resolve({ code, out }));
      });
    expect(await shim(["echo.mjs", "PreToolUse", "--codex"])).toEqual({ code: 0, out: '["PreToolUse","--codex"]' });
    // A name with a path in it, or a missing script: nothing runs.
    expect(await shim(["../echo.mjs"])).toEqual({ code: 0, out: "" });
    expect(await shim(["missing.mjs"])).toEqual({ code: 0, out: "" });
    // The Node.js of setup is gone: the one on PATH runs the hook (the guard must not go silent).
    await fs.writeFile(currentEnvPath(), `node=/gone/node\napp=${app}\n`);
    process.env.PATH = `${path.dirname(process.execPath)}:${process.env.PATH}`;
    expect(await shim(["echo.mjs", "again"])).toEqual({ code: 0, out: '["again"]' });
    // The guard cannot start: a tool call is blocked while a message from another person is in a turn, and only then.
    expect(await shim(["guard.mjs", "--codex"])).toEqual({ code: 0, out: "" });
    const taint = path.join(path.dirname(currentEnvPath()), "run", "taint-424242.json");
    await fs.mkdir(path.dirname(taint), { recursive: true });
    await fs.writeFile(taint, "{}");
    expect(JSON.parse((await shim(["guard.mjs", "--codex"])).out).hookSpecificOutput.permissionDecision).toBe("deny");
    await fs.rm(taint);
    await fs.rm(currentEnvPath());
    expect(await shim(["echo.mjs", "x"])).toEqual({ code: 0, out: "" });
  });
});

describe("install.json", () => {
  it("merges: agents from both setups, old fields stay, null clears; a broken file reads as missing", async () => {
    await updateRecord({ version: "0.2.7", app: "/a", launcher: "/bin/peerlink", agents: ["claude-code"], keychain: { service: "peerlink", account: "pl-X:abc" } });
    await updateRecord({ agents: ["codex"], codex_profile: "/codex/peerlink.config.toml" });
    await updateRecord({ agents: ["codex", "opencode"], opencode_command: null });
    const r = await readRecord();
    expect(r?.agents).toEqual(["claude-code", "codex", "opencode"]);
    expect(r?.launcher).toBe("/bin/peerlink");
    expect(r?.codex_profile).toBe("/codex/peerlink.config.toml");
    expect(r?.keychain).toEqual({ service: "peerlink", account: "pl-X:abc" });
    expect(r?.opencode_command).toBeNull();
    expect(await mode(path.join(home, "install.json"))).toBe(0o600);
    await fs.writeFile(path.join(home, "install.json"), "{ not json");
    expect(await readRecord()).toBeNull();
  });

  it("parallel updates (agents connect at the same time) lose nothing", async () => {
    await Promise.all(["claude-code", "codex", "opencode", "antigravity"].map((a) => updateRecord({ agents: [a] })));
    expect((await readRecord())?.agents.sort()).toEqual(["antigravity", "claude-code", "codex", "opencode"]);
  });
});

describe("setup of the same version while a session is open", () => {
  it("Windows: a file that cannot be deleted does not stop setup; elsewhere the error shows", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-swap-"));
    const held = path.join(dir, "0.3.0.old-1", "held");
    await fs.mkdir(held, { recursive: true });
    await fs.writeFile(path.join(held, "keyring.node"), "x");
    await fs.chmod(held, 0o500);
    try {
      await expect(removeSwapped(path.dirname(held), true)).resolves.toBeUndefined();
      await expect(removeSwapped(path.dirname(held), false)).rejects.toThrow();
    } finally {
      await fs.chmod(held, 0o700);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the peerlink folder", () => {
  it("Windows: each way to write it is one folder (the name of the keys in the password store is made from it); elsewhere it stays as typed", () => {
    const want = "C:\\Users\\sara\\.peerlink";
    for (const x of ["C:\\Users\\sara\\.peerlink", "C:\\Users\\sara/.peerlink", "C:/Users/sara/.peerlink", "c:\\Users\\sara\\.peerlink\\", "C:\\Users\\sara\\x\\..\\.peerlink"]) expect(oneSpelling(x, true), x).toBe(want);
    expect(oneSpelling("/home/sara//.peerlink/", false)).toBe("/home/sara//.peerlink/");
  });
});

describe("the peerlink launcher", () => {
  it("is written with the marker, through a rename; a second setup replaces its own launcher and a 0.2.6 one", async () => {
    const file = path.join(dir, "bin", "peerlink");
    await installLauncher(path.join(home, "app", "0.2.7"), "claude-code", file);
    const text = await fs.readFile(file, "utf8");
    expect(text.split("\n")[1]).toBe(`# ${LAUNCHER_MARKER}`);
    expect(isOwnLauncher(text)).toBe(true);
    expect(await mode(file)).toBe(0o755);
    await installLauncher(path.join(home, "app", "0.2.8"), "claude-code", file);
    expect(await fs.readFile(file, "utf8")).toContain("0.2.8");
    const legacy = `#!/bin/sh\n# peerlink: start your coding agent with peerlink (installed by "peerlink setup"), for that session only.\nexec claude\n`;
    await fs.writeFile(file, legacy);
    await expect(checkLauncherSlot(file)).resolves.toBeUndefined();
    expect(await tmpLeft(path.dirname(file))).toEqual([]);
  });

  it("refuses another program's `peerlink` file and never writes through a symlink", async () => {
    const bin = path.join(dir, "bin");
    await fs.mkdir(bin, { recursive: true });
    const foreign = path.join(bin, "peerlink");
    await fs.writeFile(foreign, "#!/bin/sh\necho another tool\n", { mode: 0o755 });
    const err = await installLauncher(path.join(home, "app", "0.2.7"), "claude-code", foreign).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InstallError);
    expect((err as InstallError).message).toContain(foreign);
    expect((err as InstallError).fix).toContain("PEERLINK_BIN_DIR");
    expect(await fs.readFile(foreign, "utf8")).toBe("#!/bin/sh\necho another tool\n");
    // `npm i -g peerlink-cli`: the command is a link into the package. The package file stays as it was.
    const pkgCli = path.join(dir, "lib", "node_modules", "peerlink-cli", "dist", "cli.js");
    await fs.mkdir(path.dirname(pkgCli), { recursive: true });
    await fs.writeFile(pkgCli, "#!/usr/bin/env node\n// the npm package\n");
    const link = path.join(dir, "bin2", "peerlink");
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(pkgCli, link);
    const err2 = await installLauncher(path.join(home, "app", "0.2.7"), "claude-code", link).catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(InstallError);
    expect((err2 as InstallError).fix).toContain("npm uninstall -g peerlink-cli");
    expect(await fs.readFile(pkgCli, "utf8")).toBe("#!/usr/bin/env node\n// the npm package\n");
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
  });

  it("uninstall deletes only a launcher with the marker", async () => {
    const own = path.join(dir, "own", "peerlink");
    await installLauncher(path.join(home, "app", "0.2.7"), "claude-code", own);
    expect(await removeLauncher(own)).toBe("removed");
    expect(existsSync(own)).toBe(false);
    expect(await removeLauncher(own)).toBe("absent");
    const foreign = path.join(dir, "foreign-peerlink");
    await fs.writeFile(foreign, "#!/bin/sh\necho mine\n");
    expect(await removeLauncher(foreign)).toBe("foreign");
    expect(existsSync(foreign)).toBe(true);
    const target = path.join(dir, "target");
    await fs.writeFile(target, `#!/bin/sh\n# ${LAUNCHER_MARKER}\n`);
    const link = path.join(dir, "link-peerlink");
    await fs.symlink(target, link);
    expect(await removeLauncher(link)).toBe("foreign");
    expect(existsSync(link)).toBe(true);
  });

  it("no agent starts from the peerlink command: `peerlink` alone is help, `peerlink opencode` goes to the program (it only says how to start OpenCode)", () => {
    const app = path.join(home, "app", "0.2.7");
    const s = launcherScript(app);
    expect(s).not.toMatch(/opencode\)|--standalone|OPENCODE_CONFIG_CONTENT|tty_or_stop/);
    expect(s).toContain(`"") exec '${process.execPath}' "$APP/dist/cli.js" help ;;`);
    expect(s.trim().split("\n").at(-1)).toBe(`exec '${process.execPath}' "$APP/dist/cli.js" "$@"`);
    expect(s).not.toContain("--plugin-dir");
    expect(s).not.toContain("--profile peerlink");
  });
});

describe("peerlink's plugin folder in OpenCode", () => {
  beforeEach(() => {
    process.env.XDG_CONFIG_HOME = path.join(dir, "xdg");
    delete process.env.OPENCODE_CONFIG_DIR;
  });
  afterEach(() => {
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.OPENCODE_CONFIG_DIR;
  });
  const tree = async (d: string): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    const walk = async (x: string) => {
      for (const e of await fs.readdir(x, { withFileTypes: true }).catch(() => [])) {
        const f = path.join(x, e.name);
        if (e.isDirectory()) {
          out[`${path.relative(d, f)}/`] = "";
          await walk(f);
        } else out[path.relative(d, f)] = await fs.readFile(f, "utf8");
      }
    };
    await walk(d);
    return out;
  };

  it("setup writes only <OpenCode config>/plugins/peerlink (server.js, tui.js); the person's config stays byte for byte; uninstall leaves the folder exactly as it was", async () => {
    const oc = path.join(dir, "xdg", "opencode");
    await fs.mkdir(path.join(oc, "plugins", "theirs"), { recursive: true });
    const mine = '{\n  // my settings\n  "plugins": ["their-plugin", "./x"],\n  "model": "a/b",\n}\n';
    await fs.writeFile(path.join(oc, "opencode.jsonc"), mine);
    await fs.writeFile(path.join(oc, "plugins", "theirs", "server.ts"), "export default {}\n");
    const before = await tree(oc);
    const app = path.join(home, "app", "0.3.0");
    expect(await installOpencodePlugin(app)).toBeNull();
    const dirOf = opencodePluginDir();
    expect(dirOf).toBe(path.join(oc, "plugins", "peerlink"));
    expect((await fs.readdir(dirOf)).sort()).toEqual(["server.js", "tui.js"]);
    const server = await fs.readFile(path.join(dirOf, "server.js"), "utf8");
    // The server part only hands over to this app copy's plugin, asleep, with this peerlink folder.
    expect(server).toContain(`import { plainPlugin } from ${JSON.stringify(pathToFileURL(path.join(app, "dist", "opencode-plugin.js")).href)};`);
    expect(server).toContain(`export default plainPlugin({ home: ${JSON.stringify(home)} });`);
    const tui = await fs.readFile(path.join(dirOf, "tui.js"), "utf8");
    expect(tui).toContain(JSON.stringify(path.join(home, "run")));
    expect(tui).not.toMatch(/fetch|net|http|child_process/);
    // Nothing else changed in OpenCode's folder.
    const after = await tree(oc);
    for (const [k, v] of Object.entries(before)) expect(after[k]).toBe(v);
    expect(Object.keys(after).filter((k) => !(k in before)).sort()).toEqual(["plugins/peerlink/", "plugins/peerlink/server.js", "plugins/peerlink/tui.js"]);
    const rec = await readRecord();
    expect(rec?.opencode_dir).toBe(dirOf);
    expect(rec?.opencode_made).toEqual([]);
    // A second setup (another version) replaces its own files.
    expect(await installOpencodePlugin(path.join(home, "app", "0.3.1"))).toBeNull();
    expect(await fs.readFile(path.join(dirOf, "server.js"), "utf8")).toContain("0.3.1");
    // Uninstall: exactly the state before setup.
    expect(await removeOpencodePlugin(await readRecord())).toBe(true);
    expect(await tree(oc)).toEqual(before);
    expect(await removeOpencodePlugin(await readRecord())).toBe(false);
  });

  it("folders that setup created go again at uninstall; OPENCODE_CONFIG_DIR is OpenCode's own place; a folder of another program is never changed", async () => {
    process.env.OPENCODE_CONFIG_DIR = path.join(dir, "oc-conf");
    expect(await installOpencodePlugin(path.join(home, "app", "0.3.0"))).toBeNull();
    expect(existsSync(path.join(dir, "oc-conf", "plugins", "peerlink", "server.js"))).toBe(true);
    expect((await readRecord())?.opencode_made).toEqual([path.join(dir, "oc-conf"), path.join(dir, "oc-conf", "plugins")]);
    const notes: string[] = [];
    expect(await removeOpencodePlugin(await readRecord(), notes)).toBe(true);
    expect(existsSync(path.join(dir, "oc-conf"))).toBe(false);
    expect(notes).toEqual([]);
    // Another program's folder named peerlink, a link, a file of the person's own in peerlink's folder: not changed.
    const other = path.join(dir, "xdg", "opencode", "plugins", "peerlink");
    delete process.env.OPENCODE_CONFIG_DIR;
    await fs.mkdir(other, { recursive: true });
    await fs.writeFile(path.join(other, "server.js"), "export default { id: 'peerlink', setup() {} }\n");
    expect(await installOpencodePlugin(path.join(home, "app", "0.3.0"))).toMatch(/not write \(server\.js\)/);
    expect(await fs.readFile(path.join(other, "server.js"), "utf8")).toBe("export default { id: 'peerlink', setup() {} }\n");
    expect(await removeOpencodePlugin(await readRecord())).toBe(false);
    expect(existsSync(path.join(other, "server.js"))).toBe(true);
    await fs.rm(other, { recursive: true });
    await fs.symlink(path.join(dir, "elsewhere"), other);
    expect(await installOpencodePlugin(path.join(home, "app", "0.3.0"))).toMatch(/not peerlink's plugin folder/);
    await fs.rm(other);
    // peerlink's own folder with a file of the person's own in it: peerlink's files go, theirs and the folder stay.
    expect(await installOpencodePlugin(path.join(home, "app", "0.3.0"))).toBeNull();
    await fs.writeFile(path.join(other, "notes.txt"), "mine\n");
    const left: string[] = [];
    expect(await removeOpencodePlugin(await readRecord(), left)).toBe(true);
    expect(await fs.readdir(other)).toEqual(["notes.txt"]);
    expect(left[0]).toContain("holds files that peerlink did not write");
  });
});

describe("old app versions", () => {
  it("keeps a version that a live helper uses (registry or command line); the rest and dead temp folders are renamed to .trash-* at once and gone within 10 s, with a .trash-* of an earlier setup", async () => {
    const apps = appsDir();
    for (const v of ["0.1.0", "0.2.0", "0.2.5", "0.3.0", "0.3.0.tmp-999999", `0.3.0.tmp-${process.pid}`, ".trash-0.0.9-1-abc"]) await fs.mkdir(path.join(apps, v, "dist"), { recursive: true });
    const runDir = path.join(home, "run");
    await fs.mkdir(runDir, { recursive: true });
    // A live helper that names its copy, and a dead one.
    await fs.writeFile(path.join(runDir, `h-${process.pid}.json`), JSON.stringify({ pid: process.pid, app: path.join(apps, "0.1.0") }));
    await fs.writeFile(path.join(runDir, "h-999999.json"), JSON.stringify({ pid: 999999, app: path.join(apps, "0.2.0") }));
    // A live helper found by its command line (today's registry has no app field).
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", path.join(apps, "0.2.5", "dist", "cli.js"), "serve"], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 200));
      await fs.writeFile(path.join(runDir, `h-${child.pid}.json`), JSON.stringify({ pid: child.pid, cwd: dir }));
      const live = await liveAppDirs();
      expect(live && [...live].sort()).toEqual([path.join(apps, "0.1.0"), path.join(apps, "0.2.5")]);
      const kept = await removeOldVersions("0.3.0");
      expect(kept.sort()).toEqual(["0.1.0", "0.2.5", `0.3.0.tmp-${process.pid}`]);
      // At once: no folder of an old version is left, only the renamed ones (setup never waits for a deletion).
      const now = await fs.readdir(apps);
      expect(now.filter((d) => !d.startsWith(".trash-")).sort()).toEqual(["0.1.0", "0.2.5", "0.3.0", `0.3.0.tmp-${process.pid}`]);
      // Within 10 s the program of its own deleted every .trash-* folder, also the one of the earlier setup.
      const t0 = Date.now();
      while ((await fs.readdir(apps)).some((d) => d.startsWith(".trash-")) && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 100));
      expect((await fs.readdir(apps)).sort()).toEqual(["0.1.0", "0.2.5", "0.3.0", `0.3.0.tmp-${process.pid}`]);
    } finally {
      child.kill("SIGKILL");
    }
  });
});

describe("generated scripts", () => {
  it("the launcher and the hook shim pass sh -n; the two files of OpenCode's plugin folder pass node --check", async () => {
    const app = path.join(home, "app", "0.2.7");
    for (const [name, text] of [
      ["launcher", launcherScript(app)] as const,
      ["shim", hookShimScript()] as const,
    ]) {
      const f = path.join(dir, name);
      await fs.writeFile(f, text);
      await expect(run("sh", ["-n", f]), name).resolves.toBeDefined();
    }
    for (const [name, text] of [
      ["server.mjs", opencodeServerPart(app, home)],
      ["tui.mjs", opencodeTuiPart(home)],
    ] as const) {
      const js = path.join(dir, name);
      await fs.writeFile(js, text);
      await expect(run(process.execPath, ["--check", js]), name).resolves.toBeDefined();
    }
  });
});

describe("one version everywhere", () => {
  it("package.json, the CLI, the MCP server and the Claude Code plugin have the same version", async () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const json = async (f: string) => JSON.parse(await fs.readFile(path.join(root, f), "utf8"));
    const { version } = await json("packages/peerlink/package.json");
    expect([(await import("../src/setup.ts")).VERSION, (await import("../src/server.ts")).VERSION, (await json("plugin/.claude-plugin/plugin.json")).version]).toEqual([version, version, version]);
  });
});

describe("markers and keys", () => {
  it("recognizes peerlink's own files only", () => {
    expect(isOwnOpencodeCommand(OPENCODE_COMMAND)).toBe(true);
    expect(isOwnOpencodeCommand('---\ndescription: "peerlink: /peerlink <name> invites"\n---\nCall the peerlink command tool with args set to exactly: $ARGUMENTS\n')).toBe(true);
    expect(isOwnOpencodeCommand("---\ndescription: my own command\n---\nDo things\n")).toBe(false);
    expect(isOwnLauncher("#!/bin/sh\necho peerlink\n")).toBe(false);
    for (const n of ["identity.json", "app", "run", "bin", "current.env", "contacts.lock", "state.json.123.0123456789abcdef.tmp", "allowed.log", "allowed.log.1", "outbox", "codex-tools.json"]) expect(isHomeEntry(n), n).toBe(true);
    for (const n of ["notes.txt", "my-project", ".ssh", "id_rsa"]) expect(isHomeEntry(n), n).toBe(false);
  });

  it("a keychain delete error is reported, not hidden (KEY-021); a missing item is fine", async () => {
    const mod = (message: string | null) =>
      ({
        Entry: class {
          getPassword() {
            return null;
          }
          setPassword() {}
          deletePassword(): boolean {
            if (message) throw new Error(message);
            return true;
          }
        },
      }) as never;
    await expect(new OsKeyStore(mod("User interaction is not allowed"), "pl-TEST").remove()).rejects.toThrow("refused to delete");
    await expect(new OsKeyStore(mod("No matching entry found in secure storage"), "pl-TEST").remove()).resolves.toBeUndefined();
    await expect(new OsKeyStore(mod(null), "pl-TEST").remove()).resolves.toBeUndefined();
  });

  it("Windows: keys that are longer than one item of the password store are in several items; remove deletes all of them", async () => {
    const items = new Map<string, string>();
    class Entry {
      constructor(
        _s: string,
        private a: string,
      ) {}
      getPassword() {
        return items.get(this.a) ?? null;
      }
      setPassword(p: string) {
        if (p.length > 1280) throw new Error("Attribute 'password' is longer than platform limit of 2560 chars");
        items.set(this.a, p);
      }
      deletePassword() {
        if (!items.delete(this.a)) throw new Error("No matching entry found in secure storage");
        return true;
      }
    }
    const store = new OsKeyStore({ Entry } as never, "pl-TEST", 1200);
    const keys = (n: number) => ({ sign: "s".repeat(n) }) as never;
    for (const n of [100, 3000, 5000, 2000, 50, 4000]) {
      await store.save(keys(n));
      expect(await store.load()).toEqual(keys(n));
      expect(items.size).toBe(n > 1200 ? 1 + Math.ceil((n + 11) / 1200) : 1);
    }
    // A part is gone: an error, never "there are no keys" (peerlink would make new ones).
    items.delete([...items.keys()].find((k) => /:[ab]2$/.test(k))!);
    await expect(store.load()).rejects.toThrow("a part of them is missing");
    await store.remove();
    expect(items.size).toBe(0);
  });
});
