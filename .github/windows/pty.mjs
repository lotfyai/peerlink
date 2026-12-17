// What the Windows tests share: a terminal for one program, a model server on this computer that answers "ok" (no account, no
// internet), and the folders. PL_DRY=<folder>: a dry run on macOS before a run on GitHub, with every file in that folder.
import { spawn as start, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import http from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";

export const WIN = process.platform === "win32";
const PORT = process.env.PL_PORT ?? "8799";
if (!WIN && !process.env.PL_DRY) throw new Error("not on Windows: set PL_DRY to a test folder");
export const probe = WIN ? "C:\\probe" : process.env.PL_DRY;
/** The folder of the person (its .peerlink, .claude and .codex). */
export const me = WIN ? process.env.USERPROFILE : path.join(probe, "me");
/** A disk root. (Dry run: a folder; the rules for a disk are then not tested.) */
export const disk = WIN ? "C:\\" : path.join(probe, "disk");
export const npmDir = WIN ? path.join(process.env.APPDATA, "npm") : path.join(probe, "bin");
export const root = path.resolve(import.meta.dirname, "../..");
export const cli = path.join(process.env.PL_ROOT ?? root, "packages/peerlink/dist/cli.js");
export const peer = path.join(me, ".peerlink");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A command line as a person types it. */
export const line = (text) => (WIN ? ["cmd.exe", ["/c", text]] : ["/bin/sh", ["-c", text]]);
export const sh = (text, opts) => spawnSync(...line(text), { encoding: "utf8", ...opts });

/** The environment of a person: on Windows no variable names a folder, so a path that is written in two ways shows. */
export function personEnv(more = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH" && !/^(CLAUDE|CODEX|PEERLINK|AI_AGENT|ANTHROPIC)/.test(k)));
  Object.assign(env, { PEERLINK_RELAY: `http://127.0.0.1:${PORT}`, PEERLINK_NO_CLIPBOARD: "1", PATH: WIN ? `${process.env.PATH};${npmDir}` : `${npmDir}:${process.env.PATH}` });
  if (!WIN) Object.assign(env, { ...dryHomes(me), PEERLINK_ZSH_DIRS: "", XDG_DATA_HOME: path.join(probe, "data"), XDG_CONFIG_HOME: path.join(probe, "xdg"), SHELL: "/bin/sh", PEERLINK_KEYSTORE: "file", PEERLINK_PASSPHRASE: "dry run", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_AUTO_CONNECT_IDE: "false" });
  return Object.assign(env, more);
}
export const dryHomes = (dir) => ({ PEERLINK_HOME: path.join(dir, ".peerlink"), PEERLINK_BIN_DIR: WIN ? path.join(dir, "bin") : dir === me ? npmDir : path.join(dir, "bin"), CLAUDE_CONFIG_DIR: path.join(dir, ".claude"), CODEX_HOME: path.join(dir, ".codex") });

let bad = 0;
export const failed = () => bad;
export function check(name, ok, more = "") {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `\n${String(more).slice(-2500)}`}`);
  return Boolean(ok);
}
export const info = (text) => console.log(`     ${String(text).replace(/\s+/g, " ").trim().slice(0, 420)}`);

/** Does this process run? (A closed terminal ends peerlink's process at once on Windows, and its files in run stay.) */
export const alive = (pid) => { try { return process.kill(pid, 0); } catch (e) { return e.code === "EPERM"; } };
/** Processes of peerlink in Codex windows that sleep: run/z-<pid> (its Codex process, its folder). */
export const sleeping = () => (existsSync(path.join(peer, "run")) ? readdirSync(path.join(peer, "run")) : []).flatMap((f) => (/^z-\d+$/.test(f) ? [Number(f.slice(2))] : [])).filter(alive);
/** The memory of a process in MB. */
export function memory(pid) {
  const r = WIN ? spawnSync("powershell.exe", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).WorkingSet64`], { encoding: "utf8" }).stdout : String(Number(spawnSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).stdout) * 1024);
  return Math.round(Number(r) / 1048576);
}
/** Processes whose name or command line fits: "pid < parent name: command". */
export const table = (re) => (WIN ? spawnSync("powershell.exe", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { ($_.Name + ' ' + $_.CommandLine) -match '${re}' -and $_.Name -notmatch 'powershell|pwsh' } | ForEach-Object { [string]$_.ProcessId + ' < ' + $_.ParentProcessId + ' ' + $_.Name + ': ' + $_.CommandLine }`], { encoding: "utf8" }).stdout : spawnSync("/bin/sh", ["-c", `ps -axo pid=,ppid=,command= | grep -E '${re}' | grep -v 'grep -E'`], { encoding: "utf8" }).stdout).split(/\r?\n/).filter(Boolean).map((l) => l.slice(0, 230)).join("\n");
/** The programs whose command line has this text, and that still run. */
export const running = (text) => (WIN ? spawnSync("powershell.exe", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${text}') -and $_.Name -ne 'powershell.exe' } | ForEach-Object { [string]$_.ProcessId + ' ' + $_.CommandLine }`], { encoding: "utf8" }).stdout : spawnSync("/bin/sh", ["-c", `ps -axo pid=,command= | grep -F '${text}' | grep -v 'grep -F'`], { encoding: "utf8" }).stdout).trim();

