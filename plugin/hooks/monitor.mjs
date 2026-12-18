#!/usr/bin/env node
// peerlink's plugin monitor (plugin.json > experimental.monitors). Claude Code runs it for the whole
// session and turns every line it prints into an event that wakes the session. It prints only the
// short lines that this session's peerlink helper gives it ("peerlink: new message from Sara (id ...)"),
// never message text: the session reads the message itself with the read_held tool, as untrusted data.
// It prints nothing else (no errors, no status), because every line starts a turn.
import net from "node:net";
import { findHelper } from "./lib.mjs";
import { screenLine } from "./screen-rule.mjs";

const sessionId = process.env.CLAUDE_CODE_SESSION_ID ?? null;
let wait = 500;
/** The process of this Claude Code window: when it is gone (a window that was killed), this program ends too. */
let agent = Number(process.env.CLAUDE_PID) || 0;

function attach() {
  const helper = findHelper(sessionId);
  if (!helper?.sock) return retry();
  agent ||= helper.agent_pid ?? 0;
  const c = net.connect(helper.sock);
  c.setEncoding("utf8");
  let buf = "";
  let attached = false;
  c.on("connect", () => c.write(`${JSON.stringify({ event: "AdapterAttach", agent: "claude-monitor" })}\n`));
  c.on("data", (d) => {
    buf += d;
    if (buf.length > 1024 * 1024) return c.destroy();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!attached) {
        attached = line.trim() === "ok";
        if (attached) wait = 500;
        continue;
      }
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg?.type !== "inject" || typeof msg.text !== "string") continue;
      // One line, no control characters: the helper builds it from fixed templates and clean names.
      const text = msg.text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 600);
      if (text) process.stdout.write(`${screenLine(text, "monitor")}\n`);
      c.write(`${JSON.stringify({ event: "InjectResult", id: msg.id, ok: Boolean(text) })}\n`);
    }
  });
  c.on("error", () => {});
  c.on("close", () => retry());
}

function retry() {
  try {
    if (agent) process.kill(agent, 0);
  } catch (e) {
    if (e.code === "ESRCH") return process.exit(0);
  }
  // The helper starts with the session and restarts if it crashes: look for it again, slowly.
  setTimeout(attach, wait);
  wait = Math.min(wait * 2, 5000);
}

process.stdout.on("error", () => process.exit(0));
attach();
