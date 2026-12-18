// npm's own install of the package, when another program named "peer" is on the computer. Slow (it packs the package
// and runs npm), and it needs npm: it runs only with PEERLINK_TEST_NPM=1. Nothing of the real computer is used: a test
// prefix for "npm install -g", a test cache for npx, and the test folders of one person for setup.
// Command: PEERLINK_TEST_NPM=1 npx vitest run test/npm-bin.test.ts --maxWorkers=1
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { MIN_CLAUDE } from "../src/setup.ts";

const run = promisify(execFile);
const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OTHER = "#!/bin/sh\necho 'peer of another tool'\n";
let tmp = "";
let tgz = "";
let relay: LocalRelay;

/** npm with only the test's own folders: no real cache, no real global folder, nothing from the network. */
function npmEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    HOME: path.join(tmp, "home"),
    npm_config_cache: path.join(tmp, "npm-cache"),
    npm_config_userconfig: path.join(tmp, "npmrc"),
    npm_config_globalconfig: path.join(tmp, "npmrc-global"),
    npm_config_offline: "true",
    npm_config_omit: "optional",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    ...extra,
  };
}
async function npm(args: string[], env: Record<string, string>, cwd = tmp): Promise<{ code: number; out: string }> {
  const npmCli = path.join(path.dirname(process.execPath), "npm");
  try {
    const { stdout, stderr } = await run(npmCli, args, { env, cwd, timeout: 180_000 });
    return { code: 0, out: stdout + stderr };
  } catch (e) {
    const x = e as { code: number; stdout: string; stderr: string };
    return { code: typeof x.code === "number" ? x.code : 1, out: `${x.stdout ?? ""}${x.stderr ?? ""}` };
  }
}
/** The folders of one test person (as test/peer-name.test.ts), with the PATH that the test gives. */
async function personEnv(name: string, pathDirs: string[]): Promise<Record<string, string>> {
  const base = path.join(tmp, name);
  const env = {
    PEERLINK_HOME: path.join(base, ".peerlink"),
    PEERLINK_BIN_DIR: path.join(base, "bin"),
    PEERLINK_CLAUDE_BIN: path.join(tmp, "fakebin", "claude"),
    PEERLINK_MANAGED_SETTINGS: path.join(base, "managed-settings.json"),
    PEERLINK_CLAUDE_SETTINGS: path.join(base, "claude-settings.json"),
    CLAUDE_CONFIG_DIR: path.join(base, "claude-config"),
    PEERLINK_CODEX_BIN: path.join(base, "no-codex"),
    CODEX_HOME: path.join(base, "codex-home"),
    XDG_CONFIG_HOME: path.join(base, "xdg"),
    XDG_DATA_HOME: path.join(base, "xdg-data"),
    PEERLINK_ZSH_DIRS: path.join(base, "zsh"),
    GEMINI_CLI_HOME: path.join(base, "gemini-home"),
    PEERLINK_OPENCODE_BIN: path.join(base, "no-opencode"),
    PEERLINK_NO_CLIPBOARD: "1",
    // Keys in a file with a passphrase (as every test): never the system's key store.
    PEERLINK_KEYSTORE: "file",
    PEERLINK_PASSPHRASE: "test passphrase 123",
    PEERLINK_TEST_FAST_KDF: "1",
    SHELL: "/bin/zsh",
  };
  for (const d of [path.join(env.XDG_CONFIG_HOME, "fish"), path.join(env.XDG_DATA_HOME, "bash-completion"), env.PEERLINK_ZSH_DIRS, path.join(base, "home")]) await fs.mkdir(d, { recursive: true });
  return npmEnv({ ...env, HOME: path.join(base, "home"), PATH: [...pathDirs, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) });
}

beforeAll(async () => {
  if (process.env.PEERLINK_TEST_NPM !== "1") return;
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-npm-")));
  await fs.mkdir(path.join(tmp, "home"), { recursive: true });
  for (const f of ["npmrc", "npmrc-global"]) await fs.writeFile(path.join(tmp, f), "");
  // The package as npm publishes it (the tests built dist already).
  const packed = await npm(["pack", "--ignore-scripts", "--pack-destination", tmp], npmEnv(), PKG);
  expect(packed.code, packed.out).toBe(0);
  tgz = path.join(tmp, (await fs.readdir(tmp)).find((f) => f.endsWith(".tgz"))!);
  // A Claude Code that answers only what setup asks (no real agent program).
  await fs.mkdir(path.join(tmp, "fakebin"), { recursive: true });
  await fs.writeFile(path.join(tmp, "fakebin", "claude"), `#!/bin/sh\ncase "$1" in\n  --version) echo "${MIN_CLAUDE} (Claude Code)"; exit 0 ;;\n  plugin) case "$2" in list) echo "  peerlink-anywhere@peerlink-local"; echo "  peerlink@peerlink-local" ;; esac; exit 0 ;;\n  *) exit 0 ;;\nesac\n`, { mode: 0o755 });
  relay = await startRelay();
}, 240_000);
afterAll(async () => {
  await relay?.dispose();
  if (tmp) await fs.rm(tmp, { recursive: true, force: true });
});

