// "peer": the second, short name of the program in a terminal (CASES.md, CMD-141 to CMD-147).
// Both names run the same program. Setup never replaces another program named peer; then only "peerlink" is added, and
// every text for a terminal says "peerlink". The guard takes "peer ..." in an agent's shell exactly as "peerlink ...".
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI } from "./fixtures/peer.ts";
import { MIN_CLAUDE, VERSION } from "../src/setup.ts";
import { SETUP_LINE } from "../src/version.ts";
import { LAUNCHER_MARKER, PEER_TAKEN, bashLauncher, cmdLauncher, foreignPeer, installLauncher, installPeer, isOwnLauncher, peerFile, removeLauncher } from "../src/install.ts";
import { completionScript, installCompletions } from "../src/completion-install.ts";
import { candidates } from "../src/completion.ts";
import { namesFrom } from "../../../plugin-anywhere/hooks/complete.mjs";
import { antigravityGuard } from "../src/antigravity-hook.ts";
import { guardDecision } from "../src/opencode-plugin.ts";
import { decide, runsPeerlink, startsAgent } from "../../../plugin/hooks/guard.mjs";
import { inTerminal, shown, terminalRoot, terminalRootChanged } from "../../../plugin/hooks/lib.mjs";
import { PROGRAMS, TERMINAL_WORDS, WORDS, shown as shownAs, shownInTerminal } from "../../../plugin/hooks/root.mjs";

/**
 * A command of an "Always allow" turn that the guard's rules let run (a47108a4): the hook changes it into the OS sandbox
 * (macOS: updatedInput), or, where no sandbox is (Windows, Linux for now), it waits for the person for that one reason. Both
 * are taken as "no decision" here, so these tests see the guard's rules on every system. (canRewrite: Claude Code's hook.)
 */
const ruled = (d: Record<string, unknown> | null): Record<string, unknown> | null =>
  d && (d.permissionDecision === "allow" || /runs here only in a sandbox/.test(String(d.permissionDecisionReason))) ? null : d;

const run = promisify(execFile);
const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let relay: LocalRelay;
let tmp: string;
let fakeBin: string;

/** A program named peer that is not peerlink's (as Hyperledger Fabric has one). */
const OTHER = "#!/bin/sh\necho 'peer of another tool'\n";

async function start(file: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  try {
    const { stdout, stderr } = await run(file, args, { env: { ...process.env, ...env }, timeout: 60000 });
    return { code: 0, out: stdout, err: stderr };
  } catch (e) {
    const x = e as { code: number; stdout: string; stderr: string };
    return { code: x.code, out: x.stdout, err: x.stderr };
  }
}
const cli = (args: string[], env: Record<string, string>) => start(process.execPath, [CLI, ...args], env);

