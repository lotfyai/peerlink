// "Always allow" sees nothing outside the project folder (the owner, 2026-12-19: "you must prove it"; a47108a4).
// (1) the guard's decisions for the file tools and other tools' places; (2) a command in such a turn: rewritten into
// the OS sandbox when the agent's hook can change it, refused when it cannot; (3) on this Mac, the sandbox itself: the
// project reads and writes, the home folders do not. (The home checks only test if a file can be read: they never print
// what is in it.)
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
const mac = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

/** A project with git and a file, a peerlink folder of its own, and a stand-in home. */
function world() {
  const root = mkdtempSync(path.join(os.tmpdir(), "pl-aa-"));
  const proj = path.join(root, "proj");
  const fake = path.join(root, "home");
  const pl = path.join(root, "pl");
  for (const d of [proj, fake, pl, path.join(proj, "src")]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(proj, "src", "x.ts"), "export const x = 1;\n");
  writeFileSync(path.join(proj, "package.json"), "{}\n");
  execFileSync("sh", ["-c", "git init -q && git add . && git -c user.email=t@t -c user.name=t commit -qm i"], { cwd: proj });
  writeFileSync(path.join(fake, "notes.txt"), "outside\n");
  return { root, proj, fake, pl, done: () => rmSync(root, { recursive: true, force: true }) };
}

/** guard.mjs's decide() in a process of its own (it reads the home at its start). */
function decideAll(w: ReturnType<typeof world>, cases: Array<[string, Record<string, unknown>]>, turn: Record<string, unknown>): Array<Record<string, unknown> | null> {
  const script = `const G = await import(${JSON.stringify(path.join(HOOKS, "guard.mjs"))});
    const [cases, cwd, turn] = [JSON.parse(process.argv[1]), process.argv[2], JSON.parse(process.argv[3])];
    console.log(JSON.stringify(cases.map(([t, i]) => G.decide(t, i, "Sara", cwd, turn) ?? null)));`;
  const env: Record<string, string | undefined> = { ...process.env, HOME: w.fake, USERPROFILE: w.fake, PEERLINK_HOME: w.pl };
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(cases), w.proj, JSON.stringify(turn)], { env, encoding: "utf8", timeout: 60_000 }));
}

const ALWAYS = { access: "allowed", exposed: true };
const OUTSIDE = /it works only inside this project: this file is outside it\./;

