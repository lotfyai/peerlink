// "peerlink opencode" on Windows: OpenCode starts in its window, and peerlink's helper in it. (Antigravity CLI: agy.mjs.)
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { sleep, term } from "./pty.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const D = "C:\\probe\\José o";
rmSync(D, { recursive: true, force: true });
const proj = `${D}\\my shop`;
for (const d of [proj, `${D}\\xdg`]) mkdirSync(d, { recursive: true });
const relay = spawn(process.execPath, ["scripts/local-relay.mjs", "8799"], { cwd: root, stdio: ["pipe", "pipe", "inherit"] });
await new Promise((r) => createInterface(relay.stdout).on("line", (l) => l.includes("relay ready") && r()));
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH")), XDG_CONFIG_HOME: `${D}\\xdg`, XDG_DATA_HOME: `${D}\\data`, CODEX_HOME: `${D}\\codex`, CLAUDE_CONFIG_DIR: `${D}\\claude`, PEERLINK_HOME: `${D}\\peer home`, PEERLINK_BIN_DIR: `${D}\\bin`, PEERLINK_RELAY: "http://127.0.0.1:8799", PEERLINK_NO_CLIPBOARD: "1", PATH: `${D}\\bin;${process.env.PATH}` };
let bad = 0;
const check = (name, ok, more = "") => (ok || bad++, console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `\n${String(more).slice(-2500)}`}`));
const s = spawnSync(process.execPath, [path.join(root, "packages/peerlink/dist/cli.js"), "setup", "--agent", "opencode", "--username", "winagents"], { encoding: "utf8", env });
check("setup with OpenCode", s.status === 0, s.stdout + s.stderr);
console.log(s.stdout);
const helpers = () => (existsSync(`${env.PEERLINK_HOME}\\run`) ? readdirSync(`${env.PEERLINK_HOME}\\run`).filter((f) => /^h-\d+\.json$/.test(f)).map((f) => JSON.parse(readFileSync(`${env.PEERLINK_HOME}\\run\\${f}`, "utf8"))) : []);
for (const agent of ["opencode"]) {
  const t = term("cmd.exe", ["/c", `peerlink ${agent}`], { cwd: proj, env });
  for (let i = 0; i < 60 && !helpers().length; i++) await sleep(1000);
  await sleep(3000);
  check(`peerlink ${agent}: peerlink runs in its window`, helpers().length === 1 && !t.ended(), `${JSON.stringify(helpers())}\nended ${JSON.stringify(t.ended())}\n${t.text()}`);
  t.p.kill();
  for (let i = 0; i < 20 && helpers().some((h) => { try { return process.kill(h.pid, 0); } catch { return false; } }); i++) await sleep(500);
  for (const f of existsSync(`${env.PEERLINK_HOME}\\run`) ? readdirSync(`${env.PEERLINK_HOME}\\run`) : []) if (/^h-/.test(f)) rmSync(`${env.PEERLINK_HOME}\\run\\${f}`, { force: true });
}
relay.kill();
console.log(bad ? `${bad} failed` : "all good");
process.exit(bad ? 1 : 0);
