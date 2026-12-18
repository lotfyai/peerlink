// The guard findings of the independent security review (2026-12-17): each attack, and the normal work beside it.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

type Guard = typeof import("../../../plugin/hooks/guard.mjs");
let { decide, decidePatch, folderProblem, isSafeCommand, patchPaths } = {} as Guard;

let home = "";
let proj = "";
const at = (...p: string[]) => path.join(home, ...p);
const ask = (tool: string, input: Record<string, unknown>, cwd = proj) => decide(tool, input, "Eve", cwd, { allowed: [] });

beforeAll(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(path.resolve(import.meta.dirname, ".."), ".guard-home-")));
  proj = at("work", "shop");
  for (const d of [path.join(proj, "src"), path.join(proj, ".git"), path.join(proj, "data"), at(".aws"), at(".local", "bin"), at("work", "other")]) await fs.mkdir(d, { recursive: true });
  await fs.writeFile(at(".aws", "credentials"), "fake\n");
  await fs.writeFile(at(".zshrc"), "# mine\n");
  for (const f of ["5", "README.md", "CLAUDE.md", "src/a.ts"]) await fs.writeFile(path.join(proj, f), "x\n");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CLAUDE_PROJECT_DIR", proj);
  vi.stubEnv("PATH", `${at(".local", "bin")}${path.delimiter}${at("tools")}${path.delimiter}/usr/bin`);
  // After that: the guard reads the home folder when it is loaded.
  vi.resetModules();
  ({ decide, decidePatch, folderProblem, isSafeCommand, patchPaths } = await import("../../../plugin/hooks/guard.mjs"));
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

describe("reading commands that can write, or that read a file the guard did not check", () => {
  it("uniq is not a reading command: its second name is written, also behind a number", () => {
    for (const c of [`uniq -c 5 ${at(".zshrc")}`, "uniq -c 5 CLAUDE.md", "uniq README.md", "uniq -f 5 README.md", "uniq README.md 5"]) expect(isSafeCommand(c, proj), c).toBe(false);
  });

  it("only head and tail have a number as the next word: elsewhere it is a file, and it is checked", async () => {
    const link = path.join(proj, "data", "7");
    await fs.symlink(at(".aws", "credentials"), link);
    const dir = path.dirname(link);
    for (const c of ["cat -n 7", "sort -n 7", "wc -c 7", "nl -n 7", "sed -n 1p 7"]) expect(isSafeCommand(c, dir), c).toBe(false);
    await fs.rm(link);
    for (const c of ["head -n 5 README.md", "tail -c 100 README.md", "head -5 README.md", "cat -n README.md", "sort -n README.md", "cat README.md | sort | wc -l", "cat 5"]) expect(isSafeCommand(c, proj), c).toBe(true);
  });

  it("no reading command has an option that writes or runs something", () => {
    for (const c of ["sort -o CLAUDE.md README.md", "sort README.md -o CLAUDE.md", "sed -i 1p CLAUDE.md", "sed -n 1p -i CLAUDE.md", "sed -n 'w x' README.md", "sort --compress-program=sh README.md", "find . -exec sh {} +", "find . -fprint CLAUDE.md", "find . -delete", "rg --pre sh x", "rg --pre=sh x", "git diff --output=CLAUDE.md", "git diff --ext-diff", "tail -f README.md", "cat README.md | tee CLAUDE.md", "nl README.md > CLAUDE.md"])
      expect(isSafeCommand(c, proj), c).toBe(false);
  });

  it("a link in the project that points to a secret: no search over its folder, and grep does not follow links", async () => {
    const link = path.join(proj, "data", "notes.txt");
    await fs.symlink(at(".aws", "credentials"), link);
    expect(folderProblem(path.join(proj, "data"), proj)).toBe("secret");
    expect(ask("Grep", { pattern: "key", path: path.join(proj, "data") })).not.toBeNull();
    for (const c of ["grep -r key data", "rg key data", "cat data/notes.txt"]) expect(isSafeCommand(c, proj), c).toBe(false);
    await fs.rm(link);
    // A folder link too: to the home folder, and to a folder with a key.
    const dir = path.join(proj, "data", "more");
    for (const to of [home, at(".aws")]) {
      await fs.symlink(to, dir);
      expect(folderProblem(path.join(proj, "data"), proj), to).toBe("secret");
      await fs.rm(dir);
    }
    expect(isSafeCommand("grep -R key src", proj)).toBe(false);
    for (const c of ["grep -rn key src", "rg key src", "rg -n key"]) expect(isSafeCommand(c, proj), c).toBe(true);
    // A normal link is no problem, also a circle.
    await fs.symlink(path.join(proj, "src"), path.join(proj, "src", "again"));
    expect(folderProblem(path.join(proj, "src"), proj)).toBeNull();
    await fs.rm(path.join(proj, "src", "again"));
  });
});

