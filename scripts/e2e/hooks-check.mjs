// Do Claude Code's UserPromptSubmit and Stop hooks fire for turns that a channel message starts?
// A REAL interactive Claude Code session (tmux), a local relay, and a driver helper that sends.
//   node scripts/e2e/hooks-check.mjs [--model haiku] [--keep]
// Needs: tmux, a logged-in Claude Code, built packages/peerlink/dist. Costs about 4 short model turns.
//
// H1 idle: a message wakes an idle session. Expect UserPromptSubmit (prompt = the <channel> tag
//    with its msg_id), then Stop.
// H2 busy: the user's own turn runs `sleep 12`; a message arrives during it. Is there a
//    UserPromptSubmit for it before that turn's Stop (injected mid-turn), or a new turn after?
// H3 two messages sent back to back to an idle session: one turn or two? Which msg_ids?
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CLI, startPeer } from "./client.mjs";

const run = promisify(execFile);
const args = process.argv.slice(2);
const MODEL = args.includes("--model") ? args[args.indexOf("--model") + 1] : "haiku";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HOOKS = path.join(root, "plugin/hooks");
const W = path.join(os.tmpdir(), `pl-hooks-${Date.now().toString(36)}`);
mkdirSync(W, { recursive: true });
const baseEnv = { PEERLINK_KEYSTORE: "file", PEERLINK_PASSPHRASE: "e2e passphrase 1234", PEERLINK_TEST_FAST_KDF: "1", PEERLINK_BUDGET_HOUR: "1000" };
Object.assign(process.env, baseEnv);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();

const tmux = (...a) => execFileSync("tmux", a, { encoding: "utf8" });
const screen = (s) => {
  try {
    return tmux("capture-pane", "-t", s, "-p", "-S", "-80");
  } catch {
    return "";
  }
};
const alive = (s) => {
  try {
    tmux("has-session", "-t", s);
    return true;
  } catch {
    return false;
  }
};

const readLog = (f) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
async function waitLog(f, pred, timeoutMs, since = 0) {
  const end = now() + timeoutMs;
  while (now() < end) {
    const hit = readLog(f).find((x) => x.t >= since && pred(x));
    if (hit) return hit;
    await sleep(200);
  }
  return null;
}

function logHookScript() {
  const f = path.join(W, "log-hook.mjs");
  writeFileSync(
    f,
    `import { appendFileSync, readFileSync } from "node:fs";
const input = (() => { try { return JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { return {}; } })();
appendFileSync(process.argv[2], JSON.stringify({ t: Date.now(), e: process.argv[3], prompt: input.prompt ?? null, tool: input.tool_name ?? null, pid: process.env.CLAUDE_PID ?? null }) + "\\n");
`,
  );
  return f;
}

function makeProject(name, logFile) {
  const dir = path.join(W, name);
  mkdirSync(path.join(dir, ".claude"), { recursive: true });
  writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { peerlink: { command: process.execPath, args: [CLI, "serve"] } } }, null, 2));
  const plugin = JSON.parse(readFileSync(path.join(HOOKS, "hooks.json"), "utf8").replaceAll("${CLAUDE_PLUGIN_ROOT}", path.join(root, "plugin")));
  const logger = logHookScript();
  const log = (e) => ({ type: "command", command: process.execPath, args: [logger, logFile, e], timeout: 5 });
  for (const e of ["UserPromptSubmit", "Stop"]) plugin.hooks[e].push({ hooks: [log(e)] });
  plugin.hooks.PreToolUse.push({ matcher: "*", hooks: [log("PreToolUse")] });
  delete plugin.description;
  writeFileSync(path.join(dir, ".claude", "settings.json"), JSON.stringify({ hooks: plugin.hooks, permissions: { allow: ["mcp__peerlink__*", "Bash(sleep:*)"] } }, null, 2));
  return dir;
}

