// peerlink hooks for Gemini CLI (tier 2 adapter). One script for every event:
//   node gemini-hook.js <SessionStart|BeforeAgent|AfterTool|BeforeTool|AfterAgent|Notification|SessionEnd>
//
// Gemini CLI has no API to add a message to a session, so messages are given at
// the two points a hook can add text: when a turn starts (BeforeAgent, and
// SessionStart for messages that came while the session was closed) and after
// each tool call of a running turn (AfterTool). An idle session does not wake.
//
// The guard: a turn that took a peer or webhook message is "tainted" until the
// user's next prompt. Gemini CLI hooks can only allow or deny, so where the
// Claude Code guard asks, this one denies and tells the model to ask the user.
//
// No network. Outside a guarded turn every error ends in silence (exit 0, no
// output), so a broken helper never blocks Gemini CLI. In a guarded turn a tool
// call the hook cannot read, or an error, is denied (fail closed).
import { WINDOWS, parentsIn, processes } from "../../../plugin/hooks/windows.mjs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { procAncestors } from "./bridge.ts";
import net from "node:net";
import path from "node:path";
import { decide, exposes, hookCommands, isInboxPath, opensInbox, ownTool } from "../../../plugin/hooks/guard.mjs";
import { turnCiAllowed, turnLevel, type Source } from "../../../plugin/hooks/approval.mjs";
import { readInput, runDir } from "../../../plugin/hooks/lib.mjs";

interface Registry {
  pid: number;
  sock: string;
  cwd?: string;
  ancestors?: number[];
  started_at?: number;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** This process's ancestors, nearest first. */
function myAncestors(): number[] {
  if (WINDOWS)
    try {
      return parentsIn(processes(), process.pid);
    } catch {
      return [process.ppid];
    }
  if (process.platform === "linux" && existsSync("/proc/self/stat")) {
    const viaProc = procAncestors(process.pid);
    if (viaProc.length) return viaProc;
  }
  try {
    const parent = new Map<number, number>();
    for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 1500, maxBuffer: 4 << 20 }).split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (m) parent.set(Number(m[1]), Number(m[2]));
    }
    const out: number[] = [];
    let p = process.ppid;
    while (p > 1 && out.length < 16 && !out.includes(p)) {
      out.push(p);
      p = parent.get(p) ?? 0;
    }
    return out;
  } catch {
    return [process.ppid];
  }
}

/**
 * The helper of THIS Gemini CLI session: Gemini starts both the helper and the hooks, so the
 * nearest process that is an ancestor of both is that Gemini process. The nearest match wins;
 * the same folder breaks a tie.
 */
export function findHelper(cwd: string | undefined, mine = myAncestors()): Registry | null {
  let files: string[] = [];
  try {
    files = readdirSync(runDir()).filter((f) => /^h-\d+\.json$/.test(f));
  } catch {
    return null;
  }
  let best: { r: Registry; depth: number; sameDir: boolean } | null = null;
  for (const f of files) {
    try {
      const r = JSON.parse(readFileSync(path.join(runDir(), f), "utf8")) as Registry;
      if (!alive(r.pid) || !Array.isArray(r.ancestors)) continue;
      const depth = mine.findIndex((p) => r.ancestors!.includes(p));
      if (depth < 0 || depth > 3) continue;
      const sameDir = Boolean(cwd && r.cwd && path.resolve(r.cwd) === path.resolve(cwd));
      if (!best || depth < best.depth || (depth === best.depth && sameDir && !best.sameDir)) best = { r, depth, sameDir };
    } catch {
      /* ignore */
    }
  }
  return best?.r ?? null;
}

/** One request to the helper; its JSON answer, or null (no answer in waitMs, or no helper); `onTimeout` for "no answer in time". */
function request(h: Registry, msg: Record<string, unknown>, waitMs = 1500, onTimeout: Record<string, unknown> | null = null): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const c = net.connect(h.sock);
    c.setEncoding("utf8");
    let buf = "";
    const t = setTimeout(() => {
      c.destroy();
      resolve(onTimeout);
    }, waitMs);
    c.on("connect", () => c.write(`${JSON.stringify(msg)}\n`));
    c.on("data", (d) => {
      buf += d;
      const i = buf.indexOf("\n");
      if (i < 0) return;
      clearTimeout(t);
      c.end();
      try {
        const v = JSON.parse(buf.slice(0, i));
        resolve(typeof v === "object" && v ? (v as Record<string, unknown>) : {});
      } catch {
        resolve({});
      }
    });
    c.on("error", () => {
      clearTimeout(t);
      resolve(null);
    });
  });
}

