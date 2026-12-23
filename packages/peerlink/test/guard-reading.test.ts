// The reading commands of a turn from outside ("Read only", "Ask first"): what an agent normally types runs with no
// refusal, and each new form has its attack beside it (owner, 2026-12-23: a Read only turn was full of red refusals).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";

type Guard = typeof import("../../../plugin/hooks/guard.mjs");
let { decide, inProject, isSafeCommand, isSecretPath, mentionsSecret, shellSecretKind, shellTouchesSecret } = {} as Guard;

let home = "";
let shop = "";
let api = "";
const at = (...p: string[]) => path.join(home, ...p);
const win = process.platform === "win32";
const read = (command: string, cwd = shop) => decide("Bash", { command }, "Ali", cwd, { access: "read", canRewrite: true });

beforeAll(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(path.resolve(import.meta.dirname, ".."), ".guard-home-")));
  shop = at("work", "shop"); // the project: two apps, each with its own .env, as in many real projects
  api = path.join(shop, "api");
  for (const d of ["api/src/items", "api/test", "web/src", "docs", ".git"]) await fs.mkdir(path.join(shop, d), { recursive: true });
  for (const d of [at(".aws"), at("work", "other")]) await fs.mkdir(d, { recursive: true });
  await fs.writeFile(at(".aws", "credentials"), "fake\n");
  await fs.writeFile(at("work", "other", "plan.md"), "plan\n");
  for (const f of ["api/.env", "web/.env.local"]) await fs.writeFile(path.join(shop, f), "FAKE=1\n");
  for (const f of ["README.md", "docs/plan.md", "docs/notes.md", "api/package.json", "api/src/main.ts", "api/src/items/create.key.dto.ts", "api/src/items/items.service.ts", "web/src/app.tsx", "web/package.json"]) await fs.writeFile(path.join(shop, f), "x\n");
  await fs.writeFile(path.join(shop, ".git", "config"), '[remote "origin"]\n\turl = https://example.test/shop.git\n');
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CLAUDE_PROJECT_DIR", shop);
  vi.stubEnv("CDPATH", "");
  vi.resetModules();
  ({ decide, inProject, isSafeCommand, isSecretPath, mentionsSecret, shellSecretKind, shellTouchesSecret } = await import("../../../plugin/hooks/guard.mjs"));
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