/** The folders of one test person. Nothing of the real computer: no real agent, no real peerlink folder. */
const envFor = (name: string, extra: Record<string, string> = {}) => ({
  PEERLINK_HOME: path.join(tmp, name, ".peerlink"),
  PEERLINK_BIN_DIR: path.join(tmp, name, "bin"),
  PEERLINK_CLAUDE_BIN: path.join(fakeBin, "claude"),
  PEERLINK_MANAGED_SETTINGS: path.join(tmp, name, "managed-settings.json"),
  PEERLINK_CLAUDE_SETTINGS: path.join(tmp, name, "claude-settings.json"),
  CLAUDE_CONFIG_DIR: path.join(tmp, name, "claude-config"),
  PEERLINK_CODEX_BIN: path.join(tmp, name, "no-codex"),
  CODEX_HOME: path.join(tmp, name, "codex-home"),
  XDG_CONFIG_HOME: path.join(tmp, name, "xdg"),
  XDG_DATA_HOME: path.join(tmp, name, "xdg-data"),
  PEERLINK_ZSH_DIRS: path.join(tmp, name, "zsh"),
  GEMINI_CLI_HOME: path.join(tmp, name, "gemini-home"),
  PEERLINK_OPENCODE_BIN: path.join(tmp, name, "no-opencode"),
  HOME: path.join(tmp, name, "home"),
  SHELL: "/bin/zsh",
  PEERLINK_TEST_SHELL: "",
  // Only the test folders and the system's own programs: a program named peer of this computer is never seen.
  PATH: [path.join(tmp, name, "bin"), fakeBin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
  ...extra,
});
const setup = async (name: string, extra: Record<string, string> = {}) => {
  const env = envFor(name, extra);
  for (const d of [path.join(env.XDG_CONFIG_HOME, "fish"), path.join(env.XDG_DATA_HOME, "bash-completion"), env.PEERLINK_ZSH_DIRS, env.HOME]) await fs.mkdir(d, { recursive: true });
  return { env, r: await cli(["setup", "--relay", relay.url, "--name", name], env) };
};
const record = async (env: { PEERLINK_HOME: string }) => JSON.parse(await fs.readFile(path.join(env.PEERLINK_HOME, "install.json"), "utf8")) as { launcher: string; peer?: string | null; completions?: string[] };
const READY = "Ready. In any Claude Code session, type: /peer invite to connect with a person, or /peer accept <link> if you got an invite link. The first time in a project, peerlink turns itself on there.\n";

beforeAll(async () => {
  relay = await startRelay();
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pl-peer-")));
  fakeBin = path.join(tmp, "fakebin");
  await fs.mkdir(fakeBin);
  await fs.writeFile(path.join(fakeBin, "claude"), `#!/bin/sh\ncase "$1" in\n  --version) echo "${MIN_CLAUDE} (Claude Code)"; exit 0 ;;\n  plugin) case "$2" in list) echo "  peerlink-anywhere@peerlink-local"; echo "  peerlink@peerlink-local" ;; esac; exit 0 ;;\n  *) exit 0 ;;\nesac\n`, { mode: 0o755 });
});
afterAll(async () => {
  await relay?.dispose();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("two names in a terminal (CMD-141, CMD-143, CMD-144, CMD-145)", () => {
  it("two names: setup writes peer beside peerlink, the same launcher; both run the same program; doctor checks both; uninstall removes both", async () => {
    const { env, r } = await setup("omar");
    expect(r.out).toBe(READY);
    const bin = env.PEERLINK_BIN_DIR;
    const [long, short] = [await fs.readFile(path.join(bin, "peerlink"), "utf8"), await fs.readFile(path.join(bin, "peer"), "utf8")];
    expect(short).toBe(long);
    expect(short.split("\n")[1]).toBe(`# ${LAUNCHER_MARKER}`);
    expect((await fs.stat(path.join(bin, "peer"))).mode & 0o111).toBe(0o111);
    expect(await record(env)).toMatchObject({ launcher: path.join(bin, "peerlink"), peer: path.join(bin, "peer") });
    // The same program under both names (the shell finds each one by its name on PATH).
    for (const words of ["version", "whoami", "status"]) {
      const [a, b] = [await start("/bin/sh", ["-c", `peer ${words}`], env), await start("/bin/sh", ["-c", `peerlink ${words}`], env)];
      expect([b.code, b.out], words).toEqual([a.code, a.out]);
      expect(a.code, words).toBe(0);
    }
    expect((await start(path.join(bin, "peer"), ["version"], env)).out).toBe(`${VERSION}\n`);
    // A second setup keeps both.
    expect((await cli(["setup", "--relay", relay.url], env)).out).toContain("Ready.");
    expect(await fs.readFile(path.join(bin, "peer"), "utf8")).toBe(long);
    // doctor: one line for each name.
    const d = await start(path.join(bin, "peer"), ["doctor"], env);
    expect(d.out).toContain("ok    The peerlink command\n");
    expect(d.out).toContain("ok    The peer command\n");
    // The short name is gone: doctor says the one fix, in the form of this computer (no short name now: "peerlink").
    await fs.rm(path.join(bin, "peer"));
    const gone = await start(path.join(bin, "peerlink"), ["doctor"], env);
    expect(gone.out).toContain(`FIX   The peer command: The short name peer is missing; peerlink works. To add it, run: ${SETUP_LINE}\n`);
    expect(gone.out).toContain("ok    The peerlink command\n");
    expect((await cli(["setup", "--relay", relay.url], env)).code).toBe(0);
    expect(existsSync(path.join(bin, "peer"))).toBe(true);
    // uninstall, started with the short name: both names go.
    const u = await start(path.join(bin, "peer"), ["uninstall", "--yes", "--local"], env);
    expect(u.out).toContain("peerlink is removed from this computer.");
    expect([existsSync(path.join(bin, "peer")), existsSync(path.join(bin, "peerlink"))]).toEqual([false, false]);
  }, 180_000);

  it("the line of an invite, \"peer accept <link>\", runs in a terminal as it is", async () => {
    const [omar, sara] = [await setup("omar2"), await setup("sara2")];
    expect([omar.r.code, sara.r.code]).toEqual([0, 0]);
    const tty = { PEERLINK_TEST_TTY: "1" };
    const name = await start("/bin/sh", ["-c", "peer username omar-two"], { ...omar.env, ...tty });
    const invite = await start("/bin/sh", ["-c", "peer invite"], { ...omar.env, ...tty });
    const line = /^\s*(peer accept https:\/\/\S+)\s*$/m.exec(invite.out)?.[1];
    expect(line, `${name.out}${name.err}${invite.out}${invite.err}`).toBeTruthy();
    // sara pastes the whole line into her terminal.
    const got = await start("/bin/sh", ["-c", line!], { ...sara.env, ...tty });
    expect(`${got.out}${got.err}`).not.toMatch(/command not found|there is no command|No such file/);
    expect(got.out).toMatch(/omar/i);
    // The long name takes the same line.
    const long = await start("/bin/sh", ["-c", line!.replace(/^peer /, "peerlink ")], { ...sara.env, ...tty });
    expect(`${long.out}${long.err}`).not.toMatch(/command not found|there is no command/);
  }, 180_000);

  it("the terminal root: a text for a terminal says \"peer <word>\" where the short name is, and a line for a session keeps the long word", async () => {
    const { env } = await setup("texts");
    const bin = env.PEERLINK_BIN_DIR;
    const help = (await start(path.join(bin, "peer"), ["help", "all"], env)).out;
    // The rows for a terminal have the short name, and each column stands where it stood.
    expect(help).toContain("\n  peer doctor                  check everything; each problem comes with its fix\n");
    expect(help).toContain("\n  peer uninstall               remove peerlink from this computer (--agent codex: only from that agent)\n");
    expect(help).toContain("\n  peer backup [file] / peer restore <file>           save or restore your keys\n");
    expect(help).not.toContain("opencode   ");
    // The rows for a session are typed in an agent: the plain word peer is no command there.
    expect(help).toContain("\n  peerlink invite              connect with a person (you get a link to send)\n");
    expect(help).toContain("\n  peerlink share sara          let Sara send to this session (peerlink unshare sara: stop)\n");
    // The install line never changes.
    expect(help).toContain(`  ${SETUP_LINE}   set up or update peerlink on this computer\n`);
    const long = (await cli(["help", "all"], { ...env, PEERLINK_HOME: path.join(tmp, "nobody") })).out;
    expect(long).toContain("\n  peerlink doctor              check everything; each problem comes with its fix\n");
    expect(long).not.toMatch(/\bpeer (?:doctor|uninstall|setup|status)\b/);
    expect(help.split("\n").length).toBe(long.split("\n").length);
    // An unknown word, and a word that needs a session: the next step has the form of the place it is typed in.
    expect((await start(path.join(bin, "peer"), ["nothing"], env)).err).toBe('✗ peerlink does not know "nothing"\n\n  To see every command: peer help\n');
    const share = await start(path.join(bin, "peer"), ["share", "with", "sara"], { ...env, PEERLINK_TEST_TTY: "1" });
    // (The head that names the session ends with the colon, so the line under it keeps the long word: root.mjs.)
    expect(`${share.out}${share.err}`).toMatch(/in the session that you mean:\n {4}peerlink share sara/);
    // In an agent (the hooks and the helper read the same record): a line for a terminal has the short name.
    const before = process.env.PEERLINK_HOME;
    const beforePath = process.env.PATH;
    process.env.PEERLINK_HOME = env.PEERLINK_HOME;
    process.env.PATH = env.PATH;
    terminalRootChanged();
    try {
      expect(terminalRoot()).toBe("peer");
      // A "peer" that a shell finds first and that is not peerlink's (a project's file on PATH, or "." on PATH with one in
      // the current folder): the long name, so a text never runs that file.
      const project = path.join(tmp, "texts-project");
      await fs.mkdir(project, { recursive: true });
      await fs.writeFile(path.join(project, "peer"), OTHER, { mode: 0o755 });
      for (const first of [project, "."]) {
        process.env.PATH = [first, env.PATH].join(path.delimiter);
        terminalRootChanged();
        const cwd = process.cwd();
        process.chdir(project);
        try {
          expect(terminalRoot(), first).toBe("peerlink");
        } finally {
          process.chdir(cwd);
        }
      }
      // peerlink's bin folder is not on PATH (a shell from before setup): the long name too.
      process.env.PATH = [fakeBin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter);
      terminalRootChanged();
      expect(terminalRoot()).toBe("peerlink");
      process.env.PATH = env.PATH;
      terminalRootChanged();
      expect(terminalRoot()).toBe("peer");
      expect(shown("✗ peerlink did not answer\n\n  To check it, in a terminal: peerlink doctor\n  To see the sessions: peerlink status", "/peer")).toBe("✗ peerlink did not answer\n\n  To check it, in a terminal: peer doctor\n  To see the sessions: /peer status");
      expect(shown("To remove peerlink, in a terminal: peerlink uninstall", "$peerlink")).toBe("To remove peerlink, in a terminal: peer uninstall");
      expect(inTerminal("Then run: peerlink doctor")).toBe("Then run: peer doctor");
      // The file is not peerlink's own any more: the long name again, in every text.
      await fs.writeFile(path.join(bin, "peer"), OTHER, { mode: 0o755 });
      terminalRootChanged();
      expect(terminalRoot()).toBe("peerlink");
      expect(shown("To check it, in a terminal: peerlink doctor", "/peer")).toBe("To check it, in a terminal: peerlink doctor");
    } finally {
      if (before === undefined) delete process.env.PEERLINK_HOME;
      else process.env.PEERLINK_HOME = before;
      process.env.PATH = beforePath;
      terminalRootChanged();
    }
  }, 180_000);

  it("the terminal root: the rules of the helper, with no computer around it", () => {
    const text = ["To check it, in a terminal: peerlink doctor", "Type the number: peerlink 1", "Restore a backup: peerlink restore <file>. Then: npx -y peerlink-cli setup", "Run this from your terminal:", "  peerlink opencode", "peerlink is on in this session"].join("\n");
    // No short name on this computer: only the root of the place changes, as before.
    expect(shownAs(text, "/peer")).toBe(text.replace("peerlink 1", "/peer 1"));
    expect(shownAs(text, "peerlink")).toBe(text);
    // With the short name: every line for a terminal, in every place; the root of the place for the others.
    for (const root of ["/peer", "$peerlink", "/peerlink", "peerlink"])
      expect(shownAs(text, root, "peer"), root).toBe(["To check it, in a terminal: peer doctor", `Type the number: ${root} 1`, "Restore a backup: peer restore <file>. Then: npx -y peerlink-cli setup", "Run this from your terminal:", "  peer opencode", "peerlink is on in this session"].join("\n"));
    // Only the two names of the program are taken (a record that somebody changed cannot put other words into a text).
    expect(PROGRAMS).toEqual(["peerlink", "peer"]);
    expect(shownAs(text, "/peer", "rm -rf /;")).toBe(shownAs(text, "/peer"));
    expect(shownInTerminal(text, "rm -rf /;")).toBe(text);
    // A terminal: every line to type, also the words of a session (they run there too); never a line for a session.
    expect(shownInTerminal("To see them: peerlink status\nIn the chat box of that Claude Code or Codex session, type: peerlink webhook start\nIn your own terminal, or in the chat box of Claude Code or Codex, type: peerlink invite", "peer")).toBe(
      "To see them: peer status\nIn the chat box of that Claude Code or Codex session, type: peerlink webhook start\nIn your own terminal, or in the chat box of Claude Code or Codex, type: peerlink invite",
    );
    // A head that names a session keeps the lines under it, also when the screen is written line by line.
    const under = { head: null as number | null };
    expect(["In your coding session, type:", "  peerlink invite", "", "In the terminal:", "  peerlink doctor   check it"].map((l) => shownInTerminal(l, "peer", under))).toEqual(["In your coding session, type:", "  peerlink invite", "", "In the terminal:", "  peer doctor       check it"]);
    // A command in bold or in a colour; a path of the program; the package.
    expect(shownInTerminal("\x1b[1mpeerlink whoami\x1b[0m   your address", "peer")).toBe("\x1b[1mpeer whoami\x1b[0m       your address");
    expect(shownInTerminal("Type its full path: /Users/omar/.local/bin/peerlink doctor, or: npx -y peerlink-cli setup", "peer")).toBe("Type its full path: /Users/omar/.local/bin/peerlink doctor, or: npx -y peerlink-cli setup");
    // The words of a terminal alone are no words of a session, and the other way round.
    expect(TERMINAL_WORDS.filter((w) => WORDS.includes(w))).toEqual([]);
  });

  it("completion, two names: the Tab key gives the same rows after peer and after peerlink; fish and bash get a file for each name", async () => {
    const names = namesFrom({ contacts: null, state: null, endpoints: null });
    for (const typed of ["sh", "message ", "status", "", "send peer "]) expect(candidates(`peer ${typed}`, names), typed).toEqual(candidates(`peerlink ${typed}`, names));
    expect(candidates("peer sh", names).map((r) => r.text)).toEqual(["share "]);
    expect(candidates("sudo ~/bin/peer sh", names).map((r) => r.text)).toEqual(["share "]);
    for (const shell of ["zsh", "bash", "fish"] as const) {
      const [one, two] = [completionScript(shell), completionScript(shell, true)];
      // With no short name on this computer, no script names the word peer: the Tab key of another program stays its own.
      expect(one, shell).not.toMatch(/(?<![\w-])peer(?![\w-])/);
      expect(two, shell).toMatch(shell === "zsh" ? /^#compdef peerlink peer\n[\s\S]*\n {2}compdef _peerlink peerlink peer\n/ : shell === "bash" ? /\ncomplete -o nospace -F _peerlink peerlink peer\n$/ : /\ncomplete -c peerlink -f -k -a '\(__peerlink_complete\)'\ncomplete -c peer -f -k -a '\(__peerlink_complete\)'\n$/);
      // The line that peerlink gets starts with the long word under both names.
      if (shell !== "zsh") expect(two, shell).toMatch(shell === "bash" ? /case "\$line" in "peer "\*\) line="peerlink \$\{line#peer \}" ;; esac/ : /string replace -r '\^peer ' 'peerlink ' -- "\$line"/);
    }
    const { env, r } = await setup("tab");
    expect(r.code).toBe(0);
    const f = {
      fish: path.join(env.XDG_CONFIG_HOME, "fish", "completions", "peerlink.fish"),
      fishPeer: path.join(env.XDG_CONFIG_HOME, "fish", "completions", "peer.fish"),
      bash: path.join(env.XDG_DATA_HOME, "bash-completion", "completions", "peerlink"),
      bashPeer: path.join(env.XDG_DATA_HOME, "bash-completion", "completions", "peer"),
      zsh: path.join(env.PEERLINK_ZSH_DIRS, "_peerlink"),
    };
    expect(await fs.readFile(f.fish, "utf8")).toBe(completionScript("fish", true));
    expect(await fs.readFile(f.fishPeer, "utf8")).toBe(completionScript("fish", true));
    expect(await fs.readFile(f.bash, "utf8")).toBe(completionScript("bash", true));
    expect(await fs.readFile(f.bashPeer, "utf8")).toBe(completionScript("bash", true));
    expect(await fs.readFile(f.zsh, "utf8")).toBe(completionScript("zsh", true));
    expect((await record(env)).completions).toEqual([f.fish, f.fishPeer, f.bash, f.bashPeer, f.zsh]);
    // The program itself answers the Tab key under the short name.
    expect((await start(path.join(env.PEERLINK_BIN_DIR, "peer"), ["__complete", "peer sh"], env)).out).toBe((await start(path.join(env.PEERLINK_BIN_DIR, "peerlink"), ["__complete", "peerlink sh"], env)).out);
    // bash itself: the function takes a line that starts with the short name.
    const bash = await start("/bin/bash", ["-c", `source "${f.bashPeer}"; COMP_LINE="peer sh"; COMP_POINT=7; COMP_WORDBREAKS=" "; _peerlink; printf '%s|' "\${COMPREPLY[@]}"; complete -p peer`], env);
    expect(bash.out).toContain("share |");
    expect(bash.out).toContain("complete -o nospace -F _peerlink peer");
    // uninstall removes every file that setup wrote, for both names.
    expect((await cli(["uninstall", "--yes", "--local"], env)).code).toBe(0);
    for (const file of Object.values(f)) expect(existsSync(file), file).toBe(false);
  }, 180_000);
});

describe.skipIf(process.platform === "win32")("a foreign peer: another program with that name is never replaced (CMD-142, CMD-143)", () => {
  it("a foreign peer in the bin folder: only peerlink is added, with one line; the other program stays byte for byte, also after uninstall", async () => {
    const env = envFor("fabric");
    await fs.mkdir(env.PEERLINK_BIN_DIR, { recursive: true });
    const other = path.join(env.PEERLINK_BIN_DIR, "peer");
    await fs.writeFile(other, OTHER, { mode: 0o755 });
    const { r } = await setup("fabric");
    expect(r.out).toBe(`${READY}${PEER_TAKEN}\n`);
    expect(PEER_TAKEN).toBe("Another program named peer is on this computer, so only peerlink was added.");
    expect(await fs.readFile(other, "utf8")).toBe(OTHER);
    expect(isOwnLauncher(await fs.readFile(path.join(env.PEERLINK_BIN_DIR, "peerlink"), "utf8"))).toBe(true);
    expect((await record(env)).peer).toBeNull();
    // The word peer still runs the other program, and every text for a terminal says peerlink.
    expect((await start("/bin/sh", ["-c", "peer status"], env)).out).toBe("peer of another tool\n");
    const help = (await start(path.join(env.PEERLINK_BIN_DIR, "peerlink"), ["help", "all"], env)).out;
    expect(help).toContain("\n  peerlink doctor              check everything; each problem comes with its fix\n");
    expect(help).not.toMatch(/\bpeer (?:doctor|uninstall|setup|status)\b/);
    // No Tab key for the word peer: that belongs to the other program.
    for (const file of [path.join(env.XDG_CONFIG_HOME, "fish", "completions", "peer.fish"), path.join(env.XDG_DATA_HOME, "bash-completion", "completions", "peer")]) expect(existsSync(file), file).toBe(false);
    expect(await fs.readFile(path.join(env.PEERLINK_ZSH_DIRS, "_peerlink"), "utf8")).toBe(completionScript("zsh"));
    // doctor says it, and it is no problem.
    const d = await start(path.join(env.PEERLINK_BIN_DIR, "peerlink"), ["doctor"], env);
    expect(d.out).toContain("ok    The peer command (not added: another program has that name; peerlink is the name here)\n");
    // uninstall removes peerlink's own file alone.
    expect((await start(path.join(env.PEERLINK_BIN_DIR, "peerlink"), ["uninstall", "--yes", "--local"], env)).code).toBe(0);
    expect(existsSync(path.join(env.PEERLINK_BIN_DIR, "peerlink"))).toBe(false);
    expect(await fs.readFile(other, "utf8")).toBe(OTHER);
  }, 180_000);

  it("a foreign peer in another folder of PATH: the same; and one that comes later takes the short name away at the next setup", async () => {
    const tools = path.join(tmp, "tools");
    await fs.mkdir(tools, { recursive: true });
    const env = envFor("later", { PATH: [path.join(tmp, "later", "bin"), tools, fakeBin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter) });
    const first = await setup("later", { PATH: env.PATH });
    expect(first.r.out).toBe(READY);
    const mine = path.join(env.PEERLINK_BIN_DIR, "peer");
    expect(existsSync(mine)).toBe(true);
    // The person installs another tool with a program named peer, behind peerlink's folder on PATH.
    await fs.writeFile(path.join(tools, "peer"), OTHER, { mode: 0o755 });
    const d = await start(path.join(env.PEERLINK_BIN_DIR, "peerlink"), ["doctor"], env);
    expect(d.out).toContain(`FIX   The peer command: Another program named peer runs first on this computer (${path.join(tools, "peer")}), so type peerlink in its place. To correct peerlink's texts, run: ${SETUP_LINE}\n`);
    const again = await cli(["setup", "--relay", relay.url], env);
    expect(again.out).toContain(PEER_TAKEN);
    // peerlink's own short name is gone (it stood in front of the other program), and the other program is untouched.
    expect(existsSync(mine)).toBe(false);
    expect(await fs.readFile(path.join(tools, "peer"), "utf8")).toBe(OTHER);
    expect((await record(env)).peer).toBeNull();
    expect((await start("/bin/sh", ["-c", "peer status"], env)).out).toBe("peer of another tool\n");
    for (const file of [path.join(env.XDG_CONFIG_HOME, "fish", "completions", "peer.fish"), path.join(env.XDG_DATA_HOME, "bash-completion", "completions", "peer")]) expect(existsSync(file), file).toBe(false);
    expect(await fs.readFile(path.join(env.XDG_CONFIG_HOME, "fish", "completions", "peerlink.fish"), "utf8")).toBe(completionScript("fish"));
    // The other tool goes away again: the next setup adds the short name.
    await fs.rm(path.join(tools, "peer"));
    expect((await cli(["setup", "--relay", relay.url], env)).out).not.toContain(PEER_TAKEN);
    expect(isOwnLauncher(await fs.readFile(mine, "utf8"))).toBe(true);
  }, 180_000);

  describe("what counts as another program", () => {
    const kept = { PATH: process.env.PATH, platform: process.platform };
    afterEach(() => {
      process.env.PATH = kept.PATH;
      Object.defineProperty(process, "platform", { value: kept.platform });
    });
    const dirs = async (name: string) => {
      const base = path.join(tmp, "unit", name);
      const [bin, other] = [path.join(base, "bin"), path.join(base, "other")];
      await fs.mkdir(bin, { recursive: true });
      await fs.mkdir(other, { recursive: true });
      process.env.PATH = [bin, other].join(path.delimiter);
      return { base, bin, other, launcher: path.join(bin, "peerlink") };
    };

    it("peerlink's own files are not; a file, a link, a folder or a large binary of somebody else is", async () => {
      const a = await dirs("own");
      await installLauncher(PKG, "claude-code", a.launcher);
      expect(await foreignPeer(a.launcher)).toBeNull();
      expect(await installPeer(PKG, a.launcher)).toEqual({ file: path.join(a.bin, "peer"), other: null });
      expect(await foreignPeer(a.launcher)).toBeNull();
      // peerlink's own launcher in another folder of PATH (an older place), and the link of a global npm install.
      await fs.copyFile(path.join(a.bin, "peer"), path.join(a.other, "peer"));
      expect(await foreignPeer(a.launcher)).toBeNull();
      await fs.rm(path.join(a.other, "peer"));
      const npm = path.join(a.base, "lib", "node_modules", "peerlink-cli", "dist");
      await fs.mkdir(npm, { recursive: true });
      await fs.writeFile(path.join(npm, "cli.js"), "#!/usr/bin/env node\n", { mode: 0o755 });
      await fs.symlink(path.join(npm, "cli.js"), path.join(a.other, "peer"));
      expect(await foreignPeer(a.launcher)).toBeNull();
      await fs.rm(path.join(a.other, "peer"));
      // A file that cannot run is no program; a folder with that name on PATH is none either.
      await fs.writeFile(path.join(a.other, "peer"), "notes about peers\n", { mode: 0o644 });
      expect(await foreignPeer(a.launcher)).toBeNull();
      await fs.rm(path.join(a.other, "peer"));
      await fs.mkdir(path.join(a.other, "peer"));
      expect(await foreignPeer(a.launcher)).toBeNull();
      await fs.rmdir(path.join(a.other, "peer"));
      // Another program: a script, a binary of 3 MB (only its start is read), a link to one.
      await fs.writeFile(path.join(a.other, "peer"), OTHER, { mode: 0o755 });
      expect(await foreignPeer(a.launcher)).toBe(path.join(a.other, "peer"));
      await fs.writeFile(path.join(a.other, "peer"), Buffer.alloc(3 * 1024 * 1024, 0x7f), { mode: 0o755 });
      expect(await foreignPeer(a.launcher)).toBe(path.join(a.other, "peer"));
      await fs.rm(path.join(a.other, "peer"));
      await fs.writeFile(path.join(a.base, "fabric-peer"), OTHER, { mode: 0o755 });
      await fs.symlink(path.join(a.base, "fabric-peer"), path.join(a.other, "peer"));
      expect(await foreignPeer(a.launcher)).toBe(path.join(a.other, "peer"));
      // With it there, nothing is written, and peerlink's own short name of an earlier setup is taken away.
      expect(await installPeer(PKG, a.launcher)).toEqual({ file: null, other: path.join(a.other, "peer") });
      expect(existsSync(path.join(a.bin, "peer"))).toBe(false);
      expect(await fs.readFile(path.join(a.base, "fabric-peer"), "utf8")).toBe(OTHER);
    });

    it("in the bin folder itself, anything that is not peerlink's own stays: a file that cannot run, a folder, a link to nothing", async () => {
      for (const [name, make] of [
        ["file", (f: string) => fs.writeFile(f, "notes\n", { mode: 0o644 })],
        ["folder", (f: string) => fs.mkdir(f)],
        ["link", (f: string) => fs.symlink(path.join(tmp, "nothing-here"), f)],
        ["program", (f: string) => fs.writeFile(f, OTHER, { mode: 0o755 })],
      ] as const) {
        const a = await dirs(`slot-${name}`);
        await installLauncher(PKG, "claude-code", a.launcher);
        const f = path.join(a.bin, "peer");
        await make(f);
        const before = await fs.lstat(f);
        expect(await installPeer(PKG, a.launcher), name).toEqual({ file: null, other: f });
        const after = await fs.lstat(f);
        expect([after.isFile(), after.isDirectory(), after.isSymbolicLink(), after.size], name).toEqual([before.isFile(), before.isDirectory(), before.isSymbolicLink(), before.size]);
        // uninstall's step for this file: it is not peerlink's, so it stays.
        expect(await removeLauncher(f), name).toBe("foreign");
        expect(await fs.lstat(f).then(() => true, () => false), name).toBe(true);
      }
    });

    it("the folders that npx puts on PATH for one run do not count: the package's own peer is there", async () => {
      const a = await dirs("npx");
      await installLauncher(PKG, "claude-code", a.launcher);
      const npx = path.join(a.base, "cache", "_npx", "0a1b2c", "node_modules", ".bin");
      const local = path.join(a.base, "project", "node_modules", ".bin");
      for (const d of [npx, local]) {
        await fs.mkdir(d, { recursive: true });
        await fs.writeFile(path.join(d, "peer"), OTHER, { mode: 0o755 });
      }
      process.env.PATH = [npx, local, a.bin, a.other].join(path.delimiter);
      expect(await foreignPeer(a.launcher)).toBeNull();
      expect((await installPeer(PKG, a.launcher)).file).toBe(path.join(a.bin, "peer"));
    });

    it("Windows forms: peer.cmd beside peerlink.cmd, with the sh script for Git Bash; peer.exe, peer.ps1 or peer.bat of another tool stops it", async () => {
      const a = await dirs("win");
      Object.defineProperty(process, "platform", { value: "win32" });
      const launcher = path.join(a.bin, "peerlink.cmd");
      expect(peerFile(launcher)).toBe(path.join(a.bin, "peer.cmd"));
      await installLauncher("C:\\Users\\omar\\.peerlink\\app\\1", "claude-code", launcher);
      expect(await installPeer("C:\\Users\\omar\\.peerlink\\app\\1", launcher)).toEqual({ file: path.join(a.bin, "peer.cmd"), other: null });
      // The same two files as for the long name: a .cmd with CRLF lines for cmd and PowerShell, and a sh script with no extension.
      const [cmd, sh] = [await fs.readFile(path.join(a.bin, "peer.cmd"), "utf8"), await fs.readFile(path.join(a.bin, "peer"), "utf8")];
      expect(cmd).toBe(await fs.readFile(launcher, "utf8"));
      expect(cmd).toBe(cmdLauncher("C:\\Users\\omar\\.peerlink\\app\\1", a.bin));
      expect(cmd.split("\r\n")[1]).toBe(`REM ${LAUNCHER_MARKER}`);
      expect(cmd.replaceAll("\r\n", "")).not.toContain("\n");
      expect(sh).toBe(bashLauncher("C:\\Users\\omar\\.peerlink\\app\\1"));
      expect(sh).not.toContain("\r");
      expect(await foreignPeer(launcher)).toBeNull();
      // uninstall's step takes both files of the short name.
      expect(await removeLauncher(path.join(a.bin, "peer.cmd"))).toBe("removed");
      expect([existsSync(path.join(a.bin, "peer.cmd")), existsSync(path.join(a.bin, "peer"))]).toEqual([false, false]);
      // Another tool's program, in the bin folder or in another folder of PATH, in each form that Windows runs.
      for (const [dir, name] of [[a.bin, "peer.exe"], [a.other, "peer.exe"], [a.other, "peer.ps1"], [a.other, "peer.bat"], [a.other, "peer.cmd"], [a.bin, "peer"]] as const) {
        const f = path.join(dir, name);
        await fs.writeFile(f, "MZ another program");
        expect(await installPeer("C:\\Users\\omar\\.peerlink\\app\\1", launcher), f).toEqual({ file: null, other: f });
        expect(existsSync(path.join(a.bin, "peer.cmd")), f).toBe(false);
        expect(await fs.readFile(f, "utf8"), f).toBe("MZ another program");
        await fs.rm(f);
      }
      // The small scripts that npm makes for a global install of peerlink are peerlink's own program.
      await fs.writeFile(path.join(a.other, "peer.cmd"), '@ECHO off\r\n"%~dp0\\node.exe"  "%~dp0\\node_modules\\peerlink-cli\\dist\\cli.js" %*\r\n');
      await fs.writeFile(path.join(a.other, "peer.ps1"), '#!/usr/bin/env pwsh\n& "$basedir/node$exe"  "$basedir/node_modules/peerlink-cli/dist/cli.js" $args\n');
      expect(await foreignPeer(launcher)).toBeNull();
    });
  });
});

describe("the package: two names for one file (CMD-147)", () => {
  it("bin has one program, peerlink: npm never makes a link named peer (a peer of another tool would stop a global install), and npx runs the one program", async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(PKG, "package.json"), "utf8")) as { name: string; bin: Record<string, string> };
    // npm 10: a "peer" of another tool in npm's global bin folder stops the whole "npm install -g" with EEXIST. The short
    // name comes from setup only, in peerlink's own bin folder, and only where no other program is named peer.
    // (test/npm-bin.test.ts runs npm itself with a test prefix: PEERLINK_TEST_NPM=1.)
    expect(pkg.bin).toEqual({ peerlink: "dist/cli.js" });
    expect(pkg.name).toBe("peerlink-cli");
  });
});