const taintFile = (h: Registry) => path.join(runDir(), `taint-g-${h.pid}.json`);

/** The guard of this session's turn, or null. Fails closed: a taint file that exists but cannot be read counts. */
interface GeminiTaint {
  from: string;
  hook: string | null;
  sources: Source[];
  /** The turn does a task (its sender's allowed commands until a file edit; no publishing). */
  task?: boolean;
  allow?: string[];
}

function readTaint(h: Registry): GeminiTaint | null {
  let raw: string;
  try {
    raw = readFileSync(taintFile(h), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : { from: "a peer", hook: null, sources: [] };
  }
  try {
    const t = JSON.parse(raw) as { from?: unknown; hook?: unknown; sources?: unknown; task?: unknown; allow?: unknown };
    return {
      from: typeof t.from === "string" && t.from ? t.from : "a peer",
      hook: typeof t.hook === "string" ? t.hook : null,
      sources: Array.isArray(t.sources) ? (t.sources as Source[]) : [],
      ...(t.task === true ? { task: true, allow: Array.isArray(t.allow) ? t.allow.filter((c): c is string => typeof c === "string") : [] } : {}),
    };
  } catch {
    return { from: "a peer", hook: null, sources: [] };
  }
}

function writeTaint(h: Registry, from: string, hook: string | null, sources: Source[], task?: { allow: string[] } | null): void {
  try {
    mkdirSync(runDir(), { recursive: true, mode: 0o700 });
    const tmp = `${taintFile(h)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify({ from, at: Date.now(), hook, sources, ...(task ? { task: true, allow: task.allow } : {}) }), { mode: 0o600 });
    renameSync(tmp, taintFile(h));
  } catch {
    /* ignore */
  }
}

function clearTaint(h: Registry): void {
  try {
    unlinkSync(taintFile(h));
  } catch {
    /* none */
  }
}

/** Gemini CLI tool -> the Claude Code tool and input that guard.mjs knows. Unknown tools keep their name (the guard asks). */
function asClaudeTool(tool: string, i: Record<string, unknown>): [string, Record<string, unknown>] {
  const p = (i.file_path ?? i.absolute_path ?? i.path ?? i.dir_path) as unknown;
  switch (tool) {
    case "read_file":
    case "list_directory":
      return ["Read", { file_path: p }];
    case "read_many_files": {
      const paths = [...((i.paths as unknown[]) ?? []), ...((i.include as unknown[]) ?? [])].filter((x) => typeof x === "string") as string[];
      return ["Glob", { pattern: paths.join(" ") }];
    }
    case "write_file":
    case "replace":
      return ["Edit", { file_path: p }];
    case "glob":
      return ["Glob", { pattern: i.pattern, path: p }];
    case "search_file_content":
    case "grep_search":
      return ["Grep", { path: p, glob: i.include_pattern ?? i.include ?? i.glob }];
    case "run_shell_command":
      return ["Bash", { command: i.command }];
    case "web_fetch":
      return ["WebFetch", {}];
    case "google_web_search":
      return ["WebSearch", {}];
    case "write_todos":
      return ["TodoWrite", {}];
    case "save_memory":
      // Gemini keeps memories in ~/.gemini/GEMINI.md: instructions for every later session.
      return ["Write", { file_path: "~/.gemini/GEMINI.md" }];
    default:
      // MCP tools are mcp_<server>_<tool>; ours follow the rules for peerlink's own tools.
      if (tool.startsWith("mcp_peerlink_")) return [`mcp__peerlink__${tool.slice("mcp_peerlink_".length)}`, i];
      return [tool, i];
  }
}

/** The guard's answer for one Gemini tool call in a turn that handles a message from `from`. */
export function geminiGuard(
  tool: string,
  input: Record<string, unknown>,
  from: string,
  cwd: string,
  allowed: string[] = [],
  level: "ask" | "auto" = "ask",
  ci = false,
  task = false,
): { decision: "deny"; reason: string } | null {
  if (!tool) return { decision: "deny", reason: `peerlink guard: this turn handles a message from ${from}, and the guard could not read this tool call, so it is blocked.` };
  const mapped = asClaudeTool(tool, input ?? {});
  // reply and send_message: the helper itself holds the text for the user's check once the turn
  // read files or ran commands (Gemini CLI hooks cannot show it in a question).
  const own = ownTool(mapped[0]);
  // read_many_files: each path is checked on its own (one joined string hides a relative secret path).
  if (tool === "read_many_files") {
    const paths = [...((input?.paths as unknown[]) ?? []), ...((input?.include as unknown[]) ?? [])].filter((x) => typeof x === "string") as string[];
    for (const p of paths) {
      // A pattern reads the contents of everything it matches: like a content search over its folder.
      const glob = /[*?[{]/.test(p);
      const folder = p.split(/[*?[{]/)[0]!.replace(/[^/]*$/, "") || cwd;
      const wide = glob ? decide("Grep", { path: folder, glob: p }, from, cwd, { allowed, level, ci, task }) : null;
      if (wide) return { decision: "deny", reason: wide.permissionDecisionReason };
      const d = decide("Glob", { pattern: p }, from, cwd, { allowed, level, ci, task }) ?? decide("Read", { file_path: p }, from, cwd, { allowed, level, ci, task });
      if (d) return { decision: "deny", reason: d.permissionDecisionReason };
    }
  }
  // A task sends only its one result (reply), never other messages.
  const d = own === "reply" || (own === "send_message" && !task) ? null : decide(mapped[0], mapped[1], from, cwd, { allowed, level, ci, task });
  return d ? { decision: "deny", reason: d.permissionDecisionReason } : null;
}

/** Does this Gemini tool call read local data or run something? */
export function geminiExposes(tool: string, input: Record<string, unknown>): boolean {
  return exposes(asClaudeTool(tool, input ?? {})[0]);
}

/** Does this Gemini tool call open a file that another person sent (peerlink's inbox folder)? */
export function geminiOpensInbox(tool: string, input: Record<string, unknown>, cwd: string): boolean {
  const [name, i] = asClaudeTool(tool, input ?? {});
  if (!["Read", "Grep", "Glob"].includes(name)) return false;
  const many = [...((input?.paths as unknown[]) ?? []), ...((input?.include as unknown[]) ?? [])];
  return [i.file_path, i.path, ...(tool === "read_many_files" ? many : [])].some((p) => typeof p === "string" && isInboxPath(p, cwd));
}

const say = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify(o));

async function main(): Promise<void> {
  const event = process.argv[2] ?? "";
  const input = ((await readInput()) ?? {}) as Record<string, unknown>;
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  const h = findHelper(cwd);
  if (!h) return;

  const pullInto = async (hookEventName: string, then: string, userTyped: boolean) => {
    const r = await request(h, { event: "Pull", then, user_typed: userTyped, ...(userTyped ? { said: typeof input.prompt === "string" && input.prompt.trim().length <= 200 ? input.prompt.trim() : "", tells_last: true } : {}), ...(typeof input.source === "string" ? { source: input.source } : {}) });
    const events = (r?.events as Array<{ text: string; kind: string; from: string; code?: string | null; hook?: string | null; task?: boolean; allow?: string[] }>) ?? [];
    // Notices for the person ("Sara accepted your invite"): shown to the user, never to the model.
    const notices = ((r?.notices as unknown[]) ?? []).filter((x): x is string => typeof x === "string").map((x) => (/^peerlink: /.test(x) ? x.slice(0, 600) : `peerlink: ${x.slice(0, 200)}.`));
    const peer = events.filter((e) => e.kind === "peer" || e.kind === "hook");
    if (peer.length) {
      // Only one webhook's events (and no earlier peer message in this turn): its allowed commands apply.
      const before = hookEventName === "AfterTool" ? readTaint(h) : null; // a new turn starts fresh
      const names = new Set(peer.map((e) => (e.kind === "hook" ? e.from : "")));
      const one = names.size === 1 && [...names][0] ? [...names][0]! : null;
      const sources: Source[] = peer.map((e) => (e.kind === "hook" && e.hook ? { kind: "hook", name: e.hook } : e.kind === "peer" && e.code ? { kind: "peer", code: e.code } : { kind: "unknown" }));
      // A task in this turn: its sender's allowed commands, only while the turn has no other sender.
      const taskEv = peer.find((e) => e.task === true);
      const onlyTaskSender = taskEv && peer.every((e) => e.kind === "peer" && e.code === taskEv.code) && !(before?.sources ?? []).some((s) => !(s.kind === "peer" && (s as { code?: string }).code === taskEv.code));
      const task = taskEv || before?.task ? { allow: onlyTaskSender ? (taskEv?.allow ?? []).filter((c) => typeof c === "string") : [] } : null;
      writeTaint(h, peer.at(-1)!.from, before && before.hook !== one ? null : one, [...(before?.sources ?? []), ...sources], task);
    }
    else if (hookEventName === "BeforeAgent") clearTaint(h); // the user's own turn
    // The message came in with the user's own prompt: say why that prompt's commands are blocked.
    const asks = peer.some((e) => turnLevel([e.kind === "hook" && e.hook ? { kind: "hook", name: e.hook } : e.kind === "peer" && e.code ? { kind: "peer", code: e.code } : { kind: "unknown" }]) === "ask");
    if (hookEventName === "BeforeAgent" && asks) notices.push(`peerlink: a message from ${peer.at(-1)!.from.slice(0, 40)} came in with your prompt, so commands are blocked in this turn. If Gemini could not do your request, type it again.`);
    if (events.length || notices.length)
      say({
        ...(notices.length ? { systemMessage: notices.join("\n") } : {}),
        ...(events.length ? { hookSpecificOutput: { hookEventName, additionalContext: events.map((e) => e.text).join("\n\n") } } : {}),
      });
  };

  switch (event) {
    case "SessionStart":
      return pullInto("SessionStart", "SessionStart", false);
    case "BeforeAgent":
      return pullInto("BeforeAgent", "UserPromptSubmit", true);
    case "AfterTool":
      return pullInto("AfterTool", "UserPromptSubmit", false);
    case "BeforeTool": {
      let t: { from: string; hook: string | null; level: "ask" | "auto"; ci: boolean; task?: boolean; allow?: string[] } | null = null;
      const file = readTaint(h);
      if (file) {
        t = { from: file.from, hook: file.hook, level: turnLevel(file.sources), ci: turnCiAllowed(file.sources), task: file.task === true, allow: file.allow ?? [] };
        // The file may be older than the helper's state (a second sender): use the stricter answer.
        if (t.level === "auto" || t.hook) {
          const r = await request(h, { event: "TurnState" }, 1500, { tainted: true, level: "ask", hook: null, ci: false });
          if (r && r.tainted === true) t = { ...t, level: t.level === "auto" && r.level === "auto" ? "auto" : "ask", hook: t.hook && r.hook === t.hook ? t.hook : null, ci: t.ci && r.ci === true };
        }
      }
      else {
        // No guard file: the helper may have guarded the turn itself (read_held, read <file>).
        // A helper that is running but does not answer in time: fail closed.
        const r = await request(h, { event: "TurnState" }, 1500, { tainted: true, from: "an unknown sender" });
        if (r && r.tainted === true)
          t = {
            from: typeof r.from === "string" && r.from ? r.from : "a peer",
            hook: typeof r.hook === "string" ? r.hook : null,
            level: r.level === "auto" ? "auto" : "ask",
            ci: r.ci === true,
            task: r.task === true,
            allow: Array.isArray(r.allow) ? (r.allow as unknown[]).filter((c): c is string => typeof c === "string") : [],
          };
      }
      if (!t) {
        // The user's own turn, and the agent opens a received file: from now on this turn is guarded.
        if (opensInbox(input.tool_input, cwd) || geminiOpensInbox(typeof input.tool_name === "string" ? input.tool_name : "", (input.tool_input as Record<string, unknown>) ?? {}, cwd)) {
          writeTaint(h, "a received file", null, [{ kind: "unknown" }]);
          await request(h, { event: "UntrustedRead", from: "a received file" }, 500);
        }
        return;
      }
      try {
        const tool = typeof input.tool_name === "string" ? input.tool_name : "";
        const ti = (input.tool_input as Record<string, unknown>) ?? {};
        const d = geminiGuard(tool, ti, t.from, cwd, t.hook ? hookCommands(t.hook) : t.task ? (t.allow ?? []) : [], t.level, t.ci, t.task === true);
        if (!d && geminiExposes(tool, ti)) await request(h, { event: "Exposed" }, 500);
        // After a file edit in a webhook or task turn, the allowed commands stop for the turn.
        if (!d && (t.hook || t.task) && file && (tool === "write_file" || tool === "replace")) writeTaint(h, t.from, null, file.sources, t.task ? { allow: [] } : null);
        if (d) say(d);
      } catch {
        say({ decision: "deny", reason: `peerlink guard: this turn handles a message from ${t.from}, and the guard failed on this tool call, so it is blocked.` });
      }
      return;
    }
    case "AfterAgent":
      await request(h, { event: "Stop", last: typeof input.prompt_response === "string" ? input.prompt_response.slice(0, 100_000) : "" }, 500);
      return;
    case "Notification":
      if (input.notification_type === "ToolPermission") await request(h, { event: "Notification", notification_type: "permission_prompt" }, 500);
      return;
    case "SessionEnd":
      await request(h, { event: "SessionEnd", reason: input.reason }, 500);
      return;
  }
}

if (process.argv[1] && /gemini-hook\.(js|ts|mjs)$/.test(process.argv[1])) {
  main()
    .catch(() => {})
    .finally(() => process.exit(0));
}