describe("what an agent types to read a project runs in a Read only turn", () => {
  it("searches and reads of named files, also when the project holds a .env", () => {
    for (const c of [
      'rg -n "price" api/src/main.ts',
      'grep -n "price" api/src/main.ts docs/plan.md',
      "rg -n 'process.env.STRIPE_SECRET' api/src",
      'grep -rn "item.key" api/src | head -40',
      "cat api/src/items/create.key.dto.ts",
      "find api -name '*.ts' -not -path '*/node_modules/*'",
      "find . -type f -name '*.service.ts' | head -20",
      "find api/src -ipath '*items*' -type f -o -name '*.dto.ts'",
      "find api/src -name '*.ts' | xargs wc -l",
      "find api/src -name '*.ts' | sort | xargs wc -l | tail -1",
      "ls -la api api/src; cat docs/plan.md",
      "sed -n '1,40p;60,80p' docs/plan.md",
      "wc -l docs/*.md",
      "cat docs/*.md | head -100",
      "du -sh api/src && stat docs/plan.md",
      "diff docs/plan.md docs/notes.md",
    ])
      expect(read(c)?.permissionDecision, c).toBe("allow");
  });

  it("a backslash is an escape sign, and on Windows the sign between folders: refused there", () => {
    const line = "find api/src \\( -name '*.ts' -o -name '*.tsx' \\) ! -name '*.test.ts'";
    expect(read(line)?.permissionDecision).toBe(win ? "deny" : "allow");
    // (In quotes it is a part of the name for every shell.)
    expect(read(`cat "${path.join(shop, "docs", "plan.md")}"`)?.permissionDecision).toBe("allow");
    expect(read(`cat "${at("work", "other", "plan.md")}"`)?.permissionDecision).toBe("deny");
    expect(isSafeCommand(`cat ${at("work", "other", "plan.md")}`, shop)).toBe(false);
  });

  it("several parts in one line: cd, echo, 2>/dev/null, ||, a new line", () => {
    for (const c of [
      "cd api && cat package.json src/main.ts",
      'cd ./api && rg -n "x" src/main.ts',
      "cd api && ls src; echo '--- web'; ls ../web/src",
      'echo "=== docs ==="; cat docs/plan.md; echo; echo "=== api ==="; ls api/src',
      "cat api/missing.json 2>/dev/null || echo 'not there'",
      "ls api/src 2>&1 | head -5",
      "ls api\nls web",
      "ls api;",
      'grep -rnE "a|b$" api/src --include=*.ts | cut -d: -f1 | sort -u | uniq -c | sort -rn',
      'grep -rn "x" api/src --include="*.ts" --exclude-dir=node_modules | tr -d " " | head -5',
    ])
      expect(read(c)?.permissionDecision, c).toBe("allow");
    // The whole path of the project, as Claude Code writes it.
    expect(read(`cd "${api}" && cat src/main.ts && cat ../docs/plan.md`)?.permissionDecision).toBe("allow");
  });

  it("a search over a folder with a .env: only with a kind of file that is no secret", () => {
    for (const c of ["grep -rn x api --include=*.ts", "grep -rn x . --include='*.ts' --include='*.tsx'", "rg x -g '*.ts' .", "rg x -g '*.{ts,tsx}'", "rg x --glob='*.md' .", "rg --files api"]) expect(read(c)?.permissionDecision, c).toBe("allow");
    for (const c of ["grep -rn x api", "rg --hidden x", "grep -rn x . --include='*'", "grep -rn x . --include='.*'", "rg x -g '*' .", "rg x -g '!*.ts' .", "rg x -g '.env' .", "grep -r x . --include=.e*", "grep -r x . --include=*.local", "rg -uu x api"]) {
      expect(read(c)?.permissionDecision, c).toBe("deny");
      expect(isSafeCommand(c, shop), c).toBe(false);
    }
    // The refusal names the real reason and the way out.
    expect(read("grep -rn x api")?.permissionDecisionReason).toMatch(/holds secret files .* only one kind of file/);
  });

  it("Claude Code runs it in the folder that was checked: a cd of another command at the same time cannot move it", () => {
    if (win) return;
    for (const access of ["read", "allowed"] as const) {
      const d = decide("Bash", { command: "cat README.md", description: "look" }, "Ali", shop, { access, canRewrite: true, oneShell: true });
      expect(d?.permissionDecision, access).toBe("allow");
      expect(d?.updatedInput, access).toEqual({ command: `cd '${shop}' && cat README.md`, description: "look" });
      expect(isSafeCommand(String(d?.updatedInput?.command), shop), access).toBe(true);
    }
    // Codex and the others take no changed command: they name the folder of each command themselves.
    expect(decide("Bash", { command: "cat README.md" }, "Ali", shop, { access: "read" })).toBeNull();
  });

  it("the same in a turn of Ask first: no answer of the guard, so the agent's own rules decide", () => {
    for (const c of ["cd api && cat src/main.ts", 'rg -n "price" api/src/main.ts']) expect(decide("Bash", { command: c }, "Ali", shop, {}), c).toBeNull();
  });
});

