// Finding B of the 0.3.0 user test: Claude Code listed the commands of an older peerlink (/peerlink-ask, /peerlink-task,
// ...). Here every place where 0.1.0, 0.2.x, 0.3.0-rc.3 to rc.17 put a command, a skill or a prompt into the four agents
// is planted in the test's own folders; the new setup must leave only this version's names (/peer, /peer-*, $peerlink),
// and uninstall must take the new ones and the old ones away. A file of the person's own always stays.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, promises as fs, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { PKG } from "./fixtures/global-setup.ts";
import { CLI } from "./fixtures/peer.ts";
import { MIN_AGY, MIN_CLAUDE, MIN_CODEX, MIN_OPENCODE, VERSION } from "../src/setup.ts";
import { CODEX_PROFILE_HEADER, OPENCODE_COMMAND } from "../src/install.ts";
import { wantedSkills } from "../src/codex-skills.ts";

const MARK = "<!-- Made by peerlink. peerlink writes it again by itself, and `peerlink uninstall` removes it. -->";
/** The words that 0.3.0-rc.13 to rc.17 had after "/peerlink-" in Claude Code and "$peerlink-" in Codex (SLASH of complete.mjs). */
const OLD_WORDS = ["message", "sessions", "status", "invite", "username", "uninvite", "email", "accept", "share", "unshare", "ask", "requests", "reply", "task", "send", "files", "tasks", "rename", "mcp", "webhook", "help"];

let relay: LocalRelay;
let tmp: string;

function cli(args: string[], env: Record<string, string>): Promise<{ code: number | string | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const c = execFile(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, timeout: 120_000 }, (e, out, err) => resolve({ code: e ? ((e as { code?: number | string }).code ?? null) : 0, out, err }));
    c.stdin?.end();
  });
}

async function write(file: string, text: string, mode?: number): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, mode === undefined ? {} : { mode });
}
/** Every file under a folder, as paths from it. */
async function files(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [])) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) await walk(r);
      else out.push(r);
    }
  };
  await walk("");
  return out.sort();
}

/** The names that a register.js puts into Claude Code's "/" list, with a stand-in for Claude Code's "$" (register.test.ts). */
async function namesOf(registerFile: string, home: string): Promise<string[]> {
  const names: string[] = [];
  const hooks: Record<string, (...a: unknown[]) => Promise<unknown>> = {};
  const $ = {
    env: { get: async (n: string) => ({ PEERLINK_HOME: home, HOME: home })[n] },
    fs: { read: (f: string) => fs.readFile(f, "utf8"), stat: async (f: string) => statSync(f) },
    prompt: { read: async () => ({ text: "", cursor: 0 }), fill: async () => {} },
    session: { info: async () => ({}) },
    config: { list: async () => [] },
    command: { register: async (c: { name: string }) => (names.push(c.name), { dispose: async () => {} }), run: async () => {} },
    process: { hookEnv: async () => ({}), run: async () => ({ stdout: "" }) },
    ui: { invalidate: () => {}, log: () => {} },
    clock: { sleep: async () => {}, every: () => ({ cancel: () => {} }) },
  };
  const { register } = (await import(`${pathToFileURL(registerFile).href}?${Date.now()}`)) as { register: (on: unknown) => void };
  register((event: string, a: unknown, b?: unknown) => void (hooks[event] = (b ?? a) as never));
  await hooks["session.start"]?.($, {}, async (e: unknown) => e);
  return names;
}

