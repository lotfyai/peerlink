// A real setup on Windows, as a person does it: the package that npm would give, setup from Git Bash, then
// "peerlink whoami" in Git Bash, cmd, Windows PowerShell and PowerShell 7. The peerlink server runs on this computer.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const root = path.resolve(import.meta.dirname, "../..");
const work = "C:\\probe\\setup";
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
let bad = 0;
const check = (name, ok, more = "") => {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${more && !ok ? `\n${more}` : ""}`);
};
const relay = spawn(process.execPath, ["scripts/local-relay.mjs", "8799"], { cwd: root, stdio: ["pipe", "pipe", "inherit"] });
await new Promise((resolve) => createInterface(relay.stdout).on("line", (l) => l.includes("relay ready") && resolve()));
execFileSync("cmd.exe", ["/c", "npm", "pack", "--ignore-scripts", "--pack-destination", work], { cwd: path.join(root, "packages/peerlink"), stdio: ["ignore", "ignore", "inherit"] });
const tgz = path.join(work, readdirSync(work).find((f) => f.endsWith(".tgz"))).replaceAll("\\", "/");
const BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const npmDir = path.join(process.env.APPDATA, "npm");
mkdirSync(npmDir, { recursive: true });
const base = { ...process.env, PEERLINK_RELAY: "http://127.0.0.1:8799", PEERLINK_NO_CLIPBOARD: "1" };
const shells = (env) => [
  ["Git Bash", () => spawnSync(BASH, ["-lc", "peerlink whoami"], { encoding: "utf8", env })],
  ["cmd", () => spawnSync("cmd.exe", ["/c", "peerlink whoami"], { encoding: "utf8", env })],
  ["Windows PowerShell", () => spawnSync("powershell.exe", ["-NoProfile", "-Command", "peerlink whoami"], { encoding: "utf8", env })],
  ["PowerShell 7", () => spawnSync("pwsh.exe", ["-NoProfile", "-Command", "peerlink whoami"], { encoding: "utf8", env })],
];
// 1. npm's folder is on PATH, as after a normal Node.js install.
const env1 = { ...base, PATH: `${process.env.PATH};${npmDir}` };
const setup = (env, more = "") => spawnSync(BASH, ["-lc", `npx -y -p "${tgz}" peerlink setup --relay http://127.0.0.1:8799 ${more}`], { encoding: "utf8", env });
const s1 = setup(env1, "--username winuser");
console.log(`--- setup\n${s1.stdout}${s1.stderr}---`);
check("setup ends well", s1.status === 0);
const agentsOf = () => JSON.parse(readFileSync(path.join(process.env.USERPROFILE, ".peerlink", "install.json"), "utf8")).agents ?? [];
check("Claude Code and Codex are connected", ["claude-code", "codex"].every((a) => agentsOf().includes(a)), `${agentsOf()}\n${s1.stdout}`);
// (The line for a terminal that does not find the command names the package.)
check("no word about a missing command", !/npx -y peerlink-cli@/.test(s1.stdout), s1.stdout);
for (const [name, run] of shells(env1)) {
  const r = run();
  check(`peerlink whoami in ${name}`, r.status === 0 && /pl-[0-9A-Z]{4}-[0-9A-Z]{4}/.test(r.stdout), `${r.status} ${r.stdout} ${r.stderr}`);
}
// The text of a message reaches peerlink as it was typed.
const odd = spawnSync(BASH, ["-lc", `peerlink "/help & %PATH% 'x'"`], { encoding: "utf8", env: env1 });
check("Git Bash changes no argument", odd.stderr.includes(`"/help & %PATH% 'x'"`), `${odd.stdout}${odd.stderr}`);
/** The command as a person runs it in cmd; when it does not end, what runs then. */
const uninstall = (env) =>
  new Promise((resolve) => {
    const c = spawn("cmd.exe", ["/c", "peerlink uninstall --yes"], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let ended = "still runs";
    for (const x of [c.stdout, c.stderr]) x.on("data", (d) => (out += d));
    c.on("exit", (code) => (ended = `ended ${code}`));
    const t = setTimeout(() => {
      console.log(`HANGS (${ended})\n${out}\n${spawnSync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'node|cmd|bash|claude|codex|powershell|conhost' } | ForEach-Object { '' + $_.ProcessId + ' < ' + $_.ParentProcessId + ' ' + $_.CommandLine }"], { encoding: "utf8" }).stdout}`);
      process.exit(1);
    }, 90_000);
    c.on("close", (status) => (clearTimeout(t), resolve({ status, stdout: out, stderr: "" })));
  });
const un = await uninstall(env1);
console.log(`--- uninstall\n${un.stdout}${un.stderr}---`);
check("uninstall ends well", un.status === 0);
check("both files of the command are gone", !existsSync(path.join(npmDir, "peerlink")) && !existsSync(path.join(npmDir, "peerlink.cmd")));
// 2. No folder of this user is on PATH: setup says what works now, and new terminals find the command.
// (A stand-in for an agent in another folder: npm's folder is not on PATH here.)
const agents = "C:\\probe\\agents";
mkdirSync(agents, { recursive: true });
writeFileSync(path.join(agents, "codex.js"), 'console.log("codex-cli 0.178.0")');
writeFileSync(path.join(agents, "codex.cmd"), '@ECHO off\r\nSETLOCAL\r\nnode "%~dp0\\codex.js" %*\r\n');
const env2 = { ...base, PATH: process.env.PATH.split(";").filter((d) => !/\\(?:AppData|npm)\\/i.test(`${d}\\`)).concat(agents).join(";"), PEERLINK_BIN_DIR: path.join(process.env.USERPROFILE, "pl bin") };
const s2 = setup(env2);
console.log(`--- setup with no folder on PATH\n${s2.stdout}${s2.stderr}---`);
check("it says what to type now", /npx -y peerlink-cli@\d/.test(s2.stdout), s2.stdout);
const reg = () => spawnSync("reg.exe", ["query", "HKCU\\Environment", "/v", "Path"], { encoding: "utf8" }).stdout;
check("new terminals find it", reg().includes("pl bin"), reg());
const fresh = { ...env2, PATH: `${env2.PATH};${env2.PEERLINK_BIN_DIR}` };
for (const [name, run] of shells(fresh)) {
  const r = run();
  check(`a new terminal: ${name}`, r.status === 0, `${r.status} ${r.stdout} ${r.stderr}`);
}
const un2 = await uninstall(fresh);
check("uninstall takes the folder out of PATH", un2.status === 0 && !reg().includes("pl bin"), `${un2.stdout}${un2.stderr}${reg()}`);
const home = path.join(process.env.USERPROFILE, ".peerlink");
// (The last file goes a moment after the command: Windows keeps it while the command runs.)
for (let i = 0; i < 50 && existsSync(home); i++) await new Promise((r) => setTimeout(r, 200));
check("nothing of peerlink is left", !existsSync(home), existsSync(home) ? readdirSync(home, { recursive: true }).slice(0, 20).join("\n") : "");
relay.kill();
console.log(bad ? `${bad} failed` : "all good");
process.exit(bad ? 1 : 0);
