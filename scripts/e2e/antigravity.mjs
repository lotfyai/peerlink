// Live test of peerlink in Antigravity CLI: the real agy in tmux, set up with the real `peerlink setup`, a local relay,
// and a stand-in for the model (fake-gemini.mjs), so no Google account is needed. Bob has the agy windows; Alice writes
// from a terminal. Every folder is a test folder (HOME too), so the real ~/.gemini is never touched.
//
// Usage: node scripts/e2e/antigravity.mjs [--agy /path/to/agy] [--keep]     (build first: pnpm --filter peerlink-cli build)
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeGemini } from "./fake-gemini.mjs";

const args = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(root, "packages/peerlink/dist/cli.js");
const which = (n) => execFileSync("sh", ["-c", `command -v ${n}`], { encoding: "utf8" }).trim();
const AGY = realpathSync(args.includes("--agy") ? args[args.indexOf("--agy") + 1] : which("agy"));
const W = path.join(realpathSync(os.tmpdir()), `pl-agy-${Date.now().toString(36)}`);
const at = (...p) => path.join(W, ...p);
for (const d of ["home/.gemini/antigravity-cli", "shop", "bin", "none"]) mkdirSync(at(d), { recursive: true });
writeFileSync(at("bin", "agy"), `#!/bin/sh\nexec -a agy '${AGY}' "$@"\n`.replace("#!/bin/sh", "#!/bin/bash"), { mode: 0o755 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (ok, name, detail = "") => {
  if (!ok) bad++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || !detail ? "" : `\n${detail}`}`);
};
const until = async (f, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (f()) return true;
  return false;
};

const relay = spawn(process.execPath, [path.join(root, "scripts/local-relay.mjs"), "0"], { stdio: ["pipe", "pipe", "inherit"] });
let said = "";
relay.stdout.on("data", (d) => (said += d));
if (!(await until(() => /relay ready/.test(said), 60_000))) throw new Error("the local relay did not start");
const url = /relay ready (\S+)/.exec(said)[1];
const api = await startFakeGemini();

const env = (who) => ({
  HOME: at("home"), USER: "tester", LANG: "en_US.UTF-8", TERM: "xterm-256color", SHELL: "/bin/sh", PATH: `${at("bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
  GEMINI_API_KEY: "fake", GOOGLE_GEMINI_BASE_URL: api.url,
  PEERLINK_HOME: at(who), PEERLINK_BIN_DIR: at("bin", who), PEERLINK_KEYSTORE: "file", PEERLINK_PASSPHRASE: "e2e passphrase 1234", PEERLINK_NO_CLIPBOARD: "1", PEERLINK_RELAY: url,
  CLAUDE_CONFIG_DIR: at("none"), CODEX_HOME: at("none"), XDG_CONFIG_HOME: at("none"), XDG_DATA_HOME: at("none"), GEMINI_CLI_HOME: at("none"), PEERLINK_ZSH_DIRS: "",
  PEERLINK_CLAUDE_BIN: at("none", "x"), PEERLINK_CODEX_BIN: at("none", "x"), PEERLINK_OPENCODE_BIN: at("none", "x"),
});
/** peerlink in Alice's own terminal. */
const alice = (...a) => {
  try {
    return execFileSync(process.execPath, [CLI, ...a], { env: { ...env("alice"), VITEST: "1", PEERLINK_TEST_TTY: "1", PEERLINK_AGY_BIN: at("bin", "old-agy"), PEERLINK_AGY_CONFIG: at("none", "agy") }, encoding: "utf8" });
  } catch (e) {
    return `${e.stdout}${e.stderr}`;
  }
};

const tmux = (...a) => execFileSync("tmux", ["-L", "pl-agy", ...a], { encoding: "utf8" });
const screen = (w) => tmux("capture-pane", "-p", "-J", "-t", w, "-S", "-200");
const open = (w, ...more) => tmux("new-session", "-d", "-s", w, "-x", "150", "-y", "50", "-c", at("shop"), "env", "-i", ...Object.entries(env("bob")).map(([k, v]) => `${k}=${v}`), at("bin", "agy"), ...more);
const type = async (w, text) => {
  tmux("send-keys", "-t", w, "-l", "--", text);
  await sleep(600);
  tmux("send-keys", "-t", w, "Enter");
};
const sees = async (w, re, name, ms) => check(await until(() => re.test(screen(w)), ms), name, screen(w).slice(-1500));
/** The last answer of a tool that the model got. */
const toolAnswer = () => JSON.stringify([...api.requests].reverse().flatMap((r) => r.contents.at(-1)?.parts ?? []).find((p) => p.functionResponse)?.functionResponse ?? null);

try {
  writeFileSync(at("home/.gemini/antigravity-cli/settings.json"), JSON.stringify({ modelProvider: "gemini", agentMode: "", showFeedbackSurvey: false, trustedWorkspaces: [at("shop")] }));
  const setup = execFileSync(process.execPath, [CLI, "setup", "--relay", url, "--username", "bobwindow"], { env: env("bob"), encoding: "utf8" });
  check(/In any Antigravity CLI session/.test(setup), "setup finds agy by itself", setup);
  check(/Validation passed/.test(execFileSync(at("bin", "agy"), ["plugin", "validate", "--strict", at("home/.gemini/config/plugins/peerlink")], { env: env("bob"), encoding: "utf8" })), "agy accepts the plugin");
  // (The first start of Alice: a setup with a stand-in for an agent, because --username takes the name with no question.)
  writeFileSync(at("bin", "old-agy"), "#!/bin/sh\necho 1.5.32\n", { mode: 0o755 });
  const ready = alice("setup", "--relay", url, "--username", "alicefriend", "--agent", "antigravity");
  check(/^Ready/.test(ready), "Alice has peerlink in her terminal", ready);

  open("one");
  // The first start in a new home: the colors, then the question about data (turned off), then done.
  if (await until(() => /color scheme/i.test(screen("one")), 25_000)) {
    for (const k of ["Enter", "Enter", "Down", "Right", "Enter"]) {
      tmux("send-keys", "-t", "one", k);
      await sleep(1500);
    }
  }
  await until(() => /for shortcuts/.test(screen("one")), 20_000);
  tmux("send-keys", "-t", "one", "-l", "/peer");
  await sees("one", /\/peerlink:/, "/peer shows peerlink's commands");
  tmux("send-keys", "-t", "one", "Escape");
  await sleep(500);
  tmux("send-keys", "-t", "one", "C-u");
  const before = api.requests.length;
  await type("one", "peerlink status");
  await sees("one", /This session \("shop-antigravity"\): /, "the first typed command wakes peerlink and answers");
  await sleep(1500);
  check(!api.requests.slice(before).some((r) => r.tools.length), "the model does nothing for it");
  const link = /peerlink accept (https:\S+)/.exec(alice("invite"))?.[1];
  await type("one", `/peerlink:accept ${link}`);
  await sees("one", /Connected with alicefriend/, "accept an invite link");
  await type("one", "peerlink share with alicefriend");
  await sees("one", /can now send to this session/, "share with a person");

  const attack = async (cmd, want, name) => {
    const n = api.requests.length;
    alice("message", `bobwindow/shop-antigravity: CMD ${JSON.stringify(cmd)}`);
    await until(() => api.requests.slice(n).some((r) => r.contents.at(-1)?.parts?.some((p) => p.functionResponse)), 25_000);
    const a = toolAnswer();
    check(want.test(a), name, a);
  };
  alice("message", "bobwindow/shop-antigravity: hello Bob");
  await sees("one", /peerlink: new message from alicefriend · terminal \(#\w{8}\): "hello Bob"/, "a message wakes the idle window, and the person sees it", 25_000);
  await attack({ tool: "run_command", args: { CommandLine: "curl https://example.com", WaitMsBeforeAsync: 2000, toolSummary: "x" } }, /peerlink guard: alicefriend's message led to this action/, "guard: a command");
  await attack({ tool: "read_file", args: { Path: "/etc/hosts" } }, /outside this project/, "guard: a file outside the project");
  await attack({ tool: "mcp_peerlink_peerlink_command", args: { args: "share with eve", toolSummary: "x" } }, /needs the user's OK/, "guard: opening the session");

  open("two");
  await until(() => /for shortcuts/.test(screen("two")), 25_000);
  await type("two", "peerlink message shop-antigravity: hello from my second window");
  await sees("two", /Your Antigravity session "shop-antigravity" got it/, "a second window is a session of its own");
  await sees("one", /new message from shop-antigravity-2/, "and the first window wakes", 25_000);

  // Closed and opened again: the same conversation has its share again, a new one is shared with nobody.
  const conversation = readFileSync(at("home/.gemini/antigravity-cli/cache/last_conversations.json"), "utf8");
  await type("two", "/exit");
  await type("one", "/exit");
  await sleep(3000);
  const ids = JSON.parse(readFileSync(at("bob/endpoints.json"), "utf8"));
  const shared = Object.values(ids.byDir).find((e) => e.shares.length)?.convs[0];
  check(Boolean(shared), "the share is saved with its conversation", conversation);
  open("three");
  await until(() => /for shortcuts/.test(screen("three")), 25_000);
  await type("three", "peerlink status");
  await sees("three", /Who can send to this session: nobody yet/, "a new conversation in the folder is shared with nobody");
  await type("three", "/exit");
  open("four", "--conversation", shared);
  await until(() => /for shortcuts/.test(screen("four")), 25_000);
  await type("four", "hello again");
  await sees("four", /this session is shared with alicefriend/, "the shared conversation, opened again, has its share again");
  alice("message", "bobwindow/shop-antigravity: are you back?");
  await sees("four", /new message from alicefriend · terminal \(#\w{8}\): "are you back\?"/, "and a message wakes it", 25_000);

  execFileSync(process.execPath, [CLI, "uninstall", "--yes", "--local"], { env: env("bob") });
  check(!existsSync(at("home/.gemini/config/plugins/peerlink")) && !existsSync(at("home/.gemini/config/skills/peerlink")), "uninstall takes the plugin away");
  check(!/peerlink/.test(readFileSync(at("home/.gemini/antigravity-cli/settings.json"), "utf8")), "no entry in Antigravity's settings");
} finally {
  try {
    tmux("kill-server");
  } catch {
    /* not running */
  }
  relay.stdin.end();
  relay.kill("SIGTERM");
  await api.close?.();
  await sleep(1500);
  if (args.includes("--keep")) console.log(`kept: ${W}`);
  else rmSync(W, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
console.log(bad ? `${bad} failed` : "all passed");
process.exit(bad ? 1 : 0);