/** The peerlink server on this computer. */
export async function relayHere() {
  const relay = start(process.execPath, ["scripts/local-relay.mjs", PORT], { cwd: process.env.PL_ROOT ?? root, stdio: ["pipe", "pipe", "inherit"] });
  // (Also when the script stops with an error.)
  process.on("exit", () => relay.kill());
  await new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error("the relay did not start in a minute (is its port free?)")), 60_000).unref();
    createInterface(relay.stdout).on("line", (l) => l.includes("relay ready") && resolve());
    relay.on("exit", (c) => reject(new Error(`the relay ended: ${c}`)));
  });
  relay.removeAllListeners("exit");
  return relay;
}

const clean = (s) => s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[?>]?[0-9;]*[A-Za-z]/g, (m) => (/[HCG]$/.test(m) ? " " : "")).replace(/\x1b[=>()][0-9A-B]?/g, "").replace(/[ \t]+/g, " ").replace(/(?: ?\r?\n ?)+/g, "\n");
const PY = "import os,pty,sys,select,fcntl,termios,struct\npid,fd=pty.fork()\nif pid==0:\n os.execvp(sys.argv[3],sys.argv[3:])\nfcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',int(sys.argv[2]),int(sys.argv[1]),0,0))\nwhile True:\n r,_,_=select.select([fd,0],[],[])\n if 0 in r:\n  b=os.read(0,65536)\n  if not b: break\n  os.write(fd,b)\n if fd in r:\n  try: b=os.read(fd,65536)\n  except OSError: break\n  if not b: break\n  os.write(1,b)\nos.close(fd)";
function pty(file, args, opts) {
  if (WIN) return createRequire("C:\\probe\\package.json")("@lydell/node-pty").spawn(file, args, { name: "xterm-256color", cols: 160, rows: 50, useConpty: true, ...opts });
  const c = start("/usr/bin/env", ["python3", "-c", PY, String(opts.cols ?? 160), "50", file, ...args], { cwd: opts.cwd, env: { ...opts.env, TERM: "xterm-256color" }, stdio: ["pipe", "pipe", "inherit"] });
  c.stdout.setEncoding("utf8");
  c.stdin.on("error", () => {});
  // (A program asks its terminal where the cursor is, and what it can do: a real one answers.)
  c.stdout.on("data", (d) => {
    if (d.includes("\x1b[6n")) c.stdin.write("\x1b[1;1R");
    if (d.includes("\x1b[c")) c.stdin.write("\x1b[?62;22c");
  });
  return { write: (s) => c.stdin.write(s), kill: () => c.stdin.end(), resize() {}, onData: (f) => c.stdout.on("data", f), onExit: (f) => c.on("exit", (exitCode) => f({ exitCode })) };
}
export function term(file, args, opts) {
  let all = "";
  let from = 0;
  const p = pty(file, args, opts);
  p.onData((d) => (all += d));
  let ended = null;
  p.onExit((e) => (ended = e));
  return {
    p,
    text: () => clean(all.slice(from)),
    mark: () => void (from = all.length),
    ended: () => ended,
    async type(s, enter = true) {
      for (const c of s) (p.write(c), await sleep(15));
      await sleep(400);
      if (enter) p.write("\r");
    },
    async see(re, ms = 20000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (re.test(clean(all.slice(from)))) return true;
        if (ended) break;
        await sleep(200);
      }
      return re.test(clean(all.slice(from)));
    },
  };
}
/** Type a line, wait for an answer. `again`: one more Enter when nothing came (a list can take the first one). */
export async function say(t, text, want, { ms = 25000, again = false } = {}) {
  t.mark();
  await t.type(text);
  let ok = await t.see(want, again ? 5000 : ms);
  if (!ok && again) (t.p.write("\r"), (ok = await t.see(want, ms)));
  await sleep(700);
  return { ok, text: t.text() };
}
/** Type a line, and wait for its result (not for words). */
export async function act(t, text, done, ms = 25000) {
  t.mark();
  await t.type(text);
  const ok = await until(done, ms);
  await sleep(700);
  return { ok, text: t.text() };
}
/** A question of peerlink in a terminal: the command waits. (Else it ends by itself.) */
export const ASKS = /Number:|\(y\/N\)|yes or no/i;
/** `peerlink <words>` of a person at a terminal, to its end (or to `want`). */
export async function terminal(env, words, want = ASKS, cwd = probe) {
  const t = term(process.execPath, [cli, ...words], { cwd, env, cols: 400 });
  await t.see(want, 25000);
  await sleep(500);
  const text = t.text();
  t.p.kill();
  return text.trim();
}
/** The two people become contacts, each in a terminal. */
export async function connect(a, b) {
  const link = /peerlink accept (\S+)/.exec(await terminal(a, ["invite"], /peerlink accept \S+/))?.[1];
  const before = contacts().length;
  const said = link ? await terminal(b, ["accept", link]) : "no link";
  // (This person's side hears it at the next connection.)
  if (link) await terminal(a, ["status"]);
  return check("the two people are contacts", await until(() => contacts().length > before), said);
}

