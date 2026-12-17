#!/usr/bin/env node
// peerlink's part of Claude Code's status line (sessions started with peerlink). Claude Code runs it on
// almost every update, so it is small: Node's own modules only (no peerlink program, no crypto). It runs
// the user's own status line first, then adds who can reach this session and one recent item (a notice, the
// last message, or this session's newest task).
import { execFileSync, execSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AZURE, STATUS_COLORS, TASK_WORDS, lightBackground, paint } from "./colors.mjs";

const sameFolder = (a, real) => {
  try {
    // (The same folder as the system writes it: on Windows "c:\\Shop" is "C:\\shop".)
    return realpathSync.native(a) === realpathSync.native(real);
  } catch {
    return false;
  }
};

const home = () => process.env.PEERLINK_HOME || path.join(os.homedir(), ".peerlink");
const readJson = (f) => {
  try {
    return JSON.parse(readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};
const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 20);
// A message's "started" means their session began to read it, "done" that it was read (the words of
// "peerlink status"); a task's "started" and "done" keep their own words.
const WORDS = { ...TASK_WORDS, started: "reading", done: "read" };
/** A task in one of these states is over: it stays in the bar for 10 minutes (an open one for an hour). */
const TASK_OVER = new Set(["done", "replied", "refused", "failed", "expired"]);
const wordOf = (words, state) => (Object.hasOwn(words, state) ? words[state] : clean(state));

/**
 * Each conversation has its own session: the one that this Claude Code process has (holder), else the one that knows this
 * conversation. Nothing for a conversation that has none yet: an earlier one in this folder can be shared, this one is not.
 */
function ofThisWindow(byDir, folder, conversation) {
  if (!folder) return folder;
  const all = [folder, ...Object.values(byDir).filter((e) => e?.window && !e.parked && e.dir === folder.dir)];
  const mine = (pid) => all.find((e) => e.holder?.pid === pid);
  let pid = Number(process.env.CLAUDE_PID) || process.ppid;
  for (let i = 0; i < 5 && pid > 1; i++) {
    const hit = mine(pid);
    if (hit) return hit;
    try {
      pid = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8", timeout: 1000 }));
    } catch {
      break;
    }
  }
  const known = all.find((e) => typeof conversation === "string" && Array.isArray(e.convs) && e.convs.includes(conversation));
  return known ?? (folder.holder || folder.convs?.length ? undefined : folder);
}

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
  const dir = info.workspace?.project_dir || info.workspace?.current_dir || info.cwd || process.cwd();
  // 1. The project's shared status line (peerlink's setting replaced it here), else the user's own one
  // (never peerlink's own: no loop).
  let own = "";
  try {
    const cfg = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
    const commandIn = (f) => {
      const l = readJson(f)?.statusLine;
      return l?.type === "command" && typeof l.command === "string" && !/(peerlink|cli\.js)\S*\s+status-line|hooks\/status-line\.mjs/.test(l.command) ? l.command : "";
    };
    const c = commandIn(path.join(dir, ".claude", "settings.json")) || commandIn(path.join(cfg, "settings.json"));
    if (c) own = execSync(c, { input, encoding: "utf8", timeout: 2000, stdio: ["pipe", "pipe", "ignore"] }).split("\n")[0].trimEnd();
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
  const byDir = readJson(path.join(home(), "endpoints.json"))?.byDir;
  let ep = byDir?.[path.resolve(dir)];
  try {
    const real = realpathSync(dir);
    ep ??= byDir?.[real];
    // First opened through a link (a symlink): the same session, under its first path.
    ep ??= Object.entries(byDir ?? {}).find(([k, e]) => k === e?.dir && k !== real && sameFolder(k, real))?.[1];
  } catch {
    /* the folder is gone */
  }
  ep = ofThisWindow(byDir, ep, info.session_id);
  const contacts = readJson(path.join(home(), "contacts.json"))?.contacts ?? [];
  const state = readJson(path.join(home(), "state.json"));
  const names = (ep?.shares ?? []).filter((code) => !contacts.find((c) => c.code === code)?.blocked).map((code) => clean(contacts.find((c) => c.code === code)?.name ?? code));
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
  // Someone asks for access: beside the sharing status, until it is answered.
  const asks = (Array.isArray(state?.requests_in) ? state.requests_in : []).filter((r) => r?.state === "pending" && r.quiet !== true && contacts.some((c) => c.code === r.from && !c.blocked));
  if (asks.length) {
    const who = clean(contacts.find((c) => c.code === asks.at(-1).from)?.name ?? asks.at(-1).name);
    part = `${part} · ${who} asks for access${asks.length > 1 ? ` (+${asks.length - 1})` : ""}: peerlink allow ${who.toLowerCase()}`;
  }
  // Its MCP ("peerlink mcp"): an open door is never forgotten. A chat app that came in the last 10 minutes says how to put it out.
  const door = ep?.id ? readJson(path.join(home(), "mcp.json"))?.doors?.[ep.id] : null;
  if (door) {
    const fresh = Object.values(door.apps ?? {}).filter((a) => Date.now() - Number(a?.at) < 10 * 60_000).at(-1);
    const apps = [...new Set(Object.values(door.apps ?? {}).map((a) => clean(a?.name)))];
    part = `${part} · mcp: ${apps.length ? list(apps) : "open"}${fresh ? ` · ${clean(fresh.name)} is connected now. Not you? peerlink mcp stop` : ""}`;
  }
  // 3. One recent item, so the bar stays one line: the newest of a notice for the person (10 minutes), the last
  // message from this computer and its state (one hour), and this session's newest task.
  const now = Date.now();
  const ago = (at) => {
    const mins = Math.max(0, Math.round((now - at) / 60_000));
    return mins < 1 ? "now" : `${mins}m ago`;
  };
  const lastStep = (o) => (Array.isArray(o.timeline) && o.timeline.length ? o.timeline : [{ state: "sent", at: o.sent_at }]).at(-1);
  const items = [];
  // A notice (for example "Sara accepted your invite"); on equal times it wins.
  const n = st?.notice && typeof st.notice.text === "string" && Number.isFinite(st.notice.at) && now - st.notice.at < 600_000 ? st.notice : null;
  if (n) items.push({ at: n.at, text: `${String(n.text).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80)} ${ago(n.at)}` });
  const outgoing = Array.isArray(state?.outgoing) ? state.outgoing : [];
  // The last message (tasks have their own item below).
  for (let i = outgoing.length - 1; i >= 0; i--) {
    const o = outgoing[i];
    if (!o || typeof o !== "object" || o.task === true) continue;
    const e = lastStep(o);
    if (e && Number.isFinite(e.at) && now - e.at < 3_600_000) items.push({ at: e.at, text: `${clean(o.name)} ${wordOf(WORDS, e.state)} ${ago(e.at)}` });
    break;
  }
  // This session's newest task (sent from this session, or with no sending session saved): "Sara finished your
  // task" for 10 minutes after its result came; else its last state, for 10 minutes when it is over, for an
  // hour while it is open.
  let task = null;
  for (const t of outgoing) {
    if (!t || typeof t !== "object" || t.task !== true) continue;
    const owner = typeof t.from_session === "string" ? t.from_session : typeof t.from === "string" ? t.from : null;
    if (owner && ep?.id && owner !== ep.id) continue;
    const e = lastStep(t);
    if (!e || !Number.isFinite(e.at)) continue;
    const r = t.result && typeof t.result === "object" && Number.isFinite(t.result.at) ? t.result : null;
    const item = r ? { at: r.at, text: `${clean(t.name ?? t.to)} finished your task ${ago(r.at)}` } : { at: e.at, text: `task to ${clean(t.name ?? t.to)}: ${wordOf(TASK_WORDS, e.state)} ${ago(e.at)}` };
    if (now - item.at < (r || TASK_OVER.has(e.state) ? 600_000 : 3_600_000) && (!task || item.at > task.at)) task = item;
  }
  if (task) items.push(task);
  const pick = items.reduce((a, b) => (!a || b.at > a.at ? b : a), null);
  if (pick) part += ` · ${pick.text}`;
  process.stdout.write(`${own ? `${own} · ` : ""}peer>${dot(AZURE)}<link  ${part}\n`);
}

// Run directly (Claude Code's statusLine command), not when imported by the peerlink command line.
if (process.argv[1] && path.basename(process.argv[1]) === "status-line.mjs") await main();
