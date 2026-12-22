// TURN-023: a turn of "Always allow" builds a feature with git for local work in the project's own repository; what
// reaches another computer or changes git's own settings is for the user. A turn of "It's me" runs all of it. The real
// guard (plugin/hooks/guard.mjs decide), on a real repository in a test folder.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { decide } from "../../../plugin/hooks/guard.mjs";

let repo = "";
const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "init.defaultBranch=main", ...a], { cwd: repo, stdio: "ignore" });
/**
 * A command of an "Always allow" turn that the guard's rules let run (a47108a4): the hook changes it into the OS sandbox
 * (macOS: updatedInput), or, where no sandbox is (Windows, Linux for now), it waits for the person for that one reason. Both
 * are taken as "no decision" here, so these tests see the guard's rules on every system. (canRewrite: Claude Code's hook.)
 */
const ruled = (d: Record<string, unknown> | null): Record<string, unknown> | null =>
  d && (d.permissionDecision === "allow" || /runs here only in a sandbox/.test(String(d.permissionDecisionReason))) ? null : d;
const says = (command: string, access: "allowed" | "me") => ruled(decide("Bash", { command }, "Sara", repo, { access, canRewrite: true })) as { permissionDecision?: string; permissionDecisionReason?: string } | null;
const FOR_USER = "push, pull, fetch, remote and config are for the user.";

beforeAll(() => {
  repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), "turn-git-")));
  git("init", "-q");
  writeFileSync(path.join(repo, "index.html"), "<h1>Shop</h1>\n");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe("TURN-023: git in a turn of a strong row", () => {
  const local = [
    'git add -A && git commit -m "feat: the about page"',
    "git checkout -b feat/about",
    "git switch main",
    "git stash",
    "git stash pop",
    "git merge feat/about",
    "git restore index.html",
    "git branch -d feat/about",
    "git status",
    "git log --oneline -5",
    "git diff --stat",
  ];
  const forUser = ["git push", "git push origin main", "git pull", "git fetch", "git remote add origin https://example.invalid/x.git", "git -c core.pager=cat log", "git config user.name x", 'sh -c "git push"', "git rebase -x 'make' main", "git clone https://example.invalid/x.git"];

  it("Always allow: local work in the project's repository runs", () => {
    for (const c of local) expect(says(c, "allowed"), c).toBeNull();
  });

  it("Always allow: what reaches another computer or changes git's settings is refused, and the answer says it is for the user", () => {
    for (const c of forUser) {
      const d = says(c, "allowed");
      expect(d?.permissionDecision, c).toBe("deny");
      expect(d?.permissionDecisionReason, c).toContain(FOR_USER);
    }
  });

  it("It's me: all of it runs (the owner's own turn)", () => {
    for (const c of [...local, ...forUser]) expect(says(c, "me"), c).toBeNull();
  });
});