export const helpers = () => (existsSync(path.join(peer, "run")) ? readdirSync(path.join(peer, "run")) : []).filter((f) => /^h-\d+\.json$/.test(f)).flatMap((f) => { try { return [JSON.parse(readFileSync(path.join(peer, "run", f), "utf8"))]; } catch { return []; } }).filter((h) => alive(h.pid));
export const sessions = () => (existsSync(path.join(peer, "endpoints.json")) ? Object.values(JSON.parse(readFileSync(path.join(peer, "endpoints.json"), "utf8")).byDir) : []);
/** The contacts of this person. */
export const contacts = () => (existsSync(path.join(peer, "contacts.json")) ? JSON.parse(readFileSync(path.join(peer, "contacts.json"), "utf8")).contacts ?? [] : []);
/** How many people a session of this computer is shared with. */
export const shares = (id) => sessions().find((e) => e.id === id)?.shares.length;
export async function until(f, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(400)) if (f()) return true;
  return Boolean(f());
}

/** The tools of a request of Codex: in "tools", or (newer models) in an item of the input, inside the namespace "functions". */
const codexTools = (j) => [...(Array.isArray(j.tools) ? j.tools : []), ...(Array.isArray(j.input) ? j.input : []).filter((x) => x.type === "additional_tools").flatMap((x) => x.tools ?? [])].flatMap((t) => (t.type === "namespace" && Array.isArray(t.tools) ? t.tools.map((x) => ({ name: t.name === "functions" ? x.name : `${t.name}.${x.name}`, type: x.type })) : [{ name: t.name ?? t.type, type: t.type }]));
/**
 * One call of the model in Codex's own form: { command }, { patch } or { many: [calls] } (only with "exec"). Newer models have one tool, "exec": JavaScript that
 * calls the others. "RAN" or "STOPPED" is then in its output, and the names of the tools in it.
 */