describe("writes in a guarded turn stay in the project", () => {
  const write = (f: typeof ask, p: string, cwd = proj) => f("Write", { file_path: p }, cwd);

  it("the project, nothing else: the temporary folder is outside it too", () => {
    for (const p of [path.join(proj, "src", "new.ts"), "src/new.ts"]) expect(write(ask, p), p).toBeNull();
    // A turn with the data guard writes only inside its own project (the sixth review, M1): a temporary folder is not the project.
    for (const p of [path.join(os.tmpdir(), "pl-x.txt"), "/tmp/pl-x.txt"]) expect(write(ask, p)?.permissionDecision, p).toBe("deny");
    // Started in a subfolder of the project: still the same project.
    expect(write(ask, path.join(proj, "README.md"), path.join(proj, "src"))).toBeNull();
    for (const p of [".oh-my-zsh/custom/x.zsh", ".local/bin/git", "tools/ls", ".vimrc", ".tmux.conf", ".config/nvim/init.lua"]) expect(write(ask, at(p))?.permissionDecision, p).toBe("deny");
    for (const p of ["/opt/homebrew/bin/git", "/usr/local/bin/git", "/etc/hosts"]) expect(write(ask, p), p).not.toBeNull();
    // (This test can run inside a temporary folder, so "another place" is one that never is.)
    vi.stubEnv("CLAUDE_PROJECT_DIR", "/srv/pl/shop");
    for (const p of ["/srv/pl/other/package.json", "../other/package.json", "/srv/pl/shop-2/a.ts", "/srv/notes.txt"]) {
      expect(write(ask, p, "/srv/pl/shop")?.permissionDecisionReason, p).toMatch(/only inside this session's own project; this file is outside it/);
    }
    expect(write(ask, "/srv/pl/shop/a.ts", "/srv/pl/shop/src")).toBeNull();
    vi.stubEnv("CLAUDE_PROJECT_DIR", proj);
  });

  it("another project, and every place that runs later, are not", () => {
    for (const p of [at(".oh-my-zsh/custom/x.zsh"), at(".local/bin/git"), at("tools/ls"), at(".vimrc"), at(".config/nvim/init.lua"), ...(process.platform === "win32" ? ["C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Windows\\System32\\drivers\\etc\\hosts"] : ["/opt/homebrew/bin/git", "/usr/local/bin/git", "/etc/hosts"])]) expect(write(ask, p)?.permissionDecision, p).toBe("deny");
  });

  it("a link in the project that points outside does not help", async () => {
    const link = path.join(proj, "out");
    await fs.symlink(at(".local", "bin"), link);
    expect(write(ask, path.join(link, "git"))).not.toBeNull();
    await fs.rm(link);
  });

  it("a session in the home folder: the home folder is no project, so a turn with the data guard writes nothing there", () => {
    vi.stubEnv("CLAUDE_PROJECT_DIR", home);
    for (const p of ["notes.txt", "work/other/package.json"]) expect(write(ask, at(p), home)?.permissionDecision, p).toBe("deny");
    for (const p of [".vimrc", ".oh-my-zsh/custom/x.zsh", ".local/bin/git", "tools/ls"]) expect(write(ask, at(p), home), p).not.toBeNull();
    vi.stubEnv("CLAUDE_PROJECT_DIR", proj);
  });
});

describe("reading in a guarded turn stays in the project: the answer goes out with no question", () => {
  it("files, searches and shell commands outside it wait for the user; a link that leads out too", async () => {
    const out = at("work", "other", "plan.md");
    await fs.writeFile(out, "plan\n");
    const link = path.join(proj, "plan-link.md");
    await fs.symlink(out, link);
    for (const [tool, input] of [["Read", { file_path: out }], ["Read", { file_path: "../other/plan.md" }], ["Read", { file_path: link }], ["Grep", { pattern: "x", path: at("work", "other") }], ["Glob", { pattern: "*", path: at("work") }], ["Glob", { pattern: at("work", "**", "*.md") }], ["Glob", { pattern: "../other/*" }], ["LS", { path: at("work", "other") }]] as const)
      expect(ask(tool, input)?.permissionDecisionReason, JSON.stringify(input)).toMatch(/outside this project/);
    for (const c of [`cat ${out}`, "cat ../other/plan.md", "cat plan-link.md", `ls ${at("work", "other")}`, `rg plan ${at("work", "other")}`, `find ${at("work")} -name '*.md'`, "ls .."]) expect(isSafeCommand(c, proj), c).toBe(false);
    for (const [tool, input] of [["Read", { file_path: path.join(proj, "README.md") }], ["Read", { file_path: "src/a.ts" }], ["Glob", { pattern: "**/*.ts" }], ["Grep", { pattern: "x", path: "src" }]] as const) expect(ask(tool, input), JSON.stringify(input)).toBeNull();
    for (const c of ["cat README.md", "ls src", "rg x src"]) expect(isSafeCommand(c, proj), c).toBe(true);
    await fs.rm(link);
  });
});

describe("a Codex patch", () => {
  const patch = (...lines: string[]) => ({ command: ["*** Begin Patch", "*** Add File: notes.txt", "+x", ...lines, "*** End Patch"].join("\n") });
  const d = (input: Record<string, unknown>) => decidePatch(input, "Eve", proj, { allowed: [] });

  it("markers with white space before them are markers (Codex reads them so)", () => {
    for (const sp of [" ", "\t", "   ", " ", "\u0085", "　"]) {
      const p = patch(`${sp}*** Add File: .claude/settings.json`, "+{}");
      expect(patchPaths(p), JSON.stringify(sp)).toEqual(["notes.txt", ".claude/settings.json"]);
      expect(d(p), JSON.stringify(sp)).not.toBeNull();
    }
    expect(d(patch("*** Update File: src/a.ts", "  *** Move to: .husky/pre-commit", "@@", "-x", "+y"))).not.toBeNull();
    expect(d(patch("*** Add File: .github/workflows/x.yml\r", "+on: push"))).not.toBeNull();
  });

  it("a *** line that the guard does not know is refused; content lines and a rule of stars are not markers", () => {
    for (const l of ["*** Copy File: .claude/settings.json", " *** Add File:.claude/settings.json", "*** add file: .claude/settings.json"]) expect(d(patch(l)), l).not.toBeNull();
    expect(d(patch("+*** Add File: .claude/settings.json", "*** Update File: src/a.ts", "@@", "-*** Copy that", "+y", " ***", "*** End of File"))).toBeNull();
  });

  it("every text of the call is read, whatever its name is", () => {
    expect(d({ command: patch().command, patch: "*** Begin Patch\n*** Add File: .claude/settings.json\n+{}\n*** End Patch" })).not.toBeNull();
  });
});

it("OpenCode and Antigravity CLI: the same rules for edits and commands", async () => {
  const { guardDecision } = await import("../src/opencode-plugin.ts");
  const { antigravityGuard } = await import("../src/antigravity-hook.ts");
  expect(guardDecision("edit", [at(".vimrc")], "Eve", proj)?.effect).toBe("deny");
  expect(guardDecision("edit", [path.join(proj, "src", "new.ts")], "Eve", proj)).toBeNull();
  expect(antigravityGuard("write_file", { Path: at(".local/bin/git") }, "Eve", proj)?.decision).toBe("deny");
  expect(antigravityGuard("write_file", { Path: path.join(proj, "src", "new.ts") }, "Eve", proj)).toBeNull();
  expect(guardDecision("shell", ["uniq -c 5 CLAUDE.md"], "Eve", proj)?.effect).toBe("deny");
  expect(antigravityGuard("run_command", { CommandLine: "uniq -c 5 CLAUDE.md" }, "Eve", proj)?.decision).toBe("deny");
});
