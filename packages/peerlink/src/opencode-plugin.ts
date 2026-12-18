// peerlink plugin for OpenCode 2 (tier 1 adapter).
//
// OpenCode runs one shared server for all projects; this plugin runs inside it,
// once per project folder ("location"). It:
//   - adds the peerlink MCP server (the helper) to the folder, marked
//     PEERLINK_AGENT=opencode;
//   - finds that helper (same folder, started by this OpenCode process) and stays
//     connected to its local socket;
//   - turns each event from the helper into a synthetic message
//     (session.synthetic, delivery "steer"): an idle session starts a turn, a busy
//     one reads it at the next step boundary;
//   - reports busy / idle / waiting for approval back to the helper (receipts and
//     status);
//   - guards turns that handle a peer or webhook message, and the subagent
//     sessions they start: secret files and files that control tools later are
//     denied; every shell command except a short read-nothing list, web access,
//     subagents, other MCP tools and every unknown tool ask the user ("<name>'s
//     message led to this action. Allow?"); the helper then holds outgoing text
//     for the user's check once the turn read files or ran commands.
// No network access of its own; only the helper talks to the relay.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { accessOfMeta, joinAccess, type TurnAccess } from "./access.ts";
import { inProject, noProjectText, decide, folderProblem, hookCommands, isSafeCommand, isSecretPath, mentionsSecret, opensInbox, persistentKind, publishes, runsPeerlink, schedulesLater, shellTouchesSecret, startsAgent, startsDetached, meTurnRefuses, runsGit, gitInternal, outsideWrites, noteOutsideWrite, outsideReason } from "../../../plugin/hooks/guard.mjs";
import { readApproval, type Source } from "../../../plugin/hooks/approval.mjs";

type Json = Record<string, unknown>;

/** The small part of the OpenCode plugin context this plugin uses. */
export interface OcContext {
  location: { directory: string };
  options?: Record<string, unknown>;
  session: {
    synthetic(input: {
      sessionID: string;
      text: string;
      description?: string;
      metadata?: Json;
      delivery?: "steer" | "queue";
    }): Promise<{ id: string }>;
    list(input?: { directory?: string; limit?: number; order?: "asc" | "desc" }): Promise<{ data: Array<{ id: string }> }>;
    hook(name: "prompt", cb: (e: { sessionID: string; delivery: string; prompt?: { text?: string } }) => void | Promise<void>): Promise<{ dispose(): Promise<void> | void }>;
  };
  permission: {
    hook(
      name: "evaluate",
      cb: (e: { sessionID: string; action: string; resources: readonly string[]; effect: "allow" | "ask" | "deny"; message?: string }) => void | Promise<void>,
    ): Promise<{ dispose(): Promise<void> | void }>;
  };
  event: { subscribe(o?: { types?: string[]; signal?: AbortSignal }): AsyncIterable<{ type: string; location?: { directory: string }; data?: Json }> };
  mcp?: { transform(cb: (editor: McpEditor) => void): Promise<unknown> };
}
interface McpEditor {
  get(name: string): Json | undefined;
  set(name: string, config: Json): void;
}

/** OpenCode tools with no effect outside the conversation. */
const PLAIN = new Set(["question", "todowrite", "todoread", "todo"]);
/** peerlink tools (OpenCode names them peerlink_<tool>) that read nothing local and change nothing. */
const OWN_PLAIN = new Set(["my_code", "find_contact", "list_contacts", "list_sessions", "get_status", "message_status", "list_requests", "doctor", "read_held", "wait_task", "status_bar"]);
/** peerlink tools that send text: the helper holds the text for the user's check when the turn read files or ran commands. */
const OWN_SEND = new Set(["reply", "send_message"]);
/** peerlink tools that only the user's own turn may use. */
const OWN_USER_ONLY = new Set(["confirm_send", "confirm_safety_number"]);

/** Does this permission check read local data or run something? */
export function exposesAction(action: string): boolean {
  if (PLAIN.has(action)) return false;
  if (action.startsWith("peerlink_")) {
    const t = action.slice("peerlink_".length);
    return !OWN_PLAIN.has(t) && !OWN_SEND.has(t) && !OWN_USER_ONLY.has(t);
  }
  return true;
}

