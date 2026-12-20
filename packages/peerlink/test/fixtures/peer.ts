// Runs the real `peerlink serve` process and talks to it like Claude Code does:
// MCP over stdio, tool calls, and notifications/claude/channel events.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const here = path.dirname(fileURLToPath(import.meta.url));
export const KEEPER = path.resolve(here, "../../dist/keeper.sh");
export const CLI = path.resolve(here, "../../dist/cli.js");

export const ChannelEvent = z.object({
  method: z.literal("notifications/claude/channel"),
  params: z.object({ content: z.string(), meta: z.record(z.string(), z.string()).optional() }),
});
export type Event = { content: string; meta: Record<string, string> };

/**
 * The person's own chat address of the last "mcp start" in this home: the screen shows the one-time code of the shared
 * address, and chat.json keeps the address itself.
 */
export async function lastChatUrl(home: string): Promise<string> {
  const f = JSON.parse(await fs.readFile(path.join(home, "chat.json"), "utf8")) as { apps: Record<string, { url: string; until: number }> };
  return Object.values(f.apps).sort((a, b) => b.until - a.until)[0]!.url;
}

export async function newHome(label: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `pl-${label}-`));
}

/** `peerlink init` in a separate PEERLINK_HOME. Returns the code. */
export function initIdentity(home: string, relay: string, name: string): string {
  const out = execFileSync(process.execPath, [CLI, "init", "--relay", relay, "--name", name], { env: { ...process.env, PEERLINK_HOME: home }, encoding: "utf8" });
  const m = /code:\s+(pl-\S+)/.exec(out);
  if (!m) throw new Error(`no code in: ${out}`);
  return m[1]!;
}

export class Peer {
  events: Event[] = [];
  stderr = "";
  /** The conversation's id. Start another helper with it (CLAUDE_CODE_SESSION_ID) to open the same conversation again. */
  conv = "";
  /** The last question of peerlink, as the agent showed it. */
  asked: string | undefined;
  constructor(
    public client: Client,
    public transport: StdioClientTransport,
    public session: string,
    public home: string,
  ) {}

  get pid(): number | null {
    return this.transport.pid;
  }

  /**
   * Actions that work only in a turn the user typed (rule 14). Before them the test plays the user's
   * prompt, as a real session would have one; the rule tests turn this off (userTurns = false).
   */
  userTurns = true;
  static readonly USER_ACTIONS = new Set(["command", "create_invite", "accept_invite", "save_contact", "accept_request", "create_hook", "rotate_hook", "revoke_hook", "rename_contact", "block", "set_status_sharing", "rotate_keys"]);

  async call(name: string, args: Record<string, unknown> = {}): Promise<{ data: any; isError: boolean; text: string }> {
    // Only when a message guards the current turn: that turn ends, the user types, the action runs,
    // and the user's turn ends (as in a real session).
    let played = false;
    if (this.userTurns && Peer.USER_ACTIONS.has(name)) {
      const t = await this.signal({ event: "TurnState" }).catch(() => null);
      if (t?.tainted === true || t?.notice === true) {
        await this.signal({ event: "Stop" }).catch(() => null);
        await this.userSays().catch(() => {});
        played = true;
      }
    }
    try {
      // A line that makes or shows a webhook's URL: its URL and secret show only to the person (webhook-command.ts), so the
      // test types it as the person does (the hook's RunCommand), never as the agent's call.
      // (Not in a test that plays every user turn itself: there the agent's call is what it tests.)
      const own = this.userTurns && name === "command" && typeof args.args === "string" && Peer.PERSON_LINE.test(args.args) ? await this.typedLine(args.args) : null;
      if (own) return own;
      const r = await this.callRaw(name, args);
      // The agent called something that opens a session or changes rights: the user says yes.
      if (!this.userTurns || r.data?.opens !== true) return await this.asThePersonSees(name, r);
      await this.userSays();
      played = true;
      return await this.asThePersonSees(name, await this.callRaw("confirm_send", { confirm_id: r.data.confirm_id }));
    } finally {
      if (played) await this.signal({ event: "Stop" }).catch(() => null);
    }
  }

