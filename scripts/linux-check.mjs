// Linux check of the hook-to-helper mapping, run inside a container:
//   node scripts/linux-check.mjs
// It starts a real helper as a child (like an agent does), then runs:
//   - the Claude Code hook lookup (CLAUDE_PID among the helper's ancestors),
//   - the Gemini CLI hook (nearest shared ancestor, request/response on the socket),
// and prints one PASS/FAIL line per check with the time each hook took.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(root, "packages/peerlink/dist/cli.js");
const home = mkdtempSync(path.join(os.tmpdir(), "pl-linux-"));
const env = { ...process.env, PEERLINK_HOME: home, PEERLINK_KEYSTORE: "file", PEERLINK_PASSPHRASE: "linux check 1234", PEERLINK_TEST_FAST_KDF: "1", PEERLINK_AGENT: "gemini", PEERLINK_NAME: "linux-check" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const say = (ok, name, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

function runNode(args, extraEnv = {}, stdin = "") {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const c = spawn(process.execPath, args, { env: { ...env, ...extraEnv }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.stdin.end(stdin);
    c.on("exit", (code) => resolve({ code, out, err, ms: performance.now() - t0 }));
  });
}

console.log(`node ${process.version} on ${os.platform()} ${os.arch()} (${os.release()}); ps ${existsSync("/bin/ps") || existsSync("/usr/bin/ps") ? "present" : "missing"}`);
await runNode([CLI, "init", "--name", "Linux"]);
// The helper, started like an agent starts its MCP server: a direct child of this process.
const helper = spawn(process.execPath, [CLI, "serve"], { env, stdio: ["pipe", "ignore", "pipe"] });
let helperErr = "";
helper.stderr.on("data", (d) => (helperErr += d));
const runDir = path.join(home, "run");
let reg = null;
for (let i = 0; i < 100 && !reg; i++) {
  await sleep(100);
  const f = existsSync(runDir) ? readdirSync(runDir).find((x) => /^h-\d+\.json$/.test(x)) : null;
  if (f) reg = JSON.parse(readFileSync(path.join(runDir, f), "utf8"));
}
say(Boolean(reg), "helper writes its registry and socket", reg ? `ancestors ${reg.ancestors.slice(0, 3).join(",")}; this process ${process.pid}` : helperErr.slice(-500));
if (reg) {
  say(reg.ancestors.includes(process.pid), "the helper's ancestors contain the process that started it");
  // Claude Code style: the hook gets CLAUDE_PID = the agent's pid.
  const libUrl = `file://${path.join(root, "plugin/hooks/lib.mjs")}`;
  const claude = await runNode(["--input-type=module", "-e", `import { findHelper } from ${JSON.stringify(libUrl)}; const h = findHelper(null); process.stdout.write(h ? h.sock : "none");`], { CLAUDE_PID: String(process.pid) });
  say(claude.out === reg.sock, "Claude Code hook finds the helper through CLAUDE_PID", `${claude.ms.toFixed(0)} ms${claude.out === reg.sock ? "" : `; got ${claude.out} ${claude.err.slice(-300)}`}`);
  // Gemini CLI style: no pid variable; the nearest shared ancestor, then a request on the socket.
  // One event waits for this session (as if a peer message had arrived).
  const stateFile = path.join(home, "state.json");
  const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { v: 1, relays: {}, sessions: {}, invites: {} };
  st.held = [{ id: "01LINUXCHECK", key: "pl-TEST-TEST", name: "Tester", content: "hello from the linux check", meta: { kind: "peer", from_name: "Tester", msg_id: "01LINUXCHECK" }, at: Date.now(), why: "not_pushed", session: "linux-check" }];
  writeFileSync(stateFile, JSON.stringify(st));
  const gem = await runNode([path.join(root, "packages/peerlink/dist/gemini-hook.js"), "AfterTool"], {}, JSON.stringify({ hook_event_name: "AfterTool", cwd: process.cwd() }));
  const ctx = (() => {
    try {
      return JSON.parse(gem.out).hookSpecificOutput.additionalContext;
    } catch {
      return "";
    }
  })();
  say(ctx.includes("hello from the linux check") && ctx.includes("[peerlink] Message from Tester"), "Gemini CLI hook finds the helper (nearest shared ancestor) and gets the waiting message", `${gem.ms.toFixed(0)} ms${ctx ? "" : `; out ${gem.out.slice(0, 200)} ${gem.err.slice(-300)}`}`);
}
helper.stdin.end();
await sleep(500);
helper.kill("SIGTERM");

// Like `npx peerlink-cli serve`: a shell sits between the agent and the helper.
{
  const home2 = mkdtempSync(path.join(os.tmpdir(), "pl-linux2-"));
  const env2 = { ...env, PEERLINK_HOME: home2 };
  await new Promise((r) => spawn(process.execPath, [CLI, "init", "--name", "Linux2"], { env: env2, stdio: "ignore" }).on("exit", r));
  const viaShell = spawn("sh", ["-c", `"${process.execPath}" "${CLI}" serve; true`], { env: env2, stdio: ["pipe", "ignore", "ignore"] });
  const run2 = path.join(home2, "run");
  let reg2 = null;
  for (let i = 0; i < 100 && !reg2; i++) {
    await sleep(100);
    const f = existsSync(run2) ? readdirSync(run2).find((x) => /^h-\d+\.json$/.test(x)) : null;
    if (f) reg2 = JSON.parse(readFileSync(path.join(run2, f), "utf8"));
  }
  const libUrl = `file://${path.join(root, "plugin/hooks/lib.mjs")}`;
  const r = await runNode(["--input-type=module", "-e", `import { findHelper } from ${JSON.stringify(libUrl)}; const h = findHelper(null); process.stdout.write(h ? h.sock : "none");`], { PEERLINK_HOME: home2, CLAUDE_PID: String(process.pid) });
  say(Boolean(reg2) && r.out === reg2.sock, "Claude Code hook finds a helper started through a shell (npx)", reg2 ? `helper ancestors ${reg2.ancestors.slice(0, 3).join(",")}` : "no registry");
  viaShell.stdin.end();
  await sleep(300);
  viaShell.kill("SIGTERM");
  rmSync(home2, { recursive: true, force: true });
}
rmSync(home, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