beforeAll(async () => {
  relay = await startRelay();
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-old-")));
}, 120_000);
afterAll(async () => {
  await relay?.dispose();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("the new setup leaves no command of an older peerlink in any of the four agents", () => {
  it("plants what 0.1.0, 0.2.x and 0.3.0-rc.3 to rc.17 installed; setup leaves only /peer, /peer-* and $peerlink; uninstall takes all", async () => {
    const at = (p: string) => path.join(tmp, "p", p);
    const home = at(".peerlink");
    const claudeDir = at("claude-config");
    const codexHome = at("codex-home");
    const agyConfig = at(path.join("gemini", "config"));
    const ocDir = at("opencode-config");
    const project = at("project");
    const fake = at("fake");
    await fs.mkdir(project, { recursive: true });
    // Stand-ins for the four agents: each one says its version; Claude Code also writes down each call and its folder.
    await write(path.join(fake, "claude"), `#!/bin/sh\nd=$FAKE_CLAUDE_DIR\nmkdir -p "$d"\necho "$PWD | $*" >> "$d/calls"\ncase "$1 $2 $3" in\n  "--version  ") echo "${MIN_CLAUDE} (Claude Code)"; exit 0 ;;\n  "plugin marketplace list") [ -f "$d/market" ] && echo "  peerlink-local"; exit 0 ;;\n  "plugin marketplace add") touch "$d/market"; exit 0 ;;\nesac\ncase "$1 $2" in\n  "plugin list") ls "$d" | sed -n 's/^plugin-/  /p'; exit 0 ;;\n  "plugin install") touch "$d/plugin-$3"; exit 0 ;;\n  "plugin uninstall") rm -f "$d/plugin-$3"; exit 0 ;;\nesac\nexit 0\n`, 0o755);
    await write(path.join(fake, "codex"), `#!/bin/sh\n[ "$1" = "--version" ] && { echo "codex-cli ${MIN_CODEX}"; exit 0; }\nexit 1\n`, 0o755);
    await write(path.join(fake, "agy"), `#!/bin/sh\n[ "$1" = "--version" ] && { echo "${MIN_AGY}"; exit 0; }\nexit 1\n`, 0o755);
    await write(path.join(fake, "opencode"), `#!/bin/sh\ncase "$1" in\n  --version) echo "opencode v${MIN_OPENCODE}"; exit 0 ;;\n  plugin) exit 0 ;;\nesac\nexit 1\n`, 0o755);
    const env = {
      PEERLINK_HOME: home,
      PEERLINK_BIN_DIR: at("bin"),
      PEERLINK_CLAUDE_BIN: path.join(fake, "claude"),
      FAKE_CLAUDE_DIR: at("claude-state"),
      CLAUDE_CONFIG_DIR: claudeDir,
      PEERLINK_CLAUDE_SETTINGS: path.join(claudeDir, "settings.json"),
      PEERLINK_CODEX_BIN: path.join(fake, "codex"),
      CODEX_HOME: codexHome,
      PEERLINK_AGY_BIN: path.join(fake, "agy"),
      PEERLINK_AGY_CONFIG: agyConfig,
      PEERLINK_OPENCODE_BIN: path.join(fake, "opencode"),
      OPENCODE_CONFIG_DIR: ocDir,
      GEMINI_CLI_HOME: at("gemini-home"),
      XDG_CONFIG_HOME: at("xdg"),
      PEERLINK_ZSH_DIRS: at("no-zsh"),
      PEERLINK_DEFAULT_RELAY: relay.url,
      PATH: `${at("bin")}${path.delimiter}${process.env.PATH}`,
    };
    const market = path.join(home, "anywhere-marketplace");

    // ---- Claude Code. 0.1.0: the marketplace plugin peerlink@peerlink.
    await write(path.join(env.FAKE_CLAUDE_DIR, "plugin-peerlink@peerlink"), "");
    // rc.5 to rc.17: the names came from register.js of peerlink-anywhere (no files): "/peerlink", "/peerlink-<word>".
    const oldRegister = `export function register(on) {\n  on("session.start", async ($, e, next) => {\n    for (const name of ${JSON.stringify(["peerlink", ...OLD_WORDS.map((w) => `peerlink-${w}`), "peerlink-to-sara-payments"])}) await $.command.register({ name, description: "old" });\n    return next(e);\n  });\n}\n`;
    await write(path.join(market, "plugin", "hooks", "register.js"), oldRegister);
    await write(path.join(market, "plugin", "skills", "peerlink", "SKILL.md"), "---\nname: peerlink\n---\nold\n");
    // rc.3 to rc.5: the full plugin had the skill "/peerlink"; rc.3 to rc.17: two agents.
    await write(path.join(market, "peerlink", "skills", "peerlink", "SKILL.md"), "---\nname: peerlink\ndisable-model-invocation: true\n---\nold\n");
    for (const a of ["peer-task.md", "task-watch.md"]) await write(path.join(market, "peerlink", "agents", a), "---\nname: old\n---\n");
    // Claude Code's own list: this version for the user, and rc.3's full plugin in one project (scope "local").
    const cache = path.join(claudeDir, "plugins", "cache", "peerlink-local", "peerlink", "0.3.0-rc.3");
    await write(path.join(cache, "skills", "peerlink", "SKILL.md"), "old\n");
    const installed = JSON.stringify({
      version: 2,
      plugins: {
        "peerlink-anywhere@peerlink-local": [{ scope: "user", version: "0.3.0-rc.17", installPath: "x" }],
        "peerlink@peerlink-local": [
          { scope: "user", version: "0.3.0-rc.17", installPath: "x" },
          { scope: "local", projectPath: project, version: "0.3.0-rc.3", installPath: cache },
        ],
      },
    });
    await write(path.join(claudeDir, "plugins", "installed_plugins.json"), installed);
    // The person's own commands and skills with peerlink in the name: never touched.
    await write(path.join(claudeDir, "commands", "peerlink-notes.md"), "mine\n");
    await write(path.join(claudeDir, "skills", "peerlink-mine", "SKILL.md"), "mine\n");

    // ---- Codex. 0.2.x: the profile; rc.13 to rc.17: one skill for each word, with peerlink's mark. The record of them is
    // lost here (the worst case): only the mark says that they are peerlink's.
    await write(path.join(codexHome, "peerlink.config.toml"), `${CODEX_PROFILE_HEADER}\n`);
    for (const w of OLD_WORDS) {
      await write(path.join(codexHome, "skills", `peerlink-${w}`, "SKILL.md"), `---\nname: peerlink-${w}\ndescription: "old"\n---\n${MARK}\n`);
      await write(path.join(codexHome, "skills", `peerlink-${w}`, "agents", "openai.yaml"), "policy:\n  allow_implicit_invocation: false\n");
    }
    await write(path.join(codexHome, "skills", "peerlink-to-ann", "SKILL.md"), `${MARK}\n`);
    await write(path.join(codexHome, "skills", "peerlink-notes", "SKILL.md"), "mine: no mark\n");

    // ---- Antigravity CLI, rc.14 to rc.17: the plugin with one skill for each word, and "/peerlink" in the person's skills.
    await write(path.join(agyConfig, "plugins", "peerlink", "plugin.json"), JSON.stringify({ name: "peerlink", homepage: "https://peerlink-cli.com" }));
    for (const w of OLD_WORDS) await write(path.join(agyConfig, "plugins", "peerlink", "skills", w, "SKILL.md"), `---\nname: ${w}\n---\n${MARK}\n`);
    await write(path.join(agyConfig, "skills", "peerlink", "SKILL.md"), `---\nname: peerlink\n---\n${MARK}\n`);
    await write(path.join(agyConfig, "skills", "peerlink-mine", "SKILL.md"), "mine\n");

    // ---- OpenCode, 0.2.x: the command file /peerlink. ---- Gemini CLI, 0.2.0 to rc.13: the extension with /peerlink.
    await write(path.join(ocDir, "commands", "peerlink.md"), OPENCODE_COMMAND);
    await write(path.join(ocDir, "commands", "review.md"), "mine\n");
    await write(path.join(env.GEMINI_CLI_HOME, ".gemini", "extensions", "peerlink", "gemini-extension.json"), JSON.stringify({ name: "peerlink" }));
    await write(path.join(env.GEMINI_CLI_HOME, ".gemini", "extensions", "peerlink", "commands", "peerlink.toml"), "old\n");

    // rc.17's record of what it installed.
    await write(path.join(home, "install.json"), JSON.stringify({ v: 1, version: "0.3.0-rc.17", agents: ["claude-code", "codex", "antigravity", "opencode"], opencode_command: path.join(ocDir, "commands", "peerlink.md") }));

    const r = await cli(["setup", "--agent", "claude-code,codex,antigravity,opencode", "--name", "Omar"], env);
    expect(r.code, r.out + r.err).toBe(0);

    // Claude Code: the names in the "/" list are this version's only.
    expect(await fs.readFile(path.join(market, "plugin", "hooks", "register.js"), "utf8")).toBe(await fs.readFile(path.join(PKG, "plugin-anywhere", "hooks", "register.js"), "utf8"));
    const names = await namesOf(path.join(market, "plugin", "hooks", "register.js"), home);
    expect(names[0]).toBe("peer");
    expect(names.length).toBeGreaterThan(1);
    for (const n of names) expect(n, n).toMatch(/^peer(-[a-z0-9-]+)?$/);
    expect(names.filter((n) => n.startsWith("peerlink"))).toEqual([]);
    expect(await files(path.join(market, "plugin", "skills"))).toEqual(await files(path.join(PKG, "plugin-anywhere", "skills")));
    expect(existsSync(path.join(market, "peerlink", "skills", "peerlink"))).toBe(false);
    expect(existsSync(path.join(market, "peerlink", "agents", "peer-task.md"))).toBe(false);
    expect(existsSync(path.join(market, "peerlink", "agents", "task-watch.md"))).toBe(false);
    expect((await fs.readdir(path.join(market, "peerlink", "skills"))).sort()).toEqual((await fs.readdir(path.join(PKG, "claude-plugin", "skills"))).sort());
    const calls = (await fs.readFile(path.join(env.FAKE_CLAUDE_DIR, "calls"), "utf8")).trim().split("\n");
    expect(calls.some((c) => c.endsWith("| plugin uninstall peerlink@peerlink"))).toBe(true);
    // The old copy in one project gets this version, asked in that project's folder; the user's copy is updated too.
    expect(calls).toContain(`${project} | plugin update peerlink@peerlink-local --scope local`);
    expect(calls.some((c) => c.endsWith("| plugin update peerlink-anywhere@peerlink-local") || c.endsWith("| plugin install peerlink-anywhere@peerlink-local --scope user"))).toBe(true);
    // Claude Code's own files are Claude Code's: read, never written.
    expect(await fs.readFile(path.join(claudeDir, "plugins", "installed_plugins.json"), "utf8")).toBe(installed);
    expect(existsSync(path.join(cache, "skills", "peerlink", "SKILL.md"))).toBe(true);
    expect(await fs.readFile(path.join(claudeDir, "commands", "peerlink-notes.md"), "utf8")).toBe("mine\n");
    expect(existsSync(path.join(claudeDir, "skills", "peerlink-mine", "SKILL.md"))).toBe(true);

    // Codex: "$peerlink" and this version's words, the plain-words skill, and the person's own skill. No old word.
    const want = Object.keys(wantedSkills({}));
    expect(want).toContain("peerlink");
    expect((await fs.readdir(path.join(codexHome, "skills"))).sort()).toEqual([...want, "add-invite-or-message-a-person-with-peerlink", "peerlink-notes"].sort());
    expect(existsSync(path.join(codexHome, "peerlink.config.toml"))).toBe(false);

    // Antigravity CLI: "/peer" in the person's skills, and in the plugin only this version's words.
    expect(existsSync(path.join(agyConfig, "skills", "peer", "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(agyConfig, "skills", "peerlink"))).toBe(false);
    expect(existsSync(path.join(agyConfig, "skills", "peerlink-mine", "SKILL.md"))).toBe(true);
    const agyWords = want.map((n) => /^peerlink-(.+)$/.exec(n)?.[1]).filter((w): w is string => Boolean(w));
    expect((await fs.readdir(path.join(agyConfig, "plugins", "peerlink", "skills"))).sort()).toEqual(agyWords.sort());
    for (const w of OLD_WORDS.filter((x) => !agyWords.includes(x))) expect(existsSync(path.join(agyConfig, "plugins", "peerlink", "skills", w)), w).toBe(false);

    // OpenCode and Gemini CLI: the old command files are gone, the person's own one stays.
    expect(existsSync(path.join(ocDir, "commands", "peerlink.md"))).toBe(false);
    expect(existsSync(path.join(ocDir, "commands", "review.md"))).toBe(true);
    expect(existsSync(path.join(env.GEMINI_CLI_HOME, ".gemini", "extensions", "peerlink"))).toBe(false);

    // ---- The other direction. An old word comes back with no record (a copy of an older backup, say), then uninstall.
    await write(path.join(codexHome, "skills", "peerlink-task", "SKILL.md"), `${MARK}\n`);
    await fs.rm(path.join(home, "codex-skills.json"), { force: true });
    const u = await cli(["uninstall", "--yes", "--local"], env);
    expect(u.code, u.out + u.err).toBe(0);
    const after = (await fs.readFile(path.join(env.FAKE_CLAUDE_DIR, "calls"), "utf8")).trim().split("\n");
    expect(after).toContain(`${project} | plugin uninstall peerlink@peerlink-local --scope local`);
    expect(after.some((c) => c.endsWith("| plugin uninstall peerlink-anywhere@peerlink-local --scope user"))).toBe(true);
    expect(after.some((c) => c.endsWith("| plugin marketplace remove peerlink-local"))).toBe(true);
    expect(existsSync(market)).toBe(false);
    expect(await fs.readdir(path.join(codexHome, "skills")).catch(() => [])).toEqual(["peerlink-notes"]);
    expect(existsSync(path.join(agyConfig, "plugins", "peerlink"))).toBe(false);
    expect((await fs.readdir(path.join(agyConfig, "skills"))).sort()).toEqual(["peerlink-mine"]);
    expect(await fs.readFile(path.join(claudeDir, "commands", "peerlink-notes.md"), "utf8")).toBe("mine\n");
    expect(existsSync(path.join(ocDir, "commands", "review.md"))).toBe(true);
    expect(existsSync(path.join(ocDir, "plugins", "peerlink"))).toBe(false);
    expect(existsSync(path.join(env.PEERLINK_BIN_DIR, "peerlink"))).toBe(false);
    expect(VERSION).toBeTruthy();
  }, 180_000);
});
