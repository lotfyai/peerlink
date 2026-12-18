// peerlink "commands anywhere" on Windows: what filter.sh does on macOS and Linux (there is no sh on every Windows
// computer). "peerlink setup" copies this file to <peerlink home>/bin/peerlink-filter.mjs. On every prompt it looks at the
// first word. Only a prompt that starts with the word peerlink goes on to the runner (anywhere.ts), which checks it again.
// Anything else: no output, exit 0, and the prompt goes to the model as usual.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const home = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const codex = process.argv.includes("--codex");

/** peerlink is on in this session (its helper names this Claude Code process): the plugin's own fast path runs the command. */
function loadedHere() {
  const pid = Number(process.env.CLAUDE_PID);
  if (codex || !(pid > 1)) return false;
  for (const f of readdirSync(path.join(home, "run"))) {
    if (!/^h-\d+\.json$/.test(f)) continue;
    try {
      const r = JSON.parse(readFileSync(path.join(home, "run", f), "utf8"));
      if (!Array.isArray(r.ancestors) || !r.ancestors.includes(pid)) continue;
      process.kill(r.pid, 0); // throws when that helper is gone
      return true;
    } catch {
      /* not this one */
    }
  }
  return false;
}

/**
 * Codex: this conversation has an awake helper (run/t-<conversation> has its process id). Then every prompt goes to peerlink's
 * prompt hook. This entry is the only one for prompts, so a command never runs twice.
 */
function awake(input) {
  const id = String(JSON.parse(input).session_id ?? "");
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return false;
  const helps = (file = `t-${id}`) => {
    try {
      return process.kill(Number(readFileSync(path.join(home, "run", file), "utf8")), 0);
    } catch {
      return false; // (The file of a helper that was killed can still be there.)
    }
  };
  // It sleeps, and peerlink knows it or is awake in another conversation: this one is in front now.
  if (!helps()) {
    let on = false;
    try {
      on = readdirSync(path.join(home, "run")).some((n) => n.startsWith("t-") && helps(n)) || readFileSync(path.join(home, "endpoints.json"), "utf8").includes(JSON.stringify(id));
    } catch {
      /* peerlink was never used */
    }
    if (on) spawnSync(process.execPath, [path.join(home, "bin", "peerlink-hook.mjs"), "--user", "front", id], { stdio: "ignore", windowsHide: true });
  }
  if (!helps()) return false;
  const r = spawnSync(process.execPath, [path.join(home, "bin", "peerlink-hook.mjs"), "--user", "signal.mjs", "UserPromptSubmit", "--codex"], { input, encoding: "utf8", windowsHide: true, maxBuffer: 16 << 20 });
  if (r.stdout) process.stdout.write(r.stdout);
  return true;
}

/** A value that setup wrote in anywhere.env (NAME='...', as a shell reads it). */
const setting = (text, name) => new RegExp(`^${name}='(.*)'$`, "m").exec(text)?.[1]?.replaceAll("'\\''", "'") ?? "";

function main(input) {
  // Sessions of peerlink 0.2.x have their own fast path; a shell that Codex started for the model: nobody typed this.
  if (process.env.PEERLINK_LAUNCHER || process.env.CODEX_TOOL_CALL_ID) return;
  if (codex && awake(input)) return;
  // A prompt of only 8 digits, while a code of a mail waits for this account (run/code-open, or the older
  // run/code-<conversation>): the runner takes it as that code. With no such file the line goes to the model as before.
  const { prompt, session_id: id } = JSON.parse(input);
  const bare = typeof prompt === "string" && /^\s*[\d\u0660-\u0669\u06f0-\u06f9](?:[\s-]*[\d\u0660-\u0669\u06f0-\u06f9]){7}\s*$/u.test(prompt) && (existsSync(path.join(home, "run", "code-open")) || (typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id) && existsSync(path.join(home, "run", `code-${id}`))));
  // ("/peer status", "/peer-share sara": Claude Code. "$peerlink-message" is a row of Codex's "$" list.)
  if (!bare && !/^\s*(?:peerlink(?:\s|$)|\/peer(?:[\s-]|$)|\$peerlink(?:[\s:-]|$)|peer\s+accept\s+https:\/\/peerlink-cli\.com\/i\/)/i.test(String(prompt ?? ""))) return;
  try {
    if (loadedHere()) return;
  } catch {
    /* no run folder yet */
  }
  const env = readFileSync(path.join(home, "anywhere.env"), "utf8");
  const cli = path.join(setting(env, "PEERLINK_APP"), "dist", "cli.js");
  if (!existsSync(cli)) return;
  // The Node.js of setup is gone (an update, or a version switch): this one tells the person how to repair it.
  const own = setting(env, "PEERLINK_NODE");
  const there = existsSync(own);
  const other = setting(env, "PEERLINK_OWN_HOME");
  const r = spawnSync(there ? own : process.execPath, [cli, "anywhere-hook", ...process.argv.slice(2)], {
    input,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 << 20,
    env: { ...process.env, ...(other ? { PEERLINK_HOME: other } : {}), ...(there ? {} : { PEERLINK_REPAIR: "1" }) },
  });
  if (r.stdout) process.stdout.write(r.stdout);
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  try {
    main(input);
  } catch {
    /* never an error in front of the person: the prompt goes on */
  }
});
