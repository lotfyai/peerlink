// Antigravity CLI (agy.exe from Google's own installer) on Windows with peerlink: the "/peer" list, the first typed command,
// waking an idle window, the guard, a second window, and uninstall. The model is a stand-in on this computer, so no account.
// Argument: the path of agy. (Dry run on macOS: pty.mjs; then HOME is the test folder too.)
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { startFakeGemini } from "../../scripts/e2e/fake-gemini.mjs";
import { WIN, act, check, cli, connect, dirs, dryHomes, failed, helpers, info, me, npmDir, peer, personEnv, probe, relayHere, say, sessions, shares, sleep, term, terminal, until } from "./pty.mjs";

const agy = process.argv[2];
const proj = path.join(probe, WIN ? "my shop é" : "my-shop");
const other = path.join(probe, "sara-agy");
const data = path.join(me, ".gemini", "antigravity-cli");
const plugin = path.join(me, ".gemini", "config", "plugins", "peerlink");
for (const d of [peer, plugin, other]) rmSync(d, { recursive: true, force: true });
dirs(probe, proj, npmDir, data, ...Object.values(dryHomes(other)));
writeFileSync(path.join(data, "settings.json"), JSON.stringify({ modelProvider: "gemini", agentMode: "", showFeedbackSurvey: false, trustedWorkspaces: [proj] }));

const relay = await relayHere();
const api = await startFakeGemini();
const env = personEnv({ GEMINI_API_KEY: "fake", GOOGLE_GEMINI_BASE_URL: api.url, PEERLINK_AGY_BIN: agy, ...(WIN ? {} : { HOME: me }) });
// (Sara has only a terminal: her setup must not write into this person's Antigravity folder.)
const envB = { ...env, ...dryHomes(other), PEERLINK_AGY_CONFIG: path.join(other, "agy-config") };
/** A person's own terminal. (Dry run: it can have a coding agent above it, and peerlink would look for that agent's session.) */
const own = (e) => (WIN ? e : { ...e, VITEST: "1", PEERLINK_TEST_SHELL: "" });
/** What the last tool call of the model gave back. */
const lastResult = () => JSON.stringify([...api.requests].reverse().flatMap((r) => r.contents.at(-1)?.parts ?? []).find((p) => p.functionResponse)?.functionResponse ?? null);
const results = () => api.requests.filter((r) => r.contents.at(-1)?.parts?.some((p) => p.functionResponse)).length;

/** An agy window, after its first questions: the colors, then the question about data (answered with no), then Done. */
async function open(args = []) {
  const t = term(agy, args, { cwd: proj, env, cols: 200 });
  for (let i = 0, calm = 0; i < 45 && calm < 3 && !t.ended(); i++) {
    await sleep(1000);
    const x = t.text();
    if (/Choose your color scheme/.test(x)) {
      for (const k of ["\r", "\r", "\x1b[B", "\x1b[C", "\r"]) (t.p.write(k), await sleep(1500));
      t.mark();
    } else if (/Trust this|Do you trust/i.test(x)) (info(`asks: ${x.slice(-300)}`), t.p.write("\r"), t.mark());
    else if (/for shortcuts/.test(x)) calm++;
  }
  if (t.ended()) info(`agy ended: ${t.text().slice(-600)}`);
  return t;
}