function codexCall(call, names, n) {
  const { command, patch } = call;
  const id = { id: `fc_${n}`, call_id: `call_${n}` };
  if (names.includes("exec")) {
    const run = (c) => (c.patch ? `tools.apply_patch(${JSON.stringify(c.patch)})` : `(tools.exec_command ? tools.exec_command({ cmd: ${JSON.stringify(c.command)} }) : tools.shell_command({ command: ${JSON.stringify(c.command)} }))`);
    const one = (c) => `(async () => { try { const r = await ${run(c)}; text("RAN " + (typeof r === "string" ? r : JSON.stringify(r))); } catch (e) { text("STOPPED " + String((e && e.message) || e)); } })()`;
    return { type: "custom_tool_call", ...id, name: "exec", input: `await Promise.all([${(call.many ?? [call]).map(one).join(", ")}]);\ntext("TOOLS " + ALL_TOOLS.map((t) => t.name).join(" "));` };
  }
  if (patch) return { type: "custom_tool_call", ...id, name: "apply_patch", input: patch };
  const tool = names.find((x) => /^(?:shell_command|exec_command|shell)$/.test(x)) ?? "shell_command";
  const args = tool === "exec_command" ? { cmd: command } : tool === "shell" ? { command: WIN ? ["powershell.exe", "-NoProfile", "-Command", command] : ["sh", "-c", command] } : { command };
  return { type: "function_call", ...id, name: tool, arguments: JSON.stringify(args) };
}

/** The texts after the last answer of the model and the last result of a tool: what the model must act on now. */
function newest(items, answered, result, texts) {
  const at = items.findLastIndex((x) => answered(x) || result(x));
  return JSON.stringify(items.slice(at + 1).map(texts));
}
/**
 * `act(text, tools)`: the tool calls that the model "wants" now: [{ name, input }] (Claude Code), or null for the answer "ok".
 * For Codex each call is { command }: a line for its shell tool.
 */