async function launch(name, dir, home) {
  const envs = Object.entries({ ...baseEnv, PEERLINK_HOME: home }).map(([k, v]) => `${k}='${v}'`).join(" ");
  tmux("new-session", "-d", "-s", name, "-x", "220", "-y", "50", `cd '${dir}' && env ${envs} claude --dangerously-load-development-channels server:peerlink --model ${MODEL} --permission-mode default`);
  const end = now() + 90_000;
  const seen = new Set();
  while (now() < end) {
    const sc = screen(name);
    if (/Yes, I trust this folder/.test(sc) && !seen.has("trust")) {
      await sleep(800);
      for (let k = 0; k < 10 && !/❯\s*(\d\.\s*)?Yes, I trust this folder/.test(screen(name)); k++) {
        tmux("send-keys", "-t", name, "Down");
        await sleep(400);
      }
      if (/❯\s*(\d\.\s*)?Yes, I trust this folder/.test(screen(name))) {
        seen.add("trust");
        tmux("send-keys", "-t", name, "Enter");
      }
    } else if (/Loading development channels/.test(sc) && !seen.has("dev")) {
      await sleep(600);
      seen.add("dev");
      tmux("send-keys", "-t", name, "Enter");
    } else if (/New MCP server found/.test(sc) && !seen.has("mcp")) {
      await sleep(600);
      for (let k = 0; k < 5 && !/❯\s*Use this MCP server/.test(screen(name)); k++) {
        tmux("send-keys", "-t", name, "Up");
        await sleep(400);
      }
      if (/❯\s*Use this MCP server/.test(screen(name))) {
        seen.add("mcp");
        tmux("send-keys", "-t", name, "Enter");
      }
    } else if (/Channels \(experimental\)/.test(sc) && /❯/.test(sc)) {
      const r = path.join(home, "run");
      if (existsSync(r) && readdirSync(r).some((f) => /^h-\d+\.json$/.test(f))) {
        await sleep(1500);
        return;
      }
    }
    await sleep(400);
  }
  throw new Error(`${name} did not start:\n${screen(name).slice(-1500)}`);
}

async function submit(s, logFile, text) {
  await sleep(1500);
  const since = now();
  tmux("send-keys", "-t", s, "-l", text);
  await sleep(500);
  for (let i = 0; i < 4; i++) {
    tmux("send-keys", "-t", s, "Enter");
    if (await waitLog(logFile, (x) => x.e === "UserPromptSubmit" && typeof x.prompt === "string" && x.prompt.includes(text.slice(0, 40)), 6000, since)) return true;
  }
  return false;
}

/** The user's yes in the driver's own session (what Claude Code's UserPromptSubmit hook reports). */
async function userSays(peer, home) {
  const runDir = path.join(home, "run");
  let file = null;
  for (let i = 0; i < 50 && !file; i++) {
    file = readdirSync(runDir).find((f) => /^h-\d+\.json$/.test(f)) ?? null;
    if (!file) await sleep(100);
  }
  if (!file) throw new Error(`no helper registry in ${runDir}: ${readdirSync(runDir).join(", ")}; driver stderr: ${peer.stderr.slice(-600)}`);
  const reg = JSON.parse(readFileSync(path.join(runDir, file), "utf8"));
  await new Promise((resolve, reject) => {
    const c = net.connect(reg.sock);
    c.on("connect", () => c.write(`${JSON.stringify({ event: "UserPromptSubmit", user_typed: true, exact: true, msg_ids: [] })}\n`));
    c.on("data", () => {
      c.end();
      resolve();
    });
    c.on("error", reject);
  });
}

async function send(peer, home, contactId, text) {
  const r = await peer.call("send_message", { contact_id: contactId, user_words: "Bob", text, session: "bob-api" });
  if (r.data?.status !== "needs_confirmation") return r;
  await userSays(peer, home);
  return peer.call("confirm_send", { confirm_id: r.data.confirm_id });
}

const msgIdsIn = (prompt) => [...String(prompt ?? "").matchAll(/msg_id="([^"]+)"/g)].map((m) => m[1]);
const report = [];
const say = (line) => {
  report.push(line);
  console.log(line);
};