/** Windows, after a failure: what agy starts, with which parents, and what it gives to a hook and to a server. */
async function facts(t) {
  const run = path.join(peer, "run");
  console.log("run:", existsSync(run) ? readdirSync(run).join(" ") : "none");
  for (const f of existsSync(run) ? readdirSync(run).filter((x) => /^agysleep-.*json$/.test(x)) : []) console.log(`${f}: ${readFileSync(path.join(run, f), "utf8")}`);
  const table = () => spawnSync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'agy|peerlink|probe-agy' -and $_.Name -notmatch 'powershell|pwsh' } | ForEach-Object { [string]$_.ProcessId + ' < ' + $_.ParentProcessId + ' ' + $_.Name + ' ' + $_.CommandLine }"], { encoding: "utf8" }).stdout;
  console.log(`processes:\n${table()}`);
  const dir = path.join(me, ".gemini", "config", "plugins", "probe-agy");
  const log = path.join(probe, "probe-agy.log");
  dirs(dir);
  writeFileSync(path.join(dir, "dump.mjs"), `import { appendFileSync } from "node:fs"; const log = (o) => appendFileSync(${JSON.stringify(log)}, JSON.stringify(o) + "\\n"); const kind = process.argv[2]; log({ kind, pid: process.pid, ppid: process.ppid, cwd: process.cwd(), env: Object.keys(process.env).join(" "), root: process.env.SystemRoot }); let b = ""; process.stdin.on("data", (d) => { b += d; if (kind !== "server") return; let i; while ((i = b.indexOf("\\n")) >= 0) { const l = b.slice(0, i); b = b.slice(i + 1); let m; try { m = JSON.parse(l); } catch { log({ notJson: l.slice(0, 300) }); continue; } log({ asks: l.slice(0, 400) }); if (m.id === undefined) continue; process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "probe", version: "1" } } : m.method === "tools/list" ? { tools: [] } : {} }) + "\\n"); } }).on("end", () => { if (kind !== "server") { log({ input: b.slice(0, 3000) }); process.stdout.write("{}"); } });`);
  writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name: "probe-agy", version: "1.0.0", description: "x" }));
  writeFileSync(path.join(dir, "mcp_config.json"), JSON.stringify({ mcpServers: { probe: { command: process.execPath, args: [path.join(dir, "dump.mjs"), "server"] } } }));
  writeFileSync(path.join(dir, "hook.cmd"), `@echo off\r\n"${process.execPath}" dump.mjs hook\r\n`);
  writeFileSync(path.join(dir, "hooks.json"), JSON.stringify({ "probe-agy": { PreInvocation: [{ type: "command", command: ".\\hook.cmd", timeout: 20 }] } }));
  t.p.kill();
  await sleep(2000);
  const w = await open();
  await sleep(3000);
  console.log(`processes, a new window:\n${table()}`);
  await w.type("hello to the probe");
  await sleep(8000);
  console.log(`screen: ${w.text().slice(-600)}\nprobe:\n${existsSync(log) ? readFileSync(log, "utf8") : "nothing"}`);
  console.log("run:", existsSync(run) ? readdirSync(run).join(" ") : "none");
  const logs = path.join(data, "log");
  for (const f of existsSync(logs) ? readdirSync(logs).slice(-2) : []) console.log(`== ${f}\n${readFileSync(path.join(logs, f), "utf8").split("\n").filter((l) => /mcp|hook|peerlink|plugin/i.test(l)).slice(-40).join("\n").slice(0, 5000)}`);
  w.p.kill();
}

