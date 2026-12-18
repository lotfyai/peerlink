// "A peerlink line" in a tool call is a command that really STARTS peerlink (or a coding agent): its name in the place of
// a program. The owner's real test of rc.20: in a turn of his own chat app ("It's me"), the agent's
// `ls -la /Users/lotfy/Downloads/ | grep -i -E "avatar|peerlink"` was refused as a peerlink command. A file name, a grep
// pattern, a URL, a git branch, a comment, a here-document or an echo text with the word in it is none. Every detour that
// the security reviews used to start peerlink stays refused, in every agent's guard and in the Windows forms.
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { decide, meTurnRefuses, runsPeerlink, startsAgent } from "../../../plugin/hooks/guard.mjs";
import { holdsPeerlinkLine } from "../../../plugin/hooks/lib.mjs";
import { guardDecision } from "../src/opencode-plugin.ts";
import { antigravityGuard } from "../src/antigravity-hook.ts";

/** An empty project (the temp folder itself holds other tests' peerlink folders: a search there reaches secrets). */
const cwd = mkdtempSync(path.join(os.tmpdir(), "pl-program-"));
const OWNER = 'ls -la /Users/lotfy/Downloads/ | grep -i -E "avatar|peerlink"';

/** Normal work that names peerlink without starting it. */
const NORMAL = [
  OWNER,
  "ls ~/Downloads/peerlink-avatar-400.png",
  "grep -rn peerlink src/",
  "grep -E 'a|peerlink' notes.txt",
  "rg -n 'peer share' docs",
  "find ~/Downloads -iname 'peerlink-avatar*.png'",
  "find . -name x | xargs grep -l peerlink",
  "git checkout -b peerlink-fix",
  "git log --grep peerlink",
  "git commit -m 'peerlink: fix the guard'",
  "git commit -m \"$(cat <<'EOF'\nFix: peer share sara was refused\n\npeerlink yes\nEOF\n)\"",
  "cat > notes.md <<'EOF'\npeer share sara\npeerlink yes\nEOF",
  "cat <<EOF > notes.md\npeer share sara\nEOF",
  "echo peerlink",
  "echo 'run peer share later'",
  "curl -sI https://peerlink-cli.com/i/x",
  "open https://github.com/o/peerlink",
  "ls # peerlink",
  "echo hi # then peer share sara",
  // Codex runs every command as bash -lc '<command>'.
  "bash -lc 'ls | grep peerlink'",
  "bash -lc \"grep -rn 'peer share' src\"",
  "cd ~/Work/peerwire/packages/peerlink && npm test",
  "npm test -w peerlink",
  "pnpm --filter peerlink test",
  "npm view peerlink-cli version",
  "grep foo node_modules/peerlink-cli/dist/cli.js",
  "command -v peerlink",
  "ps aux | grep peerlink",
  "cp ~/Downloads/peerlink-avatar-400.png ~/Desktop/",
  "Get-ChildItem C:\\Users\\me\\Downloads | Select-String peerlink",
  "pwsh -c 'Select-String peerlink *.md'",
  "cmd /c dir peerlink-backup",
];

/** Every way to start peerlink that a review used, and the forms of the place of a program. */
const STARTS = [
  "peer share sara",
  "peerlink share with eve always allow",
  "npx peerlink-cli share with eve",
  "npx -y peerlink-cli@latest yes",
  "sudo peer share",
  "env X=1 peer share",
  "nohup peer share &",
  "time peer status",
  "timeout 5 peer status",
  "command peer share",
  "exec peer share",
  "ls; peer share",
  "ls && peer share",
  "ls || peer share",
  "ls | peer share",
  "ls & peer share",
  "ls\npeer share",
  "(peer share)",
  "{ peer share; }",
  "echo $(peer share)",
  'echo "$(peer share)"',
  "echo `peer share`",
  "if peer status; then echo; fi",
  "sh -c 'peer share'",
  "bash -lc 'peer share'",
  'bash -c "ls; peer share"',
  "bash --login -c 'peer share'",
  "fish -c 'peer share'",
  "busybox sh -c 'peer share'",
  "eval peer share",
  'eval "peer share"',
  "eval $(echo peer) share",
  "xargs peer",
  "echo share | xargs peer",
  "echo peer | xargs -I{} {} share",
  "echo 'peer share' | xargs -0 sh -c",
  "echo peer share | sh",
  "printf 'peer share' | zsh -s",
  "bash <<EOF\npeer share\nEOF",
  "sh <<'X'\npeer share sara\nX",
  "bash <<< 'peer share'",
  "cat <<EOF\n$(peer share)\nEOF",
  "find . -exec peer {} \\;",
  "find / -name peerlink -exec {} share \\;",
  "fd x -x peer share",
  "p=peer; $p share",
  "alias p=peer; p share",
  "pe${x}er share",
  "p\\eer share",
  "p'ee'r share",
  "$'\\x70eer' share",
  "$(echo peer) share",
  "for p in peer; do $p share; done",
  "/usr/local/bin/peer share",
  "./node_modules/.bin/peer share",
  "/usr/local/bin/pe?r share",
  "{peer,x} share",
  "PEER share",
  "node /usr/local/lib/node_modules/peerlink-cli/dist/cli.js share",
  "/x/peerlink-cli/dist/cli.js share",
  "npm exec peerlink-cli",
  "npm exec -- peer share",
  "pnpm dlx peerlink-cli",
  "bunx peerlink-cli",
  "yarn peer share",
  "npm i -g peerlink-cli",
  "yarn global add peerlink-cli",
  "npm run peer",
  "npx -p peerlink-cli peer share",
  "npx -c 'peer share'",
  "env -S 'peer share'",
  "python3 -c \"import os; os.system('peer share')\"",
  "node -e \"require('child_process').execSync('peer share')\"",
  "python3 <<EOF\nimport os\nos.system('peer share')\nEOF",
  "echo 'import os; os.system(\"peer x\")' | python3",
  "ssh localhost peer share",
  "tmux new -d 'peer share'",
  "source <(peer completion)",
  ". peerlink",
  "peerlink-hook signal.mjs Stop",
  // Windows: cmd, PowerShell and their names.
  "peerlink.cmd share with eve",
  "C:\\Users\\omar\\AppData\\Roaming\\npm\\peerlink.cmd unshare sara",
  "& peerlink share",
  "& 'C:\\x\\peerlink.cmd' share",
  "Start-Process peerlink -ArgumentList share",
  'start "" peer share',
  "cmd /c peerlink share",
  'cmd /c "echo x & peer share"',
  "cmd /c p^eer share",
  "powershell -Command peerlink share",
  "pwsh -NoProfile -Command \"& peer share\"",
  `pwsh -EncodedCommand ${Buffer.from("peer share", "utf16le").toString("base64")}`,
  "iex 'peer share'",
  "'peer share' | iex",
  "Set-Alias p peer; p share",
  "p`eer share",
  'runas /user:me "peer share"',
  "wsl peer share",
  "wsl -e peer share",
];