describe.skipIf(process.env.PEERLINK_TEST_NPM !== "1" || process.platform === "win32")("npm, with another program named peer (CMD-147)", () => {
  it("the package has one program, peerlink: npm install -g works beside a peer of another tool, and leaves it as it is", async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(PKG, "package.json"), "utf8")) as { bin: Record<string, string> };
    expect(pkg.bin).toEqual({ peerlink: "dist/cli.js" });
    const prefix = path.join(tmp, "prefix");
    await fs.mkdir(path.join(prefix, "bin"), { recursive: true });
    await fs.writeFile(path.join(prefix, "bin", "peer"), OTHER, { mode: 0o755 });
    const r = await npm(["install", "-g", "--prefix", prefix, tgz], npmEnv());
    expect(r.code, r.out).toBe(0);
    expect(existsSync(path.join(prefix, "bin", "peerlink"))).toBe(true);
    expect(await fs.readFile(path.join(prefix, "bin", "peer"), "utf8")).toBe(OTHER);
    const v = await run(path.join(prefix, "bin", "peerlink"), ["version"], { env: npmEnv({ PEERLINK_HOME: path.join(tmp, "v", ".peerlink") }) });
    expect(v.stdout).toMatch(/\d+\.\d+\.\d+/);
  }, 240_000);

  it("npx -y <the package> setup: with another peer on PATH only peerlink is added; with none, setup adds peer too", async () => {
    const other = path.join(tmp, "other-tools");
    await fs.mkdir(other, { recursive: true });
    await fs.writeFile(path.join(other, "peer"), OTHER, { mode: 0o755 });
    // Another peer on PATH: setup works, says one line, and writes no peer.
    const fabric = await personEnv("fabric", [path.join(tmp, "fabric", "bin"), other]);
    const a = await npm(["exec", "--yes", "--package", tgz, "--", "peerlink", "setup", "--relay", relay.url, "--name", "omar"], fabric);
    expect(a.code, a.out).toBe(0);
    expect(a.out).toContain("Another program named peer is on this computer, so only peerlink was added.");
    expect(existsSync(path.join(fabric.PEERLINK_BIN_DIR!, "peerlink"))).toBe(true);
    expect(existsSync(path.join(fabric.PEERLINK_BIN_DIR!, "peer"))).toBe(false);
    expect(await fs.readFile(path.join(other, "peer"), "utf8")).toBe(OTHER);
    // The same with the form that people type, "npx -y <package> setup" (npx takes the one program of the package; the packed
    // file stands for the name in the registry: "file:<path>").
    const fabric2 = await personEnv("fabric2", [path.join(tmp, "fabric2", "bin"), other]);
    const npxCli = path.join(path.dirname(process.execPath), "npx");
    const b = await run(npxCli, ["-y", `file:${tgz}`, "setup", "--relay", relay.url, "--name", "sara"], { env: fabric2, cwd: tmp, timeout: 180_000 }).then(
      (x) => ({ code: 0, out: x.stdout + x.stderr }),
      (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: `${e.stdout}${e.stderr}` }),
    );
    expect(b.code, b.out).toBe(0);
    expect(existsSync(path.join(fabric2.PEERLINK_BIN_DIR!, "peerlink"))).toBe(true);
    expect(existsSync(path.join(fabric2.PEERLINK_BIN_DIR!, "peer"))).toBe(false);
    // No other peer: setup adds the short name, as peerlink's own launcher.
    const free = await personEnv("free", [path.join(tmp, "free", "bin")]);
    const c = await run(npxCli, ["-y", `file:${tgz}`, "setup", "--relay", relay.url, "--name", "ali"], { env: free, cwd: tmp, timeout: 180_000 }).then(
      (x) => ({ code: 0, out: x.stdout + x.stderr }),
      (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: `${e.stdout}${e.stderr}` }),
    );
    expect(c.code, c.out).toBe(0);
    expect(existsSync(path.join(free.PEERLINK_BIN_DIR!, "peer"))).toBe(true);
    expect(await fs.readFile(path.join(free.PEERLINK_BIN_DIR!, "peer"), "utf8")).toBe(await fs.readFile(path.join(free.PEERLINK_BIN_DIR!, "peerlink"), "utf8"));
  }, 480_000);
});
