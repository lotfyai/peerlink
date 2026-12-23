// The very first peerlink line in a project where peerlink was never used (found in a real window, 2026-12-22): the hook
// "anywhere" runs it before peerlink loads there. "/peer mcp start mostafa" was refused with "Type the line alone", although
// the person typed it alone: the hook had proved that, and did not say so to the command.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { CLAUDE, ChatApp } from "./fixtures/chat-app.ts";
import { CLI, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";

let relay: LocalRelay;
let home = "";
const peers: Peer[] = [];

/** The hook as an agent starts it for a typed line. The text that the person reads. */
function typed(dir: string, prompt: string, codex = false, args = codex ? "codex" : "/usr/local/bin/claude"): Promise<{ say: string; out: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, PEERLINK_HOME: home, PEERLINK_CHAT_URL: relay.url, PEERLINK_TEST_CLAUDE_ARGS: args };
  for (const k of ["PEERLINK_LAUNCHER", "CODEX_TOOL_CALL_ID", "PEERLINK_NAME", "CLAUDE_PROJECT_DIR", "CLAUDE_CODE_ENTRYPOINT"]) delete env[k];
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, "anywhere-hook", ...(codex ? ["--codex"] : [])], { env });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.on("close", () => {
      const v = JSON.parse(out || "{}") as { stopReason?: string; reason?: string };
      resolve({ say: v.stopReason ?? v.reason ?? "", out });
    });
    c.stdin.end(JSON.stringify({ session_id: `s-${path.basename(dir)}`, transcript_path: "/tmp/t.jsonl", cwd: dir, permission_mode: "default", hook_event_name: "UserPromptSubmit", ...(codex ? { turn_id: "t-1" } : {}), prompt }));
  });
}
const folder = async (name: string): Promise<string> => {
  const d = path.join(home, "projects", name);
  await fs.mkdir(d, { recursive: true });
  return d;
};
const apps = async () => Object.values((JSON.parse(await fs.readFile(path.join(home, "chat.json"), "utf8").catch(() => '{"apps":{}}')) as { apps: Record<string, { url: string; key: string; name: string; called?: string }> }).apps);

beforeAll(async () => {
  relay = await startRelay({ chat: true });
  home = await newHome("firstline");
  initIdentity(home, relay.url, "Omar");
  await fs.writeFile(path.join(home, "anywhere.json"), JSON.stringify({ v: 1, claude: true, claudeFull: true, codex: { path: "/nonexistent", command: "x", created: false, backup: null, hash: "" }, codexServer: { path: "/nonexistent", created: false } }));
}, 90_000);
afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

describe("the first line of a new project", () => {
  it("Claude Code: mcp start with a name works, and the chat app connects when peerlink is loaded there", async () => {
    const dir = await folder("shop");
    const { say } = await typed(dir, "/peer mcp start mostafa");
    expect(say).toMatch(/^mostafa can connect a chat app now\n/);
    const url = /Send this MCP link: +(http\S+\/m\/[\w-]{22})\n/.exec(say)?.[1];
    expect(url).toBeTruthy();
    expect((await apps()).map((a) => a.called)).toEqual(["mostafa"]);
    // (register.js loads peerlink after this answer: the helper of the session.)
    peers.push(await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir, PEERLINK_CHAT_URL: relay.url, PEERLINK_NO_CLIPBOARD: "1" }));
    expect(await new ChatApp(url!, CLAUDE).connect()).toBe(true);
    for (let i = 0; i < 200 && !(await apps()).some((a) => a.key); i++) await new Promise((r) => setTimeout(r, 50));
    expect((await apps()).filter((a) => a.key).map((a) => a.name)).toEqual(["mostafa"]);
  }, 60_000);

  it("Codex: the same line works there, with a long link alone at the left edge", async () => {
    const { say } = await typed(await folder("api"), "$peerlink mcp start", true);
    expect(say).toMatch(/^Add peerlink in your chat app\n/);
    expect(say).toMatch(/\n {2}In Claude:\nhttps:\/\/claude\.ai\/\S+\n/);
    expect((await typed(await folder("api2"), "$peerlink mcp start muse", true)).say).toMatch(/^muse can connect a chat app now\n/);
  }, 60_000);

  it("webhook start with a name shows the URL and the secret, only to the person", async () => {
    const { say, out } = await typed(await folder("web"), "/peer webhook start github deploy");
    expect(say).toMatch(/^✓ Webhook deploy is ready\n/);
    expect(say).toMatch(/Payload URL: +http\S+\/h\/\S+\n/);
    expect(say).toMatch(/Secret: +\S{40,}\n/);
    // Never for the model: the answer is a stopped prompt with no context beside it.
    expect(out).not.toContain("additionalContext");
  }, 60_000);

  it("WAIT-27: the share lines of a chat app work there too: a new name with its permission, and a name whose link waits", async () => {
    for (const codex of [false, true]) {
      const [root, name] = codex ? ["$peerlink", "omnia"] : ["/peer", "salma"];
      const one = await typed(await folder(`web-${name}`), `${root} share a chat app ${name} read only`, codex);
      expect(one.say).toMatch(new RegExp(`^${name} can connect a chat app now\\n`));
      expect(one.say).toMatch(new RegExp(`It gets:? +"web-${name}(?:-codex)?" \\(Read only\\)`));
      // Another new project: the name stands in its list, and it can be shared with at once.
      const dir = await folder(`api-${name}`);
      expect((await typed(dir, `${root} share`, codex)).say).toContain(`${name}   chat app, not connected yet`);
      const dir2 = await folder(`docs-${name}`);
      expect((await typed(dir2, `${root} share ${name} ask first`, codex)).say).toMatch(new RegExp(`^✓ ${name} gets Ask first in this session\\n`));
      const a = (await apps()).find((x) => x.called === name) as unknown as { first: { row: string }; also: Array<{ row: string }> };
      expect([a.first.row, a.also.map((x) => x.row)]).toEqual(["read", ["ask"]]);
    }
  });

  it("not typed by a person (no screen): nothing opens", async () => {
    const before = (await apps()).length;
    expect((await typed(await folder("bot"), "/peer mcp start eve", false, "/usr/local/bin/claude -p /peer mcp start eve")).out).toBe("");
    expect((await apps()).length).toBe(before);
  }, 30_000);
});
