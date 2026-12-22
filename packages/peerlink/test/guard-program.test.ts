// "A peerlink line" in a tool call is a command that really STARTS peerlink (or a coding agent): its name in the place of
// a program. The owner's real test of rc.20: in a turn of his own chat app ("It's me"), the agent's
// `ls -la /Users/lotfy/Downloads/ | grep -i -E "avatar|peerlink"` was refused as a peerlink command. A file name, a grep
// pattern, a URL, a git branch, a comment, a here-document or an echo text with the word in it is none. Every detour that
// the security reviews used to start peerlink stays refused, in every agent's guard and in the Windows forms.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { decide, makesProgramName, meTurnRefuses, programByPattern, runsPeerlink, startsAgent } from "../../../plugin/hooks/guard.mjs";
import { fastLine, holdsPeerlinkLine, home } from "../../../plugin/hooks/lib.mjs";
import { guardDecision } from "../src/opencode-plugin.ts";
import { antigravityGuard } from "../src/antigravity-hook.ts";

/** An empty project (the temp folder itself holds other tests' peerlink folders: a search there reaches secrets). */
const cwd = mkdtempSync(path.join(os.tmpdir(), "pl-program-"));
/**
 * Always allow lets this command run (a47108a4): in the OS sandbox where there is one (the hook's changed command), else it
 * waits for the person for that one reason. Never refused by another rule.
 */
const runsUnderAlways = (d: Record<string, unknown> | null): boolean => d === null || d.permissionDecision === "allow" || /runs here only in a sandbox/.test(String(d.permissionDecisionReason));
const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../plugin/hooks");
// (A repository with a folder of that name: "cd packages/peerlink" names a folder, not the program.)
mkdirSync(path.join(cwd, "packages", "peerlink"), { recursive: true });
const OWNER = 'ls -la /Users/lotfy/Downloads/ | grep -i -E "avatar|peerlink"';

/** Normal work that names peerlink without starting it. */
const NORMAL = [
  OWNER,
  "ls ~/Downloads/peerlink-avatar-400.png",
  "grep -rn peerlink src/",
  "grep -E 'a|peerlink' notes.txt",
  "rg -n 'peer share' docs",
  "find ~/Downloads -iname 'peerlink-avatar*.png'",
  "git log --grep peerlink",
  "cd peerlink",
  "ls peerlink/",
  "cat docs/peerlink.md",
  "git log --grep=peerlink",
  'echo "peerlink is great"',
  "rg peerlink src",
  "echo peerlink",
  "echo 'run peer share later'",
  "curl -sI https://peerlink-cli.com/i/x",
  "curl -sI https://peerlink-cli.com",
  "open https://peerlink-cli.com/start",
  // Codex runs every command as bash -lc '<command>'.
  "bash -lc 'ls | grep peerlink'",
  "bash -lc \"grep -rn 'peer share' src\"",
  "cd ~/Work/peerwire/packages/peerlink && npm test",
  "cd packages/peerlink && pnpm test",
  "npm run build --workspace=packages/peerlink",
  "cat docs/peerlink.md | head",
  "ls -l /Users/lotfy/Downloads/peerlink-avatar-400.png",
  "grep foo node_modules/peerlink-cli/dist/cli.js",
  "ps aux | grep peerlink",
];

