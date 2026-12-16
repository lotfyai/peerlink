#!/usr/bin/env node
// peerlink's part of Claude Code's status line (sessions started with peerlink). Claude Code runs it on
// almost every update, so it is small: Node's own modules only (no peerlink program, no crypto). It runs
// the user's own status line first, then adds who can reach this session and the last message.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AZURE, STATUS_COLORS, lightBackground, paint } from "./colors.mjs";

const home = () => process.env.PEERLINK_HOME || path.join(os.homedir(), ".peerlink");
const readJson = (f) => {
  try {
    return JSON.parse(readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};
const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 20);
const WORDS = { sent: "sent", delivered: "delivered", queued: "queued", waiting_open: "waiting", started: "reading", waiting_approval: "waiting for approval", done: "done", replied: "replied", refused: "refused", closed: "closed", lost: "lost", expired: "expired", failed: "failed" };

async function readStdin() {
  if (process.stdin.isTTY) return "";
  return new Promise((resolve) => {
    let buf = "";
    // At most half a second of waiting; the timer must not keep the process alive after the input ends.
    const timer = setTimeout(() => resolve(buf), 500);
    timer.unref();
    process.stdin.on("data", (d) => (buf += d));
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolve(buf);
    });
  });
}

export async function main() {
  const input = await readStdin();
  let info = {};
  try {
    info = JSON.parse(input);
  } catch {
    /* no input */
  }
  // 1. The user's own status line, if they have one (never peerlink's own: no loop).
  let own = "";
  try {
    const cfg = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
    const s = readJson(path.join(cfg, "settings.json"));
    const c = s?.statusLine?.type === "command" && typeof s.statusLine.command === "string" ? s.statusLine.command : "";
    if (c && !c.includes("status-line")) own = execSync(c, { input, encoding: "utf8", timeout: 2000, stdio: ["pipe", "pipe", "ignore"] }).split("\n")[0].trimEnd();
  } catch {
    /* their command failed: peerlink's part only */
  }
  // 2. The mark (peer>●<link, only the dot is Azure), this session's status (a dot in the status color
  // and a word), and who can reach it: the people it is shared with and my own linked sessions. A
  // shared session must never be forgotten. Not shared: two dim words.
  const color = !process.env.NO_COLOR && process.env.TERM !== "dumb";
  const dim = (t) => (color ? `\x1b[2m${t}\x1b[22m` : t);
  const dot = (hex) => (color ? paint(hex, "●") : "●");
  const palette = STATUS_COLORS[lightBackground() ? "light" : "dark"];
  const list = (xs) => `${xs.slice(0, 3).join(", ")}${xs.length > 3 ? ` +${xs.length - 3}` : ""}`;
  const dir = info.workspace?.project_dir || info.workspace?.current_dir || info.cwd || process.cwd();
  const ep = readJson(path.join(home(), "endpoints.json"))?.byDir?.[path.resolve(dir)];
  const contacts = readJson(path.join(home(), "contacts.json"))?.contacts ?? [];
  const state = readJson(path.join(home(), "state.json"));
  const names = (ep?.shares ?? []).map((code) => clean(contacts.find((c) => c.code === code)?.name ?? code));
  const linked = (state?.links ?? []).filter((l) => ep?.id && l.from === ep.id).map((l) => clean(l.name));
  const reach = [names.length ? `shared with ${list(names)}` : "", linked.length ? `linked with ${list(linked)}` : ""].filter(Boolean);
  // The helper writes run/state-<session>.json (online, working, lost, failed); a helper that is gone: closed.
  let status = null;
  const st = ep?.id ? readJson(path.join(home(), "run", `state-${ep.id}.json`)) : null;
  if (st && typeof st.state === "string" && palette[st.state]) {
    let alive = false;
    try {
      process.kill(Number(st.pid), 0);
      alive = true;
    } catch {
      /* gone */
    }
    status = alive ? st.state : "closed";
  }
  let part = [status ? `${dot(palette[status])} ${status}` : "", reach.length ? reach.join(" · ") : dim("not shared")].filter(Boolean).join(" · ");
  // 3. The last message from this computer and its state, while it is recent (one hour).
  const o = state?.outgoing?.at(-1);
  const e = o ? (o.timeline ?? [{ state: "sent", at: o.sent_at }]).at(-1) : null;
  const ago = (at) => {
    const mins = Math.max(0, Math.round((Date.now() - at) / 60_000));
    return mins < 1 ? "now" : `${mins}m ago`;
  };
  // A notice for the person (for example "Sara accepted your invite"), for 10 minutes, when it is newer.
  const n = st?.notice && typeof st.notice.text === "string" && Number.isFinite(st.notice.at) && Date.now() - st.notice.at < 600_000 ? st.notice : null;
  if (n && !(o && e && e.at > n.at)) part += ` · ${String(n.text).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80)} ${ago(n.at)}`;
  else if (o && e && Date.now() - e.at < 3_600_000) part += ` · ${clean(o.name)} ${WORDS[e.state] ?? e.state} ${ago(e.at)}`;
  process.stdout.write(`${own ? `${own} · ` : ""}peer>${dot(AZURE)}<link  ${part}\n`);
}

// Run directly (Claude Code's statusLine command), not when imported by the peerlink command line.
if (process.argv[1] && path.basename(process.argv[1]) === "status-line.mjs") await main();
