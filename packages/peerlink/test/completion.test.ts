// The Tab key in the terminal: the candidates (complete.mjs through completion.ts), "peerlink __complete", the files
// that setup writes and uninstall removes, and one real Tab in each shell that this computer has.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI } from "./fixtures/peer.ts";
import { complete, namesFrom } from "../../../plugin-anywhere/hooks/complete.mjs";
import { candidates } from "../src/completion.ts";
import { COMPLETION_MARKER, completionScript } from "../src/completion-install.ts";
import { MIN_CLAUDE } from "../src/setup.ts";

const CONTACTS = {
  v: 1,
  contacts: [
    { name: "Sara", code: "pl-sara" },
    { name: "Sara Ali", code: "pl-ali" },
    { name: "Zed", code: "pl-zed", blocked: true },
    { name: "سارة", code: "pl-ar" },
    { name: "José", code: "pl-jose" },
    { name: "Omar", code: "pl-omar" },
    { name: "Pat O'Neil", code: "pl-pat" },
  ],
};
const STATE = {
  v: 1,
  reachable: [
    { code: "pl-sara", endpoint: "e1", name: "payments" },
    { code: "pl-sara", endpoint: "e2", name: "Web app" },
    { code: "pl-omar", endpoint: "e3", name: "api" },
  ],
  requests_in: [
    { id: "1", from: "pl-omar", state: "pending" },
    { id: "2", from: "pl-jose", state: "denied" },
  ],
};
const ENDPOINTS = { v: 1, byDir: { "/a": { id: "ea", name: "my-codex", named: 1, shares: ["pl-sara"] }, "/b": { id: "eb", name: "site", shares: [] } } };
const names = namesFrom({ contacts: CONTACTS, state: STATE, endpoints: ENDPOINTS });
const words = (line: string) => candidates(line, names).map((r) => r.text);