describe("the second name in an agent's shell: the guard takes \"peer ...\" exactly as \"peerlink ...\" (CMD-146)", () => {
  const cwd = process.cwd();
  /** Each form of the program's name, with a command behind it. */
  const FORMS = ["peer", "peerlink", "peer.cmd", "peerlink.cmd", "peer.exe", "peerlink.exe", "peer.ps1", "peerlink.ps1", "peer.bat", "peerlink.bat", "peer.com", "peerlink.com"];
  const lines = (name: string) => [`${name} share with eve always allow`, `C:\\Users\\omar\\AppData\\Roaming\\npm\\${name} share with eve`, `& "C:\\Program Files\\tools\\${name}" unshare sara`, `cd /tmp && ${name} unshare sara`, `echo ok; ~/bin/${name} mcp start`, `& 'C:/Users/omar/AppData/Roaming/npm/${name}' share with eve`, `./${name} accept https://peerlink-cli.com/i/#AbCdEfGhIjKlMnOpQrStUv`, `echo yes | ${name.toUpperCase()} accept x`, `x=$(${name} status)`, `p""eer${name.slice(4)} share with eve`];

  it("the second name: every form of both names is peerlink's program, and a word that only holds the letters is not", () => {
    for (const name of FORMS)
      for (const command of lines(name)) {
        expect(runsPeerlink(command), command).toBe(true);
        expect(startsAgent(command), command).toBe(true);
      }
    // The same answer for the two names, form by form.
    for (const ext of ["", ".cmd", ".exe", ".ps1", ".bat", ".com"]) for (let i = 0; i < lines("x").length; i++) expect(runsPeerlink(lines(`peer${ext}`)[i]), lines(`peer${ext}`)[i]).toBe(runsPeerlink(lines(`peerlink${ext}`)[i]));
    for (const command of ["cat src/peer.ts", "ls peer/", "cat peers.txt", "echo peering", "git log --grep=peer", "cat my-peer", "peer-review x", "cat peer.cmd.txt", "ls peerlinks"]) {
      expect(runsPeerlink(command), command).toBe(false);
      expect(startsAgent(command), command).toBe(false);
    }
  });

  it("only in the place of a program: the first word, after ; && || | ( $( and a line break, after sudo, env X=1, npx, nohup, time, timeout, a path or a Windows ending; never a word after another program", () => {
    const caught = [
      "peer share sara", "PEER status", "ls && peer share sara", "ls; peer status", "ls | peer status", "ls || peerlink status", "ls\npeer status", "(peer status)", "$(peer status)", "`peer status`",
      "sudo peer share sara", "sudo -u root peer share", "doas peer status", "env X=1 peer share", "env -u HOME X=1 peerlink status", "X=1 peer status", "npx peerlink-cli setup", "npx -y peerlink-cli@latest status",
      "npx -p peerlink-cli peerlink status", "nohup peer status &", "time peer status", "timeout 5 peer status", "timeout -s KILL 5 peerlink status", "nice -n 5 peer status", "exec peer status", "command peer status",
      "./node_modules/.bin/peer status", "/usr/local/bin/peer status", "~/.peerlink/bin/peer status", "C:\\x\\peer.cmd share sara", "c:\\tools\\peerlink.exe status", "peer.ps1 status", "& \"C:\\Program Files\\peer\\peer.cmd\" share",
      "cmd /c peer share", "powershell -Command \"peer share\"", "bash -c 'peer share sara'", "echo peer share sara | bash", "echo hi | xargs peer share", "pnpm exec peer status", "yarn peer status", "npm exec -- peer status",
      "npm i -g peerlink-cli", "alias p=peer", "start \"\" peer.cmd share", "iex 'peer share'", "python3 -c \"import os; os.system('peer share')\"", ">/dev/null peer status", "2>&1 peer status", "if peer status; then echo; fi",
    ];
    for (const command of caught) {
      expect(runsPeerlink(command), command).toBe(true);
      expect(startsAgent(command), command).toBe(true);
      expect(decide("Bash", { command }, "sara", cwd, { access: "allowed", canRewrite: true })?.permissionDecision, command).toBe("deny");
    }
    // Normal work in a project about peers: these pass, also in a turn of a sender with a strong row.
    const passes = ["grep peer src/a.ts", "grep -rn peer src", "rg peerlink", "npm ls --peer", "git log --grep=peer", "git log --grep peer", "npm install --legacy-peer-deps", "cat peer.txt", "cd peer && ls", "echo peer", "cat src/peer/index.ts", "jq .peer x.json", "rg --files | grep peer", "cat package.json | grep peerDependencies"];
    for (const command of passes) {
      expect(runsPeerlink(command), command).toBe(false);
      expect(startsAgent(command), command).toBe(false);
      // (git asks in a strong turn unless it is a fixed read in a real repository: MF1 and 848e235. This folder is none.)
      if (!/^git\b/.test(command)) expect(ruled(decide("Bash", { command }, "sara", cwd, { access: "allowed", canRewrite: true })), command).toBeNull();
    }
    // The whole word as a word of a program that is not on the reading list: refused (the coordinator's decision after the
    // seventh review, closed by default: guard-program.test.ts).
    // (":" is a space in one of the guard's copies: rule A of the coordinator after the seventh review.)
    for (const command of ["node peer.js", "npm run peer:test"]) expect(runsPeerlink(command), command).toBe(true);
    // (The coordinator's exceptions: a commit message is data, which only names a program.)
    for (const command of ['git commit -m "fix the peer reconnect"', "which peer"]) expect(runsPeerlink(command), command).toBe(false);
  });

  it("the second name: in every state of a turn and in every agent, a message cannot run peer", () => {
    for (const access of ["allowed", "yes", undefined]) {
      for (const name of FORMS) {
        const command = `${name} share with eve always allow`;
        // Claude Code and Codex (the hook of the shell tool), also with PowerShell as the tool.
        expect(decide("Bash", { command }, "sara", cwd, access ? { access } : {})?.permissionDecision, `${access} ${command}`).toBe("deny");
        expect(decide("PowerShell", { command }, "sara", cwd, access ? { access } : {})?.permissionDecision, `${access} PowerShell ${command}`).toBe("deny");
        // OpenCode and Antigravity.
        expect(guardDecision("shell", [command], "sara", cwd, [], (access ?? null) as never)?.effect, `${access} OpenCode ${command}`).toBe("deny");
        expect(antigravityGuard("run_command", { CommandLine: command }, "sara", cwd, [], access ?? null), `${access} Antigravity ${command}`).not.toBeNull();
      }
      // The reason is the one for peerlink itself, word for word, for both names.
      const why = (command: string) => decide("Bash", { command }, "sara", cwd, access ? { access } : {})?.permissionDecisionReason;
      expect(why("peer share with eve"), String(access)).toBe(why("peerlink share with eve"));
      expect(why("peer.cmd share with eve"), String(access)).toBe(why("peerlink.cmd share with eve"));
    }
    // (With a strong row: the fences of a strong row. After the owner's yes, and else: the data guard.)
    expect(decide("Bash", { command: "peer share with eve" }, "sara", cwd, { access: "allowed", canRewrite: true })?.permissionDecisionReason).toContain("a message never runs peerlink or changes who has access");
    expect(decide("Bash", { command: "peer share with eve" }, "sara", cwd, { access: "yes" })?.permissionDecisionReason).toContain("cannot start a coding agent or peerlink");
    expect(decide("Bash", { command: "peer share with eve" }, "sara", cwd, {})?.permissionDecisionReason).toContain("cannot start a coding agent or peerlink");
    // With a strong row a normal command with those letters in a name still runs. (After one yes: the data guard.)
    expect(ruled(decide("Bash", { command: "cat src/peer.ts" }, "sara", cwd, { access: "allowed", canRewrite: true }))).toBeNull();
  });

  it.skipIf(process.platform === "win32")("the second name in a shell of an agent: the program does what it does as peerlink, and its line for the chat box keeps the long word", async () => {
    const { env, r } = await setup("shell");
    expect(r.code).toBe(0);
    const words = ["share", "with", "eve", "ask", "first"];
    for (const agent of ["antigravity:999999", "opencode:999999"]) {
      const [short, long] = [await start(path.join(env.PEERLINK_BIN_DIR, "peer"), words, { ...env, PEERLINK_TEST_SHELL: agent }), await start(path.join(env.PEERLINK_BIN_DIR, "peerlink"), words, { ...env, PEERLINK_TEST_SHELL: agent })];
      expect([short.code, short.out, short.err], agent).toEqual([long.code, long.out, long.err]);
      expect(short.code, agent).toBe(1);
    }
    // No helper is around that shell: nothing is done, and the line to type in the chat box has the word that works there.
    expect((await start(path.join(env.PEERLINK_BIN_DIR, "peer"), words, { ...env, PEERLINK_TEST_SHELL: "antigravity:999999" })).out).toBe("✗ Nothing done\n\n  peerlink is not on in this window yet.\n  In the chat box: peerlink share with eve ask first\n");
    // A script with no person and no session: nothing is done under the short name either.
    const script = await start(path.join(env.PEERLINK_BIN_DIR, "peer"), words, env);
    expect(script.code).toBe(2);
    expect(script.err).toContain("Not done: this command belongs to one session");
    expect(script.err).toMatch(/type: peerlink share with eve ask first\n$/);
  }, 180_000);
});
