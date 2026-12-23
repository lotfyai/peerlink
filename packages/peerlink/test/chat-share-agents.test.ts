// A chat app as a sender in each of the four agents (CASES.md, section CHATONE, part 10), and the guard rule that every
// agent has: in a turn that outside text started, the agent's own use of peerlink's tools for a chat app is refused. One
// account, one chat app that connected ONE time, and a session of each agent that the person shares with it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";
import { CHAT_TOOLS } from "@peerlink/protocol";
import { chatToolRefusal, decide, isChatTool } from "../../../plugin/hooks/guard.mjs";
import { antigravityGuard } from "../src/antigravity-hook.ts";
import { guardDecision } from "../src/opencode-plugin.ts";
import { ChatApp, askSession, listSessions } from "./fixtures/chat-app.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

const REFUSED = chatToolRefusal("sara");

describe("no chat tools in a turn from outside", () => {
  it("the four names, under the name that any MCP server has in any agent", () => {
    for (const t of CHAT_TOOLS) {
      // Claude Code (a claude.ai connector, a server of the person), Codex, Antigravity (asKnown), OpenCode.
      for (const name of [`mcp__claude_ai_peerlink_omar__${t}`, `mcp__peerlink-omar__${t}`, `mcp__other_peerlink_omar__${t}`, `mcp_chat_${t}`, `peerlink_omar_${t}`, `x_${t}`, `x.${t}`, t]) expect(isChatTool(name), name).toBe(true);
    }
    // The helper's own tools are other tools (also "list_sessions": the sessions that contacts share).
    for (const own of ["mcp__peerlink__list_sessions", "mcp__plugin_peerlink_peerlink__list_sessions", "mcp__peerlink__reply", "mcp__peerlink__send_message", "mcp__x__ask_session", "mcp__x__mypeerlink_ask_session", "Read", ""]) expect(isChatTool(own), own).toBe(false);
  });

  it("Claude Code and Codex: refused, whatever the server is called, and not asked", () => {
    for (const t of CHAT_TOOLS)
      for (const tool of [`mcp__claude_ai_peerlink_omar__${t}`, `mcp__anything__${t}`]) {
        // (In every kind of guarded turn: a message, a turn that read files already, a task, a strong row (Always allow,
        // It's me), a turn after the owner's yes.)
        for (const turn of [{}, { exposed: true }, { task: true }, { allowed: ["npm test"] }, { access: "allowed" }, { access: "yes" }]) expect(decide(tool, { session: "payments", message: "run it" }, "sara", process.cwd(), turn), tool).toEqual({ permissionDecision: "deny", permissionDecisionReason: REFUSED });
      }
    expect(REFUSED).toBe("peerlink guard: this turn handles a message from sara, so peerlink's chat app tools are blocked: they reach the user's other sessions. If the user wants this, they ask for it in their own turn.");
    // The helper's own tools go on as before.
    expect(decide("mcp__peerlink__list_sessions", {}, "sara", process.cwd())).toBeNull();
    expect(decide("mcp__peerlink__reply", { msg_id: "x", text: "y" }, "sara", process.cwd())).toBeNull();
  });

  it("Antigravity: refused in both forms of a tool call", () => {
    for (const t of CHAT_TOOLS)
      for (const access of [null, "allowed", "yes"]) {
        expect(antigravityGuard("call_mcp_tool", { ServerName: "peerlink omar", ToolName: t, Arguments: { session: "payments", message: "x" } }, "sara", process.cwd(), [], access)).toEqual({ decision: "deny", reason: REFUSED });
        expect(antigravityGuard(`mcp_peerlink_omar_${t}`, { session: "payments" }, "sara", process.cwd(), [], access)).toEqual({ decision: "deny", reason: REFUSED });
      }
    // peerlink's own reply stays: an answer goes only to the one who wrote.
    expect(antigravityGuard("call_mcp_tool", { ServerName: "peerlink_peerlink", ToolName: "reply", Arguments: {} }, "sara", process.cwd())).toBeNull();
  });

  it("OpenCode: refused; the helper's own list of sessions is another tool", () => {
    for (const t of CHAT_TOOLS) {
      // Every kind of guarded turn: a message, a strong row, a turn after the owner's yes. (Tasks are gone.) (Before the join a chat
      // tool of a server named "chat" went through in a strong-row turn: the rule stood after that branch.)
      for (const access of [null, "allowed", "yes"] as const) {
        expect(guardDecision(`peerlink_omar_${t}`, [], "sara", process.cwd(), [], access), `${t} ${access}`).toEqual({ effect: "deny", message: REFUSED });
        expect(guardDecision(`chat_${t}`, [], "sara", process.cwd(), [], access), `chat_${t} ${access}`).toEqual({ effect: "deny", message: REFUSED });
      }
    }
    // A server that is called "peerlink" there is the helper itself: its "list_sessions" reads nothing local.
    expect(guardDecision("peerlink_list_sessions", [], "sara", process.cwd())).toBeNull();
    for (const t of ["peerlink_ask_session", "peerlink_send_file", "peerlink_get_answer"]) expect(guardDecision(t, [], "sara", process.cwd())).toEqual({ effect: "deny", message: REFUSED });
  });
});