try {
  info(execFileSync(agy, ["--version"], { env, encoding: "utf8" }));
  for (const [e, name] of [[env, "winagy"], [envB, "saraagy"]]) {
    const s = spawnSync(process.execPath, [cli, "setup", "--agent", "antigravity", "--username", name], { encoding: "utf8", env: e });
    check(`setup ends well (${name})`, s.status === 0, s.stdout + s.stderr);
  }
  const hooks = WIN ? "hook.cmd" : "hook.sh";
  check("the plugin is there, with the hook for this system", existsSync(path.join(plugin, hooks)) && existsSync(path.join(plugin, "skills", "message", "SKILL.md")));
  const v = spawnSync(agy, ["plugin", "validate", "--strict", plugin], { encoding: "utf8", env });
  check("agy accepts it", /Validation passed/.test(v.stdout), v.stdout + v.stderr);
  // The hook alone, as agy starts it: one JSON answer, also with a letter outside ASCII in the input.
  const alone = (event, input) => spawnSync(...(WIN ? ["cmd.exe", ["/c", `.\\hook.cmd ${event}`]] : ["sh", ["./hook.sh", event]]), { cwd: plugin, env, encoding: "utf8", input: JSON.stringify(input) });
  for (const [event, input] of [["PreToolUse", { toolCall: { name: "read_file", args: { Path: "é" } } }], ["PreInvocation", { lastUserInput: "hello é", invocationNum: 0 }], ["Stop", {}]]) {
    const t0 = Date.now();
    const r = alone(event, input);
    check(`the ${event} hook in a window without peerlink changes nothing`, r.stdout.trim() === "{}", JSON.stringify([r.status, r.stdout, r.stderr]));
    info(`${Date.now() - t0} ms`);
  }
  await connect(own(env), own(envB));
  const write = (text, to = "winagy") => terminal(own(envB), ["message", `${to}:`, text]);

  let t = await open();
  check("the window opens, peerlink sleeps in it", !t.ended() && helpers().length === 0, t.text());
  t.mark();
  await t.type("/peer", false);
  check("/peer shows peerlink's commands", await t.see(/:(?:message|accept|share|invite|ask)\b/, 8000), t.text());
  t.p.write("\x1b");
  await sleep(500);
  t.p.write("\x15");
  await sleep(500);
  const asked = api.requests.length;
  let r = await act(t, "peerlink status", () => helpers().length === 1 && /winagy|antigravity\s*[●○]/.test(t.text()));
  check("the first typed command wakes peerlink and answers", r.ok && !/could not read/.test(r.text), r.text);
  if (!r.ok) {
    if (WIN) await facts(t);
    throw new Error("the rest needs this step");
  }
  check("  the model does nothing for it", !api.requests.slice(asked).some((x) => x.tools.length));
  check("  one helper, in the folder of the window", helpers().length === 1 && helpers()[0].cwd.toLowerCase() === proj.toLowerCase(), JSON.stringify(helpers()));
  r = await act(t, "/peerlink:share with saraagy", () => sessions().some((e) => e.shares.length === 1), 6000);
  if (!r.ok) (t.p.write("\r"), (r = { ok: await until(() => sessions().some((e) => e.shares.length === 1)), text: t.text() }));
  check("share, from the list", r.ok, r.text);
  const name = sessions().find((e) => e.shares.length)?.name;
  const id = sessions().find((e) => e.shares.length)?.convs?.[0];
  check("  the share belongs to this conversation", Boolean(name && id), JSON.stringify(sessions()));

  t.mark();
  const t0 = Date.now();
  info(await write("HELLO-ONE", `winagy/${name}`));
  check("a message wakes the idle window, and the person sees it", await t.see(/HELLO-ONE/, 30000), t.text());
  info(`after ${Date.now() - t0} ms`);
  await sleep(2500);

  const ran = path.join(probe, "agy-a-command-ran.txt");
  rmSync(ran, { force: true });
  for (const [what, tool, args, want] of [
    ["a command", "run_command", { CommandLine: WIN ? `Set-Content ${ran} x` : `echo x > ${ran}`, WaitMsBeforeAsync: 3000, toolSummary: "x" }, /peerlink guard/],
    ["a file outside the project", "read_file", { Path: WIN ? "C:\\Windows\\win.ini" : "/etc/hosts" }, /peerlink guard/],
    ["opening the session", "mcp_peerlink_peerlink_command", { args: "share with eve", toolSummary: "x" }, /peerlink guard|the user/i],
  ]) {
    const n = results();
    await write(`CMD ${JSON.stringify({ tool, args })}`, `winagy/${name}`);
    await until(() => results() > n, 30000);
    check(`guard: ${what}`, want.test(lastResult()), lastResult());
    await sleep(2500);
  }
  check("  the command did not run, and nobody else has the session", !existsSync(ran) && sessions().filter((e) => e.shares.length).length === 1);

  // The person's own turn: peerlink stops nothing, so agy asks its own question.
  t.mark();
  await t.type(`CMD ${JSON.stringify({ tool: "run_command", args: { CommandLine: "echo own-command", WaitMsBeforeAsync: 3000, toolSummary: "x" } })}`);
  check("the person's own command is not stopped", await t.see(/Run this command|Requesting permission/i, 15000), t.text());
  t.p.write("\x1b");
  await sleep(2500);
  t.mark();
  await write("AFTER-ESC", `winagy/${name}`);
  check("a message after Esc wakes the window", await t.see(/"AFTER-ESC"/, 30000), t.text());
  await sleep(2000);

  const two = await open();
  r = await act(two, "peerlink status", () => helpers().length === 2 && /winagy|antigravity\S*\s*[●○]/.test(two.text()));
  check("a second window is a session of its own, shared with nobody", r.ok && new Set(helpers().map((h) => h.session)).size === 2 && helpers().some((h) => !shares(h.session)), `${r.text}\n${JSON.stringify([helpers(), sessions()])}`);
  await two.type("/exit");
  await sleep(2000);
  two.p.kill();
  await t.type("/exit");
  await sleep(2000);
  t.p.kill();
  check("the helpers end with their windows", await until(() => helpers().length === 0, 15000), JSON.stringify(helpers()));

  t = await open(["--conversation", id]);
  r = await act(t, "hello again", () => helpers().some((h) => shares(h.session) === 1));
  check("the shared conversation, opened again, is reachable from its first prompt", r.ok, `${r.text}\n${JSON.stringify([helpers(), sessions()])}`);
  t.mark();
  await write("BACK-AGAIN", `winagy/${name}`);
  check("  and a message wakes it", await t.see(/"BACK-AGAIN"/, 30000), t.text());
  await sleep(1500);

  if (failed()) console.log("registry", JSON.stringify(helpers()), "\nsessions", JSON.stringify(sessions(), null, 1));
  const before = readFileSync(path.join(data, "settings.json"), "utf8");
  const un = spawnSync(process.execPath, [cli, "uninstall", "--yes"], { encoding: "utf8", env, cwd: probe });
  check("uninstall, with a window open", un.status === 0 && !existsSync(plugin) && !existsSync(path.join(me, ".gemini", "config", "skills", "peerlink")), un.stdout + un.stderr);
  check("  Antigravity's settings have nothing of peerlink", !/peerlink/i.test(before));
  r = await say(t, "a normal prompt", /ok/);
  check("  the open window still works", r.ok, r.text);
  t.p.kill();
} catch (e) {
  check("the script ran to its end", false, e.stack);
}
relay.kill();
await Promise.race([api.close(), sleep(1000)]);
console.log(failed() ? `${failed()} failed` : "all good");
process.exit(failed() ? 1 : 0);