/** The exact commands a contact's tasks may run (approval.json; tasks must be on). */
function taskCommandsOf(approval: unknown, code: string): string[] {
  const c = (approval as { tasks?: { contacts?: Record<string, { on?: unknown; allow?: unknown }> } })?.tasks?.contacts?.[code];
  if (!c || c.on !== true || !Array.isArray(c.allow)) return [];
  return c.allow.filter((x): x is string => typeof x === "string" && Boolean(x.trim())).map((x) => x.trim());
}

/**
 * Guard rule for one OpenCode permission check in a turn that handles a message from `from`.
 * Deny only (approvals happen inside peerlink, in the user's next prompt). `allowed`: in a turn with
 * only one webhook's events or one contact's task, the exact commands its owner allowed.
 */
export function guardDecision(
  action: string,
  resources: readonly string[],
  from: string,
  cwd: string,
  allowed: readonly string[] = [],
  task = false,
  access: TurnAccess = null,
): { effect: "deny"; message: string } | null {
  // A message that waits for the owner's yes: the model has only a fixed line, and every tool is refused.
  if (access === "wait") return { effect: "deny", message: `peerlink guard: a message from ${from} waits for the user's yes, so every tool is refused in this turn. Say that in one short sentence, and stop.` };
  // A task the session does for another person: its one result only, no other agents, no publishing.
  if (task) {
    if (action === "shell" && resources.some((r) => publishes(r)))
      return { effect: "deny", message: `peerlink guard: a task from ${from} cannot publish (git push, npm publish, releases, deploys). Say so in the result; the user can do it.` };
    if (action === "task" || action === "subagent") return { effect: "deny", message: `peerlink guard: a task from ${from} cannot start other agents.` };
    if (action.startsWith("peerlink_") && !["read_held", "reply"].includes(action.slice("peerlink_".length)))
      return { effect: "deny", message: `peerlink guard: a task from ${from} can only read its task (read_held) and send its one result (reply).` };
  }
  const always = {
    effect: "deny" as const,
    message: `peerlink guard: this turn handles a message from ${from}, so changes to coding-agent settings, hooks, commands and agents (.claude/, .codex/, .opencode/, .gemini/, .agents/, opencode.json), .mcp.json, git hooks and shell startup files are blocked. If the user really wants this, they must ask for it in their own turn.`,
  };
  const deny = (message: string) => ({ effect: "deny" as const, message });
  const secret = deny(`peerlink guard: this turn handles a message from ${from}, so secret files are blocked. If the user really wants this, they must ask for it directly.`);
  const needsUser = deny(
    `peerlink guard: ${from}'s message led to this action, so it needs the user's OK. Do not retry it now. Tell the user what you want to do and why; if they agree, they ask for it when this turn has ended: their prompt after it allows it.`,
  );
  const res = resources.filter((r) => typeof r === "string");
  // A strong row ("allowed"), or a message after the owner's yes ("yes"): the work is done as the owner's own, inside
  // the same fences in both (guard.mjs strongRow): nothing from outside changes peerlink's permissions, no secret files,
  // no settings of coding agents, no schedules and no other agents.
  // Every text of this turn came from a sender with "It's me": the owner's own turn, with only the hard rule.
  if (access === "me" && !action.startsWith("peerlink_")) {
    const why = res.map((r) => (action === "shell" ? meTurnRefuses("Bash", { command: r }, cwd) : meTurnRefuses(["glob", "grep", "list"].includes(action) ? "Grep" : "Read", { path: r.replace(/[\\/]\*+$/, "") }, cwd))).find(Boolean);
    return why ? deny(`peerlink guard: your user wrote this from another place, so it runs as their own prompt; but ${why}`) : null;
  }
  if (access === "allowed" || access === "me" || access === "yes") {
    if (action.startsWith("peerlink_")) {
      const t = action.slice("peerlink_".length);
      if (OWN_PLAIN.has(t) || OWN_SEND.has(t)) return null;
      return OWN_USER_ONLY.has(t) ? deny(`peerlink guard: this turn handles a message from ${from}. ${t} needs the user's own answer: ask the user, and call it in the turn that starts with their answer.`) : needsUser;
    }
    if (action === "shell") {
      if (res.some((r) => runsPeerlink(r))) return deny(`peerlink guard: this turn works on a message from ${from}, and a message cannot run peerlink or change who has access. If the user wants this, they type the line themselves.`);
      if (!res.length) return deny(`peerlink guard: this turn handles a message from ${from}, and the guard could not read this command, so it is blocked.`);
      if (res.some((r) => mentionsSecret(r) || shellTouchesSecret(r, cwd))) return secret;
      // (git: the guard does not know the folder of OpenCode's commands, so it cannot prove what git opens: the sixth review.)
      if (res.some((r) => runsGit(r))) return deny(`peerlink guard: the user lets ${from} give work here, but git needs the user's OK in such a turn here (the guard cannot see the folder that it runs in). If the user wants this, they ask for it when this turn has ended.`);
      if (res.some((r) => schedulesLater(r) || startsAgent(r) || startsDetached(r))) return deny(`peerlink guard: the user lets ${from} give work here, but a message cannot schedule commands, start a coding agent, or start a program that goes on after this turn (tmux, screen, nohup). If the user wants this, they ask for it when this turn has ended.`);
      return null;
    }
    const paths = res.map((r) => r.replace(/\/\*$/, ""));
    if (["read", "external_directory", "edit"].includes(action) && paths.some((p) => isSecretPath(p, cwd))) return secret;
    if (["glob", "grep"].includes(action) && res.some((r) => mentionsSecret(r) || isSecretPath(r, cwd))) return secret;
    if (action === "edit" && paths.some((p) => gitInternal(p, cwd))) return deny(`peerlink guard: the user lets ${from} give work here, but git's own files (HEAD, commondir, config.worktree, packed-refs, .git) stay closed.`);
    if (action === "edit" && paths.some((p) => persistentKind(p, cwd) === "always")) return always;
    return null;
  }
  switch (action) {
    case "read":
    case "external_directory": {
      const paths = res.map((r) => r.replace(/\/\*$/, ""));
      if (paths.some((p) => isSecretPath(p, cwd))) return secret;
      // Only the project: the answer goes to another person with no question.
      return paths.every((p) => inProject(p, cwd)) ? null : deny(`${needsUser.message}${noProjectText(cwd) || " (This file is outside this project.)"}`);
    }
    case "edit": {
      if (res.some((r) => isSecretPath(r.replace(/\/\*$/, ""), cwd))) return secret;
      const kinds = res.map((r) => persistentKind(r.replace(/\/\*$/, ""), cwd));
      if (kinds.includes("always")) return always;
      if (kinds.some((k) => k !== null)) {
        return deny(
          `peerlink guard: this turn handles a message from ${from}, so changes to files that act later (agent instructions, editor and agent settings, CI, .git) are blocked. If the user really wants this, they must ask for it directly.`,
        );
      }
      // The project and the temporary folder only: the same rule as for the other agents' file tools.
      for (const r of res) {
        const d = decide("Write", { file_path: r.replace(/\/\*$/, "") }, from, cwd);
        if (d) return deny(d.permissionDecisionReason);
      }
      return null;
    }
    case "glob":
      if (res.some((r) => mentionsSecret(r) || isSecretPath(r, cwd))) return secret;
      return noProjectText(cwd) ? deny(needsUser.message + noProjectText(cwd)) : null;
    case "grep": {
      if (res.some((r) => mentionsSecret(r) || isSecretPath(r, cwd))) return secret;
      if (noProjectText(cwd)) return deny(needsUser.message + noProjectText(cwd));
      // OpenCode names only the words searched for, not the folder: the whole project counts.
      const problem = folderProblem(cwd, cwd);
      if (!problem) return null;
      return deny(
        `peerlink guard: this turn handles a message from ${from}, and this project ${problem === "big" ? "is too big to check for secret files" : "holds secret files (for example .env or a key)"}, so a search over it is blocked. Find files with glob, and read the files you need one by one.`,
      );
    }
    case "shell":
      // No command text to check: blocked.
      if (!res.length) return deny(`peerlink guard: this turn handles a message from ${from}, and the guard could not read this command, so it is blocked.`);
      if (res.some((r) => mentionsSecret(r) || shellTouchesSecret(r, cwd))) return secret;
      if (res.some((r) => schedulesLater(r)))
        return deny(`peerlink guard: this turn handles a message from ${from}, so it cannot schedule commands for later. If the user wants this, they must ask for it in their own turn.`);
      // No other coding agent (or peerlink) started from this turn.
      if (res.some((r) => startsAgent(r)))
        return deny(`peerlink guard: this turn handles a message from ${from}, so it cannot start a coding agent or peerlink. If the user wants this, they must ask for it in their own turn.`);
      // (No git there: the guard does not know the folder that OpenCode runs a command in, so it cannot prove what git opens. MF1.)
      return res.length > 0 && res.every((r) => allowed.includes(r.trim()) || isSafeCommand(r, cwd, { git: false })) ? null : deny(needsUser.message + noProjectText(cwd));
    default: {
      if (PLAIN.has(action)) return null;
      if (action.startsWith("peerlink_")) {
        const t = action.slice("peerlink_".length);
        if (OWN_PLAIN.has(t) || OWN_SEND.has(t)) return null;
        if (OWN_USER_ONLY.has(t)) {
          return deny(`peerlink guard: this turn handles a message from ${from}. ${t} needs the user's own answer: ask the user, and call it in the turn that starts with their answer.`);
        }
        return needsUser; // invites, contacts, hooks, keys, status sharing
      }
      // webfetch, websearch, subagent, skill, browser, other MCP servers' tools, and every unknown tool.
      return needsUser;
    }
  }
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The helper OpenCode started for this folder: same folder, and this process is one of its ancestors. */
export function findHelper(home: string, dir: string, pid = process.pid): { sock: string; pid: number } | null {
  const run = path.join(home, "run");
  let files: string[] = [];
  try {
    files = readdirSync(run).filter((f) => /^h-\d+\.json$/.test(f));
  } catch {
    return null;
  }
  const want = real(dir);
  let best: { sock: string; pid: number; at: number } | null = null;
  for (const f of files) {
    try {
      const r = JSON.parse(readFileSync(path.join(run, f), "utf8")) as { pid: number; sock: string; cwd?: string; ancestors?: number[]; started_at?: number };
      if (!r.cwd || real(r.cwd) !== want || !alive(r.pid) || !r.ancestors?.includes(pid)) continue;
      if (!best || (r.started_at ?? 0) > best.at) best = { sock: r.sock, pid: r.pid, at: r.started_at ?? 0 };
    } catch {
      /* ignore */
    }
  }
  return best && { sock: best.sock, pid: best.pid };
}

/** The Node.js that peerlink's setup chose (<home>/current.env), else "node" on PATH (OpenCode itself is no Node.js). */
export function setupNode(home: string): string {
  try {
    const n = /^node=(.+)$/m.exec(readFileSync(path.join(home, "current.env"), "utf8"))?.[1]?.trim();
    if (n && existsSync(n)) return n;
  } catch {
    /* no setup on this computer */
  }
  return "node";
}

export async function setup(ctx: OcContext): Promise<() => void> {
  const dir = ctx.location.directory;
  const opt = ctx.options ?? {};
  const home = typeof opt.home === "string" ? opt.home : process.env.PEERLINK_HOME || path.join(os.homedir(), ".peerlink");
  const log = (m: string) => {
    if (process.env.PEERLINK_PLUGIN_DEBUG) process.stderr.write(`[peerlink-opencode] ${m}\n`);
  };

  // The helper for this folder, unless the user configured one already.
  if (opt.mcp !== false && ctx.mcp) {
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.js");
    await ctx.mcp.transform((ed) => {
      if (ed.get("peerlink")) return;
      ed.set("peerlink", {
        type: "local",
        command: [typeof opt.node === "string" ? opt.node : setupNode(home), cli, "serve"],
        environment: { PEERLINK_AGENT: "opencode", ...(typeof opt.home === "string" ? { PEERLINK_HOME: opt.home } : {}) },
        protocol: "legacy",
      });
    });
  }

  const known = new Set<string>();
  const busy = new Set<string>();
  /** Sessions whose guarded turn already edited a file (no webhook commands after that). */
  const wrote = new Set<string>();
  let lastSession: string | null = null;
  /** Session -> who the turn's message came from (the guard is on while set). */
  const taint = new Map<string, string>();
  /** What the guarded turn of a session may do (access.ts): the helper's word, or what the injected message says. */
  const accessOf = new Map<string, { access: TurnAccess; code: string | null }>();
  /** Sessions where the user typed a prompt. Other sessions (subagents) share the guard of a guarded session. */
  const typed = new Set<string>();
  /**
   * Sessions the user never typed in (subagents) that worked in a guarded turn: they keep that turn's guard
   * until they end, also after the user's next prompt ended it in the main session.
   */
  const inherited = new Map<string, string>();
  const guardFrom = (sid: string): string | undefined => taint.get(sid) ?? (typed.has(sid) ? undefined : (taint.values().next().value ?? inherited.get(sid)));
  /** Sessions whose guarded turn read files or ran commands (told to the helper once). */
  const exposed = new Set<string>();
  /** Session -> the one webhook its guarded turn handles (null: a peer message or several hooks). */
  const hookOf = new Map<string, string | null>();
  /** Session -> who the messages of its guarded turn came from (for a task's allowed commands). */
  const sourcesOf = new Map<string, Source[]>();
  /** Sessions doing a task: the sender's code (its allowed commands apply while it is the turn's only sender). */
  const taskOf = new Map<string, string>();
  /** OpenCode inbox item -> peer msg_id (for the "started" receipt). */
  const injected = new Map<string, { msg_id: string | null; session: string }>();

  // ------------------------------------------------------------ link to the helper
  let sock: net.Socket | null = null;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  const send = (m: Json) => {
    if (sock && !sock.destroyed) sock.write(`${JSON.stringify(m)}\n`);
  };

  /** The conversations of this folder that were there before this window: one of them has its own session in peerlink. */
  const before = ctx.session.list({ directory: dir, limit: 200, order: "desc" }).then(
    (r) => new Set(r.data.map((x) => x.id)),
    () => null,
  );
  let shown: string | null = null;
  /** The person opened this conversation, or typed in it: peerlink's session follows it. (Not for a subagent.) */
  const opened = async (sid: string): Promise<void> => {
    if (sid === shown) return;
    shown = sid;
    const old = await before;
    if (sid === shown) send({ event: "Conversation", session_id: sid, ...(old && !old.has(sid) ? { fresh: true } : {}) });
  };

  const target = async (): Promise<string | null> => {
    if (lastSession) return lastSession;
    try {
      const r = await ctx.session.list({ directory: dir, limit: 1, order: "desc" });
      return r.data[0]?.id ?? null;
    } catch {
      return null;
    }
  };

  /** A message came while this folder had no session: the helper sends it again when one appears. */
  let missed = false;
  /** A message from a person or a webhook is in this session's turn: its guard is on. */
  const guardTurn = (sid: string, from: string, hook: string | null, src: Source, kind: { access: TurnAccess; code: string | null } = { access: null, code: null }) => {
    accessOf.set(sid, { access: joinAccess(taint.has(sid) ? (accessOf.get(sid) ?? { access: null, code: null }) : null, kind), code: kind.code });
    if (!taint.has(sid)) {
      exposed.delete(sid);
      wrote.delete(sid);
      taskOf.delete(sid);
      hookOf.set(sid, hook);
      sourcesOf.set(sid, [src]);
    } else {
      if (hookOf.get(sid) !== hook) hookOf.set(sid, null);
      sourcesOf.set(sid, [...(sourcesOf.get(sid) ?? []), src]);
    }
    taint.set(sid, from);
  };

  const onInject = async (m: { id: string; text: string; meta: Record<string, string> }) => {
    const sid = await target();
    if (!sid) missed = true;
    if (!sid) return send({ event: "InjectResult", id: m.id, ok: false, reason: "no OpenCode session in this folder" });
    try {
      const kind = m.meta.kind ?? "event";
      const from = m.meta.from_name ?? m.meta.hook_name ?? "peerlink";
      const hook = kind === "hook" ? (m.meta.hook_name ?? null) : null;
      const src: Source = kind === "hook" && hook ? { kind: "hook", name: hook } : kind === "peer" && m.meta.from_code ? { kind: "peer", code: m.meta.from_code } : { kind: "unknown" };
      // Before the text goes in: a running turn can read it at once. And the session counts as busy from now on (the turn
      // that this text starts is not "idle" before OpenCode's own start event: MF3 of the fifth review).
      if (kind === "peer" || kind === "hook") {
        guardTurn(sid, from, hook, src, accessOfMeta(m.meta));
        busy.add(sid);
      }
      const r = await ctx.session.synthetic({
        sessionID: sid,
        text: m.text,
        description: kind === "system" || kind === "notice" ? "peerlink notice" : `peerlink: ${kind} from ${from}`,
        metadata: { peerlink: { kind, from, msg_id: m.meta.msg_id ?? null } },
        delivery: "steer",
        // A notice for the person ("Sara accepted your invite") starts no turn.
        ...(kind === "notice" ? { resume: false } : {}),
      } as Parameters<typeof ctx.session.synthetic>[0]);
      if (kind === "peer" || kind === "hook") {
        // Again if a prompt ended the guard in the meantime.
        if (!taint.has(sid)) guardTurn(sid, from, hook, src);
        if (m.meta.task === "true" && m.meta.from_code) taskOf.set(sid, m.meta.from_code);
        send({ event: "Turn", tainted: true, from, hook, sources: sourcesOf.get(sid) ?? [src] });
      }
      if (kind === "peer") injected.set(r.id, { msg_id: m.meta.msg_id ?? null, session: sid });
      known.add(sid);
      send({ event: "InjectResult", id: m.id, ok: true });
    } catch (e) {
      log(`synthetic failed: ${(e as Error).message}`);
      send({ event: "InjectResult", id: m.id, ok: false, reason: (e as Error).message });
    }
  };

  const connect = () => {
    if (stopped || (sock && !sock.destroyed)) return;
    const h = findHelper(home, dir);
    if (!h) return;
    const c = net.connect(h.sock);
    c.setEncoding("utf8");
    sock = c;
    let buf = "";
    c.on("connect", () => {
      log(`attached to helper ${h.pid}`);
      c.write(`${JSON.stringify({ event: "AdapterAttach", agent: "opencode", pid: process.pid })}\n`);
      if (shown) {
        const again = shown;
        shown = null;
        void opened(again);
      }
      // Status the helper missed while it was not attached.
      if (busy.size) send({ event: "UserPromptSubmit", exact: true, msg_ids: [] });
    });
    c.on("data", (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line === "ok") continue;
        try {
          const m = JSON.parse(line) as { type?: string; id: string; text: string; meta: Record<string, string>; from?: string; hook?: string | null; access?: string };
          if (m.type === "inject") void onInject(m);
          else if (m.type === "taint") {
            // The helper guarded the turn (the agent read a held message or a received file).
            const sid = lastSession ?? [...known][0];
            if (sid) {
              if (!taint.has(sid)) {
                exposed.delete(sid);
                hookOf.set(sid, m.hook ?? null);
                sourcesOf.set(sid, [{ kind: "unknown" }]);
              } else {
                // A second sender in the same turn: no webhook commands.
                if (hookOf.get(sid) !== (m.hook ?? null)) hookOf.set(sid, null);
                sourcesOf.set(sid, [...(sourcesOf.get(sid) ?? []), { kind: "unknown" }]);
              }
              taint.set(sid, typeof m.from === "string" && m.from ? m.from : "a peer");
              // The helper's own word for what this turn may do now (a strong row can end in the middle of a turn).
              accessOf.set(sid, { access: m.access === "wait" || m.access === "allowed" || m.access === "me" || m.access === "yes" ? m.access : null, code: accessOf.get(sid)?.code ?? null });
            }
          }
        } catch {
          /* ignore */
        }
      }
    });
    c.on("error", () => {});
    c.on("close", () => {
      if (sock === c) sock = null;
    });
  };
  const loop = () => {
    connect();
    if (!stopped) timer = setTimeout(loop, sock ? 5000 : 1000);
    timer?.unref?.();
  };
  loop();

  // ------------------------------------------------------------ status from OpenCode events
  const mine = (e: { location?: { directory: string }; data?: Json }) => {
    const sid = typeof e.data?.sessionID === "string" ? e.data.sessionID : null;
    if (!sid) return null;
    if (e.location) return real(e.location.directory) === real(dir) ? sid : null;
    return known.has(sid) ? sid : null;
  };
  const ac = new AbortController();
  void (async () => {
    try {
      for await (const e of ctx.event.subscribe({
        signal: ac.signal,
        types: [
          "session.viewed",
          "session.execution.started",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.inbox.delivered",
          "permission.asked",
          "permission.replied",
        ],
      })) {
        const sid = mine(e);
        if (!sid) continue;
        known.add(sid);
        if (missed) {
          missed = false;
          lastSession ??= sid;
          send({ event: "FlushHeld" });
        }
        switch (e.type) {
          case "session.viewed":
            lastSession = sid;
            void opened(sid);
            break;
          case "session.execution.started":
            lastSession = sid;
            busy.add(sid);
            send({ event: "UserPromptSubmit", exact: true, msg_ids: [] });
            break;
          case "session.inbox.delivered": {
            const it = injected.get(String(e.data?.inboxID));
            if (it) {
              injected.delete(String(e.data?.inboxID));
              if (it.msg_id) send({ event: "UserPromptSubmit", exact: true, msg_ids: [it.msg_id] });
            }
            break;
          }
          case "permission.asked":
            send({ event: "Notification", notification_type: "permission_prompt" });
            break;
          case "permission.replied":
            send({ event: "Busy" });
            break;
          default:
            // succeeded / failed / interrupted: the turn is over.
            busy.delete(sid);
            inherited.delete(sid);
            if (!busy.size) send({ event: "Stop" });
        }
      }
    } catch (e) {
      if (!ac.signal.aborted) log(`event stream ended: ${(e as Error).message}`);
    }
  })();

  /** A session that a subagent runs in (OpenCode's child session, with a parentID): its prompts are never the person's (MF2). */
  const childOf = new Map<string, boolean>();
  const isChild = async (sid: string): Promise<boolean> => {
    const known = childOf.get(sid);
    if (known !== undefined) return known;
    try {
      const r = await ctx.session.list({ directory: dir, limit: 200, order: "desc" });
      const x = r.data.find((s) => s.id === sid) as { parentID?: unknown } | undefined;
      const child = typeof x?.parentID === "string" && x.parentID !== "";
      childOf.set(sid, child);
      return child;
    } catch {
      return true; // (not known: not the person's)
    }
  };
  // A prompt the user typed: a new turn without a peer message clears the guard.
  const promptHook = await ctx.session.hook("prompt", async (e) => {
    if (await isChild(e.sessionID)) return void send({ event: "UserPromptSubmit", subagent: true });
    known.add(e.sessionID);
    typed.add(e.sessionID);
    lastSession = e.sessionID;
    void opened(e.sessionID);
    if (!busy.has(e.sessionID)) {
      wrote.delete(e.sessionID);
      taint.delete(e.sessionID);
      accessOf.delete(e.sessionID);
      exposed.delete(e.sessionID);
      hookOf.delete(e.sessionID);
      sourcesOf.delete(e.sessionID);
      taskOf.delete(e.sessionID);
    }
    const still = taint.get(e.sessionID);
    // (idle: no turn of the session ran, by OpenCode's own events. Only that ends a guarded turn: session-app.ts endProven.)
    send({ event: "UserPromptSubmit", exact: true, msg_ids: [], user_typed: true, idle: !busy.has(e.sessionID), said: (e.prompt?.text ?? "").trim().length <= 200 ? (e.prompt?.text ?? "").trim() : "", tainted: Boolean(still), ...(still ? { from: still } : {}) });
  });

  /** A file that another person sent (peerlink's inbox folder). */
  const inInbox = (r: string): boolean => {
    const root = real(path.join(home, "inbox"));
    const p = real(path.resolve(dir, r.replace(/[\\/]\*+$/, "")));
    return p === root || p.startsWith(root + path.sep);
  };

  // The guard.
  const permHook = await ctx.permission.hook("evaluate", (e) => {
    // The guard fails closed: an error in it refuses the call while any turn of this folder is guarded.
    try {
      evaluate(e);
    } catch (err) {
      log(`guard failed: ${(err as Error).message}`);
      if (taint.size) {
        e.effect = "deny";
        e.message = "peerlink guard: the guard failed on this call, so it is blocked.";
      }
    }
  });
  function evaluate(e: Parameters<Parameters<typeof ctx.permission.hook>[1]>[0]): void {
    const from = guardFrom(e.sessionID);
    if (!from) {
      // The user's own turn, and the agent opens a received file: from now on this turn is guarded.
      if (["read", "external_directory", "glob", "grep"].includes(e.action) ? e.resources.some((r) => typeof r === "string" && inInbox(r)) : e.action === "shell" && e.resources.some((r) => opensInbox({ command: r }, dir))) {
        guardTurn(e.sessionID, "a received file", null, { kind: "unknown" });
        send({ event: "UntrustedRead", from: "a received file" });
      }
      return;
    }
    if (!taint.has(e.sessionID) && taint.size) inherited.set(e.sessionID, from);
    const owner = taint.has(e.sessionID) ? e.sessionID : [...taint.keys()][0];
    const hook = owner ? hookOf.get(owner) : null;
    // A task: its sender's allowed commands, while that sender is the turn's only source and until a file edit.
    const tcode = owner ? taskOf.get(owner) : undefined;
    const onlyTask = Boolean(tcode) && (sourcesOf.get(owner!) ?? []).every((s) => s.kind === "peer" && (s as { code?: string }).code === tcode);
    const taskCmds = tcode && onlyTask && !(owner && wrote.has(owner)) ? taskCommandsOf(readApproval(home), tcode) : [];
    const listed = hook && !(owner && wrote.has(owner)) ? hookCommands(hook, home) : taskCmds;
    // (Files of this project that a turn from outside wrote: no allowed command runs with no question until the person looked.)
    const outside = listed.length ? outsideWrites(dir, home) : [];
    const allowed = outside.length ? [] : listed;
    // A received file in a turn with the rights of a strong row or of a yes: from now on the data guard, until the helper
    // says by the file's sender that the turn keeps them (it tells the plugin its word: M-B).
    const acc = owner ? (accessOf.get(owner)?.access ?? null) : null;
    if (owner && (acc === "allowed" || acc === "me" || acc === "yes")) {
      const file = ["read", "external_directory", "glob", "grep"].includes(e.action) ? e.resources.find((r) => typeof r === "string" && inInbox(r)) : undefined;
      if (file || (e.action === "shell" && e.resources.some((r) => opensInbox({ command: r }, dir)))) {
        accessOf.set(owner, { access: null, code: accessOf.get(owner)?.code ?? null });
        send({ event: "UntrustedRead", from: "a received file", ...(file ? { path: real(path.resolve(dir, file)) } : {}) });
      }
    }
    let d = guardDecision(e.action, e.resources, from, dir, allowed, Boolean(tcode), owner ? (accessOf.get(owner)?.access ?? null) : null);
    const cmd = e.action === "shell" && e.resources.length === 1 ? String(e.resources[0]).trim() : "";
    if (outside.length && cmd && listed.includes(cmd)) d = { effect: "deny", message: outsideReason(cmd, from, outside) };
    // After a file edit in a webhook turn, that webhook's allowed commands stop for the turn; a turn with the data guard
    // marks the project until the person looked.
    if (d?.effect !== "deny" && e.action === "edit" && owner) wrote.add(owner);
    const strongNow = ["allowed", "me", "yes"].includes(String(owner ? (accessOf.get(owner)?.access ?? null) : null));
    if (d?.effect !== "deny" && e.action === "edit" && owner && !strongNow) noteOutsideWrite(dir, e.resources.map((r) => r.replace(/[\\/]\*+$/, "")), hook ? `webhook ${hook}` : from, home);
    if (d?.effect !== "deny" && exposesAction(e.action) && !exposed.has(e.sessionID)) {
      exposed.add(e.sessionID);
      send({ event: "Exposed" });
    }
    if (!d) return;
    e.effect = d.effect;
    e.message = d.message;
  }

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    ac.abort();
    sock?.destroy();
    void promptHook.dispose();
    void permHook.dispose();
  };
}

/** OpenCode 2 reads `id` and `setup` from the default export. */
export default { id: "peerlink", setup };