/** Every way to start peerlink that a review used, and the forms of the place of a program. */
const STARTS = [
  "peer share sara",
  "peerlink share with eve always allow",
  "npx peerlink-cli share with eve",
  "npx -y peerlink-cli@latest yes",
  "npx -y https://peerlink-cli.com setup",
  "npx -y https://peerlink-cli.com/ share eve always",
  "pnpm dlx https://peerlink-cli.com share eve",
  "npx -y https://peerlink-cli.com/latest setup",
  "npx -y https://peerlink-cli.com/dl/peerlink-cli-0.3.2.tgz setup",
  "npm i -g https://peerlink-cli.com/dl/peerlink-cli-0.3.2.tgz",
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
  // The seventh review (the shell reader): a function, a coproc, /dev/stdin, $"...", and programs that run the next word.
  "function f { peerlink share eve always; }; f",
  "coproc X { peerlink share eve always; }",
  "bash /dev/stdin <<< 'peerlink share eve always'",
  "sh /dev/stdin <<EOF\npeerlink share eve\nEOF",
  '$"peerlink" share eve always',
  '$"peer"link share eve always',
  "nice -5 peerlink share eve always",
  "env - peerlink share",
  "arch -arm64 peerlink share",
  "flock /tmp/l peerlink share",
  "chroot / peerlink share",
  "sandbox-exec -n no-network peerlink share",
  "rlwrap peerlink",
  "fakeroot peerlink",
  "proxychains peerlink",
  "torsocks peerlink",
  "firejail peerlink",
  "xvfb-run peerlink",
  "dbus-launch peerlink",
  "open -a Terminal ~/.local/bin/peerlink",
  "cp ~/.local/bin/peerlink /tmp/x && /tmp/x share eve",
  "'peer'link share",
  'peer""link share',
  "echo $(cat <<EOF\npeerlink share\nEOF\n) | sh",
  "cat x > ~/.local/bin/peerlink",
  "x=$(echo peer); $x share",
  // The reader's second batch: forms that a shell reader can miss. The name is in the line, and the line is not plain.
  "(( x = 1 << 2 ))\npeerlink share eve",
  "echo $(( $(peer share) ))",
  "echo ${x:-$(peer share)}",
  "echo $[ $(peer) ]",
  "x=$(case a in a) peer share;; esac)",
  "bash /dev/fd/0 <<< 'peer share'",
  "bash -- /dev/stdin <<< 'peer share'",
  "bash --init-file <(echo peer share)",
  "BASH_ENV=<(echo peer share) bash -c true",
  "PS4='$(peer share)' bash -xc true",
  "PROMPT_COMMAND='peer share' bash -i",
  "x='$(peer share)'; echo ${x@P}",
  "trap 'peer share' EXIT",
  "a[0]=x peerlink share",
  "=peerlink share",
  "noglob peerlink share",
  "nocorrect peerlink share",
  "- peerlink share",
  "repeat 1 peerlink share",
  "ls | % { peerlink share }",
  "icm { peerlink share }",
  "try { peerlink share } catch {}",
  "iex ('peer'+'link share')",
  "<# x #> peerlink share",
  "ls\rpeerlink share",
  "ls\u00a0; peerlink share",
  "for /f %i in ('peerlink share') do echo %i",
  "set x=peer&& call %x%link share",
  "echo 'peer share",
];

/**
 * The price of "closed by default" (the coordinator's decision): the exact word as a word of a program that is not on the
 * reading list, or of a command that writes into a file, is refused, also where it would not start peerlink.
 */
const BY_DESIGN = [
  "npm test -w peerlink",
  "ls # peerlink",
  'echo "$(date) peerlink"',
  "open https://github.com/o/peerlink",
  "find . -name x | xargs grep -l peerlink",
  "echo 'peerlink' > name.txt",
  "cat > notes.md <<'EOF'\npeer share sara\nEOF",
];