export async function modelServer(act = () => null) {
  const seen = [];
  let from = 0;
  let answers = 0;
  const s = http.createServer((q, r) => {
    let b = "";
    q.on("data", (d) => (b += d)).on("end", () => {
      seen.push({ url: q.url, body: b, at: Date.now() });
      let j = {};
      try {
        j = JSON.parse(b || "{}");
      } catch {
        /* not JSON */
      }
      if (/\/v1\/messages(\?|$)/.test(q.url)) {
        const msg = { id: `msg_${seen.length}`, type: "message", role: "assistant", model: j.model ?? "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
        if (!j.stream) return r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...msg, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }));
        r.writeHead(200, { "content-type": "text/event-stream" });
        const ev = (t, d) => r.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`);
        // (Claude Code puts texts of its own, and older results, into the same message as the person's line.)
        const parts = (j.messages ?? []).flatMap((x) => (Array.isArray(x.content) ? x.content : [{ type: "text", text: x.content }]).map((c) => ({ ...c, role: x.role })));
        const names = (j.tools ?? []).map((t) => t.name);
        const calls = names.includes("Read") ? act(newest(parts, (x) => x.role === "assistant", (x) => x.type === "tool_result", (x) => x), names)?.filter((c) => names.includes(c.name)) : null;
        ev("message_start", { message: msg });
        if (calls?.length)
          calls.forEach((c, index) => {
            ev("content_block_start", { index, content_block: { type: "tool_use", id: `toolu_pl${seen.length}x${index}`, name: c.name, input: {} } });
            ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(c.input) } });
            ev("content_block_stop", { index });
          });
        else {
          ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
          ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } });
          ev("content_block_stop", { index: 0 });
        }
        ev("message_delta", { delta: { stop_reason: calls?.length ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
        ev("message_stop", {});
        return r.end();
      }
      if (/\/responses/.test(q.url)) {
        r.writeHead(200, { "content-type": "text/event-stream" });
        const ev = (d) => r.write(`event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`);
        const id = `resp_${seen.length}`;
        const names = codexTools(j).map((t) => t.name);
        const call = names.length ? act(newest(Array.isArray(j.input) ? j.input : [], (x) => x.role === "assistant" || /_call$/.test(x.type ?? ""), (x) => /_output$/.test(x.type ?? ""), (x) => x.content ?? x), names)?.[0] : null;
        const item = call ? codexCall(call, names, seen.length) : { type: "message", role: "assistant", id: `m_${seen.length}`, content: [{ type: "output_text", text: "ok" }] };
        if (!call) answers++;
        ev({ type: "response.created", response: { id } });
        ev({ type: "response.output_item.done", item });
        ev({ type: "response.completed", response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } });
        return r.end();
      }
      r.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const json = (x) => {
    try {
      return JSON.parse(x.body);
    } catch {
      return {};
    }
  };
  return {
    url: `http://127.0.0.1:${s.address().port}`,
    seen,
    close: () => s.close(),
    /** How many turns of Codex the model ended with its answer. */
    ended: () => answers,
    /** In how many requests is this text? */
    asked: (word) => seen.slice(from).filter((x) => /messages|responses/.test(x.url) && x.body.includes(word)).length,
    /** The conversation of Codex in which the model got this text. (A request with no tools asks for a title, and has an id of its own.) */
    thread(word) {
      const x = seen.slice(from).filter((y) => /\/responses/.test(y.url) && y.body.includes(word)).map(json).find((y) => y.prompt_cache_key && codexTools(y).length);
      return x && /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/.exec(x.prompt_cache_key)?.[0];
    },
    /** How many times a conversation of Codex has this text (each request holds all of it), and since when that many. */
    times(re, thread) {
      let n = 0;
      let at = 0;
      for (const y of seen.slice(from)) {
        if (!/\/responses/.test(y.url) || !y.body.includes(`"prompt_cache_key":"${thread}`)) continue;
        const k = (y.body.match(re) ?? []).length;
        if (k > n) (n = k), (at = y.at);
      }
      return { n, at };
    },
    /** From now on "asked" counts new requests only. */
    fresh: () => void (from = seen.length),
    /** What the tool calls gave back, each one time: Claude Code's results, and the outputs of Codex. */
    results() {
      const all = new Map();
      for (const x of seen.map(json)) {
        for (const c of (x.messages ?? []).flatMap((y) => (Array.isArray(y.content) ? y.content : []))) if (c.type === "tool_result") all.set(c.tool_use_id, JSON.stringify(c.content));
        for (const c of Array.isArray(x.input) ? x.input : []) if (/_output$/.test(c.type ?? "")) all.set(c.call_id, JSON.stringify(c.output));
      }
      return [...all.values()];
    },
    /** The tools in the last request of Codex, and the request itself in short (its keys, the kinds of its items). */
    codex() {
      const x = seen.filter((y) => /\/responses/.test(y.url)).map(json).at(-1) ?? {};
      return `model ${x.model}; tools ${codexTools(x).map((t) => `${t.name} (${t.type})`).join(", ") || "none"}; keys ${Object.keys(x).join(" ")}; items ${(x.input ?? []).map((i) => i.type ?? i.role).join(" ")}`;
    },
  };
}
// (Windows refuses "make C:\\", also when it is there.)
export const dirs = (...all) => all.forEach((d) => existsSync(d) || mkdirSync(d, { recursive: true }));