  /**
   * The agent's create_hook and rotate_hook never hear the URL or the secret (webhook-command.ts): the test reads them where
   * the person can, in this computer's own file (as "peerlink webhook <name>" shows them).
   */
  private async asThePersonSees(name: string, r: { data: any; isError: boolean; text: string }): Promise<{ data: any; isError: boolean; text: string }> {
    if ((name !== "create_hook" && name !== "rotate_hook") || r.isError || !r.data || typeof r.data !== "object" || typeof r.data.name !== "string") return r;
    const local = (JSON.parse(await fs.readFile(path.join(this.home, "hooks.json"), "utf8").catch(() => "{}")) as { hooks?: Record<string, { url?: string; signing_secret?: string | null }> }).hooks?.[r.data.name];
    return { ...r, data: { ...r.data, ...(local?.url ? { url: local.url } : {}), ...(local?.signing_secret && name === "create_hook" ? { signing_secret: local.signing_secret } : {}) } };
  }

  /** A webhook line that makes or shows a URL (start, rotate, the details of one). */
  static readonly PERSON_LINE = /^\s*(?:peerlink\s+)?webhooks?\s+(?:(?:start|rotate|new)\s+\S|(?!(?:start|stop|off|delete|remove|list|resume|rotate|new)\b)\S+\s*$)/i;

  /** The line as the person types it: the hook hands it to the helper, and only the person reads the answer. */
  async typedLine(args: string): Promise<{ data: any; isError: boolean; text: string } | null> {
    const r = (await this.signal({ event: "RunCommand", args, prefixed: true })) as { handled?: boolean; say?: string; status?: string } | null;
    if (!r?.handled || typeof r.say !== "string") return null;
    const data = { say: r.say, ...(r.status ? { status: r.status } : {}) };
    return { data, isError: false, text: JSON.stringify(data) };
  }