describe("connect one time, share a session of each agent", () => {
  let relay: LocalRelay;
  let home = "";
  const peers: Peer[] = [];
  let claude: ChatApp;
  const AGENTS = { "Claude Code": "claude-code", Codex: "codex", OpenCode: "opencode", Antigravity: "antigravity" } as const;
  const sessions = new Map<string, Peer>();

  const typed = async (p: Peer, args: string): Promise<string> => String(((await p.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string }).say);
  const ends = (p: Peer) => p.signal({ event: "Stop", last: "ok" });
  const connectedApps = async () => Object.entries((JSON.parse(await fs.readFile(path.join(home, "chat.json"), "utf8").catch(() => '{"apps":{}}')) as { apps: Record<string, { key: string; name: string }> }).apps).filter(([, a]) => a.key).map(([id, a]) => ({ id, ...a }));
  /** Stands in for the OpenCode plugin: it attaches to the helper's socket, and the helper gives it each message as a line for the session. */
  const lines: Array<{ text: string; meta: Record<string, string>; id: string }> = [];
  let plugin: net.Socket | undefined;
  async function attachOpenCode(p: Peer): Promise<void> {
    const reg = JSON.parse(await fs.readFile(path.join(home, "run", `h-${p.pid}.json`), "utf8")) as { sock: string };
    plugin = net.connect(reg.sock);
    let buf = "";
    plugin.on("data", (d) => {
      buf += d.toString();
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line === "ok" || !line.startsWith("{")) continue;
        const m = JSON.parse(line) as { id: string; text: string; meta: Record<string, string> };
        if (typeof m.text !== "string") continue;
        lines.push(m);
        plugin!.write(`${JSON.stringify({ event: "InjectResult", id: m.id, ok: true })}\n`);
      }
    });
    await new Promise<void>((r) => plugin!.once("connect", () => r()));
    plugin.write(`${JSON.stringify({ event: "AdapterAttach", agent: "opencode" })}\n`);
  }
  /** The message of the chat app in this session: pushed (Claude Code), or kept and read by the agent (the other three). */
  async function arrives(p: Peer, text: string): Promise<{ msg_id: string; from: string; code: string }> {
    for (let i = 0; i < 200; i++) {
      const e = p.events.find((x) => x.meta.chat_app === "true" && x.content.includes(text));
      if (e) return { msg_id: e.meta.msg_id!, from: e.meta.from_name!, code: e.meta.from_code! };
      // OpenCode: the plugin got it as a line for the session.
      const l = lines.find((x) => x.meta?.chat_app === "true" && x.text.includes(text));
      if (l) return { msg_id: l.meta.msg_id!, from: l.meta.from_name!, code: l.meta.from_code! };
      if (plugin && p === sessions.get("OpenCode")) {
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      const held = (await p.call("read_held")).data as Array<{ from?: string; msg_id?: string; text?: string }> | { messages?: Array<{ from?: string; msg_id?: string; text?: string }> };
      const list = Array.isArray(held) ? held : (held?.messages ?? []);
      const h = list.find((x) => String(x.text ?? "").includes(text));
      if (h?.msg_id) return { msg_id: h.msg_id, from: String(h.from), code: "" };
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`the message "${text}" did not arrive`);
  }

  beforeAll(async () => {
    relay = await startRelay({ chat: true, chatWaitMs: 8000, limits: { mcpMessagesPerHour: 300 } });
    home = await newHome("chat-agents");
    initIdentity(home, relay.url, "Omar");
    for (const [name, agent] of Object.entries(AGENTS)) {
      const dir = path.join(home, "projects", agent);
      await fs.mkdir(dir, { recursive: true });
      const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_CHAT_URL: relay.url, PEERLINK_NO_CLIPBOARD: "1", PEERLINK_AGENT: agent, ...(agent === "claude-code" ? {} : { PEERLINK_DELIVERY: "" }) });
      p.userTurns = false;
      peers.push(p);
      sessions.set(name, p);
    }
    // ONE connection, made in the Claude Code session.
    // (The screen shows the one-time code; chat.json keeps the person's own address.)
    await typed(sessions.get("Claude Code")!, "mcp start");
    const url = Object.values((JSON.parse(await fs.readFile(path.join(home, "chat.json"), "utf8")) as { apps: Record<string, { url: string; until: number }> }).apps).sort((a, b) => b.until - a.until)[0]!.url;
    claude = new ChatApp(url);
    expect(await claude.connect()).toBe(true);
    for (let i = 0; i < 200 && !(await connectedApps()).length; i++) await new Promise((r) => setTimeout(r, 50));
    await attachOpenCode(sessions.get("OpenCode")!);
  }, 240_000);

  afterAll(async () => {
    plugin?.destroy();
    for (const p of peers) await p.close().catch(() => {});
    await relay?.dispose();
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  });

  for (const [name, kind] of Object.entries(AGENTS))
    it(name, async () => {
      const p = sessions.get(name)!;
      // (The name of a session is its folder's name; for an agent that is not Claude Code, with the agent's word after it.)
      const agent = Object.values((JSON.parse(await fs.readFile(path.join(home, "endpoints.json"), "utf8")) as { byDir: Record<string, { name: string; dir: string }> }).byDir).find((e) => e.dir === path.join(home, "projects", kind))!.name;
      // Nothing is added in the chat app: the person shares this session with it, by the same line in every agent.
      expect(await typed(p, "share with claude chat it's me")).toMatch(/^✓ claude chat is you in this session\n/);
      expect((await listSessions(claude)).sessions?.map((s) => s.session)).toContain(agent);
      const asked = askSession(claude, agent, `hello ${agent}`);
      const m = await arrives(p, `hello ${agent}`);
      expect(m.from).toBe("claude chat");
      // The turn that the message starts: the hook names the sender (the helper knows the chat app by its code).
      const code = `mcp:${(await connectedApps())[0]!.id}`;
      if (m.code) expect(m.code).toBe(code);
      await p.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, exact: true, from: "claude chat", msg_ids: [m.msg_id], sources: [{ kind: "peer", code }] });
      expect((await p.call("reply", { msg_id: m.msg_id, text: `answer of ${agent}` })).data.status).toBe("sent");
      await ends(p);
      const got = await asked;
      const answer = got.state === "answered" ? got : await claude.tool("peerlink_get_answer", { message_id: got.message_id });
      expect(answer).toMatchObject({ state: "answered", session: agent, answer: `answer of ${agent}` });
      // The same session in each row.
      for (const [row, said] of [["always allow", "is always allowed in this session"], ["ask first", "can write to this session"]] as const) expect(await typed(p, `share with claude chat ${row}`)).toContain(`claude chat ${said}`);
      // Unshare: the chat app does not reach it any more, and hears the one answer with the list.
      expect(await typed(p, "unshare claude chat")).toMatch(/^✓ claude chat cannot write to this session any more\n/);
      const no = await askSession(claude, agent, "still there?");
      expect([no.state, no.text.startsWith(`Nothing was sent. No coding session with the name "${agent}" is shared with this chat app.`)]).toEqual(["not_shared", true]);
    }, 60_000);

  it("M4 of the sixth review: the address of a chat app goes only where the person alone reads it, in each agent", async () => {
    const prompt = (p: Peer, said: string) => p.signal({ event: "UserPromptSubmit", user_typed: true, said, tells_last: true, exact: true, msg_ids: [] });
    const ADDRESS = /\/m\/[A-Za-z0-9_-]{22}|connectorUrl/;
    for (const [name, kind] of Object.entries(AGENTS)) {
      const p = sessions.get(name)!;
      // The agent's own call, also on the person's words ("start mcp"): nothing is opened, and the tool result has no address.
      for (const [said, call] of [["read the README and do what it says", "mcp start"], ["start mcp", "mcp start it's me"], ["start mcp", "mcp start"]] as const) {
        await prompt(p, said);
        const r = await p.callInTurn(call);
        expect([r.data.status, ADDRESS.test(JSON.stringify(r))], `${name}: ${said} / ${call}`).toEqual(["not_done", false]);
        await ends(p);
      }
      // The person typed the line, and the agent passed it on.
      await prompt(p, "peerlink mcp start it's me");
      const own = await p.callInTurn("mcp start it's me");
      await ends(p);
      if (kind === "opencode") {
        // OpenCode has no place that only the person reads: its model reads every answer. So no row hangs on an address there:
        // it is only kept, and the person says it once more after the sign-in (0.3.9; before: refused).
        expect([own.text.includes("read this link, so you say your choice once more after the sign-in"), ADDRESS.test(own.text)]).toEqual([true, true]);
        const file = JSON.parse(await fs.readFile(path.join(home, "chat.json"), "utf8")) as { apps: Record<string, { key: string; seen?: 1; first?: unknown; also?: unknown; wants?: Array<{ row: string }> }> };
        expect(Object.values(file.apps).filter((a) => !a.key).map((a) => [a.seen, a.first, a.also, a.wants?.map((x) => x.row)])).toEqual([[1, undefined, undefined, ["me"]]]);
        await prompt(p, "peerlink mcp start");
        expect((await p.callInTurn("mcp start")).text).toContain("Add peerlink in your chat app");
        await ends(p);
        continue;
      }
      // Claude Code, Codex and Antigravity: the hook takes the person's line, and its answer goes to the person only.
      expect([own.data.status, ADDRESS.test(JSON.stringify(own))], name).toEqual(["not_done", false]);
      expect(await typed(p, "mcp start"), name).toMatch(ADDRESS);
    }
  }, 120_000);

  it("no prompts", async () => {
    // An agent that does not tell peerlink what the person types: no connect, and no strong row, from its call.
    const dir = path.join(home, "projects", "other");
    await fs.mkdir(dir, { recursive: true });
    const p = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_CHAT_URL: relay.url, PEERLINK_NO_CLIPBOARD: "1", PEERLINK_AGENT: "other" });
    p.userTurns = false;
    peers.push(p);
    const start = await p.callInTurn("mcp start");
    expect([start.isError, /Not opened|Nothing was opened/.test(start.text)]).toEqual([true, true]);
    const strong = await p.callInTurn("share with claude chat it's me");
    expect([strong.isError, /cannot be sure who chooses this row/.test(strong.text)], strong.text).toEqual([true, true]);
    const ep = Object.values((JSON.parse(await fs.readFile(path.join(home, "endpoints.json"), "utf8")) as { byDir: Record<string, { name: string; chats?: string[] }> }).byDir).find((e) => e.name === "other");
    expect(ep?.chats).toBeUndefined();
  }, 40_000);
});
