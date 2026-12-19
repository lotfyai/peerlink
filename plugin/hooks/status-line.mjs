#!/usr/bin/env node
// peerlink's part of Claude Code's status line (sessions started with peerlink). Claude Code runs it on
// almost every update, so it is small: Node's own modules only (no peerlink program, no crypto). It runs
// the user's own status line first, then adds peerlink's mark: who can write to this session, and one thing that
// happens now ("peer>● sara · read<link"). The words and their rules are in colors.mjs (barModel, barLine): the
// same text stands under an answer in Codex and Antigravity.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BAR_ROOM, STATUS_COLORS, barLine, barModel, chatDoor, lightBackground } from "./colors.mjs";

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
    if (c) {
      // (A command that does not read what Claude Code sends, such as echo, can end before it is all written: EPIPE.
      // Its line still counts when it ended well; a command that took more than 2 seconds does not.)
      const r = spawnSync(c, { shell: true, input, encoding: "utf8", timeout: 2000, stdio: ["pipe", "pipe", "ignore"] });
      if (r.status === 0 && typeof r.stdout === "string") own = r.stdout.split("\n")[0].trimEnd();
    }
  } catch {
    /* their command failed: peerlink's part only */
  }
  // 2. The mark with this session's state, who can write to it, and one thing that happens now. A shared session must
  // never be forgotten. No time and no command stand here: they are in "peerlink status" and "peerlink inbox".
  const color = !process.env.NO_COLOR && process.env.TERM !== "dumb";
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
  // The helper writes run/state-<session>.json (its state, a message that waits for a yes, a notice). No file, or a
  // helper that is gone: peerlink does not run in this conversation.
  let live = ep?.id ? readJson(path.join(home(), "run", `state-${ep.id}.json`)) : null;
  if (live && typeof live.state === "string") {
    try {
      process.kill(Number(live.pid), 0);
    } catch (e) {
      // (EPERM: the process is there, of another user. access-rows' rule.)
      if (e?.code !== "EPERM") live = null;
    }
    // The strong rows hold only while the helper that checked them lives (a keeper can outlive a killed helper).
    if (live && Number.isInteger(live.helper))
      try {
        process.kill(Number(live.helper), 0);
      } catch (e) {
        if (e?.code !== "EPERM") live = { ...live, rows: {} };
      }
  } else live = null;
  const model = barModel({
    ep: ep ?? null,
    contacts: readJson(path.join(home(), "contacts.json"))?.contacts ?? [],
    state: readJson(path.join(home(), "state.json")),
    live,
    // The chat apps (one connector for the account): those that this session is shared with, and one that connected just now.
    door: chatDoor(ep ?? null, readJson(path.join(home(), "state.json"))),
    code: codeUntil(),
  });
  // A narrow window gets the shorter forms (colors.mjs barParts); peerlink's part never aims at more than 40 signs.
  const before = own ? `${own} · ` : "";
  const columns = Number(process.env.COLUMNS) || 0;
  const room = columns > 0 ? Math.min(BAR_ROOM, Math.max(0, columns - visible(before))) : BAR_ROOM;
  process.stdout.write(`${before}${barLine(model, { palette: color ? STATUS_COLORS[lightBackground() ? "light" : "dark"] : null, room })}\n`);
}

// Run directly (Claude Code's statusLine command), not when imported by the peerlink command line.
if (process.argv[1] && path.basename(process.argv[1]) === "status-line.mjs") await main();

/** The end time of a mail's code that waits for this account (run/code-open), or 0. */
function codeUntil() {
  try {
    return Number(readFileSync(path.join(home(), "run", "code-open"), "utf8").trim()) || 0;
  } catch {
    return 0;
  }
}