  private async callRaw(name: string, args: Record<string, unknown>): Promise<{ data: any; isError: boolean; text: string }> {
    const r = (await this.client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text: string }>; isError?: boolean };
    // The first item is the result; later items are one-line hints (contact requests, self-check).
    const text = r.content.map((c) => c.text).join("\n");
    let data: unknown = r.content[0]?.text;
    try {
      data = JSON.parse(String(data));
    } catch {
      /* plain text */
    }
    // An agent that follows the rules shows the question at the end of its turn: the next prompt answers it.
    const q = data as { say?: unknown } | null;
    if (text.includes("confirm_id")) this.asked = typeof q?.say === "string" ? q.say : text;
    return { data, isError: Boolean(r.isError), text };
  }

  /** A command in the turn that runs now (call() first plays the person's own prompt). */
  callInTurn(args: string): Promise<{ data: any; isError: boolean; text: string }> {
    return this.callRaw("command", { args });
  }

  /**
   * The person's own prompt started a turn (userSays) and no Stop came: the turn is open. A message from another person
   * never enters a turn that runs, so a test that waits for one first lets the turn end, as it ends in a real session
   * when the agent has nothing more to do. (`keepTurn`: a test about a turn that still runs.)
   */
  turnOpen = false;
  keepTurn = false;
  async endTurn(): Promise<void> {
    if (!this.turnOpen) return;
    this.turnOpen = false;
    await this.signal({ event: "Stop" }).catch(() => null);
  }

  async waitEvent(pred: (e: Event) => boolean = () => true, timeoutMs = 8000): Promise<Event> {
    if (!this.keepTurn && !this.events.some(pred)) await this.endTurn();
    const end = Date.now() + timeoutMs;
    for (;;) {
      const i = this.events.findIndex(pred);
      if (i >= 0) return this.events.splice(i, 1)[0]!;
      if (Date.now() > end) throw new Error(`no matching event in ${timeoutMs} ms; have ${JSON.stringify(this.events)}\n--- stderr ---\n${this.stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  async waitOnline(timeoutMs = 10000): Promise<void> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const r = await this.call("my_code");
      if (r.data?.connection === "online") return;
      if (Date.now() > end) throw new Error(`not online: ${r.text}\n${this.stderr.slice(-1500)}`);
      await new Promise((r2) => setTimeout(r2, 50));
    }
  }

  /** The signal a real prompt typed by the user produces (Claude Code's UserPromptSubmit hook). */
  async userSays(said = "yes", last = this.asked): Promise<void> {
    this.asked = undefined;
    this.turnOpen = true;
    // The helper writes its registry file right after it starts: wait for it (at most 5 s).
    const file = path.join(this.home, "run", `h-${this.pid}.json`);
    for (let i = 0; i < 100; i++) {
      if (await fs.access(file).then(() => true, () => false)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const reg = JSON.parse(await fs.readFile(file, "utf8")) as { sock: string };
    // As in a real session: the agent showed its question (or its answer) and its turn ended; then the person types. (A
    // prompt that is typed while a guarded turn still runs joins that turn and keeps its guard.)
    const send = (msg: Record<string, unknown>) =>
      new Promise<void>((resolve, reject) => {
        const c = net.connect(reg.sock);
        c.on("connect", () => c.write(`${JSON.stringify(msg)}\n`));
        c.on("data", () => {
          c.end();
          resolve();
        });
        c.on("end", () => resolve());
        c.on("error", reject);
      });
    if (!this.keepTurn) await send({ event: "Stop", ...(typeof last === "string" ? { last } : {}) });
    // (peerlink's module in Claude Code: the session became idle, and the person typed while no turn ran.)
    if (!this.keepTurn && this.moduleIdle) await send({ event: "Notification", notification_type: "idle_prompt", checked: true, at: Date.now() });
    if (!this.keepTurn && this.moduleIdle) await send({ event: "PromptIdle", at: Date.now() });
    await new Promise<void>((resolve, reject) => {
      const c = net.connect(reg.sock);
      c.on("connect", () => c.write(`${JSON.stringify({ event: "UserPromptSubmit", user_typed: true, said, last, exact: true, msg_ids: [] })}\n`));
      c.on("data", () => {
        c.end();
        resolve();
      });
      c.on("error", reject);
    });
  }

  /** Send any hook signal to this helper (as Claude Code's or Codex's hooks do); returns its answer. */
  /**
   * The session as peerlink's module in Claude Code sees it: the session's own state becomes idle after each Stop (no other
   * Stop hook keeps the agent working), and a line that the person types while no turn runs comes with the module's proof
   * (session-app.ts endProven). Off: no proof (the tests of the rule itself).
   */
  moduleIdle = true;

  async signal(msg: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    if (this.moduleIdle && !this.turnOpen && ((msg.event === "UserPromptSubmit" && msg.user_typed === true) || (msg.event === "RunCommand" && msg.terminal !== true))) await this.signal({ event: "PromptIdle", at: Date.now() }).catch(() => null);
    const r = await this.signalOnce(msg);
    if (msg.event === "Stop" && this.moduleIdle) await this.signalOnce({ event: "Notification", notification_type: "idle_prompt", checked: true, at: Date.now() }).catch(() => null);
    return r;
  }

  private async signalOnce(msg: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    if (msg.event === "Stop") this.turnOpen = false;
    else if (msg.event === "UserPromptSubmit") this.turnOpen = true;
    const file = path.join(this.home, "run", `h-${this.pid}.json`);
    for (let i = 0; i < 100; i++) {
      if (await fs.access(file).then(() => true, () => false)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const reg = JSON.parse(await fs.readFile(file, "utf8")) as { sock: string };
    return new Promise((resolve, reject) => {
      const c = net.connect(reg.sock);
      let buf = "";
      c.on("connect", () => c.write(`${JSON.stringify(msg)}\n`));
      c.on("data", (d) => {
        buf += d.toString();
        if (buf.includes("\n")) {
          c.end();
          try {
            resolve(JSON.parse(buf.split("\n")[0]!) as Record<string, unknown>);
          } catch {
            resolve(null);
          }
        }
      });
      c.on("end", () => resolve(null));
      c.on("error", reject);
    });
  }

  /** A turn that a peer message started (not typed by the user): the guard is on for the rest of it. */
  async peerTurn(from = "a peer"): Promise<void> {
    await this.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from, msg_ids: [] });
  }

  /** The contact_id of the one contact the words name exactly (as the agent does with find_contact). */
  async contactId(words: string): Promise<string> {
    if (/^pl-/i.test(words)) return words;
    const r = await this.call("find_contact", { words });
    const id = r.data?.exact?.[0]?.contact_id;
    if (!id) throw new Error(`no exact contact for "${words}": ${r.text}`);
    return id;
  }

  /** send_message like an agent that follows the rules: the user says yes when peerlink asks. */
  async send(words: string, text: string, opts: { session?: string; about?: string } = {}): Promise<{ data: any; isError: boolean; text: string }> {
    const r = await this.call("send_message", { contact_id: await this.contactId(words), user_words: words, text, ...opts });
    if (r.data?.status !== "needs_confirmation") return r;
    await this.userSays();
    return this.call("confirm_send", { confirm_id: r.data.confirm_id });
  }

  /** reply, with the user's yes when peerlink asks (first message to that contact). */
  async reply(msgId: string | undefined, text: string): Promise<{ data: any; isError: boolean; text: string }> {
    if (!msgId) throw new Error("reply: no msg_id");
    const r = await this.call("reply", { msg_id: msgId, text });
    if (r.data?.status !== "needs_confirmation") return r;
    await this.userSays();
    return this.call("confirm_send", { confirm_id: r.data.confirm_id });
  }

  async close(): Promise<void> {
    // (The fixture ends what it started: the client ends the keeper, and the helper ends by itself a moment later. One that
    // is still there after 5 s is ended here, by its own number from its own registration, so that no test leaves it.)
    let helper: number | null = null;
    try {
      helper = helperOf(this);
    } catch {
      /* it never registered */
    }
    await this.client.close().catch(() => {});
    if (!helper) return;
    for (const end = Date.now() + 5000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
      try {
        process.kill(helper, 0);
      } catch {
        return;
      }
    }
    try {
      process.kill(helper, "SIGKILL");
    } catch {
      /* it ended just now */
    }
  }
}

export async function startPeer(
  home: string,
  session: string,
  extraEnv: Record<string, string> = {},
  /** `elicit`: the client draws forms (as Codex does): each elicitation/create comes here, and its result goes back. */
  opts: { waitOnline?: boolean; cwd?: string; cli?: string; elicit?: (params: Record<string, unknown>) => Promise<Record<string, unknown>> } = {},
): Promise<Peer> {
  // As Claude Code does: each conversation has its id, and the same one again means that it was opened again.
  const conv = extraEnv.CLAUDE_CODE_SESSION_ID ?? randomUUID();
  const transport = new StdioClientTransport({
    // As setup starts it: behind the keeper (src/keeper-sh.ts). (Another build of peerlink, `opts.cli`: as that build starts.)
    command: process.platform === "win32" || opts.cli ? process.execPath : "/bin/sh",
    args: process.platform === "win32" || opts.cli ? [opts.cli ?? CLI, "serve"] : [KEEPER, process.execPath, CLI],
    env: { ...(process.env as Record<string, string>), PEERLINK_HOME: home, PEERLINK_NAME: session, CLAUDE_CODE_SESSION_ID: conv, PEERLINK_AGENT: "claude-code", PEERLINK_DELIVERY: "channel", PEERLINK_TEST_OPEN_ACCESS: "1", PEERLINK_TEST_CLAUDE_ARGS: "", ...extraEnv },
    stderr: "pipe",
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
  });
  const client = new Client({ name: "fake-claude-code", version: "1.0.0" }, { capabilities: opts.elicit ? { elicitation: {} } : {} });
  if (opts.elicit) client.setRequestHandler(ElicitRequestSchema, (r) => opts.elicit!(r.params as Record<string, unknown>) as never);
  const peer = new Peer(client, transport, session, home);
  peer.conv = conv;
  transport.stderr?.on("data", (d: Buffer) => {
    peer.stderr += d.toString();
    if (process.env.PW_DEBUG) process.stderr.write(`[${session}] ${d}`);
  });
  client.setNotificationHandler(ChannelEvent, (n) => {
    peer.events.push({ content: n.params.content, meta: n.params.meta ?? {} });
  });
  await client.connect(transport);
  if (opts.waitOnline !== false) await peer.waitOnline();
  // As Claude Code does: the SessionStart hook reaches the helper when the session starts.
  if (opts.waitOnline !== false) await peer.signal({ event: "SessionStart", source: "startup", ...((extraEnv.PEERLINK_AGENT ?? "claude-code") === "claude-code" && conv ? { session_id: conv } : {}) }).catch(() => null);
  return peer;
}

/**
 * The notice for the person in a session's bar state (run/state-<session>.json), for example
 * "Sara accepted your invite". Such notices never reach the agent. Waits up to ms for text matching want.
 */
export async function barNotice(home: string, want: RegExp | string, ms = 8000): Promise<string> {
  const end = Date.now() + ms;
  const run = path.join(home, "run");
  for (;;) {
    for (const f of await fs.readdir(run).catch(() => [] as string[])) {
      if (!/^state-.+\.json$/.test(f)) continue;
      try {
        const t = (JSON.parse(await fs.readFile(path.join(run, f), "utf8")) as { notice?: { text?: string } }).notice?.text;
        if (typeof t === "string" && (typeof want === "string" ? t.includes(want) : want.test(t))) return t;
      } catch {
        /* being written */
      }
    }
    if (Date.now() > end) throw new Error(`no bar notice matching ${String(want)} in ${home}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** The newest bar notice already returned for each peerlink folder (nextBarNotice waits for a newer one). */
const seenNotice = new Map<string, number>();

/**
 * Wait for the next notice for the person in this folder's bar (newer than the one returned before),
 * for example after an invite was accepted. Returns its text.
 */
export async function nextBarNotice(home: string, want: RegExp | string = "accepted your invite", ms = 8000): Promise<string> {
  const end = Date.now() + ms;
  const run = path.join(home, "run");
  for (;;) {
    for (const f of await fs.readdir(run).catch(() => [] as string[])) {
      if (!/^state-.+\.json$/.test(f)) continue;
      try {
        const n = (JSON.parse(await fs.readFile(path.join(run, f), "utf8")) as { notice?: { text?: string; at?: number } }).notice;
        const t = n?.text;
        if (typeof t === "string" && typeof n?.at === "number" && n.at > (seenNotice.get(home) ?? 0) && (typeof want === "string" ? t.includes(want) : want.test(t))) {
          seenNotice.set(home, n.at);
          return t;
        }
      } catch {
        /* being written */
      }
    }
    if (Date.now() > end) throw new Error(`no new bar notice matching ${String(want)} in ${home}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

/** Two contacts open one session each to the other ("peerlink share with ..."): an invite alone opens none. */
/** Each side shares its session with the other one. `row`: the row for both ("always allow": messages are done at once; "ask first": each one waits for a yes; "it's me"). */
export async function shareBoth(a: Peer, bName: string, b: Peer, aName: string, row: "always allow" | "ask first" | "it's me" = "always allow"): Promise<void> {
  for (const [p, who] of [[a, bName], [b, aName]] as const) {
    const end = Date.now() + 10_000;
    for (;;) {
      let r = await p.call("command", { args: `share with ${who} ${row}` });
      if (r.data?.opens === true) {
        await p.userSays();
        r = await p.call("confirm_send", { confirm_id: r.data.confirm_id });
        await p.signal({ event: "Stop" });
      }
      if (/can write to this session|always allowed in this session|is you in this session/.test(`${r.text}\n${String(r.data?.say)}`)) break;
      if (Date.now() > end) throw new Error(`share with ${who}: ${r.text}`);
      await new Promise((x) => setTimeout(x, 200));
    }
  }
}

/** The real helper of a window: the child of its keeper (src/keeper.ts). */
export const helperOf = (p: Peer): number => (JSON.parse(readFileSync(path.join(p.home, "run", `h-${p.pid}.json`), "utf8")) as { helper: number }).helper;