describe("the candidates for the current shell word", () => {
  it("commands, with a description; a space at the end when more follows; upper case too", () => {
    expect(candidates("peerlink mes", names)).toEqual([{ text: "message ", about: "send a message" }]);
    expect(words("peerlink STAT")).toEqual(["status"]);
    expect(words("peerlink ")).toContain("doctor");
    expect(words("peerlink nothing-like-this")).toEqual([]);
    // Only a session makes webhooks: the terminal has no such command.
    expect(words("peerlink we")).toEqual([]);
    expect(words("peerlink webhook ")).toEqual([]);
    expect(complete("peerlink we", names)?.rows.map((r) => r.text)).toEqual(["webhook "]);
    expect(complete("peerlink webhook start git", names)?.rows.map((r) => r.text)).toEqual(["github ", "github-actions ", "gitlab ", "gitlab-server "]);
    // (A space at the end: the service needs one more value, so the row fills the box and runs nothing.)
    expect(complete("peerlink mcp ", names)?.rows.map((r) => r.text)).toEqual(["start ", "stop "]);
    expect(words("peerlink mcp ")).toEqual(["stop "]);
  });

  it("contacts, own sessions, a name of two words, and the sessions after the slash", () => {
    expect(words("peerlink message s")).toEqual(["sara/", "sara ali: ", "site: "]);
    expect(words("peerlink message SARA A")).toEqual(["ali: "]);
    expect(words("peerlink message sara\\ a")).toEqual(["sara ali: "]);
    expect(words("peerlink message my")).toEqual(["my-codex: "]);
    expect(words("peerlink message sara/")).toEqual(["sara/payments: ", "sara/web app: "]);
    expect(words("peerlink message sara/web a")).toEqual(["app: "]);
    expect(words("peerlink message nobody/")).toEqual([]);
    expect(words("~/bin/peerlink message om")).toEqual(["omar: "]);
    // ("send" sends no file any more: a file goes with a message, so it has no rows of its own.)
    expect(words("peerlink send om")).toEqual([]);
  });

  it("nothing after the colon: that is the person's own text", () => {
    for (const l of ["peerlink message sara:", "peerlink message sara: ", "peerlink message sara: sa", "peerlink reply sara: peerlink message s"]) expect(words(l), l).toEqual([]);
  });

  it("blocked people only in unblock and remove; share, unshare and allow offer who fits", () => {
    expect(words("peerlink message z")).toEqual([]);
    expect(words("peerlink unblock ")).toEqual(["zed"]);
    expect(words("peerlink remove z")).toEqual(["zed"]);
    expect(words("peerlink share with sa")).toEqual(["sara ali", "sara"]);
    expect(words("peerlink unshare ")).toEqual(["sara"]);
    expect(words("peerlink allow ")).toEqual(["omar"]);
    expect(words("peerlink deny ")).toEqual(["omar"]);
  });

  it("Arabic and accented names, also as separate letter and accent", () => {
    expect(words("peerlink message سا")).toEqual(["سارة: "]);
    expect(words("peerlink message JOSÉ")).toEqual(["josé: "]);
    expect(words("peerlink message josé")).toEqual(["josé: "]);
  });

  it("a name cannot run a command or make a second candidate", () => {
    expect(words("peerlink message pat o\\'n")).toEqual(["o\\'neil: "]);
    const bad = namesFrom({ contacts: { contacts: [{ name: "a$(id)`x`;b", code: "1" }, { name: "a\nb", code: "2" }] }, state: { reachable: [{ code: "1", name: "x\u001b[31m\ty" }] } });
    expect(candidates("peerlink message a", bad)).toEqual([{ text: "a\\$\\(id\\)\\`x\\`\\;b: ", about: "contact, session x [31m y" }]);
  });
});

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
    const c = execFile(file, args, { env: { ...process.env, ...env }, timeout: 30_000, cwd: tmp }, (e, out, err) => resolve({ code: e ? ((e as { code?: number | string }).code ?? null) : 0, out, err }));
    c.stdin?.end();
  });
}
const cli = (args: string[], env: Record<string, string>) => exec(process.execPath, [CLI, ...args], env);

/** Everything of one test person stays in its own folder: the home folder and every folder of a shell too. */
const envFor = (name: string, extra: Record<string, string> = {}) => ({
  HOME: path.join(tmp, name),
  ZDOTDIR: "",
  PEERLINK_HOME: path.join(tmp, name, ".peerlink"),
  PEERLINK_BIN_DIR: path.join(tmp, name, "bin"),
  PEERLINK_CLAUDE_BIN: claude,
  PEERLINK_CODEX_BIN: "/nonexistent",
  PEERLINK_OPENCODE_BIN: "/nonexistent",
  CLAUDE_CONFIG_DIR: path.join(tmp, name, "claude-config"),
  PEERLINK_CLAUDE_SETTINGS: path.join(tmp, name, "claude-settings.json"),
  CODEX_HOME: path.join(tmp, name, "codex-home"),
  GEMINI_CLI_HOME: path.join(tmp, name, "gemini-home"),
  XDG_CONFIG_HOME: path.join(tmp, name, "xdg"),
  XDG_DATA_HOME: path.join(tmp, name, "xdg-data"),
  PEERLINK_ZSH_DIRS: path.join(tmp, name, "zsh"),
  SHELL: "/bin/sh",
  PEERLINK_DEFAULT_RELAY: relay.url,
  PATH: `${path.join(tmp, name, "bin")}:${process.env.PATH}`,
  ...extra,
});
type Env = ReturnType<typeof envFor>;
const files = (env: Env) => ({
  fish: path.join(env.XDG_CONFIG_HOME, "fish", "completions", "peerlink.fish"),
  fishPeer: path.join(env.XDG_CONFIG_HOME, "fish", "completions", "peer.fish"),
  bash: path.join(env.XDG_DATA_HOME, "bash-completion", "completions", "peerlink"),
  bashPeer: path.join(env.XDG_DATA_HOME, "bash-completion", "completions", "peer"),
  zsh: path.join(env.PEERLINK_ZSH_DIRS, "_peerlink"),
  own: path.join(env.PEERLINK_HOME, "completions", "_peerlink"),
});
const recorded = async (env: Env) => JSON.parse(await fs.readFile(path.join(env.PEERLINK_HOME, "install.json"), "utf8")).completions;
async function saveNames(env: Env): Promise<void> {
  await fs.mkdir(env.PEERLINK_HOME, { recursive: true });
  for (const [f, v] of Object.entries({ "contacts.json": CONTACTS, "state.json": STATE, "endpoints.json": ENDPOINTS })) await fs.writeFile(path.join(env.PEERLINK_HOME, f), JSON.stringify(v));
}

