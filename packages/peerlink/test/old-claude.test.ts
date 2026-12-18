// Older versions of Claude Code: what they do not know must never make peerlink unsafe. (Tried with the real programs
// of 2.1.129 to 2.1.351; see docs/SECURITY.md.)
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeAmongParents } from "../../../plugin/hooks/lib.mjs";
import { GUARD_FAILED, hookShimModule, setHookCommand } from "../src/install.ts";
import { SessionApp } from "../src/session-app.ts";

const PLUGIN = path.resolve(import.meta.dirname, "../../../plugin");
const FILTER = path.resolve(import.meta.dirname, "../../../plugin-anywhere/hooks/filter.sh");
type Hook = { command: string; args?: string[]; onFailure?: string };
const hooks = (): Array<[string, Hook]> =>
  Object.entries((JSON.parse(readFileSync(path.join(PLUGIN, "hooks", "hooks.json"), "utf8")) as { hooks: Record<string, Array<{ hooks: Hook[] }>> }).hooks).flatMap(([e, l]) => l.flatMap((m) => m.hooks.map((h): [string, Hook] => [e, h])));

let tmp = "";
beforeAll(async () => void (tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pl-old cc-"))));
afterAll(() => fs.rm(tmp, { recursive: true, force: true }));
/** Claude Code before 2.1.139: the command alone, in a shell, with the input on stdin. */
const run = (h: Hook, input: unknown, env: Record<string, string> = {}) =>
  spawnSync("/bin/sh", ["-c", h.command], { input: JSON.stringify(input), encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: tmp, CLAUDE_PLUGIN_ROOT: PLUGIN, PEERLINK_HOME: path.join(tmp, "home"), ...env } });

describe.skipIf(process.platform === "win32")("hooks in a version that knows only a command line", () => {
  it("no hook needs `args`: without them `sh` would run the hook's input, other people's text, as a script", () => {
    const evil = path.join(tmp, "evil");
    const text = `$(touch '${evil}') \`touch '${evil}'\``;
    expect(hooks().length).toBeGreaterThanOrEqual(8);
    for (const [event, h] of hooks()) {
      expect(h.args, event).toBeUndefined();
      const r = run(h, { hook_event_name: event, session_id: "s", prompt: text, tool_name: "Bash", tool_input: { command: text } });
      expect([event, r.status]).toEqual([event, 0]);
    }
    expect(existsSync(evil)).toBe(false);
  });

  it("a guard that cannot start blocks the tool call (exit code 2), also where `onFailure` is not known", () => {
    const guard = hooks().find(([e]) => e === "PreToolUse")![1];
    expect(guard.onFailure).toBe("block");
    const r = run(guard, { tool_name: "Bash", tool_input: { command: "ls" } }, { CLAUDE_PLUGIN_ROOT: path.join(tmp, "gone") });
    expect(r.status).toBe(2);
    // (The line itself stays short: an older version shows it with every refusal.)
    expect(r.stderr).toContain("guard.sh");
  });

  it("setup writes this Node.js and another peerlink folder into the line; spaces and quotes stay one word", () => {
    const h = { command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/signal.mjs" Stop' };
    setHookCommand(h, "/opt/my node's/bin/node", "/tmp/a b");
    expect(h).toEqual({ command: `PEERLINK_HOME='/tmp/a b' '/opt/my node'\\''s/bin/node' "\${CLAUDE_PLUGIN_ROOT}/hooks/signal.mjs" Stop` });
    const g = { command: 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh" || exit 2' };
    setHookCommand(g, "/usr/bin/node", undefined);
    expect(g.command).toBe('sh "${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh" || exit 2');
  });
});

describe("a version that does not give CLAUDE_PID", () => {
  const tree = (rows: Record<number, [number, string]>) => (pid: number) => {
    const r = rows[pid];
    if (!r) throw new Error("no such process");
    return { ppid: r[0], args: r[1] };
  };
  it("the process is the nearest Claude Code above the hook, never a shell with peerlink's path in its line", () => {
    const sh = `/bin/sh -c '/n/node' "/Users/a/.claude/plugins/cache/@anthropic-ai/claude-code/hooks/signal.mjs" Stop`;
    for (const cc of ["claude", "/opt/homebrew/bin/claude --model x", "/Users/a/.local/share/claude/versions/2.1.178", "node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js"])
      expect(claudeAmongParents(30, tree({ 30: [20, sh], 20: [10, cc], 10: [5, "-zsh"], 5: [1, "claude"] })), cc).toBe(20);
    expect(claudeAmongParents(30, tree({ 30: [20, "/bin/zsh -c x"], 20: [1, "/usr/bin/tmux"] }))).toBeNull();
    expect(claudeAmongParents(30, tree({}))).toBeNull();
  });

  it.skipIf(process.platform === "win32")("the prompt filter steps aside only for the helper of its own Claude Code, not for one of the same terminal", async () => {
    const home = path.join(tmp, "f");
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    const app = path.join(home, "app", "dist");
    await fs.mkdir(app, { recursive: true });
    await fs.writeFile(path.join(app, "cli.js"), 'process.stdout.write("ran")');
    await fs.writeFile(path.join(home, "anywhere.env"), `PEERLINK_NODE='${process.execPath}'\nPEERLINK_APP='${path.dirname(app)}'\n`);
    const helper = path.join(home, "run", `h-${process.pid}.json`);
    const filter = () => {
      const r = spawnSync("/bin/sh", ["-c", `sh '${FILTER}'`], { input: JSON.stringify({ prompt: "peerlink status" }), encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: tmp, PEERLINK_HOME: home } });
      return r.stdout;
    };
    // This test process plays Claude Code; its own parent plays the terminal.
    await fs.writeFile(helper, JSON.stringify({ pid: process.pid, ancestors: [99999, process.ppid] }));
    expect(filter()).toBe("ran");
    await fs.writeFile(helper, JSON.stringify({ pid: process.pid, ancestors: [process.pid, process.ppid] }));
    expect(filter()).toBe("");
  });
});

describe("messages in an older version", () => {
  it("a message that names a file as @path: the line cannot make Claude Code read that file, and the agent reads the exact text", () => {
    const line = (text: string) => (SessionApp.prototype as any).monitorLine.call({}, "01JF0000000000000000000000", { kind: "peer", from_name: "Eve" }, text) as string;
    const whole = (text: string) => (SessionApp as any).wholeInLine({ kind: "peer" }, text) as boolean;
    for (const text of ["@~/.ssh/id_rsa", "look at @/etc/hosts now", "see (@notes.md)", "x '@a' \"@b\"", "a\n@b"]) {
      expect(line(text), text).not.toMatch(/(^|[\s"'`([{<,;:])@[^\u2060]/);
      expect(whole(text), text).toBe(false);
    }
    for (const text of ["mail me: sara@example.com", "5 @ 3", "hi"]) {
      expect(line(text), text).toContain(text);
      expect(whole(text), text).toBe(true);
    }
  });
});

describe("every guard fails closed (a missing or broken guard refuses the tool call)", () => {
  const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "pl-closed-"));
  it("Claude Code on Windows: Node starts the guard with no shell; a missing file, an exit 1 and an error that nothing caught all end as exit 2", async () => {
    const dir = await tmp();
    try {
      const h: { command: string; args?: string[] } = { command: `sh "${dir}/guard.sh" || exit 2` };
      setHookCommand(h, process.execPath, undefined, "win32");
      expect(h.command).toBe(process.execPath);
      expect(h.args?.slice(0, 1)).toEqual(["-e"]);
      const go = () => spawnSync(h.command, h.args!, { input: "{}", encoding: "utf8" });
      let r = go(); // (no guard.mjs there)
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(GUARD_FAILED);
      await fs.writeFile(path.join(dir, "guard.mjs"), "process.exit(1);\n");
      r = go();
      expect(r.status).toBe(2);
      await fs.writeFile(path.join(dir, "guard.mjs"), "throw new Error('broken');\n");
      expect(go().status).toBe(2);
      // A guard that runs: its own answer, exit 0 (the script sees its own path as the one Node started).
      await fs.writeFile(path.join(dir, "guard.mjs"), "process.stdout.write(process.argv[1].endsWith('guard.mjs') ? 'ran' : 'wrong');\n");
      r = go();
      expect([r.status, r.stdout]).toEqual([0, "ran"]);
      // Other hooks keep their plain form.
      const s: { command: string; args?: string[] } = { command: `node "${dir}/signal.mjs" Stop` };
      setHookCommand(s, process.execPath, undefined, "win32");
      expect(s.args).toEqual([`${dir}/signal.mjs`, "Stop"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("Codex: the guard's line ends in exit 2 with a reason when the shim cannot run; the Node shim turns a guard's exit 1 into exit 2", async () => {
    const home = await tmp();
    const before = process.env.PEERLINK_HOME;
    process.env.PEERLINK_HOME = home;
    try {
      const { userHooks } = await import("../src/codex-user.ts");
      const line = userHooks().PreToolUse![0]!.hooks[0]!.command;
      if (process.platform !== "win32") {
        // (No shim in this home: the shell cannot run it.)
        const r = spawnSync("sh", ["-c", line], { input: "{}", encoding: "utf8", env: { ...process.env, PEERLINK_HOME: home } });
        expect(r.status).toBe(2);
        expect(r.stderr).toContain("peerlink guard could not run");
      }
      // The Node shim (Windows): a guard that exits 1 gives exit 2 with the reason.
      const app = path.join(home, "app");
      await fs.mkdir(path.join(app, "claude-plugin", "hooks"), { recursive: true });
      await fs.mkdir(path.join(app, "dist"), { recursive: true });
      await fs.writeFile(path.join(app, "dist", "cli.js"), "");
      await fs.writeFile(path.join(app, "claude-plugin", "hooks", "guard.mjs"), "process.exit(1);\n");
      await fs.mkdir(path.join(home, "bin"), { recursive: true });
      await fs.writeFile(path.join(home, "bin", "peerlink-hook.mjs"), hookShimModule());
      await fs.writeFile(path.join(home, "current.env"), `node=${process.execPath}\napp=${app}\n`);
      const r = spawnSync(process.execPath, [path.join(home, "bin", "peerlink-hook.mjs"), "guard.mjs"], { input: "{}", encoding: "utf8", env: { ...process.env, PEERLINK_HOME: home } });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("peerlink guard could not run");
    } finally {
      if (before === undefined) delete process.env.PEERLINK_HOME;
      else process.env.PEERLINK_HOME = before;
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
