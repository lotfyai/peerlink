#!/usr/bin/env node
// peerlink's part of Claude Code's status line (sessions started with peerlink). Claude Code runs it on
// almost every update, so it is small: Node's own modules only (no peerlink program, no crypto). It runs
// the user's own status line first, then adds who can reach this session and one recent item (a notice, the
// last message, or this session's newest task).
import { execFileSync, execSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AZURE, STATUS_COLORS, TASK_WORDS, insideMark, lightBackground, paint } from "./colors.mjs";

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
/** Columns of a text with colors in it. */
const visible = (s) => [...s.replace(/\x1b\[[0-9;:]*m/g, "")].length;
const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f<>]/g, " ").slice(0, 20);
/** The last message, in as few words as possible. Read, and all is well: only the time. A word only when it says more. */
function lastMessage(name, state, when) {
  const say = (words, color) => ({ who: name, full: `${name} ${words}`, short: words, color });
  if (["waiting_open", "queued", "closed", "lost"].includes(state)) return say(`waiting ${when.replace(/ ago$/, "")}`, "lost");
  if (["refused", "failed", "expired"].includes(state)) return say(`not delivered ${when}`, "failed");
  return say(`${{ done: "", started: "", replied: "answered " }[state] ?? `${wordOf(TASK_WORDS, state)} `}${when}`);
}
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
  // 2. The mark with this session's state and who can write to it, and one recent thing: "peer>● shared with sara · 5m ago<link". A shared
  // session must never be forgotten.
  const color = !process.env.NO_COLOR && process.env.TERM !== "dumb";
  const dim = (t) => (color ? `\x1b[2m${t}\x1b[22m` : t);
  const palette = STATUS_COLORS[lightBackground() ? "light" : "dark"];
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
  // The row of each sender (a strong row is said by its own words; no row: the owner is asked first).
  const rowOf = (code) => (["always", "me"].includes(ep?.rows?.[code]?.row) ? ep.rows[code].row : null);
  const open = (ep?.shares ?? []).filter((code) => !contacts.find((c) => c.code === code)?.blocked);
  const nameOf = (code) => clean(contacts.find((c) => c.code === code)?.name ?? code);
  // The chat apps that this session is shared with stand beside its people (their names, with no keys, are in state.json).
  const chatApps = (Array.isArray(state?.chat_apps) ? state.chat_apps : []).filter((a) => a && typeof a.id === "string" && typeof a.name === "string");
  const chats = (Array.isArray(ep?.chats) ? ep.chats : []).flatMap((id) => chatApps.filter((a) => a.id === id).map((a) => ({ name: clean(a.name), row: rowOf(`mcp:${id}`) })));
  const shared = [...open.filter((code) => !rowOf(code)).map(nameOf), ...chats.filter((c) => !c.row).map((c) => c.name)];
  const strong = [...open.filter(rowOf).map((code) => (rowOf(code) === "me" ? `${nameOf(code)} is you` : `${nameOf(code)} always allowed`)), ...chats.filter((c) => c.row).map((c) => (c.row === "me" ? `${c.name} is you` : `${c.name} always allowed`))];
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
  // What needs the person (it takes the place of the recent item).
  let needs = null;
  // Someone asks for access: beside the sharing status, until it is answered.
  const asks = (Array.isArray(state?.requests_in) ? state.requests_in : []).filter((r) => r?.state === "pending" && r.quiet !== true && contacts.some((c) => c.code === r.from && !c.blocked));
  if (asks.length) {
    const who = clean(contacts.find((c) => c.code === asks.at(-1).from)?.name ?? asks.at(-1).name);
    needs = { who, full: `${who} asks for access: peerlink requests`, short: "asks for access: peerlink requests" };
  }
  // A chat app that connected in the last 10 minutes needs a look: somebody else can have been faster with the address.
  const fresh = chatApps.filter((a) => Date.now() - Number(a.at) < 10 * 60_000).at(-1);
  if (fresh && !needs) needs = { full: `${clean(fresh.name)} is connected. Not you? peerlink mcp stop ${clean(fresh.name)}` };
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
  if (n) {
    const full = String(n.text).replace(/(?:[.,;] (?:To|If) [^:]*)?: peerlink .*$/, "").replace(/[\u0000-\u001f\u007f<>]/g, " ").slice(0, 80);
    const who = shared.find((x) => full.startsWith(`${x} `));
    items.push({ at: n.at, who, full, short: who ? full.slice(who.length + 1) : full });
  }
  const outgoing = Array.isArray(state?.outgoing) ? state.outgoing : [];
  // The last message (tasks have their own item below).
  for (let i = outgoing.length - 1; i >= 0; i--) {
    const o = outgoing[i];
    if (!o || typeof o !== "object" || o.task === true) continue;
    const e = lastStep(o);
    if (e && Number.isFinite(e.at) && now - e.at < 3_600_000) items.push({ at: e.at, ...lastMessage(clean(o.name), e.state, ago(e.at)) });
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
    const to = clean(t.name ?? t.to);
    const [at, full, short] = r ? [r.at, `${to} finished your task ${ago(r.at)}`, `finished your task ${ago(r.at)}`] : [e.at, `task to ${to}: ${wordOf(TASK_WORDS, e.state)} ${ago(e.at)}`, `task ${wordOf(TASK_WORDS, e.state)} ${ago(e.at)}`];
    const item = { at, who: to, full, short };
    if (now - item.at < (r || TASK_OVER.has(e.state) ? 600_000 : 3_600_000) && (!task || item.at > task.at)) task = item;
  }
  if (task) items.push(task);
  const pick = items.reduce((a, b) => (!a || b.at > a.at ? b : a), null);
  // Everything stands inside the mark. A short window: first no recent thing, then fewer names. The state, "shared" and
  // "<link" always stay. A session that is not connected says only that.
  const room = Number(process.env.COLUMNS) || 0;
  const before = own ? `${own} · ` : "";
  const here = status === null || status === "online" || status === "working";
  const item = here ? (needs ?? pick) : null;
  const line = (names, full) => {
    // No name two times: the person of the recent thing stands last in the list, and only the rest follows.
    const others = shared.filter((x) => x !== item?.who);
    const listed = full && others.length < shared.length;
    const order = listed ? [...others.slice(0, names - 1), item.who, ...others.slice(names - 1)] : shared;
    const m = insideMark(status, order, { names, color, strong });
    const text = item && (listed ? item.short : item.full);
    const words = [m.quiet ? dim(m.words) : m.words, ...(here && full ? [text && (color && item.color ? paint(palette[item.color], text) : text)].filter(Boolean) : [])].join(" · ");
    return `${before}peer>${color ? paint(status ? palette[status] : AZURE, m.sign) : m.sign} ${words}<link`;
  };
  const tries = [line(2, true), line(2, false), line(1, false), line(0, false)];
  process.stdout.write(`${room > 0 ? (tries.find((t) => visible(t) <= room) ?? tries[3]) : tries[0]}\n`);
}

// Run directly (Claude Code's statusLine command), not when imported by the peerlink command line.
if (process.argv[1] && path.basename(process.argv[1]) === "status-line.mjs") await main();