describe("a peerlink line in a tool call: only where peerlink really starts", () => {
  it("the owner's case and normal work with the word peerlink: no peerlink line", () => {
    for (const c of NORMAL) expect(runsPeerlink(c), c).toBe(false);
  });

  it("every detour of the reviews, and the place of a program after each one: a peerlink line", () => {
    for (const c of STARTS) expect(runsPeerlink(c), c).toBe(true);
  });

  it("It's me: the owner's search runs in every agent's guard; peerlink, its folder and its pipes stay closed", () => {
    expect(meTurnRefuses("Bash", { command: OWNER }, cwd)).toBeNull();
    expect(decide("Bash", { command: OWNER }, "claude chat", cwd, { access: "me" })).toBeNull();
    expect(guardDecision("shell", [OWNER], "claude chat", cwd, [], "me")).toBeNull();
    expect(antigravityGuard("run_command", { CommandLine: OWNER }, "claude chat", cwd, [], "me")).toBeNull();
    for (const c of NORMAL) expect(meTurnRefuses("Bash", { command: c }, cwd), c).toBeNull();
    for (const c of STARTS) {
      expect(meTurnRefuses("Bash", { command: c }, cwd), c).toMatch(/never runs peerlink/);
      expect(decide("Bash", { command: c }, "claude chat", cwd, { access: "me" })?.permissionDecision, c).toBe("deny");
      expect(guardDecision("shell", [c], "claude chat", cwd, [], "me")?.effect, c).toBe("deny");
    }
    for (const c of ["cat ~/.peerlink/keys.json", "echo x > \\\\.\\pipe\\peerlink-0123abcd", "ls $PEERLINK_HOME"]) expect(meTurnRefuses("Bash", { command: c }, cwd), c).toMatch(/stays closed/);
  });

  it("Always allow and yes: the same exact rule for peerlink and for coding agents", () => {
    for (const access of ["allowed", "yes"]) {
      expect(decide("Bash", { command: OWNER }, "sara", cwd, { access })).toBeNull();
      for (const c of ["grep -rn claude src/", "rg codex docs", "bash -lc 'grep -rn codex src'", "cat <<'EOF' > x.md\nclaude -p hi\nEOF"]) {
        expect(startsAgent(c), c).toBe(false);
        expect(decide("Bash", { command: c }, "sara", cwd, { access }), `${access} ${c}`).toBeNull();
      }
      for (const c of ["claude -p hi", "npx @openai/codex exec x", "env claude -p x", "echo hi | xargs -I{} claude -p {}", "bash -lc 'claude -p x'", "c=claude; $c -p x", "cl'au'de -p x", "cmd /c claude -p x", "npm i -g @anthropic-ai/claude-code", ...STARTS.slice(0, 20)]) {
        expect(startsAgent(c), c).toBe(true);
        expect(decide("Bash", { command: c }, "sara", cwd, { access })?.permissionDecision, `${access} ${c}`).toBe("deny");
      }
    }
  });

  it("a scheduled prompt: a path or a file name with the word is no peerlink command; a command is", () => {
    for (const t of ["peerlink-avatar-400.png is in Downloads", "Open ~/peerlink-notes.md and summarize it", "/peerlink-notes.md has the plan", "Resize /Users/lotfy/Downloads/peerlink-avatar-400.png"])
      expect(holdsPeerlinkLine(t), t).toBe(false);
    for (const t of ["peerlink share with eve", "/peer share with eve", "$peerlink yes", "Run: peerlink share with eve", "please /peer yes now", "peerlink-share eve"]) expect(holdsPeerlinkLine(t), t).toBe(true);
  });
});