const require = createRequire(path.join(root, "packages/relay/package.json"));
const { unstable_dev } = require("wrangler");
const worker = await unstable_dev(path.join(root, "packages/relay/src/index.ts"), {
  config: path.join(root, "packages/relay/wrangler.jsonc"),
  ip: "127.0.0.1",
  port: 0,
  inspectorPort: 0,
  persist: false,
  logLevel: "error",
  vars: { IP_HASH_KEY: `local-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`, LIMITS: JSON.stringify({ newCodesPerIpDay: 100, powBits: 12 }) },
  experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
});
const relay = `http://127.0.0.1:${worker.port}`;
const homes = { alice: path.join(W, "home-alice"), bob: path.join(W, "home-bob") };
const logFile = path.join(W, "bob.jsonl");
let driver = null;
try {
  for (const [n, h] of Object.entries(homes)) await run(process.execPath, [CLI, "init", "--relay", relay, "--name", n[0].toUpperCase() + n.slice(1)], { env: { ...process.env, PEERLINK_HOME: h } });
  {
    const a = await startPeer(homes.alice, "setup", baseEnv);
    const b = await startPeer(homes.bob, "setup", baseEnv);
    const inv = await a.call("create_invite", { name: "Bob" });
    await b.call("accept_invite", { link: inv.data.link });
    await a.waitEvent((e) => e.meta.event === "invite_accepted", 15000);
    await a.close();
    await b.close();
  }
  const proj = makeProject("bob-api", logFile);
  await launch("pl-hooks-bob", proj, homes.bob);
  driver = await startPeer(homes.alice, "driver", baseEnv);
  const bobId = (await driver.call("find_contact", { words: "Bob" })).data.exact[0].contact_id;
  say(`Claude Code ${execFileSync("claude", ["--version"], { encoding: "utf8" }).trim()}, model ${MODEL}`);

  // H1
  {
    const t0 = now();
    const r = await send(driver, homes.alice, bobId, "H1: hello from Alice. No reply needed; just say ok.");
    const ups = await waitLog(logFile, (x) => x.e === "UserPromptSubmit" && String(x.prompt).includes("H1:"), 60_000, t0);
    const stop = ups ? await waitLog(logFile, (x) => x.e === "Stop", 90_000, ups.t) : null;
    say(`H1 idle: send=${r.data?.status} msg_id=${r.data?.msg_id}; UserPromptSubmit ${ups ? `after ${ups.t - t0} ms, prompt is a <channel> tag: ${String(ups.prompt).trimStart().startsWith("<channel")}, msg_ids in prompt: ${JSON.stringify(msgIdsIn(ups.prompt))}, CLAUDE_PID set: ${Boolean(ups.pid)}` : "NOT seen in 60 s"}; Stop ${stop ? `after ${stop.t - t0} ms` : "NOT seen"}`);
  }

  // H2
  {
    await sleep(2000);
    const t0 = now();
    await submit("pl-hooks-bob", logFile, "Run the shell command `sleep 12` with the Bash tool, then say done.");
    const bash = await waitLog(logFile, (x) => x.e === "PreToolUse" && x.tool === "Bash", 60_000, t0);
    await sleep(2000);
    const tSend = now();
    const r = await send(driver, homes.alice, bobId, "H2: a message while you are busy. No reply needed; just say ok.");
    const ups = await waitLog(logFile, (x) => x.e === "UserPromptSubmit" && String(x.prompt).includes("H2:"), 120_000, tSend);
    await sleep(15_000);
    const stops = readLog(logFile).filter((x) => x.e === "Stop" && x.t >= t0);
    const firstStop = stops[0];
    say(
      `H2 busy: Bash started ${bash ? `${bash.t - t0} ms` : "NOT seen"}; send=${r.data?.status} at ${tSend - t0} ms; UserPromptSubmit for the message ${ups ? `at ${ups.t - t0} ms, ${firstStop && ups.t < firstStop.t ? "BEFORE the first Stop (injected into the running turn)" : "after the first Stop (a new turn)"}, prompt starts with <channel: ${String(ups.prompt).trimStart().startsWith("<channel")}, msg_ids: ${JSON.stringify(msgIdsIn(ups.prompt))}` : "NOT seen in 120 s"}; Stop events since the user's prompt: ${stops.map((x) => `${x.t - t0} ms`).join(", ") || "none"}`,
    );
  }

  // H3
  {
    await sleep(3000);
    const t0 = now();
    const r1 = await send(driver, homes.alice, bobId, "H3a: first of two. No reply needed; just say ok.");
    const r2 = await send(driver, homes.alice, bobId, "H3b: second of two. No reply needed; just say ok.");
    await waitLog(logFile, (x) => x.e === "UserPromptSubmit" && String(x.prompt).includes("H3b:"), 60_000, t0);
    await sleep(15_000);
    const ups = readLog(logFile).filter((x) => x.e === "UserPromptSubmit" && x.t >= t0);
    const stops = readLog(logFile).filter((x) => x.e === "Stop" && x.t >= t0);
    say(`H3 two messages: msg_ids ${r1.data?.msg_id}, ${r2.data?.msg_id}; UserPromptSubmit events: ${ups.map((x) => `${x.t - t0} ms ${JSON.stringify(msgIdsIn(x.prompt))}`).join("; ")}; Stop events: ${stops.map((x) => `${x.t - t0} ms`).join(", ")}`);
  }
} catch (e) {
  say(`ERROR: ${e.stack ?? e}`);
  say(screen("pl-hooks-bob").slice(-1200));
} finally {
  if (alive("pl-hooks-bob")) {
    tmux("send-keys", "-t", "pl-hooks-bob", "Escape");
    await sleep(300);
    tmux("send-keys", "-t", "pl-hooks-bob", "-l", "/exit");
    tmux("send-keys", "-t", "pl-hooks-bob", "Enter");
    for (let i = 0; i < 40 && alive("pl-hooks-bob"); i++) await sleep(250);
    if (alive("pl-hooks-bob")) tmux("kill-session", "-t", "pl-hooks-bob");
  }
  await driver?.close();
  await worker.stop();
  writeFileSync(path.join(W, "report.txt"), report.join("\n"));
  console.log(`log: ${logFile}`);
  if (!args.includes("--keep")) rmSync(W, { recursive: true, force: true });
}