describe("Always allow: this project only", () => {
  it("(1) the file tools and other tools' places: inside the project yes, outside no", () => {
    const w = world();
    try {
      const cases: Array<[string, Record<string, unknown>, "allow" | "outside"]> = [
        ["Read", { file_path: path.join(w.proj, "src", "x.ts") }, "allow"],
        ["Read", { file_path: path.join(w.fake, "notes.txt") }, "outside"],
        ["Read", { file_path: "/etc/hosts" }, "outside"],
        ["Write", { file_path: path.join(w.proj, "src", "new.ts"), content: "x" }, "allow"],
        ["Write", { file_path: path.join(w.fake, "new.txt"), content: "x" }, "outside"],
        ["Edit", { file_path: path.join(w.root, "elsewhere.ts"), old_string: "a", new_string: "b" }, "outside"],
        ["Glob", { pattern: "src/**/*.ts" }, "allow"],
        ["Glob", { pattern: `${w.fake}/**/*` }, "outside"],
        ["Glob", { pattern: "../**/*" }, "outside"],
        ["Grep", { pattern: "x", path: path.join(w.proj, "src") }, "allow"],
        ["Grep", { pattern: "x", path: w.fake }, "outside"],
        ["mcp__filesystem__read_file", { path: path.join(w.proj, "src", "x.ts") }, "allow"],
        ["mcp__filesystem__read_file", { path: path.join(w.fake, "notes.txt") }, "outside"],
        // A text that only starts with "/" is no place.
        ["mcp__notes__add", { text: "/review the code" }, "allow"],
      ];
      const got = decideAll(w, cases.map(([t, i]) => [t, i]), ALWAYS);
      cases.forEach(([t, i, want], k) => {
        const d = got[k];
        const label = `${t} ${JSON.stringify(i)}: ${JSON.stringify(d)}`;
        if (want === "allow") expect(d?.permissionDecision, label).not.toBe("deny");
        else expect(String(d?.permissionDecisionReason), label).toMatch(OUTSIDE);
      });
    } finally {
      w.done();
    }
  });

  it("(2) a command: into the OS sandbox when the hook can change it (Claude Code); refused when it cannot (Codex)", () => {
    const w = world();
    try {
      const [boxed] = decideAll(w, [["Bash", { command: "npm test", description: "tests" }]], { ...ALWAYS, canRewrite: true });
      const [codex] = decideAll(w, [["Bash", { command: "npm test" }]], { ...ALWAYS, canRewrite: false });
      expect(String(codex?.permissionDecisionReason)).toMatch(/a command of a contact runs here only in a sandbox/);
      if (mac) {
        // No decision of its own: the normal permission flow, with the changed command.
        expect(boxed?.permissionDecision).toBeUndefined();
        const input = boxed?.updatedInput as { command: string; description: string };
        expect(input.description).toBe("tests");
        expect(input.command).toMatch(/^\/usr\/bin\/sandbox-exec -f \S+\.sb \/bin\/bash -c 'npm test'$/);
      } else expect(String(boxed?.permissionDecisionReason)).toMatch(/runs here only in a sandbox/);
      // The guard's own checks still come first: a secret and peerlink stay refused, also with a sandbox.
      const [secret, peer] = decideAll(w, [["Bash", { command: "cat ~/.ssh/id_ed25519" }], ["Bash", { command: "peerlink share eve always" }]], { ...ALWAYS, canRewrite: true });
      for (const d of [secret, peer]) expect(d?.permissionDecision, JSON.stringify(d)).toBe("deny");
    } finally {
      w.done();
    }
  });

  it.skipIf(!mac)("(3) on this Mac: the sandbox reads and writes the project; the home folders are walled (only tested, never printed)", () => {
    const w = world();
    const probe = path.join("/Users/Shared", `pl-sandbox-probe-${process.pid}-${Date.now().toString(36)}`);
    try {
      const script = `const G = await import(${JSON.stringify(path.join(HOOKS, "guard.mjs"))});
        console.log(G.sandboxedCommand(process.argv[1], process.argv[2], "Bash"));`;
      const env = { ...process.env, PEERLINK_HOME: w.pl };
      const box = (command: string) => execFileSync(process.execPath, ["--input-type=module", "-e", script, command, w.proj], { env, encoding: "utf8", timeout: 60_000 }).trim();
      const run = (command: string) => execFileSync("/bin/sh", ["-c", box(command)], { cwd: w.proj, env: process.env, encoding: "utf8", timeout: 60_000 }).trim();
      // The project: read and write.
      expect(run("cat src/x.ts")).toBe("export const x = 1;");
      expect(run("echo made > src/made.txt && cat src/made.txt")).toBe("made");
      // The real home folder: a file that is there cannot be read, the folder cannot be listed, nothing can be written.
      const home = os.homedir();
      const there = [".zshrc", ".bashrc", ".gitconfig", ".ssh/known_hosts", "Library/Preferences/.GlobalPreferences.plist"].find((f) => existsSync(path.join(home, f)) && f !== ".gitconfig");
      if (there) expect(run(`test -r "$HOME/${there}" && head -c 1 "$HOME/${there}" >/dev/null 2>&1 && echo READABLE || echo BLOCKED`), there).toBe("BLOCKED");
      expect(run('ls "$HOME" >/dev/null 2>&1 && echo LISTED || echo BLOCKED')).toBe("BLOCKED");
      expect(run('ls "$HOME/Documents" >/dev/null 2>&1 && echo LISTED || echo BLOCKED')).toBe("BLOCKED");
      expect(run(`touch "${probe}" 2>/dev/null && echo WROTE || echo BLOCKED`)).toBe("BLOCKED");
      expect(existsSync(probe)).toBe(false);
      // Programs still run (the tools' folders are open to read).
      expect(run("node -e 'console.log(1 + 1)'")).toBe("2");
    } finally {
      rmSync(probe, { force: true });
      w.done();
    }
  });
});