beforeAll(async () => {
  relay = await startRelay();
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-tab-")));
  claude = path.join(tmp, "claude");
  await fs.writeFile(claude, `#!/bin/sh\n[ "$1" = "--version" ] && echo "${MIN_CLAUDE} (Claude Code)"\nexit 0\n`, { mode: 0o755 });
}, 120_000);

afterAll(async () => {
  await relay?.dispose();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("peerlink __complete", () => {
  it("prints a word, a tab and a description on each line; no files or damaged files: no names and no error", async () => {
    const env = envFor("cli");
    const commands = await cli(["__complete", "peerlink mes"], env);
    expect(commands).toEqual({ code: 0, out: "message \tsend a message\n", err: "" });
    expect(await cli(["__complete", "peerlink message s"], env)).toEqual({ code: 0, out: "", err: "" });
    expect(await cli(["__complete"], env)).toEqual({ code: 0, out: "", err: "" });
    // It only reads: no peerlink folder appears.
    expect(existsSync(env.PEERLINK_HOME)).toBe(false);
    await saveNames(env);
    expect((await cli(["__complete", "peerlink message s"], env)).out).toBe("sara/\t2 sessions: payments, web app\nsara ali: \tcontact\nsite: \tyour session\n");
    expect((await cli(["__complete", "peerlink message سا"], env)).out).toBe("سارة: \tcontact\n");
    await fs.writeFile(path.join(env.PEERLINK_HOME, "state.json"), '{"reachable": 5, "requests_in": [null');
    await fs.writeFile(path.join(env.PEERLINK_HOME, "endpoints.json"), '{"byDir": [null, 3, {"name": 4}]}');
    expect(await cli(["__complete", "peerlink message o"], env)).toEqual({ code: 0, out: "omar: \tcontact\n", err: "" });
    await fs.writeFile(path.join(env.PEERLINK_HOME, "contacts.json"), '{"contacts": [null, {"name": 1}, "x"]}');
    expect(await cli(["__complete", "peerlink message o"], env)).toEqual({ code: 0, out: "", err: "" });
  });
});

describe("setup and uninstall", () => {
  it("write and remove one file for each shell in use, quietly; a second setup changes nothing", async () => {
    const env = envFor("all", { SHELL: "/bin/zsh" });
    const f = files(env);
    for (const d of [path.join(env.XDG_CONFIG_HOME, "fish"), path.join(env.XDG_DATA_HOME, "bash-completion"), env.PEERLINK_ZSH_DIRS]) await fs.mkdir(d, { recursive: true });
    for (let i = 0; i < 2; i++) {
      const r = await cli(["setup", "--name", "Mo"], env);
      expect(r.code, r.out + r.err).toBe(0);
      expect(r.out).not.toMatch(/zsh|Tab key/);
      // (Setup added the second name of the program, "peer", so each script names both, and fish and bash have a file for each name.)
      for (const shell of ["fish", "bash", "zsh"] as const) expect(await fs.readFile(f[shell], "utf8"), shell).toBe(completionScript(shell, true));
      expect(await recorded(env)).toEqual([f.fish, f.fishPeer, f.bash, f.bashPeer, f.zsh]);
    }
    expect(existsSync(f.own)).toBe(false);
    await fs.writeFile(path.join(env.PEERLINK_ZSH_DIRS, "_other"), "#compdef other\n");
    // The person replaced one file after setup: it stays, and uninstall says so.
    await fs.writeFile(f.bash, "# mine\n");
    const u = await cli(["uninstall", "--yes", "--local"], env);
    expect(u.out).toBe(`peerlink is removed from this computer. ${f.bash} is not peerlink's completion file any more, so peerlink did not delete it.\n`);
    for (const file of [f.fish, f.fishPeer, f.bashPeer]) expect(existsSync(file), file).toBe(false);
    expect(await fs.readdir(env.PEERLINK_ZSH_DIRS)).toEqual(["_other"]);
    expect(await fs.readFile(f.bash, "utf8")).toBe("# mine\n");
  }, 60_000);

  it("a shell that is not in use gets nothing, and a file or link of someone else stays", async () => {
    const none = envFor("none");
    await fs.mkdir(none.PEERLINK_ZSH_DIRS, { recursive: true });
    expect((await cli(["setup"], none)).code).toBe(0);
    for (const file of Object.values(files(none))) expect(existsSync(file), file).toBe(false);
    expect(await recorded(none)).toBeUndefined();

    const env = envFor("foreign", { SHELL: "/usr/bin/bash" });
    const f = files(env);
    await fs.mkdir(path.dirname(f.fish), { recursive: true });
    await fs.writeFile(path.join(tmp, "linked"), "# linked\n");
    await fs.symlink(path.join(tmp, "linked"), f.fish);
    expect((await cli(["setup"], env)).code).toBe(0);
    expect(await fs.readFile(path.join(tmp, "linked"), "utf8")).toBe("# linked\n");
    // bash is the login shell, so its folder is made. (The file for the second name, "peer", is peerlink's own in both shells.)
    expect(await recorded(env)).toEqual([f.fishPeer, f.bash, f.bashPeer]);
    expect((await cli(["uninstall", "--yes", "--local"], env)).out).toBe("peerlink is removed from this computer.\n");
    for (const file of [f.bash, f.bashPeer, f.fishPeer]) expect(existsSync(file), file).toBe(false);
    expect((await fs.lstat(f.fish)).isSymbolicLink()).toBe(true);
  }, 60_000);

  it("no zsh folder fits: the file goes to peerlink's folder, and setup says the one line until ~/.zshrc has it", async () => {
    const env = envFor("line", { SHELL: "/bin/zsh" });
    const line = "source ~/.peerlink/completions/_peerlink 2>/dev/null";
    const first = await cli(["setup"], env);
    expect(first.out).toContain(`For the Tab key in zsh, add this line at the end of ~/.zshrc: ${line}\n`);
    expect(await fs.readFile(files(env).own, "utf8")).toContain(COMPLETION_MARKER);
    const rc = path.join(env.HOME, ".zshrc");
    expect(existsSync(rc)).toBe(false);
    await fs.writeFile(rc, `${line}\n`);
    expect((await cli(["setup"], env)).out).not.toContain("Tab key");
    expect(await fs.readFile(rc, "utf8")).toBe(`${line}\n`);
    await cli(["uninstall", "--yes", "--local"], env);
    expect(existsSync(env.PEERLINK_HOME)).toBe(false);
  }, 60_000);
});

const has = (shell: string, test = "exit 0"): boolean => spawnSync(shell, ["-c", test], { stdio: "ignore", env: { PATH: process.env.PATH, HOME: "/nonexistent" } }).status === 0;

describe("one Tab in the real shells, with the files that setup wrote", () => {
  let env: Env;
  beforeAll(async () => {
    env = envFor("real", { SHELL: "/bin/zsh" });
    for (const d of [path.join(env.XDG_CONFIG_HOME, "fish"), path.join(env.XDG_DATA_HOME, "bash-completion"), env.PEERLINK_ZSH_DIRS]) await fs.mkdir(d, { recursive: true });
    const r = await cli(["setup"], env);
    expect(r.code, r.out + r.err).toBe(0);
    await saveNames(env);
  }, 60_000);

  it.skipIf(!has("zsh", "zmodload zsh/zpty"))("zsh", async () => {
    // A zsh in a terminal of its own (zpty) gets the keys; the line and the list come back.
    const driver = path.join(tmp, "driver.zsh");
    await fs.writeFile(
      driver,
      `zmodload zsh/zpty
zpty -b z "TERM=xterm zsh -f -i"
zpty -w z "PS1='> '; fpath=($ZDIR \\$fpath); autoload -Uz compinit; compinit -u -d $HOME/dump; print READY-\\$((40+2))"
zpty -r z out "*READY-42*"
typeset -a tests=("peerlink mes" "message " "peerlink message OM" "omar: " "peerlink message sara a" "ali: " "peerlink message sara/p" "payments: " "peerlink message " "2 sessions: payments, web app")
for keys want in $tests; do
  zpty -wn z "$keys"$'\\t'
  zpty -r z out "*$want*" && print -r -- "ok $want"
  zpty -wn z $'\\x15'
done
zpty -d z
`,
    );
    const r = await exec("zsh", ["-f", driver], { ...env, ZDIR: env.PEERLINK_ZSH_DIRS });
    expect(r.out, r.err).toBe("ok message \nok omar: \nok ali: \nok payments: \nok 2 sessions: payments, web app\n");
  }, 60_000);

  // macOS has bash 3.2 in /bin; a newer one is often first on PATH.
  it.skipIf(!has("bash"))("bash", async () => {
    for (const bash of new Set(["bash", ...(existsSync("/bin/bash") ? ["/bin/bash"] : [])])) {
      const tab = async (line: string) =>
        (await exec(bash, ["--norc", "--noprofile", "-c", `COMP_WORDBREAKS=$' \\t\\n"\\'@><=;|&(:'; . "$1"; COMP_LINE=$2 COMP_POINT=\${#2}; _peerlink; printf '[%s]' "\${COMPREPLY[@]}"; complete -p peerlink`, "bash", files(env).bash, line], env)).out;
      const how = "complete -o nospace -F _peerlink peerlink\n";
      expect(await tab("peerlink mes"), bash).toBe(`[message ]${how}`);
      expect(await tab("peerlink message SA"), bash).toBe(`[sara/][sara ali: ]${how}`);
      expect(await tab("peerlink message sara a"), bash).toBe(`[ali: ]${how}`);
      expect(await tab("peerlink message sara: "), bash).toBe(`[]${how}`);
    }
  }, 60_000);

  it.skipIf(!has("fish"))("fish", async () => {
    const tab = async (line: string) => (await exec("fish", ["-c", `complete -C ${JSON.stringify(line)}`], env)).out;
    expect(await tab("peerlink mes")).toBe("message\tsend a message\n");
    expect(await tab("peerlink message sara a")).toBe("ali:\tcontact\n");
    expect(await tab("peerlink message om")).toBe("omar:\tcontact, session api\n");
  }, 60_000);

  it("no peerlink command: nothing is printed", async () => {
    for (const bash of has("bash") ? ["bash"] : []) {
      const r = await exec(bash, ["--norc", "--noprofile", "-c", `. "$1"; COMP_LINE="peerlink mes" COMP_POINT=12; _peerlink; printf '%s' "\${#COMPREPLY[@]}"`, "bash", files(env).bash], { ...env, PATH: "/usr/bin:/bin" });
      expect(r).toEqual({ code: 0, out: "0", err: "" });
    }
  });
});