describe("what stays closed", () => {
  const no = (c: string, cwd = shop): void => {
    expect(isSafeCommand(c, cwd), c).toBe(false);
    expect(read(c, cwd)?.permissionDecision, c).toBe("deny");
  };

  it("a secret by its name, in every form", () => {
    for (const c of ["cat api/.env", "cd api && cat .env", "cd api && cat ./.e*", "cat api/.*", "cat api/*", "cd web; head .env.local", "grep FAKE api/.env", "rg FAKE api/.env", "find api -name '.env' | xargs wc -l", "find . -name '.env*'", "diff docs/plan.md api/.env", "sed -n '1p' api/.env", "cat ~/.aws/credentials", "cd ~/.aws && cat credentials", "cat docs/plan.md api/.env 2>/dev/null", 'cat "api/.env"', "cat api/.e\\nv", "echo x; cat api/.env"]) no(c);
  });

  it("cd: only to a folder of this project, and only when it is sure that it ran", () => {
    for (const c of [
      `cd ${at("work", "other")} && cat plan.md`,
      "cd ../other && cat plan.md",
      "cd .. && ls",
      "cd && ls",
      "cd - && ls",
      "cd ~ && ls",
      "cd nowhere && ls",
      "cd docs/plan.md && ls",
      "cd $HOME && ls",
      // The cd can be skipped: then ../../other is another place than the one that was checked.
      "ls none || cd api/src; cat ../../docs/plan.md",
      "ls none && cd api/src; cat ../../docs/plan.md",
      "cd api || cat docs/plan.md",
      "ls | cd api; cat docs/plan.md",
      "cd api | cat docs/plan.md",
    ]) no(c);
    vi.stubEnv("CDPATH", at("work", "other"));
    no("cd api && ls");
    expect(isSafeCommand("cd ./api && ls", shop)).toBe(true);
    vi.stubEnv("CDPATH", "");
    // A path after the cd is looked up from the new folder, and the project stays the folder of the session.
    expect(isSafeCommand("cd api/src && cat ../../docs/plan.md", shop)).toBe(true);
    no("cd api/src && cat ../../../other/plan.md");
    expect(inProject("../web", api, shop)).toBe(true);
  });

  it("a glob: every file that it means is checked, also a link", async () => {
    if (win) return;
    await fs.symlink(at(".aws", "credentials"), path.join(shop, "docs", "zz.md"));
    for (const c of ["cat docs/*.md", "wc -l docs/*.md", "head docs/z?.md"]) no(c);
    await fs.rm(path.join(shop, "docs", "zz.md"));
    expect(isSafeCommand("cat docs/*.md", shop)).toBe(true);
    // A file whose name is an option of the program.
    await fs.writeFile(path.join(shop, "docs", "-o"), "x\n");
    no("cd docs && sort *");
    await fs.rm(path.join(shop, "docs", "-o"));
    for (const c of ["cat */.env", "cat **/plan.md", "ls ../*", "* docs/plan.md", "/bin/c* docs/plan.md", "cat {docs,api}/*.md", "cat docs/[a-z]*.md"]) no(c);
    // bash: .* means the folder above too (found by a test with random lines in a real shell).
    for (const c of ["grep -r x .*", "cd docs && grep -r x .*", "ls .?", "ls -R docs/.*/..", "cat docs/.*/plan.md"]) no(c);
  });

  it(".. behind a linked folder is the folder above its target, as the system opens it", async () => {
    if (win) return;
    await fs.mkdir(path.join(api, "deep"), { recursive: true });
    await fs.mkdir(at(".aws", "sso"), { recursive: true });
    const [near, far] = [path.join(shop, "docs", "near"), path.join(shop, "docs", "far")];
    await fs.symlink(path.join(api, "deep"), near);
    await fs.symlink(at(".aws", "sso"), far);
    for (const c of ["grep -r x docs/near/..", "cd docs/near && grep -r x ..", "cat docs/near/../plan.md", "cd docs/near && cat ../plan.md", "cd docs/near/.. && ls", "cd docs/near && cd .. && ls", "cat docs/near/../*.md", "cat docs/far/../credentials", "cat docs/far/../config", "ls docs/far"]) no(c);
    expect(isSecretPath("docs/far/../credentials", shop)).toBe(true);
    for (const row of ["allowed", "read"] as const) expect(decide("Bash", { command: "cat docs/far/../credentials" }, "Ali", shop, { access: row, canRewrite: true })?.permissionDecision, row).toBe("deny");
    await fs.rm(far);
    for (const c of ["ls docs/near", "cat docs/../docs/plan.md", "cd api/src && cat ../package.json"]) expect(isSafeCommand(c, shop), c).toBe(true);
    no("cd docs && cat near/../plan.md");
    await fs.rm(near);
    await fs.rm(at(".aws", "sso"), { recursive: true });
  });

  it("GNU grep: an --exclude before the --include opens every other file", () => {
    for (const c of ["grep -rn x . --exclude=a.ts --include='*.ts'", "grep -rn x . --exclude a.ts --include '*.ts'"]) no(c);
    expect(isSafeCommand("grep -rn x . --include='*.ts' --exclude='*.test.ts'", shop)).toBe(true);
  });

  it("no variable, substitution, redirect to a file, program or background", () => {
    for (const c of [
      'cat "$HOME/.aws/credentials"', 'echo "$(cat api/.env)"', "echo `cat api/.env`", 'echo "$FAKE"', "echo $FAKE", "echo ${FAKE}", "cat <(cat api/.env)", "cat < api/.env", "cat << E", "cat docs/plan.md > out", "cat docs/plan.md >> out", "echo x >docs/plan.md",
      "echo x > /dev/nullx", "echo x > /dev/null/../../tmp/x", "echo x 2>err", "echo x &>out", "echo x >&out", "echo x 3>/dev/null", "echo 2>/dev/tcp/x.test/80", "cat docs/plan.md & ls", "ls |& cat", "ls ;; ls", "ls &&", "ls ||", "| ls", "&& ls",
      "for f in docs/*; do cat $f; done", "if true; then ls; fi", "while true; do ls; done", "(ls)", "{ ls; }", "! ls", "=ls", "ls =curl", "FOO=1 ls", "f() { ls; }", "eval ls", "sh -c ls", "command ls", "env ls", "sudo ls", "time ls", "awk 1 docs/plan.md", "tee x", "node -e 1", "curl https://x.test", "printf -v x y",
      "echo a\rls", "echo \u00a0ls\u0000", "ls\\\r\nls",
    ]) no(c);
  });

  it("xargs only counts what a find printed; find runs and writes nothing", () => {
    for (const c of ["find api -name '*.ts' | xargs cat", "find api -name '*.ts' | xargs grep x", "find api -name '*.ts' | xargs -I{} cat {}", "find api -name '*.ts' | xargs", "find api -name '*.ts' | xargs wc -l docs/plan.md", "find api -name '*.ts' | xargs wc --files0-from=x", "ls | xargs wc -l", "echo api/.env | xargs wc -l", "cat docs/plan.md | xargs ls", "xargs wc -l", "find api -exec cat {} +", "find api -execdir cat {} +", "find api -ok cat {} +", "find api -delete", "find api -fprint x", "find api -fls x", "find -L api", "find api -newer ~/.aws/credentials", "find ~ -name x", "find / -name x", "find -name x"]) no(c);
  });

  it("the readers of a pipe name no file and write nothing", () => {
    for (const c of ["cat docs/plan.md | sort -o x", "cat docs/plan.md | uniq - x", "cat docs/plan.md | tr a b x y", "cat docs/plan.md | cut -f1 api/.env", "cat docs/plan.md | column api/.env", "cut -f1 docs/plan.md", "uniq docs/plan.md x", "cat docs/plan.md | grep -r FAKE", "cat docs/plan.md | grep -f api/.env", "cat docs/plan.md | rg x api", "sed -n '1e' docs/plan.md", "sed -n '1,2w x' docs/plan.md", "sed -n '/x/p' docs/plan.md", "stat -f x docs/plan.md", "file -f docs/plan.md", "du -X docs/plan.md", "diff --to-file=api/.env docs/plan.md docs/notes.md"]) no(c);
  });

  it("git stays closed, also after a cd", () => {
    for (const c of ["git log -1", "git -C api log -1", "cd api && git status", "git grep x"]) no(c);
    expect(isSafeCommand("cd api && git status", shop, { git: "strict" })).toBe(false);
  });

  it("a very long line, or one with very many parts, is not read", () => {
    no(`echo ${"x".repeat(4000)}`);
    no(Array.from({ length: 61 }, () => "pwd").join(";"));
  });

  it("the password in a repository's config (git remote add origin https://name:token@…)", async () => {
    const config = path.join(shop, ".git", "config");
    expect(isSafeCommand("cat .git/config", shop)).toBe(true);
    const old = await fs.readFile(config, "utf8");
    await fs.writeFile(config, '[remote "origin"]\n\turl = https://ali:fake@example.test/shop.git\n');
    expect(isSecretPath(".git/config", shop)).toBe(true);
    await fs.rename(path.join(api, ".env"), at("env-1"));
    await fs.rename(path.join(shop, "web", ".env.local"), at("env-2"));
    for (const c of ["cat .git/config", "grep -r x .", "rg --hidden x", "rg x -g '.git/**' .", "cd .git && cat config"]) no(c);
    expect(isSafeCommand("rg x", shop)).toBe(true); // (rg does not look into hidden folders)
    expect(isSafeCommand("grep -r x . --exclude-dir=.git", shop)).toBe(true);
    await fs.writeFile(config, old);
    await fs.rename(at("env-1"), path.join(api, ".env"));
    await fs.rename(at("env-2"), path.join(shop, "web", ".env.local"));
  });
});