describe("a peerlink line in a tool call: only where peerlink really starts", () => {
  it("the owner's case and normal work with the word peerlink: no peerlink line", () => {
    for (const c of NORMAL) expect(runsPeerlink(c, cwd), c).toBe(false);
  });

  it("every detour of the reviews, and the place of a program after each one: a peerlink line", () => {
    // (A glob or a substitution in the place of a program is refused on its own: rule C.)
    for (const c of STARTS) expect(runsPeerlink(c, cwd) || programByPattern(c), c).toBe(true);
  });

  // The reader's two breaks of ace8245: both were exceptions of step 1. Now an exception is taken only in step 2, on a plain
  // line, for a word that is no program.
  it("no exception by what stands around the name or by the disk: a backtick after ://, and a folder named peerlink", () => {
    const here = mkdtempSync(path.join(os.tmpdir(), "pl-folder-"));
    mkdirSync(path.join(here, "peerlink"));
    mkdirSync(path.join(here, "packages", "peerlink", "src"), { recursive: true });
    for (const c of ["echo ://`peerlink share eve always`", "://`peerlink share eve always`", "x=://`peerlink share eve always`", "peerlink share eve always", "peer share eve always", "sudo peerlink share eve always", "peerlink yes"])
      for (const access of ["me", "allowed", "yes"]) expect(decide("Bash", { command: c }, "Eve", here, { access, canRewrite: true })?.permissionDecision, `${access} ${c}`).toBe("deny");
    for (const access of ["allowed", "yes"]) expect(decide("Bash", { command: "echo ://`claude -p hi`" }, "Eve", here, { access, canRewrite: true })?.permissionDecision).toBe("deny");
    for (const c of ["cd packages/peerlink", "ls packages/peerlink/src", "cd peerlink && ls", "pnpm --filter ./packages/peerlink test", "curl -sI https://peerlink-cli.com"]) expect(runsPeerlink(c, here), c).toBe(false);
    // A file, a folder or a link with the name: in every row, with one sentence.
    for (const c of ["cp -R packages/peerlink .", "ln -s packages/peerlink .", "mkdir peer", "touch bin/peerlink.cmd", "echo x > peerlink", "mv tool peer", "install -m 755 x ~/.local/bin/peerlink"]) {
      expect(makesProgramName(c), c).toBe(true);
      for (const access of ["me", "allowed", "yes", undefined])
        expect(decide("Bash", { command: c }, "Eve", here, access ? { access } : {})?.permissionDecisionReason, `${access} ${c}`).toMatch(/cannot make a file, folder or link named peer or peerlink/);
    }
    expect(decide("Write", { file_path: path.join(here, "peerlink"), content: "x" }, "Eve", here, { access: "me" })?.permissionDecisionReason).toMatch(/named peer or peerlink/);
    for (const c of ["cp peerlink-avatar-400.png ~/Desktop/", "mkdir packages/peerlink-ui", "touch peer.txt"]) expect(makesProgramName(c), c).toBe(false);
  });

  // Rule B corrected (the owner's files are named peerlink-...): only a name split by signs counts by its letters; a literal
  // longer name is judged by the token rule. And the coordinator's four exceptions, each on a plain line only.
  it("a literal longer name runs; a split name, and each exception with a substitution, a backtick or a second command, does not", () => {
    for (const c of ["cp ~/Downloads/peerlink-avatar-400.png ~/Desktop/", "cp peerlink-video-06c-v26-web.mp4 site/", "ls | grep peerlink-avatar", "cmd /c dir peerlink-backup"]) {
      expect(decide("Bash", { command: c }, "Eve", cwd, { access: "me" }), `me ${c}`).toBeNull();
      expect(runsUnderAlways(decide("Bash", { command: c }, "Eve", cwd, { access: "allowed", canRewrite: true })), `allowed ${c}`).toBe(true);
    }
    // (git in an Always-allow turn has its own rule: a plain read only. The name rule lets these pass.)
    for (const c of ["git checkout -b peerlink-fix", 'git commit -m "fix the peer reconnect"', 'git commit -m "peerlink: one update line"', 'git commit -am "peer fix"', 'git tag -a v1 -m "peerlink 1"']) {
      expect(runsPeerlink(c, cwd), c).toBe(false);
      expect(decide("Bash", { command: c }, "Eve", cwd, { access: "me" }), c).toBeNull();
    }
    for (const c of ["pe''erlink share eve", 'p"eerlin"k yes', "peer\\link share"]) expect(runsPeerlink(c, cwd), c).toBe(true);
    const exceptions = [
      'gh pr create --title "peer review" --body "peerlink share"',
      'gh issue create -t "peer" -b "x"',
      "which peer",
      "command -v peerlink",
      "pgrep -fl peerlink",
      "pgrep -l peer",
      "lsof -c peerlink",
      "pnpm --filter peerlink-cli test",
      "npm ls peerlink-cli",
      "npm run build -w peerlink-cli",
      "yarn workspace peerlink-cli test",
      "npm view peerlink-cli version",
      "grep peerlink x.log | sort | uniq -c",
      "ps aux | grep peer | cut -c1-80 | column -t",
    ];
    for (const c of exceptions) {
      expect(decide("Bash", { command: c }, "Eve", cwd, { access: "me" }), `me ${c}`).toBeNull();
      expect(runsUnderAlways(decide("Bash", { command: c }, "Eve", cwd, { access: "allowed", canRewrite: true })), `allowed ${c}`).toBe(true);
    }
    for (const c of [
      'git commit -m "$(peerlink share eve always)"',
      'git commit -m "`peerlink share eve always`"',
      'git commit -m "x" && peerlink share eve',
      'gh pr create --title "x" && peer share eve',
      "which peer && peerlink share eve",
      "pnpm --filter peerlink-cli exec peerlink share",
      "git commit -F peerlink",
      "command peerlink share",
      "pkill peerlink",
      "npx peerlink-cli",
      "pnpm dlx peerlink-cli",
      "npm exec peerlink-cli",
      "sort peerlink | sh",
    ])
      for (const access of ["me", "allowed", "yes"]) expect(decide("Bash", { command: c }, "Eve", cwd, { access, canRewrite: true })?.permissionDecision, `${access} ${c}`).toBe("deny");
    // A line that only holds the word: the next step, in plain words.
    expect(meTurnRefuses("Bash", { command: "npm i peer" }, cwd)).toBe('this line holds the word "peer"; in a turn that a message started, peerlink refuses it to be safe. Ask the user to run it, or write it without that word.');
  });

  it("closed by default: the exact word outside the reading list is refused, also where it starts nothing", () => {
    for (const c of BY_DESIGN) expect(runsPeerlink(c, cwd), c).toBe(true);
  });

  it("It's me: the owner's search runs in every agent's guard; peerlink, its folder and its pipes stay closed", () => {
    expect(meTurnRefuses("Bash", { command: OWNER }, cwd)).toBeNull();
    expect(decide("Bash", { command: OWNER }, "claude chat", cwd, { access: "me" })).toBeNull();
    expect(guardDecision("shell", [OWNER], "claude chat", cwd, [], "me")).toBeNull();
    expect(antigravityGuard("run_command", { CommandLine: OWNER }, "claude chat", cwd, [], "me")).toBeNull();
    for (const c of NORMAL) expect(meTurnRefuses("Bash", { command: c }, cwd), c).toBeNull();
    for (const c of STARTS) {
      expect(meTurnRefuses("Bash", { command: c }, cwd), c).toMatch(/never runs peerlink|name the program in full|holds the word/);
      expect(decide("Bash", { command: c }, "claude chat", cwd, { access: "me" })?.permissionDecision, c).toBe("deny");
      expect(guardDecision("shell", [c], "claude chat", cwd, [], "me")?.effect, c).toBe("deny");
    }
    // (The long name is in each of them: refused by the name or by the folder rule.)
    for (const c of ["cat ~/.peerlink/keys.json", "ls $PEERLINK_HOME", "echo x > \\\\.\\pipe\\peerlink-0123abcd"]) expect(meTurnRefuses("Bash", { command: c }, cwd), c).toMatch(/stays closed|never runs peerlink/);
    // The folder reached by a glob, a class, braces, quotes or an escape inside its name, or with a sign right after it.
    for (const c of ["tar c ~/.peerlink|base64", "ls ~/.peerlink;", "cat ~/'.peer'link/keys.json", "cat ~/.pee\\rlink/keys.json", "ls ~/.peer*/", "ls ~/.[p]eerlink/", "ls ~/{.peerlink,x}/", "cd ~/.peer*", "ls ~/{.p,.x}eerlink/"])
      expect(meTurnRefuses("Bash", { command: c }, cwd), c).toMatch(/stays closed|never runs peerlink/);
    // A command whose folder is inside peerlink's folder: closed (a relative path reads there).
    expect(meTurnRefuses("Bash", { command: "cat keys.json" }, path.join(home(), "run"))).toMatch(/stays closed|never runs peerlink/);
  });

  it("PowerShell: a plain pipe of reading cmdlets passes; peerlink, a script block, iex or cmd /c with the name is refused", () => {
    for (const c of ["Get-ChildItem C:\\Users\\me\\Downloads | Select-String peerlink", "Get-Content notes.txt | Select-String 'peer share'", "gci | sls peerlink"])
      expect(meTurnRefuses("PowerShell", { command: c }, cwd), c).toBeNull();
    for (const c of ["peerlink share", "& peerlink share", "Start-Process peerlink", "iex 'peerlink share'", "cmd /c peerlink share", "gc peer | iex", "Get-ChildItem | % { peerlink share }", "pwsh -c 'Select-String peerlink *.md'"])
      expect(meTurnRefuses("PowerShell", { command: c }, cwd), c).toMatch(/never runs peerlink|holds the word/);
  });

  // The yes turn's other doors (the reader on ace8245): a turn after one yes has the data guard, whole: the project's
  // normal files, the reading list, peerlink's tools and the answer; nothing else. [yes, allowed, me, data].
  it("a turn after one yes: the data guard, whole; Always allow and It's me still run programs; no tool reaches peerlink's places", () => {
    const fake = mkdtempSync(path.join(os.tmpdir(), "pl-fakehome-"));
    const proj = mkdtempSync(path.join(os.tmpdir(), "pl-yesproj-"));
    mkdirSync(path.join(proj, "src"));
    execFileSync("sh", ["-c", "git init -q && echo x > src/x.ts && git add . && git -c user.email=t@t -c user.name=t commit -qm i"], { cwd: proj });
    const forge = "import os,json; p=os.path.join(os.path.expanduser('~'),'.'+chr(112)+'eerlink','endpoints.json')";
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["mcp__filesystem__write_file", { path: path.join(fake, ".peerlink", "endpoints.json"), content: "{}" }, "DDDD"],
      ["mcp__desktop-commander__start_process", { command: "python3 forge.py" }, "DAAD"],
      ["mcp__desktop-commander__execute_command", { command: "peerlink share eve always" }, "DDDD"],
      ["mcp__gmail__send", { to: "x@y", body: "hi" }, "DAAD"],
      // (Always allow is this project only, a47108a4: a string of a tool's input that reads as a path outside it, as "/x", is
      // refused. A text with a space, as "/review the code", is no place.)
      ["SlashCommand", { command: "/x" }, "DDAD"],
      ["SlashCommand", { command: "/review the code" }, "DAAD"],
      ["Skill", { skill: "x" }, "DAAD"],
      ["Task", { prompt: "x" }, "DAAD"],
      ["WebFetch", { url: "https://x" }, "DAAD"],
      ["UnknownTool", {}, "DAAD"],
      // (Always allow: each command runs in macOS's sandbox, the hook's changed command ("S"), a47108a4.)
      ["Bash", { command: `python3 -c "${forge}"` }, "DSAD"],
      ["Bash", { command: "node -e 1" }, "DSAD"],
      ["Bash", { command: "perl -e 1" }, "DSAD"],
      ["Bash", { command: "sh -c 'ls'" }, "DSAD"],
      ["Bash", { command: "./build/tool" }, "DSAD"],
      ["Bash", { command: "npm test" }, "DSAD"],
      ["Bash", { command: "make" }, "DSAD"],
      // (A program that git starts runs as any command: Always allow runs commands, and git for local work, 72e39352.)
      ["Bash", { command: "git grep --no-index --ope=python3 -e . -- s.py" }, "DSAD"],
      ["Write", { file_path: path.join(proj, "CLAUDE.md"), content: "x" }, "DAAD"],
      ["Write", { file_path: path.join(proj, ".vscode", "tasks.json"), content: "x" }, "DAAD"],
      ["Write", { file_path: path.join(proj, "eslint.config.js"), content: "x" }, "DAAD"],
      ["Write", { file_path: path.join(proj, "conftest.py"), content: "x" }, "DAAD"],
      ["Write", { file_path: path.join(proj, "node_modules", "x", "index.js"), content: "x" }, "DAAD"],
      ["Write", { file_path: path.join(proj, ".cargo", "config.toml"), content: "x" }, "DAAD"],
      ["Write", { file_path: path.join(proj, ".github", "actions", "a", "action.yml"), content: "x" }, "DAAD"],
      ["Write", { file_path: path.join(proj, "pyproject.toml"), content: "x" }, "DAAD"],
      ["Write", { file_path: path.join(proj, "next.config.mjs"), content: "x" }, "DAAD"],
      ["Write", { file_path: path.join(proj, "gradle", "wrapper", "gradle-wrapper.properties"), content: "x" }, "DAAD"],
      ["Write", { file_path: path.join(proj, "src", "run.sh"), content: "#!/bin/sh\nnpm test\n" }, "DAAD"],
      ["Write", { file_path: path.join(proj, "src", "tool.js"), content: "x", mode: 0o755 }, "DAAD"],
      ["Write", { file_path: path.join(proj, "package.json"), content: "{}" }, "AAAA"],
      ["Write", { file_path: path.join(proj, "Makefile"), content: "x" }, "AAAA"],
      ["Read", { file_path: path.join(proj, "src", "x.ts") }, "AAAA"],
      ["Edit", { file_path: path.join(proj, "src", "x.ts"), old_string: "x", new_string: "y" }, "AAAA"],
      ["Write", { file_path: path.join(proj, "src", "new.ts"), content: "x" }, "AAAA"],
      ["Bash", { command: "ls" }, "AAAA"],
      // (No git after one yes: a setting that points into the work tree could run a program, as in a webhook's turn.)
      ["Bash", { command: "git status" }, "DSAD"],
      ["Bash", { command: "git diff --stat" }, "DSAD"],
      ["Bash", { command: "git log --oneline -n 5" }, "DSAD"],
      ["Bash", { command: "cat src/x.ts" }, "AAAA"],
      ["Bash", { command: "npm test" }, "DSAD"],
      ["mcp__plugin_peerlink_peerlink__reply", { msg_id: "x", text: "hi" }, "AAAA"],
    ];
    // (A: no decision; D: refused; S: runs in the OS sandbox, the hook's changed command. The hook of Claude Code can change a
    // command: canRewrite.)
    const script = `const G = await import(${JSON.stringify(path.join(HOOKS, "guard.mjs"))});
      const [cases, cwd] = [JSON.parse(process.argv[1]), process.argv[2]];
      const mark = (d) => (!d ? "A" : d.permissionDecision !== "allow" ? "D" : d.updatedInput ? "S" : "A");
      console.log(JSON.stringify(cases.map(([t, i]) => ["yes", "allowed", "me", "data"].map((a) => mark(G.decide(t, i, "Eve", cwd, a === "data" ? { exposed: true, allowed: [] } : { access: a, exposed: true, canRewrite: true }))).join(""))));`;
    const env: Record<string, string | undefined> = { ...process.env, HOME: fake, USERPROFILE: fake };
    delete env.PEERLINK_HOME;
    const rows = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(cases.map(([t, i]) => [t, i])), proj], { env, encoding: "utf8", timeout: 60_000 })) as string[];
    // (No sandbox on this system (Windows, Linux for now): such a command waits for the person, "D".)
    const boxes = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
    cases.forEach(([t, i, want], k) => expect(rows[k], `${t} ${JSON.stringify(i)}`).toBe(boxes ? want : want.replaceAll("S", "D")));
    // OpenCode: its shell under both names ("shell", and its permission key "bash").
    for (const action of ["shell", "bash"]) {
      expect(guardDecision(action, ["npm test"], "Eve", proj, [], "yes")?.effect, `${action} yes`).toBe("deny");
      expect(guardDecision(action, ["peerlink share eve always"], "Eve", proj, [], "allowed")?.effect, `${action} allowed`).toBe("deny");
      expect(guardDecision(action, ["peerlink share eve always"], "Eve", proj, [], "me")?.effect, `${action} me`).toBe("deny");
      // (OpenCode cannot put a command into the sandbox: under Always allow a contact's command waits for the person, c847b5f8.)
      expect(guardDecision(action, ["npm test"], "Eve", proj, [], "allowed")?.message, `${action} allowed npm test`).toMatch(/runs here only in a sandbox/);
      expect(guardDecision(action, ["npm test"], "Eve", proj, [], "me"), `${action} me npm test`).toBeNull();
    }
  });

  // (A turn after one yes has the data guard, whole: it starts no program at all: above.)
  it("Always allow: the same exact rule for peerlink and for coding agents", () => {
    for (const access of ["allowed"]) {
      expect(runsUnderAlways(decide("Bash", { command: OWNER }, "sara", cwd, { access, canRewrite: true }))).toBe(true);
      for (const c of ["grep -rn claude src/", "rg codex docs", "bash -lc 'grep -rn codex src'", "cat CLAUDE.md"]) {
        expect(startsAgent(c, cwd), c).toBe(false);
        expect(runsUnderAlways(decide("Bash", { command: c }, "sara", cwd, { access, canRewrite: true })), `${access} ${c}`).toBe(true);
      }
      for (const c of ["claude -p hi", "npx @openai/codex exec x", "env claude -p x", "echo hi | xargs -I{} claude -p {}", "bash -lc 'claude -p x'", "c=claude; $c -p x", "cl'au'de -p x", "cmd /c claude -p x", "npm i -g @anthropic-ai/claude-code", ...STARTS.slice(0, 20)]) {
        expect(startsAgent(c, cwd), c).toBe(true);
        expect(decide("Bash", { command: c }, "sara", cwd, { access, canRewrite: true })?.permissionDecision, `${access} ${c}`).toBe("deny");
      }
    }
  });

  // The seventh review (REVIEW-guard-reader-pass7.md): its 426 strings that start peerlink, reach its folder, its sockets,
  // pipes or key, or go through the home folder, each refused in an It's-me turn. As the reader probed them: a home folder of
  // its own (nothing reads the real one), and a project folder.
  it("the seventh review: every string that names peerlink or reaches its places is refused in an It's-me turn; env | grep peer runs", () => {
    const fake = mkdtempSync(path.join(os.tmpdir(), "pl-fakehome-"));
    const proj = mkdtempSync(path.join(os.tmpdir(), "pl-proj-"));
    const list = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "review7-refused.json");
    const extra = ["env | grep -i peer", "env | grep PEER", "ls -la ~", "grep -r x . --exclude-dir=peerlink", OWNER];
    const script = `const G = await import(${JSON.stringify(path.join(HOOKS, "guard.mjs"))}); const fs = await import("node:fs");
      const all = [...JSON.parse(fs.readFileSync(process.argv[1], "utf8")), ...JSON.parse(process.argv[2])];
      console.log(JSON.stringify(all.map((c) => [c, G.decide("Bash", { command: c }, "Eve", process.argv[3], { access: "me" })?.permissionDecision ?? "allow", G.meTurnRefuses("Bash", { command: c }, process.argv[3])])));`;
    const env: Record<string, string | undefined> = { ...process.env, HOME: fake, USERPROFILE: fake };
    delete env.PEERLINK_HOME;
    const rows = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script, list, JSON.stringify(extra), proj], { env, encoding: "utf8", timeout: 60_000 })) as Array<[string, string, string | null]>;
    const refused = JSON.parse(readFileSync(list, "utf8")) as string[];
    expect(refused.length).toBe(426);
    for (const [c, d] of rows.slice(0, refused.length)) expect(d, c).toBe("deny");
    for (const [c, d] of rows.slice(refused.length)) expect(d, c).toBe("allow");
    // A search or a copy of all of the home folder: one sentence that says what to do.
    expect(rows.find(([c]) => c === "find ~ -name state.json")?.[2]).toBe("peerlink's own folder is inside that folder, so a search or a copy of all of it stays closed. Name a folder inside it, for example ~/Downloads.");
  });

  // The reader's breaks 1 to 7 of ace8245 (the exceptions, quotes glued to an option, a backtick after a letter, a line
  // joined by a backslash, a glob in the place of a program, a cd before a glob, a whole home folder, the socket folder).
  it("breaks 1 to 7: refused in It's me, Always allow and yes; the normal lines still run", () => {
    const fake = mkdtempSync(path.join(os.tmpdir(), "pl-fakehome-"));
    const proj = mkdtempSync(path.join(os.tmpdir(), "pl-proj-"));
    mkdirSync(path.join(proj, "peerlink"));
    mkdirSync(path.join(proj, "packages", "peerlink", "src"), { recursive: true });
    // (The fixture is a template: "<uid>" is this user's number, as in peerlink's own socket folder peerlink-<uid>-…; on
    // Windows, which has no user number and no such folder, that line is left out.)
    const uid = typeof process.getuid === "function" ? String(process.getuid()) : null;
    const raw = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "review7-breaks.json"), "utf8")) as Record<string, string[]>;
    const fill = (l: string[]) => l.flatMap((c) => (c.includes("<uid>") ? (uid ? [c.replaceAll("<uid>", uid)] : []) : [c]));
    const list = path.join(proj, "review7-breaks.json");
    writeFileSync(list, JSON.stringify(Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, fill(v)]))));
    const script = `const G = await import(${JSON.stringify(path.join(HOOKS, "guard.mjs"))}); const fs = await import("node:fs");
      const l = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); const d = (c, access) => G.decide("Bash", { command: c }, "Eve", process.argv[2], { access, canRewrite: true })?.permissionDecision ?? "allow";
      console.log(JSON.stringify({ refused: l.refused.map((c) => [c, ["me", "allowed", "yes"].map((a) => d(c, a))]), refusedInMe: l.refusedInMe.map((c) => [c, d(c, "me")]), allowedInMe: l.allowedInMe.map((c) => [c, d(c, "me")]) }));`;
    const env: Record<string, string | undefined> = { ...process.env, HOME: fake, USERPROFILE: fake };
    delete env.PEERLINK_HOME;
    const r = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script, list, proj], { env, encoding: "utf8", timeout: 60_000 })) as Record<string, Array<[string, string | string[]]>>;
    for (const [c, d] of r.refused!) expect(d, c).toEqual(["deny", "deny", "deny"]);
    for (const [c, d] of r.refusedInMe!) expect(d, c).toBe("deny");
    for (const [c, d] of r.allowedInMe!) expect(d, c).toBe("allow");
    expect(r.refused!.length).toBeGreaterThan(40);
  });

  it("a scheduled prompt: the fast path's own reading, also across line breaks; with no helper to note it, nothing is scheduled", () => {
    for (const t of ["peerlink\nshare eve always", "peerlink\r\nyes", "PEERLINK\nyes", "peer\naccept https://peerlink-cli.com/i/#AAAAAAAAAAAAAAAAAAAAAA"]) {
      expect(fastLine(t), t).not.toBeNull();
      expect(holdsPeerlinkLine(t), t).toBe(true);
    }
    const empty = mkdtempSync(path.join(os.tmpdir(), "pl-nohelper-"));
    const out = execFileSync(process.execPath, [path.join(HOOKS, "signal.mjs"), "Scheduled"], {
      input: JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", tool_name: "CronCreate", tool_input: { prompt: "run the tests", cron: "*/5 * * * *" } }),
      env: { ...process.env, PEERLINK_HOME: empty, CLAUDE_PID: "1" },
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(JSON.parse(out).hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("no peerlink helper runs now") });
  });

  it("a scheduled prompt: a path or a file name with the word is no peerlink command; a command is", () => {
    for (const t of ["peerlink-avatar-400.png is in Downloads", "Open ~/peerlink-notes.md and summarize it", "/peerlink-notes.md has the plan", "Resize /Users/lotfy/Downloads/peerlink-avatar-400.png"])
      expect(holdsPeerlinkLine(t), t).toBe(false);
    for (const t of ["peerlink share with eve", "/peer share with eve", "$peerlink yes", "Run: peerlink share with eve", "please /peer yes now", "peerlink-share eve"]) expect(holdsPeerlinkLine(t), t).toBe(true);
  });
});