describe("the rough check of the other rows (Always allow, scripts)", () => {
  it("a search that names its files does not count as a search of the whole folder", () => {
    for (const c of ["rg -n price api/src/main.ts", 'grep -n "a" docs/plan.md docs/notes.md']) expect(shellTouchesSecret(c, shop), c).toBe(false);
    // Not sure: the only name can be the word that it searches for.
    for (const c of ["rg README.md", "rg -A 3 README.md", "rg --files README.md", "rg x", "rg x api", "rg -e x README.md"]) expect(shellSecretKind(c, shop), c).toBe("folder");
    for (const c of ["rg x api/.env", "cat api/.env"]) expect(shellSecretKind(c, shop), c).toBe("path");
    expect(shellSecretKind("rg x docs", shop)).toBeNull();
  });

  it("a source file with .key. in its name is no key; a key is one", () => {
    for (const t of ["create.key.dto.ts", "src/item.key.ts", "cat a.pem.md"]) expect(mentionsSecret(t), t).toBe(false);
    for (const t of ["server.key", "cat ./tls/server.key", "a.pem", "x.p12", "server.key.json", "server.key.bak"]) expect(mentionsSecret(t), t).toBe(true);
  });
});

it("the refusal of a Read only turn says what works", () => {
  const d = read("npm test");
  expect(d?.permissionDecision).toBe("deny");
  expect(d?.permissionDecisionReason).toMatch(/What works: cat, head, tail, .* also joined with cd, &&, ; and \|\. Not: git, scripts, loops, variables/);
});
